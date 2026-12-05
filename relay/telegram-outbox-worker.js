"use strict";

const {
  claimTelegramOutboxBatch,
  markTelegramOutboxSent,
  markTelegramOutboxFailed
} = require("./telegram-update-store");

function retryDelaySeconds(attempts) {
  const count = Math.max(1, Number(attempts) || 1);
  return Math.min(86400, 15 * (2 ** Math.min(count - 1, 13)));
}

function normalizeOutboxPayload(payload) {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw new TypeError("Outbox payload must be an object");
  }
  if (typeof payload.text !== "string" || !payload.text.trim()) {
    throw new TypeError("Outbox payload.text must be a non-empty string");
  }
  const extra = payload.extra == null ? {} : payload.extra;
  if (!extra || typeof extra !== "object" || Array.isArray(extra)) {
    throw new TypeError("Outbox payload.extra must be an object");
  }
  // Outbox payloads are intentionally limited to sendMessage-compatible fields.
  const allowed = new Set(["reply_markup", "parse_mode", "disable_web_page_preview", "disable_notification", "protect_content", "photo_url"]);
  for (const key of Object.keys(extra)) {
    if (!allowed.has(key)) throw new TypeError("Unsupported Telegram outbox option: " + key);
  }
  if (extra.photo_url != null) {
    if (typeof extra.photo_url !== "string" || extra.photo_url.length > 2048) {
      throw new TypeError("Outbox photo_url must be a short HTTPS URL");
    }
    let photoUrl;
    try { photoUrl = new URL(extra.photo_url); }
    catch { throw new TypeError("Outbox photo_url must be a valid HTTPS URL"); }
    if (photoUrl.protocol !== "https:" || !photoUrl.hostname) {
      throw new TypeError("Outbox photo_url must use HTTPS");
    }
  }
  return { text: payload.text, extra };
}

async function deliverOutboxBatch({
  pool, botKey, sendTelegram, limit = 10, leaseSeconds = 120,
  onError = () => {}
}) {
  if (!pool || typeof pool.query !== "function") throw new TypeError("pool is required");
  if (typeof sendTelegram !== "function") throw new TypeError("sendTelegram is required");
  const rows = await claimTelegramOutboxBatch(pool, { botKey, limit, leaseSeconds });
  let sent = 0, failed = 0;
  for (const row of rows) {
    try {
      const payload = normalizeOutboxPayload(row.payload);
      await sendTelegram(row.chat_id, payload.text, payload.extra);
      const marked = await markTelegramOutboxSent(pool, { id: row.id });
      if (marked) sent++;
    } catch (error) {
      failed++;
      try {
        await markTelegramOutboxFailed(pool, {
          id: row.id,
          error,
          retryAfterSeconds: retryDelaySeconds(row.attempts)
        });
      } catch (markError) {
        onError(markError, row);
      }
      onError(error, row);
    }
  }
  return { claimed: rows.length, sent, failed };
}

function startTelegramOutboxWorker(options) {
  const intervalMs = options?.intervalMs ?? 3000;
  if (!Number.isInteger(intervalMs) || intervalMs < 500 || intervalMs > 60000) {
    throw new RangeError("intervalMs must be 500..60000");
  }
  let stopped = false, running = false, timer = null;
  const tick = async () => {
    if (stopped || running) return;
    running = true;
    try {
      await deliverOutboxBatch(options);
    } catch (error) {
      options?.onError?.(error, null);
    } finally {
      running = false;
      if (!stopped) timer = setTimeout(tick, intervalMs);
    }
  };
  timer = setTimeout(tick, 0);
  return () => {
    stopped = true;
    if (timer) clearTimeout(timer);
  };
}

module.exports = { retryDelaySeconds, normalizeOutboxPayload, deliverOutboxBatch, startTelegramOutboxWorker };
