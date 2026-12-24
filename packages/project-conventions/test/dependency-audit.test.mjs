import assert from 'node:assert/strict';
import test from 'node:test';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { contentOf, entries } from '../lib/archive.mjs';
import { listedArtifacts, sorted, withCoordinates } from '../lib/dependency-audit.mjs';
import { jarOf } from './jar.mjs';

const run = promisify(execFile);
const cli = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'conventions.mjs');

// REQ-DEPS-011
const SECURITY = { file: 'spring-boot-security-4.0.8.jar', line: 'org.springframework.boot:spring-boot-security:jar:4.0.8:compile' };

// REQ-DEPS-012
function match(name, version, id, severity, details) {
  return { artifact: { name, version }, vulnerability: { id, severity, fix: { versions: ['9.9.9'] } }, matchDetails: details };
}

const direct = [{ type: 'exact-direct-match' }];
const byCpe = (...cpes) => [{ type: 'cpe-match', found: { cpes } }];

// REQ-DEPS-011
async function service({ nested = [SECURITY.file], listed = [SECURITY], answer = { matches: [] } } = {}) {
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
  await writeFile(path.join(root, 'answer.json'), JSON.stringify(answer));
  await writeFile(path.join(root, 'mvnw'), `#!${process.execPath}
const fs = require('node:fs');
const output = process.argv.find((one) => one.startsWith('-DoutputFile=')).slice('-DoutputFile='.length);
fs.copyFileSync(${JSON.stringify(path.join(root, 'list.txt'))}, output);
`);
  await mkdir(path.join(root, 'bin'));
  await writeFile(path.join(root, 'bin/grype'), `#!${process.execPath}
const fs = require('node:fs');
const [subject, , format] = process.argv.slice(2);
if (format === 'cyclonedx-json') console.log(JSON.stringify({ bomFormat: 'CycloneDX', components: [{ name: 'shaded', purl: 'pkg:maven/a/shaded@1' }] }));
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
async function audited(root, { args = [], PATH = `${path.join(root, 'bin')}${path.delimiter}${process.env.PATH}` } = {}) {
  try {
    const { stdout, stderr } = await run(process.execPath, [cli, 'dependency-audit', '--root', root, ...args], { env: { ...process.env, PATH } });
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

// REQ-DEPS-012
test('уязвимость уровня High по координатам роняет проверку, совпадение по похожему имени — нет', async () => {
  const similar = match('tomcat-embed-core', '11.0.30', 'CVE-2016-5425', 'High', byCpe('cpe:2.3:a:apache:tomcat:*:*:*:*:*:*:*:*'));
  await on({ answer: { matches: [similar] } }, async (root) => {
    const answer = await audited(root);
    assert.equal(answer.code, 0, answer.output);
    assert.match(answer.output, /похожему имени: 1[\s\S]*CVE-2016-5425/);
  });
  await on({ answer: { matches: [similar, match('spring-boot-security', '4.0.8', 'GHSA-qrf8-rpgm-gx6r', 'High', direct)] } }, async (root) => {
    const answer = await audited(root);
    assert.equal(answer.code, 1, answer.output);
    assert.match(answer.output, /spring-boot-security\s+4\.0\.8\s+9\.9\.9\s+GHSA-qrf8-rpgm-gx6r\s+High/);
    assert.match(answer.output, /не пройден: уровня High и выше — 1/);
  });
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
  assert.deepEqual(answer.blocking.map((one) => one.id), ['CVE-2026-134841']);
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
  const [one] = withCoordinates({}, [{ group: 'g', artifact: 'a', version: '1.0+build', sum: 'x' }]).components;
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
