import { execFile } from 'node:child_process';
import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { CONFIG_FILE, readConfig } from './config.mjs';
import { externalStore } from './store/config.mjs';
import { storeClient } from './store/client.mjs';
import { releaseTags } from './store/tags.mjs';
import { releaseTag, releases } from './release/documents.mjs';
import { environmentWithoutGit, headCommit } from './release/git.mjs';
import { changeSets, isChangelog, setCarriedAt } from './changelog.mjs';

const run = promisify(execFile);

// REQ-DEPLOYMENT-026
export const DEFAULT_EXPAND_RELEASES = 2;

// REQ-DEPLOYMENT-026
export const KINDS = ['additive', 'expand', 'contract', 'breaking'];

// REQ-DEPLOYMENT-026
const LABEL = /^\s*--\s*migration:\s*(\S+)(?:\s+(\S+))?\s*$/;

// REQ-DEPLOYMENT-025, REQ-DEPLOYMENT-026
export function withoutDowntime(config) {
  const declared = config.deployment?.withoutDowntime;
  if (declared === undefined) return { declared: false, problems: [] };
  const problems = [];
  if (typeof declared?.migrations !== 'string' || declared.migrations.length === 0) {
    problems.push('deployment.withoutDowntime.migrations не назван: укажите каталог переходов базы');
  }
  const releasesAllowed = declared?.expandReleases ?? DEFAULT_EXPAND_RELEASES;
  if (!Number.isInteger(releasesAllowed) || releasesAllowed < 1) {
    problems.push(`deployment.withoutDowntime.expandReleases=${JSON.stringify(declared?.expandReleases)}: целое число выпусков от 1; бессрочного долга нет`);
  }
  const instances = declared?.instances ?? [];
  if (!Array.isArray(instances) || instances.some((one) => typeof one !== 'string' || !/^[a-z0-9][a-z0-9-]*$/.test(one))) {
    problems.push('deployment.withoutDowntime.instances: перечень имён экземпляров — строчные буквы, цифры и дефис');
  }
  return { declared: true, migrations: declared?.migrations, expandReleases: releasesAllowed, instances, problems };
}

// REQ-DEPLOYMENT-026
export function labelOf(source) {
  const first = source.split('\n').find((line) => line.trim().length > 0) ?? '';
  const match = LABEL.exec(first);
  if (match === null) return null;
  return { kind: match[1], target: match[2] ?? null };
}

// REQ-DEPLOYMENT-026
function identities(file) {
  const stem = path.basename(file).replace(/\.[^.]+$/, '');
  return { version: stem.split('__')[0], names: new Set([stem, stem.split('__')[0]]) };
}

// REQ-DEPLOYMENT-026
export async function migrations(root, directory) {
  // REQ-DATA-ACCESS-007
  if (isChangelog(directory)) return changeSets(root, directory, KINDS);
  let entries;
  try {
    entries = await readdir(path.join(root, directory), { recursive: true, withFileTypes: true });
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
  const found = [];
  for (const entry of entries.filter((one) => one.isFile() && one.name.endsWith('.sql'))) {
    const file = path.relative(root, path.join(entry.parentPath, entry.name)).split(path.sep).join('/');
    found.push({ file, label: labelOf(await readFile(path.join(root, file), 'utf8')), ...identities(file) });
  }
  return found.sort((one, other) => one.file.localeCompare(other.file));
}

// REQ-DEPLOYMENT-026
async function presentAt(root, commit, file) {
  try {
    await run('git', ['-C', root, 'cat-file', '-e', `${commit}:${file}`], { env: environmentWithoutGit() });
    return true;
  } catch {
    return false;
  }
}

// REQ-DEPLOYMENT-027, REQ-STORE-019
async function releasedCommits(root) {
  const config = await readConfig(root);
  if (await externalStore(root, config) !== null) return releaseTags(root, config.release?.scheme ?? 'date');
  return (await releases(root))
    .filter((release) => release.metadata.get('status') === 'released' && release.metadata.get('commit') !== undefined)
    .map((release) => ({ commit: release.metadata.get('commit') }));
}

// REQ-STORE-029
async function openReleaseReader(root, config) {
  const store = await externalStore(root, config);
  if (store === null) return null;
  let answer = null;
  return () => answer ??= storeClient(store).openRelease().then(
    ({ release }) => ({ tag: release === null ? null : releaseTag(release.id, config.release?.scheme ?? 'date') }),
    (failure) => ({ unverified: failure.message }),
  );
}

// REQ-DEPLOYMENT-029, REQ-STORE-019
async function releasedBeforeRollout(root, tag) {
  const config = await readConfig(root);
  const released = await releasedCommits(root);
  let rolledOut = null;
  if (tag !== null) {
    const named = (await releaseTags(root, config.release?.scheme ?? 'date')).find((one) => one.tag === tag);
    if (named === undefined) return { problem: `тега выпуска ${tag} нет: назовите ключом --tag тег, который развёртывается` };
    rolledOut = named.commit;
  } else if (released.length > 0 && await externalStore(root, config) !== null) {
    rolledOut = await headCommit(root);
  }
  return { released: released.filter((one) => one.commit !== rolledOut) };
}

// REQ-DEPLOYMENT-027
async function releasesCarrying(root, migration, released) {
  const carrying = [];
  for (const release of released) {
    const { commit } = release;
    const carried = migration.set === undefined ? await presentAt(root, commit, migration.file) : await setCarriedAt(root, commit, migration);
    if (carried) carrying.push(release);
  }
  return carrying;
}

// REQ-DEPLOYMENT-026
function wording(migration) {
  return migration.set === undefined
    ? { what: 'переход', unlabelled: `переход без метки: первая строка -- migration: ${KINDS.join(' | ')}`,
      pair: 'contract не называет закрываемый expand: -- migration: contract <переход>', noun: 'перехода', due: (target) => `Выпустите переход с первой строкой -- migration: contract ${target}` }
    : { what: 'набор', unlabelled: 'набор без метки: labels — additive | expand | contract, closes-<набор> | breaking',
      pair: 'contract не называет закрываемый expand: labels — contract, closes-<набор>', noun: 'набора', due: (target) => `Выпустите парный набор с labels: contract, closes-${target}` };
}

// REQ-DEPLOYMENT-026
function nameOf(migration) {
  return migration.set ?? migration.file;
}

// REQ-DEPLOYMENT-026
function missing(location) {
  return isChangelog(location)
    ? `журнала переходов ${location} нет: назовите существующий журнал Liquibase в deployment.withoutDowntime.migrations`
    : `каталога переходов ${location} нет: назовите существующий в deployment.withoutDowntime.migrations`;
}

// REQ-DEPLOYMENT-026
function contractProblem(migration, all) {
  const words = wording(migration);
  if (migration.label.target === null) return words.pair;
  const target = all.find((one) => one.names.has(migration.label.target));
  if (target === undefined) return `contract называет ${migration.label.target}, а такого ${words.noun} нет`;
  if (target.label?.kind !== 'expand') return `contract называет ${nameOf(target)}, а это не expand`;
  return null;
}

// REQ-DEPLOYMENT-027, REQ-STORE-029
async function contractStanding(root, expand, released, openRelease) {
  const carrying = await releasesCarrying(root, expand, released);
  if (carrying.length === 0) return { early: true };
  if (carrying.length > 1 || openRelease === null) return { early: false };
  const open = await openRelease();
  if (open.unverified !== undefined) return { early: false, unverified: open.unverified, tag: carrying[0].tag };
  return open.tag === carrying[0].tag ? { early: true, tag: open.tag } : { early: false };
}

// REQ-DEPLOYMENT-027
function earlyContract(expand, tag) {
  return `contract раньше выпуска с ${expand.set === undefined ? expand.file : `набором ${expand.set}`}: сужать можно, когда расширение уже развёрнуто`
    + (tag === undefined ? '' : ` — тег ${tag} открытого выпуска ещё не раскатан`);
}

// REQ-DEPLOYMENT-027
function contractPairs(all) {
  return all.filter((one) => one.label?.kind === 'contract' && contractProblem(one, all) === null)
    .map((contract) => ({ contract, expand: all.find((one) => one.names.has(contract.label.target)) }));
}

// REQ-DEPLOYMENT-026
export async function findUnlabelledMigrations(root, config) {
  const declared = withoutDowntime(config);
  if (!declared.declared) return new Map();
  if (declared.problems.length > 0) return new Map([[CONFIG_FILE, declared.problems.map((text) => ({ line: 1, text }))]]);
  const found = await migrations(root, declared.migrations);
  if (found === null) return new Map([[CONFIG_FILE, [{ line: 1, text: missing(declared.migrations) }]]]);
  const violations = new Map();
  for (const broken of found.filter((one) => one.problem !== undefined)) violations.set(broken.file, [{ line: 1, text: broken.problem }]);
  const all = found.filter((one) => one.problem === undefined);
  const released = await releasedCommits(root);
  const openRelease = await openReleaseReader(root, config);
  for (const migration of all) {
    let text = null;
    if (migration.label === null) text = wording(migration).unlabelled;
    else if (!KINDS.includes(migration.label.kind)) {
      text = migration.set === undefined ? `метка ${migration.label.kind} неизвестна: ${KINDS.join(', ')}`
        : `метки ${migration.label.kind} нет среди ${KINDS.join(', ')}`;
    } else if (migration.label.kind === 'contract') {
      text = contractProblem(migration, all);
      // REQ-DEPLOYMENT-027
      if (text === null) {
        const expand = all.find((one) => one.names.has(migration.label.target));
        const standing = await contractStanding(root, expand, released, openRelease);
        if (standing.early) text = earlyContract(expand, standing.tag);
      }
    }
    if (text !== null) violations.set(migration.file, [{ line: 1, text }]);
  }
  return violations;
}

// REQ-DEPLOYMENT-027, REQ-STORE-029
export async function findExpandDebts(root, config, { openRelease } = {}) {
  const declared = withoutDowntime(config);
  if (!declared.declared || declared.problems.length > 0) return { problems: [], advisories: [] };
  const all = (await migrations(root, declared.migrations) ?? []).filter((one) => one.problem === undefined);
  const closed = new Set(all.filter((one) => one.label?.kind === 'contract' && one.label.target !== null)
    .map((one) => all.find((other) => other.names.has(one.label.target))?.file).filter(Boolean));
  const released = await releasedCommits(root);
  const ask = openRelease ?? await openReleaseReader(root, config);
  const problems = [];
  const advisories = [];
  for (const expand of all.filter((one) => one.label?.kind === 'expand' && !closed.has(one.file))) {
    let carrying = await releasesCarrying(root, expand, released);
    // REQ-STORE-029
    if (ask !== null && carrying.length === declared.expandReleases + 1) {
      const open = await ask();
      if (open.unverified !== undefined) {
        advisories.push(`Временная совместимость: ${expand.file} ждёт парного contract; срок вышел, если тег ${carrying[0].tag}`
          + ` уже раскатан, а это не проверено: ${open.unverified}. ${wording(expand).due(expand.version)}`);
        continue;
      }
      carrying = carrying.filter((one) => one.tag !== open.tag);
    }
    const carried = carrying.length;
    if (carried === 0) {
      advisories.push(`Временная совместимость: ${expand.file} ещё не выпущен; парный contract — в выпуске после него`);
      continue;
    }
    const remaining = declared.expandReleases + 1 - carried;
    if (remaining <= 0) {
      problems.push(`Временная совместимость просрочена: ${expand.file} прошёл выпусков ${carried}, после выпуска с ним`
        + ` срок ${declared.expandReleases}. ${wording(expand).due(expand.version)}`);
      continue;
    }
    advisories.push(`Временная совместимость: ${expand.file} ждёт парного contract, остаётся выпусков ${remaining}`);
  }
  for (const { contract, expand } of ask === null ? [] : contractPairs(all)) {
    const standing = await contractStanding(root, expand, released, ask);
    if (standing.unverified === undefined) continue;
    advisories.push(`Временная совместимость: ${contract.file} сужает после ${expand.file}; раскатан ли тег ${standing.tag},`
      + ` не проверено: ${standing.unverified}`);
  }
  return { problems, advisories };
}

// REQ-STORE-029
export async function findContractsAhead(root, config, { openRelease }) {
  const declared = withoutDowntime(config);
  if (!declared.declared || declared.problems.length > 0) return [];
  const all = (await migrations(root, declared.migrations) ?? []).filter((one) => one.problem === undefined);
  const released = await releasedCommits(root);
  const problems = [];
  for (const { contract, expand } of contractPairs(all)) {
    const standing = await contractStanding(root, expand, released, openRelease);
    if (standing.early && standing.tag !== undefined) problems.push(`${contract.file}: ${earlyContract(expand, standing.tag)}`);
  }
  return problems;
}

// REQ-DEPLOYMENT-029
export async function unreleasedMigrations(root, config, { tag = null } = {}) {
  const declared = withoutDowntime(config);
  if (!declared.declared) {
    return { problems: ['развёртывание без простоя не объявлено: объявите раздел deployment.withoutDowntime с каталогом переходов migrations (REQ-DEPLOYMENT-025)'] };
  }
  if (declared.problems.length > 0) return { problems: declared.problems };
  const found = await migrations(root, declared.migrations);
  if (found === null) return { problems: [missing(declared.migrations)] };
  const broken = found.filter((one) => one.problem !== undefined);
  if (broken.length > 0) return { problems: broken.map((one) => one.problem) };
  const { released, problem } = await releasedBeforeRollout(root, tag);
  if (problem !== undefined) return { problems: [problem] };
  const unreleased = [];
  for (const migration of found) {
    if ((await releasesCarrying(root, migration, released)).length === 0) unreleased.push(migration);
  }
  const unlabelled = unreleased.filter((one) => one.label === null || !KINDS.includes(one.label.kind));
  if (unlabelled.length > 0) {
    return {
      problems: unlabelled.map((one) => `${one.file}: ${wording(one).what} без метки — порядок развёртывания не выбрать; ${wording(one).unlabelled}`),
    };
  }
  const order = unreleased.some((one) => one.label.kind === 'breaking') ? 'downtime' : 'switch';
  return {
    problems: [],
    lines: [...unreleased.map((one) => `migration=${one.file} kind=${one.label.kind}`), `order=${order}`],
  };
}
