import { randomUUID } from 'node:crypto';
import type { DB } from '../db/db.js';
import { config } from '../config.js';
import { agoraNaEscola, type Agora } from '../tempo.js';

/**
 * Envia as passagens ao schoollsys (sistema da escola na nuvem), para o portal dos pais,
 * o painel de entrada e saída e a chamada.
 *
 * Usa um cursor (o id do último evento enviado): se a internet cair, as passagens
 * ficam na fila e vão todas quando ela voltar, na ordem. O schoollsys ignora repetidas.
 */

export interface EventoEnvio {
  /** "<instalação>-<id do evento>": continua único se o banco for recriado. */
  id: string;
  matricula: string | null;
  nome: string;
  tipo: string;
  sentido: 'entrada' | 'saida';
  resultado: string;
  ocorrido_em: string;
  catraca: string | null;
  origem: string;
  motivo: string | null;
}

export type Transporte = (url: string, token: string, eventos: EventoEnvio[]) => Promise<void>;

/** POST com o token da escola. */
export const transporteHttp: Transporte = async (url, token, eventos) => {
  const r = await fetch(`${url.replace(/\/+$/, '')}/integrations/schoolpass/events`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-schoolpass-token': token },
    body: JSON.stringify({ events: eventos }),
    // O plano gratuito do Render pode levar ~1 min para acordar
    signal: AbortSignal.timeout(90_000),
  });
  if (!r.ok) throw new Error(`schoollsys respondeu ${r.status}: ${(await r.text()).slice(0, 200)}`);
};

const LOTE = 200;

/** 'AAAA-MM-DD HH:MM:SS' menos n minutos (mesmo formato, comparável como texto). */
function menosMinutos(completo: string, n: number): string {
  const d = new Date(completo.replace(' ', 'T') + 'Z');
  return new Date(d.getTime() - n * 60_000).toISOString().slice(0, 19).replace('T', ' ');
}
const CHAVE_CURSOR = 'schoollsys_cursor';
const CHAVE_INSTALACAO = 'instalacao';

export interface EstadoEnvio {
  ativo: boolean;
  pendentes: number;
  ultimoEnvio: string | null;
  ultimoErro: string | null;
}

export class EnvioSchoollsys {
  private rodando = false;
  private timer: NodeJS.Timeout | null = null;
  private ultimoEnvio: string | null = null;
  private ultimoErro: string | null = null;
  private falhas = 0;
  private proximaTentativa = 0;
  private instalacao: string;

  constructor(
    private db: DB,
    private url = config.schoollsys.url,
    private token = config.schoollsys.token,
    private transporte: Transporte = transporteHttp,
    private relogio: () => Agora = () => agoraNaEscola(),
  ) {
    db.exec(`CREATE TABLE IF NOT EXISTS integracao_estado (chave TEXT PRIMARY KEY, valor TEXT NOT NULL)`);
    db.prepare('INSERT OR IGNORE INTO integracao_estado (chave, valor) VALUES (?, ?)').run(CHAVE_INSTALACAO, randomUUID().slice(0, 8));
    this.instalacao = (db.prepare('SELECT valor FROM integracao_estado WHERE chave = ?').get(CHAVE_INSTALACAO) as { valor: string }).valor;
  }

  get ativo(): boolean {
    return !!(this.url && this.token);
  }

  private cursor(): number {
    const r = this.db.prepare('SELECT valor FROM integracao_estado WHERE chave = ?').get(CHAVE_CURSOR) as { valor: string } | undefined;
    return r ? Number(r.valor) : 0;
  }

  private avancar(id: number): void {
    this.db.prepare(
      `INSERT INTO integracao_estado (chave, valor) VALUES (?, ?)
       ON CONFLICT(chave) DO UPDATE SET valor = excluded.valor`,
    ).run(CHAVE_CURSOR, String(id));
  }

  /**
   * Passagens concluídas depois do cursor. Um evento nasce como 'liberado' e vira 'passou'
   * segundos depois: por isso o envio para no primeiro evento ainda em aberto, para não pular.
   * Um 'liberado' com mais de 2 min ficou sem conclusão (queda de energia, reinício): é pulado.
   */
  private lote(): { eventos: EventoEnvio[]; ateId: number } {
    const linhas = this.db.prepare(
      `SELECT e.id, e.resultado, e.sentido, e.motivo, e.origem, e.ocorrido_em,
              p.nome, p.tipo, p.matricula, c.nome AS catraca
         FROM eventos e
         LEFT JOIN pessoas p ON p.id = e.pessoa_id
         LEFT JOIN catracas c ON c.id = e.catraca_id
        WHERE e.id > ? ORDER BY e.id LIMIT ?`,
    ).all(this.cursor(), LOTE) as Array<{
      id: number; resultado: string; sentido: 'entrada' | 'saida' | null; motivo: string | null; origem: string;
      ocorrido_em: string; nome: string | null; tipo: string | null; matricula: string | null; catraca: string | null;
    }>;
    const eventos: EventoEnvio[] = [];
    let ateId = this.cursor();
    const limite = menosMinutos(this.relogio().completo, 2);
    for (const l of linhas) {
      if (l.resultado === 'liberado' && l.ocorrido_em > limite) break; // aguardando o giro
      ateId = l.id;
      if (!['passou', 'manual'].includes(l.resultado) || !l.sentido || l.tipo !== 'aluno' || !l.nome) continue;
      eventos.push({
        id: `${this.instalacao}-${l.id}`,
        matricula: l.matricula,
        nome: l.nome,
        tipo: l.tipo,
        sentido: l.sentido,
        resultado: l.resultado,
        ocorrido_em: l.ocorrido_em,
        catraca: l.catraca,
        origem: l.origem,
        motivo: l.resultado === 'manual' ? l.motivo : null,
      });
    }
    return { eventos, ateId };
  }

  /** Passagens de alunos ainda não enviadas. */
  pendentes(): number {
    return (this.db.prepare(
      `SELECT COUNT(*) n FROM eventos e JOIN pessoas p ON p.id = e.pessoa_id
        WHERE e.id > ? AND e.resultado IN ('passou','manual') AND p.tipo = 'aluno'`,
    ).get(this.cursor()) as { n: number }).n;
  }

  estado(): EstadoEnvio {
    return { ativo: this.ativo, pendentes: this.ativo ? this.pendentes() : 0, ultimoEnvio: this.ultimoEnvio, ultimoErro: this.ultimoErro };
  }

  /** Envia tudo o que está na fila (vários lotes). Retorna quantas passagens foram. */
  async enviar(agora = Date.now()): Promise<number> {
    if (!this.ativo || this.rodando || agora < this.proximaTentativa) return 0;
    this.rodando = true;
    let total = 0;
    try {
      for (;;) {
        const { eventos, ateId } = this.lote();
        if (ateId === this.cursor()) break;
        if (eventos.length) await this.transporte(this.url!, this.token!, eventos);
        this.avancar(ateId);
        total += eventos.length;
        this.ultimoEnvio = new Date().toISOString();
      }
      this.ultimoErro = null;
      this.falhas = 0;
      this.proximaTentativa = 0;
    } catch (e) {
      this.ultimoErro = String((e as Error).message ?? e);
      this.falhas++;
      // Espera crescente: 15 s, 30 s, 1 min... até 10 min
      this.proximaTentativa = agora + Math.min(10 * 60_000, 15_000 * 2 ** (this.falhas - 1));
    } finally {
      this.rodando = false;
    }
    return total;
  }

  /** Chamado a cada passagem: envia logo, sem esperar o intervalo. */
  avisar(): void {
    if (this.ativo) setTimeout(() => void this.enviar(), 1_500);
  }

  iniciar(intervaloMs = config.schoollsys.intervaloS * 1000): void {
    if (!this.ativo) return;
    this.timer = setInterval(() => void this.enviar(), intervaloMs);
    void this.enviar();
  }

  parar(): void {
    if (this.timer) clearInterval(this.timer);
  }
}
