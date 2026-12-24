import path from 'node:path';
import { NotAudited, auditDependencies } from '../dependency-audit.mjs';

const COLUMNS = [['БИБЛИОТЕКА', 'name'], ['ВЕРСИЯ', 'version'], ['ИСПРАВЛЕНО В', 'fixed'], ['УЯЗВИМОСТЬ', 'id'], ['УРОВЕНЬ', 'severity']];

function table(findings) {
  const rows = [COLUMNS.map(([title]) => title), ...findings.map((one) => COLUMNS.map(([, key]) => one[key] || '—'))];
  const widths = COLUMNS.map((_, column) => Math.max(...rows.map((row) => row[column].length)));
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
    if (!(failure instanceof NotAudited)) throw failure;
    console.error(`Аудит зависимостей не выполнен: ${failure.message}`);
    process.exitCode = 2;
    return;
  }
  console.log(`Аудит зависимостей: ${path.relative(root, result.jar)}, библиотек ${result.libraries.length}, координаты Maven известны у всех.`);
  if (result.similar.length > 0) {
    console.log(`Совпадения по похожему имени: ${result.similar.length}. Набор они не роняют, каждое разбирается по описанию уязвимости:`);
    console.log(table(result.similar));
  }
  if (result.ignored.length > 0) {
    console.log(`Исключено настройкой сканера: ${result.ignored.length}.`);
    console.log(table(result.ignored));
  }
  if (result.exact.length > 0) {
    console.log(`Уязвимости по координатам Maven: ${result.exact.length}.`);
    console.log(table(result.exact));
  }
  if (result.blocking.length > 0) {
    console.error(`Аудит зависимостей не пройден: уровня High и выше — ${result.blocking.length}.`);
    process.exitCode = 1;
    return;
  }
  console.log('Уязвимостей уровня High и выше по координатам Maven нет.');
}
