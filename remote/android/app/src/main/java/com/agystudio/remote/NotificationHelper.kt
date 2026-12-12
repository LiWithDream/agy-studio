package com.agystudio.remote

import android.Manifest
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import android.os.VibrationEffect
import android.os.Vibrator
import android.os.VibratorManager
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat
import java.util.Locale
import java.util.concurrent.ConcurrentHashMap

object NotificationHelper {
    const val CHANNEL_APPROVALS = "agy_approvals"
    const val CHANNEL_COMPLETED = "agy_completed"
    const val CHANNEL_KEEPALIVE = "agy_keepalive"
    const val EXTRA_CASCADE_ID = "com.agystudio.remote.EXTRA_CASCADE_ID"
    const val EXTRA_ENGINE = "extra_engine"
    private const val DEDUP_TTL_MS = 15_000L
    private val recentTags = ConcurrentHashMap<String, Long>()

    fun parseTarget(rawCascadeId: String?, rawEngine: String?): Pair<String, String> {
        val trimmedId = rawCascadeId?.trim().orEmpty()
        val trimmedEng = rawEngine?.trim()?.lowercase(Locale.US).orEmpty()
        var cleanId = trimmedId
        var prefixEngine = ""
        when {
            trimmedId.startsWith("codex:", ignoreCase = true) -> {
                prefixEngine = "codex"
                cleanId = trimmedId.substring(6).trim()
            }
            trimmedId.startsWith("agy:", ignoreCase = true) -> {
                prefixEngine = "agy"
                cleanId = trimmedId.substring(4).trim()
            }
        }
        val normalizedRawEngine = when (trimmedEng) {
            "codex", "agy" -> trimmedEng
            else -> ""
        }
        val normalizedEngine = prefixEngine.ifEmpty { normalizedRawEngine }
        return Pair(cleanId, normalizedEngine)
    }

    fun truncateCodePoints(raw: String, maxCp: Int, suffix: String): String {
        val clean = raw.replace(Regex("\\s+"), " ").trim()
        if (clean.isEmpty()) return ""
        val count = clean.codePointCount(0, clean.length)
        if (count <= maxCp) return clean
        val endIndex = clean.offsetByCodePoints(0, maxCp)
        return clean.substring(0, endIndex) + suffix
    }

    fun formatAlertBody(
        sessionTitle: String,
        projectName: String,
        includeProject: Boolean,
        detail: String
    ): String {
        val shortSession = truncateCodePoints(sessionTitle.ifBlank { "会话" }, 5, "..")
        val cleanProj = projectName.trim()
        val useProj = includeProject && cleanProj.isNotEmpty() && cleanProj != "独立会话"
        val target = if (useProj) {
            "$shortSession(${truncateCodePoints(cleanProj, 5, ".")})"
        } else {
            shortSession
        }
        val cleanDetail = truncateCodePoints(detail, 88, "…")
        return if (cleanDetail.isNotEmpty()) "$target · $cleanDetail" else target
    }

    private fun shouldSuppressDuplicate(tag: String): Boolean {
        val key = tag.trim()
        if (key.isEmpty()) return false
        val now = System.currentTimeMillis()
        val prev = recentTags[key]
        if (prev != null && now - prev < DEDUP_TTL_MS) {
            return true
        }
        recentTags[key] = now
        if (recentTags.size > 64) {
            for ((k, ts) in recentTags.entries) {
                if (now - ts >= DEDUP_TTL_MS) recentTags.remove(k)
            }
        }
        return false
    }

    fun ensureChannels(context: Context) {
        val nm = context.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager ?: return
        val approvalChannel = NotificationChannel(
            CHANNEL_APPROVALS,
            context.getString(R.string.channel_approvals_name),
            NotificationManager.IMPORTANCE_HIGH
        ).apply {
            description = context.getString(R.string.channel_approvals_desc)
            enableVibration(true)
            vibrationPattern = longArrayOf(0, 80, 60, 80)
        }
        val completedChannel = NotificationChannel(
            CHANNEL_COMPLETED,
            context.getString(R.string.channel_completed_name),
            NotificationManager.IMPORTANCE_DEFAULT
        ).apply {
            description = context.getString(R.string.channel_completed_desc)
            enableVibration(true)
            vibrationPattern = longArrayOf(0, 35, 50, 35)
        }
        val keepAliveChannel = NotificationChannel(
            CHANNEL_KEEPALIVE,
            context.getString(R.string.channel_keepalive_name),
            NotificationManager.IMPORTANCE_LOW
        ).apply {
            description = context.getString(R.string.channel_keepalive_desc)
            setShowBadge(false)
            enableVibration(false)
            setSound(null, null)
        }
        nm.createNotificationChannel(approvalChannel)
        nm.createNotificationChannel(completedChannel)
        nm.createNotificationChannel(keepAliveChannel)
    }

    fun hasNotificationPermission(context: Context): Boolean {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) return true
        return ContextCompat.checkSelfPermission(
            context,
            Manifest.permission.POST_NOTIFICATIONS
        ) == PackageManager.PERMISSION_GRANTED
    }

    fun showNotification(
        context: Context,
        title: String,
        body: String,
        tag: String,
        category: String = "completed",
        cascadeId: String = "",
        engine: String = ""
    ) {
        if (!hasNotificationPermission(context)) return
        if (shouldSuppressDuplicate(tag)) return
        ensureChannels(context)
        val isApproval = category.equals("approval", ignoreCase = true)
        val channelId = if (isApproval) CHANNEL_APPROVALS else CHANNEL_COMPLETED
        val (cleanCid, resolvedEngine) = parseTarget(cascadeId, engine)

        val intent = Intent(context, MainActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
            if (cleanCid.isNotBlank()) {
                putExtra(EXTRA_CASCADE_ID, cleanCid)
            }
            if (resolvedEngine.isNotBlank()) {
                putExtra(EXTRA_ENGINE, resolvedEngine)
            }
        }
        val fallbackKey = when {
            resolvedEngine.isNotBlank() && cleanCid.isNotBlank() -> "$resolvedEngine:$cleanCid"
            cleanCid.isNotBlank() -> cleanCid
            resolvedEngine.isNotBlank() -> resolvedEngine
            else -> title
        }
        val reqCode = (tag.ifBlank { fallbackKey }).hashCode()
        val pi = PendingIntent.getActivity(
            context,
            reqCode,
            intent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )

        val builder = NotificationCompat.Builder(context, channelId)
            .setSmallIcon(R.mipmap.ic_launcher)
            .setContentTitle(title.ifBlank { context.getString(R.string.app_name) })
            .setContentText(body)
            .setStyle(NotificationCompat.BigTextStyle().bigText(body))
            .setAutoCancel(true)
            .setContentIntent(pi)
            .setPriority(if (isApproval) NotificationCompat.PRIORITY_HIGH else NotificationCompat.PRIORITY_DEFAULT)

        try {
            NotificationManagerCompat.from(context).notify(tag.ifBlank { null }, reqCode, builder.build())
        } catch (_: SecurityException) {
            // Permission revoked at runtime
        }
    }

    fun vibratePattern(context: Context, timings: LongArray) {
        if (timings.isEmpty()) return
        val vibrator = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            val vm = context.getSystemService(Context.VIBRATOR_MANAGER_SERVICE) as? VibratorManager
            vm?.defaultVibrator
        } else {
            @Suppress("DEPRECATION")
            context.getSystemService(Context.VIBRATOR_SERVICE) as? Vibrator
        } ?: return
        try {
            if (!vibrator.hasVibrator()) return
            val fullPattern = LongArray(timings.size + 1)
            fullPattern[0] = 0L
            for (i in timings.indices) {
                fullPattern[i + 1] = timings[i].coerceIn(10L, 600L)
            }
            vibrator.vibrate(VibrationEffect.createWaveform(fullPattern, -1))
        } catch (_: Exception) {
            // Ignore haptic errors on devices without vibrator
        }
    }
}
