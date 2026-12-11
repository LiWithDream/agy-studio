package com.agystudio.remote

import android.Manifest
import android.annotation.SuppressLint
import android.app.PendingIntent
import android.content.ContentValues
import android.content.Context
import android.content.Intent
import android.content.res.ColorStateList
import android.content.res.Configuration
import android.graphics.Bitmap
import android.graphics.Color
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Environment
import android.os.Handler
import android.os.Looper
import android.provider.MediaStore
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.webkit.CookieManager
import android.webkit.RenderProcessGoneDetail
import android.webkit.URLUtil
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Button
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.ProgressBar
import android.widget.TextView
import android.widget.Toast
import androidx.activity.OnBackPressedCallback
import androidx.activity.SystemBarStyle
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AppCompatActivity
import androidx.appcompat.app.AppCompatDelegate
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.FileProvider
import androidx.core.splashscreen.SplashScreen.Companion.installSplashScreen
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import androidx.webkit.WebSettingsCompat
import androidx.webkit.WebViewFeature
import org.json.JSONObject
import java.io.File
import java.io.FileOutputStream
import java.net.HttpURLConnection
import java.net.URL
import java.util.concurrent.Executors

class MainActivity : AppCompatActivity(), NativeBridge.HostActions {
    companion object {
        @Volatile
        var isInForeground: Boolean = false

        private fun resolveUniqueDownloadFile(dir: File, fileName: String): File {
            val dot = fileName.lastIndexOf('.')
            val hasExt = dot > 0 && dot < fileName.length - 1
            val base = if (hasExt) fileName.substring(0, dot) else fileName
            val ext = if (hasExt) fileName.substring(dot) else ""
            var candidate = File(dir, fileName)
            var idx = 1
            while (candidate.exists() && idx <= 999) {
                candidate = File(dir, "$base ($idx)$ext")
                idx += 1
            }
            return candidate
        }
    }

    private lateinit var rootContainer: FrameLayout
    private lateinit var webView: WebView
    private lateinit var progressBar: ProgressBar
    private lateinit var errorOverlay: LinearLayout
    private lateinit var errorCard: LinearLayout
    private lateinit var errorSpinner: ProgressBar
    private lateinit var errorTitleText: TextView
    private lateinit var errorDetailText: TextView
    private lateinit var errorHostText: TextView
    private lateinit var errorRetryBtn: Button
    private lateinit var errorSwitchBtn: Button

    private var fileUploadCallback: ValueCallback<Array<Uri>>? = null
    private var pendingCameraPhotoUri: Uri? = null
    private var lastBackPressedMs: Long = 0L
    private var lastResumeDispatchMs: Long = 0L
    private var pageLoadedOnce: Boolean = false
    private var webReady: Boolean = false
    private var hasAutoCheckedUpdate: Boolean = false
    private var pendingLauncherIconSync: Boolean = false
    private var pendingSharedMediaJson: String? = null
    private var pendingFocusCascadeId: String? = null
    private var pendingLaunchUrl: String? = null
    private var autoRetryCountdown = 0
    private var autoRetryAttempts = 0
    private var autoRetryTitle = ""
    private var autoRetryReason = ""
    private var autoRetryRunnable: Runnable? = null
    @Volatile
    private var healthProbeInFlight = false
    private var lastInsetsJson: String? = null
    private var lastNetworkJson: String? = null
    private var lastNetworkOnline: Boolean = true
    private var lastNetworkTransport: String = ""
    private var networkCallbackRegistered: Boolean = false
    @Volatile
    private var currentMainFrameOrigin: String = ""
    @Volatile
    private var cachedUserAgent: String = ""
    private var authRedirectActive: Boolean = false
    private var mainFrameErrorShown: Boolean = false

    private val mainHandler = Handler(Looper.getMainLooper())
    private val ioExecutor = Executors.newSingleThreadExecutor()
    private var pendingNetworkDispatch: Runnable? = null

    private val connectivityManager: ConnectivityManager?
        get() = getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager

    private val networkCallback = object : ConnectivityManager.NetworkCallback() {
        override fun onAvailable(network: Network) {
            scheduleNetworkStateSync()
        }

        override fun onLost(network: Network) {
            scheduleNetworkStateSync()
        }

        override fun onCapabilitiesChanged(network: Network, networkCapabilities: NetworkCapabilities) {
            scheduleNetworkStateSync()
        }
    }

    private val filePickerLauncher = registerForActivityResult(
        ActivityResultContracts.StartActivityForResult()
    ) { result ->
        val callback = fileUploadCallback
        val cameraUri = pendingCameraPhotoUri
        fileUploadCallback = null
        pendingCameraPhotoUri = null
        if (callback == null) return@registerForActivityResult
        if (result.resultCode != RESULT_OK) {
            callback.onReceiveValue(null)
            return@registerForActivityResult
        }
        val data = result.data
        val uris = mutableListOf<Uri>()
        data?.clipData?.let { clip ->
            for (i in 0 until clip.itemCount) {
                clip.getItemAt(i)?.uri?.let { uris.add(it) }
            }
        }
        if (uris.isEmpty()) {
            data?.data?.let { uris.add(it) }
        }
        if (uris.isEmpty() && cameraUri != null) {
            uris.add(cameraUri)
        }
        callback.onReceiveValue(if (uris.isNotEmpty()) uris.toTypedArray() else null)
    }

    private val notificationPermissionLauncher = registerForActivityResult(
        ActivityResultContracts.RequestPermission()
    ) { /* Result handled automatically when posting notifications */ }

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        installSplashScreen()
        applyEdgeToEdgeChrome()
        super.onCreate(savedInstanceState)

        NotificationHelper.ensureChannels(this)
        KeepAliveService.onStoppedListener = {
            runOnUiThread {
                Toast.makeText(this, "已停止后台常驻监听", Toast.LENGTH_SHORT).show()
                if (webReady && isTrustedServerOrigin(extractOrigin(webView.url))) {
                    webView.evaluateJavascript(
                        "window.__agyNativeKeepAliveChanged && window.__agyNativeKeepAliveChanged(false);",
                        null
                    )
                }
            }
        }
        if (ServerPrefs.isKeepAliveEnabled(this)) {
            if (!KeepAliveService.start(this, "正在恢复后台连接…")) {
                ServerPrefs.setKeepAliveEnabled(this, false)
            }
        }
        buildContentView()
        configureWebView(webView)
        bindWindowInsets()
        bindBackGesture()
        registerNetworkMonitor()

        handleIncomingIntent(intent)
        pendingLauncherIconSync = true
        loadCurrentServer(clearCache = false)
    }

    private fun isNightMode(): Boolean =
        AppTheme.isNight(this, ServerPrefs.getThemeMode(this))

    private fun currentSurfaceColors(): AppTheme.SurfaceColors =
        AppTheme.resolveColors(this, ServerPrefs.getThemeMode(this), ServerPrefs.getThemePalette(this))

    private fun applyEdgeToEdgeChrome() {
        enableEdgeToEdge(
            statusBarStyle = SystemBarStyle.auto(Color.TRANSPARENT, Color.TRANSPARENT),
            navigationBarStyle = SystemBarStyle.auto(Color.TRANSPARENT, Color.TRANSPARENT)
        )
        if (Build.VERSION.SDK_INT in Build.VERSION_CODES.P until Build.VERSION_CODES.VANILLA_ICE_CREAM) {
            @Suppress("DEPRECATION")
            window.navigationBarDividerColor = Color.TRANSPARENT
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            window.isNavigationBarContrastEnforced = false
            if (Build.VERSION.SDK_INT < Build.VERSION_CODES.VANILLA_ICE_CREAM) {
                @Suppress("DEPRECATION")
                window.isStatusBarContrastEnforced = false
            }
        }
        syncSystemBarIconAppearance()
    }

    private fun syncSystemBarIconAppearance() {
        val isDark = isNightMode()
        val controller = WindowInsetsControllerCompat(window, window.decorView)
        controller.isAppearanceLightStatusBars = !isDark
        controller.isAppearanceLightNavigationBars = !isDark
    }

    private fun applyThemeSurfaceColors() {
        val colors = currentSurfaceColors()
        val bgColor = colors.bgColorInt()
        val fgColor = colors.fgColorInt()
        val accentColor = colors.accentColorInt()
        val secondaryColor = runCatching { Color.parseColor(colors.textSecondary) }.getOrDefault(fgColor)
        val density = resources.displayMetrics.density
        val isDark = isNightMode()
        val borderColor = if (isDark) Color.argb(38, 255, 255, 255) else Color.argb(28, 15, 14, 19)

        rootContainer.setBackgroundColor(bgColor)
        webView.setBackgroundColor(bgColor)
        errorOverlay.setBackgroundColor(bgColor)
        errorCard.background = GradientDrawable().apply {
            cornerRadius = 24f * density
            setColor(colors.swatchSurfaceInt())
            setStroke((1 * density).toInt().coerceAtLeast(1), borderColor)
        }
        errorSpinner.indeterminateTintList = ColorStateList.valueOf(accentColor)
        errorTitleText.setTextColor(fgColor)
        errorDetailText.setTextColor(secondaryColor)
        errorHostText.setTextColor(secondaryColor)
        errorRetryBtn.background = GradientDrawable().apply {
            cornerRadius = 14f * density
            setColor(accentColor)
        }
        errorRetryBtn.setTextColor(Color.WHITE)
        errorSwitchBtn.background = GradientDrawable().apply {
            cornerRadius = 14f * density
            setColor(if (isDark) Color.argb(24, 255, 255, 255) else Color.argb(14, 15, 14, 19))
            setStroke((1 * density).toInt().coerceAtLeast(1), borderColor)
        }
        errorSwitchBtn.setTextColor(fgColor)
        progressBar.progressTintList = ColorStateList.valueOf(accentColor)
    }

    private fun pushTapFixToWeb() {
        if (!isTrustedServerOrigin(extractOrigin(webView.url))) return
        val script = AppTheme.webTapFixScript()
        webView.post {
            if (!isTrustedServerOrigin(extractOrigin(webView.url))) return@post
            webView.evaluateJavascript(script, null)
        }
    }

    private fun pushThemeToWeb() {
        if (!isTrustedServerOrigin(extractOrigin(webView.url))) return
        val mode = ServerPrefs.getThemeMode(this)
        val palette = ServerPrefs.getThemePalette(this)
        val night = AppTheme.isNight(this, mode)
        val script = AppTheme.webThemeScript(night = night, paletteId = palette, mode = mode)
        webView.post {
            if (!isTrustedServerOrigin(extractOrigin(webView.url))) return@post
            webView.evaluateJavascript(script, null)
        }
    }

    private fun syncLauncherIconNow() {
        val mode = ServerPrefs.getThemeMode(this)
        LauncherIcon.sync(applicationContext, AppTheme.isNight(this, mode))
    }

    private fun applyAppTheme(mode: String, palette: String, pushToWeb: Boolean) {
        val normMode = AppTheme.normalizeMode(mode)
        val normPalette = AppTheme.normalizePalette(palette)
        ServerPrefs.setThemeMode(this, normMode)
        ServerPrefs.setThemePalette(this, normPalette)
        AppCompatDelegate.setDefaultNightMode(AppTheme.nightModeFor(normMode))
        syncSystemBarIconAppearance()
        applyThemeSurfaceColors()
        if (pushToWeb) {
            pushThemeToWeb()
        }
        pendingLauncherIconSync = true
    }

    private fun createConfiguredWebViewInstance(): WebView {
        val bgColor = currentSurfaceColors().bgColorInt()
        return WebView(this).apply {
            layoutParams = FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT,
                FrameLayout.LayoutParams.MATCH_PARENT
            )
            setBackgroundColor(bgColor)
            overScrollMode = View.OVER_SCROLL_NEVER
        }
    }

    private fun buildContentView() {
        val colors = currentSurfaceColors()
        val bgColor = colors.bgColorInt()
        val fgColor = colors.fgColorInt()

        rootContainer = FrameLayout(this).apply {
            layoutParams = ViewGroup.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT
            )
            setBackgroundColor(bgColor)
        }

        webView = createConfiguredWebViewInstance()

        val density = resources.displayMetrics.density
        progressBar = ProgressBar(this, null, android.R.attr.progressBarStyleHorizontal).apply {
            layoutParams = FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT,
                (3 * density).toInt()
            ).apply {
                gravity = Gravity.TOP
            }
            max = 100
            progressTintList = ColorStateList.valueOf(colors.accentColorInt())
            visibility = View.GONE
        }

        errorSpinner = ProgressBar(this).apply {
            isIndeterminate = true
            layoutParams = LinearLayout.LayoutParams((40 * density).toInt(), (40 * density).toInt()).apply {
                gravity = Gravity.CENTER_HORIZONTAL
                bottomMargin = (14 * density).toInt()
            }
        }

        errorTitleText = TextView(this).apply {
            text = "服务正在部署或重启中"
            textSize = 17f
            typeface = Typeface.DEFAULT_BOLD
            gravity = Gravity.CENTER
            setPadding(0, 0, 0, (8 * density).toInt())
        }

        errorDetailText = TextView(this).apply {
            text = "正在自动重连，无需退出 App…"
            textSize = 13.5f
            gravity = Gravity.CENTER
            setLineSpacing(4 * density, 1f)
            setPadding(0, 0, 0, (8 * density).toInt())
        }

        errorHostText = TextView(this).apply {
            text = ""
            textSize = 11.5f
            gravity = Gravity.CENTER
            maxLines = 1
            setPadding(0, 0, 0, (18 * density).toInt())
        }

        errorRetryBtn = Button(this).apply {
            text = "立即重试"
            textSize = 14.5f
            typeface = Typeface.DEFAULT_BOLD
            isAllCaps = false
            stateListAnimator = null
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                (46 * density).toInt()
            ).apply {
                bottomMargin = (10 * density).toInt()
            }
            setOnClickListener { probeHealthAndReload(manual = true) }
        }

        errorSwitchBtn = Button(this).apply {
            text = "切换服务器地址"
            textSize = 13.5f
            isAllCaps = false
            stateListAnimator = null
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                (42 * density).toInt()
            )
            setOnClickListener { openNativeSettingsDialog() }
        }

        errorCard = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER_HORIZONTAL
            val cardPadH = (22 * density).toInt()
            val cardPadV = (24 * density).toInt()
            setPadding(cardPadH, cardPadV, cardPadH, cardPadV)
            val maxCardWidth = minOf((resources.displayMetrics.widthPixels - (44 * density).toInt()).coerceAtLeast((260 * density).toInt()), (360 * density).toInt())
            layoutParams = LinearLayout.LayoutParams(maxCardWidth, LinearLayout.LayoutParams.WRAP_CONTENT)
            addView(errorSpinner)
            addView(errorTitleText)
            addView(errorDetailText)
            addView(errorHostText)
            addView(errorRetryBtn)
            addView(errorSwitchBtn)
        }

        errorOverlay = LinearLayout(this).apply {
            layoutParams = FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT,
                FrameLayout.LayoutParams.MATCH_PARENT
            )
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER
            setPadding((22 * density).toInt(), (40 * density).toInt(), (22 * density).toInt(), (40 * density).toInt())
            setBackgroundColor(bgColor)
            isClickable = true
            isFocusable = true
            visibility = View.GONE
            addView(errorCard)
        }

        rootContainer.addView(webView)
        rootContainer.addView(progressBar)
        rootContainer.addView(errorOverlay)
        applyThemeSurfaceColors()
        setContentView(rootContainer)
    }

    private fun recreateWebViewAfterCrash() {
        val oldWebView = webView
        val oldIndex = rootContainer.indexOfChild(oldWebView).coerceAtLeast(0)
        rootContainer.removeView(oldWebView)
        try {
            oldWebView.destroy()
        } catch (_: Exception) {
        }
        pageLoadedOnce = false
        webReady = false
        webView = createConfiguredWebViewInstance()
        configureWebView(webView)
        rootContainer.addView(webView, oldIndex)
        ViewCompat.requestApplyInsets(rootContainer)
        Toast.makeText(this, "页面进程已自动恢复", Toast.LENGTH_SHORT).show()
        loadCurrentServer(clearCache = false)
    }

    private fun createCameraCaptureIntent(): Intent? {
        return try {
            val camDir = File(cacheDir, "camera").apply { mkdirs() }
            val photoFile = File(camDir, "agy_cam_${System.currentTimeMillis()}.jpg")
            val photoUri = FileProvider.getUriForFile(this, "${packageName}.fileprovider", photoFile)
            pendingCameraPhotoUri = photoUri
            Intent(MediaStore.ACTION_IMAGE_CAPTURE).apply {
                putExtra(MediaStore.EXTRA_OUTPUT, photoUri)
                addFlags(Intent.FLAG_GRANT_WRITE_URI_PERMISSION or Intent.FLAG_GRANT_READ_URI_PERMISSION)
            }
        } catch (_: Exception) {
            pendingCameraPhotoUri = null
            null
        }
    }

    @SuppressLint("SetJavaScriptEnabled", "RestrictedApi")
    private fun configureWebView(targetWebView: WebView) {
        val cookieManager = CookieManager.getInstance()
        cookieManager.setAcceptCookie(true)
        cookieManager.setAcceptThirdPartyCookies(targetWebView, true)

        targetWebView.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            @Suppress("DEPRECATION")
            databaseEnabled = true
            cacheMode = WebSettings.LOAD_DEFAULT
            mediaPlaybackRequiresUserGesture = false
            allowFileAccess = false
            allowContentAccess = true
            setSupportMultipleWindows(false)
            mixedContentMode = WebSettings.MIXED_CONTENT_COMPATIBILITY_MODE
            // Keep the Chrome base UA; private builds append their configured marker.
            userAgentString = listOf(userAgentString.replace("; wv)", ")").replace("Version/4.0 ", ""), BuildConfig.REMOTE_UA_TAG)
                .filter { it.isNotBlank() }.joinToString(" ")
            cachedUserAgent = userAgentString
        }
        if (WebViewFeature.isFeatureSupported(WebViewFeature.REQUESTED_WITH_HEADER_ALLOW_LIST)) {
            WebSettingsCompat.setRequestedWithHeaderOriginAllowList(targetWebView.settings, emptySet())
        }

        targetWebView.addJavascriptInterface(NativeBridge(this), "__agyNative")

        targetWebView.webChromeClient = object : WebChromeClient() {
            override fun onProgressChanged(view: WebView?, newProgress: Int) {
                if (newProgress in 1..99) {
                    progressBar.visibility = View.VISIBLE
                    progressBar.progress = newProgress
                } else {
                    progressBar.visibility = View.GONE
                }
            }

            override fun onShowFileChooser(
                webView: WebView?,
                filePathCallback: ValueCallback<Array<Uri>>?,
                fileChooserParams: FileChooserParams?
            ): Boolean {
                fileUploadCallback?.onReceiveValue(null)
                pendingCameraPhotoUri = null
                fileUploadCallback = filePathCallback
                return try {
                    val acceptTypes = fileChooserParams?.acceptTypes?.filter { it.isNotBlank() }.orEmpty()
                    val captureOnly = fileChooserParams?.isCaptureEnabled == true
                    val imageOnly = acceptTypes.isNotEmpty() && acceptTypes.all { it.startsWith("image/", ignoreCase = true) }
                    if (captureOnly) {
                        val camIntent = createCameraCaptureIntent()
                        if (camIntent != null) {
                            filePickerLauncher.launch(camIntent)
                            return true
                        }
                    }
                    val targetIntent = if (imageOnly) {
                        Intent(Intent.ACTION_GET_CONTENT).apply {
                            addCategory(Intent.CATEGORY_OPENABLE)
                            type = if (acceptTypes.size == 1) acceptTypes[0] else "image/*"
                            if (acceptTypes.size > 1) {
                                putExtra(Intent.EXTRA_MIME_TYPES, acceptTypes.toTypedArray())
                            }
                            putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true)
                        }
                    } else {
                        Intent(Intent.ACTION_OPEN_DOCUMENT).apply {
                            addCategory(Intent.CATEGORY_OPENABLE)
                            type = "*/*"
                            putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true)
                        }
                    }
                    filePickerLauncher.launch(targetIntent)
                    true
                } catch (_: Exception) {
                    fileUploadCallback = null
                    pendingCameraPhotoUri = null
                    false
                }
            }
        }

        targetWebView.setDownloadListener { url, _, contentDisposition, mimeType, _ ->
            if (url.isNullOrBlank()) return@setDownloadListener
            val guessed = URLUtil.guessFileName(url, contentDisposition, mimeType)
            onDownloadFile(url, guessed, mimeType.orEmpty())
        }

        targetWebView.webViewClient = object : WebViewClient() {
            override fun shouldOverrideUrlLoading(view: WebView?, request: WebResourceRequest?): Boolean {
                val req = request ?: return false
                val uri = req.url ?: return false
                val scheme = uri.scheme?.lowercase() ?: return false
                if (scheme != "http" && scheme != "https") {
                    // Block intent:// jumps back to Chrome during OAuth unless explicitly non-browser scheme
                    if (scheme == "intent" || scheme == "googlechrome" || scheme == "android-app") {
                        return true
                    }
                    openExternally(uri)
                    return true
                }
                val targetHost = uri.host?.lowercase()?.trim()
                val currentHost = view?.url?.let { runCatching { Uri.parse(it).host?.lowercase()?.trim() }.getOrNull() }
                val onNonServerAuthPage =
                    !currentHost.isNullOrEmpty() && !isServerHost(currentHost) && (authRedirectActive || isKnownAuthHost(currentHost))
                if (isAccessHost(targetHost) ||
                    (isServerHost(currentHost) && req.isRedirect && !isServerHost(targetHost)) ||
                    onNonServerAuthPage
                ) {
                    authRedirectActive = true
                }
                // Always keep exact server host, Cloudflare Access, and active IdP OAuth flows inside WebView;
                // user-tapped external links inside chat open in external browser/app.
                if (isServerOrAccessHost(targetHost) ||
                    (authRedirectActive && (req.isRedirect || !req.hasGesture() || isKnownAuthHost(targetHost) || onNonServerAuthPage))
                ) {
                    return false
                }
                openExternally(uri)
                return true
            }

            override fun onPageStarted(view: WebView?, url: String?, favicon: Bitmap?) {
                super.onPageStarted(view, url, favicon)
                mainFrameErrorShown = false
                val origin = extractOrigin(url)
                currentMainFrameOrigin = origin
                if (!isTrustedServerOrigin(origin)) {
                    webReady = false
                    val host = url?.let { runCatching { Uri.parse(it).host }.getOrNull() }
                    if (isAccessHost(host)) {
                        authRedirectActive = true
                    }
                }
            }

            override fun doUpdateVisitedHistory(view: WebView?, url: String?, isReload: Boolean) {
                super.doUpdateVisitedHistory(view, url, isReload)
                val origin = extractOrigin(url)
                currentMainFrameOrigin = origin
                if (!isTrustedServerOrigin(origin)) {
                    webReady = false
                }
            }

            override fun onPageFinished(view: WebView?, url: String?) {
                super.onPageFinished(view, url)
                val origin = extractOrigin(url)
                currentMainFrameOrigin = origin
                if (isTrustedServerOrigin(origin) && !isAccessCallbackPath(url)) {
                    authRedirectActive = false
                } else {
                    webReady = false
                }
                pageLoadedOnce = true
                val titleText = view?.title.orEmpty()
                if (!mainFrameErrorShown && isTrustedServerOrigin(origin) && isGatewayErrorTitle(titleText)) {
                    mainFrameErrorShown = true
                    startAutoRetry("服务正在部署或重启中", "检测到网关暂时不可用，通常几秒内自动恢复")
                    return
                }
                if (!mainFrameErrorShown) {
                    autoRetryAttempts = 0
                    cancelAutoRetry()
                    errorOverlay.visibility = View.GONE
                }
                CookieManager.getInstance().flush()
                pushLastInsetsToWeb()
                if (!mainFrameErrorShown && isTrustedServerOrigin(origin)) {
                    pushTapFixToWeb()
                    if (ServerPrefs.hasExplicitTheme(this@MainActivity)) {
                        pushThemeToWeb()
                    }
                }
                if (!mainFrameErrorShown && webReady && isTrustedServerOrigin(origin)) {
                    flushPendingDispatches()
                }
            }

            override fun onReceivedError(
                view: WebView?,
                request: WebResourceRequest?,
                error: WebResourceError?
            ) {
                if (request?.isForMainFrame == true) {
                    mainFrameErrorShown = true
                    val desc = error?.description?.toString().orEmpty()
                    startAutoRetry("网络连接暂时中断", if (desc.isNotBlank()) "错误：$desc" else "等待网络恢复后自动重连")
                }
            }

            override fun onReceivedHttpError(
                view: WebView?,
                request: WebResourceRequest?,
                errorResponse: WebResourceResponse?
            ) {
                super.onReceivedHttpError(view, request, errorResponse)
                val code = errorResponse?.statusCode ?: return
                if (request?.isForMainFrame == true &&
                    code in setOf(502, 503, 504, 520, 521, 522, 523, 524, 530)
                ) {
                    mainFrameErrorShown = true
                    startAutoRetry("服务正在部署或重启中", "网关暂时不可用 (HTTP $code)，通常几秒内自动恢复")
                }
            }

            override fun onRenderProcessGone(view: WebView?, detail: RenderProcessGoneDetail?): Boolean {
                if (view !== webView) return true
                runOnUiThread { recreateWebViewAfterCrash() }
                return true
            }
        }
    }

    private fun extractOrigin(rawUrl: String?): String {
        val raw = rawUrl?.trim().orEmpty()
        if (raw.isEmpty()) return ""
        return try {
            val uri = Uri.parse(raw)
            val scheme = uri.scheme?.lowercase()?.trim().orEmpty()
            val host = uri.host?.lowercase()?.trim().orEmpty()
            if ((scheme != "http" && scheme != "https") || host.isEmpty()) return ""
            val port = uri.port
            val omitPort = port <= 0 || (scheme == "http" && port == 80) || (scheme == "https" && port == 443)
            if (omitPort) "$scheme://$host" else "$scheme://$host:$port"
        } catch (_: Exception) {
            ""
        }
    }

    private fun expectedServerOrigin(): String = extractOrigin(ServerPrefs.getServerUrl(this))

    private fun isTrustedServerOrigin(origin: String? = currentMainFrameOrigin): Boolean {
        val expected = expectedServerOrigin()
        val candidate = origin?.trim().orEmpty()
        return expected.isNotEmpty() && candidate == expected
    }

    private fun isServerHost(host: String?): Boolean {
        val target = host?.lowercase()?.trim() ?: return false
        val serverHost = runCatching { Uri.parse(ServerPrefs.getServerUrl(this)).host?.lowercase()?.trim() }.getOrNull()
        return !serverHost.isNullOrEmpty() && target == serverHost
    }

    private fun isAccessHost(host: String?): Boolean {
        val target = host?.lowercase()?.trim() ?: return false
        return target == "cloudflareaccess.com" || target.endsWith(".cloudflareaccess.com")
    }

    private fun isAccessCallbackPath(rawUrl: String?): Boolean {
        val path = rawUrl?.let { runCatching { Uri.parse(it).path?.lowercase() }.getOrNull() }.orEmpty()
        return path.startsWith("/cdn-cgi/access/")
    }

    private fun isServerOrAccessHost(host: String?): Boolean = isServerHost(host) || isAccessHost(host)

    private fun isKnownAuthHost(host: String?): Boolean {
        val target = host?.lowercase()?.trim() ?: return false
        if (isAccessHost(target)) return true
        return target == "cloudflare.com" || target.endsWith(".cloudflare.com") ||
            target == "accounts.google.com" ||
            target == "google.com" || target.endsWith(".google.com") ||
            target.endsWith(".googleapis.com") ||
            target.endsWith(".googleusercontent.com") ||
            target.endsWith(".gstatic.com") ||
            target == "youtube.com" || target.endsWith(".youtube.com") ||
            target == "login.microsoftonline.com" ||
            target == "login.live.com" ||
            target == "github.com" || target.endsWith(".github.com") ||
            target.endsWith(".githubusercontent.com") ||
            target == "appleid.apple.com" ||
            target.endsWith(".okta.com") ||
            target.endsWith(".auth0.com")
    }

    private fun openExternally(uri: Uri) {
        try {
            startActivity(Intent(Intent.ACTION_VIEW, uri))
        } catch (_: Exception) {
        }
    }

    private fun registerNetworkMonitor() {
        val cm = connectivityManager ?: return
        try {
            cm.registerDefaultNetworkCallback(networkCallback)
            networkCallbackRegistered = true
        } catch (_: Exception) {
            networkCallbackRegistered = false
        }
        syncNetworkStateNow(pushToWeb = false)
    }

    private fun unregisterNetworkMonitor() {
        pendingNetworkDispatch?.let { mainHandler.removeCallbacks(it) }
        pendingNetworkDispatch = null
        if (!networkCallbackRegistered) return
        networkCallbackRegistered = false
        try {
            connectivityManager?.unregisterNetworkCallback(networkCallback)
        } catch (_: Exception) {
        }
    }

    private fun scheduleNetworkStateSync() {
        pendingNetworkDispatch?.let { mainHandler.removeCallbacks(it) }
        val task = Runnable { syncNetworkStateNow(pushToWeb = true) }
        pendingNetworkDispatch = task
        mainHandler.postDelayed(task, 250L)
    }

    private fun readCurrentNetworkState(): Pair<Boolean, String> {
        val cm = connectivityManager ?: return Pair(true, "unknown")
        val active = cm.activeNetwork ?: return Pair(false, "none")
        val caps = cm.getNetworkCapabilities(active) ?: return Pair(false, "none")
        val hasInternet = caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)
        if (!hasInternet) return Pair(false, "none")
        val base = when {
            caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) -> "wifi"
            caps.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR) -> "cellular"
            caps.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET) -> "ethernet"
            else -> "other"
        }
        val transport = if (caps.hasTransport(NetworkCapabilities.TRANSPORT_VPN)) "$base+vpn" else base
        return Pair(true, transport)
    }

    private fun syncNetworkStateNow(pushToWeb: Boolean) {
        val (online, transport) = readCurrentNetworkState()
        val changed = online != lastNetworkOnline || transport != lastNetworkTransport
        lastNetworkOnline = online
        lastNetworkTransport = transport
        val payload = JSONObject().apply {
            put("online", online)
            put("transport", transport)
        }.toString()
        lastNetworkJson = payload

        if (!isInForeground && online && changed) {
            NativeWsWatcher.notifyNetworkAvailable()
        }
        if (online && errorOverlay.visibility == View.VISIBLE) {
            probeHealthAndReload(manual = false)
            return
        }
        if (pushToWeb && changed) {
            pushLastNetworkToWeb()
        }
    }

    private fun pushLastNetworkToWeb() {
        val json = lastNetworkJson ?: return
        if (!webReady || !isTrustedServerOrigin()) return
        webView.post {
            if (!isTrustedServerOrigin(extractOrigin(webView.url))) return@post
            webView.evaluateJavascript(
                "window.__agyNativeNetworkChange && window.__agyNativeNetworkChange($json);",
                null
            )
        }
    }

    private fun bindWindowInsets() {
        ViewCompat.setOnApplyWindowInsetsListener(rootContainer) { _, insets ->
            val sys = insets.getInsets(WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout())
            val ime = insets.getInsets(WindowInsetsCompat.Type.ime())
            val density = resources.displayMetrics.density.coerceAtLeast(1f)

            val lp = webView.layoutParams as FrameLayout.LayoutParams
            val targetBottomMargin = if (ime.bottom > 0) ime.bottom else 0
            if (lp.bottomMargin != targetBottomMargin) {
                lp.bottomMargin = targetBottomMargin
                webView.layoutParams = lp
            }

            val topDp = (sys.top / density)
            val bottomDp = if (ime.bottom > 0) 0f else (sys.bottom / density)
            val leftDp = (sys.left / density)
            val rightDp = (sys.right / density)
            val imeDp = (ime.bottom / density)

            val payload = JSONObject().apply {
                put("top", topDp.toDouble())
                put("bottom", bottomDp.toDouble())
                put("left", leftDp.toDouble())
                put("right", rightDp.toDouble())
                put("imeBottom", imeDp.toDouble())
            }.toString()
            lastInsetsJson = payload
            pushLastInsetsToWeb()
            insets
        }
        ViewCompat.requestApplyInsets(rootContainer)
    }

    private fun pushLastInsetsToWeb() {
        val json = lastInsetsJson ?: return
        if (!pageLoadedOnce && !webReady) return
        webView.post {
            webView.evaluateJavascript(
                "window.__agyApplyNativeInsets && window.__agyApplyNativeInsets($json);",
                null
            )
        }
    }

    private fun bindBackGesture() {
        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                if (errorOverlay.visibility == View.VISIBLE) {
                    handleExitConfirmation()
                    return
                }
                webView.evaluateJavascript(
                    "(function(){ if (typeof window.__agyNativeBack !== 'function') return '0'; return window.__agyNativeBack() ? '1' : '2'; })()"
                ) { raw ->
                    val token = raw?.trim()?.trim('"') ?: "0"
                    when (token) {
                        "1", "true" -> Unit // Handled by SPA overlay/modal/view navigation
                        "2" -> handleExitConfirmation() // At SPA root: avoid stale WebView history/OAuth back-traps
                        else -> {
                            if (webView.canGoBack()) {
                                webView.goBack()
                            } else {
                                handleExitConfirmation()
                            }
                        }
                    }
                }
            }
        })
    }

    private fun handleExitConfirmation() {
        val now = System.currentTimeMillis()
        if (now - lastBackPressedMs < 2000L) {
            finish()
        } else {
            lastBackPressedMs = now
            Toast.makeText(this, "再按一次退出 AGY Remote", Toast.LENGTH_SHORT).show()
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        handleIncomingIntent(intent)
        val launchUrl = pendingLaunchUrl
        if (!launchUrl.isNullOrEmpty()) {
            pendingLaunchUrl = null
            webReady = false
            webView.loadUrl(launchUrl)
        } else if (webReady) {
            flushPendingDispatches()
        }
    }

    private fun handleIncomingIntent(intent: Intent?) {
        if (intent == null) return
        if (intent.action == Intent.ACTION_VIEW) {
            val viewUri = intent.data
            if (viewUri != null && (viewUri.scheme == "https" || viewUri.scheme == "http") && isServerHost(viewUri.host)) {
                val rawUrl = viewUri.toString()
                pendingLaunchUrl = if (isAccessCallbackPath(rawUrl)) {
                    ServerPrefs.getServerUrl(this)
                } else {
                    rawUrl
                }
            }
        }
        val focusCid = intent.getStringExtra(NotificationHelper.EXTRA_CASCADE_ID)?.trim()
        if (!focusCid.isNullOrEmpty()) {
            pendingFocusCascadeId = focusCid
        }

        val action = intent.action
        val sharedUris = mutableListOf<Uri>()
        if (action == Intent.ACTION_SEND && intent.type?.startsWith("image/") == true) {
            val single = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                intent.getParcelableExtra(Intent.EXTRA_STREAM, Uri::class.java)
            } else {
                @Suppress("DEPRECATION")
                intent.getParcelableExtra(Intent.EXTRA_STREAM)
            }
            if (single != null) sharedUris.add(single)
        } else if (action == Intent.ACTION_SEND_MULTIPLE && intent.type?.startsWith("image/") == true) {
            val multi = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                intent.getParcelableArrayListExtra(Intent.EXTRA_STREAM, Uri::class.java)
            } else {
                @Suppress("DEPRECATION")
                intent.getParcelableArrayListExtra(Intent.EXTRA_STREAM)
            }
            if (!multi.isNullOrEmpty()) sharedUris.addAll(multi)
        }

        if (sharedUris.isNotEmpty()) {
            ioExecutor.execute {
                val json = ShareMediaHelper.encodeUrisToJson(applicationContext, sharedUris)
                if (json != null) {
                    runOnUiThread {
                        pendingSharedMediaJson = json
                        if (webReady) flushPendingDispatches()
                    }
                }
            }
        }
    }

    private fun flushPendingDispatches() {
        if (!webReady || !isTrustedServerOrigin(extractOrigin(webView.url))) return
        val cid = pendingFocusCascadeId
        if (!cid.isNullOrEmpty()) {
            pendingFocusCascadeId = null
            val quoted = JSONObject.quote(cid)
            webView.post {
                if (!isTrustedServerOrigin(extractOrigin(webView.url))) return@post
                webView.evaluateJavascript(
                    "window.__agyFocusConversation && window.__agyFocusConversation($quoted);",
                    null
                )
            }
        }
        val mediaJson = pendingSharedMediaJson
        if (!mediaJson.isNullOrEmpty()) {
            pendingSharedMediaJson = null
            webView.post {
                if (!isTrustedServerOrigin(extractOrigin(webView.url))) return@post
                webView.evaluateJavascript(
                    "window.__agyReceiveSharedMedia && window.__agyReceiveSharedMedia($mediaJson);",
                    null
                )
            }
        }
    }

    private fun isGatewayErrorTitle(title: String): Boolean {
        val t = title.trim().lowercase()
        if (t.isEmpty()) return false
        return t.contains("502 bad gateway") ||
            t.contains("503 service") ||
            t.contains("504 gateway") ||
            t.contains("bad gateway")
    }

    private fun cancelAutoRetry() {
        autoRetryRunnable?.let { rootContainer.removeCallbacks(it) }
        autoRetryRunnable = null
        autoRetryCountdown = 0
    }

    private fun startAutoRetry(title: String, reason: String) {
        autoRetryTitle = title
        autoRetryReason = reason
        errorTitleText.text = title
        errorHostText.text = ServerPrefs.getServerUrl(this)
        errorRetryBtn.isEnabled = true
        errorOverlay.visibility = View.VISIBLE
        scheduleAutoRetryCountdown()
    }

    private fun scheduleAutoRetryCountdown() {
        cancelAutoRetry()
        autoRetryCountdown = 3
        val tick = object : Runnable {
            override fun run() {
                if (isFinishing || isDestroyed || !mainFrameErrorShown) {
                    cancelAutoRetry()
                    return
                }
                if (healthProbeInFlight) return
                if (autoRetryCountdown <= 0) {
                    probeHealthAndReload(manual = false)
                    return
                }
                val suffix = if (autoRetryAttempts > 0) "（已重试 $autoRetryAttempts 次）" else ""
                errorDetailText.text = "$autoRetryReason\n$autoRetryCountdown 秒后自动检测恢复$suffix"
                autoRetryCountdown -= 1
                rootContainer.postDelayed(this, 1000L)
            }
        }
        autoRetryRunnable = tick
        tick.run()
    }

    private fun probeHealthAndReload(manual: Boolean) {
        if (isFinishing || isDestroyed || healthProbeInFlight) return
        cancelAutoRetry()
        healthProbeInFlight = true
        autoRetryAttempts += 1
        val attemptNum = autoRetryAttempts
        val serverUrl = ServerPrefs.getServerUrl(this).trim().removeSuffix("/")
        errorHostText.text = serverUrl
        errorRetryBtn.isEnabled = false
        errorDetailText.text = "$autoRetryReason\n正在检测服务状态（第 $attemptNum 次）…"
        val ua = cachedUserAgent
        val cookie = runCatching { CookieManager.getInstance().getCookie(serverUrl) }.getOrNull().orEmpty()

        ioExecutor.execute {
            var ready = false
            var authRedirect = false
            var lastCode = 0
            try {
                val conn = (URL("$serverUrl/api/health").openConnection() as HttpURLConnection).apply {
                    requestMethod = "GET"
                    instanceFollowRedirects = false
                    connectTimeout = 4_000
                    readTimeout = 4_000
                    useCaches = false
                    setRequestProperty("Cache-Control", "no-store")
                    if (ua.isNotBlank()) setRequestProperty("User-Agent", ua)
                    if (cookie.isNotBlank()) setRequestProperty("Cookie", cookie)
                }
                try {
                    lastCode = conn.responseCode
                    val ct = conn.contentType.orEmpty().lowercase()
                    ready = lastCode in 200..299 && !ct.contains("text/html")
                    authRedirect = !ready && (
                        lastCode in setOf(301, 302, 303, 307, 308) ||
                            ((lastCode == 401 || lastCode == 403) && ct.contains("text/html"))
                        )
                } finally {
                    conn.disconnect()
                }
            } catch (_: Exception) {
                lastCode = 0
            }

            runOnUiThread {
                healthProbeInFlight = false
                if (isFinishing || isDestroyed) return@runOnUiThread
                errorRetryBtn.isEnabled = true
                if (ready) {
                    errorDetailText.text = "服务已恢复，正在进入…"
                    loadCurrentServer(clearCache = false, keepOverlayUntilLoaded = true)
                } else if (authRedirect) {
                    loadCurrentServer(clearCache = false, keepOverlayUntilLoaded = false)
                } else {
                    if (lastCode in setOf(502, 503, 504, 520, 521, 522, 523, 524, 530)) {
                        autoRetryReason = "网关暂时不可用 (HTTP $lastCode)，通常几秒内自动恢复"
                    } else if (manual) {
                        autoRetryReason = "服务尚未恢复，继续等待自动重连"
                    }
                    mainFrameErrorShown = true
                    errorOverlay.visibility = View.VISIBLE
                    scheduleAutoRetryCountdown()
                }
            }
        }
    }

    private fun loadCurrentServer(clearCache: Boolean, keepOverlayUntilLoaded: Boolean = false) {
        cancelAutoRetry()
        mainFrameErrorShown = false
        if (!keepOverlayUntilLoaded) {
            errorOverlay.visibility = View.GONE
        }
        currentMainFrameOrigin = ""
        authRedirectActive = false
        webReady = false
        if (clearCache) {
            webView.clearCache(true)
        }
        val targetUrl = pendingLaunchUrl?.takeIf { it.isNotBlank() } ?: ServerPrefs.getServerUrl(this)
        pendingLaunchUrl = null
        webView.loadUrl(targetUrl)
    }

    override fun onConfigurationChanged(newConfig: Configuration) {
        super.onConfigurationChanged(newConfig)
        syncSystemBarIconAppearance()
        applyThemeSurfaceColors()
        if (ServerPrefs.hasExplicitTheme(this) && ServerPrefs.getThemeMode(this) == AppTheme.MODE_SYSTEM) {
            pushThemeToWeb()
        }
        pendingLauncherIconSync = true
        ViewCompat.requestApplyInsets(rootContainer)
    }

    override fun onResume() {
        super.onResume()
        isInForeground = true
        webView.onResume()
        NativeWsWatcher.setAppForeground(true)
        syncSystemBarIconAppearance()
        CookieManager.getInstance().flush()
        syncNetworkStateNow(pushToWeb = true)
        AppUpdater.resumePendingInstall(this)
        val now = System.currentTimeMillis()
        if (webReady && isTrustedServerOrigin(extractOrigin(webView.url)) && now - lastResumeDispatchMs > 600L) {
            lastResumeDispatchMs = now
            webView.post {
                if (!isTrustedServerOrigin(extractOrigin(webView.url))) return@post
                webView.evaluateJavascript(
                    "window.__agyNativeResume && window.__agyNativeResume();",
                    null
                )
            }
        }
    }

    override fun onPause() {
        isInForeground = false
        webView.onPause()
        NativeWsWatcher.setAppForeground(false)
        super.onPause()
        CookieManager.getInstance().flush()
    }

    override fun onStop() {
        super.onStop()
        if (pendingLauncherIconSync) {
            pendingLauncherIconSync = false
            syncLauncherIconNow()
        }
    }

    override fun onDestroy() {
        cancelAutoRetry()
        KeepAliveService.onStoppedListener = null
        AppUpdater.onActivityDestroyed(this)
        unregisterNetworkMonitor()
        ioExecutor.shutdownNow()
        runCatching { webView.removeJavascriptInterface("__agyNative") }
        webView.destroy()
        super.onDestroy()
    }

    private fun openNativeSettingsDialog() {
        SettingsDialog.show(
            context = this,
            onServerUrlUpdated = { _ -> loadCurrentServer(clearCache = false) },
            onForceReload = { clear -> loadCurrentServer(clearCache = clear) },
            onKeepAliveToggled = { enabled -> applyKeepAliveToggle(enabled) },
            onCheckForUpdate = { AppUpdater.checkForUpdate(this, false) },
            onThemeUpdated = { mode, palette -> applyAppTheme(mode, palette, pushToWeb = true) }
        )
    }

    override fun onOpenSettings() {
        if (!isTrustedServerOrigin()) return
        runOnUiThread {
            if (!isTrustedServerOrigin(extractOrigin(webView.url))) return@runOnUiThread
            openNativeSettingsDialog()
        }
    }

    override fun onNotify(title: String, body: String, tag: String, category: String, cascadeId: String) {
        if (!isTrustedServerOrigin()) return
        runOnUiThread {
            if (!isTrustedServerOrigin(extractOrigin(webView.url))) return@runOnUiThread
            if (!NotificationHelper.hasNotificationPermission(this)) {
                requestPostNotificationPermission()
                return@runOnUiThread
            }
            NotificationHelper.showNotification(this, title, body, tag, category, cascadeId)
        }
    }

    override fun onVibrate(timings: LongArray) {
        if (!isTrustedServerOrigin()) return
        NotificationHelper.vibratePattern(applicationContext, timings)
    }

    private fun requestPostNotificationPermission() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU && !NotificationHelper.hasNotificationPermission(this)) {
            notificationPermissionLauncher.launch(Manifest.permission.POST_NOTIFICATIONS)
        }
    }

    override fun onRequestNotificationPermission() {
        if (!isTrustedServerOrigin()) return
        runOnUiThread {
            if (!isTrustedServerOrigin(extractOrigin(webView.url))) return@runOnUiThread
            requestPostNotificationPermission()
        }
    }

    override fun onReloadPage(clearCache: Boolean) {
        if (!isTrustedServerOrigin()) return
        runOnUiThread {
            if (!isTrustedServerOrigin(extractOrigin(webView.url))) return@runOnUiThread
            loadCurrentServer(clearCache = clearCache)
        }
    }

    override fun onSetAppTheme(mode: String, palette: String) {
        if (!isTrustedServerOrigin()) return
        runOnUiThread {
            if (!isTrustedServerOrigin(extractOrigin(webView.url))) return@runOnUiThread
            applyAppTheme(mode, palette, pushToWeb = false)
        }
    }

    override fun onGetAppTheme(): String {
        if (!isTrustedServerOrigin()) return ""
        return JSONObject()
            .put("mode", ServerPrefs.getThemeMode(this))
            .put("palette", ServerPrefs.getThemePalette(this))
            .put("explicit", ServerPrefs.hasExplicitTheme(this))
            .toString()
    }

    override fun onWebReady() {
        runOnUiThread {
            val liveOrigin = extractOrigin(webView.url)
            if (liveOrigin.isNotEmpty()) currentMainFrameOrigin = liveOrigin
            if (!isTrustedServerOrigin()) return@runOnUiThread
            webReady = true
            pushLastInsetsToWeb()
            pushLastNetworkToWeb()
            pushTapFixToWeb()
            if (ServerPrefs.hasExplicitTheme(this)) {
                pushThemeToWeb()
            }
            flushPendingDispatches()
            if (!hasAutoCheckedUpdate) {
                hasAutoCheckedUpdate = true
                mainHandler.postDelayed({
                    if (!isFinishing && !isDestroyed && isTrustedServerOrigin(extractOrigin(webView.url))) {
                        AppUpdater.checkForUpdate(this, silent = true)
                    }
                }, 3500L)
            }
        }
    }

    override fun getCurrentServerUrl(): String {
        if (!isTrustedServerOrigin()) return ""
        return ServerPrefs.getServerUrl(this)
    }

    override fun isKeepAliveEnabled(): Boolean {
        if (!isTrustedServerOrigin()) return false
        return ServerPrefs.isKeepAliveEnabled(this)
    }

    private fun applyKeepAliveToggle(enabled: Boolean): Boolean {
        if (!enabled) {
            ServerPrefs.setKeepAliveEnabled(this, false)
            KeepAliveService.stop(this)
            return false
        }
        if (!NotificationHelper.hasNotificationPermission(this)) {
            runOnUiThread { requestPostNotificationPermission() }
        }
        val started = KeepAliveService.start(this, KeepAliveService.lastStatusText)
        ServerPrefs.setKeepAliveEnabled(this, started)
        if (!started) {
            runOnUiThread {
                Toast.makeText(this, "系统当前限制启动后台服务，请稍后重试或关闭电池优化", Toast.LENGTH_LONG).show()
            }
        }
        return started
    }

    override fun onSetKeepAliveEnabled(enabled: Boolean): Boolean {
        if (!isTrustedServerOrigin()) return false
        return applyKeepAliveToggle(enabled)
    }

    override fun onUpdateKeepAliveStatus(statusText: String) {
        if (!isTrustedServerOrigin()) return
        KeepAliveService.updateStatus(this, statusText)
    }

    override fun onUpdateKeepAliveState(stateJson: String) {
        if (!isTrustedServerOrigin()) return
        KeepAliveService.updateState(this, stateJson)
    }

    override fun onGetWatcherPublicKeyJwk(): String {
        if (!isTrustedServerOrigin()) return ""
        return NativeCrypto.getOrCreatePublicKeyJwk().orEmpty()
    }

    override fun onSyncWatcherConfig(configJson: String) {
        if (!isTrustedServerOrigin()) return
        val raw = configJson.trim()
        if (raw.isEmpty()) return
        try {
            val obj = JSONObject(raw)
            if (obj.has("deviceId")) {
                ServerPrefs.setDeviceId(this, obj.optString("deviceId", ""))
            }
            if (obj.has("alertsEnabled")) {
                ServerPrefs.setAlertsEnabled(this, obj.optBoolean("alertsEnabled", true))
            }
            if (obj.has("alertIncludeProject")) {
                ServerPrefs.setAlertIncludeProject(this, obj.optBoolean("alertIncludeProject", true))
            }
            if (obj.optBoolean("bound", false) && KeepAliveService.isRunning) {
                NativeWsWatcher.kickReconnect()
            }
        } catch (_: Exception) {
        }
    }

    override fun onMarkConversationRead(cascadeId: String) {
        if (!isTrustedServerOrigin()) return
        NativeWsWatcher.markRead(cascadeId)
    }

    override fun onCheckForUpdate(silent: Boolean) {
        if (!isTrustedServerOrigin()) return
        runOnUiThread {
            if (!isTrustedServerOrigin(extractOrigin(webView.url))) return@runOnUiThread
            AppUpdater.checkForUpdate(this, silent)
        }
    }

    override fun onDownloadFile(url: String, fileName: String, mimeType: String): Boolean {
        if (!isTrustedServerOrigin()) return false
        val trimmedUrl = url.trim()
        val parsed = runCatching { Uri.parse(trimmedUrl) }.getOrNull() ?: return false
        val scheme = parsed.scheme?.lowercase() ?: return false
        if (scheme != "http" && scheme != "https") return false
        if (!isTrustedServerOrigin(extractOrigin(trimmedUrl))) return false

        val safeName = fileName
            .replace(Regex("[\\\\/:*?\"<>|\\r\\n\\u0000]+"), "_")
            .trim()
            .let { if (it.isEmpty() || it == "." || it == "..") "download.bin" else it }
            .take(120)
        val effectiveMime = mimeType.trim().ifEmpty { "application/octet-stream" }
        val cookies = CookieManager.getInstance().getCookie(trimmedUrl).orEmpty()
        val ua = cachedUserAgent.ifBlank {
            listOf("AGYRemote-Android/${BuildConfig.VERSION_NAME}", BuildConfig.REMOTE_UA_TAG)
                .filter { it.isNotBlank() }
                .joinToString(" ")
        }

        ioExecutor.execute {
            var conn: HttpURLConnection? = null
            try {
                conn = (URL(trimmedUrl).openConnection() as HttpURLConnection).apply {
                    requestMethod = "GET"
                    connectTimeout = 15_000
                    readTimeout = 45_000
                    instanceFollowRedirects = false
                    setRequestProperty("User-Agent", ua)
                    if (cookies.isNotBlank()) setRequestProperty("Cookie", cookies)
                }
                val code = conn.responseCode
                val ct = conn.contentType.orEmpty().lowercase()
                val isAuthExpired =
                    code in setOf(301, 302, 303, 307, 308) ||
                        ((code == 401 || code == 403) && ct.contains("text/html"))
                if (isAuthExpired) {
                    runOnUiThread {
                        if (isFinishing || isDestroyed) return@runOnUiThread
                        Toast.makeText(this, "登录态已过期，正在跳转重新验证…", Toast.LENGTH_LONG).show()
                        val base = ServerPrefs.getServerUrl(this).trim().removeSuffix("/")
                        if (base.isNotEmpty()) {
                            authRedirectActive = true
                            webReady = false
                            webView.loadUrl("$base/?reauth=${System.currentTimeMillis()}")
                        } else {
                            loadCurrentServer(clearCache = false)
                        }
                    }
                    return@execute
                }
                if (code !in 200..299) {
                    throw IllegalStateException("HTTP $code")
                }
                val resolvedMime = conn.contentType?.substringBefore(';')?.trim()?.takeIf { it.isNotBlank() } ?: effectiveMime
                var savedName = safeName
                val savedUri: Uri = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                    val values = ContentValues().apply {
                        put(MediaStore.Downloads.DISPLAY_NAME, safeName)
                        put(MediaStore.Downloads.MIME_TYPE, resolvedMime)
                        put(MediaStore.Downloads.RELATIVE_PATH, "${Environment.DIRECTORY_DOWNLOADS}/AGYRemote")
                        put(MediaStore.Downloads.IS_PENDING, 1)
                    }
                    val uri = contentResolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values)
                        ?: throw IllegalStateException("mediastore_insert_failed")
                    try {
                        contentResolver.openOutputStream(uri)?.use { out ->
                            conn.inputStream.use { inp -> inp.copyTo(out, 16 * 1024) }
                        } ?: throw IllegalStateException("output_stream_null")
                        val doneValues = ContentValues().apply { put(MediaStore.Downloads.IS_PENDING, 0) }
                        contentResolver.update(uri, doneValues, null, null)
                        uri
                    } catch (e: Exception) {
                        runCatching { contentResolver.delete(uri, null, null) }
                        throw e
                    }
                } else {
                    val dlDir = File(getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS) ?: cacheDir, "AGYRemote").apply { mkdirs() }
                    val outFile = resolveUniqueDownloadFile(dlDir, safeName)
                    savedName = outFile.name
                    try {
                        FileOutputStream(outFile).use { out ->
                            conn.inputStream.use { inp -> inp.copyTo(out, 16 * 1024) }
                        }
                    } catch (e: Exception) {
                        runCatching { outFile.delete() }
                        throw e
                    }
                    FileProvider.getUriForFile(this, "${packageName}.fileprovider", outFile)
                }

                runOnUiThread {
                    Toast.makeText(this, "已下载至 Download/AGYRemote/$savedName", Toast.LENGTH_LONG).show()
                }
                postDownloadCompleteNotification(savedName, savedUri, resolvedMime)
            } catch (e: Exception) {
                runOnUiThread {
                    Toast.makeText(this, "下载失败: ${e.message ?: "网络异常"}", Toast.LENGTH_LONG).show()
                }
            } finally {
                conn?.disconnect()
            }
        }
        return true
    }

    @SuppressLint("MissingPermission")
    private fun postDownloadCompleteNotification(fileName: String, fileUri: Uri, mimeType: String) {
        if (!NotificationHelper.hasNotificationPermission(this)) return
        NotificationHelper.ensureChannels(this)
        val viewIntent = Intent(Intent.ACTION_VIEW).apply {
            setDataAndType(fileUri, mimeType)
            addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_ACTIVITY_NEW_TASK)
        }
        val pi = PendingIntent.getActivity(
            this,
            fileName.hashCode() and 0x7fffffff,
            Intent.createChooser(viewIntent, "打开 $fileName"),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )
        val notif = NotificationCompat.Builder(this, NotificationHelper.CHANNEL_COMPLETED)
            .setSmallIcon(R.mipmap.ic_launcher)
            .setContentTitle("文件下载完成")
            .setContentText("已保存至 Download/AGYRemote/$fileName")
            .setAutoCancel(true)
            .setContentIntent(pi)
            .build()
        runCatching {
            NotificationManagerCompat.from(this).notify(39000 + (fileName.hashCode() and 0x3fff), notif)
        }
    }
}
