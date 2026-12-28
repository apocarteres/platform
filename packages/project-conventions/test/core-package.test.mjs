import assert from 'node:assert/strict';
import test from 'node:test';
import path from 'node:path';
import os from 'node:os';
import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmod, copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const CORE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const GROUP = 'maven/io/github/apocarteres/platform';

const INSTALL = `#!/usr/bin/env bash
set -euo pipefail
ROOT_DIR="$(cd "$(dirname "\${BASH_SOURCE[0]}")/.." && pwd)"
REPO="$(printf '%s' "$MAVEN_OPTS" | tr ' ' '\\n' | sed -n 's/^-Dmaven\\.repo\\.local=//p' | tail -1)"
for module in platform-parent platform-alpha platform-bom; do
  target="$REPO/io/github/apocarteres/platform/$module/$1"
  mkdir -p "$target"
  echo "$module" > "$target/$module-$1.pom"
  echo local > "$target/_remote.repositories"
done
[ -f "$ROOT_DIR/no-jar" ] || cp "$ROOT_DIR/source.txt" "$REPO/io/github/apocarteres/platform/platform-alpha/$1/platform-alpha-$1.jar"
mkdir -p "$ROOT_DIR/target/local-packages"
tar -czf "$ROOT_DIR/target/local-packages/core-first-$1.tgz" -C "$ROOT_DIR" source.txt
`;

const GH = `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const [, action, tag, ...rest] = process.argv.slice(2);
const state = process.env.GH_STATE;
const release = path.join(state, tag);
fs.appendFileSync(path.join(state, 'calls.log'), process.argv.slice(2).join(' ') + '\\n');
fs.appendFileSync(path.join(state, 'tokens.log'), action + ' ' + process.env.GH_TOKEN + '\\n');
if (action === 'view') {
  if (!fs.existsSync(release)) {
    console.error('release not found');
    process.exit(1);
  }
  const assets = fs.readdirSync(release).map((name) => ({ name, url: 'file://' + path.join(release, name) }));
  console.log(JSON.stringify({ isDraft: false, assets }));
} else {
  fs.mkdirSync(release, { recursive: true });
  for (const file of rest.slice(0, 2)) fs.copyFileSync(file, path.join(release, path.basename(file)));
}
`;

async function put(root, file, content) {
  await mkdir(path.dirname(path.join(root, file)), { recursive: true });
  await writeFile(path.join(root, file), content);
}

async function sandbox(t, extraEnv = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'core-package-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const core = path.join(root, 'core');
  const origin = path.join(root, 'origin.git');
  const state = path.join(root, 'releases');
  const bin = path.join(root, 'bin');
  const git = (...args) => execFileSync('git', ['-C', core, '-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', '-c', 'tag.gpgsign=false', ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const commit = (message) => {
    git('add', '-A');
    git('commit', '-qm', message);
    return git('rev-parse', 'HEAD');
  };

  await put(core, 'pom.xml', '<project><modules><module>platform-alpha</module><module>platform-bom</module></modules></project>');
  await put(core, 'platform-alpha/pom.xml', '<project/>');
  await put(core, 'platform-bom/pom.xml', '<project><packaging>pom</packaging></project>');
  await put(core, 'packages/first/package.json', JSON.stringify({ name: '@core/first' }));
  await put(core, 'packages/internal/package.json', JSON.stringify({ name: '@core/internal', publishable: false }));
  await put(core, 'scripts/install-local.sh', INSTALL);
  await put(core, '.gitignore', 'target/\n');
  await put(core, 'source.txt', 'released\n');
  await copyFile(path.join(CORE, 'scripts/core-package.mjs'), path.join(core, 'scripts/core-package.mjs'));
  await put(bin, 'gh', GH);
  await Promise.all([path.join(core, 'scripts/install-local.sh'), path.join(bin, 'gh')].map((file) => chmod(file, 0o755)));
  await mkdir(state);
  execFileSync('git', ['init', '-q', '--bare', origin]);
  execFileSync('git', ['init', '-q', core]);
  const released = commit('released');
  git('tag', '-a', '-m', 'v1.2.3', 'v1.2.3');
  git('remote', 'add', 'origin', origin);

  const env = { ...process.env, ...extraEnv, PATH: `${bin}${path.delimiter}${process.env.PATH}`, GH_STATE: state };
  const script = (...args) => spawnSync(process.execPath, [path.join(core, 'scripts/core-package.mjs'), ...args], { cwd: core, encoding: 'utf8', env });
  const calls = async () => {
    const log = await readFile(path.join(state, 'calls.log'), 'utf8').catch(() => '');
    return log.split('\n').filter((line) => /^release (create|upload) /.test(line));
  };
  const remoteTag = () => execFileSync('git', ['-C', origin, 'tag', '--list'], { encoding: 'utf8' }).trim();
  return { root, core, origin, state, git, commit, released, script, calls, remoteTag };
}

const digest = async (file) => createHash('sha256').update(await readFile(file)).digest('hex');

async function unpacked(root, archive) {
  const target = await mkdtemp(path.join(root, 'unpacked-'));
  execFileSync('tar', ['-xzf', archive, '-C', target]);
  return target;
}

// REQ-PUBLISHING-017
test('пакет собирается из тега, а не из рабочей копии, и описывает каждый файл суммой', async (t) => {
  const { root, core, released, commit, script } = await sandbox(t);
  await put(core, 'source.txt', 'after the tag\n');
  commit('after the tag');
  await put(core, 'untracked.env', 'TOKEN=none\n');

  const done = script('pack', '1.2.3');
  assert.equal(done.status, 0, done.stderr);

  const archive = path.join(core, 'target/core-package/core-1.2.3.tar.gz');
  assert.equal(await readFile(`${archive}.sha256`, 'utf8'), `${await digest(archive)}  core-1.2.3.tar.gz\n`);
  const content = await unpacked(root, archive);
  const manifest = JSON.parse(await readFile(path.join(content, 'manifest.json'), 'utf8'));
  assert.equal(manifest.version, '1.2.3');
  assert.equal(manifest.commit, released);
  assert.deepEqual(Object.keys(manifest.files), [
    `${GROUP}/platform-alpha/1.2.3/platform-alpha-1.2.3.jar`,
    `${GROUP}/platform-alpha/1.2.3/platform-alpha-1.2.3.pom`,
    `${GROUP}/platform-bom/1.2.3/platform-bom-1.2.3.pom`,
    `${GROUP}/platform-parent/1.2.3/platform-parent-1.2.3.pom`,
    'npm/core-first-1.2.3.tgz',
  ]);
  for (const [file, sum] of Object.entries(manifest.files)) assert.equal(await digest(path.join(content, file)), sum, file);
  assert.equal(await readFile(path.join(content, `${GROUP}/platform-alpha/1.2.3/platform-alpha-1.2.3.jar`), 'utf8'), 'released\n');
  assert.deepEqual((await readdir(content)).sort(), ['manifest.json', 'maven', 'npm']);
});

// REQ-BUILD-013, REQ-PUBLISHING-017
test('сборка без артефакта не даёт пакета и называет недостающий', async (t) => {
  const { core, git, commit, script } = await sandbox(t);
  await put(core, 'no-jar', '');
  commit('no jar');
  git('tag', 'v1.2.4');

  const done = script('pack', 'v1.2.4');
  assert.equal(done.status, 1);
  assert.match(done.stderr, /platform-alpha-1\.2\.4\.jar/);
  await assert.rejects(readFile(path.join(core, 'target/core-package/core-1.2.4.tar.gz')));
});

// REQ-PUBLISHING-017, REQ-PUBLISHING-009
test('выкладка отправляет тег и вложения один раз, повтор только сверяет', async (t) => {
  const { state, script, calls, remoteTag } = await sandbox(t);

  const first = script('publish', '1.2.3');
  assert.equal(first.status, 0, first.stderr);
  assert.equal(remoteTag(), 'v1.2.3');
  assert.deepEqual((await readdir(path.join(state, 'v1.2.3'))).sort(), ['core-1.2.3.tar.gz', 'core-1.2.3.tar.gz.sha256']);
  assert.equal((await calls()).length, 1);
  assert.match((await calls())[0], /^release create v1\.2\.3 .*--verify-tag/);

  const again = script('publish', '1.2.3');
  assert.equal(again.status, 0, again.stderr);
  assert.match(again.stdout, /уже выложен/);
  assert.equal((await calls()).length, 1);
});

// REQ-PUBLISHING-017
test('тег на origin с другим коммитом останавливает выкладку', async (t) => {
  const { core, git, commit, script, calls } = await sandbox(t);
  await put(core, 'source.txt', 'moved\n');
  const moved = commit('moved');
  git('push', '-q', 'origin', `${moved}:refs/tags/v1.2.3`);

  const done = script('publish', '1.2.3');
  assert.equal(done.status, 1);
  assert.match(done.stderr, /на origin указывает на/);
  assert.deepEqual(await calls(), []);
});

// REQ-PUBLISHING-017, REQ-PUBLISHING-009
test('выложенный пакет другого коммита не заменяется', async (t) => {
  const { core, git, commit, script, calls } = await sandbox(t);
  assert.equal(script('publish', '1.2.3').status, 0);
  await put(core, 'source.txt', 'moved\n');
  commit('moved');
  git('tag', '-f', 'v1.2.3');
  git('push', '-q', '--force', 'origin', 'refs/tags/v1.2.3');

  const done = script('publish', '1.2.3');
  assert.equal(done.status, 1);
  assert.match(done.stderr, /не заменяются/);
  assert.equal((await calls()).length, 1);
});

// REQ-PUBLISHING-017
test('выпуск с одним вложением из двух не дописывается молча', async (t) => {
  const { state, script, calls } = await sandbox(t);
  await put(state, 'v1.2.3/core-1.2.3.tar.gz', 'half');

  const done = script('publish', '1.2.3');
  assert.equal(done.status, 1);
  assert.match(done.stderr, /gh release delete-asset v1\.2\.3 core-1\.2\.3\.tar\.gz/);
  assert.deepEqual(await calls(), []);
});

// REQ-PUBLISHING-017
test('сборка тега не получает токенов вызывающего, а выкладка получает', async (t) => {
  const secret = 'ghs_must_not_reach_the_build';
  const carriers = {
    GH_TOKEN: secret,
    GITHUB_TOKEN: secret,
    GIT_HOST_TOKEN: secret,
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: `url.https://x-access-token:${secret}@github.com/.insteadOf`,
    GIT_CONFIG_VALUE_0: 'https://github.com/',
  };
  const { root, core, state, git, commit, script } = await sandbox(t, carriers);
  const seen = path.join(root, 'build.env');
  await put(core, 'scripts/install-local.sh', `${INSTALL}env > '${seen}'\n`);
  commit('build records its environment');
  git('tag', 'v1.2.4');

  const done = script('publish', '1.2.4');
  assert.equal(done.status, 0, done.stderr);

  const build = await readFile(seen, 'utf8');
  assert.doesNotMatch(build, /^(GH_TOKEN|GITHUB_TOKEN)=/m);
  assert.ok(!build.includes(secret), build.split('\n').filter((line) => line.includes(secret)).join('\n'));
  assert.match(build, /^PATH=/m);
  assert.match(build, /^HOME=/m);
  assert.match(await readFile(path.join(state, 'tokens.log'), 'utf8'), new RegExp(`^create ${secret}$`, 'm'));
});

// REQ-RELEASE-028, REQ-PUBLISHING-003
test('неизвестный аргумент и версия не из тега отвергаются', async (t) => {
  const { script } = await sandbox(t);
  assert.equal(script('pack', '1.2.3', 'extra').status, 2);
  assert.equal(script('upload').status, 2);
  assert.equal(script('pack', '1.2.3-SNAPSHOT').status, 1);
  assert.match(script('pack', '9.9.9').stderr, /Тега v9\.9\.9 нет/);
});
