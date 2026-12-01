"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const {
  ensureAccountLinkSchema,
  createLinkChallenge,
  consumeLinkChallenge,
  hashLinkCode
} = require("./telegram-account-link");

function mockPool(handler) {
  const calls = [];
  const client = {
    async query(sql, params = []) {
      calls.push({ sql: String(sql).replace(/\\s+/g, " ").trim(), params });
      return handler ? handler(sql, params, calls) || { rowCount: 0, rows: [] } : { rowCount: 0, rows: [] };
    },
    release() { calls.push({ sql: "RELEASE", params: [] }); }
  };
  return {
    calls,
    async query(sql, params = []) {
      calls.push({ sql: String(sql).replace(/\\s+/g, " ").trim(), params });
      return { rowCount: 0, rows: [] };
    },
    async connect() { return client; }
  };
}

test("schema setup creates only the two isolated mapping tables and lookup index", async () => {
  const pool = mockPool();
  await ensureAccountLinkSchema(pool);
  assert.equal(pool.calls.length, 3);
  assert.match(pool.calls[0].sql, /autonomous_telegram_account_links/);
  assert.match(pool.calls[1].sql, /autonomous_telegram_link_challenges/);
  assert.match(pool.calls[2].sql, /autonomous_telegram_link_challenges_user_created_idx/);
});

test("challenge creation stores only a hash and returns a high-entropy one-time code", async () => {
  const pool = mockPool();
  const result = await createLinkChallenge(pool, 123456789);
  assert.equal(result.ok, true);
  assert.match(result.code, /^[A-Za-z0-9_-]{32,64}$/);
  assert.equal(result.expiresInSeconds, 300);
  const insert = pool.calls.find((call) => call.sql.startsWith("INSERT INTO autonomous_telegram_link_challenges"));
  assert.ok(insert);
  assert.deepEqual(insert.params[2], hashLinkCode(result.code));
  assert.notEqual(insert.params[2].toString("utf8"), result.code);
  assert.ok(pool.calls.some((call) => call.sql.includes("pg_advisory_xact_lock")));
  assert.ok(pool.calls.some((call) => call.sql === "COMMIT"));
});

test("challenge issuance rejects invalid Telegram IDs and enforces a cooldown", async () => {
  const invalid = await createLinkChallenge(mockPool(), 0);
  assert.deepEqual(invalid, { ok: false, reason: "INVALID_TELEGRAM_USER" });
  const pool = mockPool((sql) => String(sql).includes("SELECT 1 FROM autonomous_telegram_link_challenges")
    ? { rowCount: 1, rows: [{}] } : undefined);
  const limited = await createLinkChallenge(pool, 123);
  assert.deepEqual(limited, { ok: false, reason: "RATE_LIMITED" });
  assert.ok(pool.calls.some((call) => call.sql === "ROLLBACK"));
});

test("challenge cannot be consumed outside a private chat or with invalid identifiers/code", async () => {
  const pool = mockPool();
  assert.equal((await consumeLinkChallenge(pool, {
    code: "A".repeat(32), telegramUserId: 123, privateChatId: 123, chatType: "group"
  })).reason, "PRIVATE_CHAT_REQUIRED");
  assert.equal((await consumeLinkChallenge(pool, {
    code: "A".repeat(32), telegramUserId: 0, privateChatId: 123, chatType: "private"
  })).reason, "INVALID_TELEGRAM_ID");
  assert.equal((await consumeLinkChallenge(pool, {
    code: "short", telegramUserId: 123, privateChatId: 123, chatType: "private"
  })).reason, "INVALID_CODE");
  assert.equal(pool.calls.length, 0);
});

test("challenge consumption binds only the signed-up Telegram user and commits atomically", async () => {
  const pool = mockPool((sql) => {
    const query = String(sql);
    if (query.includes("SELECT id, telegram_user_id")) {
      return { rowCount: 1, rows: [{ id: "challenge-1", telegram_user_id: "123456789" }] };
    }
    return undefined;
  });
  const result = await consumeLinkChallenge(pool, {
    code: "A".repeat(32), telegramUserId: 123456789, privateChatId: 987654321, chatType: "private"
  });
  assert.deepEqual(result, { ok: true });
  assert.ok(pool.calls.some((call) => call.sql.startsWith("INSERT INTO autonomous_telegram_account_links")));
  assert.ok(pool.calls.some((call) => call.sql.startsWith("UPDATE autonomous_telegram_link_challenges SET used_at")));
  assert.ok(pool.calls.some((call) => call.sql === "COMMIT"));
  assert.equal(pool.calls.some((call) => call.sql === "RELEASE"), true);
});

test("a challenge issued to a different Telegram user is rejected without creating a mapping", async () => {
  const pool = mockPool((sql) => String(sql).includes("SELECT id, telegram_user_id")
    ? { rowCount: 1, rows: [{ id: "challenge-2", telegram_user_id: "111" }] } : undefined);
  const result = await consumeLinkChallenge(pool, {
    code: "B".repeat(32), telegramUserId: 222, privateChatId: 333, chatType: "private"
  });
  assert.deepEqual(result, { ok: false, reason: "TELEGRAM_USER_MISMATCH" });
  assert.ok(pool.calls.some((call) => call.sql === "ROLLBACK"));
  assert.equal(pool.calls.some((call) => call.sql.startsWith("INSERT INTO autonomous_telegram_account_links")), false);
});

test("used, expired or unknown challenges cannot create account mappings", async () => {
  const pool = mockPool();
  const result = await consumeLinkChallenge(pool, {
    code: "C".repeat(32), telegramUserId: 123, privateChatId: 456, chatType: "private"
  });
  assert.deepEqual(result, { ok: false, reason: "CODE_INVALID_OR_EXPIRED" });
  assert.ok(pool.calls.some((call) => call.sql === "ROLLBACK"));
});

test("existing mappings are never silently overwritten", async () => {
  const pool = mockPool((sql) => {
    const query = String(sql);
    if (query.includes("SELECT id, telegram_user_id")) {
      return { rowCount: 1, rows: [{ id: "challenge-3", telegram_user_id: "123" }] };
    }
    if (query.includes("SELECT telegram_user_id, private_chat_id")) {
      return { rowCount: 1, rows: [{ telegram_user_id: "123", private_chat_id: "456" }] };
    }
    return undefined;
  });
  const result = await consumeLinkChallenge(pool, {
    code: "D".repeat(32), telegramUserId: 123, privateChatId: 456, chatType: "private"
  });
  assert.deepEqual(result, { ok: false, reason: "ACCOUNT_ALREADY_LINKED" });
  assert.ok(pool.calls.some((call) => call.sql === "ROLLBACK"));
  assert.equal(pool.calls.some((call) => call.sql.startsWith("INSERT INTO autonomous_telegram_account_links")), false);
});
