"use strict";

// Transaction-scoped primitives for Telegram webhook processing.
// IMPORTANT: callers MUST pass the same pg client/transaction that performs
// the game mutation. This module deliberately does not open or commit a tx.

function validateUpdateId(updateId) {
  if (
    (typeof updateId !== "number" && typeof updateId !== "string") ||
    (typeof updateId === "string" && !/^(0|[1-9]\d*)$/.test(updateId))
  ) {
    throw new TypeError("Telegram update_id must be a non-negative safe integer");
  }
  const id = Number(updateId);
  if (!Number.isSafeInteger(id) || id < 0) {
    throw new TypeError("Telegram update_id must be a non-negative safe integer");
  }
  return id;
}

async function ensureTelegramDeliverySchema(pool) {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS telegram_update_journal (
      bot_key text NOT NULL,
      update_id bigint NOT NULL,
      chat_id text,
      update_kind text NOT NULL,
      committed_at timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY (bot_key, update_id)
    );
    CREATE TABLE IF NOT EXISTS telegram_outbox (
      id bigserial PRIMARY KEY,
      bot_key text NOT NULL,
      update_id bigint NOT NULL,
      message_key text NOT NULL,
      chat_id text NOT NULL,
      payload jsonb NOT NULL,
      status text NOT NULL DEFAULT 'pending'
        CHECK (status IN ('pending','sending','sent','failed')),
      attempts integer NOT NULL DEFAULT 0,
      next_attempt_at timestamptz NOT NULL DEFAULT now(),
      created_at timestamptz NOT NULL DEFAULT now(),
      sent_at timestamptz,
      UNIQUE (bot_key, update_id, message_key)
    );
    ALTER TABLE telegram_outbox ADD COLUMN IF NOT EXISTS locked_at timestamptz;
    ALTER TABLE telegram_outbox ADD COLUMN IF NOT EXISTS last_error text;
    CREATE INDEX IF NOT EXISTS telegram_outbox_pending_idx
      ON telegram_outbox(next_attempt_at, id) WHERE status IN ('pending','failed');
    CREATE INDEX IF NOT EXISTS telegram_outbox_lease_idx
      ON telegram_outbox(locked_at, id) WHERE status='sending';
  `);
}

// Returns true only for the transaction that inserted the journal row.
// The caller must commit this transaction together with the game mutation.
async function claimUpdateInTransaction(client, { botKey, updateId, chatId, updateKind }) {
  if (!botKey || typeof botKey !== "string") throw new TypeError("botKey is required");
  const id = validateUpdateId(updateId);
  const kind = String(updateKind || "unknown").slice(0, 64);
  const result = await client.query(
    `INSERT INTO telegram_update_journal(bot_key,update_id,chat_id,update_kind)
     VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING RETURNING update_id`,
    [botKey, String(id), chatId == null ? null : String(chatId), kind]
  );
  return result.rowCount === 1;
}

// Persist outbound effects in the same transaction as the command mutation.
// messageKey must be stable within one update (e.g. "result-0").
async function enqueueTelegramMessageInTransaction(client, {
  botKey, updateId, messageKey, chatId, payload
}) {
  const id = validateUpdateId(updateId);
  if (!botKey || !messageKey || chatId == null) {
    throw new TypeError("botKey, messageKey and chatId are required");
  }
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw new TypeError("Telegram outbox payload must be an object");
  }
  const serialized = JSON.stringify(payload);
  if (Buffer.byteLength(serialized, "utf8") > 16 * 1024) {
    throw new RangeError("Telegram outbox payload exceeds 16 KB");
  }
  const result = await client.query(
    `INSERT INTO telegram_outbox(bot_key,update_id,message_key,chat_id,payload)
     VALUES($1,$2,$3,$4,$5::jsonb) ON CONFLICT(bot_key,update_id,message_key) DO NOTHING
     RETURNING id`,
    [botKey, String(id), String(messageKey), String(chatId), serialized]
  );
  return result.rowCount === 1;
}


/**
 * Executes one update and stores its outgoing messages atomically.
 *
 * handler(client) must perform ALL game mutations using the supplied client
 * and return an array of { messageKey, chatId, payload } objects.
 * No Telegram network calls are allowed inside handler.
 *
 * The returned messages are merely committed outbox records; a separate
 * dispatcher must deliver them. The caller must only acknowledge the
 * Cloudflare Queue message after this function resolves.
 */
async function processUpdateTransaction(pool, {
  botKey, updateId, chatId, updateKind
}, handler) {
  if (typeof handler !== "function") throw new TypeError("handler is required");
  const client = await pool.connect();
  let committed = false;
  try {
    await client.query("BEGIN");
    const claimed = await claimUpdateInTransaction(client, {
      botKey, updateId, chatId, updateKind
    });
    if (!claimed) {
      await client.query("ROLLBACK");
      return { duplicate: true, messagesQueued: 0 };
    }

    const messages = await handler(client);
    if (messages != null && !Array.isArray(messages)) {
      throw new TypeError("handler must return an array of outbox messages");
    }
    for (let i = 0; i < (messages || []).length; i++) {
      const message = messages[i];
      await enqueueTelegramMessageInTransaction(client, {
        botKey,
        updateId,
        messageKey: message.messageKey || `result-${i}`,
        chatId: message.chatId == null ? chatId : message.chatId,
        payload: message.payload
      });
    }
    await client.query("COMMIT");
    committed = true;
    return { duplicate: false, messagesQueued: (messages || []).length };
  } catch (error) {
    if (!committed) await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}


// Atomically leases due messages to one sender. Expired "sending" leases are
// reclaimed after a process crash; this is at-least-once delivery, not exactly-once.
async function claimTelegramOutboxBatch(pool, { botKey, limit = 20, leaseSeconds = 120 } = {}) {
  if (!botKey || typeof botKey !== "string") throw new TypeError("botKey is required");
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new RangeError("limit must be 1..100");
  if (!Number.isInteger(leaseSeconds) || leaseSeconds < 10 || leaseSeconds > 3600) {
    throw new RangeError("leaseSeconds must be 10..3600");
  }
  const result = await pool.query(
    `WITH candidates AS (
       SELECT id FROM telegram_outbox
       WHERE bot_key=$1 AND (
         (status IN ('pending','failed') AND next_attempt_at <= now()) OR
         (status='sending' AND locked_at < now() - ($3::int * interval '1 second'))
       )
       ORDER BY next_attempt_at, id
       FOR UPDATE SKIP LOCKED
       LIMIT $2
     )
     UPDATE telegram_outbox AS outbox
     SET status='sending', locked_at=now(), attempts=attempts+1
     FROM candidates
     WHERE outbox.id=candidates.id
     RETURNING outbox.id, outbox.bot_key, outbox.update_id, outbox.message_key,
               outbox.chat_id, outbox.payload, outbox.attempts`,
    [botKey, limit, leaseSeconds]
  );
  return result.rows || [];
}

async function markTelegramOutboxSent(pool, { id }) {
  if (!Number.isSafeInteger(Number(id)) || Number(id) <= 0) throw new TypeError("valid outbox id is required");
  const result = await pool.query(
    `UPDATE telegram_outbox
     SET status='sent', sent_at=now(), locked_at=NULL, last_error=NULL
     WHERE id=$1 AND status='sending'`,
    [id]
  );
  return result.rowCount === 1;
}

async function markTelegramOutboxFailed(pool, { id, error, retryAfterSeconds = 30 }) {
  if (!Number.isSafeInteger(Number(id)) || Number(id) <= 0) throw new TypeError("valid outbox id is required");
  if (!Number.isInteger(retryAfterSeconds) || retryAfterSeconds < 1 || retryAfterSeconds > 86400) {
    throw new RangeError("retryAfterSeconds must be 1..86400");
  }
  const message = String(error?.message || error || "delivery failed").slice(0, 1000);
  const result = await pool.query(
    `UPDATE telegram_outbox
     SET status='failed', next_attempt_at=now() + ($2::int * interval '1 second'),
         locked_at=NULL, last_error=$3
     WHERE id=$1 AND status='sending'`,
    [id, retryAfterSeconds, message]
  );
  return result.rowCount === 1;
}

module.exports = {
  validateUpdateId,
  ensureTelegramDeliverySchema,
  claimUpdateInTransaction,
  enqueueTelegramMessageInTransaction,
  processUpdateTransaction,
  claimTelegramOutboxBatch,
  markTelegramOutboxSent,
  markTelegramOutboxFailed
};
