---
id: CORE-SEC-013
type: ticket
status: done
scope: backend, security, dependencies
authority: supporting
priority: P1
release: RELEASE-20-5-1
related: REQ-DEPS, CORE-SEC-011
---

# Tomcat 11.0.27 в ядре несёт критические уязвимости

## Проблема

Корневой `pom.xml` ядра закрепляет `tomcat.version` 11.0.27
(`REQ-DEPS-005`). Сканер зависимостей потребителя находит в собранном jar
уязвимости `tomcat-embed-core` и `tomcat-embed-websocket` 11.0.27, в том
числе критические, и держит его `verify`.

## Подтверждение

Заявка потребителя 2026-12-14, сканер зависимостей его `verify` на ядре
18.2.1; все исправлены в 11.0.29:

- `tomcat-embed-core`: CVE-2026-116561, CVE-2026-118028 (Critical),
  CVE-2026-116830, CVE-2026-118233, CVE-2026-118436, CVE-2026-117517,
  CVE-2026-106012 (High), CVE-2026-121649 (Medium);
- `tomcat-embed-websocket`: CVE-2026-116600 (High).

Ядро 18.2.1–20.5.0 закрепляет ту же версию 11.0.27. Версия 11.0.29
опубликована в Maven Central.

## Последствия при сохранении текущего поведения

Потребитель не проходит свой `verify` и не может выпуститься; поднять
версию сам не вправе (`REQ-DEPS-004`).

## Требуется

1. `tomcat.version` — 11.0.29 для `tomcat-embed-core`, `-el`, `-websocket`.
2. Патч-выпуск ядра.

## Критерии приёмки

- Ядро закрепляет Tomcat 11.0.29.
- `mise run verify` зелёный.

## Ход работы

- 2026-12-14 — `tomcat.version` 11.0.27 → 11.0.29 в корневом `pom.xml`;
  одна запись закрепляет все три артефакта.
