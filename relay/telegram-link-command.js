"use strict";

const {
  confirmTelegramAccountLink,
  confirmTelegramAccountLinkInTransaction
} = require("./telegram-account-linking");
const {
  claimUpdateInTransaction,
  enqueueTelegramMessageInTransaction
} = require("./telegram-update-store");

const MESSAGES = {
  usage: "Формат команды: /link КОД\n\nОткрой AUTOFLIP внутри Telegram, получи одноразовый код привязки и отправь его сюда в личном чате.",
  privateOnly: "🔒 Привязка доступна только в личном чате с ботом.",
  invalid: "❌ Код недействителен, истёк или выпущен для другого Telegram-аккаунта. Получи новый код в AUTOFLIP.",
  already: "ℹ️ Этот Telegram-аккаунт уже привязан к игровому профилю.",
  conflict: "❌ Этот игровой профиль или личный чат уже связан с другой учётной записью. Обратись в поддержку.",
  success: "✅ Telegram-аккаунт успешно привязан к игровому профилю AUTOFLIP.",
  unavailable: "⚠️ Сервис привязки временно недоступен. Попробуй позже."
};

async function handleTelegramLinkCommand(message, options = {}) {
  const send = options.send;
  const pool = options.pool;
  const confirm = options.confirm || confirmTelegramAccountLink;
  const updateContext = options.updateContext;
  const chatId = message?.chat?.id;
  const fromId = message?.from?.id;
  const parts = String(message?.text || "").trim().split(/\\s+/);
  const code = parts.length === 2 ? parts[1] : "";
  const useOutbox = Boolean(
    updateContext &&
    process.env.TELEGRAM_OUTBOX_WORKER_ENABLED === "true"
  );

  if (chatId == null || typeof send !== "function") return false;

  async function reply(text) {
    if (useOutbox && typeof options.enqueueUpdateMessages === "function") {
      const queued = await options.enqueueUpdateMessages(chatId, updateContext, [{
        messageKey: "telegram-link-response",
        payload: { text }
      }]);
      if (queued.queued || queued.duplicate) return true;
    }
    await send(chatId, text);
    return true;
  }

  if (message?.chat?.type !== "private") return reply(MESSAGES.privateOnly);
  if (!code) return reply(MESSAGES.usage);
  if (parts.length !== 2 || fromId == null || !pool) {
    return reply(pool ? MESSAGES.usage : MESSAGES.unavailable);
  }

  const input = {
    telegramUserId: String(fromId),
    privateChatId: String(chatId),
    chatType: "private",
    code
  };

  if (useOutbox && confirm === confirmTelegramAccountLink) {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const claimed = await claimUpdateInTransaction(client, {
        botKey: updateContext.botKey,
        updateId: updateContext.updateId,
        chatId,
        updateKind: updateContext.updateKind || "message"
      });
      if (!claimed) {
        await client.query("ROLLBACK");
        return true;
      }

      let result;
      try {
        result = await confirmTelegramAccountLinkInTransaction(client, input);
      } catch (error) {
        if (error?.message === "INVALID_LINK_CODE" || error?.message === "INVALID_TELEGRAM_ID") {
          result = { ok: false, reason: "INVALID_OR_EXPIRED_CODE" };
        } else {
          throw error;
        }
      }

      const text = result?.ok ? MESSAGES.success :
        result?.reason === "ACCOUNT_ALREADY_LINKED" ? MESSAGES.already :
        result?.reason === "ACCOUNT_LINK_CONFLICT" ? MESSAGES.conflict :
        MESSAGES.invalid;

      await enqueueTelegramMessageInTransaction(client, {
        botKey: updateContext.botKey,
        updateId: updateContext.updateId,
        messageKey: "telegram-link-result",
        chatId,
        payload: { text }
      });
      await client.query("COMMIT");
      return true;
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  }

  try {
    const result = await confirm(pool, input);
    if (result?.ok) return reply(MESSAGES.success);
    if (result?.reason === "ACCOUNT_ALREADY_LINKED") return reply(MESSAGES.already);
    if (result?.reason === "ACCOUNT_LINK_CONFLICT") return reply(MESSAGES.conflict);
    return reply(MESSAGES.invalid);
  } catch (error) {
    if (useOutbox) throw error;
    if (error?.message === "INVALID_LINK_CODE" || error?.message === "INVALID_TELEGRAM_ID") {
      return reply(MESSAGES.invalid);
    }
    if (typeof options.onError === "function") options.onError(error);
    return reply(MESSAGES.unavailable);
  }
}

module.exports = { MESSAGES, handleTelegramLinkCommand };
