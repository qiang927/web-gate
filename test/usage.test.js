import test from "node:test";
import assert from "node:assert/strict";
import { parseUsageBody, tierLabel, usageBodyShape } from "../src/googleweb.js";

const BODY = `)]}'
[{"data":{"viewer":{"rpcs":{"getUsageInfo":{"subscriptionTier":"TIER1","pools":[
  {"poolType":"GXU_FIVE_HOURLY","percentageUsed":0.24,"gxu":{"windowRefreshesAt":"2026-10-15T05:43:53.558200Z"}},
  {"poolType":"GXU_WEEKLY","percentageUsed":0.01786011,"gxu":{"windowRefreshesAt":"2026-10-21T04:43:53.558273Z"}}
]}}}},"errors":[{"message":"Unrelated upsell unavailable"}]}]`;

test("parseUsageBody reads 5h/weekly pools and tier", () => {
  const usage = parseUsageBody(BODY);
  assert.equal(usage.tier.raw, "TIER1");
  assert.equal(usage.tier.label, "Pro");
  assert.equal(usage.fiveHour.usedPercent, 24);
  assert.equal(usage.fiveHour.remainingPercent, 76);
  assert.equal(usage.fiveHour.windowMinutes, 300);
  assert.equal(usage.fiveHour.resetsAt, "2026-10-15T05:43:53.558200Z");
  assert.equal(usage.weekly.usedPercent, 1.8);
  assert.equal(usage.weekly.remainingPercent, 98.2);
  assert.equal(usage.weekly.windowMinutes, 10080);
});

test("parseUsageBody keeps reported zero and drops unknown/null windows", () => {
  const body = `[{"data":{"viewer":{"rpcs":{"getUsageInfo":{"subscriptionTier":"UNRECOGNIZED","pools":[
    {"poolType":"GXU_FIVE_HOURLY","percentageUsed":null},
    {"poolType":"GXU_WEEKLY","percentageUsed":0,"gxu":{"windowRefreshesAt":"unknown"}}
  ]}}}}}]`;
  const usage = parseUsageBody(body);
  assert.equal(usage.tier.raw, "UNRECOGNIZED");
  assert.equal(usage.tier.label, "UNRECOGNIZED");
  assert.equal(usage.fiveHour, null);
  assert.equal(usage.weekly.usedPercent, 0);
  assert.equal(usage.weekly.remainingPercent, 100);
  assert.equal(usage.weekly.resetsAt, null);
});

test("parseUsageBody returns null for html, empty pools or bad json", () => {
  assert.equal(parseUsageBody("<html>login</html>"), null);
  assert.equal(parseUsageBody("not json"), null);
  const empty = parseUsageBody(`[{"data":{"viewer":{"rpcs":{"getUsageInfo":{"pools":[]}}}}}]`);
  assert.ok(empty);
  assert.equal(empty.fiveHour, null);
  assert.equal(empty.weekly, null);
  assert.equal(parseUsageBody(`[{"data":{"viewer":null}}]`), null);
});

test("tierLabel names the account tiers", () => {
  assert.equal(tierLabel("TIER2"), "Ultra");
  assert.equal(tierLabel(""), "Free");
});

test("parseUsageBody follows getUsageInfo when the RPC moves deeper", () => {
  const body = `[{"data":{"viewer":{"rpcs":{"usage":{"getUsageInfo":{"subscriptionTier":"TIER2","pools":[
    {"poolType":"GXU_FIVE_HOURLY","percentageUsed":0.5}
  ]}}}}}}]`;
  const usage = parseUsageBody(body);
  assert.equal(usage.tier.label, "Ultra");
  assert.equal(usage.fiveHour.usedPercent, 50);
  assert.equal(usage.weekly, null);
});

test("parseUsageBody unwraps a string-encoded batch item", () => {
  const inner = JSON.stringify([
    { data: { viewer: { rpcs: { getUsageInfo: { subscriptionTier: "TIER1", pools: [
      { poolType: "GXU_WEEKLY", percentageUsed: 0.25 },
    ] } } } } },
  ]);
  const usage = parseUsageBody(JSON.stringify(inner));
  assert.equal(usage.tier.label, "Pro");
  assert.equal(usage.weekly.usedPercent, 25);
});

test("parseUsageBody reads a pool set reported as 0..100 percentages", () => {
  const body = `[{"data":{"viewer":{"rpcs":{"getUsageInfo":{"subscriptionTier":"TIER1","pools":[
    {"poolType":"GXU_FIVE_HOURLY","percentageUsed":40},
    {"poolType":"GXU_WEEKLY","percentageUsed":12.5}
  ]}}}}}]`;
  const usage = parseUsageBody(body);
  assert.equal(usage.fiveHour.usedPercent, 40);
  assert.equal(usage.fiveHour.remainingPercent, 60);
  assert.equal(usage.weekly.usedPercent, 12.5);
});

test("parseUsageBody matches renamed pool types by their window", () => {
  const body = `[{"data":{"viewer":{"rpcs":{"getUsageInfo":{"pools":[
    {"poolType":"GXU_5_HOUR","percentageUsed":0.1},
    {"poolType":"GXU_7_DAY","percentageUsed":0.2}
  ]}}}}}]`;
  const usage = parseUsageBody(body);
  assert.equal(usage.fiveHour.usedPercent, 10);
  assert.equal(usage.weekly.usedPercent, 20);
});

test("usageBodyShape reports keys and upstream error without dumping the body", () => {
  const body = `)]}'
[{"errors":[{"message":"Query signature invalid"}]}]`;
  const shape = usageBodyShape(body);
  assert.equal(shape.json, true);
  assert.equal(shape.xssi, true);
  assert.equal(shape.html, false);
  assert.equal(shape.hasInfo, false);
  assert.equal(shape.error, "Query signature invalid");
  assert.ok(shape.item.includes("errors"));
  assert.ok(!shape.head.includes(")]}'"));
});

test("usageBodyShape survives html and empty bodies", () => {
  const html = usageBodyShape("<html>login</html>");
  assert.equal(html.html, true);
  assert.equal(html.json, false);
  assert.equal(html.hasInfo, false);
  const empty = usageBodyShape("");
  assert.equal(empty.bytes, 0);
  assert.equal(empty.json, false);
});
