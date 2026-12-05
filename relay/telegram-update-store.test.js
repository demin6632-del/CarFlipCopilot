"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const {
  validateUpdateId,
  claimUpdateInTransaction,
  enqueueTelegramMessageInTransaction,
  claimTelegramOutboxBatch,
  markTelegramOutboxSent,
  markTelegramOutboxFailed
} = require("./telegram-update-store");

test("validates Telegram update ids", () => {
  assert.equal(validateUpdateId(0), 0);
  assert.equal(validateUpdateId("42"), 42);
  assert.throws(() => validateUpdateId(-1), /non-negative/);
  assert.throws(() => validateUpdateId("1.5"), /non-negative/);
  assert.throws(() => validateUpdateId(Number.MAX_SAFE_INTEGER + 1), /non-negative/);
});

test("claims update only when unique journal insert succeeds", async () => {
  const calls = [];
  const client = { query: async (...args) => {
    calls.push(args);
    return { rowCount: calls.length === 1 ? 1 : 0 };
  }};
  assert.equal(await claimUpdateInTransaction(client, {
    botKey: "test-bot", updateId: 7, chatId: 100, updateKind: "message"
  }), true);
  assert.equal(await claimUpdateInTransaction(client, {
    botKey: "test-bot", updateId: 7, chatId: 100, updateKind: "message"
  }), false);
  assert.match(calls[0][0], /INSERT INTO telegram_update_journal/);
});

test("writes stable outbox messages and ignores duplicate keys", async () => {
  let n = 0;
  const client = { query: async (sql, params) => {
    n++;
    assert.match(sql, /INSERT INTO telegram_outbox/);
    assert.equal(params[0], "test-bot");
    assert.equal(params[1], "8");
    assert.equal(params[2], "result-0");
    return { rowCount: n === 1 ? 1 : 0 };
  }};
  const args = {
    botKey: "test-bot", updateId: 8, messageKey: "result-0",
    chatId: 100, payload: { text: "Готово" }
  };
  assert.equal(await enqueueTelegramMessageInTransaction(client, args), true);
  assert.equal(await enqueueTelegramMessageInTransaction(client, args), false);
});

test("rejects oversized or malformed outbox payloads", async () => {
  const client = { query: async () => { throw new Error("should not query"); } };
  await assert.rejects(() => enqueueTelegramMessageInTransaction(client, {
    botKey: "test-bot", updateId: 9, messageKey: "large",
    chatId: 100, payload: { text: "x".repeat(17000) }
  }), /16 KB/);
  await assert.rejects(() => enqueueTelegramMessageInTransaction(client, {
    botKey: "test-bot", updateId: 9, messageKey: "bad",
    chatId: 100, payload: []
  }), /must be an object/);
});


test("commits game handler and outbox in one transaction before returning", async () => {
  const events = [];
  const client = {
    query: async (sql, params) => {
      events.push(sql.trim());
      if (/INSERT INTO telegram_update_journal/.test(sql)) return { rowCount: 1 };
      if (/INSERT INTO telegram_outbox/.test(sql)) return { rowCount: 1 };
      return { rowCount: 1 };
    },
    release: () => events.push("RELEASE")
  };
  const pool = { connect: async () => client };
  const { processUpdateTransaction } = require("./telegram-update-store");
  const result = await processUpdateTransaction(pool, {
    botKey: "test-bot", updateId: 10, chatId: 200, updateKind: "message"
  }, async tx => {
    events.push("GAME_MUTATION");
    await tx.query("UPDATE autonomous_game_state SET state='{}'::jsonb WHERE chat_id=$1", ["200"]);
    return [{ messageKey: "result-0", payload: { text: "Успех" } }];
  });
  assert.deepEqual(result, { duplicate: false, messagesQueued: 1 });
  assert.ok(events.indexOf("BEGIN") < events.findIndex(event => event.startsWith("INSERT INTO telegram_update_journal(")));
  assert.ok(events.indexOf("GAME_MUTATION") < events.findIndex(event => event.startsWith("INSERT INTO telegram_outbox(")));
  assert.ok(events.indexOf("COMMIT") < events.indexOf("RELEASE"));
});

test("rolls back journal and game mutation when handler fails", async () => {
  const events = [];
  const client = {
    query: async sql => {
      events.push(sql.trim());
      if (/INSERT INTO telegram_update_journal/.test(sql)) return { rowCount: 1 };
      return { rowCount: 1 };
    },
    release: () => events.push("RELEASE")
  };
  const pool = { connect: async () => client };
  const { processUpdateTransaction } = require("./telegram-update-store");
  await assert.rejects(() => processUpdateTransaction(pool, {
    botKey: "test-bot", updateId: 11, chatId: 200, updateKind: "message"
  }, async () => { throw new Error("game mutation failed"); }), /game mutation failed/);
  assert.ok(events.includes("ROLLBACK"));
  assert.ok(!events.includes("COMMIT"));
});

test("duplicate update skips game handler and rolls back read transaction", async () => {
  const events = [];
  const client = {
    query: async sql => {
      events.push(sql.trim());
      if (/INSERT INTO telegram_update_journal/.test(sql)) return { rowCount: 0 };
      return { rowCount: 1 };
    },
    release: () => events.push("RELEASE")
  };
  const pool = { connect: async () => client };
  const { processUpdateTransaction } = require("./telegram-update-store");
  const result = await processUpdateTransaction(pool, {
    botKey: "test-bot", updateId: 12, chatId: 200, updateKind: "message"
  }, async () => { throw new Error("must not execute"); });
  assert.deepEqual(result, { duplicate: true, messagesQueued: 0 });
  assert.ok(events.includes("ROLLBACK"));
  assert.ok(!events.includes("COMMIT"));
});

test("rejects coercible but invalid update ids", () => {
  for (const value of [null, undefined, true, false, "", " ", "01", "1.0", "1e2", {}, []]) {
    assert.throws(() => validateUpdateId(value), /non-negative safe integer/);
  }
});


test("leases due outbox messages atomically and reclaims expired sends", async () => {
  let captured;
  const pool = { query: async (sql, params) => {
    captured = { sql, params };
    return { rows: [{ id: 21, chat_id: "100", payload: { text: "hello" }, attempts: 2 }] };
  }};
  const rows = await claimTelegramOutboxBatch(pool, { botKey: "test-bot", limit: 5, leaseSeconds: 90 });
  assert.equal(rows.length, 1);
  assert.match(captured.sql, /FOR UPDATE SKIP LOCKED/);
  assert.match(captured.sql, /status='sending'/);
  assert.match(captured.sql, /locked_at < now\(\)/);
  assert.deepEqual(captured.params, ["test-bot", 5, 90]);
});

test("validates outbox lease bounds before querying", async () => {
  const pool = { query: async () => { throw new Error("should not query"); } };
  await assert.rejects(() => claimTelegramOutboxBatch(pool, { botKey: "test-bot", limit: 0 }), /limit/);
  await assert.rejects(() => claimTelegramOutboxBatch(pool, { botKey: "test-bot", leaseSeconds: 1 }), /leaseSeconds/);
});

test("marks an outbox message sent and clears its lease", async () => {
  let captured;
  const pool = { query: async (sql, params) => {
    captured = { sql, params };
    return { rowCount: 1 };
  }};
  assert.equal(await markTelegramOutboxSent(pool, { id: 21 }), true);
  assert.match(captured.sql, /status='sent'/);
  assert.match(captured.sql, /locked_at=NULL/);
  assert.deepEqual(captured.params, [21]);
});

test("marks failed outbox message with bounded retry delay and error", async () => {
  let captured;
  const pool = { query: async (sql, params) => {
    captured = { sql, params };
    return { rowCount: 1 };
  }};
  assert.equal(await markTelegramOutboxFailed(pool, {
    id: 22, error: new Error("Telegram unavailable"), retryAfterSeconds: 45
  }), true);
  assert.match(captured.sql, /status='failed'/);
  assert.match(captured.sql, /next_attempt_at=now\(\)/);
  assert.deepEqual(captured.params, [22, 45, "Telegram unavailable"]);
  await assert.rejects(() => markTelegramOutboxFailed(pool, {
    id: 22, error: "bad", retryAfterSeconds: 0
  }), /retryAfterSeconds/);
});
