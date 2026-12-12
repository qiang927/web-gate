import test from "node:test";
import assert from "node:assert/strict";
import {
  buildUsageRpcRequest,
  parseBatchexecute,
  parseUsageBody,
  parseUsageRpcPayload,
  tierLabel,
  usageBodyShape,
} from "../src/googleweb.js";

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

// The /usage batchexecute RPC (jSf9Qc) is the primary quota source: no
// persisted query signature, and the payload also carries the tier id.
test("parseUsageRpcPayload reads windows, resets and tier", () => {
  const payload = [
    2,
    [
      [5000, 0.24, 1, [[1781694233, 558200000]]],
      [1000, 0.01786011, 2, [[1782209033, 0]]],
      [42, null, 3, [[1781694233, 0]]],
    ],
    true,
  ];
  const usage = parseUsageRpcPayload(payload);
  assert.equal(usage.tier.raw, "PRO");
  assert.equal(usage.tier.label, "Pro");
  assert.equal(usage.fiveHour.usedPercent, 24);
  assert.equal(usage.fiveHour.remainingPercent, 76);
  assert.equal(usage.fiveHour.windowMinutes, 300);
  assert.equal(usage.fiveHour.resetsAt, "2026-06-17T11:03:53.000Z");
  assert.equal(usage.weekly.usedPercent, 1.8);
  assert.equal(usage.weekly.remainingPercent, 98.2);
  assert.equal(usage.weekly.windowMinutes, 10080);
  assert.equal(usage.weekly.resetsAt, "2026-06-23T10:03:53.000Z");
});

test("parseUsageRpcPayload clamps over-limit fractions, keeps zero, drops junk", () => {
  const usage = parseUsageRpcPayload([3, [
    [0, 1.42, 1, [[1760000000, 0]]],
    [0, 0, 2, null],
  ]]);
  assert.equal(usage.tier.label, "Ultra");
  assert.equal(usage.fiveHour.usedPercent, 100);
  assert.equal(usage.fiveHour.remainingPercent, 0);
  assert.equal(usage.weekly.usedPercent, 0);
  assert.equal(usage.weekly.remainingPercent, 100);
  assert.equal(usage.weekly.resetsAt, null);

  assert.equal(parseUsageRpcPayload([9, []]), null);
  assert.equal(parseUsageRpcPayload(null), null);
  assert.equal(parseUsageRpcPayload("<html>login</html>"), null);
  const tierOnly = parseUsageRpcPayload([4, []]);
  assert.equal(tierOnly.tier.label, "Plus");
  assert.equal(tierOnly.fiveHour, null);
});

test("parseUsageRpcPayload accepts a double-encoded payload", () => {
  const usage = parseUsageRpcPayload(JSON.stringify([1, [[0, 0.5, 1, [[1760000000, 0]]]]]));
  assert.equal(usage.tier.label, "Free");
  assert.equal(usage.fiveHour.usedPercent, 50);
});

test("buildUsageRpcRequest targets the account's usage surface", () => {
  const req = buildUsageRpcRequest({ at: "tok", bl: "boq_test", fSid: "sid", authuser: 2, cookie: "SID=a" });
  const url = new URL(req.url);
  assert.equal(url.origin + url.pathname, "https://gemini.google.com/u/2/_/BardChatUi/data/batchexecute");
  assert.equal(url.searchParams.get("rpcids"), "jSf9Qc");
  assert.equal(url.searchParams.get("source-path"), "/u/2/usage");
  assert.equal(url.searchParams.get("bl"), "boq_test");
  assert.equal(url.searchParams.get("f.sid"), "sid");
  assert.equal(req.headers.cookie, "SID=a");
  const body = new URLSearchParams(req.body);
  assert.equal(body.get("at"), "tok");
  assert.deepEqual(JSON.parse(body.get("f.req")), [[["jSf9Qc", "[]", null, "generic"]]]);
});

test("parseUsageBody follows the if_can_see_usage_limits surface", () => {
  const body = `[{"data":{"viewer":{"if_can_see_usage_limits":{"rpcs":{"getUsageInfo":{"subscriptionTier":"TIER2","pools":[
    {"poolType":"GXU_FIVE_HOURLY","percentageUsed":0.75,"gxu":{"windowRefreshesAt":"2026-12-12T10:00:00Z"}},
    {"poolType":"GXU_WEEKLY","percentageUsed":0.2}
  ]}}}}}}]`;
  const usage = parseUsageBody(body);
  assert.equal(usage.tier.label, "Ultra");
  assert.equal(usage.fiveHour.usedPercent, 75);
  assert.equal(usage.fiveHour.remainingPercent, 25);
  assert.equal(usage.weekly.usedPercent, 20);
});

test("parseBatchexecute frames the /usage RPC reply", () => {
  const body = `)]}'

247
[["wrb.fr","jSf9Qc","[2,[[5000,0.24,1,[[1781694233,558200000]]],[1000,0.01786011,2,[[1782209033,0]]]],true]",null,null,null,"generic"]]
25
[["di",93],["af.httprm",92,"123"]]
`;
  const usage = parseUsageRpcPayload(parseBatchexecute(body, "jSf9Qc"));
  assert.equal(usage.tier.label, "Pro");
  assert.equal(usage.fiveHour.usedPercent, 24);
  assert.equal(usage.weekly.usedPercent, 1.8);
  // A frame for another rpcid must not be mistaken for usage.
  assert.equal(parseBatchexecute(body, "otAQ7b"), null);
});
