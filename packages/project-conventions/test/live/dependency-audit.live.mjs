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

// REQ-DEPS-011, REQ-QUALITY-014
test('аудит собранной службы отказывает на заведомо уязвимых spring-boot-security 4.0.8, драйвере PostgreSQL 42.7.14, Spring Framework 7.0.8 и kafka-clients 4.1.2', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'audit-live-'));
  try {
    await writeFile(path.join(root, 'pom.xml'), pom(VULNERABLE));
    await run(maven, ['-B', '-ntp', '-q', 'package'], { cwd: root });
    const answer = await audited(root);
    assert.equal(answer.code, 1, answer.output);
    const [listed, others = ''] = (answer.output.split('Уязвимости по координатам Maven')[1] ?? '').split('Уязвимости других продуктов по перечню ядра');
    const [exact, similar = ''] = listed.split('Совпадения только по имени продукта');
    const coordinates = exact;
    const blocking = (section, library, version) => new RegExp(`^\\s+${library}\\s+${version.replaceAll('.', '\\.')}\\s.*\\s(High|Critical)$`, 'm').test(section);
    assert.ok(blocking(exact, 'spring-boot-security', '4.0.8'), answer.output);
    assert.ok(blocking(exact, 'postgresql', '42.7.14'), answer.output);
    assert.ok(blocking(exact, 'log4j-core', '2.25.3'), answer.output);

    const seen = [];
    if (blocking(similar, 'spring-core', '7.0.8') || blocking(similar, 'kafka-clients', '4.1.2')) {
      assert.match(answer.output, /не пройден: уровня High и выше — \d+, из них только по имени продукта — [1-9]/, answer.output);
    } else {
      seen.push('совпадений только по имени продукта уровня High и выше');
    }
    if (/^\s+tomcat-embed-core\s+11\.0\.30\s.*\s(High|Critical)\s+права на файлы/m.test(others)) {
      assert.doesNotMatch(coordinates, /tomcat-embed-core/, answer.output);
    } else {
      seen.push('уязвимостей другого продукта по перечню ядра');
    }
    if (seen.length > 0) t.diagnostic(`база не показала: ${seen.join(', ')}; эти роды проверяют сохранённые образцы`);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
