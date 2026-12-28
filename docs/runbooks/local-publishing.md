---
id: RUN-GITHUB-PACKAGES
type: runbook
status: active
scope: build, delivery
authority: supporting
related: REQ-PUBLISHING
---
# Публикация ядра локально и подключение потребителя

[Инструкции](INDEX.md) · [Версионирование и публикация](../requirements/publishing.md) · [ADR-0003](../decisions/ADR-0003-local-artifact-publishing.md)

## Что публикуется

Ядро отдаёт потребителю Java-артефакты (`platform-bom`, `platform-persistence`, `platform-time`, `platform-web-errors`, `platform-api-version`, `platform-rate-limit`, `platform-auth`, `platform-notifications`, `platform-support`, `platform-telegram`) и npm-пакеты: правила `@apocarteres/project-conventions` и библиотеки для клиента — `@apocarteres/http`, `@apocarteres/routing`, `@apocarteres/modal`, `@apocarteres/action`, `@apocarteres/app-update`, `@apocarteres/auth`, `@apocarteres/client-journal`, `@apocarteres/support`, `@apocarteres/notifications`, `@apocarteres/telegram`. Registry не используется: артефакты попадают в локальный репозиторий Maven, npm-пакет собирается архивом. Координаты и версии не изменились: версия берётся из тега, `REQ-PUBLISHING-002`.

## Публикация

1. Поставить тег на коммит `main`, прошедший проверки: `git tag v0.17.0 && git push origin v0.17.0`.
2. Выполнить `mise run install-local`. Версия берётся из тега текущего коммита; можно задать явно: `mise run install-local 0.17.0`.

Команда делает две вещи: `mvnw -Prelease install` с версией из тега, поэтому `-SNAPSHOT` отклоняется, и `npm pack` пакета правил в `target/local-packages`.

## Собранные файлы выпуска

`mise run release` после `install-local` выполняет `mise run core-publish`: пакет собирается из чистого клона тега, тег отправляется на origin, если его там нет, архив и сумма выкладываются вложениями выпуска GitHub (`REQ-PUBLISHING-017`). Для уже выпущенной версии — `mise run core-publish -- X.Y.Z`; посмотреть на пакет без выкладки — `mise run core-package -- X.Y.Z` (результат в `target/core-package`). Выкладке нужен вход `gh` с правом записи в репозиторий, получению учётные данные не нужны. `gh`, как `git` и `curl`, берётся из машины: в сборке пакета он не участвует. Повторный вызов сверяет выложенное и второй раз не выкладывает.

Если `mise run release` остановился на `core-publish`, тег уже стоит, и заново `release` не запустить. Устранить причину отказа (отказ называет, что убрать из выпуска GitHub), повторить `mise run core-publish -- X.Y.Z` и выполнить завершающий шаг, которым заканчивается задача `release`:

```
mise exec -- node packages/project-conventions/bin/conventions.mjs release finish --note "публикация артефактов ядра: mise run install-local и mise run core-publish"
```

Тег, отправленный на origin, не переносится: если исправлять надо сам код выпуска, это следующая patch-версия. Пока тега на origin нет, его переносит `release reclose` (`REQ-RELEASE-046`).

Адрес получения:

```
https://github.com/apocarteres/platform/releases/download/vX.Y.Z/core-X.Y.Z.tar.gz
https://github.com/apocarteres/platform/releases/download/vX.Y.Z/core-X.Y.Z.tar.gz.sha256
```

В архиве:

```
manifest.json                                  версия, коммит тега, files: путь → SHA-256
maven/io/github/apocarteres/platform/…         pom и jar в раскладке локального репозитория Maven
npm/apocarteres-<пакет>-X.Y.Z.tgz              те же архивы, что даёт install-local
```

Потребитель берёт пакет в таком порядке и ничего из него не запускает до конца сверки:

1. Скачать оба файла. Нет любого из них — сборка из исходников.
2. Сверить сумму архива с файлом `.sha256`. Не сходится — пакет отброшен, сборка из исходников.
3. Распаковать в отдельный пустой каталог. Коммит в `manifest.json` сравнить с коммитом тега (`git ls-remote <репозиторий ядра> 'refs/tags/vX.Y.Z^{}'`, у лёгкого тега — без `^{}`) и с хешем в `.platform-version`, если он записан. Другой коммит — отказ, без сборки.
4. Сверить перечень файлов с `files` и сумму каждого. Расхождение — пакет отброшен, сборка из исходников.
5. Только после этого перенести `maven/` в локальный репозиторий Maven и поставить архивы из `npm/`. Сохранённый пакет различается по коммиту, а не по версии.

Для рабочей среды пакет не берут: ядро собирается из исходников — на машине развёртывания или на машине сборки, собирающей её артефакты (`REQ-DEPLOYMENT-031`).

## Подключение потребителя

Потребитель фиксирует версию ядра ссылкой на тег и собирает ядро из этого состояния. У потребителя это делает, например, `mise run platform-install`: скрипт `scripts/platform/install.sh` получает ядро в `target/platform`, переключается на закреплённый тег из файла `.platform-version`, выполняет там локальную публикацию и ставит npm-архив как зависимость.

### Сверка тега с хешем коммита

Тег можно переставить, поэтому рядом с ним в `.platform-version` записывается полный хеш коммита (`REQ-PUBLISHING-016`):

```
vX.Y.Z 0123456789abcdef0123456789abcdef01234567
```

Хеш берётся из своего клона ядра при подъёме версии: `git -C <клон ядра> rev-parse 'vX.Y.Z^{commit}'`.

Сверка живёт в репозитории потребителя: полученное ядро само себя не проверяет. Скрипт установки получает и переключает ядро так, ничего из него не запуская раньше сверки:

<!-- platform-pin:begin -->
```bash
read -r REF PIN <<<"$(tr '\r\n' '  ' < "$VERSION_FILE")"
git -C "$PLATFORM_DIR" fetch --prune --tags --force origin
GOT="$(git -C "$PLATFORM_DIR" rev-parse --verify "refs/tags/$REF^{commit}")"
if [ -z "$PIN" ]; then
  echo "В $VERSION_FILE нет хеша коммита ядра: тег $REF принят по имени" >&2
elif [ "$GOT" != "$PIN" ]; then
  echo "Тег $REF указывает на $GOT, а $VERSION_FILE называет $PIN: тег переставлен или хеш неверен" >&2
  exit 1
fi
git -C "$PLATFORM_DIR" checkout --force --detach "$GOT"
```
<!-- platform-pin:end -->

`VERSION` для сборки берётся из `REF`, а не из всего файла. Кэш собранных артефактов, если он есть, различается по хешу: кэш по одной версии отдаёт собранное без сверки. Прочие места, читающие `.platform-version` целиком, меняются до того, как в файл вписан хеш.

Java-артефакты после этого доступны из локального репозитория Maven, поэтому `repository` в `pom.xml` потребителя не нужен и учётные данные тоже.

## Смена версии ядра у потребителя

1. Узнать цену обновления и шаги миграции (`REQ-ADOPTION-023`). Отчёт печатает новая версия ядра, поэтому он запускается из её клона, а не из установленного пакета:

   Этот отчёт исполняет код нового тега до того, как его хеш записан: перед запуском коммит тега сверяется с тем, что назван выпуском.

   ```bash
   git -C <клон ядра> fetch --tags && git -C <клон ядра> checkout <новый тег>
   npm ci --prefix <клон ядра>/packages/project-conventions
   node <клон ядра>/packages/project-conventions/bin/conventions.mjs upgrade-report --from <текущая версия>
   ```

2. Записать новый тег и хеш его коммита в `.platform-version`.
3. Выполнить `mise run platform-install`.
4. Прогнать проверки потребителя и зафиксировать изменение `package-lock.json` вместе с `.platform-version`.

## Ошибочный выпуск

Опубликованная версия неизменна, `REQ-PUBLISHING-009`. Ошибочный тег не переписывается: выпускается следующий patch. Локальный репозиторий Maven при этом придётся почистить руками, если ошибочная версия успела там осесть: `rm -rf ~/.m2/repository/io/github/apocarteres/platform/*/<версия>`.

## Подключение npm-библиотеки клиентом

Библиотеки собираются перед упаковкой, поэтому в архив попадает результат
сборки: `fesm2022/*.mjs`, `types/*.d.ts` и `package.json` с полем `exports`.
Потребитель ставит архив как обычную зависимость:

```
npm install <ядро>/target/local-packages/apocarteres-http-<версия>.tgz
```

После установки библиотека доступна по имени пакета:

```ts
import { problemDetailOf } from '@apocarteres/http';
```

Библиотека объявляет требуемые версии `peerDependencies`: Angular 22 и
rxjs 7.8. На более раннем Angular установка отказывает: это требование
библиотеки, а не следствие её кода.

Перехватчики функциональные, поэтому регистрируются через `provideHttpClient`:

```ts
provideHttpClient(withInterceptors([sanitisingInterceptor, sessionExpiredInterceptor]))
```

Схема с `HttpClientModule` и `HTTP_INTERCEPTORS` для них не годится, хотя сам
Angular её ещё поддерживает.

Обработчик истёкшей сессии объявляется провайдером токена:

```ts
{ provide: SESSION_EXPIRED, useValue: () => router.navigate(['/login']) }
```

Без него первый же ответ 401 роняет запрос названной ошибкой — перехватчик не
делает вид, что сессия продлена.
