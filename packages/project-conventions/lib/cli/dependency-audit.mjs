import path from 'node:path';
import { auditDependencies } from '../dependency-audit.mjs';

const COLUMNS = [['БИБЛИОТЕКА', 'name'], ['ВЕРСИЯ', 'version'], ['ИСПРАВЛЕНО В', 'fixed'], ['УЯЗВИМОСТЬ', 'id'], ['УРОВЕНЬ', 'severity']];

// REQ-DEPS-012
const DISPUTED = [...COLUMNS, ['ЗАПИСЬ БИБЛИОТЕКИ', 'own'], ['ЕЁ УРОВЕНЬ', 'ownSeverity']];

// REQ-DEPS-012
const EXCLUDED = [...COLUMNS, ['ПРИЧИНА', 'reason']];

function table(findings, columns = COLUMNS) {
  const rows = [columns.map(([title]) => title), ...findings.map((one) => columns.map(([, key]) => one[key] || '—'))];
  const widths = columns.map((_, column) => Math.max(...rows.map((row) => row[column].length)));
  return rows.map((row) => `  ${row.map((cell, column) => cell.padEnd(widths[column])).join('  ').trimEnd()}`).join('\n');
}

// REQ-DEPS-011, REQ-DEPS-012
export async function dependencyAudit(root, parsed) {
  const directory = path.resolve(root, parsed.values.get('--dir') ?? '.');
  const jar = parsed.values.get('--jar');
  let result;
  try {
    result = await auditDependencies(directory, {
      jar: jar === undefined ? null : path.resolve(root, jar),
      maven: parsed.values.get('--maven') ?? null,
    });
  } catch (failure) {
    console.error(`Аудит зависимостей не выполнен: ${failure.message}`);
    process.exitCode = 2;
    return;
  }
  console.log(`Аудит зависимостей: ${path.relative(root, result.jar)}, библиотек ${result.libraries.length}, координаты Maven известны у всех.`);
  console.log(`База уязвимостей от ${result.base ?? 'неизвестной даты: сканер её не назвал'}.`);
  if (result.exact.length > 0) {
    console.log(`Уязвимости по координатам Maven: ${result.exact.length}.`);
    console.log(table(result.exact));
  }
  if (result.similar.length > 0) {
    console.log(`Совпадения только по имени продукта: ${result.similar.length}. Уязвимость может быть и в самой библиотеке, и в другом продукте — решает её описание:`);
    console.log(table(result.similar));
  }
  if (result.disputed.length > 0) {
    console.log(`Уровень High и выше только по имени продукта, запись самой библиотеки ставит ниже: ${result.disputed.length}. Набор они не роняют:`);
    console.log(table(result.disputed, DISPUTED));
  }
  if (result.foreign.length > 0) {
    console.log(`Уязвимости других продуктов по перечню ядра (REQ-DEPS-012): ${result.foreign.length}. Набор они не роняют:`);
    console.log(table(result.foreign, EXCLUDED));
  }
  if (result.ignored.length > 0) {
    console.log(`Исключено записями ignore: ${result.ignored.length}.`);
    console.log(table(result.ignored, EXCLUDED));
  }
  if (result.vague.length > 0) {
    console.error('Аудит зависимостей не выполнен: запись ignore в .grype.yaml скрывает уязвимость уровня High или выше, не назвав её полностью. Нужны уязвимость, точное имя и версия библиотеки, причина (REQ-DEPS-012):');
    for (const one of result.vague) console.error(`- ${one.name} ${one.version} ${one.id}: не хватает ${one.missing.join(', ')}`);
    process.exitCode = 2;
    return;
  }
  if (result.blocking.length > 0) {
    const similar = result.blocking.filter((one) => result.similar.includes(one)).length;
    console.error(`Аудит зависимостей не пройден: уровня High и выше — ${result.blocking.length}, из них только по имени продукта — ${similar}.`);
    if (similar > 0) console.error('Совпадение о другом продукте исключает запись ignore в .grype.yaml: уязвимость, имя и версия библиотеки, причина (REQ-DEPS-012).');
    process.exitCode = 1;
    return;
  }
  console.log('Уязвимостей уровня High и выше нет ни по координатам Maven, ни по имени продукта, кроме исключённых с причиной.');
}
