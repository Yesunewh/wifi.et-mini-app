"use strict";
/**
 * Checks the wifi.et platform settings in server/.env without selling anything:
 *   1. the API key works and lists the organisation's networks (SSIDs)
 *   2. with --create-test-token: creates one 1-day, 100 MB test token and deletes it again
 * Run from server/:  npm run wifi-check [-- --create-test-token]
 */
const path = require("node:path");
const { loadDotEnv, buildConfig } = require("../config");
const { createLinkyfiAdapter } = require("../adapters/wifi");

loadDotEnv(path.resolve(__dirname, "../../.env"));
const cfg = buildConfig({ ...process.env, WIFI_ADAPTER: "linkyfi" });

(async () => {
  const w = createLinkyfiAdapter(cfg);
  console.log(`1. networks in organisation ${cfg.wifi.organizationId} …`);
  const nets = await w.check();
  for (const n of nets) console.log(`   id ${n.id}  ${n.name}${String(n.id) === String(cfg.wifi.networkId) ? "   ← WIFI_NETWORK_ID" : ""}`);
  if (!nets.length) console.log("   (none returned)");
  if (process.argv.includes("--create-test-token")) {
    console.log("2. creating a test token (1 day, 100 MB) …");
    const v = await w.issueVoucher({ orderRef: "wifi-check", pkg: { gb: 0.1, validityHours: 24 } });
    console.log(`   ok code=${v.code} id=${v.ref}`);
    await w.revokeVoucher({ code: v.code });
    console.log("   deleted again");
  }
  console.log("\nwifi.et platform settings work.");
})().catch((e) => { console.error("FAILED: " + e.message); process.exit(1); });
