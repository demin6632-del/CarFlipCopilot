"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const {
  validateUpdateId,
  claimUpdateInTransaction,
  enqueueTelegramMessageInTransaction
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
