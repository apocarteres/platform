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

// REQ-DEPS-012
const HIDING = `exclude: ["**/*.jar"]
by-cve: true
only-fixed: true
search: {indexed-archives: false}
match: {java: {using-cpes: false}, stock: {using-cpes: false}}
`;

// REQ-DEPS-011, REQ-QUALITY-014
test('аудит собранной службы отказывает на заведомо уязвимых spring-boot-security 4.0.8, драйвере PostgreSQL 42.7.14, Spring Framework 7.0.8 и kafka-clients 4.1.2', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'audit-live-'));
  try {
    await writeFile(path.join(root, 'pom.xml'), pom(VULNERABLE));
    await run(maven, ['-B', '-ntp', '-q', 'package'], { cwd: root });
    const answer = await audited(root);
    assert.equal(answer.code, 1, answer.output);
    const [exact, similar = ''] = (answer.output.split('Уязвимости по координатам Maven')[1] ?? '').split('Совпадения только по имени продукта');
    assert.match(exact, /spring-boot-security\s+4\.0\.8\s.*\s(High|Critical)\n/, answer.output);
    assert.match(exact, /postgresql\s+42\.7\.14\s.*CVE-2026-134841\s+High\n/, answer.output);
    assert.match(similar, /spring-core\s+7\.0\.8\s.*CVE-2026-59283\s+Critical\n/, answer.output);
    assert.match(similar, /kafka-clients\s+4\.1\.2\s.*CVE-2026-111108\s+Critical\n/, answer.output);
    assert.match(answer.output, /log4j-core\s+2\.25\.3\s.*CVE-2026-34478\s+High\n/, answer.output);

    await writeFile(path.join(root, '.grype.yaml'), HIDING);
    const same = await audited(root);
    assert.equal(same.code, 1, same.output);
    assert.equal(same.output.replace(/^Из \.grype\.yaml .*\n/m, ''), answer.output);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
