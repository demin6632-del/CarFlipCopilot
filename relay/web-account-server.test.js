"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const { createWebAccountServer, databasePoolOptions } = require("./web-account-server");

async function withServer(server, run) {
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  try {
    await run("http://127.0.0.1:" + address.port, address.port);
  } finally {
    await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
}

test("PostgreSQL TLS certificate verification is enabled by default", () => {
  const options = databasePoolOptions({ DATABASE_URL: "postgres://example/db" });
  assert.deepEqual(options.ssl, { rejectUnauthorized: true });
});

test("PostgreSQL TLS can only be disabled through an explicit local/test override", () => {
  const options = databasePoolOptions({
    DATABASE_URL: "postgres://localhost/test",
    DATABASE_SSL: "false"
  });
  assert.equal(options.ssl, false);
});

test("dedicated web account server exposes a minimal database-backed health route", async () => {
  const calls = [];
  const pool = {
    async query(sql) {
      calls.push(sql);
      return { rowCount: 1, rows: [{ "?column?": 1 }] };
    }
  };
  const server = createWebAccountServer({
    pool, botToken: "test-token", webOrigin: "https://preview.autoflip.example"
  });

  await withServer(server, async base => {
    const response = await fetch(base + "/health");
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), {
      ok: true, service: "autoflip-web-account-api"
    });
  });
  assert.deepEqual(calls, ["SELECT 1"]);
});

test("dedicated server does not expose the legacy relay endpoints", async () => {
  const pool = { async query() { return { rowCount: 1, rows: [] }; } };
  const server = createWebAccountServer({
    pool, botToken: "test-token", webOrigin: "https://preview.autoflip.example"
  });

  await withServer(server, async base => {
    for (const route of ["/state", "/ws", "/bridge/state", "/attachments"]) {
      const response = await fetch(base + route);
      assert.equal(response.status, 404, route + " must not be exposed");
    }
  });
});

test("health route returns 503 without leaking database errors", async () => {
  const pool = { async query() { throw new Error("sensitive database details"); } };
  const server = createWebAccountServer({
    pool, botToken: "test-token", webOrigin: "https://preview.autoflip.example"
  });

  await withServer(server, async base => {
    const response = await fetch(base + "/health");
    assert.equal(response.status, 503);
    assert.deepEqual(await response.json(), { ok: false });
  });
});

test("web account server securely forwards webhook request to local Telegram bot process", async () => {
  const backend = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", chunk => chunks.push(chunk));
    req.on("end", () => {
      res.writeHead(202, { "content-type": "application/json" });
      res.end(JSON.stringify({
        secret: req.headers["x-autoflip-worker-secret"] || null,
        body: Buffer.concat(chunks).toString("utf8")
      }));
    });
  });
  const pool = { async query() { return { rowCount: 1, rows: [] }; } };
  await withServer(backend, async (_backendUrl, backendPort) => {
    const server = createWebAccountServer({
      pool, botToken: "test-token", webOrigin: "https://preview.autoflip.example",
      telegramWebhookPort: backendPort
    });
    await withServer(server, async base => {
      const payload = JSON.stringify({ update_id: 12345, message: { text: "/start" } });
      const response = await fetch(base + "/telegram/webhook", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-autoflip-worker-secret": "test-backend-secret"
        },
        body: payload
      });
      assert.equal(response.status, 202);
      assert.deepEqual(await response.json(), {
        secret: "test-backend-secret",
        body: payload
      });
    });
  });
});
