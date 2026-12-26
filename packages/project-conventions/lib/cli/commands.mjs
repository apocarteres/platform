import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { changesHistory, releaseTags, reportLines } from '../release/changes.mjs';
import { DEFAULT_TIMEOUT_SECONDS, askTheService } from '../health.mjs';
import { DEFAULT_TIMEOUT_SECONDS as ABSENT_TIMEOUT_SECONDS, askForAbsent } from '../unknown-path.mjs';
import { DEFAULT_TIMEOUT_SECONDS as STATIC_TIMEOUT_SECONDS, checkStatic } from '../static-check.mjs';
import { unreleasedMigrations } from '../migrations.mjs';
import { DEFAULT_TOOLS, dependenciesUnchanged, recordDependencies } from '../dependencies-state.mjs';
import { commitsWithoutATicket } from '../release/cycle.mjs';
import { STATE_DIRECTORY, uncommitted } from '../release/git.mjs';
import { readConfig } from '../config.mjs';
import { deployment } from '../components.mjs';
import { deployCall, deployLines, deployUsage } from '../deploy-entry.mjs';
import { HELP } from './arguments.mjs';
import { launchKeys } from '../jvm.mjs';
import { deployedAsFile, deployedInContainer } from '../deployed.mjs';
import { MANIFEST, acceptManifest, appendJournal, buildManifest, writeManifest } from '../manifest.mjs';
import { backups as backupSection, checkBackups, writeReceipt, writeRestored } from '../backups.mjs';
import { systemNow } from '../now.mjs';
import { alertRules, checkTelemetry, telemetry } from '../telemetry.mjs';
import { checkMail, mail } from '../mail.mjs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

// REQ-BUILD-013
export async function deps(root, parsed, { usage, refuse }) {
  const directory = parsed.values.get('--dir');
  if (!directory) {
    refuse(usage.deps, 'отпечаток зависимостей требует каталога: ключ --dir');
    return;
  }
  const state = parsed.values.get('--state') ?? `target/deps-${path.basename(directory)}.sha256`;
  const tools = (parsed.values.get('--tools') ?? DEFAULT_TOOLS.join(',')).split(',').map((tool) => tool.trim()).filter(Boolean);
  const request = { directory, state, tools };
  if (parsed.flags.has('--record')) {
    const written = await recordDependencies(root, request);
    if (!written.recorded) {
      console.error(`Отпечаток не записан: ${written.reason}`);
      process.exitCode = 2;
      return;
    }
    console.log(`Отпечаток зависимостей ${directory} записан: ${state}`);
    return;
  }
  const answer = await dependenciesUnchanged(root, request);
  if (answer.unchanged) {
    console.log(`Зависимости ${directory} не менялись: ставить нечего`);
    return;
  }
  console.log(`Зависимости ${directory} ставить нужно: ${answer.reason}`);
  console.log(`После установки запишите отпечаток: conventions deps --dir ${directory} --state ${state} --record`);
  process.exitCode = 1;
}

// REQ-DEPLOYMENT-006
export async function health(url, timeout, { usage, refuse }) {
  if (!url) {
    refuse(usage.health, 'проверка работоспособности требует адреса: ключ --url');
    return;
  }
  const seconds = timeout === undefined ? DEFAULT_TIMEOUT_SECONDS : Number(timeout);
  if (!Number.isFinite(seconds) || seconds <= 0) {
    refuse(usage.health, `предел ожидания должен быть положительным числом секунд: ${timeout}`);
    return;
  }
  const answer = await askTheService(url, { timeoutSeconds: seconds });
  if (!answer.healthy) {
    console.error(`Сервис работоспособность не подтвердил: ${answer.reason}`);
    console.error(`Адрес: ${url}`);
    // REQ-QUALITY-014
    console.error('Проверку принимают заведомым отказом: остановите сервис и убедитесь, что шаг падает.');
    process.exitCode = 1;
    return;
  }
  console.log(`Сервис подтвердил работоспособность: ${answer.status}`);
}

// REQ-DEPLOYMENT-018
export async function unknown(url, timeout, { usage, refuse }) {
  if (!url) {
    refuse(usage.unknown, 'проверка неизвестного адреса требует адреса сайта: ключ --url');
    return;
  }
  const seconds = timeout === undefined ? ABSENT_TIMEOUT_SECONDS : Number(timeout);
  if (!Number.isFinite(seconds) || seconds <= 0) {
    refuse(usage.unknown, `предел ожидания должен быть положительным числом секунд: ${timeout}`);
    return;
  }
  const answer = await askForAbsent(url, { timeoutSeconds: seconds });
  if (!answer.proved) {
    console.error('Неизвестный адрес отвечает не как неизвестный:');
    for (const reason of answer.reasons) console.error(`- ${reason}`);
    // REQ-DEPLOYMENT-018
    console.error('Правило по расширению ставят после префиксов API с признаком точного совпадения:'
      + ' совпавшее регулярное выражение побеждает обычный префикс');
    process.exitCode = 1;
    return;
  }
  console.log(`Неизвестный адрес отвечает как неизвестный: спрошено адресов ${answer.asked}`);
}

// REQ-DEPLOYMENT-024
export async function staticCheck(root, parsed, { usage, refuse }) {
  const url = parsed.values.get('--url');
  const name = parsed.values.get('--component');
  if (!url || !name) {
    refuse(usage['static-check'], 'проверка статики требует адреса сайта и составляющей клиента: ключи --url и --component');
    return;
  }
  const timeout = parsed.values.get('--timeout');
  const seconds = timeout === undefined ? STATIC_TIMEOUT_SECONDS : Number(timeout);
  if (!Number.isFinite(seconds) || seconds <= 0) {
    refuse(usage['static-check'], `предел ожидания должен быть положительным числом секунд: ${timeout}`);
    return;
  }
  const declared = deployment(await readConfig(root)).components;
  const component = declared.find((one) => one.name === name);
  if (component === undefined) {
    refuse(usage['static-check'], `составляющая ${name} не объявлена; объявлены: ${declared.map((one) => one.name).join(', ') || 'ни одной'}.`
      + ' Назовите объявленную в deployment.components');
    return;
  }
  const previous = (parsed.values.get('--previous') ?? '').split(',').map((one) => one.trim()).filter((one) => one.length > 0);
  let answer;
  try {
    answer = await checkStatic(url, { artifact: path.resolve(root, component.artifact), previous, timeoutSeconds: seconds });
  } catch (failure) {
    if (failure.code !== 'ENOENT') throw failure;
    console.error(`Сборки составляющей ${name} нет: ${component.artifact}. Соберите клиент и повторите проверку`);
    process.exitCode = 1;
    return;
  }
  // REQ-CLIENT-UPDATE-006
  for (const warning of answer.warnings) console.log(`Предупреждение: ${warning}`);
  if (!answer.proved) {
    console.error('Раскладка статики клиента требованиям не отвечает:');
    for (const reason of answer.reasons) console.error(`- ${reason}`);
    // REQ-DEPLOYMENT-024
    console.error('Образец настройки nginx — в REQ-DEPLOYMENT-024; архив прежних кусков лежит вне раздаваемого каталога');
    process.exitCode = 1;
    return;
  }
  console.log(`Статика клиента разложена по правилам: спрошено адресов ${answer.asked}`);
  if (answer.unchecked !== null) console.log(answer.unchecked);
}

// REQ-DEPLOYMENT-029
export async function migrations(root, parsed, { usage, refuse }) {
  if (!parsed.flags.has('--unreleased')) {
    refuse(usage.migrations, 'назовите, что печатать: ключ --unreleased — переходы, которых нет ни в одном выпущенном выпуске');
    return;
  }
  const found = await unreleasedMigrations(root, await readConfig(root), { tag: parsed.values.get('--tag') ?? null });
  if (found.problems.length > 0) {
    console.error('Порядок развёртывания не выбран:');
    for (const problem of found.problems) console.error(`- ${problem}`);
    process.exitCode = 1;
    return;
  }
  for (const line of found.lines) console.log(line);
}

// REQ-QUALITY-004
export async function commits(root, range) {
  // REQ-QUALITY-004, REQ-RELEASE-048
  const state = await uncommitted(root, [STATE_DIRECTORY]);
  if (state.length > 0) {
    console.error(`Файлы состояния выпуска изменены и не закоммичены: ${state.join(', ')}.`);
    console.error('Их меняют команды цикла выпуска, и сроки обязательств считаются по ним: без коммита они теряются');
    console.error(`при следующем чистом клоне. Закоммитьте их коммитом закрытия: git add ${state.join(' ')} && git commit.`);
    process.exitCode = 1;
  }
  let found;
  try {
    found = await commitsWithoutATicket(root, range);
  } catch (failure) {
    console.error(`Коммиты прочитать не удалось: ${failure.message}`);
    process.exitCode = 1;
    return;
  }
  if (found.length === 0) {
    console.log(range === null ? 'Все коммиты называют задачу.' : `Все коммиты диапазона ${range} называют задачу.`);
    return;
  }
  console.error('Коммиты без заведённой задачи:');
  for (const commit of found) {
    // REQ-PROJECT-PROCESS-023
    if (commit.standing === 'задача не заведена') {
      console.error(`- ${commit.sha.slice(0, 8)}: называет ${commit.named}, а задачи нет в docs/tickets: «${commit.subject}»`);
    } else console.error(`- ${commit.sha.slice(0, 8)}: не называет задачу: «${commit.subject}»`);
  }
  if (found.some((commit) => commit.standing === 'задача не заведена')) {
    console.error('Задачи нет: заведите её в этом же изменении или назовите существующую; если номер занят в main — conventions tickets-renumber <ИД> --base main.');
  }
  // REQ-RELEASE-039
  console.error('Пока коммит не отправлен, сообщение правится: git commit --amend либо интерактивное перебазирование.');
  console.error('После отправки правка сообщения переписала бы общую историю: такой коммит учитывается');
  console.error('в открытом выпуске командой release account <хеш> --reason "<причина>" (REQ-RELEASE-041).');
  process.exitCode = 1;
}

// REQ-DEPLOYMENT-015
export async function components(root, { environments = false, full = false } = {}) {
  const declared = deployment(await readConfig(root));
  if (!declared.declared) {
    console.error('Развёртывание не объявлено: добавьте раздел deployment в .conventions.json');
    // REQ-DEPLOYMENT-019
    console.error('  {"deployment": {"environments": ["local", "qa", "production"],'
      + ' "components": {"backend": {"artifact": "..."}}}}');
    process.exitCode = 1;
    return;
  }
  if (declared.problems.length > 0) {
    console.error('Объявление развёртывания не принято:');
    for (const problem of declared.problems) console.error(`- ${problem}`);
    process.exitCode = 1;
    return;
  }
  if (environments) {
    for (const name of declared.environments) console.log(name);
    return;
  }
  // REQ-DEPLOYMENT-020
  if (full) {
    for (const one of declared.components) {
      // REQ-BACKUPS-005
      console.log([one.name, one.artifact, one.install ?? '', one.verify ?? '', one.enable ? 'enable' : ''].join('\t'));
    }
    return;
  }
  for (const one of declared.components) console.log(one.name);
}

// REQ-PUBLISHING-015
async function recordedHistory() {
  const repository = fileURLToPath(new URL('../../../../', import.meta.url));
  if ((await releaseTags(repository).catch(() => [])).length > 0) return changesHistory(repository);
  try {
    return JSON.parse(await readFile(new URL('../../changes.json', import.meta.url), 'utf8')).history;
  } catch (failure) {
    if (failure.code !== 'ENOENT') throw failure;
    return null;
  }
}

// REQ-PUBLISHING-015
export async function upgradeReport(parsed, { usage, refuse }) {
  const from = parsed.values.get('--from');
  const to = parsed.values.get('--to') ?? null;
  const version = /^\d+\.\d+\.\d+$/;
  if (from === undefined) {
    refuse(usage['upgrade-report'], 'отчёт требует версии, с которой обновляются: ключ --from X.Y.Z');
    return;
  }
  for (const [key, value] of [['--from', from], ['--to', to]]) {
    if (value !== null && !version.test(value)) {
      refuse(usage['upgrade-report'], `${key} требует версии вида X.Y.Z: ${value}`);
      return;
    }
  }
  const history = await recordedHistory();
  if (history === null) {
    console.error('Истории изменений нет: пакет собран без changes.json.'
      + ' Обновитесь на версию, собранную с историей, или сделайте заявку в ядро (REQ-ADOPTION-019)');
    process.exitCode = 1;
    return;
  }
  for (const line of reportLines(history, { from, to })) console.log(line);
}

// REQ-DEPLOYMENT-011, REQ-DEPLOYMENT-030
export async function jvmArgs(root, parsed, { usage, refuse }) {
  const answer = launchKeys({
    archive: parsed.values.get('--archive'),
    aot: parsed.values.get('--aot'),
    environment: parsed.values.get('--env'),
    environments: deployment(await readConfig(root)).environments,
  });
  if (answer.problems.length > 0) {
    refuse(usage['jvm-args'], answer.problems[0]);
    return;
  }
  for (const key of answer.keys) console.log(key);
}

// REQ-DEPLOYMENT-019
export async function deployArgs(root, argv, { usage, refuse }) {
  const separator = argv.indexOf('--');
  // REQ-RELEASE-028
  if (separator === -1 || argv.slice(0, separator).includes(HELP)) {
    if (argv.includes(HELP)) {
      console.log(usage['deploy-args']);
      return;
    }
    if (argv.includes('--usage')) {
      console.log(deployUsage(deployment(await readConfig(root))));
      return;
    }
    refuse(usage['deploy-args'], 'доводы скрипта передаются после --; форму вызова печатает ключ --usage');
    return;
  }
  const config = await readConfig(root);
  const form = deployUsage(deployment(config));
  const call = deployCall(config, argv.slice(separator + 1));
  if (call.usage) {
    console.log(form);
    return;
  }
  if (call.problems.length > 0) {
    console.error('Вызов развёртывания не принят:');
    for (const problem of call.problems) console.error(`- ${problem}`);
    console.error(`Форма вызова:\n${form}`);
    // REQ-DEPLOYMENT-021
    console.error('Ключи проекта объявляются в deployment.arguments: имя, берёт ли значение, пояснение');
    process.exitCode = 2;
    return;
  }
  for (const line of deployLines(call)) console.log(line);
}

// REQ-DEPLOYMENT-016
export async function deployed(root, parsed, { usage, refuse }) {
  const artifact = parsed.values.get('--artifact');
  const container = parsed.values.get('--container');
  const installed = parsed.values.get('--installed');
  const label = parsed.values.get('--label');
  if (!artifact) {
    refuse(usage.deployed, 'сверка требует собранного артефакта: ключ --artifact');
    return;
  }
  if ((container === undefined) === (installed === undefined)) {
    refuse(usage.deployed, 'назовите одно из двух: --container с --label либо --installed');
    return;
  }
  if (container !== undefined && !label) {
    refuse(usage.deployed, 'сверка по контейнеру требует метки: ключ --label');
    return;
  }
  const answer = container !== undefined
    ? await deployedInContainer(root, { artifact, container, label })
    : await deployedAsFile(root, { artifact, installed });
  if (!answer.proved) {
    console.error(`Развёрнутое не подтвердило, что оно собранное: ${answer.reason}`);
    process.exitCode = 1;
    return;
  }
  console.log(`Развёрнуто собранное: ${answer.value.slice(0, 12)}`);
}

// REQ-DEPLOYMENT-002
export async function manifest(root, parsed, { usage, refuse }) {
  const environment = parsed.values.get('--env');
  if (!environment) {
    refuse(usage.manifest, 'манифест требует имени среды: ключ --env');
    return;
  }
  // REQ-DEPLOYMENT-031
  const accept = parsed.values.get('--accept');
  if (accept !== undefined) {
    const accepted = await acceptManifest(root, await readConfig(root), { file: accept, environment });
    if (accepted.problems.length > 0) {
      console.error('Собранное на машине сборки не принято:');
      for (const problem of accepted.problems) console.error(`- ${problem}`);
      process.exitCode = 1;
      return;
    }
    console.log(`Собранное на машине сборки принято: ${MANIFEST}`);
    return;
  }
  const only = parsed.values.get('--only')?.split(',').map((one) => one.trim()).filter(Boolean) ?? null;
  const built = await buildManifest(root, await readConfig(root), {
    environment,
    only,
    reason: parsed.values.get('--untagged-reason') ?? null,
    instance: parsed.values.get('--instance') ?? null,
  });
  if (!built.written) {
    console.error(`Манифест не записан: ${built.reason}`);
    process.exitCode = 1;
    return;
  }
  const file = await writeManifest(root, built.manifest, parsed.values.get('--file') ?? MANIFEST);
  console.log(`Манифест записан: ${file}`);
  const journal = parsed.values.get('--journal');
  if (journal !== undefined) console.log(`Журнал дополнен: ${await appendJournal(journal, built.manifest)}`);
}

// REQ-BACKUPS-005
async function timerEnabled(unit) {
  try {
    const { stdout } = await promisify(execFile)('systemctl', ['is-enabled', unit]);
    return stdout.trim() === 'enabled';
  } catch {
    return false;
  }
}

// REQ-BACKUPS-004, REQ-BACKUPS-006, REQ-BACKUPS-007
export async function backupsCommand(root, parsed, { usage, refuse }) {
  const receipt = parsed.values.get('--receipt');
  const check = parsed.flags.has('--check');
  const restored = parsed.flags.has('--restored');
  if ([receipt !== undefined, check, restored].filter(Boolean).length !== 1) {
    refuse(usage.backups, 'назовите одно действие: --check, --receipt <копия> --file <путь> или --restored --note "<чем>"');
    return;
  }
  const section = backupSection(await readConfig(root));
  if (!section.declared) {
    console.error('Копии не объявлены: добавьте раздел backups в .conventions.json (REQ-BACKUPS-001)');
    process.exitCode = 1;
    return;
  }
  if (section.problems.length > 0) {
    console.error('Объявление копий не принято:');
    for (const problem of section.problems) console.error(`- ${problem}`);
    process.exitCode = 1;
    return;
  }
  const now = systemNow();
  if (receipt !== undefined) {
    const file = parsed.values.get('--file');
    if (!file) {
      refuse(usage.backups, 'квитанция пишется на файл копии: ключ --file');
      return;
    }
    // REQ-BACKUPS-010
    const source = parsed.values.get('--source');
    const written = await writeReceipt(section, receipt, path.resolve(file), now, { source: source === undefined ? null : path.resolve(source) });
    if (!written.written) {
      console.error(`Квитанция не записана: ${written.problem}`);
      process.exitCode = 1;
      return;
    }
    console.log(`Квитанция копии ${receipt}: ${written.receipt.bytes} байт, ${written.receipt.sha256.slice(0, 12)}`);
    return;
  }
  if (restored) {
    const written = await writeRestored(section, parsed.values.get('--note'), now);
    if (!written.written) {
      refuse(usage.backups, written.problem);
      return;
    }
    console.log('Проверка восстановления записана');
    return;
  }
  // REQ-BACKUPS-010
  const side = parsed.flags.has('--storage') ? 'storage' : 'service';
  const problems = await checkBackups(section, { now, enabled: timerEnabled, side });
  if (problems.length > 0) {
    console.error(side === 'storage' ? 'Копии данных на хранилище не в порядке:' : 'Копии данных не в порядке:');
    for (const problem of problems) console.error(`- ${problem}`);
    process.exitCode = 1;
    return;
  }
  const here = section.sets.filter((one) => (side === 'storage') === (one.mode === 'pull')).map((one) => one.name);
  const pulled = section.sets.filter((one) => one.mode === 'pull').map((one) => one.name);
  if (side === 'storage') console.log(`Копии в порядке на хранилище: ${here.join(', ')}; восстановление проверено в срок`);
  else if (pulled.length > 0) console.log(`Задания копий включены; квитанции ${pulled.join(', ')} сверяет хранилище: conventions backups --check --storage`);
  else console.log(`Копии в порядке: ${here.join(', ')}; восстановление проверено в срок`);
}


// REQ-TELEMETRY-003, REQ-TELEMETRY-004
export async function telemetryCommand(root, parsed, { usage, refuse }) {
  const check = parsed.flags.has('--check');
  const alerts = parsed.values.get('--alerts');
  if ([check, alerts !== undefined].filter(Boolean).length !== 1) {
    refuse(usage.telemetry, 'назовите одно действие: --check или --alerts <prometheus|loki>');
    return;
  }
  const section = telemetry(await readConfig(root));
  if (!section.declared) {
    console.error('Узлы не объявлены: добавьте раздел telemetry в .conventions.json (REQ-TELEMETRY-001)');
    process.exitCode = 1;
    return;
  }
  if (section.problems.length > 0) {
    console.error('Объявление узлов не принято:');
    for (const problem of section.problems) console.error(`- ${problem}`);
    process.exitCode = 1;
    return;
  }
  if (alerts !== undefined) {
    const rules = alertRules(section, alerts);
    if (rules === null) {
      refuse(usage.telemetry, `правила оповещений — для prometheus или loki, а не ${alerts}`);
      return;
    }
    process.stdout.write(rules);
    return;
  }
  const problems = await checkTelemetry(section);
  if (problems.length > 0) {
    console.error('Наблюдение за узлами не подтверждено:');
    for (const problem of problems) console.error(`- ${problem}`);
    process.exitCode = 1;
    return;
  }
  console.log(`Узлы видны: ${section.nodes.length} — отвечают в Prometheus и пишут журнал в Loki.`);
}

// REQ-MAIL-002, REQ-MAIL-003
export async function mailCommand(root, parsed, { usage, refuse }) {
  if (!parsed.flags.has('--check')) {
    refuse(usage.mail, 'назовите действие: --check');
    return;
  }
  const section = mail(await readConfig(root));
  if (!section.declared) {
    console.error('Почтовый домен не объявлен: добавьте раздел mail в .conventions.json (REQ-MAIL-001)');
    process.exitCode = 1;
    return;
  }
  if (section.problems.length > 0) {
    console.error('Объявление почтового домена не принято:');
    for (const problem of section.problems) console.error(`- ${problem}`);
    process.exitCode = 1;
    return;
  }
  const { problems, advisories } = await checkMail(section);
  for (const advisory of advisories) console.log(`Совет: ${advisory}`);
  if (problems.length > 0) {
    console.error(`Почтовый домен ${section.domain} не готов:`);
    for (const problem of problems) console.error(`- ${problem}`);
    process.exitCode = 1;
    return;
  }
  console.log(`Почтовый домен ${section.domain}: DKIM, SPF, MX адреса возврата и DMARC на месте.`);
}
