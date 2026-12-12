package com.agystudio.remote

import android.content.Context
import android.database.ContentObserver
import android.graphics.ColorMatrix
import android.graphics.ColorMatrixColorFilter
import android.graphics.Paint
import android.graphics.RenderEffect
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.provider.Settings
import android.view.View
import android.view.WindowManager
import androidx.appcompat.app.AppCompatActivity
import org.json.JSONObject
import kotlin.math.abs
import kotlin.math.roundToInt

/**
 * Per-App foreground screen brightness controller.
 * A window override is absolute and can suppress Android's adaptive backlight.
 * In automatic mode apply the theme delta to the content, leaving the display to Android.
 */
class BrightnessController(
    private val activity: AppCompatActivity,
    private val content: View,
    private val onSystemChange: () -> Unit,
) {
    companion object {
        const val MODE_SYSTEM = "system"
        const val MODE_DELTA = "delta"
        const val MODE_FIXED = "fixed"

        const val DEFAULT_DELTA = 15
        const val MIN_DELTA = -30
        const val MAX_DELTA = 50

        const val DEFAULT_FIXED = 45
        const val MIN_FIXED = 5
        const val MAX_FIXED = 100

        private const val MIN_WINDOW_BRIGHTNESS = 0.02f
        private const val SETTING_SCREEN_BRIGHTNESS_FLOAT = "screen_brightness_float"

        fun normalizeMode(raw: String?): String = when (raw?.trim()?.lowercase()) {
            MODE_DELTA -> MODE_DELTA
            MODE_FIXED -> MODE_FIXED
            else -> MODE_SYSTEM
        }

        fun normalizeDelta(raw: Int): Int = raw.coerceIn(MIN_DELTA, MAX_DELTA)

        fun normalizeFixed(raw: Int): Int = raw.coerceIn(MIN_FIXED, MAX_FIXED)
    }

    private val mainHandler = Handler(Looper.getMainLooper())
    private var resumed: Boolean = false
    private var observing: Boolean = false
    @Volatile
    private var currentIsDark: Boolean = true
    private var lastAppliedBrightness: Float = Float.NaN
    private var lastContentDelta = 0
    private var lastSystem: SystemBrightness? = null
    @Volatile
    private var cachedFwMaxBrightness: Int = -1

    private val systemBrightnessObserver = object : ContentObserver(mainHandler) {
        override fun onChange(selfChange: Boolean) {
            if (!resumed || activity.isFinishing || activity.isDestroyed) return
            applyCurrent(force = false)
        }
    }

    fun onResume(isDark: Boolean) {
        resumed = true
        currentIsDark = isDark
        applyCurrent(force = true)
    }

    fun onWindowFocusChanged(hasFocus: Boolean) {
        if (hasFocus && resumed) {
            applyCurrent(force = false)
        }
    }

    fun onPause() {
        resumed = false
        unregisterObserver()
        applyWindowBrightness(WindowManager.LayoutParams.BRIGHTNESS_OVERRIDE_NONE, force = false)
        applyContentDelta(0)
    }

    fun onDestroy() {
        onPause()
    }

    fun updateThemeDark(isDark: Boolean) {
        currentIsDark = isDark
        ServerPrefs.setBrightnessLastDark(activity, isDark)
        applyCurrent(force = false)
    }

    fun updateConfig(mode: String, delta: Int, fixed: Int, darkOnly: Boolean, isDark: Boolean) {
        val normMode = normalizeMode(mode)
        val normDelta = normalizeDelta(delta)
        val normFixed = normalizeFixed(fixed)
        ServerPrefs.setBrightnessConfig(activity, normMode, normDelta, normFixed, darkOnly)
        ServerPrefs.setBrightnessLastDark(activity, isDark)
        currentIsDark = isDark
        applyCurrent(force = false)
    }

    fun snapshotJson(): String {
        val mode = ServerPrefs.getBrightnessMode(activity)
        val delta = ServerPrefs.getBrightnessDelta(activity)
        val fixed = ServerPrefs.getBrightnessFixed(activity)
        val darkOnly = ServerPrefs.isBrightnessDarkOnly(activity)
        val system = readSystemBrightness()
        val target = resolveTarget(mode, delta, fixed, darkOnly, currentIsDark, system).window
        val effectivePct = if (target >= 0f) (target * 100f).roundToInt().coerceIn(1, 100) else -1
        return JSONObject()
            .put("mode", mode)
            .put("delta", delta)
            .put("fixed", fixed)
            .put("darkOnly", darkOnly)
            .put("isDark", currentIsDark)
            .put("systemAutomatic", system.automatic)
            .put("systemPct", system.level?.let { (it * 100f).roundToInt() } ?: -1)
            .put("effectivePct", effectivePct)
            .toString()
    }

    private fun applyCurrent(force: Boolean) {
        if (!resumed) return
        val mode = ServerPrefs.getBrightnessMode(activity)
        val delta = ServerPrefs.getBrightnessDelta(activity)
        val fixed = ServerPrefs.getBrightnessFixed(activity)
        val darkOnly = ServerPrefs.isBrightnessDarkOnly(activity)
        val system = if (mode == MODE_DELTA && (!darkOnly || currentIsDark)) {
            registerObserver()
            readSystemBrightness()
        } else {
            unregisterObserver()
            null
        }
        val target = resolveTarget(mode, delta, fixed, darkOnly, currentIsDark, system)
        applyWindowBrightness(target.window, force)
        applyContentDelta(target.contentDelta)
        val changed = lastSystem != null && system != null && lastSystem != system
        lastSystem = system
        if (changed) onSystemChange()
    }

    private data class SystemBrightness(val automatic: Boolean, val level: Float?)
    private data class Target(
        val window: Float = WindowManager.LayoutParams.BRIGHTNESS_OVERRIDE_NONE,
        val contentDelta: Int = 0,
    )

    private fun resolveTarget(
        mode: String,
        delta: Int,
        fixed: Int,
        darkOnly: Boolean,
        isDark: Boolean,
        system: SystemBrightness?,
    ): Target {
        if (darkOnly && !isDark) return Target()
        if (mode == MODE_FIXED) return Target(window = fixed / 100f)
        if (mode != MODE_DELTA || delta == 0 || system == null) return Target()
        if (system.automatic) return Target(contentDelta = delta)
        val base = system.level ?: return Target()
        return Target(window = (base + delta / 100f).coerceIn(MIN_WINDOW_BRIGHTNESS, 1f))
    }

    private fun applyContentDelta(delta: Int) {
        if (lastContentDelta == delta) return
        val filter = if (delta == 0) null else {
            val gain = 1f + delta / 100f
            ColorMatrixColorFilter(ColorMatrix().apply { setScale(gain, gain, gain, 1f) })
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            content.setRenderEffect(filter?.let { RenderEffect.createColorFilterEffect(it) })
        } else if (filter != null) {
            content.setLayerType(View.LAYER_TYPE_HARDWARE, Paint().apply { colorFilter = filter })
        } else {
            content.setLayerType(View.LAYER_TYPE_NONE, null)
        }
        lastContentDelta = delta
    }

    private fun applyWindowBrightness(target: Float, force: Boolean) {
        if (!force && !lastAppliedBrightness.isNaN()) {
            val sameOverrideOff = target < 0f && lastAppliedBrightness < 0f
            val sameLevel = target >= 0f && lastAppliedBrightness >= 0f && abs(target - lastAppliedBrightness) < 0.002f
            if (sameOverrideOff || sameLevel) return
        }
        runCatching {
            val lp = activity.window.attributes
            lp.screenBrightness = target
            activity.window.attributes = lp
            lastAppliedBrightness = target
        }
    }

    private fun registerObserver() {
        if (observing) return
        val cr = activity.contentResolver ?: return
        for (key in listOf(
            Settings.System.SCREEN_BRIGHTNESS_MODE,
            Settings.System.SCREEN_BRIGHTNESS,
            SETTING_SCREEN_BRIGHTNESS_FLOAT,
        )) {
            runCatching {
                cr.registerContentObserver(Settings.System.getUriFor(key), false, systemBrightnessObserver)
                observing = true
            }
        }
    }

    private fun unregisterObserver() {
        if (!observing) return
        observing = false
        runCatching {
            activity.contentResolver?.unregisterContentObserver(systemBrightnessObserver)
        }
    }

    private fun getFrameworkMaxBrightness(context: Context): Int {
        if (cachedFwMaxBrightness > 0) return cachedFwMaxBrightness
        val resId = context.resources.getIdentifier(
            "config_screenBrightnessSettingMaximum",
            "integer",
            "android"
        )
        val fw = if (resId != 0) runCatching { context.resources.getInteger(resId) }.getOrDefault(255) else 255
        cachedFwMaxBrightness = fw.coerceAtLeast(255)
        return cachedFwMaxBrightness
    }

    private fun readSystemBrightness(): SystemBrightness {
        // Some devices retain the last manual setting while the sensor drives the display.
        val automatic = runCatching {
            Settings.System.getInt(activity.contentResolver, Settings.System.SCREEN_BRIGHTNESS_MODE) !=
                Settings.System.SCREEN_BRIGHTNESS_MODE_MANUAL
        }.getOrDefault(true)
        return SystemBrightness(automatic, if (automatic) null else readSystemBrightnessFloat())
    }

    private fun readSystemBrightnessFloat(): Float? {
        val cr = activity.contentResolver ?: return null
        val floatVal = runCatching {
            Settings.System.getFloat(cr, SETTING_SCREEN_BRIGHTNESS_FLOAT, -1f)
        }.getOrDefault(-1f)
        if (!floatVal.isNaN() && floatVal in 0.0f..1.0f) {
            return floatVal
        }
        val rawInt = runCatching {
            Settings.System.getInt(cr, Settings.System.SCREEN_BRIGHTNESS, -1)
        }.getOrDefault(-1)
        if (rawInt < 0) return null
        val fwMax = getFrameworkMaxBrightness(activity)
        val maxScale = when {
            rawInt <= fwMax -> fwMax
            rawInt <= 1023 -> 1023
            rawInt <= 2047 -> 2047
            rawInt <= 4095 -> 4095
            rawInt <= 10000 -> 10000
            else -> 16383
        }
        return (rawInt.toFloat() / maxScale.toFloat()).coerceIn(0.0f, 1.0f)
    }
}
