"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { parseTelegramLinkCommand } = require("./telegram-link-command");

test("recognizes bare /link and bot-addressed /link commands", () => {
  assert.deepEqual(parseTelegramLinkCommand("/link"), { code: "" });
  assert.deepEqual(parseTelegramLinkCommand("/link@autoflip_test_bot"), { code: "" });
});

test("extracts a code from /link command without losing the first characters", () => {
  assert.deepEqual(parseTelegramLinkCommand("/link AbCd_123-xyz"), { code: "AbCd_123-xyz" });
  assert.deepEqual(parseTelegramLinkCommand("/link@autoflip_test_bot AbCd_123-xyz"), { code: "AbCd_123-xyz" });
});

test("rejects unrelated commands and malformed prefixes", () => {
  assert.equal(parseTelegramLinkCommand("/linkage CODE"), null);
  assert.equal(parseTelegramLinkCommand("/start"), null);
  assert.equal(parseTelegramLinkCommand(null), null);
});
