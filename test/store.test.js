import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "webg-store-test-"));
delete process.env.GATEWAY_API_KEYS;

const { store } = await import("../src/store.js");

test("addApiKey accepts a custom key", () => {
  const entry = store.addApiKey("laptop", "my-custom-key-123");
  assert.equal(entry.name, "laptop");
  assert.equal(entry.key, "my-custom-key-123");
  assert.equal(store.findApiKey("my-custom-key-123").id, entry.id);
});

test("addApiKey generates a key when none is supplied", () => {
  const entry = store.addApiKey("generated");
  assert.match(entry.key, /^sk-webg-gateway-[A-Za-z0-9_-]+$/);
  assert.equal(store.findApiKey(entry.key).id, entry.id);
});

test("addApiKey rejects invalid custom keys", () => {
  assert.throws(() => store.addApiKey("short", "1234567"), /8-200/);
  assert.throws(() => store.addApiKey("space", "has space here"), /ASCII/);
  assert.throws(() => store.addApiKey("newline", "line\nbreak"), /ASCII/);
  assert.throws(() => store.addApiKey("dup", "my-custom-key-123"), /已存在/);
});

function clearWebCredentials() {
  for (const cred of store.credentials().filter((item) => item.type === "webg-gateway")) {
    store.deleteCredential(cred.id);
  }
}

test("upsertCredential does not merge blank-email web cookies from different accounts", () => {
  clearWebCredentials();
  const first = store.upsertCredential({ type: "webg-gateway", webCookie: "SID=one; SAPISID=account-one" });
  const second = store.upsertCredential({ type: "webg-gateway", webCookie: "SID=two; SAPISID=account-two" });
  assert.notEqual(first.id, second.id);
  assert.equal(store.credentials().filter((item) => item.type === "webg-gateway").length, 2);
});

test("upsertCredential merges only the same web account key", () => {
  clearWebCredentials();
  const accountA = "a".repeat(64);
  const accountB = "b".repeat(64);
  const first = store.upsertCredential({ type: "webg-gateway", accountKey: accountA, webCookie: "SID=one; SAPISID=account-one" });
  const same = store.upsertCredential({ type: "webg-gateway", accountKey: accountA, webCookie: "SID=one-refreshed; SAPISID=account-one" });
  const other = store.upsertCredential({ type: "webg-gateway", accountKey: accountB, webCookie: "SID=two; SAPISID=account-two" });
  assert.equal(same.id, first.id);
  assert.notEqual(other.id, first.id);
  assert.match(other.accountTag, /^[0-9a-f]{8}$/);
  assert.notEqual(other.accountTag, first.accountTag);
  assert.equal(store.rawCredential(first.id).accountKey, accountA);
  assert.equal(store.credentials().filter((item) => item.type === "webg-gateway").length, 2);
});

test("upsertCredential keeps one credential per /u/N index in a shared jar", () => {
  clearWebCredentials();
  const jar = "c".repeat(64);
  const zero = store.upsertCredential({
    type: "webg-gateway",
    accountKey: jar,
    authuser: 0,
    email: "first@example.com",
    webCookie: "SID=one",
  });
  const one = store.upsertCredential({
    type: "webg-gateway",
    accountKey: jar,
    authuser: 1,
    email: "second@example.com",
    webCookie: "SID=one",
  });
  assert.equal(zero.authuser, 0);
  assert.equal(one.authuser, 1);
  assert.notEqual(zero.id, one.id);
  assert.notEqual(zero.accountTag, one.accountTag);
  const refreshed = store.upsertCredential({
    type: "webg-gateway",
    accountKey: jar,
    authuser: 1,
    email: "second@example.com",
    webCookie: "SID=one-refreshed",
  });
  assert.equal(refreshed.id, one.id);
  assert.equal(store.getCredential(one.id).authuser, 1);
  assert.equal(store.credentials().filter((item) => item.type === "webg-gateway").length, 2);
});
