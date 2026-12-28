import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

// REQ-RELEASE-003, REQ-RELEASE-011
export const RECEIPT_DIR = 'target/verify';

export function receiptPath(root, commit) {
  return path.join(root, RECEIPT_DIR, `${commit}.json`);
}

export async function writeReceipt(root, receipt) {
  const file = receiptPath(root, receipt.commit);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, `${JSON.stringify(receipt, null, 2)}\n`);
  return file;
}

// REQ-RELEASE-027
export function attested(receipt) {
  const run = receipt?.run;
  return typeof run?.command === 'string' && run.command.trim() !== '' && run.exitCode === 0;
}

// REQ-QUALITY-003, REQ-RELEASE-003
export function uncovered(receipt, checks) {
  const passed = receipt.checks ?? [];
  return checks.filter((one) => !passed.includes(one) && !(one === 'check' && passed.includes('verify')));
}

// REQ-RELEASE-003
export function uncoveredProblem(receipt, commit) {
  return `Расписка для ${commit.slice(0, 8)} не покрывает verify: наблюдались только ${(receipt.checks ?? []).join(', ')}.`
    + ' Пройдите verify и запишите расписку: conventions receipt --checks verify -- <команда набора>';
}

export async function readReceipt(root, commit) {
  try {
    return JSON.parse(await readFile(receiptPath(root, commit), 'utf8'));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return null;
  }
}

// REQ-RELEASE-045
export async function recordedReceipts(root) {
  let names;
  try {
    names = await readdir(path.join(root, RECEIPT_DIR));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return [];
  }
  const found = [];
  for (const name of names.filter((one) => one.endsWith('.json')).sort()) {
    const receipt = await readReceipt(root, path.basename(name, '.json'));
    if (receipt?.commit !== undefined) found.push(receipt);
  }
  return found.sort((one, other) => String(other.completedAt).localeCompare(String(one.completedAt)));
}

// REQ-RELEASE-045
export async function receiptFor(root, commit, { treeOf, checks = ['verify'] }) {
  const serves = (receipt) => attested(receipt) && uncovered(receipt, checks).length === 0;
  const exact = await readReceipt(root, commit);
  if (exact !== null && serves(exact)) return { receipt: exact, carriedFrom: null };
  const tree = await treeOf(commit);
  for (const candidate of await recordedReceipts(root)) {
    if (candidate.commit === commit || !serves(candidate)) continue;
    let theirs;
    try {
      theirs = await treeOf(candidate.commit);
    } catch {
      continue;
    }
    if (theirs === tree) return { receipt: candidate, carriedFrom: candidate.commit };
  }
  return { receipt: exact, carriedFrom: null };
}

// REQ-QUALITY-004, REQ-RELEASE-045
export async function attestation(root, commit, { treeOf, checks = ['verify'] }) {
  const { receipt, carriedFrom } = await receiptFor(root, commit, { treeOf, checks });
  if (receipt === null || !attested(receipt)) {
    return { attested: false, reason: `расписки о пройденном ${checks.join(', ')} на дерево кода ${commit.slice(0, 8)} нет` };
  }
  const missing = uncovered(receipt, checks);
  if (missing.length > 0) {
    return { attested: false, reason: `расписка ${receipt.commit.slice(0, 8)} не покрывает наборы: ${missing.join(', ')}` };
  }
  return { attested: true, receipt, carriedFrom };
}
