"use strict";

// Runs the public web/account API and the Telegram webhook processor in one
// isolated Render test service. The Telegram bot is forced into webhook mode;
// it must never start long polling or delete a configured webhook here.
const { spawn } = require("node:child_process");
const path = require("node:path");

const internalPort = Number(process.env.TELEGRAM_INTERNAL_PORT || 10001);
if (!Number.isInteger(internalPort) || internalPort < 1 || internalPort > 65535) {
  throw new Error("TELEGRAM_INTERNAL_PORT_INVALID");
}
const sharedEnv = {
  ...process.env,
  TELEGRAM_INTERNAL_PORT: String(internalPort)
};

const web = spawn(process.execPath, [path.join(__dirname, "web-account-server.js")], {
  env: sharedEnv,
  stdio: "inherit"
});
const bot = spawn(process.execPath, [path.join(__dirname, "telegram-bot.js")], {
  env: {
    ...sharedEnv,
    PORT: String(internalPort),
    TELEGRAM_WEBHOOK_MODE: "true"
  },
  stdio: "inherit"
});

let stopping = false;
function stop(signal, exitCode = 0) {
  if (stopping) return;
  stopping = true;
  console.log("AUTOFLIP TEST STACK stopping:", signal);
  for (const child of [web, bot]) {
    if (child.exitCode == null && !child.killed) child.kill("SIGTERM");
  }
  const timeout = setTimeout(() => {
    for (const child of [web, bot]) {
      if (child.exitCode == null && !child.killed) child.kill("SIGKILL");
    }
    process.exit(exitCode || 1);
  }, 9000);
  timeout.unref();
  Promise.all([web, bot].map(child => new Promise(resolve => {
    if (child.exitCode != null || child.signalCode != null) return resolve();
    child.once("exit", resolve);
  }))).then(() => {
    clearTimeout(timeout);
    process.exit(exitCode);
  });
}
for (const child of [web, bot]) {
  child.on("error", error => {
    console.error("AUTOFLIP TEST STACK child process error:", error?.message || error);
    stop("child_error", 1);
  });
  child.on("exit", (code, signal) => {
    if (!stopping) {
      console.error("AUTOFLIP TEST STACK child exited unexpectedly:", { code, signal });
      stop("child_exit", code || 1);
    }
  });
}
process.once("SIGTERM", () => stop("SIGTERM"));
process.once("SIGINT", () => stop("SIGINT"));
