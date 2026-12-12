package com.agystudio.remote

import android.annotation.SuppressLint
import android.content.Context
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import android.util.Base64
import android.webkit.CookieManager
import org.json.JSONArray
import org.json.JSONObject
import java.io.BufferedInputStream
import java.io.ByteArrayOutputStream
import java.io.DataInputStream
import java.io.InputStream
import java.io.OutputStream
import java.net.HttpURLConnection
import java.net.InetSocketAddress
import java.net.Socket
import java.net.URL
import java.security.MessageDigest
import java.security.SecureRandom
import java.time.Instant
import java.time.OffsetDateTime
import java.util.Locale
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors
import java.util.concurrent.ScheduledFuture
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import javax.net.ssl.HttpsURLConnection
import javax.net.ssl.SSLSocket
import javax.net.ssl.SSLSocketFactory

object NativeWsWatcher {
    private const val WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"
    private const val MAX_FRAME_BYTES = 4 * 1024 * 1024
    private const val SO_TIMEOUT_MS = 135_000
    private const val COMPLETION_SETTLE_MS = 4_500L
    private const val COMPLETION_COOLDOWN_MS = 20_000L
    private val AUTH_ERROR_PATTERN = Regex("access|login|cloudflare|cf_jwt", RegexOption.IGNORE_CASE)

    sealed class ChallengeResult {
        data class Ok(val nonce: String) : ChallengeResult()
        data class AuthExpired(val reason: String) : ChallengeResult()
        data class TransientError(val code: Int, val reason: String) : ChallengeResult()
    }

    private data class ConvoRec(
        val id: String,
        val title: String,
        val status: String,
        val turnActive: Boolean,
        val backgroundRunning: Boolean,
        val stepCount: Int,
        val lastModifiedTime: String,
        val projectId: String,
        val projectName: String,
        val parentConversationId: String,
        val waitingCount: Int,
        val waitingSig: String,
        val waitingIsQuestion: Boolean,
        val waitingDetail: String,
        val lastReplyPreview: String
    )

    private data class PrevState(
        val running: Boolean,
        val waitingCount: Int,
        val waitingSig: String,
        val stepCount: Int
    )

    private data class CodexThreadRec(
        val id: String,
        val title: String,
        val projectId: String,
        val projectName: String,
        val status: String,
        val running: Boolean,
        val waitingCount: Int,
        val unread: Boolean,
        val lastReplyPreview: String,
        val lastModifiedTime: Long = 0L,
        val archived: Boolean = false
    )

    private data class KeepAliveItem(
        val targetId: String,
        val waitingCount: Int,
        val running: Boolean,
        val unread: Boolean,
        val modifiedMs: Long
    )

    private val runningFlag = AtomicBoolean(false)
    private val random = SecureRandom()
    private val writeLock = Any()
    private val fgLock = Object()
    private val scheduler = Executors.newSingleThreadScheduledExecutor()
    private val companionExecutor = Executors.newFixedThreadPool(2) { r ->
        Thread(r, "AGY-CompanionRpc").apply { isDaemon = true }
    }

    @SuppressLint("StaticFieldLeak")
    @Volatile
    private var appCtx: Context? = null
    @Volatile
    private var appInForeground: Boolean = MainActivity.isInForeground
    @Volatile
    private var workerThread: Thread? = null
    @Volatile
    private var activeSocket: Socket? = null
    @Volatile
    private var seeded = false
    @Volatile
    private var lastSeq: Long = 0L
    @Volatile
    private var lastEpoch: String = ""
    @Volatile
    private var connHint: String = ""
    @Volatile
    private var authHalted: Boolean = false
    @Volatile
    private var authHaltReason: String = ""
    @Volatile
    private var authExpiredNotified: Boolean = false
    @Volatile
    private var networkCallbackRegistered: Boolean = false
    @Volatile
    private var lastBgNetworkHandle: Long = -1L
    @Volatile
    private var lastBgTransport: String = ""
    @Volatile
    private var networkChangedFlag: Boolean = false

    private val bgNetworkCallback = object : ConnectivityManager.NetworkCallback() {
        override fun onAvailable(network: Network) {
            val handle = network.networkHandle
            val prevHandle = lastBgNetworkHandle
            lastBgNetworkHandle = handle
            val cm = appCtx?.getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager
            val nextTransport = runCatching { transportLabel(cm?.getNetworkCapabilities(network)) }.getOrDefault("")
            if (nextTransport.isNotEmpty()) lastBgTransport = nextTransport
            if (!appInForeground && prevHandle != handle) {
                notifyNetworkAvailable()
            }
        }

        override fun onLost(network: Network) {
            if (lastBgNetworkHandle == network.networkHandle) {
                lastBgNetworkHandle = -1L
                lastBgTransport = "none"
            }
        }

        override fun onCapabilitiesChanged(network: Network, networkCapabilities: NetworkCapabilities) {
            val handle = network.networkHandle
            val nextTransport = transportLabel(networkCapabilities)
            val prevHandle = lastBgNetworkHandle
            val prevTransport = lastBgTransport
            lastBgNetworkHandle = handle
            if (nextTransport.isNotEmpty()) lastBgTransport = nextTransport
            val hasInternet = nextTransport.isNotEmpty() && nextTransport != "none"
            val changed = prevHandle != handle || (nextTransport != prevTransport && prevTransport.isNotEmpty())
            if (!appInForeground && hasInternet && changed) {
                notifyNetworkAvailable()
            }
        }
    }

    private val conversations = ConcurrentHashMap<String, ConvoRec>()
    private val projectsById = ConcurrentHashMap<String, String>()
    private val prevStateById = ConcurrentHashMap<String, PrevState>()
    private val pendingCompletions = ConcurrentHashMap<String, ScheduledFuture<*>>()
    private val lastCompletedNotifAt = ConcurrentHashMap<String, Long>()
    private val unreadIds = ConcurrentHashMap.newKeySet<String>()

    private val codexProjects = ConcurrentHashMap<String, String>()
    private val codexThreads = ConcurrentHashMap<String, CodexThreadRec>()
    private val codexKnownInboxIds = ConcurrentHashMap.newKeySet<String>()
    private val codexPendingInboxThreads = ConcurrentHashMap<String, String>()
    private val codexCompletionTimers = ConcurrentHashMap<String, ScheduledFuture<*>>()
    private val codexLastNotifiedAt = ConcurrentHashMap<String, Long>()
    private val codexUnreadIds = ConcurrentHashMap.newKeySet<String>()

    fun start(context: Context) {
        val ctx = context.applicationContext
        appCtx = ctx
        appInForeground = MainActivity.isInForeground
        authHalted = false
        authHaltReason = ""
        authExpiredNotified = false
        networkChangedFlag = false
        registerNetworkCallback(ctx)
        if (!runningFlag.compareAndSet(false, true)) {
            wakeLoop()
            return
        }
        val t = Thread({ runLoop() }, "AGY-NativeWsWatcher").apply {
            isDaemon = true
        }
        workerThread = t
        try {
            t.start()
        } catch (_: Throwable) {
            workerThread = null
            runningFlag.set(false)
        }
    }

    fun stop() {
        runningFlag.set(false)
        unregisterNetworkCallback()
        cancelAllPendingCompletions()
        closeActiveSocket()
        wakeLoop()
        workerThread?.interrupt()
        workerThread = null
        seeded = false
        lastSeq = 0L
        lastEpoch = ""
        authHalted = false
        authHaltReason = ""
        authExpiredNotified = false
        networkChangedFlag = false
        lastBgNetworkHandle = -1L
        lastBgTransport = ""
        conversations.clear()
        prevStateById.clear()
        lastCompletedNotifAt.clear()
        unreadIds.clear()
        codexProjects.clear()
        codexThreads.clear()
        codexKnownInboxIds.clear()
        codexPendingInboxThreads.clear()
        codexLastNotifiedAt.clear()
        codexUnreadIds.clear()
    }

    fun setAppForeground(inForeground: Boolean) {
        appInForeground = inForeground
        if (inForeground) {
            // Pause native watcher socket immediately while WebView owns the foreground connection
            authExpiredNotified = false
            cancelAllPendingCompletions()
            closeActiveSocket()
            seeded = false
            lastSeq = 0L
            lastEpoch = ""
        } else {
            authHalted = false
            authHaltReason = ""
            wakeLoop()
        }
    }

    fun kickReconnect() {
        if (!runningFlag.get() || appInForeground) return
        authHalted = false
        authHaltReason = ""
        if (activeSocket == null) {
            wakeLoop()
            workerThread?.interrupt()
        }
    }

    fun notifyNetworkAvailable() {
        if (!runningFlag.get() || appInForeground || authHalted) return
        networkChangedFlag = true
        wakeLoop()
        if (activeSocket == null) {
            workerThread?.interrupt()
        }
    }

    private fun transportLabel(caps: NetworkCapabilities?): String {
        if (caps == null) return ""
        if (!caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)) return "none"
        val base = when {
            caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) -> "wifi"
            caps.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR) -> "cellular"
            caps.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET) -> "ethernet"
            else -> "other"
        }
        return if (caps.hasTransport(NetworkCapabilities.TRANSPORT_VPN)) "$base+vpn" else base
    }

    private fun registerNetworkCallback(ctx: Context) {
        if (networkCallbackRegistered) return
        val cm = ctx.getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager ?: return
        runCatching {
            val active = cm.activeNetwork
            if (active != null) {
                lastBgNetworkHandle = active.networkHandle
                lastBgTransport = transportLabel(cm.getNetworkCapabilities(active))
            }
            cm.registerDefaultNetworkCallback(bgNetworkCallback)
            networkCallbackRegistered = true
        }
    }

    private fun unregisterNetworkCallback() {
        if (!networkCallbackRegistered) return
        networkCallbackRegistered = false
        val ctx = appCtx ?: return
        val cm = ctx.getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager ?: return
        runCatching {
            cm.unregisterNetworkCallback(bgNetworkCallback)
        }
    }

    fun markRead(cid: String) {
        val (clean, engine) = NotificationHelper.parseTarget(cid, "")
        if (clean.isEmpty()) return
        if (engine != "codex") {
            unreadIds.remove(clean)
        }
        if (engine != "agy") {
            codexUnreadIds.remove(clean)
            codexThreads[clean]?.let { cur ->
                if (cur.unread) {
                    codexThreads[clean] = cur.copy(unread = false)
                }
            }
        }
    }

    private fun wakeLoop() {
        synchronized(fgLock) {
            fgLock.notifyAll()
        }
    }

    private fun cancelPendingCompletion(cid: String) {
        val fut = pendingCompletions.remove(cid)
        runCatching { fut?.cancel(false) }
    }

    private fun cancelCodexCompletion(threadId: String) {
        val fut = codexCompletionTimers.remove(threadId)
        runCatching { fut?.cancel(false) }
    }

    private fun cancelAllPendingCompletions() {
        for (cid in pendingCompletions.keys.toList()) {
            cancelPendingCompletion(cid)
        }
        for (tid in codexCompletionTimers.keys.toList()) {
            cancelCodexCompletion(tid)
        }
    }

    private fun closeActiveSocket() {
        val sock = activeSocket
        activeSocket = null
        runCatching { sock?.close() }
    }

    private fun runLoop() {
        var backoffMs = 2_000L
        try {
            while (runningFlag.get()) {
                if (appInForeground) {
                    synchronized(fgLock) {
                        while (runningFlag.get() && appInForeground) {
                            try {
                                fgLock.wait(60_000L)
                            } catch (_: InterruptedException) {
                                break
                            }
                        }
                    }
                    backoffMs = 2_000L
                    continue
                }

                if (authHalted) {
                    synchronized(fgLock) {
                        while (runningFlag.get() && !appInForeground && authHalted) {
                            try {
                                fgLock.wait(60_000L)
                            } catch (_: InterruptedException) {
                                break
                            }
                        }
                    }
                    backoffMs = 2_000L
                    continue
                }

                val ctx = appCtx ?: break
                val deviceId = ServerPrefs.getDeviceId(ctx)
                val serverUrl = ServerPrefs.getServerUrl(ctx).trimEnd('/')
                if (deviceId.isEmpty() || serverUrl.isEmpty() || serverUrl.contains("example.invalid")) {
                    connHint = "待同步"
                    pushKeepAliveIfBackground(ctx)
                    sleepInterruptibly(8_000L)
                    continue
                }

                try {
                    networkChangedFlag = false
                    if (lastEpoch.isEmpty() || lastSeq <= 0L) {
                        seeded = false
                    }
                    connHint = "连接中"
                    pushKeepAliveIfBackground(ctx)
                    val connectedOk = connectAndReadSession(ctx, serverUrl, deviceId)
                    if (connectedOk) {
                        backoffMs = 2_000L
                    }
                } catch (_: InterruptedException) {
                    if (!runningFlag.get()) break
                } catch (_: Exception) {
                    // Handled via backoff below
                } catch (_: Throwable) {
                    // Exit loop on JVM Error so finally clears runningFlag instead of permanently wedging watcher
                    break
                } finally {
                    closeActiveSocket()
                }

                if (!runningFlag.get() || appInForeground || authHalted) continue
                if (networkChangedFlag) {
                    networkChangedFlag = false
                    backoffMs = 2_000L
                    continue
                }
                connHint = "重连中"
                pushKeepAliveIfBackground(ctx)
                sleepInterruptibly(backoffMs)
                if (networkChangedFlag) {
                    networkChangedFlag = false
                    backoffMs = 2_000L
                } else {
                    backoffMs = (backoffMs * 2L).coerceAtMost(30_000L)
                }
            }
        } catch (_: Throwable) {
            // Ensure unexpected Throwable never leaks past finally cleanup
        } finally {
            closeActiveSocket()
            if (workerThread === Thread.currentThread()) {
                workerThread = null
                runningFlag.set(false)
            }
        }
    }

    private fun sleepInterruptibly(ms: Long) {
        synchronized(fgLock) {
            if (!runningFlag.get() || appInForeground || authHalted || networkChangedFlag) return
            try {
                fgLock.wait(ms)
            } catch (_: InterruptedException) {
            }
        }
    }

    private fun fetchChallengeNonce(serverUrl: String, cookie: String): ChallengeResult {
        val url = URL("$serverUrl/api/auth/challenge")
        val conn = (url.openConnection() as HttpURLConnection).apply {
            requestMethod = "GET"
            instanceFollowRedirects = false
            connectTimeout = 8_000
            readTimeout = 10_000
            setRequestProperty("Accept", "application/json")
            if (BuildConfig.REMOTE_UA_TAG.isNotEmpty()) {
                setRequestProperty("User-Agent", BuildConfig.REMOTE_UA_TAG)
            }
            if (cookie.isNotBlank()) {
                setRequestProperty("Cookie", cookie)
            }
        }
        return try {
            val code = conn.responseCode
            when (code) {
                301, 302, 303, 307, 308 -> ChallengeResult.AuthExpired("http_${code}")
                401, 403 -> {
                    val ct = conn.contentType.orEmpty().lowercase(Locale.US)
                    if (ct.contains("text/html")) {
                        return ChallengeResult.AuthExpired("http_${code}")
                    }
                    val errBody = runCatching {
                        (conn.errorStream ?: conn.inputStream)
                            ?.bufferedReader(Charsets.UTF_8)
                            ?.use { it.readText() }
                            .orEmpty()
                    }.getOrDefault("")
                    val errCode = runCatching { JSONObject(errBody).optString("error", "").trim() }.getOrDefault("")
                    val isCfEdge = conn.getHeaderField("Server").orEmpty().contains("cloudflare", ignoreCase = true) ||
                        conn.getHeaderField("CF-RAY") != null
                    if (code == 401 ||
                        errCode.isEmpty() ||
                        AUTH_ERROR_PATTERN.containsMatchIn(errCode) ||
                        isCfEdge
                    ) {
                        ChallengeResult.AuthExpired("http_${code}")
                    } else {
                        ChallengeResult.TransientError(code, errCode)
                    }
                }
                502, 503, 504, in 520..524, 530, in 500..599 -> ChallengeResult.TransientError(code, "http_${code}")
                HttpURLConnection.HTTP_OK -> {
                    val ct = conn.contentType.orEmpty().lowercase(Locale.US)
                    if (ct.contains("text/html")) {
                        return ChallengeResult.AuthExpired("html_login_page")
                    }
                    val body = conn.inputStream.bufferedReader(Charsets.UTF_8).use { it.readText() }
                    if (body.trimStart().startsWith("<")) {
                        return ChallengeResult.AuthExpired("html_login_page")
                    }
                    val json = runCatching { JSONObject(body) }.getOrNull()
                        ?: return ChallengeResult.TransientError(code, "invalid_challenge")
                    if (!json.optBoolean("ok", false)) {
                        return ChallengeResult.TransientError(code, "invalid_challenge")
                    }
                    val nonce = json.optString("nonce", "").trim()
                    if (nonce.isEmpty()) {
                        ChallengeResult.TransientError(code, "invalid_challenge")
                    } else {
                        ChallengeResult.Ok(nonce)
                    }
                }
                else -> ChallengeResult.TransientError(code, "http_${code}")
            }
        } finally {
            conn.disconnect()
        }
    }

    private fun connectAndReadSession(ctx: Context, serverUrl: String, deviceId: String): Boolean {
        val parsed = URL(serverUrl)
        val isTls = parsed.protocol.equals("https", ignoreCase = true)
        val host = parsed.host
        val isLoopback = host.equals("127.0.0.1") ||
            host.equals("localhost", ignoreCase = true) ||
            host.equals("::1") ||
            host.equals("[::1]")
        if (!isTls && !isLoopback) {
            return false
        }
        val port = if (parsed.port > 0) parsed.port else if (isTls) 443 else 80
        val defaultPort = if (isTls) 443 else 80
        val hostHeader = if (port == defaultPort) host else "$host:$port"
        val canonicalOrigin = "${parsed.protocol.lowercase(Locale.US)}://$hostHeader"

        val cookie = runCatching { CookieManager.getInstance().getCookie(serverUrl).orEmpty() }.getOrDefault("")
        val nonce = when (val ch = fetchChallengeNonce(serverUrl, cookie)) {
            is ChallengeResult.Ok -> ch.nonce
            is ChallengeResult.AuthExpired -> {
                authHalted = true
                authHaltReason = "auth_expired"
                connHint = "需重登"
                pushKeepAliveIfBackground(ctx)
                if (!authExpiredNotified) {
                    authExpiredNotified = true
                    NotificationHelper.showNotification(
                        ctx,
                        "AGY Remote 登录态已过期",
                        "点击打开应用重新验证 Cloudflare Access",
                        "agy_auth_expired",
                        "approval",
                        ""
                    )
                }
                return false
            }
            is ChallengeResult.TransientError -> return false
        }
        // Send tracked lastSeq/lastEpoch when available for incremental ring replay on reconnect
        val helloSeq = if (lastEpoch.isNotEmpty() && lastSeq > 0L) lastSeq else 0L
        val helloEpoch = if (helloSeq > 0L) lastEpoch else ""
        val signedText = "maga-remote/1:hello:$nonce:$deviceId:$helloSeq:$helloEpoch"
        val sig = NativeCrypto.signP1363Base64Url(signedText) ?: return false

        val socket: Socket = if (isTls) {
            val raw = Socket()
            raw.connect(InetSocketAddress(host, port), 10_000)
            val ssl = (SSLSocketFactory.getDefault() as SSLSocketFactory)
                .createSocket(raw, host, port, true) as SSLSocket
            ssl.soTimeout = SO_TIMEOUT_MS
            ssl.startHandshake()
            if (!HttpsURLConnection.getDefaultHostnameVerifier().verify(host, ssl.session)) {
                runCatching { ssl.close() }
                return false
            }
            ssl
        } else {
            Socket().apply {
                connect(InetSocketAddress(host, port), 10_000)
                soTimeout = SO_TIMEOUT_MS
            }
        }

        if (!runningFlag.get() || appInForeground) {
            runCatching { socket.close() }
            return false
        }

        activeSocket = socket
        val input = BufferedInputStream(socket.getInputStream(), 16384)
        val output = socket.getOutputStream()

        val keyBytes = ByteArray(16).also { random.nextBytes(it) }
        val wsKey = Base64.encodeToString(keyBytes, Base64.NO_WRAP)
        val expectedAccept = Base64.encodeToString(
            MessageDigest.getInstance("SHA-1").digest((wsKey + WS_GUID).toByteArray(Charsets.US_ASCII)),
            Base64.NO_WRAP
        )

        val req = StringBuilder()
            .append("GET /ws HTTP/1.1\r\n")
            .append("Host: ").append(hostHeader).append("\r\n")
            .append("Upgrade: websocket\r\n")
            .append("Connection: Upgrade\r\n")
            .append("Sec-WebSocket-Key: ").append(wsKey).append("\r\n")
            .append("Sec-WebSocket-Version: 13\r\n")
            .append("Origin: ").append(canonicalOrigin).append("\r\n")
        if (BuildConfig.REMOTE_UA_TAG.isNotEmpty()) {
            req.append("User-Agent: ").append(BuildConfig.REMOTE_UA_TAG).append("\r\n")
        }
        if (cookie.isNotBlank()) {
            req.append("Cookie: ").append(cookie).append("\r\n")
        }
        req.append("\r\n")
        output.write(req.toString().toByteArray(Charsets.US_ASCII))
        output.flush()

        val statusLine = readAsciiLine(input) ?: return false
        if (!statusLine.contains(" 101 ")) return false
        var acceptHeader = ""
        while (true) {
            val line = readAsciiLine(input) ?: return false
            if (line.isEmpty()) break
            val colon = line.indexOf(':')
            if (colon > 0) {
                val name = line.substring(0, colon).trim()
                if (name.equals("Sec-WebSocket-Accept", ignoreCase = true)) {
                    acceptHeader = line.substring(colon + 1).trim()
                }
            }
        }
        if (acceptHeader != expectedAccept) return false

        // Handshake sends tracked lastSeq/lastEpoch matching signedText for incremental replay
        val hello = JSONObject().apply {
            put("type", "hello")
            put("protocol", "maga-remote/1")
            put("deviceId", deviceId)
            put("nonce", nonce)
            put("signature", sig)
            put("lastSeq", helloSeq)
            put("lastEpoch", helloEpoch)
            put("watcher", true)
            if (CompanionSocketClient.isAvailable()) {
                put("capabilities", JSONArray().put("companion_rpc"))
            }
        }
        sendTextFrame(output, hello.toString())

        var gotWelcome = false
        val dataIn = DataInputStream(input)
        val fragBuf = ByteArrayOutputStream()
        var fragOpcode = -1

        while (runningFlag.get() && !appInForeground && !socket.isClosed) {
            val b0 = dataIn.read()
            if (b0 < 0) break
            val b1 = dataIn.read()
            if (b1 < 0) break

            val fin = (b0 and 0x80) != 0
            val opcode = b0 and 0x0F
            val masked = (b1 and 0x80) != 0
            var len = (b1 and 0x7F).toLong()
            if (len == 126L) {
                len = dataIn.readUnsignedShort().toLong()
            } else if (len == 127L) {
                len = dataIn.readLong()
            }
            if (len < 0L || len > MAX_FRAME_BYTES) break

            val maskKey = if (masked) ByteArray(4).also { dataIn.readFully(it) } else null
            val payload = ByteArray(len.toInt())
            if (payload.isNotEmpty()) {
                dataIn.readFully(payload)
                if (maskKey != null) {
                    for (i in payload.indices) {
                        payload[i] = (payload[i].toInt() xor maskKey[i and 3].toInt()).toByte()
                    }
                }
            }

            when (opcode) {
                0x8 -> break // Close
                0x9 -> sendFrame(output, 0xA, payload) // Server control Ping (20s normal / 60s watcher = 3x20s tick) -> Pong
                0xA -> { /* Pong */ }
                0x1, 0x0 -> {
                    if (opcode == 0x1) {
                        fragBuf.reset()
                        fragOpcode = 0x1
                    }
                    if (fragOpcode == 0x1) {
                        if (fragBuf.size() + payload.size > MAX_FRAME_BYTES) break
                        fragBuf.write(payload)
                        if (fin) {
                            val text = fragBuf.toString(Charsets.UTF_8.name())
                            fragBuf.reset()
                            fragOpcode = -1
                            if (handleServerMessage(ctx, output, text)) {
                                gotWelcome = true
                            }
                        }
                    }
                }
            }
        }
        return gotWelcome
    }

    private fun readAsciiLine(input: InputStream): String? {
        val sb = StringBuilder()
        while (true) {
            val ch = input.read()
            if (ch < 0) return if (sb.isEmpty()) null else sb.toString()
            if (ch == '\n'.code) {
                if (sb.isNotEmpty() && sb[sb.length - 1] == '\r') {
                    sb.setLength(sb.length - 1)
                }
                return sb.toString()
            }
            if (sb.length < 4096) sb.append(ch.toChar())
        }
    }

    private fun sendTextFrame(output: OutputStream, text: String) {
        sendFrame(output, 0x1, text.toByteArray(Charsets.UTF_8))
    }

    private fun sendFrame(output: OutputStream, opcode: Int, payload: ByteArray) {
        synchronized(writeLock) {
            val len = payload.size
            val header = ByteArrayOutputStream(14)
            header.write(0x80 or (opcode and 0x0F))
            when {
                len < 126 -> header.write(0x80 or len)
                len <= 0xFFFF -> {
                    header.write(0x80 or 126)
                    header.write((len ushr 8) and 0xFF)
                    header.write(len and 0xFF)
                }
                else -> {
                    header.write(0x80 or 127)
                    val l = len.toLong()
                    for (shift in 56 downTo 0 step 8) {
                        header.write(((l ushr shift) and 0xFFL).toInt())
                    }
                }
            }
            val mask = ByteArray(4).also { random.nextBytes(it) }
            header.write(mask)
            val masked = ByteArray(len)
            for (i in 0 until len) {
                masked[i] = (payload[i].toInt() xor mask[i and 3].toInt()).toByte()
            }
            output.write(header.toByteArray())
            if (masked.isNotEmpty()) output.write(masked)
            output.flush()
        }
    }

    // Returns true when an initial-sync frame ("welcome" or valid "deltas" replay) establishes the session.
    private fun handleServerMessage(ctx: Context, output: OutputStream, text: String): Boolean {
        val msg = runCatching { JSONObject(text) }.getOrNull() ?: return false
        when (msg.optString("type", "")) {
            "ping" -> {
                val pong = JSONObject().apply {
                    put("type", "pong")
                    put("ts", msg.optLong("ts", System.currentTimeMillis()))
                }
                runCatching { sendTextFrame(output, pong.toString()) }
                return false
            }
            "welcome" -> {
                connHint = ""
                authHaltReason = ""
                authExpiredNotified = false
                val overflowed =
                    msg.optBoolean("overflow", false) ||
                        msg.optBoolean("resyncRequired", false) ||
                        msg.optBoolean("replayOverflow", false)
                if (overflowed) {
                    lastEpoch = ""
                    lastSeq = 0L
                    seeded = false
                    closeActiveSocket()
                    return false
                }
                lastEpoch = msg.optString("epoch", "").trim()
                lastSeq = msg.optLong("seq", 0L).coerceAtLeast(0L)
                cancelAllPendingCompletions()
                ingestProjects(msg.optJSONArray("projects"))
                conversations.clear()
                val arr = msg.optJSONArray("conversations")
                if (arr != null) {
                    for (i in 0 until arr.length()) {
                        val obj = arr.optJSONObject(i) ?: continue
                        val rec = parseConvo(obj) ?: continue
                        conversations[rec.id] = rec
                    }
                }
                observeSnapshot(ctx, isInitialSeed = true)
                seedCodexFromWelcome(msg)
                seeded = true
                pushKeepAliveIfBackground(ctx)
                return true
            }
            "delta" -> {
                val epoch = msg.optString("epoch", "").trim()
                if (epoch.isNotEmpty()) {
                    if (lastEpoch.isNotEmpty() && epoch != lastEpoch) {
                        lastSeq = 0L
                        lastEpoch = ""
                        seeded = false
                        closeActiveSocket()
                        return false
                    }
                    lastEpoch = epoch
                }
                val seq = msg.optLong("seq", -1L)
                if (seq > lastSeq) {
                    lastSeq = seq
                }
                handleSingleDelta(ctx, msg)
                return false
            }
            "deltas" -> {
                if (msg.optBoolean("overflow", false) ||
                    msg.optBoolean("resyncRequired", false) ||
                    msg.optBoolean("replayOverflow", false)
                ) {
                    lastSeq = 0L
                    lastEpoch = ""
                    seeded = false
                    closeActiveSocket()
                    return false
                }
                val epoch = msg.optString("epoch", "").trim()
                if (epoch.isNotEmpty() && lastEpoch.isNotEmpty() && epoch != lastEpoch) {
                    lastSeq = 0L
                    lastEpoch = ""
                    seeded = false
                    closeActiveSocket()
                    return false
                }
                val arr = msg.optJSONArray("items") ?: return false
                connHint = ""
                authHaltReason = ""
                authExpiredNotified = false
                if (epoch.isNotEmpty()) {
                    lastEpoch = epoch
                }
                val envelopeSeq = msg.optLong("seq", -1L)
                if (envelopeSeq > lastSeq) {
                    lastSeq = envelopeSeq
                }
                for (i in 0 until arr.length()) {
                    val d = arr.optJSONObject(i) ?: continue
                    val itemSeq = d.optLong("seq", -1L)
                    if (itemSeq > lastSeq) {
                        lastSeq = itemSeq
                    }
                    handleSingleDelta(ctx, d)
                }
                seeded = true
                pushKeepAliveIfBackground(ctx)
                return true
            }
            "companion.req" -> {
                val reqId = msg.optString("reqId", "").trim()
                val tool = msg.optString("tool", "").trim()
                val args = msg.optJSONObject("args") ?: JSONObject()
                if (reqId.isNotEmpty() && tool.isNotEmpty()) {
                    companionExecutor.execute {
                        val res = CompanionSocketClient.call(reqId, tool, args)
                        val reply = JSONObject().apply {
                            put("type", "companion.res")
                            put("reqId", reqId)
                            put("ok", res.optBoolean("ok", false))
                            if (res.optBoolean("ok", false)) {
                                put("result", res.optJSONObject("result") ?: JSONObject())
                            } else {
                                put("error_code", res.optString("error_code", "E_ROOTD"))
                                put("error", res.optString("error", "companion error"))
                            }
                        }
                        runCatching { sendTextFrame(output, reply.toString()) }
                    }
                }
                return false
            }
            "error" -> {
                val err = msg.optString("error", "")
                if (err == "watcher_not_bound" || err == "device_revoked" || err == "unknown_device") {
                    authHalted = true
                    authHaltReason = err
                    connHint = if (err == "watcher_not_bound") "待绑定" else "需配对"
                    pushKeepAliveIfBackground(ctx)
                    closeActiveSocket()
                }
                return false
            }
        }
        return false
    }

    private fun handleSingleDelta(ctx: Context, frame: JSONObject) {
        val kind = frame.optString("kind", "")
        when (kind) {
            "summaries" -> {
                val data = frame.optJSONObject("data") ?: return
                handleAgySummariesDelta(ctx, data)
            }
            "codex_projects" -> {
                val dataObj = frame.optJSONObject("data")
                val projectsArr = dataObj?.optJSONArray("projects")
                    ?: frame.optJSONArray("data")
                    ?: frame.optJSONArray("projects")
                ingestCodexProjects(projectsArr)
            }
            "codex_summaries" -> {
                val data = frame.optJSONObject("data") ?: return
                handleCodexSummariesDelta(ctx, data)
            }
            "codex_turn" -> {
                val data = frame.optJSONObject("data") ?: return
                handleCodexTurnDelta(ctx, data)
            }
            "codex_inbox" -> {
                val data = frame.optJSONObject("data") ?: return
                handleCodexInboxDelta(ctx, data)
            }
        }
    }

    private fun handleAgySummariesDelta(ctx: Context, data: JSONObject) {

        ingestProjects(data.optJSONArray("projects"))

        val changed = data.optJSONArray("changed")
        if (changed != null) {
            for (i in 0 until changed.length()) {
                val obj = changed.optJSONObject(i) ?: continue
                val rec = parseConvo(obj) ?: continue
                conversations[rec.id] = rec
            }
        }
        val removed = data.optJSONArray("removed")
        if (removed != null) {
            for (i in 0 until removed.length()) {
                val id = removed.optString(i, "").trim()
                if (id.isNotEmpty()) {
                    cancelPendingCompletion(id)
                    conversations.remove(id)
                    prevStateById.remove(id)
                    unreadIds.remove(id)
                }
            }
        }

        observeSnapshot(ctx, isInitialSeed = !seeded)
        seeded = true
        pushKeepAliveIfBackground(ctx)
    }

    private fun ingestProjects(arr: JSONArray?) {
        if (arr == null) return
        for (i in 0 until arr.length()) {
            val p = arr.optJSONObject(i) ?: continue
            val id = p.optString("id", "").trim()
            val name = p.optString("name", "").trim()
            if (id.isNotEmpty() && name.isNotEmpty()) {
                projectsById[id] = name
            }
        }
    }

    private fun parseConvo(obj: JSONObject): ConvoRec? {
        val id = obj.optString("id", "").trim()
        if (id.isEmpty()) return null
        val prev = conversations[id]
        val title = obj.optString("title", "").trim()
            .ifEmpty { obj.optString("summary", "").trim() }
            .ifEmpty { prev?.title.orEmpty() }
            .ifEmpty { id.take(8) }
        val status = obj.optString("status", prev?.status ?: "IDLE").trim().uppercase(Locale.US)
        val turnActive = if (obj.has("turnActive")) obj.optBoolean("turnActive", false) else isRunningStatus(status)
        val bgRunning = if (obj.has("backgroundRunning")) obj.optBoolean("backgroundRunning", false) else false
        val stepCount = obj.optInt("stepCount", prev?.stepCount ?: 0)
        val lastMod = obj.optString("lastModifiedTime", prev?.lastModifiedTime ?: "").trim()
        val projectId = obj.optString("projectId", prev?.projectId ?: "").trim()
        val projectName = obj.optString("projectName", "").trim()
            .ifEmpty { projectsById[projectId].orEmpty() }
            .ifEmpty { prev?.projectName.orEmpty() }
        val parentId = obj.optString("parentConversationId", prev?.parentConversationId ?: "").trim()
        val lastReplyPreview = obj.optString("lastReplyPreview", prev?.lastReplyPreview ?: "").trim()

        val ownWait = obj.optJSONArray("waitingSteps")
        val subWait = obj.optJSONArray("waitingSubagents")
        var waitCount = ownWait?.length() ?: 0
        val sigParts = mutableListOf<String>()
        var firstWaitObj: JSONObject? = if (ownWait != null && ownWait.length() > 0) ownWait.optJSONObject(0) else null
        if (ownWait != null) {
            for (i in 0 until ownWait.length()) {
                val w = ownWait.optJSONObject(i) ?: continue
                sigParts.add("${w.optInt("stepIndex", i)}:${w.optString("interactionCase", "")}:${w.optString("toolName", "")}:${w.optString("commandLine", "")}")
            }
        }
        if (subWait != null) {
            for (i in 0 until subWait.length()) {
                val sub = subWait.optJSONObject(i) ?: continue
                val sw = sub.optJSONArray("waitingSteps") ?: continue
                waitCount += sw.length()
                for (j in 0 until sw.length()) {
                    val w = sw.optJSONObject(j) ?: continue
                    sigParts.add("s:${sub.optString("id", "")}:${w.optInt("stepIndex", j)}:${w.optString("interactionCase", "")}:${w.optString("commandLine", "")}")
                    if (firstWaitObj == null) firstWaitObj = w
                }
            }
        }
        val waitIsQuestion = firstWaitObj?.optString("interactionCase", "") == "askQuestion"
        val waitDetail = buildWaitingDetail(firstWaitObj, waitCount)
        return ConvoRec(
            id = id,
            title = title,
            status = status,
            turnActive = turnActive,
            backgroundRunning = bgRunning,
            stepCount = stepCount,
            lastModifiedTime = lastMod,
            projectId = projectId,
            projectName = projectName,
            parentConversationId = parentId,
            waitingCount = waitCount,
            waitingSig = sigParts.joinToString("|"),
            waitingIsQuestion = waitIsQuestion,
            waitingDetail = waitDetail,
            lastReplyPreview = lastReplyPreview
        )
    }

    private fun buildWaitingDetail(first: JSONObject?, total: Int): String {
        val base = when {
            first == null -> "需要确认桌面端操作"
            first.optString("interactionCase", "") == "askQuestion" -> {
                val qs = first.optJSONArray("questions")
                val qText = qs?.optJSONObject(0)?.optString("question", "").orEmpty().trim()
                if (qText.isNotEmpty()) "等待回答：$qText" else "等待回答问题"
            }
            first.optString("commandLine", "").trim().isNotEmpty() -> {
                "等待执行：${first.optString("commandLine", "").trim()}"
            }
            else -> {
                val tool = first.optString("toolName", "").trim()
                val act = first.optString("action", "").trim()
                val joined = listOf(tool, act).filter { it.isNotEmpty() }.joinToString(" · ")
                if (joined.isNotEmpty()) "等待确认：$joined" else "需要确认桌面端操作"
            }
        }
        return if (total > 1) "$base（共 $total 项）" else base
    }

    private fun isRunningStatus(status: String): Boolean {
        return status.contains("RUN") || status.contains("BUSY") || status.contains("PEND")
    }

    private fun emitCompletionNotification(ctx: Context, rec: ConvoRec) {
        if (appInForeground || !runningFlag.get() || !ServerPrefs.isAlertsEnabled(ctx)) return
        val nowMs = System.currentTimeMillis()
        val prevTs = lastCompletedNotifAt[rec.id] ?: 0L
        if (nowMs - prevTs < COMPLETION_COOLDOWN_MS) return
        lastCompletedNotifAt[rec.id] = nowMs

        val includeProj = ServerPrefs.isAlertIncludeProject(ctx)
        val proj = rec.projectName.ifEmpty { projectsById[rec.projectId].orEmpty() }
        val title = when {
            rec.status.contains("ERROR") -> "⚠ 执行出错"
            rec.status.contains("CANCEL") -> "⏹ 任务已取消"
            else -> "✓ 任务已完成"
        }
        val detail = when {
            rec.lastReplyPreview.isNotEmpty() -> rec.lastReplyPreview
            rec.status.contains("ERROR") ->
                if (rec.stepCount > 0) "执行遇到错误（共 ${rec.stepCount} 步）" else "执行遇到错误，点击查看详情"
            rec.status.contains("CANCEL") ->
                if (rec.stepCount > 0) "任务已取消（共 ${rec.stepCount} 步）" else "任务已取消"
            else ->
                if (rec.stepCount > 0) "本轮处理已完成（共 ${rec.stepCount} 步）" else "本轮处理已完成"
        }
        val body = NotificationHelper.formatAlertBody(rec.title, proj, includeProj, detail)
        NotificationHelper.showNotification(
            ctx,
            title,
            body,
            "agy-done-${rec.id}",
            "completed",
            rec.id
        )
        NotificationHelper.vibratePattern(ctx, longArrayOf(35, 50, 35))
    }

    private fun observeSnapshot(ctx: Context, isInitialSeed: Boolean) {
        val inBg = !appInForeground
        val alertsOn = ServerPrefs.isAlertsEnabled(ctx)
        val includeProj = ServerPrefs.isAlertIncludeProject(ctx)

        val approvalsToNotify = mutableListOf<ConvoRec>()
        val completedToSchedule = mutableListOf<ConvoRec>()
        val activeParents = conversations.values
            .filter { it.parentConversationId.isNotEmpty() && (it.turnActive || isRunningStatus(it.status) || it.backgroundRunning) }
            .map { it.parentConversationId }
            .toSet()

        for (rec in conversations.values) {
            val isBusy = rec.turnActive || isRunningStatus(rec.status) || rec.backgroundRunning || activeParents.contains(rec.id)
            val isSubagent = rec.parentConversationId.isNotEmpty()
            if (isBusy || rec.waitingCount > 0) {
                cancelPendingCompletion(rec.id)
                unreadIds.remove(rec.id)
            }
            val prev = prevStateById[rec.id]
            if (!isInitialSeed && prev != null) {
                val parentCoversSubWait = isSubagent &&
                    conversations[rec.parentConversationId]?.waitingSig?.contains("s:${rec.id}:") == true
                if (!parentCoversSubWait && rec.waitingCount > 0 && (rec.waitingCount > prev.waitingCount || rec.waitingSig != prev.waitingSig)) {
                    approvalsToNotify.add(rec)
                } else if (!isSubagent && prev.running && !isBusy && rec.waitingCount == 0) {
                    unreadIds.add(rec.id)
                    completedToSchedule.add(rec)
                } else if (!isSubagent && !isBusy && rec.waitingCount == 0 && rec.stepCount > prev.stepCount) {
                    unreadIds.add(rec.id)
                }
            }
            prevStateById[rec.id] = PrevState(isBusy, rec.waitingCount, rec.waitingSig, rec.stepCount)
        }

        if (isInitialSeed || !inBg || !alertsOn) return

        if (approvalsToNotify.isNotEmpty()) {
            for (rec in approvalsToNotify) {
                val proj = rec.projectName.ifEmpty { projectsById[rec.projectId].orEmpty() }
                val notifTitle = if (rec.waitingIsQuestion) "❓ 等待你的回复" else "⏳ 等待桌面端审批"
                val body = NotificationHelper.formatAlertBody(rec.title, proj, includeProj, rec.waitingDetail)
                NotificationHelper.showNotification(
                    ctx,
                    notifTitle,
                    body,
                    "agy-wait-${rec.id}",
                    "approval",
                    rec.id
                )
            }
            NotificationHelper.vibratePattern(ctx, longArrayOf(80, 60, 80))
        }

        for (rec in completedToSchedule) {
            val isImmediate = rec.status.contains("ERROR") || rec.status.contains("CANCEL")
            if (isImmediate) {
                cancelPendingCompletion(rec.id)
                emitCompletionNotification(ctx, rec)
            } else if (!pendingCompletions.containsKey(rec.id)) {
                val cid = rec.id
                val fut = scheduler.schedule(
                    {
                        pendingCompletions.remove(cid)
                        val cur = conversations[cid] ?: return@schedule
                        val hasActiveChild = conversations.values.any {
                            it.parentConversationId == cid && (it.turnActive || isRunningStatus(it.status) || it.backgroundRunning)
                        }
                        if (cur.turnActive || isRunningStatus(cur.status) || cur.backgroundRunning || hasActiveChild || cur.waitingCount > 0) return@schedule
                        emitCompletionNotification(ctx, cur)
                    },
                    COMPLETION_SETTLE_MS,
                    TimeUnit.MILLISECONDS
                )
                pendingCompletions[cid] = fut
            }
        }
    }

    private fun pushKeepAliveIfBackground(ctx: Context) {
        pushKeepAliveSnapshot(ctx)
    }

    private fun pushKeepAliveSnapshot(ctx: Context) {
        if (appInForeground || !KeepAliveService.isRunning) return
        val top = conversations.values.filter { it.parentConversationId.isEmpty() }
        val activeParents = conversations.values
            .filter { it.parentConversationId.isNotEmpty() && (it.turnActive || isRunningStatus(it.status) || it.backgroundRunning) }
            .map { it.parentConversationId }
            .toSet()
        val isAgyBusy: (ConvoRec) -> Boolean = {
            it.turnActive || isRunningStatus(it.status) || it.backgroundRunning || activeParents.contains(it.id)
        }

        val items = mutableListOf<KeepAliveItem>()
        for (c in top) {
            val busy = isAgyBusy(c)
            val isUnread = c.waitingCount == 0 && !busy && unreadIds.contains(c.id)
            items.add(
                KeepAliveItem(
                    targetId = c.id,
                    waitingCount = c.waitingCount,
                    running = busy,
                    unread = isUnread,
                    modifiedMs = parseTimestampMs(c.lastModifiedTime)
                )
            )
        }
        for (t in codexThreads.values) {
            if (t.archived) continue
            val effectiveWait = maxOf(t.waitingCount, countPendingCodexInboxForThread(t.id))
            val busy = t.running
            val isUnread = effectiveWait == 0 && !busy && (t.unread || codexUnreadIds.contains(t.id))
            items.add(
                KeepAliveItem(
                    targetId = "codex:${t.id}",
                    waitingCount = effectiveWait,
                    running = busy,
                    unread = isUnread,
                    modifiedMs = t.lastModifiedTime
                )
            )
        }

        val cmp = compareByDescending<KeepAliveItem> { if (it.waitingCount > 0) 1 else 0 }
            .thenByDescending { it.modifiedMs }
        val runningList = items.filter { it.running }.sortedWith(cmp)
        val unreadList = items.filter { it.unread }.sortedWith(cmp)
        val defaultList = items.sortedWith(cmp)

        val firstDefault = unreadList.firstOrNull()?.targetId
            ?: runningList.firstOrNull()?.targetId
            ?: defaultList.firstOrNull()?.targetId.orEmpty()
        val firstRunning = runningList.firstOrNull()?.targetId ?: firstDefault
        val firstUnread = unreadList.firstOrNull()?.targetId ?: firstDefault
        val waitingTotal = items.sumOf { it.waitingCount }
        val summary = "进行中 ${runningList.size} · 未读 ${unreadList.size}"
        val statusText = if (connHint.isNotEmpty()) "$summary · $connHint" else summary

        val json = JSONObject().apply {
            put("statusText", statusText)
            put("connHint", connHint)
            put("runningCount", runningList.size)
            put("unreadCount", unreadList.size)
            put("waitingCount", waitingTotal)
            put("firstRunningId", firstRunning)
            put("firstUnreadId", firstUnread)
            put("firstDefaultId", firstDefault)
        }.toString()
        KeepAliveService.updateState(ctx, json)
    }

    private fun parseTimestampMs(raw: Any?): Long {
        return when (raw) {
            is Number -> {
                val v = raw.toLong()
                if (v in 1L..99_999_999_999L) v * 1000L else v.coerceAtLeast(0L)
            }
            is String -> {
                val s = raw.trim()
                if (s.isEmpty()) return 0L
                s.toLongOrNull()?.let { n ->
                    return if (n in 1L..99_999_999_999L) n * 1000L else n.coerceAtLeast(0L)
                }
                runCatching { Instant.parse(s).toEpochMilli() }
                    .recoverCatching { OffsetDateTime.parse(s).toInstant().toEpochMilli() }
                    .getOrDefault(0L)
            }
            else -> 0L
        }
    }

    private fun seedCodexFromWelcome(msg: JSONObject) {
        codexProjects.clear()
        codexThreads.clear()
        codexKnownInboxIds.clear()
        codexPendingInboxThreads.clear()
        codexUnreadIds.clear()

        ingestCodexProjects(msg.optJSONArray("codexProjects"))

        val inboxArr = msg.optJSONArray("codexInbox")
            ?: msg.optJSONObject("codexInbox")?.optJSONArray("items")
        if (inboxArr != null) {
            for (i in 0 until inboxArr.length()) {
                val item = inboxArr.optJSONObject(i) ?: continue
                val id = extractInboxItemId(item)
                if (id.isEmpty()) continue
                val state = item.optString("state", "pending").trim().lowercase(Locale.US)
                if (state == "pending") {
                    codexKnownInboxIds.add(id)
                    val threadId = item.optString("threadId", "").trim()
                        .ifEmpty { item.optString("cid", "").trim() }
                    if (threadId.isNotEmpty()) {
                        codexPendingInboxThreads[id] = threadId
                    }
                }
            }
        }

        val threadsArr = msg.optJSONArray("codexThreads")
        if (threadsArr != null) {
            for (i in 0 until threadsArr.length()) {
                val obj = threadsArr.optJSONObject(i) ?: continue
                val rec = parseCodexThread(obj) ?: continue
                codexThreads[rec.id] = rec
                if (rec.unread && !rec.running && rec.waitingCount == 0 && !rec.archived) {
                    codexUnreadIds.add(rec.id)
                }
            }
        }
    }

    private fun ingestCodexProjects(arr: JSONArray?) {
        if (arr == null) return
        for (i in 0 until arr.length()) {
            val p = arr.optJSONObject(i) ?: continue
            val id = p.optString("id", "").trim()
            val name = p.optString("name", "").trim()
            if (id.isNotEmpty() && name.isNotEmpty()) {
                codexProjects[id] = name
            }
        }
    }

    private fun extractInboxItemId(item: JSONObject): String {
        return item.optString("id", "").trim()
            .ifEmpty { item.optString("requestId", "").trim() }
    }

    private fun countPendingCodexInboxForThread(threadId: String): Int {
        if (threadId.isEmpty()) return 0
        var count = 0
        for (tid in codexPendingInboxThreads.values) {
            if (tid == threadId) count += 1
        }
        return count
    }

    private fun removeCodexInboxKnownId(rawId: String) {
        val clean = rawId.trim()
        if (clean.isEmpty()) return
        val stripped = clean.removePrefix("codex:")
        val prefixed = if (clean.startsWith("codex:")) clean else "codex:$clean"
        codexKnownInboxIds.remove(clean)
        codexKnownInboxIds.remove(stripped)
        codexKnownInboxIds.remove(prefixed)
        codexPendingInboxThreads.remove(clean)
        codexPendingInboxThreads.remove(stripped)
        codexPendingInboxThreads.remove(prefixed)
    }

    private fun syncCodexThreadWaitingCounts() {
        val countsByThread = HashMap<String, Int>()
        for (tid in codexPendingInboxThreads.values) {
            if (tid.isNotEmpty()) {
                countsByThread[tid] = (countsByThread[tid] ?: 0) + 1
            }
        }
        for ((tid, rec) in codexThreads.entries) {
            val nextWait = countsByThread[tid] ?: 0
            if (rec.waitingCount != nextWait) {
                codexThreads[tid] = rec.copy(waitingCount = nextWait)
            }
        }
    }

    private fun isCodexRunningStatus(status: String): Boolean {
        val up = status.trim().uppercase(Locale.US)
        return up == "RUNNING" || up == "ACTIVE" || up == "INPROGRESS" || up == "IN_PROGRESS" ||
            up == "WAITING" || up == "WAITINGONAPPROVAL" || up == "WAITINGONUSERINPUT"
    }

    private fun isCodexTerminalImmediateStatus(status: String): Boolean {
        val up = status.trim().uppercase(Locale.US)
        return up.contains("ERROR") || up.contains("FAIL") || up.contains("CANCEL") || up.contains("INTERRUPT")
    }

    private fun parseCodexThread(obj: JSONObject): CodexThreadRec? {
        val id = obj.optString("id", "").trim()
        if (id.isEmpty()) return null
        val prev = codexThreads[id]
        val title = obj.optString("title", "").trim()
            .ifEmpty { obj.optString("name", "").trim() }
            .ifEmpty { obj.optString("preview", "").trim() }
            .ifEmpty { obj.optString("summary", "").trim() }
            .ifEmpty { prev?.title.orEmpty() }
            .ifEmpty { id.take(8) }
        val projectId = if (obj.has("projectId") && !obj.isNull("projectId")) {
            obj.optString("projectId", "").trim()
        } else {
            prev?.projectId.orEmpty()
        }
        val projectName = obj.optString("projectName", "").trim()
            .ifEmpty { codexProjects[projectId].orEmpty() }
            .ifEmpty { prev?.projectName.orEmpty() }

        val rawStatusObj = obj.optJSONObject("status")
        val status = when {
            rawStatusObj != null -> {
                val stType = rawStatusObj.optString("type", "idle").trim()
                val flags = rawStatusObj.optJSONArray("activeFlags")?.toString().orEmpty()
                when {
                    stType.equals("active", ignoreCase = true) && flags.contains("waiting", ignoreCase = true) -> "WAITING"
                    stType.equals("active", ignoreCase = true) -> "RUNNING"
                    stType.isNotEmpty() -> stType.uppercase(Locale.US)
                    else -> prev?.status ?: "IDLE"
                }
            }
            obj.has("status") && !obj.isNull("status") -> {
                obj.optString("status", prev?.status ?: "IDLE").trim()
                    .ifEmpty { prev?.status ?: "IDLE" }
                    .uppercase(Locale.US)
            }
            else -> prev?.status ?: "IDLE"
        }

        val running = when {
            obj.has("turnActive") || obj.has("isRunning") -> {
                obj.optBoolean("turnActive", false) ||
                    obj.optBoolean("isRunning", false) ||
                    status.equals("RUNNING", ignoreCase = true) ||
                    status.equals("ACTIVE", ignoreCase = true)
            }
            obj.has("status") && !obj.isNull("status") -> isCodexRunningStatus(status)
            else -> prev?.running ?: false
        }

        val inboxWait = countPendingCodexInboxForThread(id)
        val waitingCount = when {
            obj.has("waitingCount") -> maxOf(obj.optInt("waitingCount", 0).coerceAtLeast(0), inboxWait)
            obj.has("pendingCount") -> maxOf(obj.optInt("pendingCount", 0).coerceAtLeast(0), inboxWait)
            obj.has("waitingSteps") -> maxOf(obj.optJSONArray("waitingSteps")?.length() ?: 0, inboxWait)
            else -> maxOf(prev?.waitingCount ?: 0, inboxWait)
        }

        val unread = when {
            running || waitingCount > 0 -> false
            obj.optBoolean("readStateCleared", false) -> false
            obj.has("unread") -> obj.optBoolean("unread", false)
            obj.optBoolean("justCompleted", false) -> true
            else -> prev?.unread ?: false
        }

        val lastReplyPreview = obj.optString("lastReplyPreview", prev?.lastReplyPreview ?: "").trim()
        val lastModifiedTime = listOf(
            "lastModifiedTime", "recencyAtMs", "updatedAtMs", "createdAtMs", "recencyAt", "updatedAt", "createdAt"
        ).firstNotNullOfOrNull { key ->
            if (obj.has(key) && !obj.isNull(key)) parseTimestampMs(obj.opt(key)).takeIf { it > 0L } else null
        } ?: (prev?.lastModifiedTime ?: 0L)
        val archived = if (obj.has("archived")) obj.optBoolean("archived", false) else (prev?.archived ?: false)

        return CodexThreadRec(
            id = id,
            title = title,
            projectId = projectId,
            projectName = projectName,
            status = status,
            running = running,
            waitingCount = waitingCount,
            unread = unread,
            lastReplyPreview = lastReplyPreview,
            lastModifiedTime = lastModifiedTime,
            archived = archived
        )
    }

    private fun handleCodexSummariesDelta(ctx: Context, data: JSONObject) {
        ingestCodexProjects(data.optJSONArray("projects"))

        val changed = data.optJSONArray("changed") ?: data.optJSONArray("threads")
        val toSchedule = mutableListOf<CodexThreadRec>()

        if (changed != null) {
            for (i in 0 until changed.length()) {
                val obj = changed.optJSONObject(i) ?: continue
                val id = obj.optString("id", "").trim()
                if (id.isEmpty()) continue
                val prev = codexThreads[id]
                val rec = parseCodexThread(obj) ?: continue
                codexThreads[id] = rec

                if (rec.running || rec.waitingCount > 0) {
                    cancelCodexCompletion(id)
                    codexUnreadIds.remove(id)
                } else {
                    if (rec.unread || obj.optBoolean("justCompleted", false)) {
                        codexUnreadIds.add(id)
                    } else if (obj.optBoolean("readStateCleared", false) || (obj.has("unread") && !obj.optBoolean("unread", false))) {
                        codexUnreadIds.remove(id)
                    }
                    if (seeded && prev != null && prev.running && !rec.running && rec.waitingCount == 0 && !isCodexRunningStatus(rec.status)) {
                        if (!obj.optBoolean("queueContinuing", false)) {
                            codexUnreadIds.add(id)
                            val updatedRec = rec.copy(unread = true)
                            codexThreads[id] = updatedRec
                            toSchedule.add(updatedRec)
                        }
                    }
                }
            }
        }

        val removed = data.optJSONArray("removed")
        if (removed != null) {
            for (i in 0 until removed.length()) {
                val id = removed.optString(i, "").trim()
                if (id.isNotEmpty()) {
                    cancelCodexCompletion(id)
                    codexThreads.remove(id)
                    codexUnreadIds.remove(id)
                    for ((itemId, mappedTid) in codexPendingInboxThreads.entries) {
                        if (mappedTid == id) {
                            codexPendingInboxThreads.remove(itemId)
                            codexKnownInboxIds.remove(itemId)
                        }
                    }
                }
            }
        }

        pushKeepAliveSnapshot(ctx)

        if (!seeded || appInForeground || !ServerPrefs.isAlertsEnabled(ctx)) return
        for (rec in toSchedule) {
            scheduleCodexCompletion(ctx, rec, isCodexTerminalImmediateStatus(rec.status))
        }
    }

    private fun extractCodexTurnTitle(data: JSONObject, threadId: String): String {
        return data.optString("threadTitle", "").trim()
            .ifEmpty { data.optString("title", "").trim() }
            .ifEmpty { threadId.take(8) }
    }

    private fun extractCodexTurnReplyPreview(turn: JSONObject?, data: JSONObject): String {
        val explicit = data.optString("lastReplyPreview", "").trim()
        if (explicit.isNotEmpty()) return explicit
        val items = turn?.optJSONArray("items") ?: return ""
        for (i in items.length() - 1 downTo 0) {
            val it = items.optJSONObject(i) ?: continue
            val t = it.optString("type", "").trim()
            val ck = it.optString("codexKind", "").trim()
            if (t == "agentMessage" || t == "assistantMessage" || ck == "agentMessage") {
                val txt = it.optString("text", "").trim()
                if (txt.isNotEmpty()) return txt
            }
        }
        return ""
    }

    private fun upsertCodexTurnState(
        threadId: String,
        data: JSONObject,
        status: String,
        running: Boolean,
        waitingCount: Int,
        unread: Boolean,
        replyPreview: String
    ): CodexThreadRec {
        val prev = codexThreads[threadId]
        val nowMs = System.currentTimeMillis()
        val projId = data.optString("projectId", "").trim()
        val updated = if (prev != null) {
            prev.copy(
                status = status,
                running = running,
                waitingCount = waitingCount,
                unread = unread,
                lastReplyPreview = replyPreview.ifEmpty { prev.lastReplyPreview },
                lastModifiedTime = maxOf(prev.lastModifiedTime, nowMs)
            )
        } else {
            CodexThreadRec(
                id = threadId,
                title = extractCodexTurnTitle(data, threadId),
                projectId = projId,
                projectName = data.optString("projectName", "").trim().ifEmpty { codexProjects[projId].orEmpty() },
                status = status,
                running = running,
                waitingCount = waitingCount,
                unread = unread,
                lastReplyPreview = replyPreview,
                lastModifiedTime = nowMs
            )
        }
        codexThreads[threadId] = updated
        return updated
    }

    private fun handleCodexTurnDelta(ctx: Context, data: JSONObject) {
        val threadId = data.optString("threadId", "").trim()
        if (threadId.isEmpty()) return
        val turn = data.optJSONObject("turn")
        val rawStatus = turn?.optString("status", "")?.trim().orEmpty()
            .ifEmpty { data.optString("status", "").trim() }
        val turnStatus = rawStatus.lowercase(Locale.US)
        val phase = data.optString("phase", "").trim().lowercase(Locale.US)

        val isStart = turnStatus in setOf("inprogress", "in_progress", "running", "active") ||
            (turnStatus.isEmpty() && phase == "started")
        val isFinish = turnStatus in setOf("completed", "failed", "error", "interrupted", "cancelled", "canceled") ||
            (turnStatus.isEmpty() && phase == "completed")

        if (isStart) {
            cancelCodexCompletion(threadId)
            codexUnreadIds.remove(threadId)
            val prev = codexThreads[threadId]
            val waitingCount = maxOf(prev?.waitingCount ?: 0, countPendingCodexInboxForThread(threadId))
            upsertCodexTurnState(
                threadId = threadId,
                data = data,
                status = "RUNNING",
                running = true,
                waitingCount = waitingCount,
                unread = false,
                replyPreview = ""
            )
            pushKeepAliveSnapshot(ctx)
            return
        }

        if (!isFinish) return

        val prev = codexThreads[threadId]
        val queueContinuing = data.optBoolean("queueContinuing", false)
        val waitingCount = maxOf(prev?.waitingCount ?: 0, countPendingCodexInboxForThread(threadId))
        val replyPreview = extractCodexTurnReplyPreview(turn, data)
        val nextStatus = when {
            turnStatus == "failed" || turnStatus == "error" -> "ERROR"
            turnStatus == "interrupted" -> "INTERRUPTED"
            turnStatus == "cancelled" || turnStatus == "canceled" -> "CANCELLED"
            else -> "COMPLETED"
        }
        val markUnread = !queueContinuing && waitingCount == 0
        val updated = upsertCodexTurnState(
            threadId = threadId,
            data = data,
            status = nextStatus,
            running = false,
            waitingCount = waitingCount,
            unread = markUnread,
            replyPreview = replyPreview
        )
        if (markUnread) {
            codexUnreadIds.add(threadId)
        } else {
            codexUnreadIds.remove(threadId)
        }
        pushKeepAliveSnapshot(ctx)

        if (queueContinuing || waitingCount > 0) {
            cancelCodexCompletion(threadId)
            return
        }
        if (!seeded || appInForeground || !ServerPrefs.isAlertsEnabled(ctx)) return

        scheduleCodexCompletion(ctx, updated, isCodexTerminalImmediateStatus(nextStatus))
    }

    private fun handleCodexInboxDelta(ctx: Context, data: JSONObject) {
        val removeIds = data.optJSONArray("removeIds") ?: data.optJSONArray("removed")
        if (removeIds != null) {
            for (i in 0 until removeIds.length()) {
                val rm = removeIds.optString(i, "").trim()
                if (rm.isNotEmpty()) removeCodexInboxKnownId(rm)
            }
        }
        if (data.has("resolvedId") && !data.isNull("resolvedId")) {
            val resolvedId = data.opt("resolvedId")?.toString()?.trim().orEmpty()
            if (resolvedId.isNotEmpty()) removeCodexInboxKnownId(resolvedId)
        }

        val upsertArr = data.optJSONArray("upsert")
        val itemsArr = data.optJSONArray("items")
        val singleItem = data.optJSONObject("item")
        val toInspect = mutableListOf<JSONObject>()

        if (upsertArr != null) {
            for (i in 0 until upsertArr.length()) {
                upsertArr.optJSONObject(i)?.let { toInspect.add(it) }
            }
        } else if (itemsArr != null) {
            val pendingNow = HashSet<String>()
            for (i in 0 until itemsArr.length()) {
                val obj = itemsArr.optJSONObject(i) ?: continue
                toInspect.add(obj)
                val id = extractInboxItemId(obj)
                val st = obj.optString("state", "pending").trim().lowercase(Locale.US)
                if (id.isNotEmpty() && st == "pending") {
                    pendingNow.add(id)
                }
            }
            for (known in codexKnownInboxIds.toList()) {
                if (!pendingNow.contains(known)) {
                    codexKnownInboxIds.remove(known)
                    codexPendingInboxThreads.remove(known)
                }
            }
        } else if (singleItem != null) {
            toInspect.add(singleItem)
        }

        val alertsOn = seeded && !appInForeground && runningFlag.get() && ServerPrefs.isAlertsEnabled(ctx)
        val includeProj = ServerPrefs.isAlertIncludeProject(ctx)
        var anyNotified = false

        for (item in toInspect) {
            val itemId = extractInboxItemId(item)
            if (itemId.isEmpty()) continue
            val state = item.optString("state", "pending").trim().lowercase(Locale.US)
            val threadId = item.optString("threadId", "").trim()
                .ifEmpty { item.optString("cid", "").trim() }

            if (state != "pending") {
                removeCodexInboxKnownId(itemId)
                continue
            }

            if (threadId.isNotEmpty()) {
                codexPendingInboxThreads[itemId] = threadId
                cancelCodexCompletion(threadId)
                codexUnreadIds.remove(threadId)
                codexThreads[threadId]?.let { cur ->
                    if (cur.unread) {
                        codexThreads[threadId] = cur.copy(unread = false)
                    }
                }
            }

            if (!codexKnownInboxIds.add(itemId) || !alertsOn) continue

            val kindStr = item.optString("kind", "").trim().lowercase(Locale.US)
            val methodStr = item.optString("method", "").trim().lowercase(Locale.US)
            val isQuestion = kindStr == "question" || kindStr == "plan" ||
                methodStr.contains("question") ||
                methodStr.contains("userinput") ||
                methodStr.contains("optionpicker") ||
                methodStr.contains("plan")
            val notifTitle = if (isQuestion) "❓ Codex 等待你的回复" else "⏳ Codex 等待桌面端审批"

            val threadRec = if (threadId.isNotEmpty()) codexThreads[threadId] else null
            val sessionTitle = item.optString("threadTitle", "").trim()
                .ifEmpty { item.optString("title", "").trim() }
                .ifEmpty { threadRec?.title.orEmpty() }
                .ifEmpty { if (threadId.isNotEmpty()) threadId.take(8) else "Codex" }
            val projectId = item.optString("projectId", "").trim()
                .ifEmpty { threadRec?.projectId.orEmpty() }
            val projectName = item.optString("projectName", "").trim()
                .ifEmpty { item.optString("project", "").trim() }
                .ifEmpty { codexProjects[projectId].orEmpty() }
                .ifEmpty { threadRec?.projectName.orEmpty() }
            val detail = item.optString("summary", "").trim()
                .ifEmpty { item.optString("question", "").trim() }
                .ifEmpty { item.optString("command", "").trim() }
                .ifEmpty { if (isQuestion) "等待回复" else "等待桌面端审批" }
            val body = NotificationHelper.formatAlertBody(sessionTitle, projectName, includeProj, detail)
            val cleanItemId = itemId.removePrefix("codex:").ifEmpty { itemId }
            val safeThreadTag = threadId.ifEmpty { "global" }
            NotificationHelper.showNotification(
                ctx,
                notifTitle,
                body,
                "codex-wait-$safeThreadTag-$cleanItemId",
                "approval",
                threadId,
                "codex"
            )
            anyNotified = true
        }

        if (anyNotified) {
            NotificationHelper.vibratePattern(ctx, longArrayOf(80, 60, 80))
        }

        syncCodexThreadWaitingCounts()
        pushKeepAliveSnapshot(ctx)
    }

    private fun emitCodexCompletionNotification(ctx: Context, rec: CodexThreadRec) {
        if (appInForeground || !runningFlag.get() || !ServerPrefs.isAlertsEnabled(ctx)) return
        val nowMs = System.currentTimeMillis()
        val prevTs = codexLastNotifiedAt[rec.id] ?: 0L
        if (nowMs - prevTs < COMPLETION_COOLDOWN_MS) return
        codexLastNotifiedAt[rec.id] = nowMs

        val includeProj = ServerPrefs.isAlertIncludeProject(ctx)
        val proj = rec.projectName.ifEmpty { codexProjects[rec.projectId].orEmpty() }
        val up = rec.status.uppercase(Locale.US)
        val isError = up.contains("ERROR") || up.contains("FAIL")
        val isStop = up.contains("CANCEL") || up.contains("INTERRUPT")
        val title = when {
            isError -> "⚠️ Codex 任务异常"
            isStop -> "⏹️ Codex 任务已停止"
            else -> "✅ Codex 任务已完成"
        }
        val detail = when {
            rec.lastReplyPreview.isNotEmpty() -> rec.lastReplyPreview
            isError -> "执行遇到错误，点击查看详情"
            isStop -> "任务已停止"
            else -> "本轮处理已完成"
        }
        val body = NotificationHelper.formatAlertBody(rec.title, proj, includeProj, detail)
        NotificationHelper.showNotification(
            ctx,
            title,
            body,
            "codex-done-${rec.id}",
            "completed",
            rec.id,
            "codex"
        )
        NotificationHelper.vibratePattern(ctx, longArrayOf(35, 50, 35))
    }

    private fun scheduleCodexCompletion(ctx: Context, rec: CodexThreadRec, immediate: Boolean) {
        if (immediate) {
            cancelCodexCompletion(rec.id)
            emitCodexCompletionNotification(ctx, rec)
            return
        }
        val tid = rec.id
        if (codexCompletionTimers.containsKey(tid)) return
        val fut = scheduler.schedule(
            {
                codexCompletionTimers.remove(tid)
                val cur = codexThreads[tid] ?: rec
                if (cur.running || cur.waitingCount > 0 || isCodexRunningStatus(cur.status)) return@schedule
                emitCodexCompletionNotification(ctx, cur)
            },
            COMPLETION_SETTLE_MS,
            TimeUnit.MILLISECONDS
        )
        val existing = codexCompletionTimers.putIfAbsent(tid, fut)
        if (existing != null) {
            fut.cancel(false)
        }
    }
}
