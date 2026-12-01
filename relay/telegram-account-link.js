"use strict";

const crypto = require("node:crypto");

const CHALLENGE_TTL_SECONDS = 5 * 60;
const ISSUE_COOLDOWN_SECONDS = 60;
const CODE_PATTERN = /^[A-Za-z0-9_-]{32,64}$/;

function hashLinkCode(code) {
  return crypto.createHash("sha256").update(code, "utf8").digest();
}

function validTelegramId(value) {
  return Number.isSafeInteger(value) && value > 0;
}

async function ensureAccountLinkSchema(pool) {
  if (!pool || typeof pool.query !== "function") throw new TypeError("A PostgreSQL pool is required");
  await pool.query(`
    CREATE TABLE IF NOT EXISTS autonomous_telegram_account_links (
      telegram_user_id BIGINT PRIMARY KEY,
      private_chat_id BIGINT NOT NULL UNIQUE,
      linked_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS autonomous_telegram_link_challenges (
      id UUID PRIMARY KEY,
      telegram_user_id BIGINT NOT NULL,
      token_hash BYTEA NOT NULL UNIQUE,
      expires_at TIMESTAMPTZ NOT NULL,
      used_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `);
  await pool.query(`
    CREATE INDEX IF NOT EXISTS autonomous_telegram_link_challenges_user_created_idx
    ON autonomous_telegram_link_challenges (telegram_user_id, created_at DESC)
  `);
}

async function createLinkChallenge(pool, telegramUserId, options = {}) {
  if (!validTelegramId(telegramUserId)) return { ok: false, reason: "INVALID_TELEGRAM_USER" };
  await ensureAccountLinkSchema(pool);
  const ttlSeconds = Number.isInteger(options.ttlSeconds) && options.ttlSeconds >= 60 && options.ttlSeconds <= 600
    ? options.ttlSeconds : CHALLENGE_TTL_SECONDS;
  const code = crypto.randomBytes(24).toString("base64url");
  const id = crypto.randomUUID();
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", ["autoflip-link:" + telegramUserId]);
    const recent = await client.query(
      "SELECT 1 FROM autonomous_telegram_link_challenges WHERE telegram_user_id=$1 AND created_at > now() - ($2 * interval '1 second') LIMIT 1",
      [String(telegramUserId), ISSUE_COOLDOWN_SECONDS]
    );
    if (recent.rowCount) {
      await client.query("ROLLBACK");
      return { ok: false, reason: "RATE_LIMITED" };
    }
    await client.query(
      "DELETE FROM autonomous_telegram_link_challenges WHERE expires_at < now() OR used_at IS NOT NULL"
    );
    await client.query(
      "INSERT INTO autonomous_telegram_link_challenges(id,telegram_user_id,token_hash,expires_at) VALUES($1,$2,$3,now()+($4 * interval '1 second'))",
      [id, String(telegramUserId), hashLinkCode(code), ttlSeconds]
    );
    await client.query("COMMIT");
    return { ok: true, code, expiresInSeconds: ttlSeconds };
  } catch (error) {
    try { await client.query("ROLLBACK"); } catch {}
    throw error;
  } finally {
    client.release();
  }
}

async function consumeLinkChallenge(pool, { code, telegramUserId, privateChatId, chatType }) {
  if (chatType !== "private") return { ok: false, reason: "PRIVATE_CHAT_REQUIRED" };
  if (!validTelegramId(telegramUserId) || !validTelegramId(privateChatId)) {
    return { ok: false, reason: "INVALID_TELEGRAM_ID" };
  }
  if (typeof code !== "string" || !CODE_PATTERN.test(code)) {
    return { ok: false, reason: "INVALID_CODE" };
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const challenge = await client.query(
      "SELECT id, telegram_user_id FROM autonomous_telegram_link_challenges WHERE token_hash=$1 AND used_at IS NULL AND expires_at > now() FOR UPDATE",
      [hashLinkCode(code)]
    );
    if (!challenge.rowCount) {
      await client.query("ROLLBACK");
      return { ok: false, reason: "CODE_INVALID_OR_EXPIRED" };
    }
    if (String(challenge.rows[0].telegram_user_id) !== String(telegramUserId)) {
      await client.query("ROLLBACK");
      return { ok: false, reason: "TELEGRAM_USER_MISMATCH" };
    }

    const existing = await client.query(
      "SELECT telegram_user_id, private_chat_id FROM autonomous_telegram_account_links WHERE telegram_user_id=$1 OR private_chat_id=$2 FOR UPDATE",
      [String(telegramUserId), String(privateChatId)]
    );
    if (existing.rowCount) {
      await client.query("ROLLBACK");
      return { ok: false, reason: "ACCOUNT_ALREADY_LINKED" };
    }

    await client.query(
      "INSERT INTO autonomous_telegram_account_links(telegram_user_id,private_chat_id) VALUES($1,$2)",
      [String(telegramUserId), String(privateChatId)]
    );
    await client.query(
      "UPDATE autonomous_telegram_link_challenges SET used_at=now() WHERE id=$1 AND used_at IS NULL",
      [challenge.rows[0].id]
    );
    await client.query("COMMIT");
    return { ok: true };
  } catch (error) {
    try { await client.query("ROLLBACK"); } catch {}
    if (error?.code === "23505") return { ok: false, reason: "ACCOUNT_ALREADY_LINKED" };
    throw error;
  } finally {
    client.release();
  }
}

module.exports = {
  CHALLENGE_TTL_SECONDS,
  ISSUE_COOLDOWN_SECONDS,
  hashLinkCode,
  ensureAccountLinkSchema,
  createLinkChallenge,
  consumeLinkChallenge
};
