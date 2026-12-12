package com.agystudio.remote

import android.webkit.JavascriptInterface
import org.json.JSONArray

class NativeBridge(
    private val host: HostActions
) {
    interface HostActions {
        fun onOpenSettings()
        fun onOpenDownloads()
        fun onNotify(
            title: String,
            body: String,
            tag: String,
            category: String,
            cascadeId: String,
            engine: String = ""
        )
        fun onVibrate(timings: LongArray)
        fun onRequestNotificationPermission()
        fun onReloadPage(clearCache: Boolean)
        fun onWebReady()
        fun getCurrentServerUrl(): String
        fun isKeepAliveEnabled(): Boolean
        fun onSetKeepAliveEnabled(enabled: Boolean): Boolean
        fun onUpdateKeepAliveStatus(statusText: String)
        fun onUpdateKeepAliveState(stateJson: String)
        fun onGetWatcherPublicKeyJwk(): String
        fun onSyncWatcherConfig(configJson: String)
        fun onMarkConversationRead(cascadeId: String)
        fun onCheckForUpdate(silent: Boolean)
        fun onDownloadFile(url: String, fileName: String, mimeType: String): Boolean
        fun onSetAppTheme(mode: String, palette: String)
        fun onGetAppTheme(): String
        fun onSetAppBrightness(mode: String, delta: Int, fixed: Int, darkOnly: Boolean, isDark: Boolean)
        fun onGetAppBrightness(): String
    }

    @JavascriptInterface
    fun isNative(): Boolean = true

    @JavascriptInterface
    fun onWebReady() {
        host.onWebReady()
    }

    @JavascriptInterface
    fun getAppVersion(): String = BuildConfig.VERSION_NAME

    @JavascriptInterface
    fun getServerUrl(): String = host.getCurrentServerUrl()

    @JavascriptInterface
    fun isKeepAliveEnabled(): Boolean = host.isKeepAliveEnabled()

    @JavascriptInterface
    fun setKeepAliveEnabled(enabled: Boolean): Boolean = host.onSetKeepAliveEnabled(enabled)

    @JavascriptInterface
    fun updateKeepAliveStatus(statusText: String?) {
        host.onUpdateKeepAliveStatus(statusText.orEmpty())
    }

    @JavascriptInterface
    fun updateKeepAliveState(stateJson: String?) {
        host.onUpdateKeepAliveState(stateJson.orEmpty())
    }

    @JavascriptInterface
    fun getWatcherPublicKeyJwk(): String = host.onGetWatcherPublicKeyJwk()

    @JavascriptInterface
    fun syncWatcherConfig(configJson: String?) {
        host.onSyncWatcherConfig(configJson.orEmpty())
    }

    @JavascriptInterface
    fun markConversationRead(cascadeId: String?) {
        host.onMarkConversationRead(cascadeId.orEmpty())
    }

    @JavascriptInterface
    fun checkForUpdate(silent: Boolean) {
        host.onCheckForUpdate(silent)
    }

    @JavascriptInterface
    fun downloadFile(url: String?, fileName: String?, mimeType: String?): Boolean {
        return host.onDownloadFile(url.orEmpty(), fileName.orEmpty(), mimeType.orEmpty())
    }

    @JavascriptInterface
    fun openDownloads() {
        host.onOpenDownloads()
    }

    @JavascriptInterface
    fun openNativeSettings() {
        host.onOpenSettings()
    }

    @JavascriptInterface
    fun notify(title: String?, body: String?, tag: String?, category: String?, cascadeId: String?) {
        val (cid, eng) = NotificationHelper.parseTarget(cascadeId, "")
        host.onNotify(
            title.orEmpty(),
            body.orEmpty(),
            tag.orEmpty(),
            category.orEmpty(),
            cid,
            eng
        )
    }

    @JavascriptInterface
    fun notifyWithEngine(
        title: String?,
        body: String?,
        tag: String?,
        category: String?,
        cascadeId: String?,
        engine: String?
    ) {
        val (cid, eng) = NotificationHelper.parseTarget(cascadeId, engine)
        host.onNotify(
            title.orEmpty(),
            body.orEmpty(),
            tag.orEmpty(),
            category.orEmpty(),
            cid,
            eng
        )
    }

    @JavascriptInterface
    fun vibrate(patternJson: String?) {
        if (patternJson.isNullOrBlank()) return
        try {
            val arr = JSONArray(patternJson)
            val count = arr.length().coerceAtMost(8)
            val timings = LongArray(count) { idx -> arr.optLong(idx, 35L) }
            host.onVibrate(timings)
        } catch (_: Exception) {
        }
    }

    @JavascriptInterface
    fun requestNotificationPermission() {
        host.onRequestNotificationPermission()
    }

    @JavascriptInterface
    fun reloadPage(clearCache: Boolean) {
        host.onReloadPage(clearCache)
    }

    @JavascriptInterface
    fun setAppTheme(mode: String?, palette: String?) {
        host.onSetAppTheme(mode.orEmpty(), palette.orEmpty())
    }

    @JavascriptInterface
    fun getAppTheme(): String = host.onGetAppTheme()

    @JavascriptInterface
    fun setAppBrightness(mode: String?, delta: Int, fixed: Int, darkOnly: Boolean, isDark: Boolean) {
        host.onSetAppBrightness(mode.orEmpty(), delta, fixed, darkOnly, isDark)
    }

    @JavascriptInterface
    fun getAppBrightness(): String = host.onGetAppBrightness()
}
