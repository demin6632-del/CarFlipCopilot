# AUTOFLIP Telegram webhook rollout

## Current state

The test-only branch contains the Cloudflare Worker/Queues ingress scaffold, the authenticated Node webhook endpoint, durable update journaling, and transactional Telegram Outbox delivery. The code is not deployed.

## Implemented

- Cloudflare Worker validates Telegram's webhook secret, limits request size, validates update IDs, enqueues updates, and forwards them to the isolated backend using a separate secret.
- Backend webhook endpoint validates its secret and update payload, propagates handler errors for Queue retries, and does not accept updates until the Outbox sender is actually running.
- Webhook mode requires both `TELEGRAM_UPDATE_JOURNAL_ENABLED=true` and `TELEGRAM_OUTBOX_WORKER_ENABLED=true`.
- PostgreSQL update journal deduplicates Telegram update IDs. Transactional Outbox records are written in the same transaction as the corresponding game-state changes.
- Outbox sender uses leases, retries, and capped exponential backoff. Delivery is at-least-once, not exactly-once; Telegram may receive a duplicate if the process crashes after a send is accepted but before the row is marked sent.
- Transactional update handling covers marketplace vehicle selection/cancellation, listing creation/cancellation, purchase negotiation, text and photo game screens, container battle create/join/start, and street duel create/cancel/join.
- Battle and duel success notifications are queued for each participant in the same transaction as the balance/ledger changes.
- `/start`, `/game`, and `/perekup` queue the persistent reply keyboard and game home screen in one transaction. `/help` queues a response without creating a player profile.
- `/link КОД` claims the update, redeems the one-time challenge, creates the account mapping, consumes the challenge, and queues its response in one PostgreSQL transaction.
- Car photo screens can be queued with validated HTTPS photo URLs; the Outbox sender routes them through the existing Telegram photo-upload path.
- `autonomous-game.init()` bootstraps the game, vehicle plate registry, Telegram account-link, challenge, update-journal, and Outbox schemas on a clean database.

## Automated validation

- Disposable PostgreSQL 18 GitHub Actions workflow runs the autonomous economy integration suite, account-linking unit tests, and webhook integration suite.
- Latest completed PostgreSQL integration run: `47492915550` — success. It covered battle/duel operations, duplicate concurrent updates, balance and ledger effects, Outbox responses for both players, startup/help, account-link success/duplicate/invalid-code behavior, and car-photo Outbox enqueueing.
- Latest completed Telegram delivery workflow: `47492920703` — success. JavaScript syntax checks and Telegram delivery tests passed, including HTTPS photo payload normalization.
- Latest Cloudflare Worker workflow: `47492920704` — success.
- A further unit test was added to verify that the Outbox delivery adapter forwards photo payloads to its Telegram sender; it is awaiting the next CI run.
- Isolated Neon project `autoflip-test-db` was found with its default test branch archived. A separate QA branch `autoflip-battle-duel-qa` was created from it; the delivery table/index schema and duplicate-key behavior were checked with temporary QA rows that were deleted. No production Neon project was accessed.

## Remaining work before a live test

1. Some validation and business-rule failure replies are still sent directly after a transaction rollback. These need a consistent durable-response and retry design.
2. The Cloudflare Worker, Queue, and isolated Render backend have not been deployed/configured together.
3. Telegram `setWebhook` has not been called for the test bot. No live end-to-end Bot API delivery/retry test has been performed.
4. Cloudflare Workers/Queues free-tier limits must be rechecked in the provider dashboard before provisioning.
5. After deployment, run the full isolated scenario: duplicate updates, Queue retries, Outbox retries, sender restart/crash window, and real test-bot messages.

## Safety restrictions

- Only the test branch and isolated test resources have been used.
- Production Telegram bot, production Render service, and production Neon project have not been changed.
- No tokens, database URLs, or other secrets are committed.
- No Render environment variables were changed; the Outbox sender remains disabled in deployed environments.
- PR #66 remains draft and must not be merged as part of this work.
