---
id: RELEASE-20-5-2
type: release
status: released
scope: release
authority: supporting
opened-on: 2026-12-14
released-on: 2026-12-14
commit: 2a6ca0b93c56c7b16a6c30f59e81318b2a0a1fee
---

# Выпуск 20.5.2

Правила выпуска — `REQ-RELEASE` в поставке пакета правил. [Каталог](INDEX.md)

## Цель

Выпустить состояние сервиса, накопленное после предыдущего выпуска, и исполнить обязательства ядра, попавшие в этот выпуск.

## Состав

| Задача | Причина включения | Порядок |
|---|---|---|
| [CORE-SEC-014](../tickets/closed/CORE-SEC-014-tomcat-11-0-29-cluster-psk.md) | Закрыта в этом выпуске, приоритет P1 | 1 |

## Критерии выхода

- [x] Набор `verify` пройден на выпускаемом коммите — расписка 2026-12-14T18:32:59.588Z, наборы: check, verify, прогон `conventions receipt --parts: mise run verify-part-checks && mise run verify-part-rules && mise run verify-part-web && mise run java-test`
- [x] Тег выпуска создан на проверенном коммите — `v20.5.2`
- [x] Обязательства ядра этого выпуска закрыты или перенесены записью с причиной — ядро не объявляет обязательств самому себе
- [x] Завершающий шаг выполнен — публикация артефактов ядра: mise run install-local

## Не входит

Задачи, не закрытые к моменту закрытия выпуска: они попадут в состав следующего по факту закрытия.

## Результат

Выпущено с коммита `2a6ca0b93c56c7b16a6c30f59e81318b2a0a1fee`, тег `v20.5.2`.

Расписка о проверках получена 2026-12-14T18:32:59.588Z; выполненные наборы: check, verify.

Прогон наблюдён командой `conventions receipt --parts: mise run verify-part-checks && mise run verify-part-rules && mise run verify-part-web && mise run java-test` с кодом возврата 0.

Развёртывание выполняется этим тегом: REQ-RELEASE-016.

## Цена обновления

Несовместимого нет: обновление не делает check красным и не меняет объявленного поведения.

Версии компонентов (3) — полный прогон потребителя обязателен (REQ-DEPS-010):
- org.apache.tomcat.embed:tomcat-embed-core 11.0.29 → 11.0.30
- org.apache.tomcat.embed:tomcat-embed-el 11.0.29 → 11.0.30
- org.apache.tomcat.embed:tomcat-embed-websocket 11.0.29 → 11.0.30

Обязывает (1):
- обязательство full-run-20-5-2 (директива, REQ-DEPS-010): срок 1 выпуск(ов) после принятия
