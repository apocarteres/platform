# @apocarteres/project-conventions

Пакет правил ведения проекта: нормативные тексты, их исполняемые проверки,
сборка индексов документации и детерминированный цикл выпуска.

Принципы ядра и точное значение слова «подключено» — в доставленном
документе `docs/adoption.md` (`REQ-ADOPTION`). Здесь только команды.

## Что приходит с пакетом

- `docs/` — нормативные тексты платформы. Их не копируют в репозиторий
  потребителя: читают отсюда.
- `bin/conventions` — проверки и инструменты: `check`, `docs-check`,
  `tickets-index`, `releases-index`, `sync`, `baseline`, `receipt`,
  `obligations`, `release`.
- `obligations.json` — обязательства потребителя с требованием, версией
  появления и сроком в выпусках.

## Подключение

```bash
# 1. Закрепить версию ядра и поставить артефакты скриптом своего репозитория
echo 'vX.Y.Z <хеш коммита тега>' > .platform-version && scripts/platform/install.sh   # версия ядра и её коммит (REQ-PUBLISHING-016)

# 2. Объявить, к чему применяются правила
cat > .conventions.json <<'JSON'
{
  "sources": ["backend/src", "frontend/src", "scripts"],
  "exclude": [],
  "clockAllowlist": [],
  "release": { "scheme": "date" }
}
JSON

# 3. Засеять ограничитель существующими нарушениями — один раз
node_modules/.bin/conventions baseline

# 4. Вписать указатель на тексты платформы в AGENTS.md
node_modules/.bin/conventions sync

# 5. Принять цикл выпуска: закрытые задачи получают before-cycle,
#    открывается первый выпуск с обязательствами ядра
node_modules/.bin/conventions release adopt

# 6. Проверить состояние обязательств и пройти verify целиком
node_modules/.bin/conventions obligations && mise run verify
```

Шаг 5 создаёт каталоги `docs/tickets` и `docs/releases` и собирает их сводки.
Правила ведения задач и выпусков приходят с пакетом (`docs/tickets.md`,
`docs/release-cycle.md`) и в репозиторий потребителя не копируются. Своими
остаются только входная сводка `docs/INDEX.md` и карта требований проекта
`docs/REQUIREMENTS.md`: они перечисляют документы самого проекта. Чего не
хватает — называет `conventions docs-check`, файл за файлом.

Наборы `check` и `verify` с фиксированными именами и хук `pre-push`
создаются в том же изменении: без них правила есть, а шлагбаума нет.
`verify` заканчивается распиской о проверках:

```bash
node_modules/.bin/conventions receipt check verify
```

## Повседневная работа

```bash
mise run check     # шлагбаум перед отправкой
mise run verify    # всё, что проверяется локально, с распиской
mise run release    # закрыть выпуск: тег на проверенном коммите, открыть следующий
```

Обязательство ядра, уже выполненное до его объявления, закрывается ссылкой
на сделанную работу; неготовое — переносится записью с причиной:

```bash
node_modules/.bin/conventions release satisfy <обязательство> --ticket <TICKET-ID>
node_modules/.bin/conventions release defer <обязательство> --reason "<причина>"
```

Аудит зависимостей сервера — часть `verify` (`REQ-DEPS-011`). Он сверяет
собранный jar с базой уязвимостей; `grype` закрепляется в `mise.toml`, а
задача зовётся после сборки:

```toml
[tasks.backend-audit]
depends = ["backend-build"]
run = "node_modules/.bin/conventions dependency-audit"
```

Модуль Java не в корне называет ключ `--dir`. Код 1 — найдена уязвимость
уровня High или выше, код 2 — проверка не выполнена. Если модуль зависит от
других модулей того же проекта, сборка перед аудитом — `mvn clean install`:
после одного `package` перечень Maven этих модулей не содержит, и ответ — код 2.

Уязвимость, которая библиотеки не касается, исключает запись в `.grype.yaml`
рядом с `pom.xml` модуля (`REQ-DEPS-012`). Нужны все четыре сведения, имя
библиотеки — точное, без шаблона:

```yaml
ignore:
  - vulnerability: CVE-2030-0001
    reason: "Уязвим другой продукт с тем же именем; PRJ-12"
    package:
      name: some-library
      version: 1.2.3
```

Других настроек сканера команда не принимает: на любой другой ключ этого файла
и на любую переменную `GRYPE_*` она отвечает кодом 2. База уязвимостей —
только из `https://grype.anchore.io/databases/`, поэтому нужен доступ к этому
адресу; базу из другого источника удаляет `grype db delete`.

## Обновление версии ядра

Отдельным изменением: сменить закреплённую версию, поставить артефакты,
прогнать `verify`, разобрать появившиеся обязательства.
