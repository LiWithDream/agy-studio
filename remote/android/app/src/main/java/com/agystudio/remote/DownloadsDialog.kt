package com.agystudio.remote

import android.content.ClipData
import android.content.Context
import android.content.Intent
import android.content.res.ColorStateList
import android.graphics.Color
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.graphics.drawable.RippleDrawable
import android.text.TextUtils
import android.text.format.Formatter
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.widget.BaseAdapter
import android.widget.LinearLayout
import android.widget.ListView
import android.widget.ProgressBar
import android.widget.TextView
import android.widget.Toast
import androidx.core.graphics.ColorUtils
import com.google.android.material.bottomsheet.BottomSheetBehavior
import com.google.android.material.bottomsheet.BottomSheetDialog
import com.google.android.material.dialog.MaterialAlertDialogBuilder
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

internal class DownloadsDialog private constructor(private val context: Context) {
    companion object {
        fun show(context: Context) = DownloadsDialog(context).open()
    }

    private val theme = AppTheme.resolveColors(context, ServerPrefs.getThemeMode(context), ServerPrefs.getThemePalette(context))
    private val fg = theme.fgColorInt()
    private val bg = theme.bgColorInt()
    private val surface = theme.swatchSurfaceInt()
    private val accent = theme.accentColorInt()
    private val secondary = ColorUtils.blendARGB(fg, bg, 0.34f)
    private val soft = ColorUtils.blendARGB(surface, accent, 0.13f)
    private val date = SimpleDateFormat("MM-dd HH:mm", Locale.getDefault())
    private val dialog = BottomSheetDialog(context)
    private val tabs = LinearLayout(context)
    private val list = ListView(context)
    private val empty = label("正在读取下载目录…", 14f, secondary)
    private val adapter = FilesAdapter()
    private var selected = 0
    private var files: List<AppDownloads.Saved> = emptyList()
    private var loadFailed = false
    private var loading = true
    private val listener: () -> Unit = { refresh() }

    private fun dp(n: Int) = (n * context.resources.displayMetrics.density + 0.5f).toInt()
    private fun params(w: Int = -1, h: Int = -2, weight: Float = 0f) = LinearLayout.LayoutParams(w, h, weight)
    private fun box(color: Int, radius: Int) = GradientDrawable().apply {
        setColor(color)
        cornerRadius = dp(radius).toFloat()
    }
    private fun ripple(color: Int, radius: Int) = RippleDrawable(
        ColorStateList.valueOf(ColorUtils.setAlphaComponent(accent, 45)), box(color, radius), box(Color.WHITE, radius)
    )
    private fun label(value: String, size: Float, color: Int, bold: Boolean = false) = TextView(context).apply {
        text = value
        textSize = size
        setTextColor(color)
        if (bold) setTypeface(null, Typeface.BOLD)
        includeFontPadding = false
    }
    private fun button(value: String, action: () -> Unit) = label(value, 14f, accent, true).apply {
        gravity = Gravity.CENTER
        minWidth = dp(44)
        minHeight = dp(44)
        isFocusable = true
        background = ripple(Color.TRANSPARENT, 12)
        setOnClickListener { action() }
    }

    private fun open() {
        val panel = LinearLayout(context).apply {
            orientation = LinearLayout.VERTICAL
            background = box(bg, 24)
            setPadding(dp(16), dp(10), dp(16), dp(14))
        }
        panel.addView(View(context).apply { background = box(ColorUtils.setAlphaComponent(fg, 50), 2) },
            params(dp(34), dp(4)).apply { gravity = Gravity.CENTER_HORIZONTAL })
        val header = LinearLayout(context).apply { gravity = Gravity.CENTER_VERTICAL }
        header.addView(label("下载管理", 20f, fg, true), params(0, -2, 1f))
        header.addView(button("关闭") { dialog.dismiss() })
        panel.addView(header, params().apply { topMargin = dp(5) })
        panel.addView(label(AppDownloads.directory, 12f, secondary))
        tabs.background = box(surface, 14)
        tabs.setPadding(dp(3), dp(3), dp(3), dp(3))
        repeat(3) { index ->
            tabs.addView(button("") { selected = index; render(); list.setSelection(0) }, params(0, dp(40), 1f))
        }
        panel.addView(tabs, params().apply { topMargin = dp(16); bottomMargin = dp(12) })
        list.adapter = adapter
        list.divider = null
        list.dividerHeight = dp(8)
        list.isNestedScrollingEnabled = true
        list.isVerticalScrollBarEnabled = false
        empty.gravity = Gravity.CENTER
        panel.addView(empty, params(-1, 0, 1f))
        panel.addView(list, params(-1, 0, 1f))
        list.emptyView = empty
        val height = ((context.resources.displayMetrics.heightPixels * 0.82f).toInt()).coerceAtMost(dp(800))
        dialog.setContentView(panel, ViewGroup.LayoutParams(-1, height))
        dialog.setOnShowListener {
            (panel.parent as? View)?.setBackgroundColor(Color.TRANSPARENT)
            dialog.behavior.skipCollapsed = true
            dialog.behavior.state = BottomSheetBehavior.STATE_EXPANDED
            AppDownloads.observe(listener)
            refresh()
        }
        dialog.setOnDismissListener {
            AppDownloads.stopObserving(listener)
            list.removeCallbacks(tick)
        }
        dialog.show()
    }

    private val tick = object : Runnable {
        override fun run() {
            if (!dialog.isShowing) return
            for (i in 0 until list.childCount) (list.getChildAt(i) as? FileRow)?.updateProgress()
            if (AppDownloads.current().any { it.error == null }) list.postDelayed(this, 450)
        }
    }

    private fun refresh() {
        render()
        AppDownloads.list(context) { result ->
            if (!dialog.isShowing) return@list
            loading = false
            loadFailed = result.isFailure
            files = result.getOrDefault(emptyList())
            render()
        }
    }

    private fun render() {
        val current = AppDownloads.current()
        val active = current.filter { it.error == null }
        val names = listOf("全部", "下载中", "已完成")
        val counts = listOf(current.size + files.size, active.size, files.size)
        for (i in names.indices) {
            val chosen = selected == i
            val tab = tabs.getChildAt(i) as TextView
            tab.text = if (counts[i] == 0) names[i] else "${names[i]} ${counts[i]}"
            tab.textSize = 12.5f
            tab.isSelected = chosen
            tab.setTextColor(if (chosen) Color.parseColor(theme.accentFg) else secondary)
            tab.background = ripple(if (chosen) accent else Color.TRANSPARENT, 11)
        }
        empty.text = when {
            loading -> "正在读取下载目录…"
            selected == 1 -> "暂无进行中的下载"
            loadFailed -> "无法读取下载目录，请稍后重试"
            selected == 2 -> "暂无已完成的下载"
            else -> "还没有下载文件\n在会话中点击下载，文件会显示在这里"
        }
        adapter.pending = when (selected) { 1 -> active; 2 -> emptyList(); else -> current }
        adapter.completed = if (selected == 1) emptyList() else files
        adapter.notifyDataSetChanged()
        list.removeCallbacks(tick)
        if (active.isNotEmpty() && selected != 2) list.postDelayed(tick, 450)
    }

    private inner class FilesAdapter : BaseAdapter() {
        var pending: List<AppDownloads.Task> = emptyList()
        var completed: List<AppDownloads.Saved> = emptyList()
        override fun getCount() = pending.size + completed.size
        override fun getItem(position: Int): Any = pending.getOrNull(position) ?: completed[position - pending.size]
        override fun getItemId(position: Int) = position.toLong()
        override fun getView(position: Int, recycled: View?, parent: ViewGroup): View =
            (recycled as? FileRow ?: FileRow()).apply { bind(getItem(position)) }
    }

    private inner class FileRow : LinearLayout(this@DownloadsDialog.context) {
        private val badge = label("", 11f, accent, true)
        private val title = label("", 14f, fg, true)
        private val info = label("", 12f, secondary)
        private val progress = ProgressBar(context, null, android.R.attr.progressBarStyleHorizontal)
        private val action = button("") {}
        private val more = button("•••") {}
        private var task: AppDownloads.Task? = null

        init {
            gravity = Gravity.CENTER_VERTICAL
            setPadding(dp(12), dp(13), dp(4), dp(13))
            background = ripple(surface, 16)
            badge.gravity = Gravity.CENTER
            badge.background = box(soft, 11)
            addView(badge, params(dp(40), dp(42)))
            val middle = LinearLayout(context).apply { orientation = VERTICAL }
            title.maxLines = 2
            title.ellipsize = TextUtils.TruncateAt.END
            middle.addView(title)
            middle.addView(info, params().apply { topMargin = dp(5) })
            progress.progressTintList = ColorStateList.valueOf(accent)
            progress.indeterminateTintList = ColorStateList.valueOf(accent)
            progress.progressBackgroundTintList = ColorStateList.valueOf(soft)
            middle.addView(progress, params(-1, dp(6)).apply { topMargin = dp(6) })
            addView(middle, params(0, -2, 1f).apply { marginStart = dp(10); marginEnd = dp(4) })
            addView(action)
            addView(more)
        }

        fun bind(item: Any) {
            val file = item as? AppDownloads.Saved
            val transfer = item as? AppDownloads.Task
            task = transfer
            val name = file?.name ?: transfer!!.name
            title.text = name
            badge.text = name.substringAfterLast('.', "").uppercase(Locale.ROOT).takeIf { it.length in 1..4 } ?: "文件"
            more.visibility = if (file == null) GONE else VISIBLE
            action.isEnabled = true
            if (file != null) {
                info.text = context.getString(R.string.download_details, size(file.bytes), date.format(Date(file.time)))
                progress.visibility = GONE
                action.text = "打开"
                action.contentDescription = "打开 $name"
                action.setOnClickListener { launch(file, false) }
                setOnClickListener { launch(file, false) }
                more.contentDescription = "更多操作 · $name"
                more.setOnClickListener { actions(file) }
            } else if (transfer != null) {
                setOnClickListener(null)
                isClickable = false
                action.text = if (transfer.error == null) "取消" else "移除"
                action.contentDescription = "${action.text} $name"
                action.setOnClickListener { AppDownloads.cancel(transfer) }
                updateProgress()
            }
        }

        fun updateProgress() {
            val transfer = task ?: return
            val total = transfer.total
            val done = transfer.received
            progress.visibility = if (transfer.error == null) VISIBLE else GONE
            progress.isIndeterminate = total <= 0
            val percent = if (total > 0) (done * 100 / total).coerceIn(0L, 100L).toInt() else 0
            progress.progress = percent
            action.isEnabled = transfer.error != null || !(transfer.cancelled || transfer.finishing)
            info.text = transfer.error ?: when {
                transfer.cancelled -> "正在取消…"
                transfer.finishing -> "正在保存…"
                total > 0 -> "$percent% · ${size(done)} / ${size(total)}"
                done > 0 -> "已下载 ${size(done)}"
                else -> "正在连接…"
            }
        }
    }

    private fun size(bytes: Long) = Formatter.formatShortFileSize(context, bytes)

    private fun launch(file: AppDownloads.Saved, share: Boolean) {
        val intent = if (!share) file.viewIntent() else Intent(Intent.ACTION_SEND).apply {
            type = file.mime
            putExtra(Intent.EXTRA_STREAM, file.uri)
            clipData = ClipData.newUri(context.contentResolver, file.name, file.uri)
            addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
        }
        try {
            context.startActivity(if (share) Intent.createChooser(intent, "分享文件") else intent)
        } catch (_: Exception) {
            Toast.makeText(context, "无法打开文件，请检查文件是否存在或选择其他应用", Toast.LENGTH_LONG).show()
            refresh()
        }
    }

    private fun actions(file: AppDownloads.Saved) {
        MaterialAlertDialogBuilder(context)
            .setTitle(file.name)
            .setItems(arrayOf("分享文件", "删除文件")) { _, index ->
                if (index == 0) launch(file, true)
                else MaterialAlertDialogBuilder(context)
                    .setTitle("删除下载的文件？")
                    .setMessage("将从手机中删除「${file.name}」，电脑上的原文件会保留。")
                    .setNegativeButton("取消", null)
                    .setPositiveButton("删除") { _, _ ->
                        AppDownloads.delete(context, file) { ok ->
                            if (!ok) Toast.makeText(context, "删除失败，请检查文件是否存在", Toast.LENGTH_SHORT).show()
                            if (dialog.isShowing) refresh()
                        }
                    }.show()
            }.show()
    }
}
