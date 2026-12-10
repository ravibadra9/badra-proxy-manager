# Badra Proxy Manager

Smart Chrome (Manifest V3) extension for managing multiple Webshare proxy accounts with:

- **Multi-Account Webshare API Sync:** Paste as many Webshare API keys as you want (plus optional manual `IP:PORT:USER:PASS` fallback).
- **Sticky Country & Location Selection:** Defaults to **US** (changeable anytime) and keeps the same proxy & city pinned until it fails or hits bandwidth limit.
- **Automatic Bandwidth & Error Failover:** Polls account usage (`stats/aggregate` + `subscription/plan`) and automatically switches to the next account when bandwidth reaches threshold (default 98%) or on proxy errors.
- **Website-Scoped or Global Routing:** Defaults to **Selected Websites Only** (`muse.ai` and `studio.youtube.com`) so all other traffic stays on direct internet without wasting proxy bandwidth — switchable to **All Browser Traffic** anytime.
- **Transparent Floating HUD:** Translucent glass overlay displaying active signal, country/city, proxy IP:port, active account bandwidth, total APIs used/remaining, scope, and a **Hide** button (`Alt+Shift+H` to toggle).
- **Startup Green Signal Gate:** Immediately verifies proxy connectivity when the browser opens and shows a Green Signal confirmation screen.
- **GitHub OTA Release Checker:** Automatically checks GitHub Releases (`ravibadra9/badra-proxy-manager`) for new versions and surfaces update notifications + `.zip` download directly inside the popup and HUD.

## Install Unpacked in Chrome / Edge / Brave
1. Open `chrome://extensions`
2. Enable **Developer mode**
3. Click **Load unpacked** and select this folder
4. Open **Badra Proxy Manager**, paste your Webshare API key(s), and click **+ Add & Sync API Keys**.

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
