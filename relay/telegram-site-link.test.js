"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { getWebsiteUrl, websiteWebAppButton } = require("./telegram-site-link");

test("accepts HTTPS website URL and normalizes it", () => {
  assert.equal(getWebsiteUrl("https://example.com/app"), "https://example.com/app");
});

test("rejects insecure, malformed and credential-bearing URLs", () => {
  assert.equal(getWebsiteUrl("http://example.com"), null);
  assert.equal(getWebsiteUrl("javascript:alert(1)"), null);
  assert.equal(getWebsiteUrl("not a url"), null);
  assert.equal(getWebsiteUrl("https://user:pass@example.com"), null);
  assert.equal(getWebsiteUrl(""), null);
});

test("creates a Telegram Mini App button only for a valid HTTPS URL", () => {
  assert.deepEqual(websiteWebAppButton("https://example.com/"), {
    text: "🌐 Сайт AUTOFLIP",
    web_app: { url: "https://example.com/" }
  });
  assert.equal(websiteWebAppButton("http://example.com"), null);
});
