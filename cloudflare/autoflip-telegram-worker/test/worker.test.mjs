import test from "node:test";
import assert from "node:assert/strict";
import worker from "../src/index.mjs";
import { readFile } from "node:fs/promises";

const env = {
  TELEGRAM_WEBHOOK_SECRET: "test-secret",
  AUTOFLIP_UPDATES: { send: async value => { env.lastQueued = value; } }
};

test("health endpoint is public and does not expose secrets", async () => {
  const response = await worker.fetch(new Request("https://worker.test/health"), env);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { service: "AUTOFLIP Telegram webhook relay", status: "ok" });
});

test("rejects webhook without Telegram secret", async () => {
  const response = await worker.fetch(new Request("https://worker.test/telegram/webhook", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ update_id: 1 })
  }), env);
  assert.equal(response.status, 401);
});

test("queues a valid Telegram update", async () => {
  const response = await worker.fetch(new Request("https://worker.test/telegram/webhook", {
    method: "POST",
    headers: { "content-type": "application/json", "x-telegram-bot-api-secret-token": "test-secret" },
    body: JSON.stringify({ update_id: 42, message: { text: "/start" } })
  }), env);
  assert.equal(response.status, 202);
  assert.equal(env.lastQueued.update.update_id, 42);
});

test("rejects malformed update ids", async () => {
  const response = await worker.fetch(new Request("https://worker.test/telegram/webhook", {
    method: "POST",
    headers: { "content-type": "application/json", "x-telegram-bot-api-secret-token": "test-secret" },
    body: JSON.stringify({ update_id: "42" })
  }), env);
  assert.equal(response.status, 400);
});

test("configures a dead-letter queue for updates that exhaust retries", async () => {
  const config = await readFile(new URL("../wrangler.toml", import.meta.url), "utf8");
  assert.match(config, /queue = "autoflip-telegram-updates"/);
  assert.match(config, /dead_letter_queue = "autoflip-telegram-updates-dlq"/);
  assert.match(config, /max_retries = 12/);
});
