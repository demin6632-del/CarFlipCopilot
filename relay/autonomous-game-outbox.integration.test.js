"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const { randomUUID } = require("node:crypto");
const { Pool } = require("pg");
const game = require("./autonomous-game");

const connectionString = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL;

test("marketplace selection commits its player prompt to the outbox with game state", async (t) => {
  if (!connectionString) {
    t.skip("TEST_DATABASE_URL or DATABASE_URL is required");
    return;
  }

  const previousOutboxFlag = process.env.TELEGRAM_OUTBOX_WORKER_ENABLED;
  process.env.TELEGRAM_OUTBOX_WORKER_ENABLED = "true";
  const pool = new Pool({ connectionString });
  const chatId = "outbox-marketplace-" + randomUUID();
  const botKey = "test-bot-" + randomUUID();
  const updateId = 987654321;
  const callbackId = "callback-" + randomUUID();
  const sent = [];

  try {
    await game.init();
    const state = await game.load(chatId, "Outbox Integration");
    const car = state.market.shift();
    assert.ok(car, "seeded market car must exist");
    state.garage.push(car);
    await game.save(chatId, state);

    await game.handleCallback(
      chatId,
      "ag:pmarket_vehicle:" + car.id,
      "Outbox Integration",
      async (...args) => { sent.push(args); },
      async () => {},
      callbackId,
      { botKey, updateId, updateKind: "callback_query" }
    );

    const player = await game.load(chatId, "Outbox Integration");
    assert.equal(player.pendingMarketplaceListing?.vehicleId, String(car.id));
    assert.equal(sent.length, 0, "queued prompt must not also be sent directly");

    const result = await pool.query(
      "SELECT chat_id,payload,status FROM telegram_outbox WHERE bot_key=$1 AND update_id=$2",
      [botKey, String(updateId)]
    );
    assert.equal(result.rowCount, 1, "one transactional outbox message must exist");
    assert.equal(result.rows[0].chat_id, String(chatId));
    assert.equal(result.rows[0].status, "pending");
    assert.match(result.rows[0].payload.text, /УКАЖИ ЦЕНУ/);
    assert.match(result.rows[0].payload.text, new RegExp(car.model.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
    assert.equal(
      result.rows[0].payload.extra?.reply_markup?.inline_keyboard?.[0]?.[0]?.callback_data,
      "ag:pmarket_cancel_pending"
    );

    await game.handleCallback(
      chatId,
      "ag:pmarket_cancel_pending",
      "Outbox Integration",
      async (...args) => { sent.push(args); },
      async () => {},
      "callback-" + randomUUID(),
      { botKey, updateId: updateId + 1, updateKind: "callback_query" }
    );

    const cancelled = await game.load(chatId, "Outbox Integration");
    assert.equal(cancelled.pendingMarketplaceListing, null);
    assert.equal(sent.length, 0, "queued cancellation confirmation must not also be sent directly");

    const cancelResult = await pool.query(
      "SELECT chat_id,payload,status FROM telegram_outbox WHERE bot_key=$1 AND update_id=$2",
      [botKey, String(updateId + 1)]
    );
    assert.equal(cancelResult.rowCount, 1, "cancellation confirmation must be queued in its transaction");
    assert.equal(cancelResult.rows[0].chat_id, String(chatId));
    assert.equal(cancelResult.rows[0].status, "pending");
    assert.equal(cancelResult.rows[0].payload.text, "Выставление отменено.");
    assert.equal(
      cancelResult.rows[0].payload.extra?.reply_markup?.inline_keyboard?.[0]?.[0]?.callback_data,
      "ag:pmarket:0"
    );

    const negotiationState = await game.load(chatId, "Outbox Integration");
    const negotiationCar = negotiationState.market[0];
    assert.ok(negotiationCar, "a market vehicle must remain for the negotiation test");
    negotiationState.pendingPurchase = {
      carId: negotiationCar.id,
      awaitingOffer: true,
      result: "counter"
    };
    await game.save(chatId, negotiationState);

    await game.handleText(
      chatId,
      "1",
      "Outbox Integration",
      async (...args) => { sent.push(args); },
      { botKey, updateId: updateId + 2, updateKind: "message" }
    );

    const negotiated = await game.load(chatId, "Outbox Integration");
    assert.equal(negotiated.pendingPurchase?.carId, negotiationCar.id);
    assert.equal(negotiated.pendingPurchase?.result, "counter");
    assert.equal(sent.length, 0, "queued negotiation response must not also be sent directly");

    const negotiationResult = await pool.query(
      "SELECT chat_id,payload,status FROM telegram_outbox WHERE bot_key=$1 AND update_id=$2",
      [botKey, String(updateId + 2)]
    );
    assert.equal(negotiationResult.rowCount, 1, "negotiation response must be queued in its transaction");
    assert.equal(negotiationResult.rows[0].chat_id, String(chatId));
    assert.equal(negotiationResult.rows[0].status, "pending");
    assert.match(negotiationResult.rows[0].payload.text, /ТОРГ С ПРОДАВЦОМ/);
    assert.equal(
      negotiationResult.rows[0].payload.extra?.reply_markup?.inline_keyboard?.[0]?.[0]?.callback_data,
      "ag:buy:" + negotiationCar.id
    );
  } finally {
    await pool.query("DELETE FROM telegram_outbox WHERE bot_key=$1", [botKey]).catch(() => {});
    await pool.query("DELETE FROM telegram_update_journal WHERE bot_key=$1", [botKey]).catch(() => {});
    await pool.end();
    if (previousOutboxFlag === undefined) delete process.env.TELEGRAM_OUTBOX_WORKER_ENABLED;
    else process.env.TELEGRAM_OUTBOX_WORKER_ENABLED = previousOutboxFlag;
  }
});
