# 远程控制：Web PWA 与原生 Android

任务或实验在工位跑着，人可以放心离开电脑。通过手机、平板或另一台浏览器，随时审批卡住的命令、发消息调整方向、上传图片或文件、查看代码 Diff 与提交记录。

![AGY Studio 远程控制三栏 Web PWA 工作台与手机端实时命令审批界面](/images/zh/demo-remote-phone-v2.png)

---

## 核心能力与两个客户端

AGY Studio 提供两套共用本地加密网关的客户端：

- **Web PWA**：桌面与平板宽屏下呈现三栏远程工作台（项目与待审批收件箱、实时对话区、额度与会话检视栏），手机端自动适配。内置 6 套符合 WCAG 2.1 AA 对比度的明暗主题、原生 LaTeX 数学公式渲染（MathML，在路上看实验数据与推导更清晰）、三池额度展示（Gemini / Claude 及可选 Codex）、实时同步桌面端项目排序、可定制底栏指标（`context` / `tok/s` / `quota`）、远程浏览目录新建项目（`fs.listDirs` / `project.create`），以及票据鉴权文件上传/下载（支持拍照、相册、文件三合一入口与 `Range` 媒体流）。
- **原生 Android 客户端**：源码位于 `remote/android/`，支持原生后台长连接保活（`NativeWsWatcher` + `KeepAliveService`）与可点批系统通知，不依赖 Firebase/GCM 推送通道。

---

## 本地开启与扫码配对

远程网关默认关闭，仅监听本机回环 **`127.0.0.1:18791`**。发往移动端的消息始终剥离原始思维链（`stripThinking: true`），分支合入仅限在桌面端确认执行。

在桌面端 **设置 → Remote Control** 中开启，或直接使用命令行管理：

```bash
node studio/cli.mjs remote on
node studio/cli.mjs remote pair
node studio/cli.mjs remote status
node studio/cli.mjs remote devices
node studio/cli.mjs remote revoke <device-id>
```

用手机或浏览器扫码（或输入配对口令）即可建立加密会话。

---

## 外网访问配置

需要离开局域网访问时，搭配带身份验证的隧道或 HTTPS 反代指向 `127.0.0.1:18791`：

- **Tailscale Serve**：通过私人 tailnet HTTPS 访问，仅限本人已认证设备：
  ```bash
  tailscale serve --bg 18791
  ```
- **Cloudflare Tunnel + Access**：将域名隧道指向 `http://127.0.0.1:18791` 并在入口配置 Cloudflare Access 策略（邮箱 OTP 或身份商）。内置 `cloudflared` 看门狗会在睡眠唤醒或断网后自动恢复隧道。
- **自有 HTTPS 反代（Nginx / Lucky，`trusted-proxy` 模式）**：前置鉴权后反代到 `127.0.0.1:18791` 并透传 WebSocket 头：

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

## 构建原生 Android APK

安装 JDK 17 与 Android SDK 后，可在本地一键打包并签名：

```bash
npm run build:android
```

- **后台保活与通知**：`NativeWsWatcher` + `KeepAliveService` 保持加密长连接，任务停稳 4.5 秒防抖后推送可直接审批的系统通知。
- **构建期参数**：打包时可指定 `AGY_SERVER_URL` 与可选 `AGY_REMOTE_UA_TAG`，便于对接自有 HTTPS 反代。
- **自适应图标**：内置 6 套深浅几何桌面图标，兼容 Android 13+ 单色主题图标。

---

## 可选本地伴侣 RPC 桥

已认证且声明 `companion_rpc` 的 `watcherOnly` 客户端可按需连接本机 Unix Socket / Windows Named Pipe（`companion-rpc.sock`），按白名单转发强类型 RPC 请求，仅记录元数据审计日志。
