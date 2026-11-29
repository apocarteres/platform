// REQ-E2E-TIMING-005, REQ-E2E-TIMING-006, REQ-E2E-TIMING-007
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';

const LOCAL = new Set(['localhost', '127.0.0.1', '[::1]']);
export const SEND_TIMEOUT_MS = 10_000;
export const USER_AGENT = 'e2e-timing/' + JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;

export function sendTarget(url) {
  let u;
  try { u = new URL(url); } catch { return null; }
  return u.protocol === 'https:' || (u.protocol === 'http:' && LOCAL.has(u.hostname)) ? u : null;
}

const fileOf = (env, name) => (env[name] ?? '').trim();
const readSecret = (file) => readFileSync(file.replace(/^~(?=\/)/, homedir()), 'utf8').trim();

function hide(text, secrets) {
  return secrets.filter(Boolean).reduce((t, s) => t.split(s).join('***'), String(text));
}

export async function send(line, env = process.env, fetchImpl = fetch) {
  const url = (env['E2E_TIMING_URL'] ?? '').trim();
  if (!url) return '[e2e-timing] наблюдение не задано (E2E_TIMING_URL) — только файлы';
  const target = sendTarget(url);
  if (!target) return '[e2e-timing] не отправлено: E2E_TIMING_URL — только https (http — только localhost)';
  const tokenFile = fileOf(env, 'E2E_TIMING_TOKEN_FILE');
  const idFile = fileOf(env, 'E2E_TIMING_ACCESS_ID_FILE');
  const secretFile = fileOf(env, 'E2E_TIMING_ACCESS_SECRET_FILE');
  if (Boolean(idFile) !== Boolean(secretFile)) {
    return '[e2e-timing] не отправлено: E2E_TIMING_ACCESS_ID_FILE и E2E_TIMING_ACCESS_SECRET_FILE задаются вместе';
  }
  const headers = { 'Content-Type': 'application/json', 'User-Agent': USER_AGENT };
  const secrets = [];
  try {
    if (tokenFile) secrets.push(readSecret(tokenFile));
    if (idFile) secrets.push(readSecret(idFile), readSecret(secretFile));
    if (tokenFile) headers['Authorization'] = 'Bearer ' + secrets[0];
    if (idFile) {
      headers['CF-Access-Client-Id'] = secrets.at(-2);
      headers['CF-Access-Client-Secret'] = secrets.at(-1);
    }
    const r = await fetchImpl(target, { method: 'POST', headers, body: line, signal: AbortSignal.timeout(SEND_TIMEOUT_MS) });
    return r.ok ? `[e2e-timing] отправлено в наблюдение: ${r.status}` : `[e2e-timing] не отправлено в наблюдение: HTTP ${r.status}`;
  } catch (e) {
    return hide(`[e2e-timing] не отправлено в наблюдение: ${e?.name ?? 'Error'}: ${e?.message ?? e}`, secrets);
  }
}
