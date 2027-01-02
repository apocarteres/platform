import assert from 'node:assert/strict';
import test from 'node:test';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const run = promisify(execFile);
const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const cli = path.join(packageRoot, 'bin', 'conventions.mjs');
const maven = path.resolve(packageRoot, '..', '..', 'mvnw');

// REQ-DEPS-011, REQ-QUALITY-014
const VULNERABLE = [
  ['org.springframework.boot', 'spring-boot-security', '4.0.8'],
  ['org.postgresql', 'postgresql', '42.7.14'],
  ['org.springframework', 'spring-core', '7.0.8'],
  ['org.springframework', 'spring-expression', '7.0.8'],
  ['org.apache.kafka', 'kafka-clients', '4.1.2'],
  ['org.apache.logging.log4j', 'log4j-core', '2.25.3'],
  ['org.apache.tomcat.embed', 'tomcat-embed-core', '11.0.30'],
  ['com.exceptionfactory.jagged', 'jagged-ssh', '1.0.0'],
];

function pom(dependencies) {
  return `<project xmlns="http://maven.apache.org/POM/4.0.0">
  <modelVersion>4.0.0</modelVersion>
  <groupId>example.test</groupId>
  <artifactId>service</artifactId>
  <version>1.0</version>
  <dependencies>
${dependencies.map(([group, artifact, version]) => `    <dependency>
      <groupId>${group}</groupId>
      <artifactId>${artifact}</artifactId>
      <version>${version}</version>
      <exclusions><exclusion><groupId>*</groupId><artifactId>*</artifactId></exclusion></exclusions>
    </dependency>`).join('\n')}
  </dependencies>
  <build>
    <plugins>
      <plugin>
        <groupId>org.springframework.boot</groupId>
        <artifactId>spring-boot-maven-plugin</artifactId>
        <version>4.0.10</version>
        <configuration><mainClass>example.Main</mainClass></configuration>
        <executions><execution><goals><goal>repackage</goal></goals></execution></executions>
      </plugin>
    </plugins>
  </build>
</project>
`;
}

async function audited(root) {
  return run(process.execPath, [cli, 'dependency-audit', '--root', root, '--maven', maven])
    .then(({ stdout, stderr }) => ({ code: 0, output: `${stdout}${stderr}` }),
      (failure) => ({ code: failure.code, output: `${failure.stdout ?? ''}${failure.stderr ?? ''}` }));
}

function rows(output, title) {
  const lines = output.split('\n');
  const found = [];
  for (let at = lines.findIndex((line) => line.startsWith(title)) + 1; at > 0 && lines[at]?.startsWith('  '); at += 1) {
    const [name, version, , id, severity] = lines[at].trim().split(/ {2,}/);
    found.push({ name, version, id, severity });
  }
  return found;
}

function high(table, library, version) {
  return table.filter((one) => one.name === library && one.version === version && ['High', 'Critical'].includes(one.severity)).map((one) => one.id);
}

// REQ-DEPS-011, REQ-DEPS-012, REQ-QUALITY-014
test('аудит собранной службы отказывает на заведомо уязвимых библиотеках и говорит, каких находок база не показала', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'audit-live-'));
  try {
    await writeFile(path.join(root, 'pom.xml'), pom(VULNERABLE));
    await run(maven, ['-B', '-ntp', '-q', 'package'], { cwd: root });
    const { code, output } = await audited(root);
    assert.equal(code, 1, output);
    const exact = rows(output, 'Уязвимости по координатам Maven');
    const similar = rows(output, 'Совпадения только по имени продукта');
    const foreign = rows(output, 'Уязвимости других продуктов по перечню ядра');
    const listed = [['spring-boot-security', '4.0.8'], ['postgresql', '42.7.14'], ['log4j-core', '2.25.3']];
    const unlisted = listed.filter(([library, version]) => high(exact, library, version).length === 0);
    assert.notEqual(unlisted.length, listed.length, output);

    const missing = unlisted.map(([library, version]) => `уязвимостей уровня High и выше по координатам Maven у ${library} ${version}`);
    if (high(similar, 'spring-core', '7.0.8').length + high(similar, 'kafka-clients', '4.1.2').length > 0) {
      assert.match(output, /не пройден: уровня High и выше — \d+, из них только по имени продукта — [1-9]/, output);
    } else {
      missing.push('совпадений только по имени продукта уровня High и выше');
    }
    for (const [library, version] of [['tomcat-embed-core', '11.0.30'], ['jagged-ssh', '1.0.0']]) {
      const others = high(foreign, library, version);
      if (others.length > 0) {
        const own = [...exact, ...similar].filter((one) => one.name === library).map((one) => one.id);
        assert.deepEqual(others.filter((id) => own.includes(id)), [], output);
      } else {
        missing.push(`уязвимостей другого продукта по перечню ядра у ${library} ${version}`);
      }
    }
    if (missing.length > 0) t.diagnostic(`база не показала: ${missing.join(', ')}; эти роды проверяют сохранённые образцы`);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
