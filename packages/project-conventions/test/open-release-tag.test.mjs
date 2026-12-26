import assert from 'node:assert/strict';
import test from 'node:test';
import path from 'node:path';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { findExpandDebts, findUnlabelledMigrations } from '../lib/migrations.mjs';
import { closeRelease, finishRelease, openRelease } from '../lib/store/cycle.mjs';
import { project } from './store-project.mjs';

// REQ-STORE-029, REQ-DEPLOYMENT-027
const DIRECTORY = 'db/migration';
const CONTRACT_FILE = `${DIRECTORY}/V2__drop.sql`;

async function shop() {
  const p = await project({ extra: { deployment: { withoutDowntime: { migrations: DIRECTORY, expandReleases: 1 } } } });
  process.env.STORE_READ = p.env.STORE_READ;
  p.store.add('SHOP-OPS-001', { status: 'done' });
  let tasks = 0;
  return {
    ...p,
    async work(files = {}) {
      tasks += 1;
      const id = `SHOP-OPS-10${tasks}`;
      p.store.add(id, { status: 'in_progress' });
      await mkdir(path.join(p.root, DIRECTORY), { recursive: true });
      for (const [name, label] of Object.entries(files)) {
        await writeFile(path.join(p.root, DIRECTORY, name), `-- migration: ${label}\nselect 1;\n`);
      }
      await p.commit(`${id} Работа`);
    },
    open: () => openRelease(p.root, p.context(), { tickets: [] }),
    async close(reason = null) {
      await p.attest();
      return closeRelease(p.root, p.context(), { reason });
    },
    finish: () => finishRelease(p.root, p.context(), { note: 'раскатано' }),
    debts: () => findExpandDebts(p.root, p.config),
    early: async () => (await findUnlabelledMigrations(p.root, p.config)).get(CONTRACT_FILE)?.[0].text ?? null,
  };
}

// REQ-DEPLOYMENT-027, REQ-STORE-029
test('срок expand не считает тег открытого выпуска: до раската выпуск перезакрывается, после — долг просрочен', async () => {
  const p = await shop();
  try {
    await p.work({ 'V1__rename.sql': 'expand' });
    await p.open();
    assert.equal((await p.close()).closed, true);
    assert.equal((await p.finish()).finished, true);

    await p.work();
    await p.open();
    let debts = await p.debts();
    assert.deepEqual(debts.problems, [], 'до тега');
    assert.match(debts.advisories[0], /остаётся выпусков 1/);

    const closed = await p.close();
    assert.equal(closed.closed, true, String(closed.problems));
    debts = await p.debts();
    assert.deepEqual(debts.problems, [], 'после тега: он ещё не раскатан');
    assert.match(debts.advisories[0], /остаётся выпусков 1/);

    await p.work();
    const reclosed = await p.close('починка раската');
    assert.equal(reclosed.closed, true, String(reclosed.problems));

    assert.equal((await p.finish()).finished, true);
    assert.match((await p.debts()).problems[0], /просрочена: .*V1__rename\.sql прошёл выпусков 2/, 'после раската');
  } finally {
    await p.stop();
  }
});

// REQ-DEPLOYMENT-027, REQ-STORE-029
test('contract не проходит, пока его expand только в теге открытого выпуска, и проходит после раската', async () => {
  const p = await shop();
  try {
    await p.work({ 'V1__rename.sql': 'expand' });
    await p.open();
    await p.work({ 'V2__drop.sql': 'contract V1' });
    assert.match(await p.early(), /contract раньше выпуска с .*V1__rename\.sql/, 'до тега');

    await rm(path.join(p.root, CONTRACT_FILE));
    await p.commit('SHOP-OPS-102 Без сужения');
    assert.equal((await p.close()).closed, true);

    await p.work({ 'V2__drop.sql': 'contract V1' });
    assert.match(await p.early(), /тег 2026\.11\.1 открытого выпуска ещё не раскатан/, 'после тега');
    const refused = await p.close('вместе с сужением');
    assert.equal(refused.closed, false);
    assert.match(refused.problems.join('\n'), /V2__drop\.sql: contract раньше выпуска с .*V1__rename\.sql/);

    assert.equal((await p.finish()).finished, true);
    assert.equal(await p.early(), null, 'после раската');
    await p.open();
    const next = await p.close();
    assert.equal(next.closed, true, String(next.problems));
  } finally {
    await p.stop();
  }
});

// REQ-STORE-029
test('без ответа хранилища проверка на границе не краснеет, а называет непроверенное', async () => {
  const p = await shop();
  try {
    await p.work({ 'V1__rename.sql': 'expand' });
    await p.open();
    await p.close();
    await p.finish();
    await p.work();
    await p.open();
    assert.equal((await p.close()).closed, true);

    const silent = { ...p.config, store: { ...p.config.store, url: 'http://127.0.0.1:1' } };
    let debts = await findExpandDebts(p.root, silent);
    assert.deepEqual(debts.problems, []);
    assert.match(debts.advisories[0], /V1__rename\.sql .*тег 2026\.11\.2 .*не проверено: Хранилище .* не отвечает/);

    delete process.env.STORE_READ;
    delete process.env.STORE_WRITE;
    debts = await p.debts();
    assert.deepEqual(debts.problems, []);
    assert.match(debts.advisories[0], /не проверено: Ключа хранилища нет в окружении/);
  } finally {
    await p.stop();
  }
});

// REQ-STORE-029
test('без ответа хранилища contract на границе проходит и называется непроверенным', async () => {
  const p = await shop();
  try {
    await p.work({ 'V1__rename.sql': 'expand' });
    await p.open();
    assert.equal((await p.close()).closed, true);
    await p.work({ 'V2__drop.sql': 'contract V1' });

    const silent = { ...p.config, store: { ...p.config.store, url: 'http://127.0.0.1:1' } };
    assert.equal((await findUnlabelledMigrations(p.root, silent)).size, 0);
    assert.match((await findExpandDebts(p.root, silent)).advisories.join('\n'),
      /V2__drop\.sql .*V1__rename\.sql.* тег 2026\.11\.1, не проверено/);
  } finally {
    await p.stop();
  }
});

// REQ-STORE-029
test('вне границы проверка хранилище не спрашивает', async () => {
  const p = await shop();
  try {
    await p.work({ 'V1__rename.sql': 'expand' });
    await p.open();
    await p.close();
    await p.finish();
    const before = p.store.state.requests.length;
    await p.work();
    assert.match((await p.debts()).advisories[0], /остаётся выпусков 1/);
    assert.equal(p.store.state.requests.length, before, 'ни одного запроса');
  } finally {
    await p.stop();
  }
});
