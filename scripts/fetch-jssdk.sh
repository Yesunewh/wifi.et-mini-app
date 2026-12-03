#!/usr/bin/env bash
# Download telebirr's Macle JS SDK into miniapp/vendor/js-sdk.min.js.
# The web (H5) mini app needs it to talk to the telebirr app (window.ma: login, payment).
# It is distributed by the developer portal, so it is not committed. Run once per checkout,
# then rebuild: docker compose up -d --build
set -euo pipefail
cd "$(dirname "$0")/.."
URL="https://developer.ethiotelecom.et/developer_tools/static/download/DevToolkit_25.9.0.zip"
TMP="$(mktemp -d)"; trap 'rm -rf "$TMP"' EXIT
echo "Downloading DevToolkit (~270 MB)…"
curl -fsSL --max-time 900 -o "$TMP/toolkit.zip" "$URL"
unzip -oq "$TMP/toolkit.zip" Macle_25.9.0_Engine_JSSDK.zip -d "$TMP"
unzip -oq "$TMP/Macle_25.9.0_Engine_JSSDK.zip" dist/js-sdk.min.js -d "$TMP"
mkdir -p miniapp/vendor
install -m 644 "$TMP/dist/js-sdk.min.js" miniapp/vendor/js-sdk.min.js
head -c 60 miniapp/vendor/js-sdk.min.js; echo
echo "Installed miniapp/vendor/js-sdk.min.js"
