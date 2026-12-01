"use strict";

function parseTelegramLinkCommand(value) {
  if (typeof value !== "string") return null;
  const match = value.trim().match(/^\/link(?:@[A-Za-z0-9_]+)?(?:\s+(.+))?$/i);
  if (!match) return null;
  return { code: (match[1] || "").trim() };
}

module.exports = { parseTelegramLinkCommand };
