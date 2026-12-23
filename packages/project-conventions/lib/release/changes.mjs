import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { promisify } from 'node:util';
import { environmentWithoutGit } from './git.mjs';
import { surfaceAt } from './surface.mjs';

const run = promisify(execFile);

// REQ-PUBLISHING-015
export const CHANGES_FILE = 'changes.json';

// REQ-PUBLISHING-015
export const COST_SECTION = '## Цена обновления';

// REQ-PUBLISHING-015, REQ-STORE-020
export const DECLARED_FILE = 'packages/project-conventions/declared-changes.json';

// REQ-PUBLISHING-015
function difference(before, after, key = (one) => one) {
  const had = new Set(before.map(key));
  const has = new Set(after.map(key));
  return {
    added: after.filter((one) => !had.has(key(one))),
    removed: before.filter((one) => !has.has(key(one))),
  };
}

// REQ-PUBLISHING-015
function keysDifference(before, after) {
  const added = [];
  const removed = [];
  for (const command of new Set([...Object.keys(before), ...Object.keys(after)])) {
    if (!(command in before) || !(command in after)) continue;
    const change = difference(before[command], after[command]);
    added.push(...change.added.map((key) => `${command} ${key}`));
    removed.push(...change.removed.map((key) => `${command} ${key}`));
  }
  return { added, removed };
}

// REQ-PUBLISHING-015
export function changesBetween(before, after) {
  return {
    rules: difference(before.rules, after.rules, (one) => one.id),
    commands: difference(before.commands, after.commands),
    subcommands: difference(before.subcommands, after.subcommands),
    keys: keysDifference(before.keys, after.keys),
    clauses: difference(before.clauses, after.clauses),
    obligations: difference(before.obligations, after.obligations, (one) => one.id),
    // REQ-AUTH-020
    contract: difference(before.contract ?? [], after.contract ?? []),
    // REQ-DEPS-010
    components: componentChanges(before.components ?? [], after.components ?? []),
    // REQ-AUTH-020
    schemasBefore: [...new Set((before.contract ?? []).map((entry) => schemaOf(entry, 'поле')).filter(Boolean))],
  };
}

// REQ-DEPS-010
function componentChanges(before, after) {
  const was = new Map(before.map((one) => [one.id, one.version]));
  const lines = [];
  for (const one of after) {
    const previous = was.get(one.id);
    if (previous === undefined) lines.push(`${one.id} закреплено ядром: ${one.version}`);
    else if (previous !== one.version) lines.push(`${one.id} ${previous} → ${one.version}`);
  }
  const kept = new Set(after.map((one) => one.id));
  for (const one of before) if (!kept.has(one.id)) lines.push(`${one.id} ${one.version}: закрепление снято`);
  return lines;
}

// REQ-PUBLISHING-004, REQ-PUBLISHING-015
export function breakingReasons(changes, declared = []) {
  return [
    ...changes.rules.added.filter((rule) => rule.level === 'директива' && rule.enabledBy === undefined)
      .map((rule) => `новое правило-директива ${rule.id}: check потребителя может стать красным`),
    ...changes.commands.removed.map((name) => `снята команда conventions ${name}`),
    ...changes.subcommands.removed.map((name) => `снята подкоманда conventions release ${name}`),
    ...changes.keys.removed.map((key) => `снят ключ conventions ${key}`),
    ...changes.clauses.removed.map((id) => `снято положение ${id}: ссылки на него у потребителя перестанут разрешаться`),
    // REQ-AUTH-020
    ...(changes.contract?.removed ?? []).filter((entry) => !entry.includes(': обязательное поле '))
      .map((entry) => `снято в контракте — ${entry}: клиент, опиравшийся на это, сломается`),
    ...(changes.contract?.added ?? []).filter((entry) => entry.includes(': обязательное поле ')
      && (changes.schemasBefore ?? []).includes(schemaOf(entry, 'обязательное поле')))
      .map((entry) => `в контракте стало обязательным — ${entry}: прежний запрос его не несёт`),
    ...declared,
  ];
}

// REQ-PUBLISHING-015, CORE-OPS-087
export function optInLines(changes) {
  return changes.rules.added.filter((rule) => rule.level === 'директива' && rule.enabledBy !== undefined)
    .map((rule) => `новое правило ${rule.id}: действует только для объявивших ${rule.enabledBy} в .conventions.json`);
}

// REQ-PUBLISHING-015
export function obligingLines(changes) {
  return [
    ...changes.obligations.added.map((one) => `обязательство ${one.id} (${one.level}, ${one.requirement}): срок ${one.dueReleases} выпуск(ов) после принятия`),
    ...changes.rules.added.filter((rule) => rule.level !== 'директива').map((rule) => `правило-рекомендация ${rule.id}`),
  ];
}

// REQ-PUBLISHING-015
export function addedLines(changes) {
  return [
    ...changes.commands.added.map((name) => `команда conventions ${name}`),
    ...changes.subcommands.added.map((name) => `подкоманда conventions release ${name}`),
    ...changes.keys.added.map((key) => `ключ conventions ${key}`),
    ...(changes.clauses.added.length === 0 ? [] : [`положений добавлено: ${changes.clauses.added.length}`]),
    // REQ-AUTH-020
    ...(changes.contract ?? { added: [] }).added.filter((entry) => !entry.includes(': обязательное поле ')).map((entry) => `в контракте — ${entry}`),
  ];
}

// REQ-PUBLISHING-005, REQ-PUBLISHING-015
const DECLARED_KEYS = ['breaking', 'seesMore', 'migration'];

// REQ-PUBLISHING-015
export function declaredProblems(versions) {
  const problems = [];
  for (const [version, entry] of Object.entries(versions)) {
    if (versionOf(`v${version}`) === null) problems.push(`${version}: номер версии — X.Y.Z`);
    for (const [key, lines] of Object.entries(entry)) {
      if (!DECLARED_KEYS.includes(key)) problems.push(`${version}: неизвестный ключ ${key}; ключи — ${DECLARED_KEYS.join(', ')}`);
      else if (!Array.isArray(lines) || lines.some((line) => typeof line !== 'string' || line.trim() === '')) {
        problems.push(`${version}: ${key} — перечень непустых строк`);
      }
    }
  }
  return problems;
}

// REQ-PUBLISHING-015, REQ-STORE-020
export async function declaredVersions(root) {
  let content;
  try {
    content = await readFile(`${root}/${DECLARED_FILE}`, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return {};
    throw error;
  }
  const versions = JSON.parse(content).versions ?? {};
  const problems = declaredProblems(versions);
  if (problems.length > 0) throw new Error(`${DECLARED_FILE} не принят:\n- ${problems.join('\n- ')}`);
  return versions;
}

// REQ-PUBLISHING-015
function declaredFor(versions, version) {
  const { breaking = [], seesMore = [], migration = [] } = versions[version] ?? {};
  return { declared: breaking, seesMore, migration };
}

// REQ-PUBLISHING-015
export function costSection({ changes, declared = [], seesMore = [], migration = [] }) {
  const breaking = breakingReasons(changes, declared);
  const obliging = obligingLines(changes);
  const added = addedLines(changes);
  const lines = [];
  // REQ-PUBLISHING-004
  const calm = seesMore.length === 0
    ? 'Несовместимого нет: обновление не делает check красным и не меняет объявленного поведения.'
    : 'Несовместимого нет: требования и объявленное поведение не менялись, но проверка видит больше — см. ниже.';
  // REQ-PUBLISHING-005
  const quiet = migration.length === 0 ? calm : 'Несовместимое не объявлено, но переход описан — см. миграцию.';
  lines.push(breaking.length === 0 ? quiet : `Несовместимо (${breaking.length}) — версия обязана быть старшей:`);
  lines.push(...breaking.map((line) => `- ${line}`));
  // REQ-PUBLISHING-005
  if (migration.length > 0) lines.push('', 'Миграция:', ...migration.map((line) => `- ${line}`));
  if (seesMore.length > 0) {
    lines.push('', `Проверка видит больше (${seesMore.length}) — нарушение, прежде невидимое, может найтись:`,
      ...seesMore.map((line) => `- ${line}`));
  }
  // REQ-DEPS-010
  const components = changes.components ?? [];
  if (components.length > 0) {
    lines.push('', `Версии компонентов (${components.length}) — полный прогон потребителя обязателен (REQ-DEPS-010):`,
      ...components.map((line) => `- ${line}`));
  }
  // CORE-OPS-087
  const optIn = optInLines(changes);
  if (optIn.length > 0) {
    lines.push('', `Включается объявлением (${optIn.length}) — check краснеет только у объявивших раздел:`,
      ...optIn.map((line) => `- ${line}`));
  }
  if (obliging.length > 0) {
    lines.push('', `Обязывает (${obliging.length}):`, ...obliging.map((line) => `- ${line}`));
  }
  if (added.length > 0) {
    lines.push('', `Добавлено (${added.length}):`, ...added.map((line) => `- ${line}`));
  }
  return lines;
}

// REQ-PUBLISHING-015
export function versionOf(tag) {
  const match = /^v(\d+)\.(\d+)\.(\d+)$/.exec(tag);
  return match === null ? null : match.slice(1).map(Number);
}

// REQ-PUBLISHING-015
export function compareVersions(one, other) {
  for (let index = 0; index < 3; index += 1) {
    if (one[index] !== other[index]) return one[index] - other[index];
  }
  return 0;
}

// REQ-PUBLISHING-015
export async function releaseTags(root) {
  const { stdout } = await run('git', ['-C', root, 'tag', '-l', 'v*'], { env: environmentWithoutGit() });
  return stdout.split('\n').map((tag) => tag.trim())
    .filter((tag) => versionOf(tag) !== null)
    .sort((one, other) => compareVersions(versionOf(one), versionOf(other)));
}

// CORE-OPS-130
const SURFACES_AT_ONCE = 8;

// REQ-PUBLISHING-015
export async function changesHistory(root, { since = 'v1.0.0', until = null } = {}) {
  const tags = (await releaseTags(root)).filter((tag) => compareVersions(versionOf(tag), versionOf(since)) >= 0
    && (until === null || compareVersions(versionOf(tag), versionOf(until)) <= 0));
  const history = [];
  const surfaces = new Map();
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(SURFACES_AT_ONCE, tags.length) }, async () => {
    while (next < tags.length) {
      const tag = tags[next];
      next += 1;
      surfaces.set(tag, await surfaceAt(root, tag));
    }
  }));
  const versions = await declaredVersions(root);
  let before = null;
  for (const tag of tags) {
    const after = surfaces.get(tag);
    if (before !== null) {
      const changes = changesBetween(before, after);
      const { declared, seesMore, migration } = declaredFor(versions, tag.slice(1));
      history.push({ version: tag.slice(1), changes, declared, seesMore, migration, breaking: breakingReasons(changes, declared) });
    }
    before = after;
  }
  return history;
}

// REQ-PUBLISHING-015
export async function packagedHistory(repository, packageRoot) {
  const { version } = JSON.parse(await readFile(`${packageRoot}/package.json`, 'utf8'));
  return changesHistory(repository, { until: `v${version}` });
}

// REQ-PUBLISHING-015
export async function upgradeCost(root, { from, version, at = 'HEAD' }) {
  if (from === null) return null;
  const changes = changesBetween(await surfaceAt(root, from), await surfaceAt(root, at));
  const versions = await declaredVersions(root);
  const { declared, seesMore, migration } = declaredFor(versions, version);
  const misplaced = Object.keys(versions).filter((one) => one !== version && compareVersions(versionOf(`v${one}`), versionOf(from)) > 0);
  return { changes, declared, seesMore, migration, misplaced, breaking: breakingReasons(changes, declared) };
}

// REQ-PUBLISHING-004, REQ-PUBLISHING-015
export function misplacedProblem(cost, { from, tag }) {
  if (cost === null || cost.misplaced.length === 0) return null;
  return `В ${DECLARED_FILE} есть записи новее ${from} не под номером выпуска ${tag}: ${cost.misplaced.join(', ')}.`
    + ' Объявленное под чужим номером не попадёт ни в проверку старшей версии, ни в историю обновлений:'
    + ` перенесите запись под ${tag.replace(/^v/, '')} либо откройте выпуск с объявленным номером`;
}

// REQ-PUBLISHING-004, REQ-PUBLISHING-015
export function majorProblem(cost, { from, tag }) {
  if (cost === null || cost.breaking.length === 0) return null;
  const was = versionOf(from);
  const will = versionOf(tag);
  if (was === null || will === null || will[0] > was[0]) return null;
  return `Выпуск ${tag} несовместим (${cost.breaking.length}): ${cost.breaking.join('; ')}.`
    + ` Несовместимое выходит старшей версией (REQ-PUBLISHING-004): release cancel --reason "<причина>",`
    + ` затем release open --version ${was[0] + 1}.0.0 — задачи состава освободятся сами (REQ-RELEASE-044)`;
}

// REQ-PUBLISHING-005
export function migrationProblem(cost, { from, tag }) {
  if (cost === null || cost.migration.length > 0 || majorProblem(cost, { from, tag }) !== null) return null;
  const version = tag.replace(/^v/, '');
  if (cost.breaking.length === 0 && versionOf(tag)[0] === versionOf(from)[0]) return null;
  return `У выпуска ${tag} нет описания миграции: старшая версия без него не выходит (REQ-PUBLISHING-005).`
    + ` Запишите шаги потребителя в ${DECLARED_FILE} под номером ${version} перечнем migration —`
    + ' их печатает conventions upgrade-report — и зафиксируйте файл до записи расписки: он лежит в дереве кода';
}

// REQ-PUBLISHING-015
export function reportLines(history, { from, to = null }) {
  const start = versionOf(`v${from}`);
  const end = to === null ? null : versionOf(`v${to}`);
  const taken = history.filter((entry) => {
    const version = versionOf(`v${entry.version}`);
    return compareVersions(version, start) > 0 && (end === null || compareVersions(version, end) <= 0);
  });
  if (taken.length === 0) return [`После ${from} выпусков нет: обновлять нечего.`];
  const last = taken[taken.length - 1].version;
  const breaking = taken.filter((entry) => entry.breaking.length > 0);
  const obliging = taken.flatMap((entry) => obligingLines(entry.changes));
  const sharper = taken.filter((entry) => (entry.seesMore ?? []).length > 0);
  const lines = [
    `Обновление ${from} → ${last}: выпусков ${taken.length}.`,
    breaking.length === 0
      ? 'Несовместимого нет.'
      : `Несовместимо в ${breaking.length} выпуск(ах): ${breaking.map((entry) => entry.version).join(', ')}.`,
    `Обязывает: ${obliging.length}.`,
  ];
  // REQ-PUBLISHING-004
  if (sharper.length > 0) {
    lines.push(`Проверка видит больше в ${sharper.length} выпуск(ах): ${sharper.map((entry) => entry.version).join(', ')}.`);
  }
  // REQ-PUBLISHING-005
  const described = taken.filter((entry) => (entry.migration ?? []).length > 0);
  if (described.length > 0) {
    lines.push(`Миграция описана в ${described.length} выпуск(ах): ${described.map((entry) => entry.version).join(', ')}.`);
  }
  for (const entry of taken) {
    const section = costSection(entry);
    const shown = entry.breaking.length === 0 ? section.slice(1).filter((line, index) => index > 0 || line !== '') : section;
    if (shown.length === 0) continue;
    lines.push('', entry.version, ...shown.map((line) => (line === '' ? '' : `  ${line}`)));
  }
  return lines;
}

// REQ-PUBLISHING-015, CORE-ARC-017
function schemaOf(entry, kind) {
  const found = new RegExp(`^(.+): ${kind} ([^.]+)\\.`).exec(entry);
  return found === null ? null : `${found[1]}: ${found[2]}`;
}
