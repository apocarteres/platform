---
id: RELEASE-20-5-1
type: release
status: released
scope: release
authority: supporting
opened-on: 2026-12-14
released-on: 2026-12-14
commit: 5592c0510ab07c22af422ca57bc38bec21818ffd
---

# Выпуск 20.5.1

Правила выпуска — `REQ-RELEASE` в поставке пакета правил. [Каталог](INDEX.md)

## Цель

Выпустить состояние сервиса, накопленное после предыдущего выпуска, и исполнить обязательства ядра, попавшие в этот выпуск.

## Состав

| Задача | Причина включения | Порядок |
|---|---|---|
| [CORE-SEC-013](../tickets/closed/CORE-SEC-013-tomcat-11-0-27-vulnerabilities.md) | Закрыта в этом выпуске, приоритет P1 | 1 |

## Критерии выхода

- [x] Набор `verify` пройден на выпускаемом коммите — расписка 2026-12-14T17:54:48.957Z, наборы: check, verify, прогон `conventions receipt --parts: mise run verify-part-checks && mise run verify-part-rules && mise run verify-part-web && mise run java-test`
- [x] Тег выпуска создан на проверенном коммите — `v20.5.1`
- [x] Обязательства ядра этого выпуска закрыты или перенесены записью с причиной — ядро не объявляет обязательств самому себе
- [x] Завершающий шаг выполнен — публикация артефактов ядра: mise run install-local

## Не входит

Задачи, не закрытые к моменту закрытия выпуска: они попадут в состав следующего по факту закрытия.

## Результат

Выпущено с коммита `5592c0510ab07c22af422ca57bc38bec21818ffd`, тег `v20.5.1`.

Расписка о проверках получена 2026-12-14T17:54:48.957Z; выполненные наборы: check, verify.

Прогон наблюдён командой `conventions receipt --parts: mise run verify-part-checks && mise run verify-part-rules && mise run verify-part-web && mise run java-test` с кодом возврата 0.

Развёртывание выполняется этим тегом: REQ-RELEASE-016.

## Цена обновления

Несовместимого нет: обновление не делает check красным и не меняет объявленного поведения.

Версии компонентов (3) — полный прогон потребителя обязателен (REQ-DEPS-010):
- org.apache.tomcat.embed:tomcat-embed-core 11.0.27 → 11.0.29
- org.apache.tomcat.embed:tomcat-embed-el 11.0.27 → 11.0.29
- org.apache.tomcat.embed:tomcat-embed-websocket 11.0.27 → 11.0.29

Обязывает (1):
- обязательство full-run-20-5-1 (директива, REQ-DEPS-010): срок 1 выпуск(ов) после принятия
