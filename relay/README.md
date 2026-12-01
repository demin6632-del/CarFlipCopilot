# CarFlip Copilot Live Relay

The Android app connects to `wss://YOUR-HOST/ws` with `Authorization: Bearer <COPILOT_TOKEN>`.

- `GET /health`
- `GET /state`
- WebSocket `/ws`
- Android -> relay: state, OCR and on-demand JPEG frames
- Relay -> Android: {"type":"command","command":"..."}
- Set `COPILOT_TOKEN` in the hosting environment.

This is a relay only. It does not expose the phone directly to the Internet.


## AUTOFLIP website entry

Set `AUTOFLIP_WEB_URL` to the published HTTPS website URL in the Telegram bot service environment.

- The bot adds a `🌐 Сайт AUTOFLIP` Web App button to the `/start` keyboard only when this variable is a valid HTTPS URL.
- `/site` sends the same Web App launch button.
- If the variable is missing or invalid, the bot does not create a broken or insecure link.
- The website is opened inside Telegram Mini App. Once the separate Web API is deployed and `AUTOFLIP_WEB_URL` points to it, Telegram `initData` can authenticate the user and the API can expose the linked read-only profile and garage.
- Never put `TELEGRAM_BOT_TOKEN`, `COPILOT_TOKEN`, or database credentials in the website frontend.


## AUTOFLIP website + account API (separate service)

A dedicated entrypoint now serves the static website and its same-origin API together:

- Start command: `npm run start:web` (working directory: `relay`).
- Required environment: `DATABASE_URL` and `TELEGRAM_BOT_TOKEN`. Render's built-in `RENDER_EXTERNAL_HOSTNAME` is automatically added to the exact HTTPS origin allowlist. `AUTOFLIP_WEB_ALLOWED_ORIGINS` is optional and can contain comma-separated exact HTTPS origins or hostnames for additional custom domains.
- Do not use wildcard origins.
- `GET /` and website assets are served from the repository's `web/` directory.
- `POST /api/auth/telegram` verifies Telegram Mini App `initData`. If no account mapping exists, it issues a short-lived link challenge and returns the validated bot username/URL so the frontend links to the same configured bot; after the user sends `/link CODE` to the bot, the same endpoint can establish a session.
- `GET /api/me` reads the existing `autonomous_game_state` row through the confirmed private-chat mapping and returns a small player summary.
- `GET /api/garage` returns an allowlisted read-only list of owned vehicles (model, year, plate, mileage, purchase/market prices, condition, damage, repair cost, and whether listed). Hidden defects, risk internals, target sale price, chat IDs, and raw JSONB are never returned. Neither endpoint calls game `load()` or mutates player state.
- Session IDs are random, stored as SHA-256 hashes, and sent only in Secure, HttpOnly, SameSite=Lax cookies. Sessions expire after seven days.
- Profile responses contain an allowlist DTO only (player summary and garage count), not the raw JSONB, chat IDs, ledger, or vehicle registry.
- This API must be deployed as its own Render web service. Do not replace the live Telegram bot's start command or attach this service to production until a separate preview database and deployment are approved.

The website and API are served from one origin to avoid cross-origin cookie requirements. The frontend only starts login inside Telegram Mini App. A successful account link is not proof that the site is deployed; it requires this separate API service and its environment configuration.
