---
id: CORE-OPS-138
type: ticket
status: done
scope: testing, tooling
authority: supporting
priority: P1
release: RELEASE-20-5-0
related: REQ-E2E-TIMING, CORE-OPS-133
---

# Отправка времени e2e в приём за Cloudflare Access

## Проблема

Приём записей прогона доступен снаружи только через Cloudflare Access с
сервисным ключом. Отправщик `e2e-timing` слал один ключ `Bearer`, и Access
отвечал 403; тот же ответ Cloudflare даёт на стандартный `User-Agent` среды.
Записи прогонов в приём не доходили.

## Требуется

1. Файлы `E2E_TIMING_ACCESS_ID_FILE` и `E2E_TIMING_ACCESS_SECRET_FILE` —
   заголовки `CF-Access-Client-Id` и `CF-Access-Client-Secret`
   (`REQ-E2E-TIMING-007`); без них — прежнее поведение.
2. Свой `User-Agent: e2e-timing/<версия>` у каждой отправки.
3. Значения ключей не попадают в сообщения и ошибки.

## Критерии приёмки

- Тест: оба файла заданы — два заголовка вместе с `Bearer`; задан один —
  отказ без запроса.
- Тест: `User-Agent` с версией пакета есть всегда.
- Тест: сбой, чьё сообщение несёт значения заголовков, и отсутствующий файл
  ключа — сообщение без значений.

## Ход работы

- 2026-11-29 — заголовки и `User-Agent` в `packages/e2e-timing/lib/send.mjs`,
  тесты в `test/send.test.mjs`, README.

## Откуда пришла задача

Заявка потребителя TR-436 через Manager.
