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
    async refused() {
      const refused = await this.close();
      assert.equal(refused.closed, false);
      return refused.problems.join('\n');
    },
    early: async () => (await findUnlabelledMigrations(p.root, p.config)).get(CONTRACT_FILE)?.[0].text ?? null,
  };
}

// REQ-DEPLOYMENT-027, REQ-STORE-029
test('срок expand не считает тег открытого выпуска: до раската выпуск перезакрывается, после — долг держит следующий', async () => {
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
    assert.deepEqual(debts.problems, [], 'после тега: раскатан ли он, проверка не знает');
    assert.match(debts.advisories[0], /V1__rename\.sql .*если тег 2026\.11\.2 уже раскатан, — это решает закрытие выпуска/);

    await p.work();
    const reclosed = await p.close('починка раската');
    assert.equal(reclosed.closed, true, String(reclosed.problems));

    assert.equal((await p.finish()).finished, true);
    await p.work();
    await p.open();
    assert.match(await p.refused(), /просрочена: .*V1__rename\.sql прошёл выпусков 2/, 'после раската');
  } finally {
    await p.stop();
  }
});

// REQ-DEPLOYMENT-027, REQ-STORE-029
test('contract не выходит, пока его expand только в теге открытого выпуска, и выходит после раската', async () => {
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
    assert.equal(await p.early(), null, 'после тега проверка не краснеет');
    assert.match((await p.debts()).advisories.join('\n'),
      /V2__drop\.sql сужает после .*V1__rename\.sql, а тот есть только в теге 2026\.11\.1: раскатан ли он, решает закрытие выпуска/);
    await p.attest();
    const refused = await closeRelease(p.root, p.context(), { reason: 'вместе с сужением' });
    assert.equal(refused.closed, false);
    assert.match(refused.problems.join('\n'), /V2__drop\.sql: contract раньше выпуска с .*тег 2026\.11\.1 открытого выпуска ещё не раскатан/);

    assert.equal((await p.finish()).finished, true);
    await p.open();
    const next = await p.close();
    assert.equal(next.closed, true, String(next.problems));
  } finally {
    await p.stop();
  }
});

// REQ-STORE-012, REQ-STORE-029
test('проверка правил к хранилищу не обращается и на границе', async () => {
  const p = await shop();
  try {
    await p.work({ 'V1__rename.sql': 'expand' });
    await p.open();
    assert.equal((await p.close()).closed, true);
    const before = p.store.state.requests.length;
    await p.debts();
    await p.work({ 'V2__drop.sql': 'contract V1' });
    await p.debts();
    await p.early();
    assert.equal(p.store.state.requests.length, before);
  } finally {
    await p.stop();
  }
});
