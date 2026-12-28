import assert from 'node:assert/strict';
import test from 'node:test';
import path from 'node:path';
import os from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { chmod, copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { environmentWithoutGit } from '../lib/release/git.mjs';
import { writeReceipt } from '../lib/release/receipt.mjs';

const run = promisify(execFile);
const here = path.dirname(fileURLToPath(import.meta.url));
const CORE = path.resolve(here, '../../..');
const HOOK = 'scripts/git-hooks/pre-push';
const EMPTY = '0'.repeat(40);

const CONVENTIONS = `import { appendFileSync } from 'node:fs';
appendFileSync(process.env.CALLS, \`conventions \${process.argv[2]}\\n\`);
if (process.argv[2] === 'attested') await import('${pathToFileURL(path.join(CORE, 'packages/project-conventions/bin/conventions.mjs'))}');
`;

const FAKE_MISE = `#!/usr/bin/env bash
echo "mise $* GIT_DIR=\${GIT_DIR-unset}" >> "$CALLS"
exit "$CHECK_CODE"
`;

async function sandbox() {
  const root = await mkdtemp(path.join(os.tmpdir(), 'pre-push-'));
  const calls = path.join(root, 'target/calls.log');
  for (const dir of ['scripts/git-hooks', 'packages/project-conventions/bin', 'bin', 'target']) {
    await mkdir(path.join(root, dir), { recursive: true });
  }
  await copyFile(path.join(CORE, HOOK), path.join(root, HOOK));
  await writeFile(path.join(root, 'packages/project-conventions/bin/conventions.mjs'), CONVENTIONS);
  await writeFile(path.join(root, 'bin/mise'), FAKE_MISE);
  await chmod(path.join(root, 'bin/mise'), 0o755);
  await writeFile(path.join(root, '.gitignore'), 'target/\n');
  const git = (...args) => run('git', ['-C', root, ...args], { env: environmentWithoutGit() });
  await git('init', '--quiet');
  await git('config', 'user.email', 'test@example.test');
  await git('config', 'user.name', 'Test');
  await git('add', '-A');
  await git('commit', '--quiet', '-m', 'состояние');
  const commit = (await git('rev-parse', 'HEAD')).stdout.trim();
  return {
    root,
    commit,
    async push({ local = commit, checkCode = 0 } = {}) {
      await rm(calls, { force: true });
      const env = {
        ...environmentWithoutGit(),
        GIT_DIR: path.join(root, '.git'),
        PATH: `${path.join(root, 'bin')}:${process.env.PATH}`,
        CALLS: calls,
        CHECK_CODE: String(checkCode),
      };
      const child = run('bash', [path.join(root, HOOK)], { cwd: root, env });
      child.child.stdin.end(`refs/heads/x ${local} refs/heads/x ${EMPTY}\n`);
      const code = await child.then(() => 0, (error) => error.code);
      return { code, calls: (await readFile(calls, 'utf8')).trim().split('\n') };
    },
    receipt: (checks) => writeReceipt(root, {
      commit, completedAt: '2026-09-07T00:00:00Z', checks, run: { command: 'mise run check', exitCode: 0 },
    }),
    stop: () => rm(root, { recursive: true, force: true }),
  };
}

// REQ-QUALITY-004
test('отправка без расписки гоняет check, и его отказ не пускает', async () => {
  const one = await sandbox();
  try {
    const refused = await one.push({ checkCode: 3 });
    assert.equal(refused.code, 3);
    assert.deepEqual(refused.calls, ['conventions commits', 'conventions attested', 'mise run check GIT_DIR=unset']);
    assert.equal((await one.push()).code, 0);
  } finally {
    await one.stop();
  }
});

// REQ-QUALITY-004
test('расписка о check или verify заменяет прогон, документы при этом проверяются', async () => {
  const one = await sandbox();
  try {
    for (const checks of [['check'], ['check', 'verify'], ['verify']]) {
      await one.receipt(checks);
      const pushed = await one.push();
      assert.equal(pushed.code, 0, checks.join());
      assert.deepEqual(pushed.calls, ['conventions commits', 'conventions attested', 'conventions docs-check'], checks.join());
    }
    await one.receipt(['lint']);
    assert.ok((await one.push()).calls.some((call) => call.startsWith('mise run check')));
  } finally {
    await one.stop();
  }
});

test('удаление ветки набора не гоняет', async () => {
  const one = await sandbox();
  try {
    const deleted = await one.push({ local: EMPTY });
    assert.equal(deleted.code, 0);
    assert.deepEqual(deleted.calls, ['conventions docs-check']);
  } finally {
    await one.stop();
  }
});
