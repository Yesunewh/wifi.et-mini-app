"use strict";
/**
 * Wi-Fi platform adapter: issues the Wi-Fi code after payment, and records a login
 * when the customer connects at a hotspot.
 *
 * Adapters (WIFI_ADAPTER):
 *  - mock     generates codes locally (development, tests).
 *  - linkyfi  the wifi.et platform (Linkyfi REST API v1, https://wifi.et/guide/API/).
 *             A purchase becomes a single Access Token: POST /accessMethods/tokens,
 *             with the package's data quota and validity. The customer enters the code on
 *             the wifi.et captive portal (a Page Flow with a token access node).
 *  - http     generic template kept for other platforms.
 */
const crypto = require("node:crypto");
const https = require("node:https");
const http = require("node:http");
const { postJson } = require("../telebirr/http");

const ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // no 0/O/1/I to avoid misreads
function code(n) {
  const b = crypto.randomBytes(n);
  let s = "";
  for (let i = 0; i < n; i++) s += ALPHABET[b[i] % ALPHABET.length];
  return s;
}

/** JSON request with a Bearer API key. Resolves { status, body }; never throws on HTTP status. */
function request(method, url, { apiKey, body, timeoutMs = 20000 } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const lib = u.protocol === "https:" ? https : http;
    const data = body === undefined ? null : Buffer.from(JSON.stringify(body));
    const req = lib.request({
      method, hostname: u.hostname, port: u.port || (u.protocol === "https:" ? 443 : 80), path: u.pathname + u.search,
      headers: { Accept: "application/json", Authorization: `Bearer ${apiKey}`, ...(data ? { "Content-Type": "application/json", "Content-Length": data.length } : {}) },
      timeout: timeoutMs,
    }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        let json = null;
        try { json = text ? JSON.parse(text) : null; } catch { json = { raw: text.slice(0, 300) }; }
        resolve({ status: res.statusCode, body: json, retryAfter: res.headers["retry-after"] });
      });
    });
    req.on("timeout", () => req.destroy(new Error("wifi.et platform request timed out")));
    req.on("error", reject);
    req.end(data || undefined);
  });
}

const LINKYFI_ERRORS = {
  400: "request rejected by the wifi.et platform (invalid data)",
  401: "wifi.et API key is invalid, expired, revoked or not allowed from this IP",
  403: "wifi.et API key lacks the permission for this call (needs writeFreeTokenData)",
  404: "wifi.et organisation or network (SSID) not found",
  409: "token code already exists",
  429: "wifi.et API rate limit reached",
};

function createLinkyfiAdapter(cfg, { log = console } = {}) {
  const w = cfg.wifi;
  for (const [k, v] of Object.entries({ WIFI_API_URL: w.url, WIFI_API_KEY: w.key, WIFI_ORGANIZATION_ID: w.organizationId }))
    if (!v) throw new Error(`${k} is required when WIFI_ADAPTER=linkyfi`);
  const base = w.url.replace(/\/$/, "");
  const call = (method, path, body) => request(method, base + path, { apiKey: w.key, body });

  /** Body for POST /accessMethods/tokens for one package (exported for tests). */
  function tokenBody(pkg, now = Date.now(), tokenCode = null) {
    const quotaMb = Math.round(pkg.gb * 1000);
    // The platform token expires at an absolute time. Our packages start at first login,
    // so the token stays usable for the package validity plus an unused shelf life.
    const validUntil = now + (pkg.validityHours + w.tokenShelfDays * 24) * 3600e3;
    const body = {
      validUntilTimestamp: validUntil,
      configuration: {
        usagesNumber: w.tokenUsages,                       // logins allowed (reconnects count)
        deviceNumberRestriction: { sharingToken: w.devicesPerToken > 1, deviceNumber: w.devicesPerToken },
        quotaRestriction: { dataLimit: quotaMb },          // package data over the token's life, MB
      },
    };
    if (tokenCode) body.code = tokenCode;
    if (w.networkId) body.networkId = Number(w.networkId);
    const ip = {};
    if (w.downloadKbps) ip.downloadSpeedLimit = w.downloadKbps;
    if (w.uploadKbps) ip.uploadSpeedLimit = w.uploadKbps;
    if (w.sessionTimeLimitMin) ip.timeLimit = w.sessionTimeLimitMin;
    if (Object.keys(ip).length) body.internetParameters = ip;
    return body;
  }

  return {
    name: "linkyfi",
    tokenBody,

    async issueVoucher({ orderRef, pkg }) {
      const q = `?organizationId=${encodeURIComponent(w.organizationId)}&codeLength=${w.codeLength}`;
      // We choose the code ourselves (upper case, no 0/O/1/I) so it is easy to read out and type on
      // the captive portal; the platform's own codes mix upper and lower case. A taken code gives 409: retry.
      for (let attempt = 1; attempt <= 3; attempt++) {
        const ourCode = w.codeSource === "platform" ? null : code(w.codeLength);
        const r = await call("POST", `/accessMethods/tokens${q}`, tokenBody(pkg, Date.now(), ourCode));
        if (r.status === 201 || r.status === 200) {
          if (!r.body || !r.body.code) throw new Error("wifi.et platform returned no token code");
          log.info(`[wifi:linkyfi] token ${r.body.id || "?"} for ${orderRef}`);
          return { code: r.body.code, ref: r.body.id ? String(r.body.id) : null, validUntil: r.body.validUntilTimestamp || null };
        }
        if (r.status === 409 && attempt < 3) continue;
        const why = LINKYFI_ERRORS[r.status] || `HTTP ${r.status}`;
        throw Object.assign(new Error(`wifi.et token creation failed: ${why}${r.body && r.body.error ? ` (${r.body.error})` : ""}`), { status: r.status });
      }
      throw new Error("wifi.et token creation failed after retries");
    },

    /**
     * The platform has no API to log a device in: the customer enters the code on the
     * captive portal. This records the attempt so the app can show the code and steps.
     */
    async connect({ hotspotId }) {
      return { ok: true, hotspotId, message: null, manual: true };
    },

    /** Removes an unused token, e.g. after a refund. */
    async revokeVoucher({ code: tokenCode }) {
      const r = await call("DELETE", `/accessMethods/tokens?tokenCode=${encodeURIComponent(tokenCode)}&organizationId=${encodeURIComponent(w.organizationId)}`);
      if (r.status >= 400 && r.status !== 404) throw new Error(`wifi.et token delete failed: ${LINKYFI_ERRORS[r.status] || r.status}`);
      return true;
    },

    /** Startup check: the key works and can see the organisation's networks. */
    async check() {
      const r = await call("GET", `/networks?organizationId=${encodeURIComponent(w.organizationId)}`);
      if (r.status !== 200) throw new Error(`wifi.et API check failed: ${LINKYFI_ERRORS[r.status] || r.status}`);
      const list = Array.isArray(r.body) ? r.body : (r.body && (r.body.content || r.body.items)) || [r.body].filter(Boolean);
      return list.map((n) => ({ id: n.id, name: n.name, organizationId: n.organizationId }));
    },
  };
}

function createWifiAdapter(cfg, { log = console } = {}) {
  if (cfg.wifi.adapter === "linkyfi") return createLinkyfiAdapter(cfg, { log });
  if (cfg.wifi.adapter === "http") {
    if (!cfg.wifi.url) throw new Error("WIFI_API_URL is required when WIFI_ADAPTER=http");
    const headers = { Authorization: `Bearer ${cfg.wifi.key}` };
    return {
      name: "http",
      async issueVoucher({ orderRef, msisdn, pkg }) {
        const r = await postJson(`${cfg.wifi.url}/vouchers`, {
          external_ref: orderRef, msisdn, data_mb: Math.round(pkg.gb * 1000), validity_hours: pkg.validityHours, plan: pkg.id,
        }, { headers });
        return { code: r.code, ref: r.id };
      },
      async connect({ voucherCode, hotspotId, msisdn }) {
        const r = await postJson(`${cfg.wifi.url}/sessions`, { code: voucherCode, hotspot_id: hotspotId, msisdn }, { headers });
        return { ok: !!r.ok, hotspotId, message: r.message || null };
      },
      async revokeVoucher() { return true; },
    };
  }
  return {
    name: "mock",
    async issueVoucher({ orderRef }) {
      const c = `WF-${code(4)}-${code(4)}`;
      log.info(`[wifi:mock] voucher ${c} for ${orderRef}`);
      return { code: c, ref: "mock-" + orderRef };
    },
    async connect({ hotspotId }) { return { ok: true, hotspotId, message: null }; },
    async revokeVoucher() { return true; },
  };
}

module.exports = { createWifiAdapter, createLinkyfiAdapter, request };
