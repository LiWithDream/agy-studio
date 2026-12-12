package com.agystudio.remote

import android.content.Context
import android.content.Intent
import android.graphics.Color
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.net.Uri
import android.provider.Settings
import android.text.InputType
import android.text.TextUtils
import android.view.Gravity
import android.view.View
import android.widget.Button
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView
import android.widget.Toast
import androidx.appcompat.app.AlertDialog
import com.google.android.material.dialog.MaterialAlertDialogBuilder
import com.google.android.material.materialswitch.MaterialSwitch

object SettingsDialog {
    fun show(
        context: Context,
        onServerUrlUpdated: (String) -> Unit,
        onForceReload: (Boolean) -> Unit,
        onKeepAliveToggled: (Boolean) -> Unit,
        onCheckForUpdate: () -> Unit,
        onThemeUpdated: (mode: String, palette: String) -> Unit = { _, _ -> }
    ) {
        val density = context.resources.displayMetrics.density
        fun dp(v: Int): Int = (v * density).toInt()

        val container = LinearLayout(context).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(dp(20), dp(10), dp(20), dp(10))
        }

        val hintLabel = TextView(context).apply {
            text = "远程控制地址（默认 ${BuildConfig.DEFAULT_SERVER_URL}）"
            textSize = 13f
            setPadding(0, 0, 0, dp(8))
        }

        val currentUrl = ServerPrefs.getServerUrl(context)
        val urlInput = EditText(context).apply {
            inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_URI
            setText(currentUrl)
            setSelection(text.length)
            hint = BuildConfig.DEFAULT_SERVER_URL
            isSingleLine = true
        }

        val keepAliveSwitch = MaterialSwitch(context).apply {
            text = "后台常驻监听推送（通知栏显示保活状态，锁屏/切后台也能收审批提醒）"
            textSize = 13f
            isChecked = ServerPrefs.isKeepAliveEnabled(context)
            setPadding(0, dp(12), 0, dp(8))
        }

        // Appearance: Color Mode (System / Light / Dark) + 6 Synced Theme Palettes
        var selectedMode = ServerPrefs.getThemeMode(context)
        var selectedPalette = ServerPrefs.getThemePalette(context)
        val initialMode = selectedMode
        val initialPalette = selectedPalette

        val modeTitle = TextView(context).apply {
            text = "界面外观"
            textSize = 13f
            setTypeface(null, Typeface.BOLD)
            setPadding(0, dp(8), 0, dp(6))
        }

        val modeOptions = listOf(
            AppTheme.MODE_SYSTEM to "跟随系统",
            AppTheme.MODE_LIGHT to "浅色",
            AppTheme.MODE_DARK to "深色",
        )
        val modeRow = LinearLayout(context).apply {
            orientation = LinearLayout.HORIZONTAL
        }
        val modeViews = mutableMapOf<String, TextView>()

        val paletteTitle = TextView(context).apply {
            text = "配色主题（浅色 / 深色自动适配）"
            textSize = 12.5f
            alpha = 0.78f
            setPadding(0, dp(10), 0, dp(6))
        }

        val paletteGrid = LinearLayout(context).apply {
            orientation = LinearLayout.VERTICAL
        }

        data class PaletteCardViews(
            val card: LinearLayout,
            val dotBg: View,
            val dotSurface: View,
            val dotAccent: View,
            val title: TextView,
            val check: TextView,
        )
        val paletteViews = mutableMapOf<String, PaletteCardViews>()

        fun makeDot(sizeDp: Int): View = View(context).apply {
            layoutParams = LinearLayout.LayoutParams(dp(sizeDp), dp(sizeDp))
        }

        fun refreshThemePickerVisuals() {
            val previewNight = AppTheme.isNight(context, selectedMode)
            val activeColors = AppTheme.resolvePalette(selectedPalette).colors(previewNight)
            val accentColor = activeColors.accentColorInt()
            val borderSubtle = if (previewNight) Color.argb(38, 255, 255, 255) else Color.argb(36, 18, 18, 18)
            val softFill = Color.argb(
                if (previewNight) 44 else 26,
                Color.red(accentColor),
                Color.green(accentColor),
                Color.blue(accentColor)
            )
            val idleFill = if (previewNight) Color.argb(18, 255, 255, 255) else Color.argb(12, 18, 18, 18)
            val strongText = activeColors.fgColorInt()
            val mutedText = if (previewNight) Color.argb(180, 240, 240, 240) else Color.argb(170, 30, 30, 30)

            for ((id, tv) in modeViews) {
                val active = id == selectedMode
                tv.background = GradientDrawable().apply {
                    cornerRadius = dp(10).toFloat()
                    setColor(if (active) softFill else idleFill)
                    setStroke(dp(1), if (active) accentColor else borderSubtle)
                }
                tv.setTextColor(if (active) strongText else mutedText)
                tv.setTypeface(null, if (active) Typeface.BOLD else Typeface.NORMAL)
            }

            for (spec in AppTheme.PALETTES) {
                val views = paletteViews[spec.id] ?: continue
                val active = spec.id == selectedPalette
                val sc = spec.colors(previewNight)
                views.card.background = GradientDrawable().apply {
                    cornerRadius = dp(10).toFloat()
                    setColor(if (active) softFill else idleFill)
                    setStroke(dp(1), if (active) accentColor else borderSubtle)
                }
                val dotBorder = if (previewNight) Color.argb(72, 255, 255, 255) else Color.argb(56, 18, 18, 18)
                views.dotBg.background = GradientDrawable().apply {
                    shape = GradientDrawable.OVAL
                    setColor(sc.bgColorInt())
                    setStroke(dp(1), dotBorder)
                }
                views.dotSurface.background = GradientDrawable().apply {
                    shape = GradientDrawable.OVAL
                    setColor(sc.swatchSurfaceInt())
                    setStroke(dp(1), dotBorder)
                }
                views.dotAccent.background = GradientDrawable().apply {
                    shape = GradientDrawable.OVAL
                    setColor(sc.accentColorInt())
                    setStroke(dp(1), dotBorder)
                }
                views.title.setTextColor(if (active) strongText else mutedText)
                views.title.setTypeface(null, if (active) Typeface.BOLD else Typeface.NORMAL)
                views.check.setTextColor(accentColor)
                views.check.visibility = if (active) View.VISIBLE else View.INVISIBLE
            }
        }

        modeOptions.forEachIndexed { idx, (id, label) ->
            val tv = TextView(context).apply {
                text = label
                textSize = 12.5f
                gravity = Gravity.CENTER
                setPadding(dp(8), dp(9), dp(8), dp(9))
                layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f).apply {
                    if (idx > 0) marginStart = dp(6)
                }
                setOnClickListener {
                    selectedMode = id
                    refreshThemePickerVisuals()
                }
            }
            modeViews[id] = tv
            modeRow.addView(tv)
        }

        val chunked = AppTheme.PALETTES.chunked(2)
        chunked.forEachIndexed { rowIdx, pair ->
            val row = LinearLayout(context).apply {
                orientation = LinearLayout.HORIZONTAL
                layoutParams = LinearLayout.LayoutParams(
                    LinearLayout.LayoutParams.MATCH_PARENT,
                    LinearLayout.LayoutParams.WRAP_CONTENT
                ).apply {
                    if (rowIdx > 0) topMargin = dp(6)
                }
            }
            pair.forEachIndexed { colIdx, spec ->
                val dotBg = makeDot(12)
                val dotSurface = makeDot(12).apply {
                    (layoutParams as LinearLayout.LayoutParams).marginStart = -dp(3)
                }
                val dotAccent = makeDot(12).apply {
                    (layoutParams as LinearLayout.LayoutParams).marginStart = -dp(3)
                }
                val dotsWrap = LinearLayout(context).apply {
                    orientation = LinearLayout.HORIZONTAL
                    gravity = Gravity.CENTER_VERTICAL
                    addView(dotBg)
                    addView(dotSurface)
                    addView(dotAccent)
                }
                val checkTv = TextView(context).apply {
                    text = "✓"
                    textSize = 12.5f
                    setTypeface(null, Typeface.BOLD)
                }
                val topLine = LinearLayout(context).apply {
                    orientation = LinearLayout.HORIZONTAL
                    gravity = Gravity.CENTER_VERTICAL
                    addView(dotsWrap, LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f))
                    addView(checkTv)
                }
                val titleTv = TextView(context).apply {
                    text = spec.name
                    textSize = 12.5f
                    maxLines = 1
                    ellipsize = TextUtils.TruncateAt.END
                    setPadding(0, dp(5), 0, 0)
                }
                val subTv = TextView(context).apply {
                    text = spec.tagline
                    textSize = 10.5f
                    alpha = 0.65f
                    maxLines = 1
                    ellipsize = TextUtils.TruncateAt.END
                }
                val card = LinearLayout(context).apply {
                    orientation = LinearLayout.VERTICAL
                    setPadding(dp(10), dp(8), dp(10), dp(8))
                    layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f).apply {
                        if (colIdx > 0) marginStart = dp(6)
                    }
                    addView(topLine)
                    addView(titleTv)
                    addView(subTv)
                    setOnClickListener {
                        selectedPalette = spec.id
                        refreshThemePickerVisuals()
                    }
                }
                paletteViews[spec.id] = PaletteCardViews(card, dotBg, dotSurface, dotAccent, titleTv, checkTv)
                row.addView(card)
            }
            paletteGrid.addView(row)
        }
        refreshThemePickerVisuals()

        var dialogRef: AlertDialog? = null

        val downloadsBtn = Button(context, null, android.R.attr.borderlessButtonStyle).apply {
            text = "下载管理"
            textSize = 14f
            setTextColor(AppTheme.resolveColors(context, initialMode, initialPalette).accentColorInt())
            setOnClickListener {
                dialogRef?.dismiss()
                DownloadsDialog.show(context)
            }
        }

        val checkUpdateBtn = Button(context, null, android.R.attr.borderlessButtonStyle).apply {
            text = "检查 App 更新 (v${BuildConfig.VERSION_NAME})"
            textSize = 13f
            isAllCaps = false
            setOnClickListener {
                dialogRef?.dismiss()
                onCheckForUpdate()
            }
        }

        val batteryOptBtn = Button(context, null, android.R.attr.borderlessButtonStyle).apply {
            text = "电池优化设置（防系统杀后台）"
            textSize = 13f
            isAllCaps = false
            setOnClickListener {
                try {
                    context.startActivity(Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS))
                } catch (_: Exception) {
                    try {
                        val fallback = Intent(
                            Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
                            Uri.parse("package:${context.packageName}")
                        )
                        context.startActivity(fallback)
                    } catch (_: Exception) {
                        Toast.makeText(context, "请在系统设置 → 电池中将 AGY Remote 设为不受限制", Toast.LENGTH_SHORT).show()
                    }
                }
            }
        }

        val metaLabel = TextView(context).apply {
            text = "版本 v${BuildConfig.VERSION_NAME} · 三指轻触页面也可随时唤起此面板"
            textSize = 11.5f
            alpha = 0.65f
            setPadding(0, dp(8), 0, 0)
        }

        container.addView(downloadsBtn)
        container.addView(hintLabel)
        container.addView(urlInput)
        container.addView(keepAliveSwitch)
        container.addView(modeTitle)
        container.addView(modeRow)
        container.addView(paletteTitle)
        container.addView(paletteGrid)
        container.addView(checkUpdateBtn)
        container.addView(batteryOptBtn)
        container.addView(metaLabel)

        val scrollView = ScrollView(context).apply {
            addView(container)
        }

        dialogRef = MaterialAlertDialogBuilder(context)
            .setTitle("AGY Remote 原生设置")
            .setView(scrollView)
            .setPositiveButton("保存并应用") { _, _ ->
                val saved = ServerPrefs.setServerUrl(context, urlInput.text.toString())
                if (saved == null) {
                    Toast.makeText(context, "服务器地址格式无效，请以 https:// 或 http:// 开头", Toast.LENGTH_SHORT).show()
                    return@setPositiveButton
                }
                onKeepAliveToggled(keepAliveSwitch.isChecked)
                if (selectedMode != initialMode || selectedPalette != initialPalette) {
                    onThemeUpdated(selectedMode, selectedPalette)
                }
                if (saved != currentUrl) {
                    onServerUrlUpdated(saved)
                }
            }
            .setNeutralButton("清理缓存并刷新") { _, _ ->
                onForceReload(true)
            }
            .setNegativeButton("系统通知设置") { _, _ ->
                try {
                    val intent = Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS).apply {
                        putExtra(Settings.EXTRA_APP_PACKAGE, context.packageName)
                    }
                    context.startActivity(intent)
                } catch (_: Exception) {
                    Toast.makeText(context, "请在系统设置中管理应用通知权限", Toast.LENGTH_SHORT).show()
                }
            }
            .show()
    }
}
