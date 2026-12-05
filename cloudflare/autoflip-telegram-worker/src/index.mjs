const encoder = new TextEncoder();

function constantTimeEqual(left, right) {
  if (typeof left !== "string" || typeof right !== "string") return false;
  const a = encoder.encode(left);
  const b = encoder.encode(right);
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" }
  });
}

async function readJsonLimited(request, maxBytes = 96 * 1024) {
  const declared = Number(request.headers.get("content-length") || 0);
  if (declared > maxBytes) throw new Error("PAYLOAD_TOO_LARGE");
  if (!request.body) throw new Error("INVALID_JSON");
  const reader = request.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        throw new Error("PAYLOAD_TOO_LARGE");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  try {
    return JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    throw new Error("INVALID_JSON");
  }
}

async function registerWebhook(request, env) {
  if (!env.ADMIN_SECRET || !constantTimeEqual(request.headers.get("authorization") || "", `Bearer ${env.ADMIN_SECRET}`)) {
    return json({ error: "unauthorized" }, 401);
  }
  if (!env.TELEGRAM_BOT_TOKEN || !env.TELEGRAM_WEBHOOK_SECRET || !env.WORKER_PUBLIC_URL) {
    return json({ error: "worker secrets or public URL are not configured" }, 503);
  }
  const secret = env.TELEGRAM_WEBHOOK_SECRET;
  if (!/^[A-Za-z0-9_-]{1,256}$/.test(secret)) return json({ error: "invalid Telegram webhook secret format" }, 500);
  const response = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/setWebhook`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      url: `${env.WORKER_PUBLIC_URL.replace(/\/$/, "")}/telegram/webhook`,
      secret_token: secret,
      allowed_updates: ["message", "callback_query"],
      drop_pending_updates: false
    })
  });
  const result = await response.json();
  if (!response.ok || !result.ok) return json({ error: "telegram setWebhook failed", description: result.description || "unknown error" }, 502);
  return json({ ok: true, webhook: "registered" });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (request.method === "GET" && (url.pathname === "/" || url.pathname === "/health")) {
      return json({ service: "AUTOFLIP Telegram webhook relay", status: "ok" });
    }
    if (request.method === "POST" && url.pathname === "/admin/set-webhook") {
      return registerWebhook(request, env);
    }
    if (request.method !== "POST" || url.pathname !== "/telegram/webhook") {
      return json({ error: "not_found" }, 404);
    }
    if (!env.TELEGRAM_WEBHOOK_SECRET || !constantTimeEqual(
      request.headers.get("x-telegram-bot-api-secret-token") || "",
      env.TELEGRAM_WEBHOOK_SECRET
    )) return json({ error: "unauthorized" }, 401);
    if (!env.AUTOFLIP_UPDATES) return json({ error: "queue_not_configured" }, 503);

    let update;
    try {
      update = await readJsonLimited(request);
    } catch (error) {
      return json({ error: error.message === "PAYLOAD_TOO_LARGE" ? "payload_too_large" : "invalid_json" },
        error.message === "PAYLOAD_TOO_LARGE" ? 413 : 400);
    }
    if (!update || !Number.isSafeInteger(update.update_id) || update.update_id < 0) {
      return json({ error: "invalid_update" }, 400);
    }
    await env.AUTOFLIP_UPDATES.send({ update, receivedAt: new Date().toISOString() });
    return json({ ok: true, queued: true }, 202);
  },

  async queue(batch, env) {
    if (!env.BOT_BACKEND_URL || !env.BACKEND_WEBHOOK_SECRET) {
      throw new Error("AUTOFLIP backend destination is not configured");
    }
    const endpoint = `${env.BOT_BACKEND_URL.replace(/\/$/, "")}/telegram/webhook`;
    for (const message of batch.messages) {
      const response = await fetch(endpoint, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-autoflip-worker-secret": env.BACKEND_WEBHOOK_SECRET
        },
        body: JSON.stringify(message.body.update)
      });
      if (!response.ok) {
        const detail = await response.text().catch(() => "");
        throw new Error(`AUTOFLIP backend returned ${response.status}: ${detail.slice(0, 300)}`);
      }
      message.ack();
    }
  }
};
