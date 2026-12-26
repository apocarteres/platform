import assert from 'node:assert/strict';
import test from 'node:test';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

const CORE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

async function documented() {
  const text = await readFile(path.join(CORE, 'docs/runbooks/local-publishing.md'), 'utf8');
  const block = /<!-- platform-pin:begin -->\n```bash\n([\s\S]*?)```\n<!-- platform-pin:end -->/.exec(text);
  assert.ok(block, 'в инструкции нет блока сверки');
  return block[1];
}

async function installation(t) {
  const root = await mkdtemp(path.join(tmpdir(), 'platform-pin-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const origin = path.join(root, 'origin');
  const clone = path.join(root, 'clone');
  const git = (directory, ...args) => execFileSync('git', ['-C', directory, '-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', '-c', 'tag.gpgsign=false', ...args], { encoding: 'utf8' }).trim();
  const release = async (content) => {
    await writeFile(path.join(origin, 'install.sh'), content);
    git(origin, 'add', 'install.sh');
    git(origin, 'commit', '-qm', content);
    return git(origin, 'rev-parse', 'HEAD');
  };
  execFileSync('git', ['init', '-q', origin]);
  const released = await release('released');
  git(origin, 'tag', '-a', '-m', 'v1', 'v1.0.0');
  execFileSync('git', ['clone', '-q', origin, clone]);
  const script = `set -euo pipefail\n${await documented()}cat "$PLATFORM_DIR/install.sh"\n`;
  const install = async (pinned) => {
    const file = path.join(root, '.platform-version');
    await writeFile(file, pinned);
    return spawnSync('bash', ['-c', script], { encoding: 'utf8', env: { ...process.env, VERSION_FILE: file, PLATFORM_DIR: clone } });
  };
  const move = async () => {
    await release('moved');
    git(origin, 'tag', '-f', '-a', '-m', 'v1', 'v1.0.0');
  };
  return { released, install, move };
}

// REQ-PUBLISHING-016
test('тег на названном коммите устанавливается', async (t) => {
  const { released, install } = await installation(t);
  for (const pinned of [`v1.0.0 ${released}\n`, `v1.0.0\n${released}\n`]) {
    const done = await install(pinned);
    assert.equal(done.status, 0, done.stderr);
    assert.equal(done.stdout.trim().split('\n').at(-1), 'released');
  }
});

// REQ-PUBLISHING-016
test('переставленный тег останавливает установку до запуска полученного', async (t) => {
  const { released, install, move } = await installation(t);
  await move();
  const done = await install(`v1.0.0 ${released}\n`);
  assert.equal(done.status, 1);
  assert.match(done.stderr, /тег переставлен/);
  assert.doesNotMatch(done.stdout, /moved/);
});

// REQ-PUBLISHING-016
test('файл без хеша действует как прежде и говорит об этом один раз', async (t) => {
  const { install } = await installation(t);
  const done = await install('v1.0.0\n');
  assert.equal(done.status, 0, done.stderr);
  assert.equal(done.stderr.match(/нет хеша/g).length, 1);
});
