const assert = require("node:assert/strict");
const { Pool } = require("pg");

if (!process.env.TEST_DATABASE_URL && !process.env.DATABASE_URL) {
  throw new Error("TEST_DATABASE_URL or DATABASE_URL is required");
}
process.env.DATABASE_URL = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL;
process.env.DATABASE_SSL = "false";
process.env.TELEGRAM_OUTBOX_WORKER_ENABLED = "true";

const game = require("./autonomous-game");
const { issueTelegramLinkChallenge } = require("./telegram-account-linking");
const { handleTelegramLinkCommand } = require("./telegram-link-command");
const pool = new Pool({ connectionString: process.env.DATABASE_URL, ssl: false });
const botKey = "autoflip-webhook-integration";
const suffix = String(Date.now());
const sent = [];
const send = async (chat, message, options) => {
  sent.push({ chat: String(chat), message, options });
  return true;
};
const answer = async () => true;
const context = updateId => ({ botKey, updateId, updateKind: "callback_query" });

async function callback(chat, data, name, callbackId, updateId) {
  return game.handleCallback(
    chat, data, name, send, answer, callbackId, context(updateId)
  );
}

async function seedPlayer(chat, name) {
  const state = await game.load(chat, name);
  const car = { ...state.market[0], status: "owned" };
  state.market = state.market.filter(item => String(item.id) !== String(car.id));
  state.garage.push(car);
  await game.save(chat, state);
  return { balance: state.player.balance, car };
}

async function balance(chat) {
  const result = await pool.query(
    "SELECT state->'player'->>'balance' AS balance FROM autonomous_game_state WHERE chat_id=$1",
    [String(chat)]
  );
  assert.equal(result.rowCount, 1);
  return Number(result.rows[0].balance);
}

async function outboxFor(updateId) {
  return pool.query(
    "SELECT message_key,chat_id,payload,status FROM telegram_outbox WHERE bot_key=$1 AND update_id=$2 ORDER BY message_key",
    [botKey, updateId]
  );
}

async function run() {
  const owner = "webhook-owner-" + suffix;
  const guest = "webhook-guest-" + suffix;

  try {
    await game.init();
    await game.init();

    const ownerInitial = await seedPlayer(owner, "Webhook Owner");
    const guestInitial = await seedPlayer(guest, "Webhook Guest");

    // Container battle: create, duplicate create, concurrent duplicate join, and concurrent duplicate start.
    const createUpdate = 810000001;
    const createCallback = "webhook-battle-create-" + suffix;
    await callback(owner, "ag:battle_create", "Webhook Owner", createCallback, createUpdate);
    assert.equal(await balance(owner), ownerInitial.balance - 100000);
    let createdMessages = await outboxFor(createUpdate);
    assert.equal(createdMessages.rowCount, 1);
    assert.match(createdMessages.rows[0].message_key, /^container-battle-created:/);
    assert.equal(createdMessages.rows[0].status, "pending");

    await callback(owner, "ag:battle_create", "Webhook Owner", createCallback, createUpdate);
    assert.equal(await balance(owner), ownerInitial.balance - 100000);
    assert.equal((await outboxFor(createUpdate)).rowCount, 1);

    const battle = await pool.query(
      "SELECT id,players FROM autonomous_container_battles WHERE owner_chat_id=$1 AND status='open'",
      [owner]
    );
    assert.equal(battle.rowCount, 1);

    // Rejected business rules are journaled and answered durably without changing balances.
    const beforeRejectedCreate = await balance(owner);
    const rejectedCreateUpdate = 810000013;
    await callback(owner, "ag:battle_create", "Webhook Owner", "webhook-battle-create-rejected-" + suffix, rejectedCreateUpdate);
    assert.equal(await balance(owner), beforeRejectedCreate);
    assert.match((await outboxFor(rejectedCreateUpdate)).rows[0].payload.text, /открытая комната/);

    const rejectedStartUpdate = 810000014;
    await callback(owner, "ag:battle_start:" + battle.rows[0].id, "Webhook Owner", "webhook-battle-start-rejected-" + suffix, rejectedStartUpdate);
    assert.equal(await balance(owner), beforeRejectedCreate);
    assert.match((await outboxFor(rejectedStartUpdate)).rows[0].payload.text, /минимум два участника/);

    const joinUpdate = 810000002;
    const joinCallback = "webhook-battle-join-" + suffix;
    await Promise.all([
      callback(guest, "ag:battle_join:" + battle.rows[0].id, "Webhook Guest", joinCallback, joinUpdate),
      callback(guest, "ag:battle_join:" + battle.rows[0].id, "Webhook Guest", joinCallback, joinUpdate)
    ]);
    assert.equal(await balance(guest), guestInitial.balance - 100000);
    const joined = await pool.query(
      "SELECT players FROM autonomous_container_battles WHERE id=$1",
      [battle.rows[0].id]
    );
    assert.equal(joined.rows[0].players.length, 2);
    assert.equal((await outboxFor(joinUpdate)).rowCount, 1);

    const alreadyJoinedUpdate = 810000015;
    const beforeAlreadyJoined = await balance(guest);
    await callback(guest, "ag:battle_join:" + battle.rows[0].id, "Webhook Guest", "webhook-battle-already-joined-" + suffix, alreadyJoinedUpdate);
    assert.equal(await balance(guest), beforeAlreadyJoined);
    assert.match((await outboxFor(alreadyJoinedUpdate)).rows[0].payload.text, /уже участвуешь/);

    const startUpdate = 810000003;
    const startCallback = "webhook-battle-start-" + suffix;
    await Promise.all([
      callback(owner, "ag:battle_start:" + battle.rows[0].id, "Webhook Owner", startCallback, startUpdate),
      callback(owner, "ag:battle_start:" + battle.rows[0].id, "Webhook Owner", startCallback, startUpdate)
    ]);
    const finishedBattle = await pool.query(
      "SELECT status,results FROM autonomous_container_battles WHERE id=$1",
      [battle.rows[0].id]
    );
    assert.equal(finishedBattle.rows[0].status, "finished");
    assert.equal(finishedBattle.rows[0].results.length, 2);
    const battleResultMessages = await outboxFor(startUpdate);
    assert.equal(battleResultMessages.rowCount, 2);
    assert.deepEqual(
      battleResultMessages.rows.map(row => String(row.chat_id)).sort(),
      [owner, guest].sort()
    );
    const ownerReward = Number(finishedBattle.rows[0].results.find(x => String(x.chatId) === owner).reward);
    const guestReward = Number(finishedBattle.rows[0].results.find(x => String(x.chatId) === guest).reward);
    assert.equal(await balance(owner), ownerInitial.balance - 100000 + ownerReward);
    assert.equal(await balance(guest), guestInitial.balance - 100000 + guestReward);
    assert.equal(
      (await pool.query(
        "SELECT COUNT(*)::integer AS n FROM telegram_update_journal WHERE bot_key=$1 AND update_id=ANY($2::bigint[])",
        [botKey, [createUpdate, joinUpdate, startUpdate]]
      )).rows[0].n,
      3
    );

    // Street duel: concurrent duplicate create/join, atomic payout and two participant notifications.
    const duelCreateUpdate = 810000004;
    const duelCreateCallback = "webhook-duel-create-" + suffix;
    const ownerBeforeDuel = await balance(owner);
    await Promise.all([
      callback(owner, "ag:duel_create:" + ownerInitial.car.id, "Webhook Owner", duelCreateCallback, duelCreateUpdate),
      callback(owner, "ag:duel_create:" + ownerInitial.car.id, "Webhook Owner", duelCreateCallback, duelCreateUpdate)
    ]);
    assert.equal(await balance(owner), ownerBeforeDuel - 50000);
    assert.equal((await outboxFor(duelCreateUpdate)).rowCount, 1);
    const duel = await pool.query(
      "SELECT id,status FROM autonomous_street_duels WHERE challenger_chat_id=$1 AND status='open'",
      [owner]
    );
    assert.equal(duel.rowCount, 1);

    const selfJoinUpdate = 810000016;
    const beforeSelfJoin = await balance(owner);
    await callback(owner, "ag:duel_join:" + duel.rows[0].id, "Webhook Owner", "webhook-duel-self-join-" + suffix, selfJoinUpdate);
    assert.equal(await balance(owner), beforeSelfJoin);
    assert.match((await outboxFor(selfJoinUpdate)).rows[0].payload.text, /собственный вызов/);

    const duelJoinUpdate = 810000005;
    const duelJoinCallback = "webhook-duel-join-" + suffix;
    const guestBeforeDuel = await balance(guest);
    await Promise.all([
      callback(guest, "ag:duel_join:" + duel.rows[0].id, "Webhook Guest", duelJoinCallback, duelJoinUpdate),
      callback(guest, "ag:duel_join:" + duel.rows[0].id, "Webhook Guest", duelJoinCallback, duelJoinUpdate)
    ]);
    const settled = await pool.query(
      "SELECT status,result FROM autonomous_street_duels WHERE id=$1",
      [duel.rows[0].id]
    );
    assert.equal(settled.rows[0].status, "finished");
    assert.equal((await outboxFor(duelJoinUpdate)).rowCount, 2);
    assert.deepEqual(
      (await outboxFor(duelJoinUpdate)).rows.map(row => String(row.chat_id)).sort(),
      [owner, guest].sort()
    );
    const duelResult = settled.rows[0].result;
    const expectedTotal = ownerBeforeDuel + guestBeforeDuel - (duelResult.draw ? 0 : duelResult.fee);
    assert.equal(await balance(owner) + await balance(guest), expectedTotal);

    // A second challenge is cancelled; the stake refund and confirmation must commit together.
    const cancelCreateUpdate = 810000006;
    const beforeCancel = await balance(owner);
    await callback(
      owner, "ag:duel_create:" + ownerInitial.car.id, "Webhook Owner",
      "webhook-duel-cancel-create-" + suffix, cancelCreateUpdate
    );
    const cancellable = await pool.query(
      "SELECT id FROM autonomous_street_duels WHERE challenger_chat_id=$1 AND status='open'",
      [owner]
    );
    assert.equal(cancellable.rowCount, 1);
    const rejectedCancelUpdate = 810000017;
    await callback(
      guest, "ag:duel_cancel:" + cancellable.rows[0].id, "Webhook Guest",
      "webhook-duel-cancel-not-owner-" + suffix, rejectedCancelUpdate
    );
    assert.match((await outboxFor(rejectedCancelUpdate)).rows[0].payload.text, /только его создатель/);
    const cancelUpdate = 810000007;
    await callback(
      owner, "ag:duel_cancel:" + cancellable.rows[0].id, "Webhook Owner",
      "webhook-duel-cancel-" + suffix, cancelUpdate
    );
    assert.equal(await balance(owner), beforeCancel);
    assert.equal((await outboxFor(cancelCreateUpdate)).rowCount, 1);
    assert.equal((await outboxFor(cancelUpdate)).rowCount, 1);
    const cancelled = await pool.query(
      "SELECT status FROM autonomous_street_duels WHERE id=$1",
      [cancellable.rows[0].id]
    );
    assert.equal(cancelled.rows[0].status, "cancelled");

    // /start queues the persistent reply keyboard and game screen in one journaled transaction.
    const startChat = "webhook-start-" + suffix;
    const startupUpdate = 810000008;
    const replyKeyboard = {
      keyboard: [[{ text: "🎮 Open AUTOFLIP", web_app: { url: "https://example.test/app" } }]],
      resize_keyboard: true,
      is_persistent: true
    };
    await game.open(startChat, "Start Tester", send, context(startupUpdate), replyKeyboard);
    const startMessages = await outboxFor(startupUpdate);
    assert.equal(startMessages.rowCount, 2);
    assert.deepEqual(
      startMessages.rows.map(row => row.message_key).sort(),
      ["game-home-screen", "start-reply-keyboard"]
    );
    assert.equal(
      startMessages.rows.find(row => row.message_key === "start-reply-keyboard").payload.extra.reply_markup.is_persistent,
      true
    );

    // /help does not create a player profile, but its response is still journaled and durable.
    const helpChat = "webhook-help-" + suffix;
    const helpUpdate = 810000009;
    const helpPayload = {
      text: "AUTOFLIP help",
      extra: { reply_markup: { inline_keyboard: [[{ text: "Open", callback_data: "ag:home" }]] } }
    };
    const helpQueued = await game.enqueueUpdateMessages(helpChat, context(helpUpdate), [{
      messageKey: "help-response",
      payload: helpPayload
    }]);
    assert.equal(helpQueued.queued, true);
    const helpDuplicate = await game.enqueueUpdateMessages(helpChat, context(helpUpdate), [{
      messageKey: "help-response",
      payload: { text: "duplicate" }
    }]);
    assert.equal(helpDuplicate.duplicate, true);
    assert.equal((await outboxFor(helpUpdate)).rowCount, 1);
    const helpProfile = await pool.query(
      "SELECT chat_id FROM autonomous_game_state WHERE chat_id=$1",
      [helpChat]
    );
    assert.equal(helpProfile.rowCount, 0);

    // Car detail screens preserve their photo and inline keyboard inside the durable Outbox.
    const photoUpdate = 810000012;
    await callback(
      owner, "ag:car:" + ownerInitial.car.id, "Webhook Owner",
      "webhook-car-photo-" + suffix, photoUpdate
    );
    const photoMessages = await outboxFor(photoUpdate);
    assert.equal(photoMessages.rowCount, 1);
    assert.match(photoMessages.rows[0].payload.extra.photo_url, /^https:\/\//);
    assert.equal(photoMessages.rows[0].payload.extra.reply_markup.inline_keyboard.length > 0, true);

    // Invalid marketplace price is claimed and queued without changing the pending listing.
    const selectVehicleUpdate = 810000018;
    await callback(
      owner, "ag:pmarket_vehicle:" + ownerInitial.car.id, "Webhook Owner",
      "webhook-market-select-" + suffix, selectVehicleUpdate
    );
    assert.equal((await outboxFor(selectVehicleUpdate)).rowCount, 1);
    const invalidPriceUpdate = 810000019;
    await game.handleText(owner, "не цена", "Webhook Owner", send, {
      botKey, updateId: invalidPriceUpdate, updateKind: "message"
    });
    assert.match((await outboxFor(invalidPriceUpdate)).rows[0].payload.text, /Неверная цена/);

    // Read-only screens are also journaled and batched into the Outbox.
    const browseUpdate = 810000020;
    await callback(owner, "ag:pmarket:0", "Webhook Owner", "webhook-market-browse-" + suffix, browseUpdate);
    assert.equal((await outboxFor(browseUpdate)).rowCount, 1);

    const battleScreenUpdate = 810000021;
    await callback(owner, "ag:battle", "Webhook Owner", "webhook-battle-screen-" + suffix, battleScreenUpdate);
    assert.equal((await outboxFor(battleScreenUpdate)).rowCount, 1);

    const duelScreenUpdate = 810000022;
    await callback(owner, "ag:duel", "Webhook Owner", "webhook-duel-screen-" + suffix, duelScreenUpdate);
    assert.ok((await outboxFor(duelScreenUpdate)).rowCount >= 1);

    // Replayed callback IDs arriving under a new Telegram update_id must get a durable rejection response.
    const replayCallbackId = "webhook-generic-replayed-callback-" + suffix;
    const firstReplayUpdate = 810000023;
    const secondReplayUpdate = 810000024;
    await callback(owner, "ag:stats", "Webhook Owner", replayCallbackId, firstReplayUpdate);
    assert.equal((await outboxFor(firstReplayUpdate)).rowCount, 1);
    await callback(owner, "ag:stats", "Webhook Owner", replayCallbackId, secondReplayUpdate);
    const replayOutbox = await outboxFor(secondReplayUpdate);
    assert.equal(replayOutbox.rowCount, 1);
    assert.match(replayOutbox.rows[0].payload.text, /уже было обработано/);

    // /link redeems the challenge and persists its success message in the same transaction.
    const linkedUserId = "910000000000001";
    const linkChallenge = await issueTelegramLinkChallenge(pool, linkedUserId);
    const linkUpdate = 810000010;
    const linkMessage = {
      chat: { id: linkedUserId, type: "private" },
      from: { id: linkedUserId },
      text: "/link " + linkChallenge.code
    };
    const linkOptions = {
      pool,
      send,
      updateContext: context(linkUpdate),
      enqueueUpdateMessages: game.enqueueUpdateMessages
    };
    await handleTelegramLinkCommand(linkMessage, linkOptions);
    const accountLink = await pool.query(
      "SELECT telegram_user_id,private_chat_id FROM autonomous_telegram_account_links WHERE telegram_user_id=$1",
      [linkedUserId]
    );
    assert.equal(accountLink.rowCount, 1);
    assert.equal(accountLink.rows[0].private_chat_id, linkedUserId);
    const linkOutbox = await outboxFor(linkUpdate);
    assert.equal(linkOutbox.rowCount, 1);
    assert.match(linkOutbox.rows[0].payload.text, /успешно привязан/);
    await handleTelegramLinkCommand(linkMessage, linkOptions);
    assert.equal((await outboxFor(linkUpdate)).rowCount, 1);
    assert.equal(
      (await pool.query(
        "SELECT COUNT(*)::integer AS n FROM autonomous_telegram_account_links WHERE telegram_user_id=$1",
        [linkedUserId]
      )).rows[0].n,
      1
    );

    // Invalid link codes also receive a durable response without creating a mapping.
    const invalidLinkUserId = "910000000000002";
    const invalidLinkUpdate = 810000011;
    await handleTelegramLinkCommand({
      chat: { id: invalidLinkUserId, type: "private" },
      from: { id: invalidLinkUserId },
      text: "/link NOT-A-REAL-CODE"
    }, {
      pool,
      send,
      updateContext: context(invalidLinkUpdate),
      enqueueUpdateMessages: game.enqueueUpdateMessages
    });
    const invalidLinkOutbox = await outboxFor(invalidLinkUpdate);
    assert.equal(invalidLinkOutbox.rowCount, 1);
    assert.match(invalidLinkOutbox.rows[0].payload.text, /Код недействителен/);

    // Every successful journaled operation has a durable Outbox entry; no direct fallback was sent.
    assert.equal(sent.length, 0);
    const missingOutbox = await pool.query(
      `SELECT j.update_id
       FROM telegram_update_journal j
       LEFT JOIN telegram_outbox o
         ON o.bot_key=j.bot_key AND o.update_id=j.update_id
       WHERE j.bot_key=$1 AND j.update_id=ANY($2::bigint[])
       GROUP BY j.update_id
       HAVING COUNT(o.id)=0`,
      [botKey, [createUpdate, joinUpdate, startUpdate, duelCreateUpdate, duelJoinUpdate, cancelCreateUpdate, cancelUpdate, startupUpdate, helpUpdate, linkUpdate, invalidLinkUpdate, photoUpdate, rejectedCreateUpdate, rejectedStartUpdate, alreadyJoinedUpdate, selfJoinUpdate, rejectedCancelUpdate, selectVehicleUpdate, invalidPriceUpdate, browseUpdate, battleScreenUpdate, duelScreenUpdate, firstReplayUpdate, secondReplayUpdate]]
    );
    assert.equal(missingOutbox.rowCount, 0);

    console.log("AUTOFLIP webhook battle/duel PostgreSQL integration: OK");
  } finally {
    await pool.end();
  }
}

run().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
