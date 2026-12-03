"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const { buildConfig } = require("../src/config");
const { createLinkyfiAdapter } = require("../src/adapters/wifi");

const quiet = { info() {}, warn() {}, error() {} };
const pkg = { id: "w5", gb: 5, validityHours: 168 };

function fakeLinkyfi(handler) {
  const seen = [];
  const server = http.createServer((req, res) => {
    let b = "";
    req.on("data", (c) => (b += c));
    req.on("end", () => {
      const r = { method: req.method, url: req.url, auth: req.headers.authorization, body: b ? JSON.parse(b) : null };
      seen.push(r);
      const [status, body] = handler(r, seen.length);
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(body === undefined ? "" : JSON.stringify(body));
    });
  });
  return new Promise((resolve) => server.listen(0, () => resolve({ server, seen, url: `http://127.0.0.1:${server.address().port}/api/v1` })));
}
const cfgFor = (url, extra = {}) => buildConfig({ WIFI_ADAPTER: "linkyfi", WIFI_API_URL: url, WIFI_API_KEY: "lfak-test.secret", WIFI_ORGANIZATION_ID: "42", WIFI_NETWORK_ID: "7", ...extra });

test("issues a token with the package quota, validity and bearer key", async (t) => {
  const f = await fakeLinkyfi(() => [201, { id: 991, code: "AB12CD34", validUntilTimestamp: 1 }]);
  t.after(() => f.server.close());
  const w = createLinkyfiAdapter(cfgFor(f.url), { log: quiet });
  const before = Date.now();
  const v = await w.issueVoucher({ orderRef: "WF1", pkg });
  assert.deepEqual(v, { code: "AB12CD34", ref: "991", validUntil: 1 });
  const r = f.seen[0];
  assert.equal(r.method, "POST");
  assert.equal(r.url, "/api/v1/accessMethods/tokens?organizationId=42&codeLength=8");
  assert.equal(r.auth, "Bearer lfak-test.secret");
  assert.equal(r.body.networkId, 7);
  assert.match(r.body.code, /^[A-HJ-NP-Z2-9]{8}$/, "our own readable code is sent");
  assert.equal(r.body.configuration.quotaRestriction.dataLimit, 5000);
  assert.equal(r.body.configuration.deviceNumberRestriction.deviceNumber, 1);
  assert.ok(r.body.configuration.usagesNumber >= 1);
  const days = (r.body.validUntilTimestamp - before) / 864e5;
  assert.ok(days > 36.9 && days < 37.1, "7-day package + 30-day shelf life");
});

test("retries on a code collision and explains permission errors", async (t) => {
  const f = await fakeLinkyfi((r, n) => (n === 1 ? [409, { error: "exists" }] : [201, { id: 1, code: "ZZ" }]));
  t.after(() => f.server.close());
  const w = createLinkyfiAdapter(cfgFor(f.url), { log: quiet });
  assert.equal((await w.issueVoucher({ orderRef: "x", pkg })).code, "ZZ");

  const g = await fakeLinkyfi(() => [403, { error: "You don't have permission to access this resource" }]);
  t.after(() => g.server.close());
  const w2 = createLinkyfiAdapter(cfgFor(g.url), { log: quiet });
  await assert.rejects(w2.issueVoucher({ orderRef: "x", pkg }), /writeFreeTokenData/);
});

test("refuses to start without the required settings", () => {
  assert.throws(() => createLinkyfiAdapter(buildConfig({ WIFI_ADAPTER: "linkyfi", WIFI_API_URL: "https://wifi.et/api/v1" })), /WIFI_API_KEY/);
});
