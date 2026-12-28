#!/usr/bin/env node
// REQ-PUBLISHING-017
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { cp, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const GROUP = ['io', 'github', 'apocarteres', 'platform'];
const MANIFEST = 'manifest.json';
// REQ-PUBLISHING-017
const BUILD_ENV = [
  'PATH', 'HOME', 'USER', 'LOGNAME', 'TMPDIR', 'LANG', 'LC_ALL', 'LC_CTYPE',
  'JAVA_HOME', 'JAVA_TOOL_OPTIONS', 'MAVEN_USER_HOME', 'MVNW_REPOURL',
  'MISE_DATA_DIR', 'MISE_CACHE_DIR', 'MISE_CONFIG_DIR', 'MISE_STATE_DIR',
  'XDG_CACHE_HOME', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_STATE_HOME',
  'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'no_proxy',
  'SSL_CERT_FILE', 'SSL_CERT_DIR', 'NODE_EXTRA_CA_CERTS',
  'GH_CONFIG_DIR', 'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM', 'GIT_TERMINAL_PROMPT',
];
const USAGE = `использование: core-package.mjs pack|publish [X.Y.Z]
  pack     собрать core-X.Y.Z.tar.gz из чистого клона тега в target/core-package
  publish  собрать и выложить вложениями выпуска GitHub тега
Без версии берётся тег текущего коммита.`;

class Refusal extends Error {}

const archiveName = (version) => `core-${version}.tar.gz`;
const assetNames = (version) => [archiveName(version), `${archiveName(version)}.sha256`];

function run(command, args, options = {}) {
  const done = spawnSync(command, args, { cwd: ROOT, encoding: 'utf8', maxBuffer: 1 << 26, ...options });
  if (done.error) throw new Refusal(`${command} не запускается: ${done.error.message}`);
  return done;
}

function output(command, args, options) {
  const done = run(command, args, options);
  if (done.status !== 0) throw new Refusal(`${command} ${args.join(' ')}: отказ с кодом ${done.status}\n${done.stderr ?? ''}`);
  return done.stdout ?? '';
}

async function sha256(file) {
  return createHash('sha256').update(await readFile(file)).digest('hex');
}

async function filesUnder(directory, prefix = '') {
  const found = [];
  for (const entry of await readdir(path.join(directory, prefix), { withFileTypes: true })) {
    const relative = prefix === '' ? entry.name : `${prefix}/${entry.name}`;
    if (entry.isDirectory()) found.push(...await filesUnder(directory, relative));
    else found.push(relative);
  }
  return found.sort();
}

// REQ-PUBLISHING-002, REQ-PUBLISHING-003
function versionOf(argument) {
  const named = argument ?? run('git', ['describe', '--tags', '--exact-match', '--match', 'v*']).stdout.trim();
  const version = named.replace(/^v/, '');
  if (!/^\d+\.\d+\.\d+$/.test(version)) {
    throw new Refusal(named === ''
      ? 'Версия не задана и текущий коммит не помечен тегом: назовите версию X.Y.Z'
      : `Пакет собирается только из тега vX.Y.Z, а названо ${named}`);
  }
  return version;
}

function taggedCommit(version) {
  const found = run('git', ['rev-parse', '--verify', '--quiet', `refs/tags/v${version}^{commit}`]);
  if (found.status !== 0) throw new Refusal(`Тега v${version} нет: git fetch --tags либо выпустите эту версию`);
  return found.stdout.trim();
}

// REQ-BUILD-013
function built(file, missing) {
  if (!existsSync(file)) missing.push(path.basename(file));
  return file;
}

async function collectJava(clone, repository, version, stage) {
  const parent = await readFile(path.join(clone, 'pom.xml'), 'utf8');
  const modules = [...parent.matchAll(/<module>([^<]+)<\/module>/g)].map((match) => match[1]);
  const group = path.join(repository, ...GROUP);
  const missing = [];
  built(path.join(group, 'platform-parent', version, `platform-parent-${version}.pom`), missing);
  for (const module of modules) {
    const pom = await readFile(path.join(clone, module, 'pom.xml'), 'utf8');
    built(path.join(group, module, version, `${module}-${version}.pom`), missing);
    if (!/<packaging>pom<\/packaging>/.test(pom)) built(path.join(group, module, version, `${module}-${version}.jar`), missing);
  }
  if (missing.length > 0) throw new Refusal(`Сборка не дала артефактов: ${missing.join(', ')}. Пакет не собран`);
  for (const artifact of await readdir(group)) {
    const directory = path.join(group, artifact, version);
    if (!existsSync(directory)) continue;
    const target = path.join(stage, 'maven', ...GROUP, artifact, version);
    await mkdir(target, { recursive: true });
    for (const file of await readdir(directory)) {
      if (/\.(pom|jar)$/.test(file)) await cp(path.join(directory, file), path.join(target, file));
    }
  }
}

// REQ-PUBLISHING-011
async function collectNode(clone, version, stage) {
  const packages = path.join(clone, 'packages');
  const target = path.join(stage, 'npm');
  await mkdir(target, { recursive: true });
  const missing = [];
  const archives = [];
  for (const directory of await readdir(packages)) {
    const manifest = path.join(packages, directory, 'package.json');
    if (!existsSync(manifest)) continue;
    const declared = JSON.parse(await readFile(manifest, 'utf8'));
    if (declared.publishable === false) continue;
    const name = `${declared.name.replace(/^@/, '').replace('/', '-')}-${version}.tgz`;
    archives.push(built(path.join(clone, 'target', 'local-packages', name), missing));
  }
  if (missing.length > 0) throw new Refusal(`Сборка не дала архивов npm: ${missing.join(', ')}. Пакет не собран`);
  for (const archive of archives) await cp(archive, path.join(target, path.basename(archive)));
}

function mavenOptions(repository) {
  const given = process.env.MAVEN_OPTS ?? '';
  const own = [...given.matchAll(/-Dmaven\.repo\.local=(\S+)/g)].at(-1)?.[1];
  const tail = own ?? path.join(os.homedir(), '.m2', 'repository');
  return `${given} -Dmaven.repo.local=${repository} -Dmaven.repo.local.tail=${tail}`.trim();
}

// REQ-BUILD-004
function build(clone, version, repository) {
  const script = path.join(clone, 'scripts', 'install-local.sh');
  const pinned = existsSync(path.join(clone, 'mise.toml'));
  const [command, args] = pinned ? ['mise', ['-C', clone, 'exec', '--', script, version]] : [script, [version]];
  const inherited = Object.fromEntries(BUILD_ENV.filter((name) => name in process.env).map((name) => [name, process.env[name]]));
  const env = { ...inherited, MAVEN_OPTS: mavenOptions(repository), MISE_TRUSTED_CONFIG_PATHS: clone };
  const done = run(command, args, { cwd: clone, env, stdio: ['ignore', 'inherit', 'inherit'] });
  if (done.status !== 0) throw new Refusal(`Сборка v${version} не удалась с кодом ${done.status}, пакет не собран`);
}

function tar(stage, archive) {
  const owner = output('tar', ['--version']).includes('bsdtar')
    ? ['--uid', '0', '--gid', '0', '--uname', '', '--gname', '', '--no-xattrs', '--no-mac-metadata']
    : ['--owner=0', '--group=0', '--numeric-owner'];
  output('tar', ['-czf', archive, ...owner, '-C', stage, MANIFEST, 'maven', 'npm'], { env: { ...process.env, COPYFILE_DISABLE: '1' } });
}

async function withWork(use) {
  const work = await realpath(await mkdtemp(path.join(os.tmpdir(), 'core-package-')));
  try {
    return await use(work);
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

async function pack(version) {
  const commit = taggedCommit(version);
  const out = path.join(ROOT, 'target', 'core-package');
  const archive = path.join(out, archiveName(version));
  await withWork(async (work) => {
    const clone = path.join(work, 'core');
    output('git', ['clone', '--quiet', '--no-checkout', ROOT, clone]);
    output('git', ['-C', clone, 'checkout', '--quiet', '--detach', commit]);
    const repository = path.join(work, 'm2');
    build(clone, version, repository);
    const stage = path.join(work, 'stage');
    await collectJava(clone, repository, version, stage);
    await collectNode(clone, version, stage);
    const files = {};
    for (const file of await filesUnder(stage)) files[file] = await sha256(path.join(stage, file));
    await writeFile(path.join(stage, MANIFEST), `${JSON.stringify({ version, commit, files }, null, 2)}\n`);
    await mkdir(out, { recursive: true });
    tar(stage, archive);
  });
  await writeFile(`${archive}.sha256`, `${await sha256(archive)}  ${archiveName(version)}\n`);
  console.log(`Пакет v${version} из коммита ${commit}: ${archive}`);
  return [archive, `${archive}.sha256`];
}

function remoteCommit(version) {
  const lines = output('git', ['ls-remote', 'origin', `refs/tags/v${version}`, `refs/tags/v${version}^{}`])
    .split('\n').filter(Boolean).map((line) => line.split('\t'));
  const peeled = lines.find(([, ref]) => ref.endsWith('^{}')) ?? lines[0];
  return peeled?.[0] ?? null;
}

function releaseOf(version) {
  const done = run('gh', ['release', 'view', `v${version}`, '--json', 'isDraft,assets']);
  if (done.status === 0) return JSON.parse(done.stdout);
  if (/release not found/i.test(done.stderr)) return null;
  throw new Refusal(`Выпуск v${version} на GitHub не прочитан, ничего не выложено:\n${done.stderr}`);
}

// REQ-PUBLISHING-017
async function checkDownload(version, commit, assets) {
  await withWork(async (work) => {
    const [archive, sum] = assetNames(version).map((name) => {
      const file = path.join(work, name);
      const { url } = assets.find((asset) => asset.name === name);
      output('curl', ['--fail', '--silent', '--show-error', '--location', '--retry', '5', '--retry-delay', '3', '--retry-all-errors', '--output', file, url]);
      return file;
    });
    const wrong = (what) => new Refusal(`Выложенный пакет v${version} не сходится: ${what}. Вложения опубликованной версии не заменяются`
      + ' (REQ-PUBLISHING-009): выпустите следующую patch-версию');
    if ((await readFile(sum, 'utf8')).split(/\s+/)[0] !== await sha256(archive)) throw wrong('сумма архива не та, что в файле .sha256');
    const unpacked = path.join(work, 'unpacked');
    await mkdir(unpacked);
    output('tar', ['-xzf', archive, '-C', unpacked]);
    const manifest = JSON.parse(await readFile(path.join(unpacked, MANIFEST), 'utf8'));
    if (manifest.version !== version || manifest.commit !== commit) {
      throw wrong(`в описании версия ${manifest.version} и коммит ${manifest.commit}, а тег v${version} — ${commit}`);
    }
    const present = (await filesUnder(unpacked)).filter((file) => file !== MANIFEST);
    const listed = Object.keys(manifest.files).sort();
    if (present.join('\n') !== listed.join('\n')) throw wrong('файлы архива не те, что в описании');
    for (const file of present) {
      if (await sha256(path.join(unpacked, file)) !== manifest.files[file]) throw wrong(`сумма файла ${file} не та`);
    }
  });
}

async function publish(version) {
  const commit = taggedCommit(version);
  const remote = remoteCommit(version);
  if (remote !== null && remote !== commit) {
    throw new Refusal(`Тег v${version} на origin указывает на ${remote}, а здесь на ${commit}: ничего не выложено.`
      + ' Сверьте тег: git fetch origin --tags покажет расхождение');
  }
  const release = releaseOf(version);
  const present = assetNames(version).filter((name) => release?.assets.some((asset) => asset.name === name));
  if (release?.isDraft) {
    throw new Refusal(`У тега v${version} есть неопубликованный черновик выпуска: уберите его командой gh release delete v${version} --yes и повторите`);
  }
  if (present.length === assetNames(version).length) {
    await checkDownload(version, commit, release.assets);
    console.log(`Пакет v${version} уже выложен и сходится с тегом, повторно не выкладывается.`);
    return;
  }
  if (present.length > 0) {
    throw new Refusal(`В выпуске v${version} лежит только ${present[0]}: уберите его командой`
      + ` gh release delete-asset v${version} ${present[0]} --yes и повторите`);
  }
  const files = await pack(version);
  if (remote === null) output('git', ['push', 'origin', `refs/tags/v${version}`]);
  if (release === null) {
    output('gh', ['release', 'create', `v${version}`, ...files, '--verify-tag', '--title', `v${version}`,
      '--notes', `Собранные файлы ядра из коммита ${commit} (REQ-PUBLISHING-017).`]);
  } else {
    output('gh', ['release', 'upload', `v${version}`, ...files]);
  }
  await checkDownload(version, commit, releaseOf(version).assets);
  console.log(`Пакет v${version} выложен и скачивается без учётных данных.`);
}

// REQ-RELEASE-028
async function main([command, version, ...rest]) {
  if (command === '--help' || version === '--help') {
    console.log(USAGE);
    return;
  }
  const actions = { pack, publish };
  if (!Object.hasOwn(actions, command ?? '') || rest.length > 0 || version?.startsWith('-')) {
    console.error(USAGE);
    process.exitCode = 2;
    return;
  }
  await actions[command](versionOf(version));
}

try {
  await main(process.argv.slice(2));
} catch (error) {
  if (!(error instanceof Refusal)) throw error;
  console.error(error.message);
  process.exitCode = 1;
}
