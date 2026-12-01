"use strict";

function getWebsiteUrl(value = process.env.AUTOFLIP_WEB_URL) {
  if (typeof value !== "string" || value.trim() === "") return null;
  try {
    const url = new URL(value.trim());
    if (url.protocol !== "https:" || !url.hostname || url.username || url.password) return null;
    return url.toString();
  } catch {
    return null;
  }
}

function websiteWebAppButton(value = process.env.AUTOFLIP_WEB_URL) {
  const url = getWebsiteUrl(value);
  return url ? { text: "🌐 Сайт AUTOFLIP", web_app: { url } } : null;
}

module.exports = { getWebsiteUrl, websiteWebAppButton };
