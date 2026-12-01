"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const {
  ensureAccountLinkSchema,
  createLinkChallenge,
  consumeLinkChallenge,
  hashLinkCode
} = require("./telegram-account-link");

const connectionString = process.env.AUTOFLIP_TEST_DATABASE_URL;

test("PostgreSQL account-link integration: expiry, cooldown, rollback and concurrency", {
  skip: !connectionString ? "Set AUTOFLIP_TEST_DATABASE_URL to a disposable PostgreSQL database" : false,
  timeout: 30000
}, async () => {
  const { Pool } = require("pg");
  const admin = new Pool({ connectionString, max: 2, connectionTimeoutMillis: 5000 });
  const schema = "autoflip_it_" + crypto.randomBytes(6).toString("hex");
  let pool;
  try {
    await admin.query('CREATE SCHEMA "' + schema + '"');
    pool = new Pool({
      connectionString,
      max: 6,
      connectionTimeoutMillis: 5000,
      options: "-c search_path=" + schema
    });
    await ensureAccountLinkSchema(pool);

    const valid = await createLinkChallenge(pool, 710001);
    assert.equal(valid.ok, true);

    const mismatch = await consumeLinkChallenge(pool, {
      code: valid.code, telegramUserId: 710002, privateChatId: 810001, chatType: "private"
    });
    assert.deepEqual(mismatch, { ok: false, reason: "TELEGRAM_USER_MISMATCH" });

    const linked = await consumeLinkChallenge(pool, {
      code: valid.code, telegramUserId: 710001, privateChatId: 810001, chatType: "private"
    });
    assert.deepEqual(linked, { ok: true });

    const reused = await consumeLinkChallenge(pool, {
      code: valid.code, telegramUserId: 710001, privateChatId: 810001, chatType: "private"
    });
    assert.deepEqual(reused, { ok: false, reason: "CODE_INVALID_OR_EXPIRED" });

    const limited = await createLinkChallenge(pool, 710001);
    assert.deepEqual(limited, { ok: false, reason: "RATE_LIMITED" });

    const rollbackChallenge = await createLinkChallenge(pool, 710003);
    assert.equal(rollbackChallenge.ok, true);
    await pool.query(
      "INSERT INTO autonomous_telegram_account_links(telegram_user_id,private_chat_id) VALUES($1,$2)",
      ["710004", "810003"]
    );
    const collision = await consumeLinkChallenge(pool, {
      code: rollbackChallenge.code, telegramUserId: 710003, privateChatId: 810003, chatType: "private"
    });
    assert.deepEqual(collision, { ok: false, reason: "ACCOUNT_ALREADY_LINKED" });
    const stillUnused = await pool.query(
      "SELECT used_at FROM autonomous_telegram_link_challenges WHERE token_hash=$1",
      [hashLinkCode(rollbackChallenge.code)]
    );
    assert.equal(stillUnused.rows[0].used_at, null);
    await pool.query("DELETE FROM autonomous_telegram_account_links WHERE telegram_user_id=$1", ["710004"]);
    const afterRollback = await consumeLinkChallenge(pool, {
      code: rollbackChallenge.code, telegramUserId: 710003, privateChatId: 810003, chatType: "private"
    });
    assert.deepEqual(afterRollback, { ok: true });

    const expired = await createLinkChallenge(pool, 710005);
    assert.equal(expired.ok, true);
    await pool.query(
      "UPDATE autonomous_telegram_link_challenges SET expires_at=now()-interval '1 second' WHERE token_hash=$1",
      [hashLinkCode(expired.code)]
    );
    const expiredResult = await consumeLinkChallenge(pool, {
      code: expired.code, telegramUserId: 710005, privateChatId: 810005, chatType: "private"
    });
    assert.deepEqual(expiredResult, { ok: false, reason: "CODE_INVALID_OR_EXPIRED" });

    const concurrent = await createLinkChallenge(pool, 710006);
    assert.equal(concurrent.ok, true);
    const outcomes = await Promise.all([
      consumeLinkChallenge(pool, { code: concurrent.code, telegramUserId: 710006, privateChatId: 810006, chatType: "private" }),
      consumeLinkChallenge(pool, { code: concurrent.code, telegramUserId: 710006, privateChatId: 810006, chatType: "private" })
    ]);
    assert.equal(outcomes.filter((result) => result.ok).length, 1);
    assert.equal(outcomes.filter((result) => !result.ok && result.reason === "CODE_INVALID_OR_EXPIRED").length, 1);
  } finally {
    if (pool) await pool.end();
    await admin.query('DROP SCHEMA IF EXISTS "' + schema + '" CASCADE').catch(() => {});
    await admin.end();
  }
});
