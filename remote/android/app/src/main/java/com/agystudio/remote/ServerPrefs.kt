package com.agystudio.remote

import android.content.Context
import android.net.Uri

object ServerPrefs {
    private const val PREF_NAME = "agy_remote_native"
    private const val KEY_SERVER_URL = "server_url"
    private const val KEY_KEEPALIVE_ENABLED = "keepalive_enabled"
    private const val KEY_THEME_MODE = "theme_mode"
    private const val KEY_THEME_PALETTE = "theme_palette"
    private const val KEY_THEME_EXPLICIT = "theme_explicit"
    private const val KEY_BRIGHTNESS_MODE = "app_brightness_mode"
    private const val KEY_BRIGHTNESS_DELTA = "app_brightness_delta"
    private const val KEY_BRIGHTNESS_FIXED = "app_brightness_fixed"
    private const val KEY_BRIGHTNESS_DARK_ONLY = "app_brightness_dark_only"
    private const val KEY_BRIGHTNESS_LAST_DARK = "app_brightness_last_dark"
    private const val KEY_BRIGHTNESS_HAS_LAST_DARK = "app_brightness_has_last_dark"
    private const val KEY_DEVICE_ID = "watcher_device_id"
    private const val KEY_ALERTS_ENABLED = "watcher_alerts_enabled"
    private const val KEY_ALERT_INCLUDE_PROJECT = "watcher_alert_include_project"
    private const val KEY_PENDING_INSTALL_PATH = "pending_install_path"
    private const val KEY_PENDING_INSTALL_SHA256 = "pending_install_sha256"
    private const val KEY_PENDING_INSTALL_AT = "pending_install_at"
    private const val PENDING_INSTALL_TTL_MS = 15L * 60L * 1000L

    fun savePendingInstall(context: Context, path: String, sha256: String) {
        val prefs = context.getSharedPreferences(PREF_NAME, Context.MODE_PRIVATE)
        prefs.edit()
            .putString(KEY_PENDING_INSTALL_PATH, path)
            .putString(KEY_PENDING_INSTALL_SHA256, sha256)
            .putLong(KEY_PENDING_INSTALL_AT, System.currentTimeMillis())
            .apply()
    }

    fun getPendingInstall(context: Context): Pair<String, String>? {
        val prefs = context.getSharedPreferences(PREF_NAME, Context.MODE_PRIVATE)
        val path = prefs.getString(KEY_PENDING_INSTALL_PATH, null)?.trim()
        val sha = prefs.getString(KEY_PENDING_INSTALL_SHA256, null)?.trim()
        val at = prefs.getLong(KEY_PENDING_INSTALL_AT, 0L)
        if (path.isNullOrEmpty() || sha.isNullOrEmpty() || at <= 0L) return null
        if (System.currentTimeMillis() - at > PENDING_INSTALL_TTL_MS) {
            clearPendingInstall(context)
            return null
        }
        return path to sha
    }

    fun clearPendingInstall(context: Context) {
        val prefs = context.getSharedPreferences(PREF_NAME, Context.MODE_PRIVATE)
        prefs.edit()
            .remove(KEY_PENDING_INSTALL_PATH)
            .remove(KEY_PENDING_INSTALL_SHA256)
            .remove(KEY_PENDING_INSTALL_AT)
            .apply()
    }

    fun isKeepAliveEnabled(context: Context): Boolean {
        val prefs = context.getSharedPreferences(PREF_NAME, Context.MODE_PRIVATE)
        return prefs.getBoolean(KEY_KEEPALIVE_ENABLED, false)
    }

    fun setKeepAliveEnabled(context: Context, enabled: Boolean) {
        val prefs = context.getSharedPreferences(PREF_NAME, Context.MODE_PRIVATE)
        prefs.edit().putBoolean(KEY_KEEPALIVE_ENABLED, enabled).apply()
    }

    fun getThemeMode(context: Context): String {
        val prefs = context.getSharedPreferences(PREF_NAME, Context.MODE_PRIVATE)
        return AppTheme.normalizeMode(prefs.getString(KEY_THEME_MODE, AppTheme.MODE_SYSTEM))
    }

    fun setThemeMode(context: Context, mode: String) {
        val normalized = AppTheme.normalizeMode(mode)
        val prefs = context.getSharedPreferences(PREF_NAME, Context.MODE_PRIVATE)
        prefs.edit()
            .putString(KEY_THEME_MODE, normalized)
            .putBoolean(KEY_THEME_EXPLICIT, true)
            .apply()
    }

    fun getThemePalette(context: Context): String {
        val prefs = context.getSharedPreferences(PREF_NAME, Context.MODE_PRIVATE)
        return AppTheme.normalizePalette(prefs.getString(KEY_THEME_PALETTE, AppTheme.PALETTE_MONOCHROME))
    }

    fun setThemePalette(context: Context, paletteId: String) {
        val normalized = AppTheme.normalizePalette(paletteId)
        val prefs = context.getSharedPreferences(PREF_NAME, Context.MODE_PRIVATE)
        prefs.edit()
            .putString(KEY_THEME_PALETTE, normalized)
            .putBoolean(KEY_THEME_EXPLICIT, true)
            .apply()
    }

    fun hasExplicitTheme(context: Context): Boolean {
        val prefs = context.getSharedPreferences(PREF_NAME, Context.MODE_PRIVATE)
        return prefs.getBoolean(KEY_THEME_EXPLICIT, false)
    }

    fun getBrightnessMode(context: Context): String {
        val prefs = context.getSharedPreferences(PREF_NAME, Context.MODE_PRIVATE)
        return BrightnessController.normalizeMode(
            prefs.getString(KEY_BRIGHTNESS_MODE, BrightnessController.MODE_SYSTEM)
        )
    }

    fun getBrightnessDelta(context: Context): Int {
        val prefs = context.getSharedPreferences(PREF_NAME, Context.MODE_PRIVATE)
        return BrightnessController.normalizeDelta(
            prefs.getInt(KEY_BRIGHTNESS_DELTA, BrightnessController.DEFAULT_DELTA)
        )
    }

    fun getBrightnessFixed(context: Context): Int {
        val prefs = context.getSharedPreferences(PREF_NAME, Context.MODE_PRIVATE)
        return BrightnessController.normalizeFixed(
            prefs.getInt(KEY_BRIGHTNESS_FIXED, BrightnessController.DEFAULT_FIXED)
        )
    }

    fun isBrightnessDarkOnly(context: Context): Boolean {
        val prefs = context.getSharedPreferences(PREF_NAME, Context.MODE_PRIVATE)
        return prefs.getBoolean(KEY_BRIGHTNESS_DARK_ONLY, true)
    }

    fun setBrightnessConfig(context: Context, mode: String, delta: Int, fixed: Int, darkOnly: Boolean) {
        val prefs = context.getSharedPreferences(PREF_NAME, Context.MODE_PRIVATE)
        prefs.edit()
            .putString(KEY_BRIGHTNESS_MODE, BrightnessController.normalizeMode(mode))
            .putInt(KEY_BRIGHTNESS_DELTA, BrightnessController.normalizeDelta(delta))
            .putInt(KEY_BRIGHTNESS_FIXED, BrightnessController.normalizeFixed(fixed))
            .putBoolean(KEY_BRIGHTNESS_DARK_ONLY, darkOnly)
            .apply()
    }

    fun getBrightnessLastDark(context: Context, fallback: Boolean): Boolean {
        val prefs = context.getSharedPreferences(PREF_NAME, Context.MODE_PRIVATE)
        return if (prefs.getBoolean(KEY_BRIGHTNESS_HAS_LAST_DARK, false)) {
            prefs.getBoolean(KEY_BRIGHTNESS_LAST_DARK, fallback)
        } else {
            fallback
        }
    }

    fun setBrightnessLastDark(context: Context, isDark: Boolean) {
        val prefs = context.getSharedPreferences(PREF_NAME, Context.MODE_PRIVATE)
        prefs.edit()
            .putBoolean(KEY_BRIGHTNESS_LAST_DARK, isDark)
            .putBoolean(KEY_BRIGHTNESS_HAS_LAST_DARK, true)
            .apply()
    }

    fun getDeviceId(context: Context): String {
        val prefs = context.getSharedPreferences(PREF_NAME, Context.MODE_PRIVATE)
        return prefs.getString(KEY_DEVICE_ID, null)?.trim().orEmpty()
    }

    fun setDeviceId(context: Context, deviceId: String) {
        val clean = deviceId.trim()
        val prefs = context.getSharedPreferences(PREF_NAME, Context.MODE_PRIVATE)
        if (clean.isEmpty()) prefs.edit().remove(KEY_DEVICE_ID).apply()
        else prefs.edit().putString(KEY_DEVICE_ID, clean).apply()
    }

    fun isAlertsEnabled(context: Context): Boolean {
        val prefs = context.getSharedPreferences(PREF_NAME, Context.MODE_PRIVATE)
        return prefs.getBoolean(KEY_ALERTS_ENABLED, true)
    }

    fun setAlertsEnabled(context: Context, enabled: Boolean) {
        val prefs = context.getSharedPreferences(PREF_NAME, Context.MODE_PRIVATE)
        prefs.edit().putBoolean(KEY_ALERTS_ENABLED, enabled).apply()
    }

    fun isAlertIncludeProject(context: Context): Boolean {
        val prefs = context.getSharedPreferences(PREF_NAME, Context.MODE_PRIVATE)
        return prefs.getBoolean(KEY_ALERT_INCLUDE_PROJECT, true)
    }

    fun setAlertIncludeProject(context: Context, enabled: Boolean) {
        val prefs = context.getSharedPreferences(PREF_NAME, Context.MODE_PRIVATE)
        prefs.edit().putBoolean(KEY_ALERT_INCLUDE_PROJECT, enabled).apply()
    }

    fun getServerUrl(context: Context): String {
        val prefs = context.getSharedPreferences(PREF_NAME, Context.MODE_PRIVATE)
        val stored = prefs.getString(KEY_SERVER_URL, null)?.trim()
        return if (!stored.isNullOrEmpty() && isValidServerUrl(stored)) {
            stored
        } else {
            BuildConfig.DEFAULT_SERVER_URL
        }
    }

    fun setServerUrl(context: Context, rawUrl: String): String? {
        val normalized = normalizeServerUrl(rawUrl) ?: return null
        val prefs = context.getSharedPreferences(PREF_NAME, Context.MODE_PRIVATE)
        prefs.edit().putString(KEY_SERVER_URL, normalized).apply()
        return normalized
    }

    fun resetServerUrl(context: Context): String {
        val prefs = context.getSharedPreferences(PREF_NAME, Context.MODE_PRIVATE)
        prefs.edit().remove(KEY_SERVER_URL).apply()
        return BuildConfig.DEFAULT_SERVER_URL
    }

    fun normalizeServerUrl(rawUrl: String): String? {
        val trimmed = rawUrl.trim().removeSuffix("/")
        if (trimmed.isEmpty()) return null
        val withScheme = if (trimmed.startsWith("http://") || trimmed.startsWith("https://")) {
            trimmed
        } else {
            "https://$trimmed"
        }
        return if (isValidServerUrl(withScheme)) withScheme else null
    }

    fun isValidServerUrl(url: String): Boolean {
        return try {
            val uri = Uri.parse(url)
            val scheme = uri.scheme?.lowercase()
            val host = uri.host?.trim()
            (scheme == "https" || scheme == "http") && !host.isNullOrEmpty()
        } catch (_: Exception) {
            false
        }
    }
}
