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


## Follow-up code-path audit (2026-12-01)

A second pass over `relay/autonomous-game.js` confirms that the current state transaction helper is not a universal Telegram-update transaction boundary.

### Concrete paths found

- `withState(chat, firstName, mutate, callbackId)` locks one player's state row and commits the state, economy ledger, and vehicle plate registry together. Its optional deduplication key is a Telegram **callback query ID**, not the enclosing Telegram `update_id`.
- This original split has since been refactored: the text-based listing path now inserts the listing, marks the vehicle as listed, clears the pending selection, journals the Telegram update, and queues the confirmation inside one `withState()` transaction when webhook journaling and Outbox are enabled.
- Container battle operations (`createContainerBattle`, `joinContainerBattle`, `finishContainerBattle`) perform their own PostgreSQL transactions and mutate one or more player states plus battle rows. They do not receive a Telegram `update_id` as a transaction key.
- Street-duel operations (`createStreetDuel`, `cancelStreetDuel`, `joinStreetDuel`) also own transactions and mutate player state plus duel rows. Their current function signatures do not provide a common Telegram update journal.
- Several read/display callbacks call screen functions and send Telegram messages without going through `withState()`; these still need a clear success/error contract, even when they do not mutate money.

### Required implementation order

1. Introduce a command execution context carrying `update_id`, chat/user identity, and a transaction/outbox handle. Do not silently infer this identity from callback IDs.
2. Refactor each state-changing service function to accept that context and insert/check the update journal row **inside the same SQL transaction** as its mutation. Cover marketplace, container battles, street duels, and regular `withState()` mutations.
3. Verify the new transactional marketplace text-flow integration test and continue migrating other service-owned state mutations.
4. Write outgoing messages to a transactional outbox alongside the command result. A separate sender drains the outbox and records delivery attempts. Document that Telegram sends cannot be made strictly exactly-once if Telegram does not accept an idempotency key.
5. Refactor update dispatch so handler errors propagate. Do not send a success acknowledgement to Cloudflare Queue until the database transaction has committed and required outbox records exist.
6. Add integration tests against the isolated test database for duplicate `update_id`, duplicate callback ID, concurrent deliveries, process crash around commit, and replay after a partial external side effect.

### Rollout gate

The webhook backend remains **not implemented and not deployable** until the above paths are covered. In particular, callback-query deduplication alone must not be described as Telegram-update idempotency. The current Worker PR remains a scaffold only.


## Follow-up implementation: stateful callback journal (2026-12-01)

- `autonomous-game.js` now initializes the delivery journal/outbox schema from `init()`.
- `withState()` accepts an optional `updateContext` and claims `(bot_key, update_id)` using the same PostgreSQL client/transaction that locks and persists the player's state, economy ledger, and vehicle plate registry.
- `handleCallback()` accepts an optional seventh `updateContext` argument and passes it through the two pending-marketplace state callbacks and the main stateful callback transaction.
- This is a partial integration only. The caller must supply a trusted `{ botKey, updateId, updateKind }` context. The current Telegram dispatcher does not yet supply it.
- Container battles, street duels, and other service-owned transactions still bypass this `withState()` boundary. Marketplace listing creation from text has since been moved into the shared transaction.
- Callback response messages are still sent after the game transaction, not through the outbox. A process crash after commit but before send can leave the player without a response; retrying the same update is then deduplicated and will not automatically recreate that response.
- Do not enable webhook mode based on this partial coverage. Next work must wire the update context from the Telegram dispatcher and route all remaining state-changing paths plus outbound messages through transaction-aware services/outbox.


## Telegram dispatcher context plumbing (2026-12-01)

- `telegram-bot.js` can now optionally construct `{ botKey, updateId, updateKind }` from the incoming Telegram update and pass it to both callback and text game handlers. The text purchase-negotiation path now forwards that context into its `withState()` transaction.
- This is strictly opt-in: set `TELEGRAM_UPDATE_JOURNAL_ENABLED=true` and provide `TELEGRAM_BOT_KEY` only in the isolated test environment. The default remains disabled; no environment variables were changed by this code edit.
- The context is consumed by callback paths that enter `withState()`, text purchase negotiation, and the text-based marketplace listing creation path. Other message-driven state changes still need migration.
- This wiring does not add transactional Outbox delivery. The callback query is acknowledged to Telegram before game processing, and the game reply is still sent after commit. A crash in that gap can leave no user-visible response.
- Do not enable this flag or webhook for any bot until all state-changing routes and outbound messages are made retry-safe and the isolated integration tests pass.


## Outbox lease primitives (2026-12-01)

- `telegram_outbox` now has `locked_at` and `last_error` columns added idempotently by the delivery-schema initializer.
- `claimTelegramOutboxBatch()` leases due pending/failed messages using `FOR UPDATE SKIP LOCKED`, increments attempts, and can reclaim stale `sending` leases after a worker crash.
- `markTelegramOutboxSent()` and `markTelegramOutboxFailed()` record completion or schedule a bounded retry delay.
- These are database primitives only. There is not yet a production sender loop, Telegram API adapter, dead-letter policy, or integration that writes game replies to the outbox. A crash after Telegram accepts a send but before the sent status is stored can still cause a duplicate on retry; delivery is at-least-once, not exactly-once.
- Do not enable webhook delivery until all state-changing operations enqueue their responses in the same transaction and a supervised sender is tested against the isolated bot/database.


## Opt-in Telegram Outbox sender (2026-12-03)

- Added `relay/telegram-outbox-worker.js`, a supervised sender loop that leases due outbox rows, validates a deliberately narrow `sendMessage` payload, calls the injected Telegram send function, marks success, and schedules capped exponential retries on failure.
- Added worker unit tests for payload validation, retry backoff, successful delivery, API failure, and malformed payloads.
- `telegram-bot.js` can start the sender only when `TELEGRAM_OUTBOX_WORKER_ENABLED=true`, `TELEGRAM_UPDATE_JOURNAL_ENABLED=true`, `TELEGRAM_BOT_KEY`, `TELEGRAM_BOT_TOKEN`, and `DATABASE_URL` are configured. It is off by default and is stopped on graceful shutdown.
- The sender is not yet enabled in any environment. No Render environment variables were changed. It currently has no eligible production game responses because existing handlers still call Telegram directly instead of inserting their response payloads into `telegram_outbox` in the same game transaction.
- Delivery remains at-least-once: if Telegram accepts a message and the process crashes before `markTelegramOutboxSent`, a retry may send it again. The sender does not claim exactly-once semantics.
- This is not sufficient to enable webhook mode. The game mutation/outbox integration, dispatcher acknowledgement order, text and service-owned transaction coverage, and isolated end-to-end testing remain rollout blockers.

## First transactional game-response producer (2026-12-03)

- The low-risk player-marketplace vehicle-selection callback now has an optional outbox producer in `withState()`.
- When a trusted update context is present and `TELEGRAM_OUTBOX_WORKER_ENABLED=true`, the prompt asking the player to enter a listing price is inserted into `telegram_outbox` using the same PostgreSQL transaction that saves `pendingMarketplaceListing` and claims the Telegram update.
- When the outbox sender is disabled, or the handler is running without a trusted update context, the existing direct Telegram send remains the fallback.
- Marketplace cancellation, purchase negotiation, text-based listing creation, and text-only responses from the main withState() callback dispatcher now have Outbox producers. Callback screens that include car photos still use the direct-send fallback because the current sender supports only sendMessage; service-owned battle/duel transactions remain outstanding.
- The outbox payload is a text-only `sendMessage` with an inline keyboard; no media is involved.
- This producer has not been enabled in any deployed environment. The Worker and webhook remain disabled.

## Marketplace cancellation response producer (2026-12-03)

- The `ag:pmarket_cancel_pending` callback now clears `pendingMarketplaceListing` and queues its confirmation in the same `withState()` PostgreSQL transaction when journaling context and the Outbox worker feature flag are both enabled.
- The response text distinguishes an actual pending selection from an already-empty selection.
- The existing direct-send path remains the fallback when the Outbox is disabled or no trusted update context is supplied.
- The marketplace Outbox integration test now checks both selection and cancellation: persisted game state, pending outbox rows, expected inline keyboards, and absence of duplicate direct sends.
- Marketplace listing creation from a price text message has since been made atomic with player-state cleanup and Outbox confirmation in the same transaction.

## Purchase-negotiation response producer (2026-12-03)

- Player text offers submitted during an active purchase negotiation now build their reply from the state/result inside the `withState()` transaction and enqueue it under the stable message key `purchase-negotiation-response`.
- The queued response includes the same counter-offer / accepted / rejected text and inline keyboard as the existing direct-send path.
- If the Outbox feature flag or trusted update context is absent, the old direct-send behavior remains active.
- Integration coverage now exercises a counter-offer and asserts that state plus the player response are committed together, with no direct duplicate send.
- Other plain-text routes and service-owned game actions still need transactional integration before webhook rollout.

## Opt-in backend webhook endpoint (2026-12-03)

- `relay/telegram-bot.js` now exposes `POST /telegram/webhook` only when `TELEGRAM_WEBHOOK_MODE=true`.
- Requests must carry `X-AUTOFLIP-Worker-Secret`, compared in constant time against `BACKEND_WEBHOOK_SECRET`; request bodies are limited to 96 KiB and Telegram `update_id` / chat context are validated.
- The endpoint passes updates through the existing per-chat queue and returns HTTP 200 only after the handler resolves. In webhook mode, handler errors propagate and return HTTP 503 so Cloudflare Queue can retry; polling offsets are not advanced.
- Webhook mode is fail-closed and does not start long polling. It also requires update journaling, bot key, backend secret, and bot token. No environment variables or provider settings have been changed.
- This is an opt-in endpoint scaffold, not permission to enable it. Full rollout remains blocked by incomplete update journaling and Outbox coverage: `/start` still sends directly, callbacks requiring car-photo screens still bypass Outbox, duplicate/error notices and other plain-text routes are not all queued, and service-owned battle/duel mutations are not yet integrated with the common update journal/Outbox.
- Telegram callback queries are acknowledged before game processing to clear the client spinner. This acknowledgement is not a game-state commit; the queue's HTTP response still waits for processing.

## Atomic marketplace listing creation from text (2026-12-03)

- Added `createMarketplaceListingInTransaction(client, state, input)`, a service primitive that performs registry ownership checks and inserts the listing without opening, committing, or releasing a transaction.
- `withState()` now passes its locked PostgreSQL client to async mutation callbacks. The price-text handler uses the shared client to create the listing, set `marketplaceListingId`, clear `pendingMarketplaceListing`, journal the update, and enqueue the confirmation before the single commit.
- Known business-rule failures are converted into transactional player replies; unexpected database failures still roll back and propagate so a webhook queue can retry.
- The previous non-atomic listing-creation blocker is resolved for this path; the PostgreSQL integration test passed in Relay Telegram Bot Check run 999. The original standalone marketplace service API remains available for existing callers.

## Text-only shared game callback responses (2026-12-03)

- The main handleCallback() state transaction now builds an Outbox message for screens that can be delivered as plain Telegram sendMessage text plus inline keyboard.
- The Outbox producer deliberately skips screens where screen() would attach one or more car photos; those retain the existing direct-send behavior because media delivery is not implemented by the current Outbox worker.
- The duplicate-update path no longer emits a second direct “already processed” message when journaling and Outbox are enabled; it relies on the original transaction's queued response.
- Integration coverage verifies the bank/finance screen is queued in the same transaction and not sent directly.

## Active marketplace listing cancellation transaction (2026-12-03)

- Added `cancelMarketplaceListingInTransaction(client, state, input)` so the listing row can be locked and cancelled using the same client and player state already locked by `withState()`.
- The `ag:pmarket_cancel:<listingId>` callback now changes listing status, unlocks the vehicle in the garage state, claims the Telegram update, and queues the confirmation in one transaction.
- The original standalone `cancelMarketplaceListing(pool, input)` API remains available for non-Telegram callers.
- A PostgreSQL integration test now verifies the listing becomes cancelled, the vehicle lock is removed, and the Outbox confirmation is pending with no direct duplicate send. The full Relay Telegram Bot Check run 1005 passed, including the standalone service authorization contract and the new transactional game/Outbox integration scenario.

## Current audit update (2026-12-05)

This section supersedes earlier historical notes above where they say that container battles and street duels are still wholly unmigrated.

### Coverage now present in the branch

- The shared `withState()` transaction claims the Telegram `update_id` before applying the state mutation, and can enqueue text-only responses before the same commit.
- Marketplace vehicle selection, pending-listing cancellation, listing creation from a price message, active-listing cancellation, and purchase-negotiation text responses have transaction-aware journal/Outbox paths.
- The shared stateful callback dispatcher uses the same `withState()` boundary for the main game actions. Text-only screens are queued in the Outbox; photo-bearing screens intentionally fall back to direct Telegram delivery.
- Container battle create/join/start each claim the update inside their service transaction. Successful operations enqueue confirmation/result messages in that transaction.
- Street duel create/cancel/join each claim the update inside their service transaction. Successful operations enqueue confirmation/result messages in that transaction; duel completion queues one result message for each participant.
- The duel and battle mutations have been syntax/primitive tested, but do not yet have equivalent isolated-Neon integration coverage for their multi-player database transactions.

### Additional duplicate-response hardening

- Duplicate Telegram updates in the marketplace listing creation and purchase-negotiation text paths, marketplace vehicle selection, and pending-listing cancellation no longer send a second direct response when the journal and Outbox worker feature flags are active.
- This is duplicate-response suppression, not a complete Outbox migration for every validation or error message.

### Remaining rollout blockers

1. **Startup and account linking:** `/start`, `/game`, and `/perekup` still send the keyboard directly and open the game through the existing direct-send path. `/help` and `/link` also send directly; account linking has its own database side effect and needs explicit update-idempotency/response-delivery treatment.
2. **Media responses:** photo-bearing game screens are deliberately excluded from the current text-only Outbox and still use direct Telegram sends.
3. **Business-rule and validation replies:** several unsuccessful battle/duel operations roll back their update claim and send a direct explanation. Some stale/invalid marketplace and negotiation replies also remain direct. These paths need a clear retry and response-delivery contract.
4. **Outbox configuration:** service-owned battle/duel success paths enqueue whenever a trusted update context is supplied. Therefore webhook mode must never be enabled unless the Outbox sender is enabled and verified in the same isolated test backend; otherwise successful operations can commit with messages left pending.
5. **Database integration coverage:** run isolated Neon tests for battle create/join/start and duel create/cancel/join, including concurrent players, duplicate update IDs, rollback, and deadlock-sensitive lock ordering.
6. **End-to-end rollout:** only after the above should the test bot webhook be registered and tested through Cloudflare Worker + Queue + backend + Outbox sender. No production service, production bot, or production database may be touched without separate explicit approval.

### Current safety state

The Worker and backend webhook remain opt-in scaffolding. They are not deployed; Telegram `setWebhook` has not been called; no Render environment variables were changed; the Outbox sender remains disabled in deployed environments; and PR #66 remains draft.

## PostgreSQL integration results (2026-12-05)

- Added a dedicated GitHub Actions workflow with a disposable PostgreSQL 18 service. It runs the existing autonomous economy integration suite and a new webhook battle/duel integration suite against a real PostgreSQL server; no Neon or production credentials are used by CI.
- The first clean-database run exposed a bootstrap gap: `autonomous-game.init()` did not create `vehicle_plate_registry`, although state reconciliation queried it. Added idempotent table/column/index creation to `init()`.
- After that fix, both suites passed:
  - `Autonomous game economy idempotency and ledger integration: OK`
  - `AUTOFLIP webhook battle/duel PostgreSQL integration: OK`
- The webhook integration suite exercises create/join/start for container battles, create/join/cancel for street duels, duplicate update delivery (including concurrent duplicate joins/starts), virtual balance and ledger effects, and transactional Outbox messages. It verifies that the two-player result messages are persisted once per participant and that no direct fallback messages are sent on successful journaled paths.
- Isolated Neon project `autoflip-test-db` was found with its default `test` branch archived. Created a separate QA branch `autoflip-battle-duel-qa` (`br-lively-night-badhti7q`) from that test branch, added the two delivery tables/indexes there, and verified their uniqueness/idempotency behavior with temporary QA rows that were deleted in the same SQL transaction. No production Neon project was accessed.
- This is real PostgreSQL integration coverage in CI, but it is not yet a full deployment-level test through the Cloudflare Worker, Queue, Render service, and Telegram Bot API.

### Current remaining blockers after integration tests

1. Startup and account-linking commands (`/start`, `/game`, `/perekup`, `/help`, `/link`) still need a consistent update-journal and response-delivery design.
2. Media/photo screens and some validation/business-rule error responses still use direct Telegram sends rather than a durable Outbox.
3. The test Worker, Queue, and isolated Render backend have not been deployed/configured together. The Outbox sender remains disabled in deployed environments.
4. The test Telegram webhook has not been registered; no live end-to-end Bot API delivery/retry test has been performed.
5. Cloudflare free-tier usage limits must be confirmed in the account dashboard before provisioning.

## Startup command Outbox migration (2026-12-05)

- `/start`, `/game`, and `/perekup` now use the transactional game-state path and queue the persistent reply keyboard plus game home screen in the same journal/Outbox transaction.
- `/help` now uses a journal-only transaction (it does not create a player profile) and stores its response in the Outbox.
- The startup integration test verifies the two-message reply keyboard/home screen delivery and confirms duplicate `/help` updates do not enqueue a second response.
- Webhook intake now requires `TELEGRAM_OUTBOX_WORKER_ENABLED=true` and also refuses requests until the Outbox sender has actually started. This prevents acknowledging webhook updates while no delivery worker is available.
- The PostgreSQL 18 integration workflow passed again after the startup/help test additions. The Relay Telegram Bot Check is being re-run for the latest dispatcher changes.

### Updated remaining rollout blockers

1. `/link` still has a separate account-link database side effect and direct response path; it needs the same journal/Outbox transaction boundary.
2. Media/photo screens remain outside the text-only Outbox.
3. Some validation and business-rule failure replies still use direct Telegram sends after rollback.
4. The Worker, Queue, and isolated Render backend have not been deployed/configured together. No live test-bot webhook has been registered.
5. Cloudflare free-tier usage limits must be confirmed before provisioning.

## Telegram account-link command migration (2026-12-05)

- `confirmTelegramAccountLinkInTransaction()` now allows account mapping creation, one-time challenge consumption, update-journal claim, and success response Outbox insert to share one PostgreSQL transaction.
- `/link КОД` now claims the Telegram update before redemption and stores the result message in the Outbox in that same transaction. Re-delivery of the same update cannot create a second mapping or enqueue another response.
- Usage, private-chat, invalid-code, already-linked, and conflict responses use journaled Outbox delivery when the sender is enabled.
- `autonomous-game.init()` now also creates the Telegram account-link and challenge tables/indexes on a clean database; these had previously existed in the long-lived test database but were not bootstrapped by the game initializer.
- The PostgreSQL integration suite now covers successful link redemption, duplicate update delivery, invalid-code response delivery, and confirms that the help response does not create a player profile.
- The existing account-link unit test contract (including private-chat validation before opening a transaction) is preserved.

### Remaining blockers

1. Media/photo screens remain outside the text-only Outbox.
2. Some validation and business-rule failure replies still use direct Telegram sends after rollback; these need a consistent retry and durable-response design.
3. The Worker, Queue, and isolated Render backend have not been deployed/configured together. No live test-bot webhook has been registered.
4. Cloudflare free-tier usage limits must be confirmed before provisioning.

