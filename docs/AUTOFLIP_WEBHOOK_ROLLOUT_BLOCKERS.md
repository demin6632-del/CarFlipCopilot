# AUTOFLIP webhook backend: rollout blockers and safe implementation plan

Status: **design note only — no webhook backend has been enabled**.

This note records findings from the current test branch before any Telegram delivery-mode change. Production polling, production credentials, and production databases must remain untouched.

## Verified current behavior

- `relay/telegram-bot.js` starts the polling loop unconditionally at module startup (`loop()`).
- `setupTelegramDelivery()` calls Telegram `deleteWebhook` before reporting polling mode. A webhook deployment must not run this startup path.
- `processUpdate()` catches handler errors inside its per-chat queue and does not rethrow them to its caller. The polling loop therefore cannot distinguish a failed handler from a completed update based on the returned promise.
- On polling failures, the current code counts in-memory attempts and advances the Telegram offset after a maximum number of attempts. This is not a suitable acknowledgement policy for a durable Queue consumer.
- `autonomous-game.js` uses PostgreSQL transactions and row locks for game state. Its `withState()` helper applies callback mutations and commits state plus economy ledger in one transaction. It also checks callback IDs through `claimProcessedCallback()`.
- Other state writes use `save()`, which has a separate transaction. The current callback-level deduplication is not proof that every Telegram update type is atomically deduplicated.

## Why a generic inbox table alone is insufficient

A webhook inbox row marked "processing" before the game handler runs can strand an update if the process crashes after claiming it. Marking it "done" after the handler returns has a crash window: the game mutation may have committed but the inbox acknowledgement may not. Retrying in that window can repeat a non-idempotent text command or other side effect.

A lease can make abandoned claims retryable, but it does not close the commit/ack crash window. Therefore, do not claim end-to-end exactly-once behavior from a standalone inbox table.

## Required safe design

1. Keep the existing polling mode as the default. Add an explicit opt-in environment setting for webhook-only mode; webhook mode must never call `deleteWebhook`, `getUpdates`, or start the poll lock loop.
2. Authenticate backend requests using a dedicated shared secret header and reject missing/incorrect secrets before parsing or processing updates.
3. Enforce a request body limit, JSON content type, safe integer `update_id`, and supported Telegram update shape.
4. Refactor command execution so a single update has an explicit result/error contract. A failed command must reject the webhook request so Cloudflare Queue retries it.
5. For **atomic** idempotency, include the Telegram update identity in the same PostgreSQL transaction that commits every state-changing command. This requires routing all state-changing paths through a common transaction boundary (or an equivalent transactional command journal). A unique constraint on `update_id` must be checked/inserted in that same transaction.
6. Audit Telegram side effects separately. Sending a Telegram message cannot be rolled back with PostgreSQL; use an outbox table written in the game transaction and a retryable sender, with a stable idempotency key where the Telegram API permits it.
7. Test duplicate deliveries, concurrent deliveries, process termination before commit, termination after commit, database disconnects, and Queue retry behavior against the isolated test database.
8. Only after these tests pass should the test bot webhook be registered. Do not merge or alter production as part of this work.

## Current decision

The existing code has transaction boundaries around portions of the game engine, but not one proven transaction boundary around every update type and its Telegram side effects. A thin HTTP endpoint plus a separate inbox would create a false sense of safety. Webhook rollout remains blocked until the common transactional command path and outbox are implemented and tested.
