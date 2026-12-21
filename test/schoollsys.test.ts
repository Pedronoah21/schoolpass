import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bancoDeTeste, em } from './apoio.js';
import { EnvioSchoollsys, type EventoEnvio } from '../src/integracao/schoollsys.js';

function evento(db: ReturnType<typeof bancoDeTeste>, pessoa: number, resultado: string, sentido = 'entrada', hora = '07:10:00', motivo: string | null = null) {
  const r = db.prepare(
    `INSERT INTO eventos (catraca_id, pessoa_id, credencial_tipo, credencial_valor, sentido, resultado, motivo, origem, ocorrido_em)
     VALUES (NULL, ?, 'cartao', 'x', ?, ?, ?, ?, ?)`,
  ).run(pessoa, sentido, resultado, motivo, resultado === 'manual' ? 'manual' : 'online', `2026-11-09 ${hora}`);
  return Number(r.lastInsertRowid);
}

test('envia só passagens de alunos, em ordem, e espera o giro', async () => {
  const db = bancoDeTeste();
  db.exec(`INSERT INTO catracas (id, nome, ip) VALUES (1, 'Portão', '127.0.0.1')`);
  const lotes: EventoEnvio[][] = [];
  const envio = new EnvioSchoollsys(db, 'https://exemplo', 'token', async (_u, _t, ev) => void lotes.push(ev), () => em('11:41'));

  evento(db, 1, 'passou');                        // aluno: vai
  evento(db, 2, 'passou');                        // funcionário: não vai
  evento(db, 1, 'negado', 'saida');               // negado: não vai
  const aberto = evento(db, 1, 'liberado', 'saida', '11:40:00'); // ainda girando: segura a fila
  evento(db, 1, 'manual', 'saida', '11:45:00', 'saída antecipada');

  assert.equal(envio.pendentes(), 2);
  assert.equal(await envio.enviar(), 1);
  assert.deepEqual(lotes.flat().map((e) => [e.nome, e.sentido, e.matricula]), [['Ana Souza', 'entrada', '2026001']]);

  // o giro termina: a saída e a liberação manual vão no envio seguinte
  db.prepare(`UPDATE eventos SET resultado = 'passou' WHERE id = ?`).run(aberto);
  assert.equal(await envio.enviar(), 2);
  const ultimo = lotes.flat().at(-1)!;
  assert.equal(ultimo.resultado, 'manual');
  assert.equal(ultimo.motivo, 'saída antecipada');
  assert.equal(envio.pendentes(), 0);
  assert.equal(await envio.enviar(), 0);
});

test('liberação que nunca concluiu não trava a fila', async () => {
  const db = bancoDeTeste();
  const ids: string[] = [];
  const envio = new EnvioSchoollsys(db, 'https://exemplo', 'token', async (_u, _t, ev) => void ids.push(...ev.map((e) => e.id)), () => em('08:00'));
  evento(db, 1, 'liberado', 'entrada', '07:10:00'); // caiu a energia no meio do giro
  const depois = evento(db, 1, 'passou', 'entrada', '07:12:00');
  assert.equal(await envio.enviar(), 1);
  assert.deepEqual(ids.map((x) => Number(x.split('-')[1])), [depois]);
});

test('sem internet: guarda na fila e manda tudo depois, sem perder', async () => {
  const db = bancoDeTeste();
  let fora = true;
  const recebidos: string[] = [];
  const envio = new EnvioSchoollsys(db, 'https://exemplo', 'token', async (_u, _t, ev) => {
    if (fora) throw new Error('fetch failed');
    recebidos.push(...ev.map((e) => e.id));
  });
  for (let i = 0; i < 450; i++) evento(db, 1, 'passou', i % 2 ? 'saida' : 'entrada');

  const t0 = 1_000_000;
  assert.equal(await envio.enviar(t0), 0);
  assert.equal(envio.estado().ultimoErro, 'fetch failed');
  assert.equal(envio.estado().pendentes, 450);
  fora = false;
  // espera antes de tentar de novo
  assert.equal(await envio.enviar(t0 + 1_000), 0);
  assert.equal(await envio.enviar(t0 + 16_000), 450);
  assert.equal(recebidos.length, 450);
  const num = (x: string) => Number(x.split('-')[1]);
  assert.deepEqual(recebidos.map(num), recebidos.map(num).sort((a, b) => a - b));
  assert.equal(new Set(recebidos.map((x) => x.split('-')[0])).size, 1);
  assert.equal(envio.estado().ultimoErro, null);
});

test('desligado sem URL e token', async () => {
  const db = bancoDeTeste();
  const envio = new EnvioSchoollsys(db, undefined, undefined, async () => assert.fail('não deveria enviar'));
  evento(db, 1, 'passou');
  assert.equal(envio.ativo, false);
  assert.equal(await envio.enviar(), 0);
  assert.equal(envio.estado().pendentes, 0);
});
