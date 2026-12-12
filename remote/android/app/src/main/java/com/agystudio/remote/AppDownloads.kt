package com.agystudio.remote

import android.annotation.SuppressLint
import android.app.PendingIntent
import android.content.ContentUris
import android.content.ContentValues
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.Environment
import android.os.Handler
import android.os.Looper
import android.provider.MediaStore
import android.webkit.MimeTypeMap
import android.widget.Toast
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.FileProvider
import java.io.File
import java.io.IOException
import java.io.OutputStream
import java.net.HttpURLConnection
import java.net.URL
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.Executors

/** Completed downloads live in the actual download directory, independent of notifications. */
internal object AppDownloads {
    val directory = "${Environment.DIRECTORY_DOWNLOADS}/AGYRemote"
    private val transfers = Executors.newFixedThreadPool(3)
    private val catalog = Executors.newSingleThreadExecutor()
    private val main = Handler(Looper.getMainLooper())

    data class Saved(
        val name: String, val uri: Uri, val mime: String, val bytes: Long, val time: Long,
        val legacyFile: File? = null
    ) {
        fun viewIntent(): Intent = Intent(Intent.ACTION_VIEW).apply {
            setDataAndType(uri, mime)
            addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
        }
    }

    class Task(val name: String) {
        @Volatile var received = 0L
        @Volatile var total = -1L
        @Volatile var error: String? = null
        @Volatile var cancelled = false
        @Volatile var connection: HttpURLConnection? = null
        @Volatile var finishing = false
    }

    private val tasks = CopyOnWriteArrayList<Task>()
    private val listeners = mutableSetOf<() -> Unit>()
    fun current() = tasks.toTypedArray().asList()
    fun observe(listener: () -> Unit) { listeners.add(listener) }
    fun stopObserving(listener: () -> Unit) { listeners.remove(listener) }
    private fun changed() { main.post { listeners.toList().forEach { it() } } }

    fun cancel(task: Task) {
        if (task.error != null) {
            tasks.remove(task)
        } else if (!task.finishing) {
            task.cancelled = true
            if (task.connection == null) tasks.remove(task)
            catalog.execute { runCatching { task.connection?.disconnect() } }
        }
        changed()
    }

    // Only a transfer holds a ticket and cookies. Never put them in history or notifications.
    fun enqueue(context: Context, url: String, name: String, mime: String, ua: String, cookies: String, onAuthExpired: () -> Unit) {
        val app = context.applicationContext
        val task = Task(name)
        tasks.add(0, task)
        changed()
        transfers.execute {
            try {
                if (task.cancelled) return@execute
                val conn = URL(url).openConnection() as HttpURLConnection
                task.connection = conn
                conn.connectTimeout = 15_000
                conn.readTimeout = 45_000
                conn.instanceFollowRedirects = false
                conn.setRequestProperty("User-Agent", ua)
                conn.setRequestProperty("Accept-Encoding", "identity")
                if (cookies.isNotBlank()) conn.setRequestProperty("Cookie", cookies)
                if (task.cancelled) return@execute
                val code = conn.responseCode
                val ct = conn.contentType.orEmpty().lowercase()
                if (code in setOf(301, 302, 303, 307, 308) || ((code == 401 || code == 403) && ct.contains("text/html"))) {
                    main.post { onAuthExpired() }
                    throw IOException("登录已过期，请重新验证后下载")
                }
                if (code != 200) throw IOException("HTTP $code")
                task.total = conn.contentLengthLong
                val type = fileType(name, conn.contentType ?: mime)
                val saved = save(app, task, type) { output ->
                    conn.inputStream.use { input ->
                        val buffer = ByteArray(64 * 1024)
                        var count = 0L
                        while (!task.cancelled) {
                            val n = input.read(buffer)
                            if (n < 0) break
                            output.write(buffer, 0, n)
                            count += n
                            task.received = count
                        }
                        task.finishing = true
                        if (task.cancelled || (task.total >= 0 && count != task.total)) throw IOException("Incomplete download")
                    }
                }
                tasks.remove(task)
                main.post {
                    Toast.makeText(app, "已下载 ${saved.name}，可在设置的下载管理中查看", Toast.LENGTH_SHORT).show()
                    runCatching { notifyComplete(app, saved) }
                }
            } catch (e: Exception) {
                if (!task.cancelled) {
                    task.error = if (e is IOException && e.message == "登录已过期，请重新验证后下载") {
                        e.message
                    } else {
                        "下载失败，请回到会话重新下载"
                    }
                    tasks.filter { it.error != null }.drop(20).forEach { tasks.remove(it) }
                    main.post { Toast.makeText(app, task.error, Toast.LENGTH_LONG).show() }
                }
            } finally {
                if (task.cancelled) tasks.remove(task)
                runCatching { task.connection?.disconnect() }
                task.connection = null
                changed()
            }
        }
    }

    private fun fileType(name: String, raw: String?): String {
        val type = raw?.substringBefore(';')?.trim().orEmpty()
        if (type.isNotEmpty() && type != "application/octet-stream") return type
        val ext = name.substringAfterLast('.', "").lowercase()
        return MimeTypeMap.getSingleton().getMimeTypeFromExtension(ext) ?: "application/octet-stream"
    }

    private fun legacyDir(context: Context): File {
        val parent = context.getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS) ?: throw IOException("Storage unavailable")
        return File(parent, "AGYRemote")
    }

    private fun legacyEntry(context: Context, file: File) = Saved(
        file.name, FileProvider.getUriForFile(context, "${context.packageName}.fileprovider", file),
        fileType(file.name, null), file.length(), file.lastModified(), file
    )

    private fun save(context: Context, task: Task, mime: String, write: (OutputStream) -> Unit): Saved {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            return saveToMediaStore(context, task, mime, write)
        }
        val dir = legacyDir(context).apply { mkdirs() }
        val tmp = File.createTempFile(".agy-", ".part", dir)
        try {
            tmp.outputStream().use(write)
            return synchronized(this) {
                val target = MainActivity.resolveUniqueDownloadFile(dir, task.name)
                if (!tmp.renameTo(target)) throw IOException("Cannot publish download")
                legacyEntry(context, target)
            }
        } finally { tmp.delete() }
    }

    @androidx.annotation.RequiresApi(Build.VERSION_CODES.Q)
    private fun saveToMediaStore(context: Context, task: Task, mime: String, write: (OutputStream) -> Unit): Saved {
        val resolver = context.contentResolver
        val values = ContentValues().apply {
            put(MediaStore.Downloads.DISPLAY_NAME, task.name)
            put(MediaStore.Downloads.MIME_TYPE, mime)
            put(MediaStore.Downloads.RELATIVE_PATH, directory)
            put(MediaStore.Downloads.IS_PENDING, 1)
        }
        val uri = resolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values) ?: throw IOException("Storage unavailable")
        try {
            val stream = resolver.openOutputStream(uri) ?: throw IOException("Cannot open download")
            stream.use(write)
            val done = ContentValues().apply { put(MediaStore.Downloads.IS_PENDING, 0) }
            if (resolver.update(uri, done, null, null) != 1) throw IOException("Cannot publish download")
        } catch (e: Exception) {
            runCatching { resolver.delete(uri, null, null) }
            throw e
        }
        return Saved(task.name, uri, mime, task.received, System.currentTimeMillis())
    }

    // Query on opening the list so pre-upgrade files appear and removed files disappear.
    fun list(context: Context, callback: (Result<List<Saved>>) -> Unit) {
        val app = context.applicationContext
        catalog.execute {
            val result = runCatching {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) mediaEntries(app)
                else legacyDir(app).listFiles().orEmpty()
                    .filter { it.isFile && !(it.name.startsWith(".agy-") && it.name.endsWith(".part")) }
                    .map { legacyEntry(app, it) }.sortedByDescending { it.time }
            }
            main.post { callback(result) }
        }
    }

    @androidx.annotation.RequiresApi(Build.VERSION_CODES.Q)
    private fun mediaEntries(context: Context): List<Saved> {
        val collection = MediaStore.Downloads.EXTERNAL_CONTENT_URI
        val columns = arrayOf(MediaStore.Downloads._ID, MediaStore.Downloads.DISPLAY_NAME,
            MediaStore.Downloads.MIME_TYPE, MediaStore.Downloads.SIZE, MediaStore.Downloads.DATE_ADDED)
        val selection = "${MediaStore.Downloads.RELATIVE_PATH} IN (?, ?) AND ${MediaStore.Downloads.IS_PENDING}=0 " +
            "AND ${MediaStore.Downloads.OWNER_PACKAGE_NAME}=?"
        val args = arrayOf(directory, "$directory/", context.packageName)
        val rows = mutableListOf<Saved>()
        val cursor = context.contentResolver.query(collection, columns, selection, args,
            "${MediaStore.Downloads.DATE_ADDED} DESC, ${MediaStore.Downloads._ID} DESC") ?: throw IOException("Storage unavailable")
        cursor.use {
            while (it.moveToNext()) {
                val uri = ContentUris.withAppendedId(collection, it.getLong(0))
                val name = it.getString(1) ?: continue
                rows.add(Saved(name, uri, fileType(name, it.getString(2)), it.getLong(3), it.getLong(4) * 1000))
            }
        }
        return rows
    }

    fun delete(context: Context, file: Saved, callback: (Boolean) -> Unit) {
        val app = context.applicationContext
        catalog.execute {
            val deleted = runCatching { file.legacyFile?.delete() ?: (app.contentResolver.delete(file.uri, null, null) == 1) }.getOrDefault(false)
            main.post { callback(deleted) }
        }
    }

    @SuppressLint("MissingPermission")
    private fun notifyComplete(context: Context, file: Saved) {
        if (!NotificationHelper.hasNotificationPermission(context)) return
        NotificationHelper.ensureChannels(context)
        val id = file.uri.hashCode() and 0x7fffffff
        val pi = PendingIntent.getActivity(context, id,
            Intent.createChooser(file.viewIntent(), "打开 ${file.name}").addFlags(Intent.FLAG_ACTIVITY_NEW_TASK),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
        val notif = NotificationCompat.Builder(context, NotificationHelper.CHANNEL_COMPLETED)
            .setSmallIcon(R.mipmap.ic_launcher)
            .setContentTitle("下载完成 · ${file.name}")
            .setContentText("已保存至 $directory，可在下载管理中查看")
            .setAutoCancel(true).setContentIntent(pi).build()
        NotificationManagerCompat.from(context).notify("download", id, notif)
    }
}
