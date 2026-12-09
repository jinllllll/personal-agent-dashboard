import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { LOG_FILES, rotateLog, startupLines, tidyLogs, tokenFingerprint } from "../hub/hublog.mjs";

const TOKEN = "fake-token-0123456789abcdefghijklmnopqrstuv";

function withHome(fn) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "agent-hub-log-test-"));
  try {
    return fn(home);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
}

test("the sign-in link goes to a terminal only, and never holds the token; a log gets the token's fingerprint", () => {
  const url = "http://127.0.0.1:7788";
  const logged = startupLines({ version: "9.9.9", url, token: TOKEN, autostarted: true, toTerminal: false }).join("\n");
  assert.ok(!logged.includes(TOKEN));
  assert.match(logged, /started by a sidecar/);
  assert.ok(logged.includes(`token ${tokenFingerprint(TOKEN)}`) && /npm run url/.test(logged));
  assert.match(tokenFingerprint(TOKEN), /^[0-9a-f]{8}$/);
  const shown = startupLines({ version: "9.9.9", url, token: TOKEN, signInUrl: `${url}/login?code=one-time`, toTerminal: true }).join("\n");
  assert.ok(shown.includes(`${url}/login?code=one-time`) && !shown.includes(TOKEN));
});

test("at start the hub scrubs the token from every log it kept, and keeps hub.log under 1 MB", () => {
  withHome((home) => {
    const line = `Open this link once to sign this browser in:\n  http://127.0.0.1:7788/login?token=${TOKEN}\n`;
    for (const f of LOG_FILES) fs.writeFileSync(path.join(home, f), `${f}: started\n${line}${line}`);
    assert.deepEqual(tidyLogs(home, TOKEN), { scrubbed: 6, rotated: false });
    for (const f of LOG_FILES) {
      const text = fs.readFileSync(path.join(home, f), "utf8");
      assert.ok(!text.includes(TOKEN), f);
      assert.ok(text.includes(`[token ${tokenFingerprint(TOKEN)}]`) && text.startsWith(`${f}: started`), f);
    }
    assert.deepEqual(tidyLogs(home, TOKEN), { scrubbed: 0, rotated: false }, "nothing left to do");
  });
});

test("rotation moves hub.log to hub.log.1 and empties it in place, so the sidecar's handle keeps writing there", () => {
  withHome((home) => {
    const log = path.join(home, "hub.log");
    fs.writeFileSync(log, "x".repeat(2048));
    // The hub writes through the handle a sidecar opened for appending.
    const fd = fs.openSync(log, "a");
    try {
      assert.equal(rotateLog(log, 1024), true);
      fs.writeSync(fd, "after rotation\n");
    } finally {
      fs.closeSync(fd);
    }
    assert.equal(fs.readFileSync(log, "utf8"), "after rotation\n");
    assert.equal(fs.readFileSync(`${log}.1`, "utf8").length, 2048);
    assert.equal(rotateLog(log, 1024), false, "small enough");
    assert.equal(rotateLog(path.join(home, "missing.log"), 1024), false);
  });
});
