import assert from 'node:assert/strict';
import test from 'node:test';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, rm, truncate, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { contentOf, entries } from '../lib/archive.mjs';
import { identify, listedArtifacts, nestedLibraries, sorted, withCoordinates } from '../lib/dependency-audit.mjs';
import { jarOf } from './jar.mjs';

const run = promisify(execFile);
const cli = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'conventions.mjs');

// REQ-DEPS-011
const SECURITY = { file: 'spring-boot-security-4.0.8.jar', line: 'org.springframework.boot:spring-boot-security:jar:4.0.8:compile' };

// REQ-DEPS-012
function match(name, version, id, severity, details, more = {}) {
  return { artifact: { name, version }, vulnerability: { id, severity, fix: { versions: ['9.9.9'] } }, matchDetails: details, ...more };
}

// REQ-DEPS-012
const also = (...ids) => ({ relatedVulnerabilities: ids.map((id) => ({ id })) });
const under = (...rules) => ({ appliedIgnoreRules: rules });

const direct = [{ type: 'exact-direct-match' }];
const byCpe = (...cpes) => [{ type: 'cpe-match', found: { cpes } }];

const official = { built: '2026-12-23T06:20:21Z', from: 'https://grype.anchore.io/databases/v6/base.tar.zst?checksum=sha256%3Aaa' };
const from = (status) => ({ descriptor: { db: { status } } });
const known = [match('log4j-core', '2.14.1', 'GHSA-jfh8-c2jp-5v3q', 'Critical', direct), match('log4j-core', '2.14.1', 'CVE-2021-44228', 'Critical', direct)];

// REQ-DEPS-011
async function service({ nested = [SECURITY.file], listed = [SECURITY], answer = { matches: [] }, control = { matches: known } } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'audit-service-'));
  const repository = path.join(root, 'repository');
  await mkdir(repository);
  await mkdir(path.join(root, 'target'));
  for (const one of listed) await writeFile(path.join(repository, one.file), `содержимое ${one.file}`);
  await writeFile(path.join(root, 'target/service.jar'), jarOf({
    'META-INF/MANIFEST.MF': 'Manifest-Version: 1.0\n',
    ...Object.fromEntries(nested.map((name) => [`BOOT-INF/lib/${name}`, `содержимое ${name}`])),
  }));
  const lines = ['', 'The following files have been resolved:', ...listed.map((one) => `   ${one.line}:${path.join(repository, one.file)} -- module some.module (auto)`), ''];
  await writeFile(path.join(root, 'list.txt'), lines.join('\n'));
  await writeFile(path.join(root, 'answer.json'), JSON.stringify({ ...from(official), ...answer }));
  await writeFile(path.join(root, 'control.json'), JSON.stringify({ ...from(official), ...control }));
  await writeFile(path.join(root, 'mvnw'), `#!${process.execPath}
const fs = require('node:fs');
const output = process.argv.find((one) => one.startsWith('-DoutputFile=')).slice('-DoutputFile='.length);
fs.copyFileSync(${JSON.stringify(path.join(root, 'list.txt'))}, output);
`);
  await mkdir(path.join(root, 'bin'));
  await writeFile(path.join(root, 'bin/grype'), `#!${process.execPath}
const fs = require('node:fs');
const [subject, , format, , settings] = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(path.join(root, 'settings.txt'))}, JSON.stringify({
  settings: JSON.parse(fs.readFileSync(settings, 'utf8')),
}) + '\\n');
if (subject.endsWith('control.cdx.json')) console.log(fs.readFileSync(${JSON.stringify(path.join(root, 'control.json'))}, 'utf8'));
else if (format === 'cyclonedx-json') console.log(JSON.stringify({ bomFormat: 'CycloneDX', components: [{ name: 'shaded', purl: 'pkg:maven/a/shaded@1' }] }));
else {
  fs.copyFileSync(subject.slice('sbom:'.length), ${JSON.stringify(path.join(root, 'seen.json'))});
  console.log(fs.readFileSync(${JSON.stringify(path.join(root, 'answer.json'))}, 'utf8'));
}
`);
  await chmod(path.join(root, 'mvnw'), 0o755);
  await chmod(path.join(root, 'bin/grype'), 0o755);
  return root;
}

// REQ-DEPS-011
async function audited(root, { args = [], more = {}, PATH = `${path.join(root, 'bin')}${path.delimiter}${process.env.PATH}` } = {}) {
  try {
    const { stdout, stderr } = await run(process.execPath, [cli, 'dependency-audit', '--root', root, ...args], { env: { ...process.env, ...more, PATH } });
    return { code: 0, output: `${stdout}${stderr}` };
  } catch (failure) {
    return { code: failure.code, output: `${failure.stdout ?? ''}${failure.stderr ?? ''}` };
  }
}

async function on(options, check) {
  const root = await service(options);
  try {
    await check(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

// REQ-DEPS-011
test('сканер получает координаты Maven каждой вложенной библиотеки и не теряет найденное им самим', async () => {
  await on({ nested: [SECURITY.file, 'spring-boot-jarmode-tools-4.0.10.jar'] }, async (root) => {
    const answer = await audited(root);
    assert.equal(answer.code, 0, answer.output);
    assert.match(answer.output, /target\/service\.jar, библиотек 2/);
    const { components } = JSON.parse(await readFile(path.join(root, 'seen.json'), 'utf8'));
    assert.deepEqual(components.map((one) => one.purl), [
      'pkg:maven/a/shaded@1',
      'pkg:maven/org.springframework.boot/spring-boot-security@4.0.8',
      'pkg:maven/org.springframework.boot/spring-boot-jarmode-tools@4.0.10',
    ]);
    assert.equal(components[1].cpe, 'cpe:2.3:a:org.springframework.boot:spring-boot-security:4.0.8:*:*:*:*:*:*:*');
  });
});

// REQ-DEPS-011
test('библиотека, которой нет в перечне Maven, — отказ с её именем, а не молчание', async () => {
  await on({ nested: [SECURITY.file, 'foreign-1.0.jar'] }, async (root) => {
    const answer = await audited(root);
    assert.equal(answer.code, 2, answer.output);
    assert.match(answer.output, /не выполнен.*\n- foreign-1\.0\.jar/);
  });
});

// REQ-DEPS-011
test('без jar, без сканера, с лишним jar и с jar без библиотек проверка отказывает и называет причину', async () => {
  await on({}, async (root) => {
    const absent = await audited(root, { PATH: path.join(root, 'nowhere') });
    assert.equal(absent.code, 2);
    assert.match(absent.output, /grype не найден/);

    await writeFile(path.join(root, 'target/other.jar'), jarOf({ 'a.txt': 'a' }));
    const several = await audited(root);
    assert.equal(several.code, 2);
    assert.match(several.output, /jar несколько \(other\.jar, service\.jar\)/);
    assert.equal((await audited(root, { args: ['--jar', 'target/service.jar'] })).code, 0);

    const plain = await audited(root, { args: ['--jar', 'target/other.jar'] });
    assert.equal(plain.code, 2);
    assert.match(plain.output, /вложенных библиотек нет/);

    await rm(path.join(root, 'target'), { recursive: true });
    const nothing = await audited(root);
    assert.equal(nothing.code, 2);
    assert.match(nothing.output, /собранного jar нет/);
  });
});

// REQ-DEPS-011
test('повреждённый jar и отсутствующий перечень Maven — код 2: проверка не выполнена, а не найдена уязвимость', async () => {
  await on({}, async (root) => {
    const jar = path.join(root, 'target/service.jar');
    const whole = await readFile(jar);
    const other = Buffer.from(whole);
    const central = other.lastIndexOf(Buffer.from([0x50, 0x4b, 1, 2]));
    other.writeUInt16LE(12, central + 10);
    await writeFile(jar, other);
    const unread = await audited(root);
    assert.equal(unread.code, 2, unread.output);
    assert.match(unread.output, /не выполнен: .*service\.jar: jar не читается: .*способ сжатия 12/);

    const broken = Buffer.from(whole);
    broken.writeUInt32LE(0xfffffff, broken.length - 10);
    await writeFile(jar, broken);
    assert.equal((await audited(root)).code, 2);

    await writeFile(jar, whole);
    await truncate(jar, whole.length - 30);
    const cut = await audited(root);
    assert.equal(cut.code, 2, cut.output);
    assert.match(cut.output, /jar не читается/);

    await writeFile(jar, whole);
    await writeFile(path.join(root, 'mvnw'), `#!${process.execPath}\n`);
    const unlisted = await audited(root);
    assert.equal(unlisted.code, 2, unlisted.output);
    assert.match(unlisted.output, /не выполнен: .*перечня зависимостей не записал.*mdep\.skip/);
  });
});

// REQ-DEPS-011
test('ответ называет дату и источник базы уязвимостей, а ответ без перечня находок — отказ', async () => {
  await on({}, async (root) => {
    assert.match((await audited(root)).output, /База уязвимостей от 2026-12-23T06:20:21Z: https:\/\/grype\.anchore\.io\/databases\/v6\/base\.tar\.zst\n/);
  });
  await on({ answer: { matches: undefined } }, async (root) => {
    const answer = await audited(root);
    assert.equal(answer.code, 2, answer.output);
    assert.match(answer.output, /без перечня находок/);
  });
});

// REQ-DEPS-012
test('база из другого источника и сканер, который не находит известную уязвимость, — код 2, а не «уязвимостей нет»', async () => {
  for (const [options, expected] of [
    [{ answer: { matches: [], ...from({ ...official, from: 'http://127.0.0.1:28123/v6/base.tar.gz' }) } }, /из другого источника: http:\/\/127\.0\.0\.1/],
    [{ control: { matches: known, ...from({ ...official, from: 'manual import' }) } }, /из другого источника: manual import/],
    [{ answer: { matches: [], ...from({ built: official.built }) } }, /не назвал дату и источник/],
    [{ control: { matches: [] } }, /log4j-core 2\.14\.1: GHSA-jfh8-c2jp-5v3q, CVE-2021-44228\./],
    [{ control: { matches: known.slice(0, 1) } }, /log4j-core 2\.14\.1: CVE-2021-44228\./],
  ]) {
    await on(options, async (root) => {
      const answer = await audited(root);
      assert.equal(answer.code, 2, answer.output);
      assert.match(answer.output, expected);
    });
  }
});

// REQ-DEPS-011
test('библиотеки с одинаковым содержимым проверяются под координатами каждой', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'audit-same-'));
  try {
    const file = path.join(root, 'one.jar');
    await writeFile(file, 'тело');
    const artifacts = [{ group: 'g', artifact: 'old', version: '1', file }, { group: 'g', artifact: 'new', version: '1', file }];
    const libraries = nestedLibraries(jarOf({ 'BOOT-INF/lib/old.jar': 'тело', 'BOOT-INF/lib/new.jar': 'тело' }));
    const { known, unknown } = await identify(libraries, artifacts);
    assert.deepEqual(known.map((one) => one.artifact), ['old', 'new']);
    assert.deepEqual(unknown, []);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// REQ-DEPS-012
test('High и выше роняет проверку и по координатам, и только по имени продукта; ниже High — отчёт', async () => {
  const similar = match('spring-core', '7.0.8', 'CVE-2026-59283', 'Critical', byCpe('cpe:2.3:a:vmware:spring_framework:*:*:*:*:*:*:*:*'));
  await on({ answer: { matches: [similar] } }, async (root) => {
    const answer = await audited(root);
    assert.equal(answer.code, 1, answer.output);
    assert.match(answer.output, /только по имени продукта: 1[\s\S]*CVE-2026-59283/);
    assert.match(answer.output, /не пройден: уровня High и выше — 1, из них только по имени продукта — 1/);
    assert.match(answer.output, /запись ignore в \.grype\.yaml/);
  });
  await on({ answer: { matches: [match('spring-boot-security', '4.0.8', 'GHSA-qrf8-rpgm-gx6r', 'High', direct)] } }, async (root) => {
    const answer = await audited(root);
    assert.equal(answer.code, 1, answer.output);
    assert.match(answer.output, /spring-boot-security\s+4\.0\.8\s+9\.9\.9\s+GHSA-qrf8-rpgm-gx6r\s+High/);
    assert.match(answer.output, /High и выше — 1, из них только по имени продукта — 0/);
  });
  await on({ answer: { matches: [match('postgresql', '42.7.15', 'CVE-2017-8806', 'Medium', byCpe('cpe:2.3:a:postgresql:postgresql:*:*:*:*:*:*:*:*'))] } }, async (root) => {
    const answer = await audited(root);
    assert.equal(answer.code, 0, answer.output);
    assert.match(answer.output, /CVE-2017-8806/);
  });
});

// REQ-DEPS-012
test('повтор уязвимости под номером CVE не печатается второй раз, расхождение уровней печатается', () => {
  const tomcat = byCpe('cpe:2.3:a:apache:tomcat:*:*:*:*:*:*:*:*');
  const answer = sorted({
    matches: [
      match('core', '1', 'GHSA-1', 'Critical', direct, also('CVE-1')),
      match('core', '1', 'CVE-1', 'Critical', tomcat),
      match('el', '1', 'CVE-1', 'Critical', tomcat),
      match('core', '1', 'GHSA-2', 'Low', direct, also('CVE-2')),
      match('core', '1', 'CVE-2', 'Critical', tomcat),
      match('el', '1', 'CVE-2', 'Critical', tomcat),
    ],
  });
  assert.deepEqual(answer.similar.map((one) => `${one.name} ${one.id}`), ['el CVE-2']);
  assert.deepEqual(answer.disputed.map((one) => `${one.name} ${one.id} ${one.own} ${one.ownSeverity}`), ['core CVE-2 GHSA-2 Low']);
  assert.deepEqual(answer.blocking.map((one) => `${one.name} ${one.id}`), ['core GHSA-1', 'el CVE-2']);
});

// REQ-DEPS-012
test('расхождение уровней не печатается о том, что уже роняет набор, и печатается при исключённой записи', () => {
  const tomcat = byCpe('cpe:2.3:a:apache:tomcat:*:*:*:*:*:*:*:*');
  const twice = sorted({
    matches: [
      match('core', '1', 'GHSA-1', 'Medium', direct, also('CVE-1')),
      match('core', '1', 'CVE-1', 'High', tomcat),
      match('core', '1', 'CVE-1', 'High', byCpe('cpe:2.3:a:apache:core:*:*:*:*:*:maven:*:*')),
    ],
  });
  assert.deepEqual(twice.blocking.map((one) => one.id), ['CVE-1']);
  assert.deepEqual(twice.disputed, []);
  const rule = { vulnerability: 'GHSA-1', reason: 'причина', package: { name: 'core', version: '1' } };
  const excluded = sorted({
    matches: [match('core', '1', 'CVE-1', 'Critical', tomcat)],
    ignoredMatches: [match('core', '1', 'GHSA-1', 'Medium', direct, { ...also('CVE-1'), ...under(rule) })],
  });
  assert.deepEqual(excluded.blocking, []);
  assert.deepEqual(excluded.disputed.map((one) => `${one.id} ${one.severity} ${one.own} ${one.ownSeverity}`), ['CVE-1 Critical GHSA-1 Medium']);
});

// REQ-DEPS-012
test('сканер получает настройки команды, а от проекта — только проверенные записи ignore', async () => {
  await on({}, async (root) => {
    const seen = async () => (await readFile(path.join(root, 'settings.txt'), 'utf8')).trim().split('\n').map((line) => JSON.parse(line));
    const own = { ignore: [], 'check-for-app-update': false, match: { java: { 'using-cpes': true } } };
    assert.equal((await audited(root)).code, 0);
    assert.deepEqual((await seen()).map((one) => one.settings), [own, own, own]);

    await rm(path.join(root, 'settings.txt'));
    await writeFile(path.join(root, '.grype.yaml'), `ignore:
  - {vulnerability: CVE-1, include-aliases: true, reason: причина, package: {name: one, version: 1.10}}
`);
    const answer = await audited(root);
    assert.equal(answer.code, 0, answer.output);
    const ignore = [{ vulnerability: 'CVE-1', reason: 'причина', package: { name: 'one', version: '1.10' }, 'include-aliases': true }];
    assert.deepEqual((await seen()).map((one) => one.settings), [{ ...own, ignore }, own, { ...own, ignore }]);
  });
});

// REQ-DEPS-012
test('чужая настройка, переменная сканера и неполная запись ignore — код 2 с названием лишнего или недостающего', async () => {
  const whole = 'vulnerability: CVE-1, reason: причина, package: {name: one, version: 1.0}';
  await on({}, async (root) => {
    for (const [text, expected] of [
      ['exclude: ["**/*.jar"]', /не принимает: exclude /],
      ['by-cve: true', /не принимает: by-cve /],
      ['only-fixed: false\nсвоя: 1', /не принимает: only-fixed, своя /],
      ['db: {update-url: "http://127.0.0.1:28123"}', /не принимает: db /],
      ['ignore: [', /\.grype\.yaml не читается/],
      ['- одна строка', /не перечень настроек/],
      ['ignore: {vulnerability: CVE-1}', /не перечень записей/],
      [`ignore: [{${whole}}, {package: {type: java-archive}}]`, /запись ignore № 2: незнакомые ключи: package\.type /],
      ['ignore: [{vulnerability: CVE-1, reason: причина, pakage: {name: one, version: 1.0}}]', /№ 1: незнакомые ключи: pakage /],
      ['ignore: [{vulnerability: CVE-1, reason: " ", package: {name: one}}]', /№ 1: не хватает reason, package\.version /],
      ['ignore: [{reason: причина, package: {version: 1.0}}]', /№ 1: не хватает vulnerability, package\.name /],
      [`ignore: [{${whole.replace('one', '"one.*"')}}]`, /№ 1: one\.\* — шаблон/],
    ]) {
      await writeFile(path.join(root, '.grype.yaml'), text);
      const answer = await audited(root);
      assert.equal(answer.code, 2, `${text}\n${answer.output}`);
      assert.match(answer.output, expected);
    }
    await rm(path.join(root, '.grype.yaml'));
    const answer = await audited(root, { more: { GRYPE_EXCLUDE: '**/*.jar', GRYPE_DB_CACHE_DIR: '/tmp/other' } });
    assert.equal(answer.code, 2, answer.output);
    assert.match(answer.output, /уберите их: .*GRYPE_EXCLUDE/);
    assert.match(answer.output, /уберите их: .*GRYPE_DB_CACHE_DIR/);
  });
});

// REQ-DEPS-012
test('уязвимость другого продукта из перечня ядра не роняет набор ни при какой версии и печатается с причиной', async () => {
  const redHat = (name) => match(name, '11.0.30', 'CVE-2016-5425', 'High', byCpe('cpe:2.3:a:apache:tomcat:*:*:*:*:*:*:*:*'));
  const embedded = { file: 'tomcat-embed-core-11.0.30.jar', line: 'org.apache.tomcat.embed:tomcat-embed-core:jar:11.0.30:compile' };
  await on({ nested: [embedded.file], listed: [embedded], answer: { matches: [redHat('tomcat-embed-core')] } }, async (root) => {
    const answer = await audited(root);
    assert.equal(answer.code, 0, answer.output);
    assert.match(answer.output, /по перечню ядра \(REQ-DEPS-012\): 1\.[\s\S]*tomcat-embed-core\s+11\.0\.30\s+9\.9\.9\s+CVE-2016-5425\s+High\s+права на файлы/);
  });
  const library = (group) => [{ group, artifact: 'tomcat-embed-core', version: '11.0.30' }];
  const blocking = (one, libraries) => sorted({ matches: [one] }, libraries).blocking.length;
  assert.equal(blocking(redHat('tomcat-embed-core'), library('org.apache.tomcat.embed')), 0);
  assert.equal(blocking(redHat('tomcat-embed-core'), library('example.other')), 1);
  assert.equal(blocking(redHat('tomcat-embed-core'), []), 1);
  assert.equal(blocking({ ...redHat('tomcat-embed-core'), matchDetails: direct }, library('org.apache.tomcat.embed')), 1);
  assert.equal(blocking(match('tomcat-embed-core', '11.0.30', 'CVE-2016-9999', 'High', byCpe('cpe:2.3:a:apache:tomcat:*:*:*:*:*:*:*:*')), library('org.apache.tomcat.embed')), 1);
});

// REQ-DEPS-012
test('уязвимости сервера SSH-1 и Erlang/OTP не роняют набор на jagged-ssh, а любая другая на ней роняет', async () => {
  const ssh = byCpe('cpe:2.3:a:ssh:ssh:*:*:*:*:*:*:*:*');
  const finding = (id, details = ssh) => match('jagged-ssh', '1.0.0', id, 'High', details);
  const others = [finding('CVE-2001-0471'), finding('CVE-2011-0766')];
  const jagged = { file: 'jagged-ssh-1.0.0.jar', line: 'com.exceptionfactory.jagged:jagged-ssh:jar:1.0.0:compile' };
  const service = (...matches) => ({ nested: [jagged.file], listed: [jagged], answer: { matches } });
  await on(service(...others), async (root) => {
    const answer = await audited(root);
    assert.equal(answer.code, 0, answer.output);
    assert.match(answer.output, /по перечню ядра \(REQ-DEPS-012\): 2\./);
    assert.match(answer.output, /jagged-ssh\s+1\.0\.0\s+9\.9\.9\s+CVE-2001-0471\s+High\s+журнал попыток входа сервера SSH-1/);
    assert.match(answer.output, /jagged-ssh\s+1\.0\.0\s+9\.9\.9\s+CVE-2011-0766\s+High\s+предсказуемые случайные числа библиотеки ssh из Erlang\/OTP/);
  });
  await on(service(...others, finding('CVE-2099-0001')), async (root) => {
    const answer = await audited(root);
    assert.equal(answer.code, 1, answer.output);
    assert.match(answer.output, /не пройден: уровня High и выше — 1, из них только по имени продукта — 1/);
  });
  const blocking = (one, group) => sorted({ matches: [one] }, [{ group, artifact: 'jagged-ssh', version: '1.0.0' }]).blocking.map(({ id }) => id);
  for (const id of ['CVE-2001-0471', 'CVE-2011-0766']) {
    assert.deepEqual(blocking(finding(id), 'com.exceptionfactory.jagged'), []);
    assert.deepEqual(blocking(finding(id), 'example.other'), [id]);
    assert.deepEqual(blocking(finding(id, direct), 'com.exceptionfactory.jagged'), [id]);
  }
});

// REQ-DEPS-012
test('полная запись ignore исключает уязвимость этой библиотеки под всеми номерами и печатается с причиной', async () => {
  const rule = { vulnerability: 'GHSA-1', reason: 'не вызывается:\n  задача X-1', package: { name: 'core', version: '1' } };
  const cpe = byCpe('cpe:2.3:a:apache:tomcat:*:*:*:*:*:*:*:*');
  const ignoredMatches = [match('core', '1', 'GHSA-1', 'Critical', direct, { ...also('CVE-1'), ...under({ package: { type: 'java-archive' } }, rule) })];
  await on({ answer: { matches: [match('core', '1', 'CVE-1', 'Critical', cpe)], ignoredMatches } }, async (root) => {
    const answer = await audited(root);
    assert.equal(answer.code, 0, answer.output);
    assert.match(answer.output, /GHSA-1\s+Critical\s+не вызывается: задача X-1\n/);
  });
  assert.deepEqual(sorted({ matches: [match('el', '1', 'CVE-1', 'Critical', cpe)], ignoredMatches }).blocking.map((one) => one.name), ['el']);
});

// REQ-DEPS-012
test('запись ignore без уязвимости, точного имени, версии или причины — код 2 с названием недостающего', async () => {
  const whole = { vulnerability: 'GHSA-1', reason: 'причина', package: { name: 'log4j-core', version: '2.14.1' } };
  for (const [rule, missing] of [
    [{ package: { type: 'java-archive' } }, /хватает уязвимости, точного имени библиотеки, версии, причины/],
    [{ ...whole, package: undefined }, /хватает точного имени библиотеки, версии\n/],
    [{ ...whole, package: { ...whole.package, name: 'log4j.*' } }, /хватает точного имени библиотеки\n/],
    [{ ...whole, package: { name: 'log4j-core' } }, /хватает версии\n/],
    [{ ...whole, vulnerability: '' }, /хватает уязвимости\n/],
    [{ ...whole, reason: ' ' }, /хватает причины\n/],
  ]) {
    await on({ answer: { matches: [], ignoredMatches: [match('log4j-core', '2.14.1', 'GHSA-1', 'Critical', direct, under(rule))] } }, async (root) => {
      const answer = await audited(root);
      assert.equal(answer.code, 2, answer.output);
      assert.match(answer.output, /log4j-core 2\.14\.1 GHSA-1: не хватает /);
      assert.match(answer.output, missing);
    });
  }
  const minor = sorted({ ignoredMatches: [match('log4j-core', '2.14.1', 'GHSA-2', 'Medium', direct, under({}))] });
  assert.deepEqual(minor.vague, []);
});

// REQ-DEPS-012
test('CPE, объявленный для Maven с именем этой библиотеки, — точное совпадение; ниже High — только отчёт', () => {
  const answer = sorted({
    matches: [
      match('postgresql', '42.7.14', 'CVE-2026-134841', 'High', byCpe('cpe:2.3:a:org.postgresql:postgresql:*:*:*:*:*:maven:*:*')),
      match('postgresql', '42.7.14', 'CVE-2026-134841', 'High', byCpe('cpe:2.3:a:org.postgresql:postgresql:*:*:*:*:*:maven:*:*')),
      match('postgresql', '42.7.14', 'CVE-2026-134847', 'Medium', byCpe('cpe:2.3:a:org.postgresql:postgresql:*:*:*:*:*:maven:*:*')),
      match('postgresql', '42.7.14', 'CVE-2017-8806', 'Medium', byCpe('cpe:2.3:a:postgresql:postgresql:*:*:*:*:*:*:*:*')),
      match('hibernate-validator', '9.0.3', 'CVE-1', 'High', byCpe('cpe:2.3:a:validator:validator:*:*:*:*:*:maven:*:*')),
    ],
    ignoredMatches: [match('one', '1', 'CVE-2', 'High', direct)],
  });
  assert.deepEqual(answer.exact.map((one) => one.id), ['CVE-2026-134841', 'CVE-2026-134847']);
  assert.deepEqual(answer.blocking.map((one) => one.id), ['CVE-2026-134841', 'CVE-1']);
  assert.deepEqual(answer.similar.map((one) => one.id), ['CVE-1', 'CVE-2017-8806']);
  assert.deepEqual(answer.ignored.map((one) => one.id), ['CVE-2']);
});

// REQ-DEPS-011
test('перечень Maven читается с классификатором, пометкой необязательной зависимости и без имени модуля', () => {
  assert.deepEqual(listedArtifacts([
    'The following files have been resolved:',
    '   g.one:a-one:jar:1.0:compile:/r/a-one-1.0.jar -- module a.one [auto]',
    '   g.two:a-two:jar:linux-x86_64:2.0:runtime:/r/with space/a-two-2.0-linux-x86_64.jar',
    '   g.three:a-three:jar:3.0:compile (optional):/r/a-three-3.0.jar',
    '   g.four:a-four:pom:4.0:compile:/r/a-four-4.0.pom',
  ].join('\n')), [
    { group: 'g.one', artifact: 'a-one', version: '1.0', file: '/r/a-one-1.0.jar' },
    { group: 'g.two', artifact: 'a-two', version: '2.0', file: '/r/with space/a-two-2.0-linux-x86_64.jar' },
    { group: 'g.three', artifact: 'a-three', version: '3.0', file: '/r/a-three-3.0.jar' },
  ]);
});

// REQ-DEPS-012
test('знаки версии, особые для CPE и purl, экранируются', () => {
  const [one] = withCoordinates({}, [{ group: 'g', artifact: 'a', version: '1.0+build' }]).components;
  assert.equal(one.cpe, 'cpe:2.3:a:g:a:1.0\\+build:*:*:*:*:*:*:*');
  assert.equal(one.purl, 'pkg:maven/g/a@1.0%2Bbuild');
});

// REQ-DEPS-011
test('архив читается и с приставкой запускающего скрипта перед ним', () => {
  const jar = Buffer.concat([Buffer.from('#!/bin/bash\nexit 0\n'), jarOf({ 'BOOT-INF/lib/a.jar': 'тело' })]);
  const [entry] = entries(jar);
  assert.equal(entry.name, 'BOOT-INF/lib/a.jar');
  assert.equal(contentOf(jar, entry).toString(), 'тело');
  assert.throws(() => entries(Buffer.from('не архив, а просто текст')), /не архив jar/);
});
