package com.agystudio.remote

import android.app.Notification
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder
import android.widget.RemoteViews
import androidx.core.app.NotificationCompat
import androidx.core.content.ContextCompat
import org.json.JSONObject

class KeepAliveService : Service() {
    data class KeepAliveState(
        val statusText: String = "进行中 0 · 未读 0",
        val connHint: String = "",
        val runningCount: Int = 0,
        val unreadCount: Int = 0,
        val waitingCount: Int = 0,
        val firstRunningId: String = "",
        val firstUnreadId: String = "",
        val firstDefaultId: String = ""
    )

    companion object {
        const val NOTIF_ID = 10401
        const val ACTION_START = "com.agystudio.remote.KEEPALIVE_START"
        const val ACTION_STOP = "com.agystudio.remote.KEEPALIVE_STOP"
        const val ACTION_OPEN_DEFAULT = "com.agystudio.remote.KEEPALIVE_OPEN_DEFAULT"
        const val ACTION_OPEN_RUNNING = "com.agystudio.remote.KEEPALIVE_OPEN_RUNNING"
        const val ACTION_OPEN_UNREAD = "com.agystudio.remote.KEEPALIVE_OPEN_UNREAD"
        const val EXTRA_STATUS = "status_text"

        @Volatile
        var isRunning: Boolean = false
            private set

        @Volatile
        var lastState: KeepAliveState = KeepAliveState()
            private set

        @Volatile
        private var lastRenderedKey: String = ""

        private val renderLock = Any()

        val lastStatusText: String
            get() = lastState.statusText

        private fun renderKeyOf(s: KeepAliveState): String =
            "${s.runningCount}|${s.unreadCount}|${s.connHint}|${s.statusText}|${s.firstRunningId}|${s.firstUnreadId}|${s.firstDefaultId}"

        @Volatile
        var onStoppedListener: (() -> Unit)? = null

        fun start(context: Context, statusText: String = lastStatusText): Boolean {
            val cleanStatus = synchronized(renderLock) {
                val clean = statusText.trim().ifEmpty { lastState.statusText }
                lastState = lastState.copy(statusText = clean)
                clean
            }
            val intent = Intent(context, KeepAliveService::class.java).apply {
                action = ACTION_START
                putExtra(EXTRA_STATUS, cleanStatus)
            }
            return try {
                ContextCompat.startForegroundService(context, intent)
                true
            } catch (_: Exception) {
                synchronized(renderLock) {
                    isRunning = false
                    lastRenderedKey = ""
                }
                ServerPrefs.setKeepAliveEnabled(context, false)
                false
            }
        }

        fun updateStatus(context: Context, statusText: String) {
            val cleanStatus = statusText.trim().ifEmpty { return }
            synchronized(renderLock) {
                lastState = lastState.copy(statusText = cleanStatus)
            }
            notifyIfRunning(context)
        }

        fun updateState(context: Context, stateJson: String) {
            val raw = stateJson.trim()
            if (raw.isEmpty()) return
            try {
                val obj = JSONObject(raw)
                val runningCount = obj.optInt("runningCount", 0).coerceAtLeast(0)
                val unreadCount = obj.optInt("unreadCount", 0).coerceAtLeast(0)
                val waitingCount = obj.optInt("waitingCount", 0).coerceAtLeast(0)
                val connHint = obj.optString("connHint", "").trim().take(24)
                val defaultSummary = "进行中 $runningCount · 未读 $unreadCount"
                val statusText = obj.optString("statusText", "").trim().ifEmpty {
                    if (connHint.isNotEmpty()) "$defaultSummary · $connHint" else defaultSummary
                }
                synchronized(renderLock) {
                    lastState = KeepAliveState(
                        statusText = statusText,
                        connHint = connHint,
                        runningCount = runningCount,
                        unreadCount = unreadCount,
                        waitingCount = waitingCount,
                        firstRunningId = obj.optString("firstRunningId", "").trim(),
                        firstUnreadId = obj.optString("firstUnreadId", "").trim(),
                        firstDefaultId = obj.optString("firstDefaultId", "").trim()
                    )
                }
                notifyIfRunning(context)
            } catch (_: Exception) {
            }
        }

        private fun notifyIfRunning(context: Context) {
            val snapshot = synchronized(renderLock) {
                if (!isRunning) return
                val current = lastState
                val key = renderKeyOf(current)
                if (key == lastRenderedKey) return
                lastRenderedKey = key
                current
            }
            try {
                val nm = context.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager ?: return
                NotificationHelper.ensureChannels(context)
                nm.notify(NOTIF_ID, buildNotification(context, snapshot))
            } catch (_: Exception) {
            }
        }

        fun stop(context: Context) {
            synchronized(renderLock) {
                isRunning = false
                lastRenderedKey = ""
            }
            try {
                context.stopService(Intent(context, KeepAliveService::class.java))
            } catch (_: Exception) {
            }
        }

        private fun createOpenPendingIntent(
            context: Context,
            requestCode: Int,
            actionName: String,
            targetCid: String
        ): PendingIntent {
            val (cleanCid, resolvedEngine) = NotificationHelper.parseTarget(targetCid, "")
            val openIntent = Intent(context, MainActivity::class.java).apply {
                action = actionName
                flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
                if (cleanCid.isNotBlank()) {
                    putExtra(NotificationHelper.EXTRA_CASCADE_ID, cleanCid)
                }
                if (resolvedEngine.isNotBlank()) {
                    putExtra(NotificationHelper.EXTRA_ENGINE, resolvedEngine)
                }
            }
            return PendingIntent.getActivity(
                context,
                requestCode,
                openIntent,
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
            )
        }

        private fun buildNotification(context: Context, state: KeepAliveState): Notification {
            val defaultTarget = state.firstDefaultId.ifBlank { "__first__" }
            val runningTarget = state.firstRunningId.ifBlank { "__first_running__" }
            val unreadTarget = state.firstUnreadId.ifBlank { "__first_unread__" }

            val openDefaultPi = createOpenPendingIntent(context, NOTIF_ID, ACTION_OPEN_DEFAULT, defaultTarget)
            val openRunningPi = createOpenPendingIntent(context, NOTIF_ID + 2, ACTION_OPEN_RUNNING, runningTarget)
            val openUnreadPi = createOpenPendingIntent(context, NOTIF_ID + 3, ACTION_OPEN_UNREAD, unreadTarget)

            val stopIntent = Intent(context, KeepAliveService::class.java).apply {
                action = ACTION_STOP
            }
            val stopPi = PendingIntent.getService(
                context,
                NOTIF_ID + 1,
                stopIntent,
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
            )

            val rv = RemoteViews(context.packageName, R.layout.notif_keepalive_compact).apply {
                setTextViewText(R.id.notif_pill_running, "进行中 ${state.runningCount}")
                setInt(
                    R.id.notif_pill_running,
                    "setBackgroundResource",
                    if (state.runningCount > 0) R.drawable.notif_pill_running else R.drawable.notif_pill_idle
                )
                setTextColor(
                    R.id.notif_pill_running,
                    ContextCompat.getColor(
                        context,
                        if (state.runningCount > 0) R.color.notif_pill_running_fg else R.color.notif_pill_idle_fg
                    )
                )
                setOnClickPendingIntent(R.id.notif_pill_running, openRunningPi)

                setTextViewText(R.id.notif_pill_unread, "未读 ${state.unreadCount}")
                setInt(
                    R.id.notif_pill_unread,
                    "setBackgroundResource",
                    if (state.unreadCount > 0) R.drawable.notif_pill_unread else R.drawable.notif_pill_idle
                )
                setTextColor(
                    R.id.notif_pill_unread,
                    ContextCompat.getColor(
                        context,
                        if (state.unreadCount > 0) R.color.notif_pill_unread_fg else R.color.notif_pill_idle_fg
                    )
                )
                setOnClickPendingIntent(R.id.notif_pill_unread, openUnreadPi)

                setOnClickPendingIntent(R.id.notif_btn_stop, stopPi)
            }

            val safeBody = state.statusText.trim().ifEmpty { "进行中 ${state.runningCount} · 未读 ${state.unreadCount}" }
            val builder = NotificationCompat.Builder(context, NotificationHelper.CHANNEL_KEEPALIVE)
                .setSmallIcon(R.mipmap.ic_launcher)
                .setContentTitle("AGY Remote")
                .setContentText(safeBody)
                .setStyle(NotificationCompat.DecoratedCustomViewStyle())
                .setCustomContentView(rv)
                .setCustomBigContentView(rv)
                .setOngoing(true)
                .setOnlyAlertOnce(true)
                .setSilent(true)
                .setCategory(NotificationCompat.CATEGORY_SERVICE)
                .setPriority(NotificationCompat.PRIORITY_LOW)
                .setContentIntent(openDefaultPi)

            if (state.connHint.isNotBlank()) {
                builder.setSubText(state.connHint)
            }
            return builder.build()
        }
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (intent?.action == ACTION_STOP) {
            NativeWsWatcher.stop()
            ServerPrefs.setKeepAliveEnabled(this, false)
            synchronized(renderLock) {
                isRunning = false
                lastRenderedKey = ""
            }
            onStoppedListener?.invoke()
            runCatching { stopForeground(STOP_FOREGROUND_REMOVE) }
            stopSelf()
            return START_NOT_STICKY
        }

        NotificationHelper.ensureChannels(this)
        val snapshot = synchronized(renderLock) {
            val statusText = intent?.getStringExtra(EXTRA_STATUS).orEmpty().ifBlank { lastState.statusText }
            lastState.copy(statusText = statusText).also { lastState = it }
        }
        val notif = buildNotification(this, snapshot)
        return try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                startForeground(NOTIF_ID, notif, ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC)
            } else {
                startForeground(NOTIF_ID, notif)
            }
            synchronized(renderLock) {
                isRunning = true
                lastRenderedKey = renderKeyOf(snapshot)
            }
            NativeWsWatcher.start(applicationContext)
            START_NOT_STICKY
        } catch (_: Exception) {
            synchronized(renderLock) {
                isRunning = false
                lastRenderedKey = ""
            }
            NativeWsWatcher.stop()
            ServerPrefs.setKeepAliveEnabled(this, false)
            stopSelf()
            START_NOT_STICKY
        }
    }

    override fun onTimeout(startId: Int, fgsType: Int) {
        synchronized(renderLock) {
            isRunning = false
            lastRenderedKey = ""
        }
        NativeWsWatcher.stop()
        ServerPrefs.setKeepAliveEnabled(this, false)
        onStoppedListener?.invoke()
        runCatching { stopForeground(STOP_FOREGROUND_REMOVE) }
        stopSelf()
    }

    override fun onDestroy() {
        synchronized(renderLock) {
            isRunning = false
            lastRenderedKey = ""
        }
        NativeWsWatcher.stop()
        super.onDestroy()
    }
}
