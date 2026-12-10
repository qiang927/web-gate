import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "webg-credentials-test-"));

const { webAccountKey } = await import("../src/credentials.js");

test("webAccountKey ignores rotating session cookies", () => {
  const a = "SID=session-a; HSID=home-a; SSID=secure-a; APISID=api-a; SAPISID=stable-a";
  const b = "SID=session-b; HSID=home-a; SSID=secure-a; APISID=api-a; SAPISID=stable-a";
  assert.equal(webAccountKey(a), webAccountKey(b));
  assert.match(webAccountKey(a), /^[a-f0-9]{64}$/);
});

test("webAccountKey separates different Google accounts", () => {
  const a = "SID=session-a; SAPISID=stable-a";
  const b = "SID=session-a; SAPISID=stable-b";
  assert.notEqual(webAccountKey(a), webAccountKey(b));
});

test("webAccountKey returns empty without a stable login cookie", () => {
  assert.equal(webAccountKey("SID=only-session"), "");
  assert.equal(webAccountKey(""), "");
});
