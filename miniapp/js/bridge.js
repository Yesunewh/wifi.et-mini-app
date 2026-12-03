/*
 * Bridge to the telebirr SuperApp.
 *
 * telebirr opens wifi.et as an H5 app. Its container exposes `window.consumerapp.evaluate(json)`
 * (developer portal: "H5 Integration with Super APP" → H5GetAccessToken, CheckOut). The app answers by
 * calling a global function whose name we pass as `functionCallBackName`.
 * Fallback: the Macle JS SDK (`window.ma.native`) for containers that provide the Macle bridge.
 */
(function () {
  const cfg = window.WIFIET_CONFIG;

  /** H5 container bridge: Android injects window.consumerapp; iOS may use a WebKit message handler. */
  function h5Bridge() {
    if (window.consumerapp && typeof window.consumerapp.evaluate === "function") {
      return (json) => window.consumerapp.evaluate(json);
    }
    const wk = window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.consumerapp;
    if (wk && typeof wk.postMessage === "function") return (json) => wk.postMessage(json);
    return null;
  }
  /** Macle bridge: window.ma comes from js-sdk.min.js, but it only works if the native side injected its bridge. */
  const hasMacle = () => !!(window.ma && typeof window.ma.native === "function" &&
    ((window.viewLayerNative && window.viewLayerNative.invoke) ||
     (window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.invoke)));

  /**
   * Call an H5 container function and wait for its callback (or time out).
   * Uses the callback name from telebirr's documentation (handleinitDataCallback); one call at a time.
   */
  const CB = "handleinitDataCallback";
  let pending = null;
  window[CB] = function () {
    const p = pending; pending = null;
    if (p) { clearTimeout(p.timer); p.resolve(Array.prototype.slice.call(arguments)); }
  };
  function callH5(functionName, params, timeoutMs) {
    const send = h5Bridge();
    if (!send) return Promise.reject(new Error("not-in-superapp"));
    if (pending) { clearTimeout(pending.timer); pending.reject(new Error("superseded")); pending = null; }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { if (pending && pending.timer === timer) pending = null; reject(new Error(`telebirr did not answer (${functionName})`)); }, timeoutMs);
      pending = { resolve, reject, timer };
      try {
        send(JSON.stringify({ functionName, params: Object.assign({}, params, { functionCallBackName: CB }) }));
      } catch (e) {
        clearTimeout(timer); pending = null; reject(e);
      }
    });
  }

  /** Pull a token string out of whatever shape the callback delivers. */
  function tokenFrom(v) {
    if (v == null) return null;
    if (typeof v === "string") {
      const s = v.trim();
      if (s.startsWith("{")) { try { return tokenFrom(JSON.parse(s)); } catch { return null; } }
      return s || null;
    }
    if (typeof v === "object") return tokenFrom(v.token || v.access_token || v.accessToken || (v.data && (v.data.token || v.data.access_token || v.data.accessToken || v.data)));
    return null;
  }

  /** The container may inject its bridge a moment after the page starts: wait briefly. */
  function waitForBridge(ms) {
    return new Promise((resolve) => {
      const t0 = Date.now();
      (function check() {
        if (h5Bridge() || hasMacle()) return resolve(true);
        if (Date.now() - t0 >= ms) return resolve(false);
        setTimeout(check, 100);
      })();
    });
  }

  window.Bridge = {
    inSuperApp: () => !!h5Bridge() || hasMacle(),
    waitForBridge,

    /** What the page can see, shown on the "open in telebirr" screen to help support. */
    describe() {
      return `consumerapp=${!!window.consumerapp} webkit=${!!(window.webkit && window.webkit.messageHandlers)} ma=${!!window.ma} viewLayerNative=${!!window.viewLayerNative}`;
    },

    async getAccessToken() {
      if (h5Bridge()) {
        const args = await callH5("js_fun_h5GetAccessToken", { appId: cfg.merchantAppId }, 20000);
        const token = tokenFrom(args[0]);
        if (!token) throw new Error("No access token from telebirr");
        return token;
      }
      if (hasMacle()) {
        const r = await window.ma.native("getMiniAppToken", { appId: cfg.merchantAppId });
        const token = tokenFrom(r);
        if (!token) throw new Error("No access token from telebirr");
        return token;
      }
      throw new Error("not-in-superapp");
    },

    /**
     * Opens telebirr's checkout. Resolves { paid: boolean|null }. The H5 callback carries no documented
     * result, so after it fires we report paid=null and the server confirms with telebirr (queryOrder).
     */
    async startPay(rawRequest) {
      if (h5Bridge()) {
        try {
          const args = await callH5("js_fun_start_pay", { rawRequest: String(rawRequest).trim() }, 10 * 60 * 1000);
          const r = args[0] && typeof args[0] === "string" && args[0].trim().startsWith("{") ? JSON.parse(args[0]) : args[0];
          const code = r && (r.resultCode ?? r.code);
          return { paid: code == null ? null : String(code) === "1" || String(code) === "0", resultCode: code };
        } catch (e) {
          return { paid: null, resultCode: "error", error: e };
        }
      }
      if (hasMacle()) {
        try {
          const r = await window.ma.native("startPay", { rawRequest: String(rawRequest).trim(), bussinessType: "BuyGoods" });
          return { paid: !!r && String(r.resultCode) === "1", resultCode: r && r.resultCode };
        } catch (e) {
          return { paid: false, resultCode: "error", error: e };
        }
      }
      throw new Error("not-in-superapp");
    },

    /** QR scan through the SuperApp, if its API name is configured. Returns the scanned text or null. */
    async scanQR() {
      if (!hasMacle() || !cfg.scanMethod) return null;
      try {
        const r = await window.ma.native(cfg.scanMethod, {});
        return (r && (r.result || r.code || r.text || r.data)) || null;
      } catch { return null; }
    },

    /** Device location via the web API (works in most webviews if the SuperApp allows it). */
    getLocation(timeoutMs = 6000) {
      return new Promise((resolve) => {
        if (!navigator.geolocation) return resolve(null);
        const t = setTimeout(() => resolve(null), timeoutMs + 500);
        navigator.geolocation.getCurrentPosition(
          (p) => { clearTimeout(t); resolve({ lat: p.coords.latitude, lng: p.coords.longitude }); },
          () => { clearTimeout(t); resolve(null); },
          { enableHighAccuracy: false, timeout: timeoutMs, maximumAge: 300000 }
        );
      });
    },
  };
})();
