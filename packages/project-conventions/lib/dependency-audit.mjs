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

// REQ-DEPS-012
const BASE_SOURCE = 'https://grype.anchore.io/databases/';

// REQ-DEPS-012
const CONTROL = { group: 'org.apache.logging.log4j', artifact: 'log4j-core', version: '2.14.1', cpe: 'cpe:2.3:a:apache:log4j:2.14.1:*:*:*:*:*:*:*' };

// REQ-DEPS-012
const CONTROL_FINDINGS = ['GHSA-jfh8-c2jp-5v3q', 'CVE-2021-44228'];

// REQ-DEPS-012
const OF_OTHER_PRODUCTS = [
  {
    ids: ['CVE-2016-5425', 'CVE-2016-6325'],
    groups: ['org.apache.tomcat.embed', 'org.apache.tomcat'],
    reason: 'права на файлы пакета Tomcat для Red Hat, в библиотеках Maven этих файлов нет',
  },
  {
    ids: ['CVE-2001-0471'],
    groups: ['com.exceptionfactory.jagged'],
    reason: 'журнал попыток входа сервера SSH-1 до 1.2.30, в библиотеке шифрования age сервера нет',
  },
  {
    ids: ['CVE-2011-0766'],
    groups: ['com.exceptionfactory.jagged'],
    reason: 'предсказуемые случайные числа библиотеки ssh из Erlang/OTP, её кода в библиотеке шифрования age нет',
  },
];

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
  return listedArtifacts(await readFile(list, 'utf8').catch(() => {
    throw new NotAudited('Maven завершился без ошибки, но перечня зависимостей не записал: возможно, его отключает mdep.skip в .mvn/maven.config или в pom.xml');
  }));
}

// REQ-DEPS-011
export async function identify(libraries, artifacts) {
  const bySum = new Map();
  for (const one of artifacts) {
    const content = sum(await readFile(one.file));
    bySum.set(content, [...bySum.get(content) ?? [], one]);
  }
  const known = new Map();
  const unknown = [];
  for (const library of libraries) {
    const own = PUT_BY_SPRING_BOOT.exec(library.name);
    const same = bySum.get(library.sum)
      ?? (own === null ? [] : [{ group: 'org.springframework.boot', artifact: own[1], version: own[2] }]);
    if (same.length === 0) unknown.push(library.name);
    for (const { group, artifact, version } of same) known.set(`${group}:${artifact}:${version}`, { group, artifact, version });
  }
  return { known: [...known.values()], unknown };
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
        'bom-ref': `maven-${one.group}:${one.artifact}:${one.version}`,
        type: 'library',
        group: one.group,
        name: one.artifact,
        version: one.version,
        purl: purlOf(one),
        cpe: one.cpe ?? `cpe:2.3:a:${[one.group, one.artifact, one.version].map(cpePart).join(':')}:*:*:*:*:*:*:*`,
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

function keyOf(one, id = one.id) {
  return `${one.name} ${one.version} ${id}`;
}

function distinct(findings) {
  const seen = new Map();
  for (const one of findings) seen.set(keyOf(one), one);
  return [...seen.values()].sort((left, right) => SEVERITIES.indexOf(right.severity) - SEVERITIES.indexOf(left.severity)
    || left.name.localeCompare(right.name) || left.id.localeCompare(right.id));
}

function isBlocking(finding) {
  return SEVERITIES.indexOf(finding.severity) >= THRESHOLD;
}

// REQ-DEPS-012
function missingIn(rule, { name, version }) {
  return [
    ['уязвимости', Boolean(rule.vulnerability)],
    ['точного имени библиотеки', rule.package?.name === name],
    ['версии', rule.package?.version === version],
    ['причины', Boolean(rule.reason?.trim())],
  ].filter(([, named]) => !named).map(([part]) => part);
}

// REQ-DEPS-012
function exclusionOf(match) {
  const finding = findingOf(match);
  const rules = (match.appliedIgnoreRules ?? []).map((rule) => ({ reason: rule.reason, missing: missingIn(rule, finding) }))
    .sort((left, right) => left.missing.length - right.missing.length);
  const [closest = { missing: missingIn({}, finding) }] = rules;
  return { ...finding, reason: closest.reason?.trim().replace(/\s+/g, ' '), missing: closest.missing };
}

// REQ-DEPS-012
function numbersOf(match) {
  return [match.vulnerability.id, ...(match.relatedVulnerabilities ?? []).map((related) => related.id)];
}

// REQ-DEPS-012
function byEveryNumber(matches) {
  const found = new Map();
  for (const match of matches) {
    const one = findingOf(match);
    for (const id of numbersOf(match)) found.set(keyOf(one, id), one);
  }
  return found;
}

// REQ-DEPS-012
function ofOtherProduct(finding, libraries) {
  const same = libraries.filter((one) => one.artifact === finding.name && one.version === finding.version);
  return OF_OTHER_PRODUCTS.find(({ ids, groups }) => ids.includes(finding.id) && same.length > 0 && same.every((one) => groups.includes(one.group)));
}

// REQ-DEPS-012
export function sorted({ matches = [], ignoredMatches = [] }, libraries = []) {
  const own = matches.filter(isExact);
  const exact = distinct(own.map(findingOf));
  const named = distinct(matches.filter((match) => !isExact(match)).map(findingOf));
  const foreign = named.map((one) => ({ ...one, reason: ofOtherProduct(one, libraries)?.reason })).filter((one) => one.reason !== undefined);
  const similar = named.filter((one) => ofOtherProduct(one, libraries) === undefined);
  const ignored = distinct(ignoredMatches.map(exclusionOf));
  const reported = byEveryNumber(own);
  const excluded = byEveryNumber(ignoredMatches.filter((match) => isExact(match) && exclusionOf(match).missing.length === 0));
  const refused = new Set(own.filter((match) => isBlocking(findingOf(match))).flatMap(numbersOf));
  const alone = similar.filter((one) => !reported.has(keyOf(one)) && !excluded.has(keyOf(one)) && !refused.has(one.id));
  const counted = new Set(exact.map((one) => keyOf(one)));
  const disputed = similar.filter((one) => isBlocking(one) && !counted.has(keyOf(one)))
    .map((one) => ({ ...one, record: reported.get(keyOf(one)) ?? excluded.get(keyOf(one)) }))
    .filter(({ record }) => record !== undefined && !isBlocking(record));
  return {
    exact,
    similar: alone,
    foreign,
    disputed: disputed.map(({ record, ...one }) => ({ ...one, own: record.id, ownSeverity: record.severity })),
    ignored,
    vague: ignored.filter((one) => isBlocking(one) && one.missing.length > 0),
    blocking: [...exact, ...alone].filter(isBlocking),
  };
}

// REQ-DEPS-012
function parsed(parse, text, options) {
  try {
    return parse(text, options) ?? {};
  } catch (failure) {
    throw new NotAudited(`.grype.yaml не читается: ${failure.message}`);
  }
}

function isMap(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function keysOutside(value, allowed, prefix = '') {
  return Object.keys(value).filter((key) => !allowed.includes(key)).map((key) => `${prefix}${key}`);
}

// REQ-DEPS-012
function exclusionWritten(entry, number) {
  const refuse = (what) => {
    throw new NotAudited(`.grype.yaml: запись ignore № ${number}: ${what} (REQ-DEPS-012)`);
  };
  if (!isMap(entry) || !isMap(entry.package ?? {})) refuse('нужны vulnerability, reason, package.name и package.version');
  const own = entry.package ?? {};
  const foreign = [...keysOutside(entry, ['vulnerability', 'reason', 'package', 'include-aliases']), ...keysOutside(own, ['name', 'version'], 'package.')];
  if (foreign.length > 0) refuse(`незнакомые ключи: ${foreign.join(', ')}`);
  const parts = [['vulnerability', entry.vulnerability], ['reason', entry.reason], ['package.name', own.name], ['package.version', own.version]];
  const missing = parts.filter(([, value]) => typeof value !== 'string' || value.trim() === '').map(([key]) => key);
  if (missing.length > 0) refuse(`не хватает ${missing.join(', ')}`);
  if (/[^\w.-]/.test(own.name)) refuse(`${own.name} — шаблон, а не точное имя библиотеки`);
  return {
    vulnerability: entry.vulnerability,
    reason: entry.reason,
    package: { name: own.name, version: own.version },
    'include-aliases': entry['include-aliases'] === 'true',
  };
}

// REQ-DEPS-012
export async function settingsOf(directory, environment = process.env) {
  const foreign = Object.keys(environment).filter((name) => name.startsWith('GRYPE_'));
  if (foreign.length > 0) throw new NotAudited(`переменные сканера меняют ответ аудита, уберите их: ${foreign.join(', ')} (REQ-DEPS-012)`);
  const text = await readFile(path.join(directory, '.grype.yaml'), 'utf8').catch((failure) => {
    if (failure.code === 'ENOENT') return '';
    throw new NotAudited(`.grype.yaml не читается: ${failure.message}`);
  });
  const { parse } = await import('yaml');
  const own = parsed(parse, text);
  if (!isMap(own)) throw new NotAudited('.grype.yaml не читается: это не перечень настроек');
  const refused = keysOutside(own, ['ignore']);
  if (refused.length > 0) throw new NotAudited(`.grype.yaml: эти настройки меняют ответ аудита, команда их не принимает: ${refused.join(', ')} (REQ-DEPS-012)`);
  const written = parsed(parse, text, { schema: 'failsafe' }).ignore || [];
  if (!Array.isArray(written)) throw new NotAudited('.grype.yaml не читается: ignore — не перечень записей');
  return {
    ignore: written.map((entry, index) => exclusionWritten(entry, index + 1)),
    'check-for-app-update': false,
    match: { java: { 'using-cpes': true } },
  };
}

// REQ-DEPS-011
async function scan(scanner, directory, settings, subject, format) {
  try {
    const { stdout } = await run(scanner, [subject, '-o', format, '-c', settings], {
      cwd: directory,
      maxBuffer: OUTPUT_LIMIT,
    });
    return JSON.parse(stdout);
  } catch (failure) {
    if (failure.code === 'ENOENT') throw new NotAudited(`${scanner} не найден: закрепите grype в mise.toml и запускайте аудит задачей`);
    throw new NotAudited(`Сканер отказал:\n${lastLines(failure.stderr) || failure.message}`);
  }
}

// REQ-DEPS-012
function baseOf(answer) {
  if (!Array.isArray(answer.matches)) throw new NotAudited('Сканер ответил без перечня находок');
  const { built, from } = answer.descriptor?.db?.status ?? {};
  if (!built || !from) throw new NotAudited('Сканер не назвал дату и источник базы уязвимостей');
  if (!from.startsWith(BASE_SOURCE)) {
    throw new NotAudited(`база уязвимостей взята не из ${BASE_SOURCE}, а из другого источника: ${from}. Удалите её командой grype db delete (REQ-DEPS-012)`);
  }
  return { built, from: from.split('?')[0] };
}

// REQ-DEPS-012
async function checkTheScanner(scanner, directory, settings, scratch) {
  const file = path.join(scratch, 'control.yaml');
  const bill = path.join(scratch, 'control.cdx.json');
  await writeFile(file, JSON.stringify({ ...settings, ignore: [] }));
  await writeFile(bill, JSON.stringify(withCoordinates({ bomFormat: 'CycloneDX', specVersion: '1.6', version: 1 }, [CONTROL])));
  const answer = await scan(scanner, directory, file, `sbom:${bill}`, 'json');
  baseOf(answer);
  const found = new Set(answer.matches.map((match) => match.vulnerability.id));
  const missed = CONTROL_FINDINGS.filter((id) => !found.has(id));
  if (missed.length > 0) {
    throw new NotAudited(`сканер не находит заведомо известную уязвимость ${CONTROL.artifact} ${CONTROL.version}: ${missed.join(', ')}. Его ответу о службе верить нельзя (REQ-DEPS-012)`);
  }
}

// REQ-DEPS-011
function readable(subject, archive) {
  try {
    return nestedLibraries(archive);
  } catch (failure) {
    throw new NotAudited(`${subject}: jar не читается: ${failure.message}`);
  }
}

// REQ-DEPS-011
export async function auditDependencies(directory, { jar = null, maven = null, scanner = 'grype' } = {}) {
  const subject = jar ?? await builtJar(directory);
  const archive = await readFile(subject).catch(() => {
    throw new NotAudited(`${subject}: файла нет`);
  });
  const libraries = readable(subject, archive);
  if (libraries.length === 0) throw new NotAudited(`${subject}: вложенных библиотек нет — это не исполняемый jar службы`);
  const settings = await settingsOf(directory);
  const scratch = await mkdtemp(path.join(os.tmpdir(), 'dependency-audit-'));
  try {
    const { known, unknown } = await identify(libraries, await resolvedArtifacts(directory, maven, scratch));
    if (unknown.length > 0) {
      throw new NotAudited(`${subject}: этих библиотек нет в перечне зависимостей Maven, проверить их нечем:\n${unknown.map((name) => `- ${name}`).join('\n')}`
        + '\nСоберите jar начисто из этого же дерева и с теми же профилями Maven');
    }
    const bill = path.join(scratch, 'bill.cdx.json');
    const file = path.join(scratch, 'grype.yaml');
    await writeFile(file, JSON.stringify(settings));
    await writeFile(bill, JSON.stringify(withCoordinates(await scan(scanner, directory, file, subject, 'cyclonedx-json'), known)));
    await checkTheScanner(scanner, directory, settings, scratch);
    const answer = await scan(scanner, directory, file, `sbom:${bill}`, 'json');
    return { jar: subject, libraries, base: baseOf(answer), ...sorted(answer, known) };
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}
