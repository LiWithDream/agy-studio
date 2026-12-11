# Remote Control: Web PWA & Native Android

Leave long coding tasks or experiments running and check in from anywhere. Approve blocked commands, send follow-up instructions, upload photos or files, and review diffs and commits from your phone, tablet, or another browser.

![AGY Studio Remote 3-column Web PWA workbench with math rendering, quotas, and mobile command approval](/images/demo-remote-phone-v2.png)

---

## Capabilities & Two Clients

AGY Studio includes two encrypted clients backed by the same local gateway:

- **Web PWA**: opens as a 3-column remote workbench on desktop and tablet screens (project & approval inbox, live thread, and quota/session inspector) and adapts cleanly to phones. Ships 6 WCAG 2.1 AA light/dark themes, native LaTeX math rendering (MathML) so experimental results stay readable on the go, 3-pool quota display (Gemini, Claude, and optional Codex), live desktop project order sync, configurable footer metrics (`context` / `tok/s` / `quota`), remote directory browsing and project creation (`fs.listDirs` / `project.create`), and ticket-authenticated file upload/download (`Camera` / `Image` / `File`) with `Range` media streaming.
- **Native Android App**: built from `remote/android/`, adding background WebSocket keep-alive (`NativeWsWatcher` + `KeepAliveService`) and actionable push notifications without relying on Firebase/GCM.

---

## Enable & Pair Locally

The gateway is off by default and binds to local loopback **`127.0.0.1:18791`**. Raw chain-of-thought is stripped on remote streams (`stripThinking: true`), and branch merges stay restricted to the desktop client.

Enable it in **AGY Studio Settings → Remote Control**, or manage pairing and devices from the CLI:

```bash
node studio/cli.mjs remote on
node studio/cli.mjs remote pair
node studio/cli.mjs remote status
node studio/cli.mjs remote devices
node studio/cli.mjs remote revoke <device-id>
```

Scan the pairing QR code (or paste the pairing token) on your phone or browser to establish an encrypted WebCrypto session.

---

## Access Outside Your Local Network

Pair the loopback gateway (`127.0.0.1:18791`) with an authenticated tunnel or reverse proxy when accessing it remotely:

- **Tailscale Serve**: expose over private tailnet HTTPS restricted to your authenticated devices:
  ```bash
  tailscale serve --bg 18791
  ```
- **Cloudflare Tunnel + Access**: point a tunnel to `http://127.0.0.1:18791` behind a Cloudflare Access policy (email OTP or IdP). A built-in `cloudflared` watchdog recovers automatically after sleep/wake or network drops.
- **Trusted Reverse Proxy (`trusted-proxy` for Nginx / Lucky)**: terminate TLS with proxy authentication and forward WebSocket headers to `127.0.0.1:18791`:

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

## Build the Native Android APK

With JDK 17 and the Android SDK installed, build and sign the APK locally:

```bash
npm run build:android
```

- **Background notifications**: `NativeWsWatcher` + `KeepAliveService` maintains a direct encrypted WebSocket connection and delivers compact actionable notifications after a 4.5s completion debounce.
- **Build-time configuration**: set `AGY_SERVER_URL` and optional `AGY_REMOTE_UA_TAG` at build time for custom HTTPS reverse proxies.
- **Adaptive icons**: includes 6 dark/light geometric launcher icons with Android 13+ monochrome support.

---

## Opt-In Companion RPC Bridge

Authenticated `watcherOnly` WebSocket clients declaring `companion_rpc` can opt into a local Unix-domain socket / Windows Named Pipe bridge (`companion-rpc.sock`) that forwards allowlisted typed RPC calls with metadata-only audit logs.
