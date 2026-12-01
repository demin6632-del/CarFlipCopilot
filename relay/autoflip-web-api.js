"use strict";

const http = require("node:http");
const crypto = require("node:crypto");
const fs = require("node:fs/promises");
const path = require("node:path");
const { validateTelegramWebAppInitData } = require("./telegram-webapp-auth");
const { ensureAccountLinkSchema, createLinkChallenge } = require("./telegram-account-link");

const SESSION_TTL_SECONDS = 7 * 24 * 60 * 60;
const BODY_LIMIT_BYTES = 16 * 1024;
const SESSION_COOKIE = "__Host-autoflip_session";

function sha256(value) {
  return crypto.createHash("sha256").update(value, "utf8").digest();
}

function safeEqualHex(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || !/^[a-f0-9]{64}$/i.test(a) || !/^[a-f0-9]{64}$/i.test(b)) return false;
  return crypto.timingSafeEqual(Buffer.from(a, "hex"), Buffer.from(b, "hex"));
}

function parseCookies(header) {
  const result = Object.create(null);
  for (const part of String(header || "").split(";")) {
    const index = part.indexOf("=");
    if (index <= 0) continue;
    const key = part.slice(0, index).trim();
    const value = part.slice(index + 1).trim();
    if (key && !(key in result)) result[key] = value;
  }
  return result;
}

function json(res, status, body, extraHeaders = {}) {
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer",
    ...extraHeaders
  });
  res.end(JSON.stringify(body));
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    let rejected = false;
    const chunks = [];
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > BODY_LIMIT_BYTES) {
        if (!rejected) {
          rejected = true;
          reject(Object.assign(new Error("BODY_TOO_LARGE"), { statusCode: 413 }));
        }
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (rejected) return;
      try {
        const value = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
        if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("JSON_OBJECT_REQUIRED");
        resolve(value);
      } catch {
        reject(Object.assign(new Error("INVALID_JSON"), { statusCode: 400 }));
      }
    });
    req.on("error", reject);
  });
}

function nonNegativeSafeInteger(value, fallback = 0) {
  return Number.isSafeInteger(value) && value >= 0 ? value : fallback;
}

function garageDto(state) {
  if (!state || typeof state !== "object" || !Array.isArray(state.garage)) return [];
  return state.garage.slice(0, 100).map((car) => ({
    id: typeof car?.id === "string" ? car.id.slice(0, 80) : "",
    model: typeof car?.model === "string" ? car.model.slice(0, 100) : "Автомобиль",
    year: Number.isSafeInteger(car?.year) && car.year >= 1886 && car.year <= 2100 ? car.year : null,
    plate: typeof car?.plate === "string" ? car.plate.slice(0, 16) : "",
    mileage: nonNegativeSafeInteger(car?.mileage),
    buyPrice: nonNegativeSafeInteger(car?.buyPrice),
    marketPrice: nonNegativeSafeInteger(car?.marketPrice),
    condition: Number.isSafeInteger(car?.condition) ? Math.max(0, Math.min(100, car.condition)) : 0,
    damage: Number.isSafeInteger(car?.damage) ? Math.max(0, car.damage) : 0,
    repairCost: nonNegativeSafeInteger(car?.repairCost),
    listed: Boolean(car?.marketplaceListingId)
  })).filter((car) => car.id);
}

function profileDto(state) {
  if (!state || typeof state !== "object" || !state.player || typeof state.player !== "object") return null;
  const player = state.player;
  const garage = Array.isArray(state.garage) ? state.garage : [];
  return {
    player: {
      name: typeof player.name === "string" ? player.name.slice(0, 60) : "Перекуп",
      level: Number.isSafeInteger(player.level) && player.level >= 1 ? player.level : 1,
      xp: nonNegativeSafeInteger(player.xp),
      respect: nonNegativeSafeInteger(player.respect),
      balance: nonNegativeSafeInteger(player.balance),
      garageCapacity: nonNegativeSafeInteger(player.garageCapacity, garage.length)
    },
    garageCount: garage.length
  };
}

async function ensureWebApiSchema(pool) {
  await ensureAccountLinkSchema(pool);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS autoflip_web_sessions (
      session_hash BYTEA PRIMARY KEY,
      csrf_hash BYTEA NOT NULL,
      telegram_user_id BIGINT NOT NULL,
      private_chat_id BIGINT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      expires_at TIMESTAMPTZ NOT NULL,
      revoked_at TIMESTAMPTZ
    )
  `);
  await pool.query(`
    CREATE INDEX IF NOT EXISTS autoflip_web_sessions_expiry_idx
    ON autoflip_web_sessions (expires_at)
  `);
}

function createAutoflipWebApiServer(options = {}) {
  const pool = options.pool;
  const botToken = options.botToken || "";
  const configuredBotUsername = String(options.botUsername || process.env.GAME_BOT_USERNAME || "autoflip_test_bot").replace(/^@/, "").trim();
  const botUsername = /^[A-Za-z0-9_]{5,32}$/.test(configuredBotUsername) ? configuredBotUsername : "autoflip_test_bot";
  const allowedOrigins = new Set((options.allowedOrigins || []).filter((x) => typeof x === "string" && x.length > 0));
  const nowSeconds = options.nowSeconds || (() => Math.floor(Date.now() / 1000));
  const rateLimits = new Map();

  if (!pool || typeof pool.query !== "function") throw new TypeError("A PostgreSQL pool is required");

  function originAllowed(req) {
    const origin = req.headers.origin;
    if (typeof origin !== "string") return false;
    try {
      const parsed = new URL(origin);
      return parsed.protocol === "https:" && (allowedOrigins.has(origin) || allowedOrigins.has(parsed.host));
    } catch {
      return false;
    }
  }

  function rateLimited(key) {
    const now = nowSeconds();
    const entry = rateLimits.get(key);
    if (!entry || now - entry.startedAt >= 60) {
      rateLimits.set(key, { startedAt: now, count: 1 });
      if (rateLimits.size > 5000) {
        for (const [ip, item] of rateLimits) if (now - item.startedAt >= 60) rateLimits.delete(ip);
      }
      return false;
    }
    entry.count += 1;
    return entry.count > 10;
  }

  async function getSession(req) {
    const raw = parseCookies(req.headers.cookie)[SESSION_COOKIE];
    if (typeof raw !== "string" || !/^[A-Za-z0-9_-]{40,64}$/.test(raw)) return null;
    const result = await pool.query(
      "SELECT csrf_hash, telegram_user_id, private_chat_id FROM autoflip_web_sessions WHERE session_hash=$1 AND expires_at>now() AND revoked_at IS NULL",
      [sha256(raw)]
    );
    if (!result.rowCount) return null;
    return { raw, ...result.rows[0] };
  }

  const server = http.createServer(async (req, res) => {
    try {
      if (req.method === "GET" && req.url === "/health") {
        return json(res, 200, { ok: true, service: "autoflip-web-api" });
      }

      if (req.method === "POST" && req.url === "/api/auth/telegram") {
        if (!originAllowed(req)) return json(res, 403, { ok: false, error: "ORIGIN_NOT_ALLOWED" });
        if (!String(req.headers["content-type"] || "").toLowerCase().startsWith("application/json")) {
          return json(res, 415, { ok: false, error: "JSON_REQUIRED" });
        }
        const body = await readJson(req);
        const identity = validateTelegramWebAppInitData(body.initData, botToken, { now: nowSeconds() });
        if (!identity.ok) return json(res, 401, { ok: false, error: "TELEGRAM_AUTH_FAILED" });
        if (rateLimited("telegram:" + identity.user.id)) return json(res, 429, { ok: false, error: "RATE_LIMITED" });

        await ensureWebApiSchema(pool);
        const link = await pool.query(
          "SELECT private_chat_id FROM autonomous_telegram_account_links WHERE telegram_user_id=$1",
          [String(identity.user.id)]
        );
        if (!link.rowCount) {
          const challenge = await createLinkChallenge(pool, identity.user.id);
          if (!challenge.ok) {
            const status = challenge.reason === "RATE_LIMITED" ? 429 : 400;
            return json(res, status, { ok: false, error: challenge.reason });
          }
          return json(res, 200, {
            ok: true,
            linked: false,
            challenge: { code: challenge.code, expiresInSeconds: challenge.expiresInSeconds },
            botUsername,
            botUrl: "https://t.me/" + botUsername,
            instructions: "Открой личный чат с @" + botUsername + " и отправь команду /link КОД. Затем вернись сюда и повтори вход."
          });
        }

        await pool.query("DELETE FROM autoflip_web_sessions WHERE expires_at < now() OR revoked_at IS NOT NULL");
        const sessionId = crypto.randomBytes(32).toString("base64url");
        const csrfToken = crypto.randomBytes(32).toString("base64url");
        await pool.query(
          "INSERT INTO autoflip_web_sessions(session_hash,csrf_hash,telegram_user_id,private_chat_id,expires_at) VALUES($1,$2,$3,$4,now()+($5 * interval '1 second'))",
          [sha256(sessionId), sha256(csrfToken), String(identity.user.id), String(link.rows[0].private_chat_id), SESSION_TTL_SECONDS]
        );
        const cookie = SESSION_COOKIE + "=" + sessionId + "; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=" + SESSION_TTL_SECONDS;
        return json(res, 200, { ok: true, linked: true, csrfToken }, { "set-cookie": cookie });
      }

      if (req.method === "GET" && req.url === "/api/me") {
        const session = await getSession(req);
        if (!session) return json(res, 401, { ok: false, error: "SESSION_REQUIRED" });
        const result = await pool.query(
          "SELECT state FROM autonomous_game_state WHERE chat_id=$1",
          [String(session.private_chat_id)]
        );
        if (!result.rowCount) return json(res, 404, { ok: false, error: "GAME_PROFILE_NOT_FOUND" });
        const profile = profileDto(result.rows[0].state);
        if (!profile) return json(res, 404, { ok: false, error: "GAME_PROFILE_NOT_FOUND" });
        return json(res, 200, { ok: true, profile });
      }

      if (req.method === "GET" && req.url === "/api/garage") {
        const session = await getSession(req);
        if (!session) return json(res, 401, { ok: false, error: "SESSION_REQUIRED" });
        const result = await pool.query(
          "SELECT state FROM autonomous_game_state WHERE chat_id=$1",
          [String(session.private_chat_id)]
        );
        if (!result.rowCount) return json(res, 404, { ok: false, error: "GAME_PROFILE_NOT_FOUND" });
        return json(res, 200, { ok: true, garage: garageDto(result.rows[0].state) });
      }

      if (req.method === "POST" && req.url === "/api/logout") {
        if (!originAllowed(req)) return json(res, 403, { ok: false, error: "ORIGIN_NOT_ALLOWED" });
        const session = await getSession(req);
        if (!session) return json(res, 401, { ok: false, error: "SESSION_REQUIRED" });
        await readJson(req);
        const supplied = req.headers["x-csrf-token"];
        const csrfHash = Buffer.isBuffer(session.csrf_hash) ? session.csrf_hash.toString("hex") : "";
        if (typeof supplied !== "string" || !safeEqualHex(sha256(supplied).toString("hex"), csrfHash)) {
          return json(res, 403, { ok: false, error: "CSRF_INVALID" });
        }
        await pool.query("UPDATE autoflip_web_sessions SET revoked_at=now() WHERE session_hash=$1 AND revoked_at IS NULL", [sha256(session.raw)]);
        return json(res, 200, { ok: true }, {
          "set-cookie": SESSION_COOKIE + "=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0"
        });
      }

      if ((req.method === "GET" || req.method === "HEAD") && !req.url.startsWith("/api/")) {
        const webRoot = path.resolve(__dirname, "..", "web");
        let relative;
        try {
          relative = decodeURIComponent(new URL(req.url, "http://localhost").pathname).replace(/^\/+/, "");
        } catch {
          return json(res, 400, { ok: false, error: "INVALID_PATH" });
        }
        if (!relative) relative = "index.html";
        const filePath = path.resolve(webRoot, relative);
        if (!filePath.startsWith(webRoot + path.sep)) return json(res, 404, { ok: false, error: "NOT_FOUND" });
        const mime = {
          ".html": "text/html; charset=utf-8",
          ".css": "text/css; charset=utf-8",
          ".js": "text/javascript; charset=utf-8",
          ".svg": "image/svg+xml",
          ".png": "image/png",
          ".jpg": "image/jpeg",
          ".jpeg": "image/jpeg",
          ".webp": "image/webp",
          ".ico": "image/x-icon"
        }[path.extname(filePath).toLowerCase()];
        if (!mime) return json(res, 404, { ok: false, error: "NOT_FOUND" });
        try {
          const data = await fs.readFile(filePath);
          res.writeHead(200, {
            "content-type": mime,
            "content-length": data.length,
            "cache-control": path.extname(filePath) === ".html" ? "no-cache" : "public, max-age=300",
            "x-content-type-options": "nosniff",
            "referrer-policy": "no-referrer"
          });
          return res.end(req.method === "HEAD" ? undefined : data);
        } catch (error) {
          if (error.code === "ENOENT" || error.code === "EISDIR") return json(res, 404, { ok: false, error: "NOT_FOUND" });
          throw error;
        }
      }

      return json(res, 404, { ok: false, error: "NOT_FOUND" });
    } catch (error) {
      const status = Number.isInteger(error.statusCode) ? error.statusCode : 500;
      if (status >= 500) console.error("AUTOFLIP WEB API ERROR:", error?.message || error);
      return json(res, status, { ok: false, error: status >= 500 ? "INTERNAL_ERROR" : error.message });
    }
  });

  return server;
}

if (require.main === module) {
  const databaseUrl = process.env.DATABASE_URL || "";
  const botToken = process.env.TELEGRAM_BOT_TOKEN || "";
  const origins = [
    ...String(process.env.AUTOFLIP_WEB_ALLOWED_ORIGINS || "").split(",").map((x) => x.trim()).filter(Boolean),
    process.env.RENDER_EXTERNAL_HOSTNAME || ""
  ].filter(Boolean);
  if (!databaseUrl || !botToken || origins.length === 0) {
    console.error("AUTOFLIP WEB API requires DATABASE_URL, TELEGRAM_BOT_TOKEN and AUTOFLIP_WEB_ALLOWED_ORIGINS.");
    process.exit(1);
  }
  const { Pool } = require("pg");
  const pool = new Pool({ connectionString: databaseUrl, ssl: { rejectUnauthorized: false }, max: 5, connectionTimeoutMillis: 5000 });
  const server = createAutoflipWebApiServer({ pool, botToken, allowedOrigins: origins, botUsername: process.env.GAME_BOT_USERNAME || "autoflip_test_bot" });
  const port = Number(process.env.PORT || 10000);
  server.listen(port, "0.0.0.0", () => console.log("AUTOFLIP Web API listening on " + port));
  const shutdown = async () => {
    server.close();
    await pool.end().catch(() => {});
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
}

module.exports = { createAutoflipWebApiServer, ensureWebApiSchema, profileDto, garageDto, SESSION_TTL_SECONDS, SESSION_COOKIE };
