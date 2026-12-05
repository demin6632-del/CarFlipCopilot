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

    const listingState = await game.load(chatId, "Outbox Integration");
    listingState.pendingMarketplaceListing = { vehicleId: String(car.id), model: car.model };
    await game.save(chatId, listingState);

    await game.handleText(
      chatId,
      "850000",
      "Outbox Integration",
      async (...args) => { sent.push(args); },
      { botKey, updateId: updateId + 3, updateKind: "message" }
    );

    const listedState = await game.load(chatId, "Outbox Integration");
    assert.equal(listedState.pendingMarketplaceListing, null);
    assert.ok(listedState.garage.find(item => String(item.id) === String(car.id))?.marketplaceListingId);

    const listingRows = await pool.query(
      "SELECT id,asking_price,status FROM autonomous_marketplace_listings WHERE seller_chat_id=$1 AND vehicle_uid=$2::uuid",
      [String(chatId), String(car.vehicleUid)]
    );
    assert.equal(listingRows.rowCount, 1, "listing row must commit with player state");
    assert.equal(Number(listingRows.rows[0].asking_price), 850000);
    assert.equal(listingRows.rows[0].status, "active");

    const listingReply = await pool.query(
      "SELECT chat_id,payload,status FROM telegram_outbox WHERE bot_key=$1 AND update_id=$2",
      [botKey, String(updateId + 3)]
    );
    assert.equal(listingReply.rowCount, 1, "listing confirmation must be queued with the listing transaction");
    assert.equal(listingReply.rows[0].chat_id, String(chatId));
    assert.equal(listingReply.rows[0].status, "pending");
    assert.match(listingReply.rows[0].payload.text, /АВТОМОБИЛЬ ВЫСТАВЛЕН/);
    assert.match(listingReply.rows[0].payload.text, /850\s?000/);
    assert.equal(sent.length, 0, "queued listing confirmation must not also be sent directly");

    await game.handleCallback(
      chatId,
      "ag:pmarket_cancel:" + listingRows.rows[0].id,
      "Outbox Integration",
      async (...args) => { sent.push(args); },
      async () => {},
      "callback-" + randomUUID(),
      { botKey, updateId: updateId + 5, updateKind: "callback_query" }
    );

    const afterCancel = await game.load(chatId, "Outbox Integration");
    assert.equal(
      afterCancel.garage.find(item => String(item.id) === String(car.id))?.marketplaceListingId,
      undefined,
      "cancelled vehicle must be unlocked in the same transaction"
    );
    const cancelledListing = await pool.query(
      "SELECT status FROM autonomous_marketplace_listings WHERE id=$1::uuid",
      [listingRows.rows[0].id]
    );
    assert.equal(cancelledListing.rows[0].status, "cancelled");

    const cancelListingReply = await pool.query(
      "SELECT chat_id,payload,status FROM telegram_outbox WHERE bot_key=$1 AND update_id=$2",
      [botKey, String(updateId + 5)]
    );
    assert.equal(cancelListingReply.rowCount, 1, "listing cancellation response must share the listing transaction");
    assert.equal(cancelListingReply.rows[0].chat_id, String(chatId));
    assert.equal(cancelListingReply.rows[0].status, "pending");
    assert.match(cancelListingReply.rows[0].payload.text, /ОБЪЯВЛЕНИЕ СНЯТО/);
    assert.equal(sent.length, 0, "queued listing cancellation must not also be sent directly");

    const screenState = await game.load(chatId, "Outbox Integration");
    screenState.pendingPurchase = null;
    await game.save(chatId, screenState);

    await game.handleCallback(
      chatId,
      "ag:finance",
      "Outbox Integration",
      async (...args) => { sent.push(args); },
      async () => {},
      "callback-" + randomUUID(),
      { botKey, updateId: updateId + 4, updateKind: "callback_query" }
    );

    const financeReply = await pool.query(
      "SELECT chat_id,payload,status FROM telegram_outbox WHERE bot_key=$1 AND update_id=$2",
      [botKey, String(updateId + 4)]
    );
    assert.equal(financeReply.rowCount, 1, "text-only game screen must be queued in the state transaction");
    assert.equal(financeReply.rows[0].chat_id, String(chatId));
    assert.equal(financeReply.rows[0].status, "pending");
    assert.match(financeReply.rows[0].payload.text, /БАНК/);
    assert.ok(financeReply.rows[0].payload.extra?.reply_markup?.inline_keyboard?.length);
    assert.equal(sent.length, 0, "queued game screen must not also be sent directly");
  } finally {
    await pool.query("DELETE FROM autonomous_marketplace_listings WHERE seller_chat_id=$1", [String(chatId)]).catch(() => {});
    await pool.query("DELETE FROM autonomous_game_state WHERE chat_id=$1", [String(chatId)]).catch(() => {});
    await pool.query("DELETE FROM telegram_outbox WHERE bot_key=$1", [botKey]).catch(() => {});
    await pool.query("DELETE FROM telegram_update_journal WHERE bot_key=$1", [botKey]).catch(() => {});
    await pool.end();
    if (previousOutboxFlag === undefined) delete process.env.TELEGRAM_OUTBOX_WORKER_ENABLED;
    else process.env.TELEGRAM_OUTBOX_WORKER_ENABLED = previousOutboxFlag;
  }
});
