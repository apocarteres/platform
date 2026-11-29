import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { send, sendTarget } from '../lib/send.mjs';

test('адрес: https или http только на localhost', () => {
  assert.ok(sendTarget('https://intake.example/e2e'));
  assert.ok(sendTarget('http://127.0.0.1:9000/x'));
  assert.equal(sendTarget('http://intake.example/x'), null);
  assert.equal(sendTarget('не адрес'), null);
});

test('без адреса — только файлы, без запроса', async () => {
  const msg = await send('{}', {}, () => assert.fail('запроса быть не должно'));
  assert.match(msg, /не задано/);
});

test('http не на localhost — отказ без запроса', async () => {
  const msg = await send('{}', { E2E_TIMING_URL: 'http://intake.example/' }, () => assert.fail('запроса быть не должно'));
  assert.match(msg, /только https/);
});

test('ключ из файла — заголовок Bearer, тело — строка записи', async () => {
  const file = join(mkdtempSync(join(tmpdir(), 'e2e-timing-')), 'token');
  writeFileSync(file, 'секрет\n');
  let seen;
  const msg = await send('{"a":1}', { E2E_TIMING_URL: 'https://intake.example/e2e', E2E_TIMING_TOKEN_FILE: file },
    async (url, init) => { seen = { url: String(url), init }; return { ok: true, status: 204 }; });
  assert.equal(msg, '[e2e-timing] отправлено в наблюдение: 204');
  assert.equal(seen.url, 'https://intake.example/e2e');
  assert.equal(seen.init.method, 'POST');
  assert.equal(seen.init.body, '{"a":1}');
  assert.equal(seen.init.headers['Authorization'], 'Bearer секрет');
});

test('отказ приёма и сбой сети прогон не роняют', async () => {
  const env = { E2E_TIMING_URL: 'https://intake.example/e2e' };
  assert.match(await send('{}', env, async () => ({ ok: false, status: 401 })), /не отправлено.*HTTP 401/);
  assert.match(await send('{}', env, async () => { throw new TypeError('fetch failed'); }), /не отправлено.*TypeError: fetch failed/);
  assert.match(await send('{}', { ...env, E2E_TIMING_TOKEN_FILE: '/нет/файла' }, async () => ({ ok: true })), /не отправлено/);
});

const secretFile = (dir, name, value) => {
  const file = join(dir, name);
  writeFileSync(file, value + '\n');
  return file;
};

test('свой User-Agent — всегда, с версией пакета', async () => {
  let seen;
  await send('{}', { E2E_TIMING_URL: 'https://intake.example/e2e' }, async (url, init) => { seen = init; return { ok: true, status: 204 }; });
  assert.match(seen.headers['User-Agent'], /^e2e-timing\/\d+\.\d+\.\d+/);
  assert.equal(seen.headers['CF-Access-Client-Id'], undefined);
  assert.equal(seen.headers['CF-Access-Client-Secret'], undefined);
});

test('сервисный ключ Access — два заголовка из файлов вместе с Bearer', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'e2e-timing-'));
  const env = {
    E2E_TIMING_URL: 'https://intake.example/e2e',
    E2E_TIMING_TOKEN_FILE: secretFile(dir, 'token', 'ключ'),
    E2E_TIMING_ACCESS_ID_FILE: secretFile(dir, 'id', 'cf-id.access'),
    E2E_TIMING_ACCESS_SECRET_FILE: secretFile(dir, 'secret', 'cf-секрет'),
  };
  let seen;
  const msg = await send('{}', env, async (url, init) => { seen = init; return { ok: true, status: 204 }; });
  assert.equal(msg, '[e2e-timing] отправлено в наблюдение: 204');
  assert.equal(seen.headers['Authorization'], 'Bearer ключ');
  assert.equal(seen.headers['CF-Access-Client-Id'], 'cf-id.access');
  assert.equal(seen.headers['CF-Access-Client-Secret'], 'cf-секрет');
});

test('сервисный ключ Access задаётся парой — иначе отказ без запроса', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'e2e-timing-'));
  const msg = await send('{}', { E2E_TIMING_URL: 'https://intake.example/e2e', E2E_TIMING_ACCESS_ID_FILE: secretFile(dir, 'id', 'x') },
    () => assert.fail('запроса быть не должно'));
  assert.match(msg, /задаются вместе/);
});

test('значения ключей в сообщение о сбое не попадают', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'e2e-timing-'));
  const env = {
    E2E_TIMING_URL: 'https://intake.example/e2e',
    E2E_TIMING_TOKEN_FILE: secretFile(dir, 'token', 'ключ-1'),
    E2E_TIMING_ACCESS_ID_FILE: secretFile(dir, 'id', 'id-2'),
    E2E_TIMING_ACCESS_SECRET_FILE: secretFile(dir, 'secret', 'секрет-3'),
  };
  const msg = await send('{}', env, async (url, init) => {
    throw new TypeError(`invalid header ${init.headers['Authorization']} ${init.headers['CF-Access-Client-Id']} ${init.headers['CF-Access-Client-Secret']}`);
  });
  assert.match(msg, /не отправлено.*TypeError/);
  for (const v of ['ключ-1', 'id-2', 'секрет-3']) assert.ok(!msg.includes(v), msg);
  const missing = await send('{}', { ...env, E2E_TIMING_ACCESS_SECRET_FILE: join(dir, 'нет') }, () => assert.fail('запроса быть не должно'));
  assert.match(missing, /не отправлено/);
  for (const v of ['ключ-1', 'id-2']) assert.ok(!missing.includes(v), missing);
});
