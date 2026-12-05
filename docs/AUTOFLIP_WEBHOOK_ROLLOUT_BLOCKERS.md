# AUTOFLIP Telegram webhook rollout

## Current state

The test-only branch contains the Cloudflare Worker/Queues ingress scaffold, authenticated Node webhook endpoint, durable update journaling, and transactional Telegram Outbox delivery.

The isolated Render service `autoflip-web-api-test` has now been manually deployed from `feature/autoflip-cloudflare-webhook` and is **live**. Important: its current start command is still `npm run start:web`, which launches only `web-account-server.js`. It serves the website/account API; it does **not** run `telegram-bot.js` and therefore does not expose the Telegram webhook route. A separate bot process or a tested combined-process/proxy arrangement is still required before configuring Cloudflare's `BOT_BACKEND_URL`.

## Implemented

- Cloudflare Worker validates Telegram's webhook secret, limits request size, validates update IDs, enqueues updates, and forwards updates to the isolated backend using a separate secret.
- Telegram bot process contains an authenticated `POST /telegram/webhook` endpoint. It validates its secret and update payload, propagates handler errors for Queue retries, and refuses updates until the Outbox sender is actually running.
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

Latest workflow runs for deployed commit `197ad05c4cc53032181b47ee8d679c957d090124`:
- PostgreSQL battle/duel integration: run `47494707472` — success.
- Telegram delivery primitives: run `47494707412` — success.
- Cloudflare Worker Check: run `47494707445` — success.

These are automated code/integration tests; they do not prove a live Telegram webhook round-trip.

- Isolated Neon project `autoflip-test-db`, branch `autoflip-battle-duel-qa`: schema verified. The branch includes the game, marketplace, duel/battle, account-link, web-session, vehicle registry, update journal, and Outbox tables. No production Neon project was accessed.

## Current isolated Render service

`autoflip-web-api-test` in the `My Workspace` workspace:
- URL: `https://autoflip-web-api-test.onrender.com`
- Region/plan: Frankfurt / Free
- Current branch: `feature/autoflip-cloudflare-webhook`
- Deployed commit: `197ad05c4cc53032181b47ee8d679c957d090124`
- Latest deploy: `dep-dc9sapjm8hqs739hp490` — live
- Auto-deploy: off
- Build command: `cd relay && npm install`
- Start command: `cd relay && npm run start:web`

Render logs confirm `AUTOFLIP web account API listening on port 10000` and a successful HTTP 200 request to `/`. This confirms the web API process started; database-backed `/health` and Telegram delivery have not yet been verified in this deployment.

The similarly named `autoflip-link-bot-test` service is **not** the webhook backend; its start command is `node relay/test-link-bot.js`.

## Remaining work before a live test

1. Decide and implement the test-only runtime topology: a separate Telegram bot service with the test database/token, or a reviewed combined-process/proxy setup. The current web API service alone cannot receive Telegram webhook updates.
2. Ensure the bot process uses the isolated test database and test bot token. Secrets must be entered directly in Render/Cloudflare dashboards; never paste them into chat or commit them.
3. Configure the bot process with `TELEGRAM_WEBHOOK_MODE=true`, `TELEGRAM_UPDATE_JOURNAL_ENABLED=true`, `TELEGRAM_OUTBOX_WORKER_ENABLED=true`, `TELEGRAM_BOT_KEY`, and `BACKEND_WEBHOOK_SECRET`. Do not enable webhook mode until the correct bot process and DB are ready.
4. Deploy the Cloudflare Worker, create/configure the Queue and DLQ, and set its secrets/variables. Verify current Cloudflare Free limits in the dashboard before provisioning; limits can change.
5. Register the **test bot only** using the Worker's admin endpoint. No webhook is currently registered.
6. Test duplicate updates, Queue retries, Outbox retries, sender restart/crash window, and real test-bot messages.

## Safety restrictions

- Only the test branch and isolated test resources have been used.
- Production Telegram bot, production Render service, and production Neon project have not been changed.
- No tokens, database URLs, or other secrets are committed.
- No Render environment variables were changed; the Outbox sender remains disabled in deployed environments.
- The Worker is not deployed; Telegram `setWebhook` has not been called.
- PR #66 remains draft and must not be merged as part of this work.
