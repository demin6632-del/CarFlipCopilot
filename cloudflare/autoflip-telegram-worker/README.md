# AUTOFLIP Cloudflare Telegram webhook relay (test only)

This Worker is an ingress and durable-queue relay. It does **not** contain the game engine and must not be deployed until the Node.js test bot has a matching authenticated `POST /telegram/webhook` handler and persistent update-idempotency.

## Why this design

- Telegram sends updates to the Worker webhook.
- The Worker verifies Telegram's `X-Telegram-Bot-Api-Secret-Token` header and enqueues the update.
- A Cloudflare Queue consumer forwards it to the isolated Render test bot.
- Queue retries protect delivery while the Render free service is waking up.
- The game logic and PostgreSQL state remain in the existing isolated Node.js test backend.

## Required bindings and secrets

Bindings:
- `AUTOFLIP_UPDATES`: Cloudflare Queue producer binding; queue name `autoflip-telegram-updates`.
- Consumer dead-letter queue: `autoflip-telegram-updates-dlq` (configured in `wrangler.toml`; Cloudflare creates it automatically if it does not exist).

Secrets:
- `TELEGRAM_BOT_TOKEN`: token of the isolated test bot only.
- `TELEGRAM_WEBHOOK_SECRET`: random Telegram webhook secret (1–256 chars from A-Z, a-z, 0-9, underscore, hyphen).
- `ADMIN_SECRET`: random secret for the one-time webhook registration endpoint.
- `BACKEND_WEBHOOK_SECRET`: independent random secret shared with the test Node service.

Variables:
- `WORKER_PUBLIC_URL`: deployed Worker HTTPS URL.
- `BOT_BACKEND_URL`: isolated Render test bot URL only.

## Manual deployment (test only)

A GitHub Actions workflow is prepared at `.github/workflows/autoflip-cloudflare-worker-deploy.yml`. It can deploy only when manually run against `feature/autoflip-cloudflare-webhook`; pushes do not deploy it.

Before running it:
- Add GitHub Actions repository secrets `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`. Never paste either value into chat or commit it.
- Create the main Queue `autoflip-telegram-updates` in the same Cloudflare account.
- Run the workflow manually from the test branch. This deploys the Worker only; it does not register Telegram's webhook.
- Add the Telegram/backend secrets and Worker variables in Cloudflare after deployment. Keep the test bot token separate from production.

The Cloudflare API token should be narrowly scoped to the required Workers deployment and Queue read permissions. Do not use a Global API Key.

## Setup outline

1. Create the queue `autoflip-telegram-updates`.
2. Configure the producer and consumer in `wrangler.toml`; the consumer sends exhausted retries to `autoflip-telegram-updates-dlq` instead of silently discarding them.
3. Set the secrets and variables above in Cloudflare; never commit them.
4. Implement and test the backend route described below.
5. Deploy the Worker, then call `POST /admin/set-webhook` with `Authorization: Bearer <ADMIN_SECRET>`.
6. Monitor the DLQ in the Cloudflare dashboard after failures; messages there require investigation and a deliberate replay, not blind automatic replay.
7. Verify test bot messages and queue retries. Do not configure production Telegram bot.

## Backend contract — required before deployment

The isolated Node bot must expose `POST /telegram/webhook` and:
- accept only JSON with a valid non-negative safe integer `update_id`;
- compare `X-AUTOFLIP-Worker-Secret` to `BACKEND_WEBHOOK_SECRET` in constant time;
- persistently deduplicate `update_id` values in the isolated PostgreSQL database;
- acknowledge only after successful processing, and return a retryable non-2xx response if processing failed;
- reject requests over a small body-size limit;
- never accept public requests without the shared secret.

The current bot's `processUpdate` catches handler errors internally and the current startup always starts polling. Those behaviours must be safely refactored before enabling webhook mode. A naive webhook switch could lose or duplicate game actions.

## Free-tier guardrails (verify in the Cloudflare dashboard before setup)

Cloudflare Workers Free currently documents 100,000 Worker requests/day and 10 ms CPU time per invocation. Queues Free includes 10,000 queue operations/day; ordinary delivery uses approximately three operations per update (write, read, delete), so budget roughly 3,333 updates/day before retries. Free queue retention is 24 hours. Limits may change; check the current dashboard and docs.

## Status

Scaffold only. Not deployed. Not connected to any bot token. Does not touch production. Failed messages are configured to land in a dedicated DLQ after the retry limit.
