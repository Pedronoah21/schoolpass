/** Rotas dos terminais faciais Hikvision e das fotos de rosto. */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { DB } from '../db/db.js';
import { apagarFoto, FotoInvalida, lerFoto, salvarFoto, TAMANHO_MAXIMO_FOTO } from '../facial/fotos.js';
import type { GerenteFacial, TerminalFacialRow } from '../facial/sincronizacao.js';

const id = z.coerce.number().int().positive();
const pid = (req: FastifyRequest) => id.parse((req.params as { id: string }).id);
const naoAchou = (rep: FastifyReply) => rep.code(404).send({ erro: 'não encontrado' });

const terminalSchema = z.object({
  nome: z.string().min(1),
  ip: z.string().min(7),
  porta: z.number().int().min(1).max(65535).default(80),
  https: z.boolean().default(false),
  usuario: z.string().min(1).default('admin'),
  senha: z.string().optional(),                // em branco ao editar = mantém a atual
  wiegand_bits: z.union([z.literal(26), z.literal(34)]).default(26),
  ativo: z.boolean().default(true),
});

/** Nunca devolve a senha do terminal para o navegador. */
function semSenha(t: TerminalFacialRow) {
  const { senha: _s, ...resto } = t;
  return resto;
}

export function registrarRotasFaciais(app: FastifyInstance, db: DB, gerente: GerenteFacial): void {
  app.addContentTypeParser('image/jpeg', { parseAs: 'buffer', bodyLimit: TAMANHO_MAXIMO_FOTO * 4 },
    (_req, corpo, pronto) => pronto(null, corpo));

  // ---------------------------------------------------------------- fotos de rosto
  app.get('/api/pessoas/:id/foto', async (req, rep) => {
    const f = lerFoto(pid(req));
    if (!f) return naoAchou(rep);
    return rep.header('content-type', 'image/jpeg').header('cache-control', 'private, max-age=60').send(f.jpeg);
  });

  /** Corpo: o JPEG puro (content-type: image/jpeg). O painel já reduz a foto antes de enviar. */
  app.put('/api/pessoas/:id/foto', async (req, rep) => {
    const pessoa = pid(req);
    if (!db.prepare('SELECT 1 FROM pessoas WHERE id = ?').get(pessoa)) return naoAchou(rep);
    if (!Buffer.isBuffer(req.body)) return rep.code(415).send({ erro: 'envie a foto como image/jpeg' });
    try {
      const hash = salvarFoto(pessoa, req.body);
      db.prepare('UPDATE pessoas SET foto_url = ? WHERE id = ?').run(`/api/pessoas/${pessoa}/foto?v=${hash.slice(0, 8)}`, pessoa);
      return { ok: true, tamanho: req.body.length };
    } catch (e) {
      if (e instanceof FotoInvalida) return rep.code(400).send({ erro: e.message });
      throw e;
    }
  });

  app.delete('/api/pessoas/:id/foto', async (req) => {
    apagarFoto(pid(req));
    db.prepare('UPDATE pessoas SET foto_url = NULL WHERE id = ?').run(pid(req));
    return { ok: true };
  });

  // ---------------------------------------------------------------- terminais
  const buscar = (tid: number) => db.prepare('SELECT * FROM terminais_faciais WHERE id = ?').get(tid) as TerminalFacialRow | undefined;

  app.get('/api/terminais-faciais', async () => {
    const lista = db.prepare('SELECT * FROM terminais_faciais ORDER BY nome').all() as TerminalFacialRow[];
    const contar = db.prepare(`SELECT situacao, COUNT(*) n FROM faciais_pessoas WHERE terminal_id = ? GROUP BY situacao`);
    return lista.map((t) => ({
      ...semSenha(t),
      pessoas: Object.fromEntries((contar.all(t.id) as Array<{ situacao: string; n: number }>).map((c) => [c.situacao, c.n])),
      sincronizacao: gerente.estado(t.id),
    }));
  });

  app.post('/api/terminais-faciais', async (req, rep) => {
    const t = terminalSchema.parse(req.body);
    if (!t.senha) return rep.code(400).send({ erro: 'informe a senha do terminal' });
    const r = db.prepare(
      `INSERT INTO terminais_faciais (nome, ip, porta, https, usuario, senha, wiegand_bits, ativo) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(t.nome, t.ip.trim(), t.porta, t.https ? 1 : 0, t.usuario, t.senha, t.wiegand_bits, t.ativo ? 1 : 0);
    return rep.code(201).send({ id: Number(r.lastInsertRowid) });
  });

  app.put('/api/terminais-faciais/:id', async (req, rep) => {
    const t = terminalSchema.parse(req.body);
    const atual = buscar(pid(req));
    if (!atual) return naoAchou(rep);
    db.prepare(`UPDATE terminais_faciais SET nome=?, ip=?, porta=?, https=?, usuario=?, senha=?, wiegand_bits=?, ativo=? WHERE id=?`)
      .run(t.nome, t.ip.trim(), t.porta, t.https ? 1 : 0, t.usuario, t.senha || atual.senha, t.wiegand_bits, t.ativo ? 1 : 0, atual.id);
    // mudou o Wiegand: os números de cartão podem mudar, então reenvia tudo na próxima vez
    if (t.wiegand_bits !== atual.wiegand_bits) db.prepare('DELETE FROM faciais_pessoas WHERE terminal_id = ?').run(atual.id);
    return { ok: true };
  });

  app.delete('/api/terminais-faciais/:id', async (req, rep) => {
    const r = db.prepare('DELETE FROM terminais_faciais WHERE id = ?').run(pid(req));
    return r.changes ? { ok: true } : naoAchou(rep);
  });

  /** Confere se o SchoolPass alcança o terminal e se usuário/senha estão certos. */
  app.post('/api/terminais-faciais/:id/testar', async (req, rep) => {
    const t = buscar(pid(req));
    if (!t) return naoAchou(rep);
    try {
      const info = await gerente.cliente(t).info();
      db.prepare('UPDATE terminais_faciais SET modelo = ?, ultimo_erro = NULL WHERE id = ?').run(info.modelo, t.id);
      return { ok: true, ...info };
    } catch (e) {
      return rep.code(502).send({ erro: (e as Error).message });
    }
  });

  /** Inicia a sincronização em segundo plano; o andamento aparece em GET /api/terminais-faciais. */
  app.post('/api/terminais-faciais/:id/sincronizar', async (req, rep) => {
    const t = buscar(pid(req));
    if (!t) return naoAchou(rep);
    if (gerente.estado(t.id).rodando) return rep.code(409).send({ erro: 'este terminal já está sincronizando' });
    const { completo } = z.object({ completo: z.boolean().default(false) }).parse(req.body ?? {});
    gerente.sincronizar(t.id, completo).catch((e) => app.log.warn({ err: e, terminal: t.id }, 'falha ao sincronizar terminal facial'));
    return rep.code(202).send({ iniciado: true });
  });

  /** Quem está com problema (ou sem foto) neste terminal. */
  app.get('/api/terminais-faciais/:id/pessoas', async (req) =>
    db.prepare(
      `SELECT f.pessoa_id, p.nome, t.nome AS turma, f.cartao, f.situacao, f.erro, f.atualizado_em
         FROM faciais_pessoas f JOIN pessoas p ON p.id = f.pessoa_id LEFT JOIN turmas t ON t.id = p.turma_id
        WHERE f.terminal_id = ? ORDER BY CASE f.situacao WHEN 'erro' THEN 0 WHEN 'sem_foto' THEN 1 ELSE 2 END, p.nome`,
    ).all(pid(req)));

  /** Põe a porta Wiegand do terminal como saída (para mandar o cartão à placa da catraca). */
  app.post('/api/terminais-faciais/:id/wiegand', async (req, rep) => {
    const t = buscar(pid(req));
    if (!t) return naoAchou(rep);
    try {
      await gerente.cliente(t).configurarWiegandSaida(t.wiegand_bits);
      return { ok: true };
    } catch (e) {
      return rep.code(502).send({ erro: `${(e as Error).message}. Configure manualmente no terminal: Wiegand → Saída.` });
    }
  });
}
