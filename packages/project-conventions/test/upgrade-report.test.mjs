import assert from 'node:assert/strict';
import test from 'node:test';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { RULES } from '../lib/rules.mjs';
import {
  DECLARED_FILE, breakingReasons, changesBetween, changesHistory, costSection, declaredProblems, declaredVersions,
  majorProblem, migrationProblem, misplacedProblem, packagedHistory, reportLines, upgradeCost,
} from '../lib/release/changes.mjs';
import { SURFACE_CACHE, commandsOf, contractOf, rulesOf, surfaceAt } from '../lib/release/surface.mjs';
import { environmentWithoutGit } from '../lib/release/git.mjs';

const EMPTY = { rules: [], commands: [], subcommands: [], keys: {}, clauses: [], obligations: [], contract: [] };

function surface(overrides) {
  return { ...EMPTY, ...overrides };
}

// REQ-PUBLISHING-015
test('новое правило-директива, снятая команда, ключ и положение несовместимы, прочее — нет', () => {
  const before = surface({
    rules: [{ id: 'comments', level: 'директива' }],
    commands: ['check', 'health', 'legacy'],
    subcommands: ['open', 'close'],
    keys: { health: ['--timeout', '--url'] },
    clauses: ['REQ-A-001', 'REQ-A-002'],
  });
  const after = surface({
    rules: [{ id: 'comments', level: 'директива' }, { id: 'wiring', level: 'директива' }, { id: 'hint', level: 'рекомендация' }],
    commands: ['check', 'health', 'unknown'],
    subcommands: ['open', 'close', 'reclose'],
    keys: { health: ['--url'] },
    clauses: ['REQ-A-001', 'REQ-A-003'],
    obligations: [{ id: 'unknown-path', level: 'директива', dueReleases: 3, requirement: 'REQ-DEPLOYMENT-018' }],
  });
  const reasons = breakingReasons(changesBetween(before, after));

  assert.equal(reasons.length, 4, reasons.join('\n'));
  assert.ok(reasons.some((line) => line.includes('правило-директива wiring')));
  assert.ok(reasons.some((line) => line.includes('снята команда conventions legacy')));
  assert.ok(reasons.some((line) => line.includes('снят ключ conventions health --timeout')));
  assert.ok(reasons.some((line) => line.includes('снято положение REQ-A-002')));
  assert.ok(!reasons.some((line) => line.includes('hint')), 'рекомендация несовместимостью не считается');
  assert.ok(!reasons.some((line) => line.includes('unknown-path')), 'обязательство обязывает, но не ломает');
});

// REQ-PUBLISHING-015
test('объявленная несовместимость считается наравне с найденной', () => {
  const after = surface({ rules: [{ id: 'wiring', level: 'директива' }] });
  const reasons = breakingReasons(changesBetween(EMPTY, after), ['среда prod отвергается', 'порт отказывает']);
  assert.equal(reasons.length, 3, reasons.join('\n'));
  assert.deepEqual(reasons.slice(1), ['среда prod отвергается', 'порт отказывает']);
});

// REQ-PUBLISHING-004
test('несовместимое требует старшей версии и называет выход', () => {
  const cost = { breaking: ['новое правило-директива wiring'] };

  const refused = majorProblem(cost, { from: 'v1.47.0', tag: 'v1.48.0' });
  assert.match(refused, /Выпуск v1\.48\.0 несовместим \(1\)/);
  assert.match(refused, /release cancel/);
  assert.match(refused, /release open --version 2\.0\.0/, 'выход назван с номером');

  assert.equal(majorProblem(cost, { from: 'v1.47.0', tag: 'v2.0.0' }), null, 'старшая версия проходит');
  assert.equal(majorProblem({ breaking: [] }, { from: 'v1.47.0', tag: 'v1.48.0' }), null, 'совместимое — младшей');
  assert.equal(majorProblem(null, { from: null, tag: 'v1.0.0' }), null, 'первый выпуск сравнивать не с чем');
});

// REQ-PUBLISHING-015
test('отчёт об обновлении берёт выпуски строго после исходной версии и сводит итог', () => {
  const breaking = changesBetween(EMPTY, surface({ rules: [{ id: 'wiring', level: 'директива' }] }));
  const obliging = changesBetween(EMPTY, surface({
    obligations: [{ id: 'unknown-path', level: 'директива', dueReleases: 3, requirement: 'REQ-DEPLOYMENT-018' }],
  }));
  const history = [
    { version: '1.40.0', changes: breaking, declared: [], breaking: breakingReasons(breaking) },
    { version: '1.41.0', changes: obliging, declared: [], breaking: [] },
    { version: '1.42.0', changes: breaking, declared: [], breaking: breakingReasons(breaking) },
  ];

  const lines = reportLines(history, { from: '1.40.0' });
  assert.equal(lines[0], 'Обновление 1.40.0 → 1.42.0: выпусков 2.');
  assert.equal(lines[1], 'Несовместимо в 1 выпуск(ах): 1.42.0.', 'исходная версия в отчёт не входит');
  assert.equal(lines[2], 'Обязывает: 1.');

  assert.deepEqual(reportLines(history, { from: '1.42.0' }), ['После 1.42.0 выпусков нет: обновлять нечего.']);
  assert.equal(reportLines(history, { from: '1.39.0', to: '1.40.0' })[0], 'Обновление 1.39.0 → 1.40.0: выпусков 1.');
});

// REQ-PUBLISHING-015
test('раздел цены обновления говорит прямо, когда несовместимого нет', () => {
  const lines = costSection({ changes: changesBetween(EMPTY, surface({ commands: ['unknown'] })) });
  assert.match(lines[0], /^Несовместимого нет/);
  assert.ok(lines.includes('- команда conventions unknown'));
});

// REQ-PUBLISHING-015, CORE-OPS-087
test('правило, включаемое объявлением проекта, не несовместимо и называется в цене отдельной строкой', () => {
  const optIn = { id: 'migration-labels', level: 'директива', enabledBy: 'deployment.withoutDowntime' };
  const changes = changesBetween(EMPTY, surface({ rules: [optIn] }));
  assert.deepEqual(breakingReasons(changes), [], 'у необъявивших check не краснеет');

  const lines = costSection({ changes });
  assert.match(lines[0], /^Несовместимого нет/);
  const at = lines.findIndex((line) => line.startsWith('Включается объявлением (1)'));
  assert.ok(at !== -1, lines.join('\n'));
  assert.match(lines[at + 1], /migration-labels.*deployment\.withoutDowntime/);

  const history = [{ version: '1.43.0', changes, declared: [], breaking: [] }];
  assert.ok(reportLines(history, { from: '1.42.0' }).some((line) => /migration-labels.*deployment\.withoutDowntime/.test(line)),
    'отчёт об обновлении называет его так же');
});

// REQ-PUBLISHING-015, CORE-OPS-087
test('правило объявляет свой раздел, и раздел, обязательный по обязательству ядра, включением не считается', async () => {
  assert.equal(RULES.find((rule) => rule.id === 'migration-labels').enabledBy, 'deployment.withoutDowntime');
  const { obligations } = JSON.parse(await readFile(new URL('../obligations.json', import.meta.url), 'utf8'));
  assert.equal(obligations.find((one) => one.id === 'backups').declares, 'backups');
  const required = new Set(obligations.map((one) => one.declares).filter(Boolean));
  const obliged = RULES.filter((rule) => rule.enabledBy !== undefined && required.has(rule.enabledBy.split('.')[0]));
  assert.deepEqual(obliged.map((rule) => rule.id), [],
    'обязательство делает включение неизбежным: такое правило несовместимо и enabledBy не объявляет');
});

// REQ-PUBLISHING-015
test('поверхность читается из исходников ядра без их исполнения', () => {
  const rules = "  {\n    id: 'comments',\n    level: DIRECTIVE,\n  },\n  {\n    id: 'hint',\n    level: RECOMMENDATION,\n  },\n";
  assert.deepEqual(rulesOf(rules), [{ id: 'comments', level: 'директива' }, { id: 'hint', level: 'рекомендация' }]);
  // CORE-OPS-087
  const declaring = "  {\n    id: 'plain',\n    level: DIRECTIVE,\n  },\n"
    + "  {\n    id: 'labels',\n    level: DIRECTIVE,\n    document: 'REQ-X',\n    enabledBy: 'deployment.withoutDowntime',\n  },\n";
  assert.deepEqual(rulesOf(declaring), [
    { id: 'plain', level: 'директива' },
    { id: 'labels', level: 'директива', enabledBy: 'deployment.withoutDowntime' },
  ], 'раздел включения читается только у объявившего правила, не у предыдущего');

  const newer = "const USAGE = {\n  check: 'conventions check',\n  'docs-check': 'x',\n  release: 'y',\n};\n"
    + "const RELEASE_USAGE = {\n  open: 'a',\n  close: 'b',\n};\n"
    + "const SPEC = {\n  health: { values: ['--url', '--timeout'] },\n};\n";
  assert.deepEqual(commandsOf(newer), { commands: ['check', 'docs-check'], subcommands: ['open', 'close'], keys: { health: ['--timeout', '--url'] } });

  const older = "const COMMANDS = 'conventions <check|sync'\n  + '|release> [--root <path>]';\nconsole.log('conventions release <status|close>');\n";
  assert.deepEqual(commandsOf(older).commands, ['check', 'sync'], 'ранняя форма без таблиц тоже читается');
  assert.deepEqual(commandsOf(older).subcommands, ['status', 'close']);
});

// REQ-PUBLISHING-015
function coreAt(root, { rules, commands, clauses, tag }) {
  const git = (...args) => execFileSync('git', ['-C', root, ...args], { env: environmentWithoutGit(), stdio: 'pipe' });
  return (async () => {
    const pkg = path.join(root, 'packages/project-conventions');
    await mkdir(path.join(pkg, 'bin'), { recursive: true });
    await mkdir(path.join(pkg, 'lib'), { recursive: true });
    await mkdir(path.join(root, 'docs/requirements'), { recursive: true });
    await writeFile(path.join(pkg, 'lib/rules.mjs'),
      rules.map((id) => `  {\n    id: '${id}',\n    level: DIRECTIVE,\n  },\n`).join(''));
    await writeFile(path.join(pkg, 'bin/conventions.mjs'),
      `const USAGE = {\n${commands.map((name) => `  ${name}: 'x',`).join('\n')}\n};\n`);
    await writeFile(path.join(pkg, 'lib/documents.mjs'), "export const DELIVERED_DOCUMENTS = [\n  'rules.md',\n];\n");
    await writeFile(path.join(root, 'docs/requirements/rules.md'),
      clauses.map((id) => `1. <a id="${id}"></a> **${id}** — текст.`).join('\n'));
    await writeFile(path.join(pkg, 'obligations.json'), JSON.stringify({ obligations: [] }));
    git('add', '-A');
    git('commit', '-q', '-m', `выпуск ${tag}`);
    git('tag', tag);
  })();
}

// REQ-PUBLISHING-015
test('история собирается по тегам ядра, а не по его текущему состоянию', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'core-history-'));
  const git = (...args) => execFileSync('git', ['-C', root, ...args], { env: environmentWithoutGit(), stdio: 'pipe' });
  try {
    git('init', '-q');
    git('config', 'user.email', 'core@example.net');
    git('config', 'user.name', 'Ядро');
    await coreAt(root, { rules: ['comments'], commands: ['check'], clauses: ['REQ-R-001'], tag: 'v1.0.0' });
    await coreAt(root, { rules: ['comments'], commands: ['check', 'health'], clauses: ['REQ-R-001', 'REQ-R-002'], tag: 'v1.1.0' });
    await coreAt(root, { rules: ['comments', 'wiring'], commands: ['check', 'health'], clauses: ['REQ-R-002'], tag: 'v1.2.0' });

    const history = await changesHistory(root);
    assert.deepEqual(history.map((entry) => entry.version), ['1.1.0', '1.2.0']);
    assert.deepEqual(history[0].breaking, [], 'добавленная команда совместима');
    assert.equal(history[1].breaking.length, 2, history[1].breaking.join('\n'));
    assert.ok(history[1].breaking.some((line) => line.includes('wiring')));
    assert.ok(history[1].breaking.some((line) => line.includes('REQ-R-001')));

    const head = await surfaceAt(root, 'HEAD');
    assert.deepEqual(head.rules.map((rule) => rule.id), ['comments', 'wiring']);

    const kept = (await readdir(path.join(root, SURFACE_CACHE), { recursive: true })).filter((name) => name.endsWith('.json'));
    assert.equal(kept.length, 3, 'поверхность прочитана один раз на коммит: тегов три, HEAD — коммит последнего');
    assert.deepEqual(await changesHistory(root), history, 'повтор из запомненного даёт ту же историю');
    git('tag', '-f', 'v1.2.0', 'v1.1.0');
    assert.deepEqual((await surfaceAt(root, 'v1.2.0')).rules.map((rule) => rule.id), ['comments'], 'перенесённый тег читается по своему коммиту, а не по имени');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// REQ-PUBLISHING-015
test('история в архиве версии кончается этой версией: теги новее в клоне архива не меняют', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'core-history-'));
  const git = (...args) => execFileSync('git', ['-C', root, ...args], { env: environmentWithoutGit(), stdio: 'pipe' });
  try {
    git('init', '-q');
    git('config', 'user.email', 'core@example.net');
    git('config', 'user.name', 'Ядро');
    await coreAt(root, { rules: ['comments'], commands: ['check'], clauses: ['REQ-R-001'], tag: 'v1.0.0' });
    await coreAt(root, { rules: ['comments'], commands: ['check', 'health'], clauses: ['REQ-R-001', 'REQ-R-002'], tag: 'v1.1.0' });
    const packageRoot = path.join(root, 'packages/project-conventions');
    await writeFile(path.join(packageRoot, 'package.json'), JSON.stringify({ name: '@core/rules', version: '1.1.0' }));
    const alone = JSON.stringify(await packagedHistory(root, packageRoot));

    await coreAt(root, { rules: ['comments', 'wiring'], commands: ['check', 'health'], clauses: ['REQ-R-002'], tag: 'v1.2.0' });
    git('tag', 'v1.9.9');
    const withNewer = await packagedHistory(root, packageRoot);
    assert.deepEqual(withNewer.map((entry) => entry.version), ['1.1.0'], 'выпусков новее упаковываемой версии в истории нет');
    assert.equal(JSON.stringify(withNewer), alone, 'содержимое то же, что без более новых тегов');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// REQ-PUBLISHING-015, REQ-STORE-020
test('объявленное автором берётся только из файла данных: раздел документа выпуска объявлением не считается', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'core-history-'));
  const git = (...args) => execFileSync('git', ['-C', root, ...args], { env: environmentWithoutGit(), stdio: 'pipe' });
  const declare = (versions) => writeFile(path.join(root, DECLARED_FILE), JSON.stringify({ versions }));
  try {
    git('init', '-q');
    git('config', 'user.email', 'core@example.net');
    git('config', 'user.name', 'Ядро');
    const base = { rules: ['comments'], clauses: ['REQ-R-001'] };
    await coreAt(root, { ...base, commands: ['check'], tag: 'v1.0.0' });
    await coreAt(root, { ...base, commands: ['check', 'health'], tag: 'v1.1.0' });
    await coreAt(root, { ...base, commands: ['check', 'health', 'store'], tag: 'v1.2.0' });
    assert.deepEqual((await changesHistory(root)).map((entry) => entry.breaking), [[], []], 'без файла объявленного нет');

    await declare({ '1.1.0': { breaking: ['ответ 200 стал 204'] }, '1.2.0': { seesMore: ['стрелка в теге'] }, '1.3.0': { breaking: ['ещё не вышло'], migration: ['подождать'] } });
    const history = await changesHistory(root);
    assert.deepEqual(history.map((entry) => entry.breaking), [['ответ 200 стал 204'], []]);
    assert.deepEqual(history.map((entry) => entry.seesMore), [[], ['стрелка в теге']]);

    await mkdir(path.join(root, 'docs/releases'), { recursive: true });
    await writeFile(path.join(root, 'docs/releases/RELEASE-1-2-0.md'), '# Выпуск\n\n## Несовместимые изменения\n\n- снят адрес\n');
    assert.deepEqual(await changesHistory(root), history);
    assert.deepEqual((await upgradeCost(root, { from: 'v1.2.0', version: '1.3.0' })).breaking, ['ещё не вышло']);

    assert.deepEqual((await upgradeCost(root, { from: 'v1.2.0', version: '1.3.0' })).migration, ['подождать']);

    const cost = (version) => upgradeCost(root, { from: 'v1.2.0', version });
    assert.equal(misplacedProblem(await cost('1.3.0'), { from: 'v1.2.0', tag: 'v1.3.0' }), null, 'записи вышедших версий не мешают');
    assert.match(misplacedProblem(await cost('1.2.1'), { from: 'v1.2.0', tag: 'v1.2.1' }), /v1\.2\.1: 1\.3\.0\..*под 1\.2\.1 либо/);
    assert.equal(misplacedProblem(null, { from: null, tag: 'v1.0.0' }), null);

    await declare({ '1.1': { braking: ['опечатка'] } });
    await assert.rejects(changesHistory(root), /1\.1: номер версии.*\n.*неизвестный ключ braking/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// REQ-PUBLISHING-015
test('файл объявленного ядром читается и несёт прежние выпуски', async () => {
  const versions = await declaredVersions(path.resolve(import.meta.dirname, '../../..'));
  assert.equal(versions['1.43.0'].breaking.length > 0, true);
  assert.deepEqual(declaredProblems({ '1.0.0': { breaking: [''] } }), ['1.0.0: breaking — перечень непустых строк']);
});

// REQ-PUBLISHING-005
test('старшая версия без описания миграции не выходит, а описание видно в отчёте об обновлении', () => {
  const nothing = changesBetween(EMPTY, EMPTY);
  const cost = (breaking, migration = []) => ({ changes: nothing, breaking, migration });
  const major = { from: 'v1.2.0', tag: 'v2.0.0' };
  assert.match(migrationProblem(cost(['ответ 200 стал 204']), major), /У выпуска v2\.0\.0 нет описания миграции.*под номером 2\.0\.0 перечнем migration/);
  assert.notEqual(migrationProblem(cost([]), major), null, 'старшая версия без найденного несовместимого тоже описывает переход');
  assert.equal(migrationProblem(cost(['ответ 200 стал 204'], ['ждать 204']), major), null);
  assert.equal(migrationProblem(cost([]), { from: 'v1.2.0', tag: 'v1.3.0' }), null, 'совместимая версия описания не требует');
  assert.equal(migrationProblem(cost(['ответ 200 стал 204']), { from: 'v1.2.0', tag: 'v1.3.0' }), null, 'сначала меняется номер: об этом говорит majorProblem');
  assert.equal(migrationProblem(null, { from: null, tag: 'v1.0.0' }), null);

  const entry = (version, declared, migration) => ({ version, changes: nothing, declared, seesMore: [], migration, breaking: declared });
  const report = reportLines([entry('2.0.0', ['ответ 200 стал 204'], ['ждать 204']), entry('3.0.0', [], ['правок не требуется'])], { from: '1.2.0' });
  assert.ok(report.includes('Миграция описана в 2 выпуск(ах): 2.0.0, 3.0.0.'), report.join('\n'));
  assert.match(report.join('\n'), /2\.0\.0\n {2}Несовместимо \(1\).*\n {2}- ответ 200 стал 204\n\n {2}Миграция:\n {2}- ждать 204\n\n3\.0\.0\n {2}Миграция:\n {2}- правок не требуется$/);
  assert.doesNotMatch(costSection({ changes: nothing, migration: ['настроить'] })[0], /не меняет объявленного поведения/);
});

// REQ-PUBLISHING-005
test('у каждой вышедшей старшей версии после 1.0.0 описание миграции есть в файле данных', async () => {
  const root = path.resolve(import.meta.dirname, '../../..');
  const versions = await declaredVersions(root);
  const majors = Object.keys(versions).filter((version) => version.endsWith('.0.0'));
  assert.ok(majors.length >= 19, majors.join(', '));
  assert.deepEqual(majors.filter((version) => (versions[version].migration ?? []).length === 0), []);
});

// REQ-PUBLISHING-004, REQ-PUBLISHING-015
test('исправление проверки объявляется «видит больше», несовместимостью не считается, но в отчёте видно', () => {
  const seesMore = ['правило больше не обрывает тег на стрелке'];
  const nothing = changesBetween(EMPTY, EMPTY);
  assert.deepEqual(breakingReasons(nothing), [], 'младшая версия допустима');

  const section = costSection({ changes: nothing, seesMore });
  assert.match(section[0], /^Несовместимого нет: требования и объявленное поведение не менялись, но проверка видит больше/);
  assert.ok(section.includes('- правило больше не обрывает тег на стрелке'));

  const history = [{ version: '2.0.1', changes: nothing, declared: [], seesMore, breaking: [] }];
  const lines = reportLines(history, { from: '2.0.0' });
  assert.ok(lines.includes('Проверка видит больше в 1 выпуск(ах): 2.0.1.'), lines.join('\n'));
  assert.ok(lines.some((line) => line.includes('правило больше не обрывает тег на стрелке')), 'выпуск без несовместимого всё равно показан');
});

// REQ-AUTH-020
test('контракт: снятая точка, ответ или поле и новое обязательное поле запроса несовместимы, добавленное — нет', () => {
  const contract = (extra = {}) => JSON.stringify({
    paths: { '/api/auth/login': { post: { responses: { 200: {}, 401: {} } } }, ...(extra.paths ?? {}) },
    components: { schemas: { LoginRequest: { properties: { email: {}, password: {}, ...(extra.fields ?? {}) }, required: ['email', ...(extra.required ?? [])] } } },
  });
  const before = surface({ contract: contractOf(contract(), 'auth') });
  assert.ok(before.contract.includes('auth: точка POST /api/auth/login'));
  assert.ok(before.contract.includes('auth: ответ 200 у POST /api/auth/login'));
  assert.ok(!before.contract.some((entry) => entry.includes('401')), 'ответ отказа — не часть поверхности: коды держит тест контракта');

  const grown = surface({ contract: contractOf(contract({ paths: { '/api/auth/policy': { get: { responses: { 200: {} } } } }, fields: { human: {} } }), 'auth') });
  const added = changesBetween(before, grown);
  assert.deepEqual(breakingReasons(added), []);
  assert.ok(costSection({ changes: added }).some((line) => line.includes('в контракте — auth: точка GET /api/auth/policy')));

  const born = changesBetween(surface({}), before);
  assert.deepEqual(breakingReasons(born), [], 'появление контракта с обязательными полями новых схем — не несовместимость');
  const widened = surface({ contract: contractOf(JSON.stringify({ paths: {}, components: { schemas: {
    LoginRequest: { properties: { email: {}, password: {} }, required: ['email'] },
    PolicyRequest: { properties: { strict: {} }, required: ['strict'] } } } }).replace('"paths":{}', '"paths":{"/api/auth/login":{"post":{"responses":{"200":{}}}}}'), 'auth') });
  assert.deepEqual(breakingReasons(changesBetween(before, widened)), [], 'новая схема с обязательным полем — не несовместимость');

  const tightened = surface({ contract: contractOf(contract({ required: ['password'] }), 'auth') });
  assert.match(breakingReasons(changesBetween(before, tightened))[0], /стало обязательным — auth: обязательное поле LoginRequest\.password/);

  const shrunk = surface({ contract: contractOf(JSON.stringify({ paths: {}, components: { schemas: { LoginRequest: { properties: { email: {} }, required: ['email'] } } } }), 'auth') });
  const reasons = breakingReasons(changesBetween(before, shrunk));
  assert.ok(reasons.some((line) => line.includes('снято в контракте — auth: точка POST /api/auth/login')), reasons.join('\n'));
  assert.ok(reasons.some((line) => line.includes('снято в контракте — auth: поле LoginRequest.password')));
  const relaxed = surface({ contract: contractOf(JSON.stringify({ paths: { '/api/auth/login': { post: { responses: { 200: {} } } } },
    components: { schemas: { LoginRequest: { properties: { email: {}, password: {} }, required: [] } } } }), 'auth') });
  assert.deepEqual(breakingReasons(changesBetween(before, relaxed)), [], 'снятие обязательности — не несовместимость');
});

// REQ-PUBLISHING-015, CORE-ARC-017
test('контракт: новый контракт со схемой того же имени, что в другом контракте, — не несовместимость', () => {
  const policy = (name) => contractOf(JSON.stringify({ paths: {}, components: { schemas: {
    Policy: { properties: { limit: {} }, required: ['limit'] } } } }), name);
  const before = surface({ contract: policy('auth') });
  const both = surface({ contract: [...policy('auth'), ...policy('support')] });
  assert.deepEqual(breakingReasons(changesBetween(before, both)), []);
  const tightened = surface({ contract: contractOf(JSON.stringify({ paths: {}, components: { schemas: {
    Policy: { properties: { limit: {}, extra: {} }, required: ['limit', 'extra'] } } } }), 'auth') });
  assert.ok(breakingReasons(changesBetween(before, tightened)).some((line) => line.includes('auth: обязательное поле Policy.extra')));
});

// REQ-SUPPORT-013
test('контракт: снятое значение перечисления несовместимо, добавленное — нет', () => {
  const states = (values) => contractOf(JSON.stringify({ paths: {}, components: { schemas: { RequestState: { type: 'string', enum: values } } } }), 'support');
  const before = surface({ contract: states(['NEW', 'CLOSED']) });
  assert.ok(before.contract.includes('support: значение RequestState NEW'));
  const grown = surface({ contract: states(['NEW', 'CLOSED', 'ANSWERED']) });
  assert.deepEqual(breakingReasons(changesBetween(before, grown)), []);
  const shrunk = surface({ contract: states(['NEW']) });
  assert.ok(breakingReasons(changesBetween(before, shrunk)).some((line) => line.includes('снято в контракте — support: значение RequestState CLOSED')));
});
