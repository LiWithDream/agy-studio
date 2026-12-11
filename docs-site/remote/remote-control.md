# Remote Control: PWA, Android & Reverse Proxy

AGY Studio Remote lets you check active threads, view diffs, approve tool prompts, upload screenshots/files, and create projects from your phone or another browser.

> **Security default**: The gateway is **off by default**, binds strictly to loopback **`127.0.0.1:18791`**, strips all raw chain-of-thought (`stripThinking: true`), and restricts branch merges to the desktop client.

![AGY Studio Remote PWA side-by-side mobile approval inbox and live thread confirmation with local loopback security boundaries](/images/demo-remote-phone-v2.png)

---

## 1. Local Gateway, QR Pairing & Pure-DOM PWA

Enable and manage the gateway from **AGY Studio Settings → Remote Control** or the CLI:

```bash
node studio/cli.mjs remote on
node studio/cli.mjs remote pair
node studio/cli.mjs remote status
node studio/cli.mjs remote devices
node studio/cli.mjs remote revoke <device-id>
```

The built-in Pure-DOM PWA ships 6 light/dark themes calibrated to **WCAG 2.1 AA** contrast (`>= 4.5:1`), native MathML LaTeX formula rendering, reversible EOS leak quarantine bars, 3-pool quota display (Gemini, Claude & optional Codex), a categorized settings drawer with configurable footer metrics (`context` / `tok/s` / `quota`), live desktop project order sync, bounded backward step-plan recovery, **remote host directory browsing & project creation** (`fs.listDirs` / `project.create`), and **sandboxed ticket-authenticated file upload/download** (`Camera` / `Image` / `File`) with hardened HTTP `Range` media-ticket streaming and file-transfer guards. Mobile and desktop interactions enforce **`>= 32px` touch targets** and keyboard **`Tab` focus traps** inside modals and sheets that automatically restore focus to the triggering control on close.

---

## 2. Native Android Client (`NativeWsWatcher`)

Source code lives under `remote/android/`. Build and locally sign your APK with JDK 17 + Android SDK:

```bash
npm run build:android
```

Key Android features:
- **Background WebSocket watcher (`NativeWsWatcher` + `KeepAliveService`)**: maintains a native encrypted connection without relying on Firebase/GCM, surfacing compact actionable notifications after a 4.5s completion debounce.
- **Per-build server & UA flags**: parameterize `AGY_SERVER_URL` and optional `AGY_REMOTE_UA_TAG` at build time for custom proxy setups.
- **6 adaptive dark/light B2 launcher icons** with Android 13+ monochrome support.
- **Verified APK build & transfer hardening**: verified clean Gradle debug assembly and Android lint checks with filename path-traversal guards and resilient service lifecycle handling.

---

## 3. Public Access: Cloudflare, Tailscale, or Self-Hosted Reverse Proxy

Never expose `127.0.0.1:18791` directly without edge authentication. Supported access modes:

- **Tailscale Serve**: bind via tailnet HTTPS (`tailscale serve --bg 18791`) restricted to your authenticated tailnet devices.
- **Cloudflare Tunnel + Access**: route your domain to `http://127.0.0.1:18791` with a Cloudflare Access policy (email OTP / IdP) in front; a bounded `cloudflared` auto-healing watchdog recovers automatically from sleep/wake or network drops, while native Android OAuth flows inside the app WebView stay isolated from third-party schemes.
- **Trusted Reverse Proxy (`trusted-proxy` for Lucky / Nginx)**: forward TLS traffic to `127.0.0.1:18791`, pass WebSocket upgrade headers, and require gateway token / proxy auth headers:

```nginx
location / {
    proxy_pass http://127.0.0.1:18791;
    proxy_http_version 1.1;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-Proto $scheme;
}
```

---

## 4. Opt-In Companion RPC Bridge

Authenticated `watcherOnly` WebSocket clients declaring `companion_rpc` can opt into a local Unix-domain socket / Windows Named Pipe bridge (`companion-rpc.sock`) forwarding strictly allowlisted typed RPC calls with metadata-only audit logs and L2 safety blocks.
