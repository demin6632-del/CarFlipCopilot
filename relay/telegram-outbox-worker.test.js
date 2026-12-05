"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const {
  retryDelaySeconds,
  normalizeOutboxPayload,
  deliverOutboxBatch
} = require("./telegram-outbox-worker");

function fakePool(rows) {
  const calls = [];
  return {
    calls,
    query: async (sql, params) => {
      calls.push({ sql, params });
      if (/WITH candidates AS/.test(sql)) return { rows };
      return { rowCount: 1 };
    }
  };
}

test("normalizes supported Telegram text and photo payloads", () => {
  assert.deepEqual(normalizeOutboxPayload({ text: "Hello" }), { text: "Hello", extra: {} });
  assert.deepEqual(normalizeOutboxPayload({
    text: "Hi", extra: { disable_notification: true }
  }), { text: "Hi", extra: { disable_notification: true } });
  assert.throws(() => normalizeOutboxPayload({ text: "" }), /non-empty/);
  assert.throws(() => normalizeOutboxPayload({ text: "x", extra: { chat_id: 1 } }), /Unsupported/);
});

test("accepts HTTPS car photos and rejects unsafe photo URLs", () => {
  const payload = {
    text: "🚘 Lada Vesta",
    extra: { photo_url: "https://images.example.test/vesta.jpg", disable_notification: true }
  };
  assert.deepEqual(normalizeOutboxPayload(payload), payload);
  assert.throws(() => normalizeOutboxPayload({
    text: "Car", extra: { photo_url: "http://images.example.test/vesta.jpg" }
  }), /HTTPS/);
  assert.throws(() => normalizeOutboxPayload({
    text: "Car", extra: { photo_url: "not-a-url" }
  }), /valid HTTPS/);
});

test("uses capped exponential retry delay", () => {
  assert.equal(retryDelaySeconds(1), 15);
  assert.equal(retryDelaySeconds(2), 30);
  assert.equal(retryDelaySeconds(3), 60);
  assert.equal(retryDelaySeconds(99), 86400);
});

test("delivers claimed messages and marks them sent", async () => {
  const pool = fakePool([{ id: 1, chat_id: "100", payload: { text: "Всё готово", extra: { disable_notification: true } }, attempts: 1 }]);
  const sent = [];
  const result = await deliverOutboxBatch({
    pool, botKey: "test-bot",
    sendTelegram: async (...args) => sent.push(args)
  });
  assert.deepEqual(result, { claimed: 1, sent: 1, failed: 0 });
  assert.deepEqual(sent, [["100", "Всё готово", { disable_notification: true }]]);
  assert.match(pool.calls.at(-1).sql, /status='sent'/);
});

test("delivers HTTPS photo payloads to the Telegram adapter", async () => {
  const extra = { photo_url: "https://images.example.test/car.jpg", reply_markup: { inline_keyboard: [] } };
  const pool = fakePool([{ id: 8, chat_id: "800", payload: { text: "🚘 Фото автомобиля", extra }, attempts: 1 }]);
  const sent = [];
  const result = await deliverOutboxBatch({
    pool, botKey: "test-bot",
    sendTelegram: async (...args) => sent.push(args)
  });
  assert.deepEqual(result, { claimed: 1, sent: 1, failed: 0 });
  assert.deepEqual(sent, [["800", "🚘 Фото автомобиля", extra]]);
});

test("schedules retry after Telegram send failure", async () => {
  const pool = fakePool([{ id: 2, chat_id: "200", payload: { text: "Try again" }, attempts: 3 }]);
  const errors = [];
  const result = await deliverOutboxBatch({
    pool, botKey: "test-bot",
    sendTelegram: async () => { throw new Error("Telegram unavailable"); },
    onError: error => errors.push(error.message)
  });
  assert.deepEqual(result, { claimed: 1, sent: 0, failed: 1 });
  const failureUpdate = pool.calls.at(-1);
  assert.match(failureUpdate.sql, /status='failed'/);
  assert.deepEqual(failureUpdate.params, [2, 60, "Telegram unavailable"]);
  assert.deepEqual(errors, ["Telegram unavailable"]);
});

test("does not call Telegram for malformed payload and records failure", async () => {
  const pool = fakePool([{ id: 3, chat_id: "300", payload: { method: "deleteMessage" }, attempts: 1 }]);
  let called = false;
  const result = await deliverOutboxBatch({
    pool, botKey: "test-bot",
    sendTelegram: async () => { called = true; }
  });
  assert.equal(called, false);
  assert.deepEqual(result, { claimed: 1, sent: 0, failed: 1 });
  assert.match(pool.calls.at(-1).params[2], /payload.text/);
});

test("rejects missing delivery dependencies", async () => {
  await assert.rejects(() => deliverOutboxBatch({ botKey: "test-bot", sendTelegram: async () => {} }), /pool/);
  await assert.rejects(() => deliverOutboxBatch({ pool: { query() {} }, botKey: "test-bot" }), /sendTelegram/);
});
