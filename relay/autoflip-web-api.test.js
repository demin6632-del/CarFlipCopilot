"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const { createAutoflipWebApiServer, SESSION_COOKIE, profileDto, garageDto } = require("./autoflip-web-api");

const BOT_TOKEN = "123456:NOT_A_REAL_TOKEN";
const ORIGIN = "https://autoflip.example.test";
const NOW = 1_800_000_000;

function initData() {
  const fields = {
    auth_date: String(NOW - 30),
    query_id: "query-test",
    user: JSON.stringify({ id: 123456789, first_name: "Player", username: "player_test" })
  };
  const check = Object.entries(fields).sort(([a], [b]) => a.localeCompare(b))
    .map(([key, value]) => key + "=" + value).join("\n");
  const secret = crypto.createHmac("sha256", "WebAppData").update(BOT_TOKEN).digest();
  const hash = crypto.createHmac("sha256", secret).update(check).digest("hex");
  return new URLSearchParams({ ...fields, hash }).toString();
}

function makePool({ linked = false } = {}) {
  const calls = [];
  let session = null;
  const pool = {
    calls,
    async query(sql, params = []) {
      const query = String(sql).replace(/\s+/g, " ").trim();
      calls.push({ query, params });
      if (query.startsWith("SELECT private_chat_id FROM autonomous_telegram_account_links")) {
        return linked ? { rowCount: 1, rows: [{ private_chat_id: "987654321" }] } : { rowCount: 0, rows: [] };
      }
      if (query.startsWith("INSERT INTO autoflip_web_sessions")) {
        session = {
          session_hash: params[0],
          csrf_hash: params[1],
          telegram_user_id: params[2],
          private_chat_id: params[3]
        };
        return { rowCount: 1, rows: [] };
      }
      if (query.startsWith("SELECT csrf_hash, telegram_user_id, private_chat_id FROM autoflip_web_sessions")) {
        return session ? { rowCount: 1, rows: [session] } : { rowCount: 0, rows: [] };
      }
      if (query.startsWith("SELECT state FROM autonomous_game_state")) {
        return { rowCount: 1, rows: [{ state: {
          player: { name: "Player", level: 4, xp: 120, respect: 8, balance: 3450000, garageCapacity: 5, secret: "do-not-return" },
          garage: [
            { id: "car-1", model: "Lada Vesta 1.6", year: 2019, plate: "А123ВС 77", mileage: 85000, buyPrice: 700000, marketPrice: 900000, condition: 94, damage: 1, repairCost: 25000, marketplaceListingId: null, hiddenDefects: 2, risk: 0.8, targetSale: 950000 },
            { id: "car-2", model: "Toyota Camry 2.5", year: 2015, plate: "В456ЕК 99", mileage: 120000, buyPrice: 1400000, marketPrice: 1800000, condition: 88, damage: 2, repairCost: 50000, marketplaceListingId: "listing-1", hiddenDefects: 1, risk: 0.7, targetSale: 1900000 }
          ],
          transactions: [{ amount: 999999999 }]
        } }] };
      }
      return { rowCount: 0, rows: [] };
    },
    async connect() {
      return {
        async query(sql, params = []) {
          const query = String(sql).replace(/\s+/g, " ").trim();
          calls.push({ query, params });
          if (query.startsWith("SELECT 1 FROM autonomous_telegram_link_challenges")) return { rowCount: 0, rows: [] };
          return { rowCount: 0, rows: [] };
        },
        release() {}
      };
    }
  };
  return pool;
}

async function withServer(pool, run, extraOptions = {}) {
  const server = createAutoflipWebApiServer({
    pool, botToken: BOT_TOKEN, allowedOrigins: [ORIGIN], nowSeconds: () => NOW, ...extraOptions
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  try {
    await run("http://127.0.0.1:" + address.port);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

test("auth endpoint rejects unapproved origins before touching identity or database", async () => {
  const pool = makePool({ linked: true });
  await withServer(pool, async (base) => {
    const response = await fetch(base + "/api/auth/telegram", {
      method: "POST",
      headers: { "content-type": "application/json", origin: "https://evil.example" },
      body: JSON.stringify({ initData: initData() })
    });
    assert.equal(response.status, 403);
    assert.deepEqual(await response.json(), { ok: false, error: "ORIGIN_NOT_ALLOWED" });
    assert.equal(pool.calls.length, 0);
  });
});

test("auth endpoint refuses invalid Telegram signatures", async () => {
  const pool = makePool({ linked: true });
  await withServer(pool, async (base) => {
    const response = await fetch(base + "/api/auth/telegram", {
      method: "POST",
      headers: { "content-type": "application/json", origin: ORIGIN },
      body: JSON.stringify({ initData: initData().replace("hash=", "hash=00") })
    });
    assert.equal(response.status, 401);
    assert.deepEqual(await response.json(), { ok: false, error: "TELEGRAM_AUTH_FAILED" });
    assert.equal(pool.calls.length, 0);
  });
});

test("unlinked Telegram identity receives a one-time challenge but no session cookie", async () => {
  const pool = makePool();
  await withServer(pool, async (base) => {
    const response = await fetch(base + "/api/auth/telegram", {
      method: "POST",
      headers: { "content-type": "application/json", origin: ORIGIN },
      body: JSON.stringify({ initData: initData() })
    });
    const body = await response.json();
    assert.equal(response.status, 200);
    assert.equal(body.linked, false);
    assert.match(body.challenge.code, /^[A-Za-z0-9_-]{32,64}$/);
    assert.equal(body.challenge.expiresInSeconds, 300);
    assert.match(body.instructions, /\/link КОД/);
    assert.match(body.instructions, /@autoflip_test_bot/);
    assert.equal(body.botUsername, "autoflip_test_bot");
    assert.equal(body.botUrl, "https://t.me/autoflip_test_bot");
    assert.equal(response.headers.get("set-cookie"), null);
    assert.ok(pool.calls.some((call) => call.query.startsWith("INSERT INTO autonomous_telegram_link_challenges")));
  });
});


test("account challenge rejects an unsafe configured Telegram bot username", async () => {
  const pool = makePool();
  await withServer(pool, async (base) => {
    const response = await fetch(base + "/api/auth/telegram", {
      method: "POST",
      headers: { "content-type": "application/json", origin: ORIGIN },
      body: JSON.stringify({ initData: initData() })
    });
    const body = await response.json();
    assert.equal(body.botUsername, "autoflip_test_bot");
    assert.equal(body.botUrl, "https://t.me/autoflip_test_bot");
  }, { botUsername: "https://evil.example/path" });
});

test("linked identity receives an HttpOnly session and only allowlisted read-only profile fields", async () => {
  const pool = makePool({ linked: true });
  await withServer(pool, async (base) => {
    const auth = await fetch(base + "/api/auth/telegram", {
      method: "POST",
      headers: { "content-type": "application/json", origin: ORIGIN },
      body: JSON.stringify({ initData: initData() })
    });
    const authBody = await auth.json();
    assert.equal(auth.status, 200);
    assert.equal(authBody.linked, true);
    assert.match(authBody.csrfToken, /^[A-Za-z0-9_-]{40,64}$/);
    const cookie = auth.headers.get("set-cookie");
    assert.match(cookie, new RegExp("^" + SESSION_COOKIE + "="));
    assert.match(cookie, /HttpOnly/);
    assert.match(cookie, /Secure/);
    assert.match(cookie, /SameSite=Lax/);
    const cookiePair = cookie.split(";")[0];

    const me = await fetch(base + "/api/me", { headers: { cookie: cookiePair } });
    const meBody = await me.json();
    assert.equal(me.status, 200);
    assert.deepEqual(meBody, {
      ok: true,
      profile: {
        player: { name: "Player", level: 4, xp: 120, respect: 8, balance: 3450000, garageCapacity: 5 },
        garageCount: 2
      }
    });
    assert.equal(pool.calls.some((call) => call.query.startsWith("UPDATE autonomous_game_state")), false);
  });
});

test("logout requires the session CSRF token", async () => {
  const pool = makePool({ linked: true });
  await withServer(pool, async (base) => {
    const auth = await fetch(base + "/api/auth/telegram", {
      method: "POST",
      headers: { "content-type": "application/json", origin: ORIGIN },
      body: JSON.stringify({ initData: initData() })
    });
    const authBody = await auth.json();
    const cookiePair = auth.headers.get("set-cookie").split(";")[0];

    const denied = await fetch(base + "/api/logout", {
      method: "POST",
      headers: { "content-type": "application/json", origin: ORIGIN, cookie: cookiePair, "x-csrf-token": "wrong-token" },
      body: "{}"
    });
    assert.equal(denied.status, 403);
    assert.equal((await denied.json()).error, "CSRF_INVALID");

    const allowed = await fetch(base + "/api/logout", {
      method: "POST",
      headers: { "content-type": "application/json", origin: ORIGIN, cookie: cookiePair, "x-csrf-token": authBody.csrfToken },
      body: "{}"
    });
    assert.equal(allowed.status, 200);
    assert.equal((await allowed.json()).ok, true);
    assert.ok(pool.calls.some((call) => call.query.startsWith("UPDATE autoflip_web_sessions SET revoked_at")));
  });
});


test("web API serves the static AUTOFLIP website from the same origin", async () => {
  const pool = makePool();
  await withServer(pool, async (base) => {
    const home = await fetch(base + "/");
    assert.equal(home.status, 200);
    assert.match(home.headers.get("content-type"), /text\/html/);
    const html = await home.text();
    assert.match(html, /AUTOFLIP/);
    assert.match(html, /account-login/);
    const script = await fetch(base + "/app.js");
    assert.equal(script.status, 200);
    assert.match(script.headers.get("content-type"), /javascript/);
  });
});

test("web API static server does not expose files outside the website directory", async () => {
  const pool = makePool();
  await withServer(pool, async (base) => {
    const response = await fetch(base + "/..%2frelay%2ftelegram-bot.js");
    assert.equal(response.status, 404);
    assert.deepEqual(await response.json(), { ok: false, error: "NOT_FOUND" });
  });
});


test("garage endpoint returns only the safe vehicle summary fields", async () => {
  const pool = makePool({ linked: true });
  await withServer(pool, async (base) => {
    const auth = await fetch(base + "/api/auth/telegram", {
      method: "POST",
      headers: { "content-type": "application/json", origin: ORIGIN },
      body: JSON.stringify({ initData: initData() })
    });
    const cookiePair = auth.headers.get("set-cookie").split(";")[0];
    const response = await fetch(base + "/api/garage", { headers: { cookie: cookiePair } });
    const body = await response.json();
    assert.equal(response.status, 200);
    assert.deepEqual(body, {
      ok: true,
      garage: [
        { id: "car-1", model: "Lada Vesta 1.6", year: 2019, plate: "А123ВС 77", mileage: 85000, buyPrice: 700000, marketPrice: 900000, condition: 94, damage: 1, repairCost: 25000, listed: false },
        { id: "car-2", model: "Toyota Camry 2.5", year: 2015, plate: "В456ЕК 99", mileage: 120000, buyPrice: 1400000, marketPrice: 1800000, condition: 88, damage: 2, repairCost: 50000, listed: true }
      ]
    });
    assert.equal(JSON.stringify(body).includes("do-not-return"), false);
    assert.equal(JSON.stringify(body).includes("999999999"), false);
  });
});

test("garage endpoint requires a valid session", async () => {
  const pool = makePool();
  await withServer(pool, async (base) => {
    const response = await fetch(base + "/api/garage");
    assert.equal(response.status, 401);
    assert.deepEqual(await response.json(), { ok: false, error: "SESSION_REQUIRED" });
  });
});


test("profile and garage DTOs normalize malformed numeric state without exposing extra fields", () => {
  const state = {
    player: { name: "Player", level: -4, xp: -1, respect: Number.MAX_SAFE_INTEGER + 1, balance: -900, garageCapacity: -2, adminSecret: "hidden" },
    garage: [{ id: "car-x", model: "Test", year: 1700, mileage: -5, buyPrice: -1, marketPrice: Number.MAX_SAFE_INTEGER + 1, condition: 140, damage: -2, repairCost: -10, hiddenDefects: ["secret"] }]
  };
  assert.deepEqual(profileDto(state), {
    player: { name: "Player", level: 1, xp: 0, respect: 0, balance: 0, garageCapacity: 1 },
    garageCount: 1
  });
  assert.deepEqual(garageDto(state), [{
    id: "car-x", model: "Test", year: null, plate: "", mileage: 0, buyPrice: 0,
    marketPrice: 0, condition: 100, damage: 0, repairCost: 0, listed: false
  }]);
  assert.equal(JSON.stringify(profileDto(state)).includes("hidden"), false);
  assert.equal(JSON.stringify(garageDto(state)).includes("hidden"), false);
});
