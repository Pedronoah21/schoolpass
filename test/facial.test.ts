import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HikvisionFalso } from './hikvision-falso.js';
import { semear } from './apoio.js';

const pastaFotos = mkdtempSync(join(tmpdir(), 'schoolpass-fotos-'));
process.env.FOTOS_DIR = pastaFotos;
process.env.ADMIN_TOKEN = 'token-teste';
process.env.FACIAL_SINCRONIZACAO_MIN = '0';
const { criarApp } = await import('../src/app.js');
const { sincronizarTerminal, clienteDoTerminal, cartaoDaPessoa } = await import('../src/facial/sincronizacao.js');
const { salvarFoto } = await import('../src/facial/fotos.js');

const hik = new HikvisionFalso();
let ctx: Awaited<ReturnType<typeof criarApp>>;
let porta = 0;
const auth = { authorization: 'Bearer token-teste' };
const HOJE = '2026-12-11';

/** JPEG mínimo válido o bastante para os testes (cabeçalho SOI + bytes). */
const jpeg = (marca: string) => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from(marca), Buffer.from([0xff, 0xd9])]);

const terminal = () => ctx.db.prepare('SELECT * FROM terminais_faciais WHERE id = 1').get() as never;
const sincronizar = (completo = false) => sincronizarTerminal(ctx.db, terminal(), clienteDoTerminal(terminal()), { completo, hoje: HOJE });

before(async () => {
  porta = await hik.escutar();
  ctx = await criarApp({ arquivoBanco: ':memory:', log: false, canal: { nome: 'teste', enviar: async () => undefined } });
  semear(ctx.db);
  // Bia: aluna sem cartão nenhum → deve ganhar um número automático
  ctx.db.prepare(`INSERT INTO pessoas (id, nome, tipo, turma_id) VALUES (3, 'Beatriz Nogueira', 'aluno', 1)`).run();
  ctx.db.prepare(`INSERT INTO terminais_faciais (id, nome, ip, porta, usuario, senha) VALUES (1, 'Pátio', '127.0.0.1', ?, 'admin', 'Senha123')`).run(porta);
  await ctx.app.ready();
});

after(async () => {
  await ctx.app.close();
  await hik.fechar();
  rmSync(pastaFotos, { recursive: true, force: true });
});

test('senha errada vira mensagem clara e interrompe a sincronização', async () => {
  const t = { ...(terminal() as object), senha: 'errada' } as never;
  await assert.rejects(sincronizarTerminal(ctx.db, t, clienteDoTerminal(t), { hoje: HOJE }), /usuário ou senha do terminal incorretos/);
  ctx.db.prepare('DELETE FROM faciais_pessoas').run();
});

test('primeira sincronização envia usuários, cartões e rostos', async () => {
  salvarFoto(1, jpeg('ana'));
  const r = await sincronizar();
  assert.deepEqual(r.erros, []);
  assert.equal(r.enviados, 3);
  assert.equal(r.semFoto, 2);
  assert.equal(hik.usuarios.get('1')?.nome, 'Ana Souza');
  assert.equal(hik.usuarios.get('1')?.fim, '2037-12-31T23:59:59');
  assert.equal(hik.cartoes.get('12345'), '1', 'usa o cartão que a Ana já tem');
  assert.equal(hik.cartoes.get('777'), '2');
  assert.equal(hik.cartoes.get('800003'), '3', 'Bia ganha número automático');
  assert.ok(hik.faces.get('1')?.equals(jpeg('ana')), 'rosto da Ana chega íntegro');
  // o número automático vira credencial de cartão no SchoolPass (vale também no modo offline da Henry)
  const cred = ctx.db.prepare(`SELECT valor FROM credenciais WHERE pessoa_id = 3 AND tipo = 'cartao'`).get() as { valor: string };
  assert.equal(cred.valor, '800003');
});

test('segunda sincronização sem mudanças não envia nada', async () => {
  hik.requisicoes = [];
  const r = await sincronizar();
  assert.equal(r.inalterados, 3);
  assert.equal(r.enviados, 0);
  assert.deepEqual(hik.requisicoes, []);
});

test('envia só quem mudou: nova foto e novo nome', async () => {
  salvarFoto(3, jpeg('bia'));
  ctx.db.prepare(`UPDATE pessoas SET nome = 'Carlos Lima Jr' WHERE id = 2`).run();
  hik.requisicoes = [];
  const r = await sincronizar();
  assert.equal(r.enviados, 2);
  assert.equal(r.inalterados, 1);
  assert.equal(hik.usuarios.get('2')?.nome, 'Carlos Lima Jr');
  assert.ok(hik.faces.has('3'));
  assert.ok(!hik.requisicoes.some((q) => q.includes('CardInfo')), 'cartões não mudaram, não reenvia');
});

test('foto rejeitada pelo terminal fica como erro só daquela pessoa e é tentada de novo depois', async () => {
  hik.fotoRuim.add('2');
  salvarFoto(2, jpeg('carlos-escuro'));
  const r = await sincronizar();
  assert.equal(r.erros.length, 1);
  assert.match(r.erros[0].erro, /nenhum rosto encontrado/);
  const linha = ctx.db.prepare('SELECT situacao FROM faciais_pessoas WHERE pessoa_id = 2').get() as { situacao: string };
  assert.equal(linha.situacao, 'erro');
  hik.fotoRuim.clear();
  const r2 = await sincronizar();
  assert.deepEqual(r2.erros, []);
  assert.equal(r2.enviados, 1);
  assert.ok(hik.faces.has('2'));
});

test('validade e desativação: vencido ou inativo sai do terminal', async () => {
  ctx.db.prepare(`UPDATE pessoas SET valido_ate = '2026-12-31' WHERE id = 3`).run();
  await sincronizar();
  assert.equal(hik.usuarios.get('3')?.fim, '2026-12-31T23:59:59');
  ctx.db.prepare(`UPDATE pessoas SET ativo = 0 WHERE id = 2`).run();
  const r = await sincronizar();
  assert.equal(r.removidos, 1);
  assert.ok(!hik.usuarios.has('2'));
  assert.ok(!hik.cartoes.has('777'));
  assert.ok(!hik.faces.has('2'));
  ctx.db.prepare(`UPDATE pessoas SET ativo = 1 WHERE id = 2`).run();
});

test('firmware sem as rotas SetUp: usa Record/Modify e FaceDataRecord', async () => {
  hik.semSetUp = true;
  hik.usuarios.clear(); hik.cartoes.clear(); hik.faces.clear();
  const r = await sincronizar(true);
  hik.semSetUp = false;
  assert.deepEqual(r.erros, []);
  assert.equal(hik.usuarios.size, 3);
  assert.equal(hik.faces.size, 3);
  assert.ok(hik.requisicoes.includes('POST /ISAPI/AccessControl/UserInfo/Record'));
});

test('cartão grande demais para o Wiegand 26 ganha um número que cabe', () => {
  ctx.db.prepare(`INSERT INTO pessoas (id, nome, tipo) VALUES (4, 'Dora', 'funcionario')`).run();
  ctx.db.prepare(`INSERT INTO credenciais (pessoa_id, tipo, valor) VALUES (4, 'cartao', '3735928559')`).run();
  assert.equal(cartaoDaPessoa(ctx.db, 4, 34), '3735928559');
  assert.equal(cartaoDaPessoa(ctx.db, 4, 26), '800004');
  ctx.db.prepare(`DELETE FROM pessoas WHERE id = 4`).run();
});

test('API: foto, cadastro do terminal sem expor a senha, teste, Wiegand e sincronização', async () => {
  const semJpeg = await ctx.app.inject({ method: 'PUT', url: '/api/pessoas/1/foto', headers: { ...auth, 'content-type': 'image/jpeg' }, payload: Buffer.from('não é jpeg') });
  assert.equal(semJpeg.statusCode, 400);
  const grande = Buffer.concat([Buffer.from([0xff, 0xd8]), Buffer.alloc(210 * 1024)]);
  const r413 = await ctx.app.inject({ method: 'PUT', url: '/api/pessoas/1/foto', headers: { ...auth, 'content-type': 'image/jpeg' }, payload: grande });
  assert.equal(r413.statusCode, 400);
  assert.match(r413.json().erro, /até 200 KB/);
  const okFoto = await ctx.app.inject({ method: 'PUT', url: '/api/pessoas/1/foto', headers: { ...auth, 'content-type': 'image/jpeg' }, payload: jpeg('ana-nova') });
  assert.equal(okFoto.statusCode, 200);
  const foto = await ctx.app.inject({ method: 'GET', url: '/api/pessoas/1/foto?token=token-teste' });
  assert.ok(foto.rawPayload.equals(jpeg('ana-nova')));

  const novo = await ctx.app.inject({ method: 'POST', url: '/api/terminais-faciais', headers: auth,
    payload: { nome: 'Portaria', ip: '127.0.0.1', porta, senha: 'Senha123' } });
  assert.equal(novo.statusCode, 201);
  const tid = novo.json().id;
  const lista = (await ctx.app.inject({ method: 'GET', url: '/api/terminais-faciais', headers: auth })).json();
  assert.ok(lista.every((t: Record<string, unknown>) => !('senha' in t)), 'senha nunca vai para o navegador');

  const teste = await ctx.app.inject({ method: 'POST', url: `/api/terminais-faciais/${tid}/testar`, headers: auth });
  assert.equal(teste.json().modelo, 'DS-K1T343MWX');

  const w = await ctx.app.inject({ method: 'POST', url: `/api/terminais-faciais/${tid}/wiegand`, headers: auth });
  assert.equal(w.statusCode, 200);
  assert.equal(hik.wiegand.communicateDirection, 'send');
  assert.equal(hik.wiegand.wiegandMode, 'wiegand26');

  const s = await ctx.app.inject({ method: 'POST', url: `/api/terminais-faciais/${tid}/sincronizar`, headers: auth, payload: {} });
  assert.equal(s.statusCode, 202);
  const fim = Date.now() + 5000;
  while (ctx.faciais.estado(tid).rodando || !ctx.faciais.estado(tid).resultado) {
    if (Date.now() > fim) throw new Error('sincronização não terminou');
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.deepEqual(ctx.faciais.estado(tid).resultado?.erros, []);
  assert.ok(hik.faces.get('1')?.equals(jpeg('ana-nova')));
  const pessoas = (await ctx.app.inject({ method: 'GET', url: `/api/terminais-faciais/${tid}/pessoas`, headers: auth })).json();
  assert.equal(pessoas.length, 3);

  const semToken = await ctx.app.inject({ method: 'GET', url: '/api/terminais-faciais' });
  assert.equal(semToken.statusCode, 401);
});

test('editar a pessoa pelo painel não apaga a foto', async () => {
  await ctx.app.inject({ method: 'PUT', url: '/api/pessoas/1/foto', headers: { ...auth, 'content-type': 'image/jpeg' }, payload: jpeg('ana-3') });
  const r = await ctx.app.inject({ method: 'PUT', url: '/api/pessoas/1', headers: auth,
    payload: { nome: 'Ana Souza', tipo: 'aluno', turma_id: 1, ativo: true } });
  assert.equal(r.statusCode, 200);
  const p = (await ctx.app.inject({ method: 'GET', url: '/api/pessoas/1', headers: auth })).json();
  assert.match(p.foto_url, /^\/api\/pessoas\/1\/foto\?v=/);
});
