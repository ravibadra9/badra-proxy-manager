# Badra Proxy Manager

Smart Chrome (Manifest V3) extension for managing multiple Webshare proxy accounts with:

- **Multi-Account Webshare API Sync:** Paste as many Webshare API keys as you want (plus optional manual `IP:PORT:USER:PASS` fallback).
- **Sticky Country & Location Selection:** Defaults to **US** (changeable anytime) and keeps the same proxy & city pinned until it fails or hits bandwidth limit.
- **Automatic Bandwidth & Error Failover:** Polls account usage (`stats/aggregate` + `subscription/plan`) and automatically switches to the next account when bandwidth reaches threshold (default 98%) or on proxy errors.
- **Global Fail-Closed Proxy Routing:** When ON, verifies proxy health first and routes all websites through the active proxy; turn OFF anytime for direct internet.
- **Transparent Floating HUD:** Translucent glass overlay displaying active signal, country/city, proxy IP:port, active account bandwidth, total APIs used/remaining, scope, and a **Hide** button (`Alt+Shift+H` to toggle).
- **Startup Green Signal Gate:** Immediately verifies proxy connectivity when the browser opens and shows a Green Signal confirmation screen.
- **GitHub OTA Release Checker:** Automatically checks GitHub Releases (`ravibadra9/badra-proxy-manager`) for new versions and surfaces update notifications + `.zip` download directly inside the popup and HUD.

## Install Unpacked in Chrome / Edge / Brave
1. Open `chrome://extensions`
2. Enable **Developer mode**
3. Click **Load unpacked** and select this folder
4. Open **Badra Proxy Manager**, paste your Webshare API key(s), and click **+ Add & Sync API Keys**.

## Fix in v1.0.10: one empty account no longer breaks the others
If several Webshare accounts share the same proxy IPs, Chrome kept sending the first account's login, so every account got "402 bandwidth limit". The extension now remembers which account's login each IP uses, charges the 402 to the right account, and moves on to an IP that is free. Exhausted accounts have a **↻ Retry** button. After updating, restart the browser once so Chrome forgets the old logins.

## Speed, Auto-Save & Boost (v1.0.9)
- **🚀 Boost Speed:** tests all your **USA** proxies side by side (3 samples each) and moves to the fastest one. It only changes IP when the gain is real (≥10% and ≥40 ms).
- **Auto-save API keys:** paste a Webshare key and it is saved instantly (no button needed) and re-checked in the background. Keys are kept in browser storage, in Chrome sync, and in a private backup cookie, so they come back automatically after a reinstall or wipe. **📋 Copy keys** / **⬇ Save keys file** give you your own copy.
- **Faster:** the proxy is verified before Webshare is contacted at startup, accounts sync in parallel and only lightly every 5 minutes, and the extension no longer wakes up for every image/script on every page.
- **Hands-free updates:** after the one-time folder permission, new versions install by themselves (turn off in *HUD & OTA*).

## One-Click Updates (v1.0.7+)
1. When a new release is out, the popup and HUD show **New version vX.Y.Z available — Update Now**.
2. Click **Update Now**. The updater tab downloads the release from GitHub, verifies it, writes it into the extension folder and restarts the extension.
3. The popup then shows **🎉 New version installed: vX.Y.Z**. Your API keys, proxies and settings are kept.

The first time only, Chrome asks you to pick the extension folder (the one you loaded in `chrome://extensions`) and click **Allow**. After that, updates take one click (sometimes Chrome asks for **Allow** again after a browser restart).

API keys are also backed up to your Chrome profile sync, so if you remove the extension and load the same folder again, they come back automatically.

## Publishing an OTA Update on GitHub
1. Bump `"version"` in `manifest.json` (e.g. `1.0.1`)
2. Commit and push a matching tag:
   ```bash
   git add .
   git commit -m "Release v1.0.1"
   git tag v1.0.1
   git push origin main --tags
   ```
3. GitHub Actions automatically builds `badra-proxy-manager-v1.0.1.zip` and publishes a GitHub Release. Existing extensions will automatically detect `v1.0.1`!
