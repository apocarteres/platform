import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { access, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { contentOf, entries } from './archive.mjs';

const run = promisify(execFile);

const OUTPUT_LIMIT = 256 * 1024 * 1024;

// REQ-DEPS-011
const LIST_GOAL = 'org.apache.maven.plugins:maven-dependency-plugin:3.7.0:list';

// REQ-DEPS-011
const NESTED = /^(?:BOOT-INF\/lib|WEB-INF\/lib|WEB-INF\/lib-provided)\/[^/]+\.jar$/;

// REQ-DEPS-011
const PUT_BY_SPRING_BOOT = /^(spring-boot-jarmode-[a-z]+)-(\d.*)\.jar$/;

// REQ-DEPS-012
const SEVERITIES = ['Unknown', 'Negligible', 'Low', 'Medium', 'High', 'Critical'];

// REQ-DEPS-012
const THRESHOLD = SEVERITIES.indexOf('High');

// REQ-DEPS-011
export class NotAudited extends Error {}

function sum(content) {
  return createHash('sha1').update(content).digest('hex');
}

function lastLines(text, count = 15) {
  return String(text ?? '').trim().split('\n').slice(-count).join('\n');
}

// REQ-DEPS-011
export async function builtJar(directory) {
  const target = path.join(directory, 'target');
  const names = (await readdir(target).catch(() => [])).filter((name) => name.endsWith('.jar')).sort();
  if (names.length === 1) return path.join(target, names[0]);
  if (names.length === 0) throw new NotAudited(`${target}: собранного jar нет, сначала соберите службу`);
  throw new NotAudited(`${target}: jar несколько (${names.join(', ')}) — назовите нужный ключом --jar либо соберите начисто`);
}

// REQ-DEPS-011
export function nestedLibraries(archive) {
  return entries(archive).filter((entry) => NESTED.test(entry.name))
    .map((entry) => ({ name: path.posix.basename(entry.name), sum: sum(contentOf(archive, entry)) }));
}

// REQ-DEPS-011
export function listedArtifacts(text) {
  const found = [];
  for (const line of text.split('\n')) {
    const match = /^\s+([^\s:]+(?::[^\s:]+){3,5})(?:\s*\(optional\s*\))?\s*:(\/.*?\.jar)(?:\s+--.*)?\s*$/.exec(line);
    if (match === null) continue;
    const parts = match[1].split(':');
    found.push({ group: parts[0], artifact: parts[1], version: parts.at(-2), file: match[2] });
  }
  return found;
}

// REQ-DEPS-011
async function mavenOf(directory) {
  const wrapper = path.join(directory, 'mvnw');
  return access(wrapper).then(() => wrapper, () => 'mvn');
}

// REQ-DEPS-011
async function resolvedArtifacts(directory, maven, scratch) {
  const list = path.join(scratch, 'dependencies.txt');
  const command = maven ?? await mavenOf(directory);
  try {
    await run(command, ['-B', '-ntp', '-q', LIST_GOAL, `-DoutputFile=${list}`, '-DappendOutput=true', '-DoutputAbsoluteArtifactFilename=true'],
      { cwd: directory, maxBuffer: OUTPUT_LIMIT });
  } catch (failure) {
    if (failure.code === 'ENOENT') throw new NotAudited(`${command} не найден: перечень зависимостей составляет Maven`);
    throw new NotAudited(`Maven не составил перечень зависимостей:\n${lastLines(`${failure.stdout ?? ''}${failure.stderr ?? ''}`)}`);
  }
  return listedArtifacts(await readFile(list, 'utf8'));
}

// REQ-DEPS-011
export async function identify(libraries, artifacts) {
  const bySum = new Map();
  for (const one of artifacts) bySum.set(sum(await readFile(one.file)), one);
  const known = [];
  const unknown = [];
  for (const library of libraries) {
    const own = PUT_BY_SPRING_BOOT.exec(library.name);
    const artifact = bySum.get(library.sum)
      ?? (own === null ? undefined : { group: 'org.springframework.boot', artifact: own[1], version: own[2] });
    if (artifact === undefined) unknown.push(library.name);
    else known.push({ ...library, group: artifact.group, artifact: artifact.artifact, version: artifact.version });
  }
  return { known, unknown };
}

// REQ-DEPS-012
function cpePart(text) {
  return text.replace(/[^\w.-]/g, '\\$&');
}

function purlOf({ group, artifact, version }) {
  return `pkg:maven/${group}/${artifact}@${encodeURIComponent(version)}`;
}

// REQ-DEPS-011, REQ-DEPS-012
export function withCoordinates(bill, libraries) {
  return {
    ...bill,
    components: [
      ...(bill.components ?? []),
      ...libraries.map((one) => ({
        'bom-ref': `maven-${one.sum}`,
        type: 'library',
        group: one.group,
        name: one.artifact,
        version: one.version,
        purl: purlOf(one),
        cpe: `cpe:2.3:a:${[one.group, one.artifact, one.version].map(cpePart).join(':')}:*:*:*:*:*:*:*`,
        properties: [
          { name: 'syft:package:language', value: 'java' },
          { name: 'syft:package:type', value: 'java-archive' },
        ],
      })),
    ],
  };
}

// REQ-DEPS-012
function namesTheArtifact(cpe, name) {
  const parts = cpe.split(/(?<!\\):/).map((part) => part.replace(/\\/g, ''));
  return parts[10] === 'maven' && parts[4].toLowerCase() === name.toLowerCase();
}

// REQ-DEPS-012
function isExact(match) {
  return match.matchDetails.some((detail) => detail.type !== 'cpe-match'
    || (detail.found?.cpes ?? []).some((cpe) => namesTheArtifact(cpe, match.artifact.name)));
}

function findingOf(match) {
  return {
    name: match.artifact.name,
    version: match.artifact.version,
    fixed: (match.vulnerability.fix?.versions ?? []).join(', '),
    id: match.vulnerability.id,
    severity: match.vulnerability.severity,
  };
}

function distinct(findings) {
  const seen = new Map();
  for (const one of findings) seen.set(`${one.name} ${one.version} ${one.id}`, one);
  return [...seen.values()].sort((left, right) => SEVERITIES.indexOf(right.severity) - SEVERITIES.indexOf(left.severity)
    || left.name.localeCompare(right.name) || left.id.localeCompare(right.id));
}

// REQ-DEPS-012
export function sorted({ matches = [], ignoredMatches = [] }) {
  const exact = distinct(matches.filter(isExact).map(findingOf));
  const known = new Set(exact.map((one) => `${one.name} ${one.version} ${one.id}`));
  return {
    exact,
    similar: distinct(matches.filter((match) => !isExact(match)).map(findingOf)).filter((one) => !known.has(`${one.name} ${one.version} ${one.id}`)),
    ignored: distinct(ignoredMatches.map(findingOf)),
    blocking: exact.filter((one) => SEVERITIES.indexOf(one.severity) >= THRESHOLD),
  };
}

// REQ-DEPS-011
async function scan(scanner, directory, subject, format) {
  try {
    const { stdout } = await run(scanner, [subject, '-o', format], {
      cwd: directory,
      maxBuffer: OUTPUT_LIMIT,
      env: { ...process.env, GRYPE_CHECK_FOR_APP_UPDATE: 'false', GRYPE_MATCH_JAVA_USING_CPES: 'true', GRYPE_FAIL_ON_SEVERITY: '' },
    });
    return JSON.parse(stdout);
  } catch (failure) {
    if (failure.code === 'ENOENT') throw new NotAudited(`${scanner} не найден: закрепите grype в mise.toml и запускайте аудит задачей`);
    throw new NotAudited(`Сканер отказал:\n${lastLines(failure.stderr) || failure.message}`);
  }
}

// REQ-DEPS-011
export async function auditDependencies(directory, { jar = null, maven = null, scanner = 'grype' } = {}) {
  const subject = jar ?? await builtJar(directory);
  const archive = await readFile(subject).catch(() => {
    throw new NotAudited(`${subject}: файла нет`);
  });
  const libraries = nestedLibraries(archive);
  if (libraries.length === 0) throw new NotAudited(`${subject}: вложенных библиотек нет — это не исполняемый jar службы`);
  const scratch = await mkdtemp(path.join(os.tmpdir(), 'dependency-audit-'));
  try {
    const { known, unknown } = await identify(libraries, await resolvedArtifacts(directory, maven, scratch));
    if (unknown.length > 0) {
      throw new NotAudited(`${subject}: этих библиотек нет в перечне зависимостей Maven, проверить их нечем:\n${unknown.map((name) => `- ${name}`).join('\n')}`
        + '\nСоберите jar начисто из этого же дерева и с теми же профилями Maven');
    }
    const bill = path.join(scratch, 'bill.cdx.json');
    await writeFile(bill, JSON.stringify(withCoordinates(await scan(scanner, directory, subject, 'cyclonedx-json'), known)));
    return { jar: subject, libraries: known, ...sorted(await scan(scanner, directory, `sbom:${bill}`, 'json')) };
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}
