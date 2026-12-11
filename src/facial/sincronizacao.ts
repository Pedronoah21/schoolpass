/**
 * Sincronização SchoolPass → terminais faciais Hikvision.
 *
 * Para cada pessoa ativa e dentro da validade:
 *   - garante um número de cartão que caiba no Wiegand do terminal (usa o cartão que a pessoa
 *     já tem; se não tiver, cria um automático e cadastra como credencial de cartão no SchoolPass);
 *   - cria/atualiza o usuário no terminal (employeeNo = id da pessoa), o cartão e o rosto.
 * Quem foi desativado ou venceu é apagado do terminal.
 *
 * Só envia o que mudou desde a última vez (nome, validade, cartão ou foto), a não ser que
 * seja pedida uma sincronização completa.
 */
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import type { DB } from '../db/db.js';
import { config } from '../config.js';
import { agoraNaEscola } from '../tempo.js';
import { lerFoto } from './fotos.js';
import { ClienteHikvision, type TerminalFacial } from './hikvision.js';

export interface TerminalFacialRow {
  id: number; nome: string; ip: string; porta: number; https: number;
  usuario: string; senha: string; wiegand_bits: 26 | 34; ativo: number;
  modelo: string | null; ultima_sincronizacao: string | null; ultimo_erro: string | null;
}

export interface ResultadoSincronizacao {
  total: number;
  enviados: number;
  inalterados: number;
  semFoto: number;
  removidos: number;
  erros: Array<{ pessoaId: number; nome: string; erro: string }>;
}

interface Progresso { feitos: number; total: number }

/** Maior número de cartão que o Wiegand transmite. */
export const maiorCartao = (bits: 26 | 34) => (bits === 26 ? 0xffffff : 0xffffffff);

/**
 * Número de cartão que o terminal vai enviar pelo Wiegand para esta pessoa.
 * Usa o primeiro cartão numérico da pessoa que caiba no Wiegand; se não houver, cria um.
 */
export function cartaoDaPessoa(db: DB, pessoaId: number, bits: 26 | 34): string {
  const maior = maiorCartao(bits);
  const cartoes = db.prepare(`SELECT valor FROM credenciais WHERE pessoa_id = ? AND tipo = 'cartao' AND ativa = 1 ORDER BY id`)
    .all(pessoaId) as Array<{ valor: string }>;
  const ok = cartoes.find((c) => /^\d{1,10}$/.test(c.valor) && Number(c.valor) > 0 && Number(c.valor) <= maior);
  if (ok) return ok.valor;

  const ocupado = db.prepare(`SELECT 1 FROM credenciais WHERE tipo = 'cartao' AND valor = ?`);
  let n = config.facial.cartaoBase + pessoaId;
  while (ocupado.get(String(n))) n++;
  if (n > maior) throw new Error(`não há número de cartão livre que caiba no Wiegand ${bits}; ajuste FACIAL_CARTAO_BASE`);
  db.prepare(`INSERT INTO credenciais (pessoa_id, tipo, valor) VALUES (?, 'cartao', ?)`).run(pessoaId, String(n));
  return String(n);
}

const resumo = (...partes: unknown[]) => createHash('sha1').update(JSON.stringify(partes)).digest('hex');

export function clienteDoTerminal(t: TerminalFacialRow): TerminalFacial {
  return new ClienteHikvision({ host: t.ip, porta: t.porta, https: !!t.https, usuario: t.usuario, senha: t.senha });
}

export async function sincronizarTerminal(
  db: DB, t: TerminalFacialRow, cli: TerminalFacial,
  op: { completo?: boolean; aoProgredir?: (p: Progresso) => void; hoje?: string } = {},
): Promise<ResultadoSincronizacao> {
  const hoje = op.hoje ?? agoraNaEscola().data;
  const pessoas = db.prepare(
    `SELECT id, nome, valido_ate FROM pessoas WHERE ativo = 1 AND (valido_ate IS NULL OR valido_ate >= ?) ORDER BY nome`,
  ).all(hoje) as Array<{ id: number; nome: string; valido_ate: string | null }>;
  const enviados = new Map(
    (db.prepare('SELECT * FROM faciais_pessoas WHERE terminal_id = ?').all(t.id) as Array<{
      pessoa_id: number; cartao: string; assinatura: string; foto_hash: string | null; situacao: string;
    }>).map((r) => [r.pessoa_id, r]),
  );
  const gravar = db.prepare(
    `INSERT INTO faciais_pessoas (terminal_id, pessoa_id, cartao, assinatura, foto_hash, situacao, erro, atualizado_em)
     VALUES (?, ?, ?, ?, ?, ?, ?, datetime('now'))
     ON CONFLICT (terminal_id, pessoa_id) DO UPDATE SET cartao = excluded.cartao, assinatura = excluded.assinatura,
       foto_hash = excluded.foto_hash, situacao = excluded.situacao, erro = excluded.erro, atualizado_em = excluded.atualizado_em`,
  );
  const res: ResultadoSincronizacao = { total: pessoas.length, enviados: 0, inalterados: 0, semFoto: 0, removidos: 0, erros: [] };
  const remover = [...enviados.keys()].filter((id) => !pessoas.some((p) => p.id === id));
  const passo = (() => { let feitos = 0; const total = pessoas.length + remover.length; return () => op.aoProgredir?.({ feitos: ++feitos, total }); })();

  for (const p of pessoas) {
    const antes = enviados.get(p.id);
    let cartao = antes?.cartao ?? '';
    try {
      cartao = cartaoDaPessoa(db, p.id, t.wiegand_bits);
      const foto = lerFoto(p.id);
      const assinatura = resumo(p.nome, p.valido_ate, cartao);
      if (!foto) res.semFoto++;
      if (!op.completo && antes && antes.situacao !== 'erro' && antes.assinatura === assinatura && antes.foto_hash === (foto?.hash ?? null)) {
        res.inalterados++;
        continue;
      }
      const empregado = String(p.id);
      await cli.salvarUsuario({ empregado, nome: p.nome, validoAte: p.valido_ate });
      if (op.completo || !antes || antes.cartao !== cartao || antes.situacao === 'erro') await cli.trocarCartao(empregado, cartao);
      if (foto && (op.completo || antes?.foto_hash !== foto.hash || antes?.situacao === 'erro')) {
        await cli.salvarFace(empregado, foto.jpeg);
      } else if (!foto && antes?.foto_hash) {
        try { await cli.removerFace(empregado); } catch { /* já não tinha rosto */ }
      }
      gravar.run(t.id, p.id, cartao, assinatura, foto?.hash ?? null, foto ? 'ok' : 'sem_foto', null);
      res.enviados++;
    } catch (e) {
      const erro = (e as Error).message;
      // registra o erro sem esquecer o que já estava no terminal; na próxima vez tenta de novo
      gravar.run(t.id, p.id, cartao || '-', antes?.assinatura ?? '', antes?.foto_hash ?? null, 'erro', erro);
      res.erros.push({ pessoaId: p.id, nome: p.nome, erro });
      if (/usuário ou senha|inalcançável|recusada|sem resposta/.test(erro)) throw e; // problema do terminal, não da pessoa
    } finally {
      passo();
    }
  }

  const apagarLinha = db.prepare('DELETE FROM faciais_pessoas WHERE terminal_id = ? AND pessoa_id = ?');
  for (const id of remover) {
    try {
      await cli.removerUsuario(String(id));
      apagarLinha.run(t.id, id);
      res.removidos++;
    } catch (e) {
      const nome = (db.prepare('SELECT nome FROM pessoas WHERE id = ?').get(id) as { nome: string } | undefined)?.nome ?? `#${id}`;
      res.erros.push({ pessoaId: id, nome, erro: `não foi possível remover do terminal: ${(e as Error).message}` });
    } finally {
      passo();
    }
  }
  return res;
}

export interface EstadoTerminal {
  rodando: boolean;
  progresso: Progresso | null;
  iniciadoEm: string | null;
  resultado: ResultadoSincronizacao | null;
}

/**
 * Coordena as sincronizações: uma por terminal de cada vez, automática a cada
 * FACIAL_SINCRONIZACAO_MIN minutos e sob demanda pelo painel.
 * Emite 'estado' ({ terminalId, ...EstadoTerminal }) a cada mudança.
 */
export class GerenteFacial extends EventEmitter {
  private estados = new Map<number, EstadoTerminal>();
  private timer: NodeJS.Timeout | null = null;

  constructor(private db: DB, private criarCliente: (t: TerminalFacialRow) => TerminalFacial = clienteDoTerminal) {
    super();
  }

  estado(id: number): EstadoTerminal {
    return this.estados.get(id) ?? { rodando: false, progresso: null, iniciadoEm: null, resultado: null };
  }

  cliente(t: TerminalFacialRow): TerminalFacial {
    return this.criarCliente(t);
  }

  iniciar(): void {
    if (config.facial.sincronizacaoMin <= 0) return;
    this.timer = setInterval(() => { void this.sincronizarTodos(); }, config.facial.sincronizacaoMin * 60_000);
  }

  parar(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  async sincronizarTodos(): Promise<void> {
    const ativos = this.db.prepare('SELECT id FROM terminais_faciais WHERE ativo = 1').all() as Array<{ id: number }>;
    for (const { id } of ativos) {
      if (!this.estado(id).rodando) await this.sincronizar(id).catch(() => undefined);
    }
  }

  /** Sincroniza um terminal. Rejeita se o terminal não existir ou já estiver sincronizando. */
  async sincronizar(id: number, completo = false): Promise<ResultadoSincronizacao> {
    const t = this.db.prepare('SELECT * FROM terminais_faciais WHERE id = ?').get(id) as TerminalFacialRow | undefined;
    if (!t) throw new Error('terminal não encontrado');
    if (this.estado(id).rodando) throw new Error('este terminal já está sincronizando');
    const est: EstadoTerminal = { rodando: true, progresso: null, iniciadoEm: agoraNaEscola().completo, resultado: null };
    const avisar = () => this.emit('estado', { terminalId: id, ...est });
    this.estados.set(id, est);
    avisar();
    try {
      const r = await sincronizarTerminal(this.db, t, this.criarCliente(t), {
        completo, aoProgredir: (p) => { est.progresso = p; avisar(); },
      });
      est.resultado = r;
      this.db.prepare('UPDATE terminais_faciais SET ultima_sincronizacao = ?, ultimo_erro = ? WHERE id = ?')
        .run(agoraNaEscola().completo, r.erros.length ? `${r.erros.length} pessoa(s) com erro` : null, id);
      return r;
    } catch (e) {
      this.db.prepare('UPDATE terminais_faciais SET ultimo_erro = ? WHERE id = ?').run((e as Error).message, id);
      throw e;
    } finally {
      est.rodando = false;
      avisar();
    }
  }
}
