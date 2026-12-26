import assert from 'node:assert/strict';
import test from 'node:test';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { chmod, copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const run = promisify(execFile);
const CORE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

async function put(root, file, content) {
  await mkdir(path.dirname(path.join(root, file)), { recursive: true });
  await writeFile(path.join(root, file), content);
}

// REQ-DEPS-011, REQ-DEPS-012
test('пример службы для аудита берёт каждый стартер набора ядра, а отказ аудита роняет шаг', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'starters-audit-test-'));
  try {
    await mkdir(path.join(root, 'scripts'));
    await copyFile(path.join(CORE, 'scripts/starters-audit.sh'), path.join(root, 'scripts/starters-audit.sh'));
    await chmod(path.join(root, 'scripts/starters-audit.sh'), 0o755);
    await put(root, 'platform-bom/pom.xml', await readFile(path.join(CORE, 'platform-bom/pom.xml'), 'utf8'));
    await put(root, 'pom.xml', '<project/>');
    await put(root, 'mvnw', `#!/bin/sh
case "$*" in *service/pom.xml*) cp "$2" "${root}/example.xml";; esac
`);
    await chmod(path.join(root, 'mvnw'), 0o755);
    await put(root, 'packages/project-conventions/bin/conventions.mjs', 'process.exitCode = 2;\n');
    await run('git', ['init', '-q'], { cwd: root });

    const failure = await run(path.join(root, 'scripts/starters-audit.sh'), [], { env: { ...process.env, HOME: root } })
      .then(() => null, (error) => error);
    assert.equal(failure?.code, 2, failure?.stderr);

    const modules = [...(await readFile(path.join(CORE, 'pom.xml'), 'utf8')).matchAll(/<module>([^<]+)<\/module>/g)];
    const starters = modules.map(([, name]) => name)
      .filter((name) => !['platform-bom', 'platform-service-parent', 'platform-arch-rules'].includes(name));
    const example = await readFile(path.join(root, 'example.xml'), 'utf8');
    assert.ok(starters.length > 0);
    assert.deepEqual(starters.filter((name) => !example.includes(`<artifactId>${name}</artifactId>`)), []);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
