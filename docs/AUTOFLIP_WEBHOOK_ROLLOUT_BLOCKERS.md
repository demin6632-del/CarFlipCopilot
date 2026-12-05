# AUTOFLIP Telegram webhook rollout

## Current state

The test-only branch contains the Cloudflare Worker/Queues ingress scaffold, authenticated Node webhook endpoint, durable update journaling, and transactional Telegram Outbox delivery. The code is not deployed.

## Implemented

- Cloudflare Worker validates Telegram's webhook secret, limits request size, validates update IDs, enqueues updates, and forwards updates to the isolated backend using a separate secret.
- Backend webhook endpoint validates its secret and update payload, propagates handler errors for Queue retries, and refuses updates until the Outbox sender is actually running.
- Webhook mode requires `TELEGRAM_UPDATE_JOURNAL_ENABLED=true` and `TELEGRAM_OUTBOX_WORKER_ENABLED=true`.
- PostgreSQL update journal deduplicates Telegram update IDs. Transactional Outbox records are written in the same transaction as the corresponding game-state changes.
- Outbox sender uses leases, retries, and capped exponential backoff. Delivery is at-least-once, not exactly-once; Telegram may receive a duplicate if the process crashes after a send is accepted but before the row is marked sent.
- Transactional update handling covers marketplace vehicle selection/cancellation, listing creation/cancellation, purchase negotiation, text/photo game screens, container battle create/join/start, street duel create/cancel/join, startup/help, account linking, and read-only marketplace/battle/duel/championship/leaderboard screens.
- Battle and duel success notifications are queued for each participant in the same transaction as balance/ledger changes.
- Battle/duel business-rule rejection replies, invalid marketplace prices, stale vehicle selections, and replayed callback IDs arriving under a new Telegram update ID are journaled and queued without repeating the action or changing balances.
- Multi-photo screens are batched into the Outbox with stable message keys.
- `autonomous-game.init()` bootstraps the game, vehicle plate registry, Telegram account-link, challenge, update-journal, and Outbox schemas on a clean database.
- Worker consumer sends updates to `autoflip-telegram-updates-dlq` after the configured retry limit, rather than allowing repeated failures to be discarded silently.

## Automated validation

- PostgreSQL integration run `47494459279`: success. Covers battle/duel success and rejection paths, duplicate concurrent updates, balance/ledger integrity, two-player Outbox responses, startup/help, account-link success/duplicate/invalid-code behavior, car-photo Outbox enqueueing, invalid marketplace prices, read-only screens, and replayed callback IDs.
- Telegram delivery primitives run `47494459236`: success.
- Cloudflare Worker Check run `47494459839`: success, including the dead-letter queue configuration assertion.
- Additional Worker checks `47494445784` and `47494434150`: success.
- Isolated Neon project `autoflip-test-db`, branch `autoflip-battle-duel-qa`: schema verified. The branch includes the game, marketplace, duel/battle, account-link, web-session, vehicle registry, update journal, and Outbox tables. No production Neon project was accessed.

## Current isolated Render target

The intended test API service is `autoflip-web-api-test` in the `My Workspace` workspace:
- URL: `https://autoflip-web-api-test.onrender.com`
- Region/plan: Frankfurt / Free
- Current branch: `feature/autoflip-e2e-test`
- Auto-deploy: off
- Build command: `cd relay && npm install`
- Start command: `cd relay && npm run start:web`

This service has not been changed. Before a live webhook test, its branch must be switched to `feature/autoflip-cloudflare-webhook` in the Render Dashboard, then manually deployed. Do not use the similarly named `autoflip-link-bot-test` service for the webhook backend.

## Remaining work before a live test

1. Rare setup/configuration errors before a database connection is available remain outside the transactional Outbox.
2. The Worker, Queue, and isolated Render backend have not been deployed/configured together. No live test-bot webhook has been registered.
3. Recheck Cloudflare Free limits in the dashboard before provisioning: Workers Free includes 100,000 requests/day; Queues Free includes 10,000 operations/day. Typical delivery costs one write, one read, and one delete; retries add reads. Free Queue retention is 24 hours. Limits may change.
4. Configure the isolated Render service with the test database and test bot secrets; do not share secrets in chat.
5. After deployment, test duplicate updates, Queue retries, Outbox retries, sender restart/crash window, and real test-bot messages.

## Safety restrictions

- Only the test branch and isolated test resources have been used.
- Production Telegram bot, production Render service, and production Neon project have not been changed.
- No tokens, database URLs, or other secrets are committed.
- No Render environment variables were changed; the Outbox sender remains disabled in deployed environments.
- The Worker is not deployed; Telegram `setWebhook` has not been called.
- PR #66 remains draft and must not be merged as part of this work.
