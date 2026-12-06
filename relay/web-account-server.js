"use strict";

const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const { Pool } = require("pg");

const WEB_ROOT = path.resolve(__dirname, "../web");
const WEB_MIME = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2"
};

async function serveWebAsset(req, res, pathname) {
  if (req.method !== "GET" && req.method !== "HEAD") {
    res.writeHead(405, { "allow": "GET, HEAD", "cache-control": "no-store" });
    res.end("Method not allowed.");
    return;
  }
  let decoded;
  try { decoded = decodeURIComponent(pathname); }
  catch (_) {
    res.writeHead(400, { "cache-control": "no-store" });
    res.end("Bad request.");
    return;
  }
  if (decoded === "/") decoded = "/index.html";
  if (decoded === "/app" || decoded === "/app/") decoded = "/app.html";
  const filePath = path.resolve(WEB_ROOT, "." + decoded);
  if (filePath !== WEB_ROOT && !filePath.startsWith(WEB_ROOT + path.sep)) {
    res.writeHead(404, { "cache-control": "no-store" });
    res.end("Not found.");
    return;
  }
  try {
    const stat = await fs.promises.stat(filePath);
    if (!stat.isFile()) throw new Error("NOT_FILE");
    const data = await fs.promises.readFile(filePath);
    const ext = path.extname(filePath).toLowerCase();
    res.writeHead(200, {
      "content-type": WEB_MIME[ext] || "application/octet-stream",
      "content-length": data.length,
      "cache-control": ext === ".html" || path.basename(filePath) === "account-link.js" ? "no-store" : "public, max-age=300",
      "x-content-type-options": "nosniff",
      "referrer-policy": "strict-origin-when-cross-origin",
      "x-frame-options": "SAMEORIGIN"
    });
    res.end(req.method === "HEAD" ? undefined : data);
  } catch (_) {
    res.writeHead(404, { "cache-control": "no-store", "x-content-type-options": "nosniff" });
    res.end("Not found.");
  }
}
const { createWebAccountApi } = require("./web-account-api");

function json(res, status, payload) {
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff"
  });
  res.end(JSON.stringify(payload));
}

function databasePoolOptions(env = process.env) {
  return {
    connectionString: env.DATABASE_URL,
    ssl: env.DATABASE_SSL === "false" ? false : { rejectUnauthorized: true },
    max: 5,
    connectionTimeoutMillis: 5000,
    query_timeout: 7000,
    statement_timeout: 7000
  };
}

function proxyTelegramWebhook(req, res, port) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    json(res, 503, { error: "telegram_backend_unavailable" });
    req.resume();
    return;
  }
  const upstream = http.request({
    hostname: "127.0.0.1",
    port,
    path: req.url,
    method: req.method,
    headers: { ...req.headers, host: "127.0.0.1:" + port }
  }, upstreamRes => {
    const headers = { "cache-control": "no-store" };
    if (upstreamRes.headers["content-type"]) headers["content-type"] = upstreamRes.headers["content-type"];
    res.writeHead(upstreamRes.statusCode || 502, headers);
    upstreamRes.pipe(res);
  });
  upstream.on("error", error => {
    console.error("AUTOFLIP TELEGRAM WEBHOOK PROXY ERROR:", error?.message || error);
    if (!res.headersSent) json(res, 502, { error: "telegram_backend_unavailable" });
    else res.destroy(error);
  });
  req.pipe(upstream);
}

function createWebAccountServer(options = {}) {
  const pool = options.pool;
  if (!pool || typeof pool.query !== "function") throw new Error("DATABASE_POOL_REQUIRED");

  const handleAccount = createWebAccountApi({
    pool,
    botToken: options.botToken,
    webOrigin: options.webOrigin,
    now: options.now,
    onError: options.onError
  });
  const telegramWebhookPort = Number(options.telegramWebhookPort ?? process.env.TELEGRAM_INTERNAL_PORT ?? 0);

  const server = http.createServer(async (req, res) => {
    const requestStartedAt = Date.now();
    const pathname = String(req.url || "").split("?")[0];
    res.on("finish", () => {
      console.log("AUTOFLIP WEB API REQUEST", JSON.stringify({
        method: req.method,
        path: pathname,
        status: res.statusCode,
        durationMs: Date.now() - requestStartedAt
      }));
    });

    if (pathname === "/telegram/webhook" && req.method === "POST") {
      proxyTelegramWebhook(req, res, telegramWebhookPort);
      return;
    }
    if (pathname === "/health" && req.method === "GET") {
      try {
        await pool.query("SELECT 1");
        json(res, 200, { ok: true, service: "autoflip-web-account-api" });
      } catch (error) {
        if (typeof options.onError === "function") options.onError(error);
        json(res, 503, { ok: false });
      }
      return;
    }

    if (pathname === "/api/web" || pathname.startsWith("/api/web/")) {
      try {
        const handled = await handleAccount(req, res);
        if (!handled && !res.writableEnded) json(res, 404, { error: "NOT_FOUND" });
      } catch (error) {
        if (typeof options.onError === "function") options.onError(error);
        if (!res.writableEnded) json(res, 500, { error: "INTERNAL_ERROR" });
      }
      return;
    }

    await serveWebAsset(req, res, pathname);
  });

  server.requestTimeout = 15_000;
  server.headersTimeout = 10_000;
  server.keepAliveTimeout = 5_000;
  server.maxHeadersCount = 50;
  return server;
}

async function start() {
  const missing = ["DATABASE_URL", "TELEGRAM_BOT_TOKEN", "WEB_APP_ORIGIN"]
    .filter(name => !process.env[name]);
  if (missing.length) throw new Error("Required environment variables are missing: " + missing.join(", "));

  const pool = new Pool(databasePoolOptions());
  pool.on("error", error => {
    console.error("AUTOFLIP WEB API DATABASE POOL ERROR:", error?.message || error);
  });

  const server = createWebAccountServer({
    pool,
    botToken: process.env.TELEGRAM_BOT_TOKEN,
    webOrigin: process.env.WEB_APP_ORIGIN,
    telegramWebhookPort: Number(process.env.TELEGRAM_INTERNAL_PORT || 0),
    onError: error => console.error("AUTOFLIP WEB API ERROR:", error?.message || error)
  });

  const port = Number(process.env.PORT || 10000);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    await pool.end();
    throw new Error("PORT_INVALID");
  }

  server.listen(port, "0.0.0.0", () => {
    console.log("AUTOFLIP web account API listening on port " + port);
    const discovery = String(process.env.RENDER_DISCOVERY_SERVICE || "");
    if (discovery) console.log("AUTOFLIP private network discovery hostname: " + discovery);
    else console.log("AUTOFLIP private network discovery hostname is not provided");
  });

  let shuttingDown = false;
  const shutdown = signal => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log("AUTOFLIP web API shutting down: " + signal);
    server.close(async () => {
      await pool.end().catch(error => console.error("AUTOFLIP WEB API POOL CLOSE ERROR:", error?.message || error));
      process.exit(0);
    });
    setTimeout(() => process.exit(1), 10_000).unref();
  };
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));
}

if (require.main === module) {
  start().catch(error => {
    console.error("AUTOFLIP web API startup failed:", error?.message || error);
    process.exitCode = 1;
  });
}

module.exports = { createWebAccountServer, databasePoolOptions, proxyTelegramWebhook, start };
