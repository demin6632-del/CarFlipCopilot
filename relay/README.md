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
- The website is opened inside Telegram. This is navigation only: it does not yet authenticate the player or expose game data.
- Never put `TELEGRAM_BOT_TOKEN`, `COPILOT_TOKEN`, or database credentials in the website frontend.
