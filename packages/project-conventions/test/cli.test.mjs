import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { environmentWithoutGit } from '../lib/release/git.mjs';

const run = promisify(execFile);
const git = (...args) => run('git', args, { env: environmentWithoutGit() });
const cli = path.join(path.dirname(path.dirname(fileURLToPath(import.meta.url))), 'bin', 'conventions.mjs');

async function conventions(root, ...args) {
  try {
    const { stdout } = await run(process.execPath, [cli, ...args, '--root', root]);
    return { code: 0, output: stdout };
  } catch (error) {
    return { code: error.code, output: `${error.stdout}${error.stderr}` };
  }
}

async function project(files) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'conventions-'));
  // REQ-BUILD-003
  const withToolchain = { 'mise.toml': '[tools]\nnode = "22.22.3"\n', ...files };
  for (const [name, content] of Object.entries(withToolchain)) {
    const target = path.join(root, name);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, content);
  }
  return root;
}

test('sync записывает блок, check принимает результат', async () => {
  const root = await project({ 'AGENTS.md': '---\napply: always\n---\n\n## Своё\n', 'src/A.java': 'class A {}\n' });
  try {
    assert.equal((await conventions(root, 'sync')).code, 0);
    assert.match(await readFile(path.join(root, 'AGENTS.md'), 'utf8'), /conventions:begin/);
    const checked = await conventions(root, 'check');
    assert.equal(checked.code, 0, checked.output);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('новый пояснительный комментарий отклоняется, ссылка на документ проходит', async () => {
  const root = await project({ 'AGENTS.md': '---\na: b\n---\n', 'src/A.java': 'class A {}\n' });
  try {
    await conventions(root, 'sync');
    await writeFile(path.join(root, 'src', 'A.java'), '// Кеширует каталоги\nclass A {}\n');
    const failed = await conventions(root, 'check');
    assert.equal(failed.code, 1);
    assert.match(failed.output, /src\/A\.java:1: Кеширует каталоги/);

    await writeFile(path.join(root, 'src', 'A.java'), '// ADR-0003\nclass A {}\n');
    const passed = await conventions(root, 'check');
    assert.equal(passed.code, 0, passed.output);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('ограничитель фиксирует существующие комментарии и не даёт им расти', async () => {
  const root = await project({ 'AGENTS.md': '---\na: b\n---\n', 'src/A.java': '// Старое пояснение\nclass A {}\n' });
  try {
    await conventions(root, 'sync');
    const seeded = await conventions(root, 'baseline');
    assert.equal(seeded.code, 0, seeded.output);
    assert.match(seeded.output, /создан/);
    const afterBaseline = await conventions(root, 'check');
    assert.equal(afterBaseline.code, 0, afterBaseline.output);

    await writeFile(path.join(root, 'src', 'A.java'), '// Старое пояснение\nclass A {}\n// Новое пояснение\n');
    assert.equal((await conventions(root, 'check')).code, 1);
    const raise = await conventions(root, 'baseline');
    assert.equal(raise.code, 1);
    assert.match(raise.output, /только явно/);
    assert.equal((await conventions(root, 'baseline', '--allow-growth')).code, 0);
    assert.equal((await conventions(root, 'check')).code, 0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('обращение к системным часам отклоняется, перечень исключений его снимает', async () => {
  const root = await project({ 'AGENTS.md': '---\na: b\n---\n', 'src/Clock.java': 'class Clock {}\n' });
  try {
    await conventions(root, 'sync');
    await writeFile(path.join(root, 'src', 'Clock.java'), 'class Clock {\n  Instant t = Instant.now();\n}\n');
    const failed = await conventions(root, 'check');
    assert.equal(failed.code, 1);
    assert.match(failed.output, /src\/Clock\.java:2: Instant\.now/);

    await writeFile(path.join(root, '.conventions.json'), JSON.stringify({ sources: ['.'], clockAllowlist: ['src/Clock.java'] }));
    const allowed = await conventions(root, 'check');
    assert.equal(allowed.code, 0, allowed.output);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('устаревшая версия блока в AGENTS.md отклоняется', async () => {
  const root = await project({ 'AGENTS.md': '---\na: b\n---\n' });
  try {
    await conventions(root, 'sync');
    const agents = await readFile(path.join(root, 'AGENTS.md'), 'utf8');
    await writeFile(path.join(root, 'AGENTS.md'), agents.replace(/conventions:begin v[\w.]+/, 'conventions:begin v0.0.1'));
    const failed = await conventions(root, 'check');
    assert.equal(failed.code, 1);
    assert.match(failed.output, /conventions sync/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('подключение нового правила засеивается без ключа, рост существующего нет', async () => {
  const root = await project({ 'AGENTS.md': '---\na: b\n---\n', 'src/A.java': '// Пояснение\nclass A {}\n' });
  try {
    await conventions(root, 'sync');
    assert.equal((await conventions(root, 'baseline')).code, 0);
    await writeFile(path.join(root, '.conventions/baseline.json'),
      JSON.stringify({ version: 2, rules: { comments: { 'src/A.java': 1 } } }));
    await writeFile(path.join(root, 'src', 'A.java'), '// Пояснение\nclass AgentPlanHasher {}\n');
    const adopted = await conventions(root, 'baseline');
    assert.equal(adopted.code, 0, adopted.output);
    await writeFile(path.join(root, 'src', 'A.java'), '// Пояснение\nclass AgentPlanHasher {\n  // Второе пояснение\n}\n');
    const grown = await conventions(root, 'baseline');
    assert.equal(grown.code, 1);
    assert.match(grown.output, /comments/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('настройка, под которую не попадает ни один файл, подключением не считается', async () => {
  const root = await project({
    'AGENTS.md': '---\na: b\n---\n',
    'src/A.java': 'class A {}\n',
    '.conventions.json': '{"sources": []}\n',
  });
  try {
    await conventions(root, 'sync');
    const empty = await conventions(root, 'check');
    assert.equal(empty.code, 1, empty.output);
    assert.match(empty.output, /не применяются ни к одному файлу/);

    await writeFile(path.join(root, '.conventions.json'), '{"sources": ["src"]}\n');
    const applied = await conventions(root, 'check');
    assert.equal(applied.code, 0, applied.output);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('принятие цикла работает в репозитории без каталогов документации', async () => {
  const root = await project({
    'AGENTS.md': '---\na: b\n---\n',
    'src/A.java': 'class A {}\n',
    '.conventions.json': '{"sources": ["src"], "release": {"scheme": "date"}}\n',
    'node_modules/@apocarteres/project-conventions/obligations.json': JSON.stringify({
      obligations: [{
        id: 'sample',
        title: 'Пример',
        requirement: 'REQ-QUALITY-001',
        level: 'директива',
        since: '0.25.0',
        dueReleases: 1,
        area: 'QUAL',
  slug: 'adopt-sample',
        ticket: {
          scope: 'quality', priority: 'P2', problem: 'Проект не соответствует требованию ядра.',
          required: ['Сделать.'], acceptance: ['Сделано.'],
        },
      }],
    }),
  });
  try {
    await git('-C', root, 'init', '--quiet');
    const adopted = await conventions(root, 'release', 'adopt');
    assert.equal(adopted.code, 0, adopted.output);
    assert.match(adopted.output, /Открыт первый выпуск RELEASE-/);
    assert.match(await readFile(path.join(root, 'docs/releases/INDEX.md'), 'utf8'), /IDX-RELEASES/);
    assert.match(await readFile(path.join(root, 'docs/tickets/INDEX.md'), 'utf8'), /QUAL-001-adopt-sample\.md/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('расхождение закреплённых версий роняет проверку правил', async () => {
  const root = await project({
    'AGENTS.md': '---\na: b\n---\n',
    'src/A.java': 'class A {}\n',
    '.node-version': '22.11.0\n',
  });
  try {
    await conventions(root, 'sync');
    const failed = await conventions(root, 'check');
    assert.equal(failed.code, 1, failed.output);
    assert.match(failed.output, /\.node-version: 22\.11\.0 против node = 22\.22\.3/);

    await writeFile(path.join(root, '.node-version'), '22.22.3\n');
    const passed = await conventions(root, 'check');
    assert.equal(passed.code, 0, passed.output);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('денежная величина на double и длинный файл роняют проверку правил', async () => {
  const root = await project({
    'AGENTS.md': '---\na: b\n---\n',
    'src/Billing.java': 'class Billing {\n  private double totalPrice;\n}\n',
    '.conventions.json': '{"sources": ["src"], "fileLines": 2}\n',
  });
  try {
    await conventions(root, 'sync');
    const failed = await conventions(root, 'check');
    assert.equal(failed.code, 1, failed.output);
    assert.match(failed.output, /src\/Billing\.java: денежных величин на double или float 1/);
    assert.match(failed.output, /src\/Billing\.java: строк сверх предела 2/);

    assert.equal((await conventions(root, 'baseline')).code, 0);
    const ratcheted = await conventions(root, 'check');
    assert.equal(ratcheted.code, 0, ratcheted.output);

    await writeFile(path.join(root, 'src', 'Billing.java'), 'class Billing {\n  private double totalPrice;\n  private float feeAmount;\n}\n');
    const grown = await conventions(root, 'check');
    assert.equal(grown.code, 1, 'ограничитель не даёт нарушениям расти');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

async function repository() {
  const root = await project({ '.gitignore': 'target/\n' });
  await git('-C', root, 'init', '--quiet');
  await git('-C', root, 'config', 'user.email', 'test@example.test');
  await git('-C', root, 'config', 'user.name', 'Test');
  await git('-C', root, 'add', '-A');
  await git('-C', root, 'commit', '--quiet', '-m', 'состояние');
  return root;
}

async function receipt(root, ...args) {
  try {
    const { stdout } = await run(process.execPath, [cli, 'receipt', '--root', root, ...args]);
    return { code: 0, output: stdout };
  } catch (error) {
    return { code: error.code, output: `${error.stdout}${error.stderr}` };
  }
}

async function receipts(root) {
  try {
    return await readdir(path.join(root, 'target', 'verify'));
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
}

// REQ-RELEASE-028
test('расписка не пишется по справке, неизвестному аргументу и пустому перечню наборов', async () => {
  const root = await repository();
  try {
    const helped = await receipt(root, '--help');
    assert.equal(helped.code, 0, helped.output);
    assert.match(helped.output, /conventions receipt --checks/);
    assert.deepEqual(await receipts(root), [], 'справка файлов не создаёт');

    const positional = await receipt(root, 'check', 'verify');
    assert.equal(positional.code, 2, positional.output);
    assert.match(positional.output, /неизвестный аргумент: check/);

    const empty = await receipt(root, '--checks', '', '--', process.execPath, '-e', '');
    assert.equal(empty.code, 2, empty.output);
    assert.match(empty.output, /--checks требует непустой перечень наборов/);

    const commandless = await receipt(root, '--checks', 'verify');
    assert.equal(commandless.code, 2, commandless.output);
    assert.match(commandless.output, /команда набора обязательна/);

    assert.deepEqual(await receipts(root), [], 'ни один отказ файла не создал');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// REQ-RELEASE-027
test('расписка появляется только после наблюдённого прогона и несёт его признак', async () => {
  const root = await repository();
  try {
    const failed = await receipt(root, '--checks', 'check,verify', '--', process.execPath, '-e', 'process.exit(3)');
    assert.equal(failed.code, 3, failed.output);
    assert.match(failed.output, /код возврата 3/);
    assert.deepEqual(await receipts(root), [], 'отказ набора расписки не оставляет');

    const passed = await receipt(root, '--checks', 'check,verify', '--', process.execPath, '-e', '');
    assert.equal(passed.code, 0, passed.output);
    const files = await receipts(root);
    assert.equal(files.length, 1, passed.output);
    const written = JSON.parse(await readFile(path.join(root, 'target', 'verify', files[0]), 'utf8'));
    assert.deepEqual(written.checks, ['check', 'verify']);
    assert.equal(written.run.exitCode, 0);
    assert.match(written.run.command, /-e/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// REQ-RELEASE-030
const SEMVER_TICKET = [
  '---', 'id: QUAL-001', 'type: ticket', 'status: done', 'scope: quality',
  'authority: supporting', 'priority: P2', 'release: unassigned', '---', '',
  '# Задача, закрытая до принятия цикла', '', '## Проблема', '', 'Проверка падала.', '',
  '## Чем подтверждено', '', 'Отказ теста.', '',
  '## Последствия при сохранении текущего поведения', '', 'Проверка не защищает.', '',
  '## Ожидаемый результат', '', 'Проверка отказывает названно.', '',
  '## Критерии приёмки', '', '- Отказ назван.', '',
].join('\n');

async function semverProject() {
  const root = await project({
    '.conventions.json': '{"sources": [], "release": {"scheme": "semver"}}\n',
    'node_modules/@apocarteres/project-conventions/obligations.json': JSON.stringify({ obligations: [] }),
    'docs/tickets/closed/QUAL-001-done-before-cycle.md': SEMVER_TICKET,
  });
  await git('-C', root, 'init', '--quiet');
  return root;
}

async function releaseDocuments(root) {
  try {
    return await readdir(path.join(root, 'docs/releases'));
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
}

async function ticketRelease(root) {
  const content = await readFile(path.join(root, 'docs/tickets/closed/QUAL-001-done-before-cycle.md'), 'utf8');
  return /^release: (.+)$/m.exec(content)[1];
}

test('принятие цикла на semver без номера отказывает названно и ничего не меняет', async () => {
  const root = await semverProject();
  try {
    const adopted = await conventions(root, 'release', 'adopt');
    assert.equal(adopted.code, 2, adopted.output);
    assert.match(adopted.output, /номер выпуска задаётся ключом --version/);
    assert.doesNotMatch(adopted.output, /at nextReleaseId|Error:/);
    assert.equal(await ticketRelease(root), 'unassigned', 'отказ не помечает задачу before-cycle');
    assert.deepEqual(await releaseDocuments(root), [], 'отказ не создаёт документ выпуска');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('принятие цикла на semver с номером открывает первый выпуск', async () => {
  const root = await semverProject();
  try {
    const adopted = await conventions(root, 'release', 'adopt', '--version', '0.1.0');
    assert.equal(adopted.code, 0, adopted.output);
    assert.match(adopted.output, /Открыт первый выпуск RELEASE-0-1-0, тег при закрытии: v0\.1\.0/);
    assert.equal(await ticketRelease(root), 'before-cycle');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('открытие выпуска на semver без номера отказывает названно', async () => {
  const root = await semverProject();
  try {
    assert.equal((await conventions(root, 'release', 'adopt', '--version', '0.1.0')).code, 0);
    const opened = await conventions(root, 'release', 'open');
    assert.equal(opened.code, 2, opened.output);
    assert.match(opened.output, /номер выпуска задаётся ключом --version/);
    assert.doesNotMatch(opened.output, /at nextReleaseId|Error:/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// REQ-RELEASE-038
test('показ состояния завершается нулём, пока состояние удалось прочитать', async () => {
  const root = await repository();
  try {
    const empty = await conventions(root, 'release', 'status');
    assert.equal(empty.code, 0, empty.output);
    assert.match(empty.output, /Открытого выпуска нет/);

    assert.equal((await conventions(root, 'release', 'open')).code, 0);
    const unready = await conventions(root, 'release', 'status');
    assert.equal(unready.code, 0, unready.output);
    assert.match(unready.output, /Выпуск закрыть нельзя/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// REQ-RELEASE-038
test('непрочитанное состояние выпуска остаётся отказом с названной причиной', async () => {
  const root = await repository();
  try {
    assert.equal((await conventions(root, 'release', 'open')).code, 0);
    const opened = (await readdir(path.join(root, 'docs/releases'))).find((name) => name.startsWith('RELEASE-'));
    const second = opened.replace(/-(\d+)\.md$/, '-9.md');
    assert.notEqual(second, opened, 'второй документ выпуска должен получить своё имя');
    await writeFile(
      path.join(root, 'docs/releases', second),
      (await readFile(path.join(root, 'docs/releases', opened), 'utf8'))
        .replace(/^id: .+$/m, `id: ${second.replace('.md', '')}`),
    );

    const broken = await conventions(root, 'release', 'status');
    assert.equal(broken.code, 1, broken.output);
    assert.match(broken.output, /прочитать не удалось/);
    assert.match(broken.output, /больше одного/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// REQ-ADOPTION-019
test('отказ проверки правил называет дверь в ядро', async () => {
  const clause = '19. <a id="REQ-ADOPTION-019"></a> **REQ-ADOPTION-019** — Потребитель сообщает ядру о дефекте'
    + ' заявкой в issue репозитория ядра `https://github.com/example/core`.\n';
  const root = await project({
    '.conventions.json': JSON.stringify({ sources: ['src'] }),
    'node_modules/@apocarteres/project-conventions/docs/adoption.md': `---\nid: REQ-ADOPTION\n---\n\n${clause}`,
    'src/Broken.java': '// TODO: сделать позже\nclass Broken {}\n',
  });
  try {
    const result = await conventions(root, 'check');

    assert.notEqual(result.code, 0, result.output);
    assert.match(result.output, /Проверка правил не пройдена/);
    assert.match(result.output, /заявка в ядро: https:\/\/github\.com\/example\/core \(REQ-ADOPTION-019\)/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// REQ-RELEASE-028
test('справка подкоманды выпуска печатается и выпуска не открывает', async () => {
  const root = await repository();
  try {
    const before = await releaseDocuments(root);

    const help = await conventions(root, 'release', 'open', '--help');

    assert.equal(help.code, 0, help.output);
    assert.match(help.output, /conventions release open \[--version X\.Y\.Z\] \[--tickets A,B\]/);
    assert.deepEqual(await releaseDocuments(root), before,
      'запрос справки не создаёт документа выпуска');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// REQ-RELEASE-028
test('подкоманда выпуска отвергает неизвестный ключ и выпуска не открывает', async () => {
  const root = await repository();
  try {
    const before = await releaseDocuments(root);

    const refused = await conventions(root, 'release', 'open', '--typo');

    assert.equal(refused.code, 2, refused.output);
    assert.match(refused.output, /неизвестный ключ: --typo/);
    assert.match(refused.output, /conventions release open/);
    assert.deepEqual(await releaseDocuments(root), before,
      'отказ не создаёт документа выпуска');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// REQ-RELEASE-028
test('команда выпуска отвергает ключ без значения, лишний аргумент и чужую подкоманду', async () => {
  const root = await repository();
  try {
    const withoutValue = await conventions(root, 'release', 'open', '--version');
    assert.equal(withoutValue.code, 2, withoutValue.output);
    assert.match(withoutValue.output, /ключ --version требует значения/);

    const extra = await conventions(root, 'release', 'status', 'лишнее');
    assert.equal(extra.code, 2, extra.output);
    assert.match(extra.output, /лишний аргумент: лишнее/);

    const unknown = await conventions(root, 'release', 'opne');
    assert.equal(unknown.code, 2, unknown.output);
    assert.match(unknown.output, /неизвестная подкоманда выпуска: opne/);

    const foreign = await conventions(root, 'nosuch');
    assert.equal(foreign.code, 2, foreign.output);
    assert.match(foreign.output, /неизвестная команда: nosuch/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// REQ-RELEASE-028
test('выпуск открывается по-прежнему, когда аргументы знакомы', async () => {
  const root = await repository();
  try {
    const opened = await conventions(root, 'release', 'open');

    assert.equal(opened.code, 0, opened.output);
    assert.match(opened.output, /Открыт выпуск RELEASE-/);
    assert.ok((await readdir(path.join(root, 'docs/releases'))).some((name) => name.startsWith('RELEASE-')));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// REQ-DEPLOYMENT-027
test('check называет долг временной совместимости и краснеет, когда срок вышел', async () => {
  const root = await project({
    'AGENTS.md': '---\na: b\n---\n',
    'src/A.java': 'class A {}\n',
    '.conventions.json': JSON.stringify({ sources: ['src'], deployment: { withoutDowntime: { migrations: 'db', expandReleases: 1 } } }),
    'db/V2__rename.sql': '-- migration: expand\nselect 1;\n',
  });
  try {
    await conventions(root, 'sync');
    await git('-C', root, 'init', '--quiet');
    await git('-C', root, 'config', 'user.email', 't@t');
    await git('-C', root, 'config', 'user.name', 't');
    await git('-C', root, 'add', '-A');
    await git('-C', root, 'commit', '--quiet', '-m', 'OPS-001 состояние');
    const commit = (await git('-C', root, 'rev-parse', 'HEAD')).stdout.trim();
    const released = (number) => writeFile(path.join(root, `docs/releases/RELEASE-2026-08-${number}.md`),
      `---\nid: RELEASE-2026-08-${number}\ntype: release\nstatus: released\ncommit: ${commit}\n---\n\n# Выпуск\n`);
    await mkdir(path.join(root, 'docs/releases'), { recursive: true });
    // REQ-DEPLOYMENT-029
    const before = await conventions(root, 'migrations', '--unreleased');
    assert.equal(before.code, 0, before.output);
    assert.equal(before.output, 'migration=db/V2__rename.sql kind=expand\norder=switch\n');
    await released(1);
    assert.equal((await conventions(root, 'migrations', '--unreleased')).output, 'order=switch\n');
    await git('-C', root, 'tag', '2026.08.1');
    // REQ-DEPLOYMENT-029
    assert.equal((await conventions(root, 'migrations', '--unreleased', '--tag', '2026.08.1')).output,
      'migration=db/V2__rename.sql kind=expand\norder=switch\n');
    const unknown = await conventions(root, 'migrations', '--unreleased', '--tag', '2026.08.9');
    assert.equal(unknown.code, 1);
    assert.match(unknown.output, /тега выпуска 2026\.08\.9 нет/);
    const waiting = await conventions(root, 'check');
    assert.match(waiting.output, /db\/V2__rename\.sql ждёт парного contract, остаётся выпусков 1/);
    assert.doesNotMatch(waiting.output, /просрочена/);

    await released(2);
    const overdue = await conventions(root, 'check');
    assert.equal(overdue.code, 1);
    assert.match(overdue.output, /Временная совместимость просрочена: db\/V2__rename\.sql/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// REQ-QUALITY-004
test('attested отвечает по расписке на дерево кода: правка документов её не обесценивает, правка кода — да', async () => {
  const root = await project({ 'AGENTS.md': '---\na: b\n---\n', 'src/A.java': 'class A {}\n', 'docs/note.md': 'заметка\n' });
  try {
    await git('-C', root, 'init', '--quiet');
    await git('-C', root, 'config', 'user.email', 't@t');
    await git('-C', root, 'config', 'user.name', 't');
    await writeFile(path.join(root, '.gitignore'), 'target/\n');
    await git('-C', root, 'add', '-A');
    await git('-C', root, 'commit', '--quiet', '-m', 'OPS-001 код');
    const refused = await conventions(root, 'attested');
    assert.equal(refused.code, 1);
    assert.match(refused.output, /расписки о пройденном verify на дерево кода [0-9a-f]{8} нет[\s\S]*mise run verify-runner/);

    const recorded = await conventions(root, 'receipt', '--checks', 'verify', '--', 'true');
    assert.equal(recorded.code, 0, recorded.output);
    assert.match((await conventions(root, 'attested')).output, /Расписка на [0-9a-f]{8} есть: verify\./);

    await writeFile(path.join(root, 'docs/note.md'), 'заметка поправлена\n');
    await git('-C', root, 'commit', '--quiet', '-am', 'OPS-001 документ');
    const carried = await conventions(root, 'attested');
    assert.equal(carried.code, 0, carried.output);
    assert.match(carried.output, /перенесена с [0-9a-f]{8}: дерево кода то же/);

    await writeFile(path.join(root, 'src/A.java'), 'class A { int b; }\n');
    await git('-C', root, 'commit', '--quiet', '-am', 'OPS-001 код снова');
    assert.equal((await conventions(root, 'attested')).code, 1);

    const unchecked = await conventions(root, 'attested', '--checks', 'check');
    assert.equal(unchecked.code, 1);
    assert.match(unchecked.output, /пройденном check [\s\S]*conventions receipt --checks check/);

    await conventions(root, 'receipt', '--checks', 'check', '--', 'true');
    assert.match((await conventions(root, 'attested')).output, /не покрывает наборы: verify/);
    // REQ-QUALITY-004
    assert.match((await conventions(root, 'attested', '--checks', 'check')).output, /Расписка на [0-9a-f]{8} есть: check\./);
    await conventions(root, 'receipt', '--checks', 'verify', '--', 'true');
    assert.equal((await conventions(root, 'attested', '--checks', 'check')).code, 0, 'verify содержит check целиком');
    assert.equal((await conventions(root, 'attested', '--checks', ',')).code, 2);

    const head = (await git('-C', root, 'rev-parse', 'HEAD')).stdout.trim();
    await writeFile(path.join(root, 'target/verify', `${head}.json`),
      JSON.stringify({ commit: head, checks: ['verify'], run: { command: 'mise run verify', exitCode: 1 } }));
    assert.equal((await conventions(root, 'attested')).code, 1, 'расписка неудачного прогона ничего не доказывает');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
