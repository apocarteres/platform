import assert from 'node:assert/strict';
import test from 'node:test';
import path from 'node:path';
import os from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { chmod, copyFile, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { environmentWithoutGit } from '../lib/release/git.mjs';

const run = promisify(execFile);
const here = path.dirname(fileURLToPath(import.meta.url));
const CORE = path.resolve(here, '../../..');
const RUNNER = 'scripts/verify-runner/runner.sh';

const FAKE_DOCKER = `#!/usr/bin/env bash
echo "$*" >> "$DOCKER_CALLS"
case "$1 $2" in
  "context show") echo test ;;
  "run --rm") echo 999 ;;
  "inspect -f")
    case "$3" in
      *HostConfig.Init*) echo "$CONTAINER_INIT" ;;
      *State.Running*) echo true ;;
    esac ;;
esac
[ "$1 $2" = "exec -i" ] && cat >/dev/null
[ "$1" = cp ] && [ "\${2%.json}" != "$2" ] && echo '{"checks":["check"],"run":{"command":"mise run check","exitCode":0},"commit":"'"$(basename "$2" .json)"'"}' > "$3"
exit 0
`;

async function sandbox(init) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'verify-runner-'));
  await mkdir(path.join(root, 'scripts/verify-runner'), { recursive: true });
  await mkdir(path.join(root, 'bin'));
  await copyFile(path.join(CORE, RUNNER), path.join(root, RUNNER));
  await mkdir(path.join(root, 'packages'));
  await symlink(path.join(CORE, 'packages/project-conventions'), path.join(root, 'packages/project-conventions'));
  await writeFile(path.join(root, '.gitignore'), 'target/\nbin/\npackages/\ndocker-calls.log\n');
  await writeFile(path.join(root, 'scripts/verify-runner/Dockerfile'), 'FROM scratch\n');
  await writeFile(path.join(root, 'bin/docker'), FAKE_DOCKER);
  await chmod(path.join(root, 'bin/docker'), 0o755);
  const git = (...args) => run('git', ['-C', root, ...args], { env: environmentWithoutGit() });
  await git('init', '--quiet');
  await git('config', 'user.email', 'test@example.test');
  await git('config', 'user.name', 'Test');
  await git('add', '-A');
  await git('commit', '--quiet', '-m', 'состояние');
  const env = {
    ...environmentWithoutGit(),
    PATH: `${path.join(root, 'bin')}:${process.env.PATH}`,
    DOCKER_CALLS: path.join(root, 'docker-calls.log'),
    CONTAINER_INIT: init,
  };
  return {
    root,
    async runner(...args) {
      try {
        const { stdout, stderr } = await run('bash', [path.join(root, RUNNER), ...args], { env });
        return { code: 0, output: `${stdout}${stderr}` };
      } catch (error) {
        return { code: error.code, output: `${error.stdout}${error.stderr}` };
      }
    },
    async calls() {
      return (await readFile(env.DOCKER_CALLS, 'utf8')).trim().split('\n');
    },
    stop: () => rm(root, { recursive: true, force: true }),
  };
}

// CORE-OPS-110
test('сборочный контейнер создаётся с init: осиротевшие процессы собирает PID 1', async () => {
  const one = await sandbox('true');
  try {
    const prepared = await one.runner('prepare');
    assert.equal(prepared.code, 0, prepared.output);
    const create = (await one.calls()).find((call) => call.startsWith('create '));
    assert.ok(create !== undefined, 'контейнер не создавался');
    assert.match(create, /(^| )--init( |$)/, create);
  } finally {
    await one.stop();
  }
});

// CORE-OPS-110
test('контейнер без init — отказ прогона с подсказкой пересоздать, до перезапуска контейнера', async () => {
  for (const init of ['false', '<nil>']) {
    const one = await sandbox(init);
    try {
      const refused = await one.runner('verify');
      assert.equal(refused.code, 1, refused.output);
      assert.match(refused.output, /без init.*mise run verify-runner-prepare/);
      assert.equal((await one.calls()).some((call) => call.startsWith('restart ') || call.startsWith('exec ')), false,
        'прогон начался в контейнере без init');
    } finally {
      await one.stop();
    }
  }
});

// CORE-OPS-110
test('контейнер с init — прогон идёт', async () => {
  const one = await sandbox('true');
  try {
    const passed = await one.runner('verify');
    assert.equal(passed.code, 0, passed.output);
    assert.ok((await one.calls()).some((call) => call.startsWith('restart ')));
  } finally {
    await one.stop();
  }
});

// REQ-QUALITY-004, REQ-RELEASE-003
test('--check приносит расписку об одном check, убирает её из контейнера и при имеющейся расписке не гоняет', async () => {
  const one = await sandbox('true');
  try {
    const passed = await one.runner('verify', '--check');
    assert.equal(passed.code, 0, passed.output);
    const calls = await one.calls();
    assert.ok(calls.some((call) => call.includes('receipt --checks check -- mise run check')), passed.output);
    assert.equal(calls.some((call) => call.includes('mise run verify')), false, 'прогнан полный набор');
    assert.ok(calls.some((call) => /^exec platform-verify-runner rm -f \/work\/src\/target\/verify\/[0-9a-f]{40}\.json$/.test(call)));

    const again = await one.runner('verify', '--check');
    assert.equal(again.code, 0, again.output);
    assert.match(again.output, /Расписка на [0-9a-f]{8} есть: check/);
    assert.equal((await one.calls()).length, calls.length, 'контейнер тронут при имеющейся расписке');
  } finally {
    await one.stop();
  }
});

test('--check и --run вместе — отказ', async () => {
  const one = await sandbox('true');
  try {
    const refused = await one.runner('verify', '--check', '--run', 'true');
    assert.equal(refused.code, 1);
    assert.match(refused.output, /не задаются вместе/);
  } finally {
    await one.stop();
  }
});
