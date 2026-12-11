# 远程控制：PWA、原生 Android 与自托管反代

AGY Studio Remote 让你可以在手机或异地浏览器里实时查看对话、阅读代码 Diff、批准工具确认、拍照传文件或新建项目。

> **默认安全边界**：远程网关 **默认关闭**，仅监听本机回环 **`127.0.0.1:18791`**；流向移动端的消息始终剥离原始思考链（`stripThinking: true`），且 **分支合入 严格限定在桌面端执行**。

![AGY Studio 手机远程 PWA 审批收件箱与实时会话确认界面及本地回环安全边界](/images/zh/demo-remote-phone-v2.png)

---

## 1. 启动网关、扫码配对与 PWA

在桌面端 **AGY Studio Settings → Remote Control** 或终端中管理网关：

```bash
node studio/cli.mjs remote on
node studio/cli.mjs remote pair
node studio/cli.mjs remote status
node studio/cli.mjs remote devices
node studio/cli.mjs remote revoke <device-id>
```

PWA 端内置 6 套按 **WCAG 2.1 AA** 对比度（`>= 4.5:1`）校准的明暗主题、纯 DOM 原生 MathML 数学公式渲染、可逆 EOS 泄漏隔离条、三池额度显示（Gemini / Claude 及可选 Codex）、多级分类设置弹窗（支持定制底部 `context / tok/s / quota` 指标）、实时同步桌面端项目与排序模式、向后 4 页回溯恢复步骤计划条，以及 **远程浏览目录创建项目**（`fs.listDirs` / `project.create`）与经路径和传输边界加固的 **票据鉴权沙箱文件上传/下载**（支持拍照、相册、文件三合一入口及稳定释放的 HTTP `Range` 媒体票据流）。移动端与桌面端交互统一保障 **`>= 32px` 触控热区**，弹窗与底部抽屉均启用键盘 **`Tab` 焦点陷阱**，关闭时自动将焦点归还触发控件。

---

## 2. 原生 Android 客户端（`NativeWsWatcher`）

源码位于 `remote/android/`，装有 JDK 17 与 Android SDK 时可一键在本地打包并签名生成 APK：

```bash
npm run build:android
```

核心特性：
- **原生后台长连接保活（`NativeWsWatcher` + `KeepAliveService`）**：不依赖谷歌推送通道即可保持加密连接，并在任务停稳 4.5 秒防抖后推送可直接点批的系统通知。
- **构建期参数化**：支持在打包时指定 `AGY_SERVER_URL` 与可选 `AGY_REMOTE_UA_TAG`，方便对接自有 HTTPS 反代。
- **B2 几何自适应图标**：适配深浅两套桌面图标与 Android 13+ 单色主题图标。
- **APK 构建校验与传输加固**：通过零报错 Android Lint 与本地调试包构建验证，内置文件名路径穿越防护与稳健的后台服务状态管理。

---

## 3. 公网接入方案（Cloudflare / Tailscale / 自有反代）

严禁在无边界鉴权的情况下把本地端口直接暴露到公网。推荐以下三种安全接入方式：

- **Tailscale Serve**：通过 `tailscale serve --bg 18791` 走私人内网 HTTPS，仅限个人设备访问。
- **Cloudflare Tunnel + Access**：将域名隧道指向 `http://127.0.0.1:18791` 并在入口挂 Cloudflare Access 身份策略；内置有界 `cloudflared` 自愈看门狗可在断网或睡眠唤醒后自动恢复隧道，Android 端内置 OAuth 鉴权回调已做好协议隔离。
- **自有 Lucky / Nginx HTTPS 反代（`trusted-proxy` 模式）**：前置开启基础认证或鉴权插件后反代至 `127.0.0.1:18791`，并透传 WebSocket 头：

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

## 4. 可选本地伴侣 RPC 桥（Companion RPC）

已认证且声明 `companion_rpc` 的 `watcherOnly` 客户端可通过本机 Unix Socket / Windows Named Pipe（`companion-rpc.sock`）按白名单转发强类型伴侣请求，记录仅含元数据的审计日志并严格执行安全边界拦截。
