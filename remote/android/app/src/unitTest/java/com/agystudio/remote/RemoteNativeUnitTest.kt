package com.agystudio.remote

import android.content.Context
import android.content.ContextWrapper
import android.content.SharedPreferences
import org.json.JSONArray
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.OutputStream
import java.nio.file.Files

class RemoteNativeUnitTest {

    private class InMemorySharedPreferences : SharedPreferences {
        private val data = mutableMapOf<String, Any?>()

        override fun getAll(): MutableMap<String, *> = data.toMutableMap()
        override fun getString(key: String?, defValue: String?): String? = (data[key] as? String) ?: defValue
        override fun getStringSet(key: String?, defValues: MutableSet<String>?): MutableSet<String>? =
            @Suppress("UNCHECKED_CAST") ((data[key] as? Set<String>)?.toMutableSet() ?: defValues)
        override fun getInt(key: String?, defValue: Int): Int = (data[key] as? Int) ?: defValue
        override fun getLong(key: String?, defValue: Long): Long = (data[key] as? Long) ?: defValue
        override fun getFloat(key: String?, defValue: Float): Float = (data[key] as? Float) ?: defValue
        override fun getBoolean(key: String?, defValue: Boolean): Boolean = (data[key] as? Boolean) ?: defValue
        override fun contains(key: String?): Boolean = data.containsKey(key)
        override fun registerOnSharedPreferenceChangeListener(listener: SharedPreferences.OnSharedPreferenceChangeListener?) {}
        override fun unregisterOnSharedPreferenceChangeListener(listener: SharedPreferences.OnSharedPreferenceChangeListener?) {}

        override fun edit(): SharedPreferences.Editor = object : SharedPreferences.Editor {
            private val pending = mutableMapOf<String, Any?>()
            private val removals = mutableSetOf<String>()
            private var clearAll = false

            override fun putString(key: String?, value: String?) = apply { if (key != null) pending[key] = value }
            override fun putStringSet(key: String?, values: MutableSet<String>?) = apply {
                if (key != null) pending[key] = values?.toSet()
            }
            override fun putInt(key: String?, value: Int) = apply { if (key != null) pending[key] = value }
            override fun putLong(key: String?, value: Long) = apply { if (key != null) pending[key] = value }
            override fun putFloat(key: String?, value: Float) = apply { if (key != null) pending[key] = value }
            override fun putBoolean(key: String?, value: Boolean) = apply { if (key != null) pending[key] = value }
            override fun remove(key: String?) = apply { if (key != null) removals.add(key) }
            override fun clear() = apply { clearAll = true }
            override fun commit(): Boolean {
                apply()
                return true
            }
            override fun apply() {
                if (clearAll) data.clear()
                removals.forEach { data.remove(it) }
                data.putAll(pending)
            }
        }
    }

    private class FakeAppContext : ContextWrapper(null) {
        private val prefs = InMemorySharedPreferences()
        override fun getApplicationContext(): Context = this
        override fun getSharedPreferences(name: String?, mode: Int): SharedPreferences = prefs
        override fun getSystemService(name: String): Any? = null
    }

    private lateinit var fakeCtx: FakeAppContext

    @Before
    fun setUp() {
        fakeCtx = FakeAppContext()
        NativeWsWatcher.stop()
        KeepAliveService.stop(fakeCtx)
        setWatcherField("appInForeground", false)
    }

    @After
    fun tearDown() {
        NativeWsWatcher.stop()
        KeepAliveService.stop(fakeCtx)
    }

    private fun invokeIsRunningStatus(status: String): Boolean {
        val m = NativeWsWatcher::class.java.getDeclaredMethod("isRunningStatus", String::class.java)
        m.isAccessible = true
        return m.invoke(NativeWsWatcher, status) as Boolean
    }

    private fun invokeHandleServerMessage(ctx: Context, output: OutputStream, text: String): Boolean {
        val m = NativeWsWatcher::class.java.getDeclaredMethod(
            "handleServerMessage",
            Context::class.java,
            OutputStream::class.java,
            String::class.java
        )
        m.isAccessible = true
        return m.invoke(NativeWsWatcher, ctx, output, text) as Boolean
    }

    private fun getWatcherField(name: String): Any? {
        val f = NativeWsWatcher::class.java.getDeclaredField(name)
        f.isAccessible = true
        return f.get(NativeWsWatcher)
    }

    private fun setWatcherField(name: String, value: Any?) {
        val f = NativeWsWatcher::class.java.getDeclaredField(name)
        f.isAccessible = true
        f.set(NativeWsWatcher, value)
    }

    private fun invokeResolveUniqueDownloadFile(dir: File, fileName: String): File {
        val m = MainActivity.Companion::class.java.getDeclaredMethod(
            "resolveUniqueDownloadFile",
            File::class.java,
            String::class.java
        )
        m.isAccessible = true
        return m.invoke(MainActivity.Companion, dir, fileName) as File
    }

    private fun decodeMaskedClientTextFrame(frame: ByteArray): Pair<Int, String> {
        assertTrue("Frame too short", frame.size >= 6)
        val opcode = frame[0].toInt() and 0x0F
        val masked = (frame[1].toInt() and 0x80) != 0
        assertTrue("Client WS frame must be masked", masked)
        var offset = 2
        var len = frame[1].toInt() and 0x7F
        if (len == 126) {
            len = ((frame[2].toInt() and 0xFF) shl 8) or (frame[3].toInt() and 0xFF)
            offset = 4
        }
        val mask = frame.copyOfRange(offset, offset + 4)
        offset += 4
        val payload = ByteArray(len) { i ->
            (frame[offset + i].toInt() xor mask[i and 3].toInt()).toByte()
        }
        return opcode to String(payload, Charsets.UTF_8)
    }

    @Test
    fun isRunningStatus_excludesWaitAndIdle_includesRunBusyPend() {
        assertTrue(invokeIsRunningStatus("RUNNING"))
        assertTrue(invokeIsRunningStatus("RUN"))
        assertTrue(invokeIsRunningStatus("BUSY"))
        assertTrue(invokeIsRunningStatus("PENDING"))

        assertFalse("WAIT must not count as running", invokeIsRunningStatus("WAIT"))
        assertFalse("WAITING must not count as running", invokeIsRunningStatus("WAITING"))
        assertFalse(invokeIsRunningStatus("IDLE"))
        assertFalse(invokeIsRunningStatus("DONE"))
        assertFalse(invokeIsRunningStatus("ERROR"))
        assertFalse(invokeIsRunningStatus("CANCELED"))
        assertFalse(invokeIsRunningStatus(""))
    }

    @Test
    fun watcherWelcomeAndDeltasReplay_advanceLastSeqAndLastEpoch_andResetOnOverflowOrEpochMismatch() {
        val out = ByteArrayOutputStream()
        val welcomeJson = JSONObject().apply {
            put("type", "welcome")
            put("epoch", "ep-1")
            put("seq", 10L)
            put("conversations", JSONArray().apply {
                put(JSONObject().apply {
                    put("id", "cid-wait")
                    put("title", "Approval Needed")
                    put("status", "WAIT")
                })
                put(JSONObject().apply {
                    put("id", "cid-run")
                    put("title", "Active Task")
                    put("status", "RUNNING")
                })
            })
        }.toString()

        assertTrue(invokeHandleServerMessage(fakeCtx, out, welcomeJson))
        assertEquals("ep-1", getWatcherField("lastEpoch"))
        assertEquals(10L, getWatcherField("lastSeq"))
        assertEquals(true, getWatcherField("seeded"))

        val convos = getWatcherField("conversations") as Map<*, *>
        assertEquals(2, convos.size)
        val waitRec = convos["cid-wait"]!!
        val waitTurnActive = waitRec.javaClass.getMethod("getTurnActive").invoke(waitRec) as Boolean
        assertFalse("WAIT status without turnActive must not set turnActive=true", waitTurnActive)

        // Incremental "deltas" replay envelope with "items" advances lastSeq and returns true
        val deltasJson = JSONObject().apply {
            put("type", "deltas")
            put("epoch", "ep-1")
            put("seq", 12L)
            put("items", JSONArray().apply {
                put(JSONObject().apply {
                    put("seq", 15L)
                    put("kind", "summaries")
                    put("data", JSONObject().apply {
                        put("removed", JSONArray().put("cid-wait"))
                    })
                })
            })
        }.toString()

        assertTrue(invokeHandleServerMessage(fakeCtx, out, deltasJson))
        assertEquals("ep-1", getWatcherField("lastEpoch"))
        assertEquals(15L, getWatcherField("lastSeq"))
        assertEquals(1, convos.size)
        assertFalse(convos.containsKey("cid-wait"))

        // Single "delta" advances lastSeq further
        val singleDelta = JSONObject().apply {
            put("type", "delta")
            put("epoch", "ep-1")
            put("seq", 18L)
            put("kind", "summaries")
            put("data", JSONObject())
        }.toString()
        assertFalse(invokeHandleServerMessage(fakeCtx, out, singleDelta))
        assertEquals(18L, getWatcherField("lastSeq"))

        // Replay overflow resets lastSeq & lastEpoch so next reconnect forces full welcome
        val overflowDeltas = JSONObject().apply {
            put("type", "deltas")
            put("epoch", "ep-1")
            put("replayOverflow", true)
            put("items", JSONArray())
        }.toString()
        assertFalse(invokeHandleServerMessage(fakeCtx, out, overflowDeltas))
        assertEquals(0L, getWatcherField("lastSeq"))
        assertEquals("", getWatcherField("lastEpoch"))
        assertEquals(false, getWatcherField("seeded"))

        // Re-seed then verify epoch mismatch resets state
        assertTrue(invokeHandleServerMessage(fakeCtx, out, welcomeJson))
        val wrongEpoch = JSONObject().apply {
            put("type", "deltas")
            put("epoch", "ep-2")
            put("seq", 1L)
            put("items", JSONArray())
        }.toString()
        assertFalse(invokeHandleServerMessage(fakeCtx, out, wrongEpoch))
        assertEquals(0L, getWatcherField("lastSeq"))
        assertEquals("", getWatcherField("lastEpoch"))
        assertEquals(false, getWatcherField("seeded"))

        // Welcome with overflow also resets state
        assertTrue(invokeHandleServerMessage(fakeCtx, out, welcomeJson))
        val overflowWelcome = JSONObject().apply {
            put("type", "welcome")
            put("epoch", "ep-1")
            put("seq", 99L)
            put("overflow", true)
        }.toString()
        assertFalse(invokeHandleServerMessage(fakeCtx, out, overflowWelcome))
        assertEquals(0L, getWatcherField("lastSeq"))
        assertEquals("", getWatcherField("lastEpoch"))
    }

    @Test
    fun watcherPingAndErrorFrames_emitMaskedPongAndHaltOnRevokedDevice() {
        val out = ByteArrayOutputStream()
        val pingJson = JSONObject().apply {
            put("type", "ping")
            put("ts", 1700000123456L)
        }.toString()

        assertFalse(invokeHandleServerMessage(fakeCtx, out, pingJson))
        val (opcode, text) = decodeMaskedClientTextFrame(out.toByteArray())
        assertEquals(0x1, opcode)
        val pong = JSONObject(text)
        assertEquals("pong", pong.getString("type"))
        assertEquals(1700000123456L, pong.getLong("ts"))

        val revokedErr = JSONObject().apply {
            put("type", "error")
            put("error", "device_revoked")
        }.toString()
        assertFalse(invokeHandleServerMessage(fakeCtx, out, revokedErr))
        assertEquals(true, getWatcherField("authHalted"))
        assertEquals("device_revoked", getWatcherField("authHaltReason"))
        assertEquals("需配对", getWatcherField("connHint"))
    }

    @Test
    fun resolveUniqueDownloadFile_deduplicatesCollisionsPreservingExtensions() {
        val tmpDir = Files.createTempDirectory("agy-dl-dedupe-").toFile()
        try {
            val f0 = invokeResolveUniqueDownloadFile(tmpDir, "report.pdf")
            assertEquals("report.pdf", f0.name)
            assertTrue(f0.createNewFile())

            val f1 = invokeResolveUniqueDownloadFile(tmpDir, "report.pdf")
            assertEquals("report (1).pdf", f1.name)
            assertTrue(f1.createNewFile())

            val f2 = invokeResolveUniqueDownloadFile(tmpDir, "report.pdf")
            assertEquals("report (2).pdf", f2.name)

            // No extension
            val noExt0 = File(tmpDir, "README").apply { createNewFile() }
            assertEquals("README", noExt0.name)
            assertEquals("README (1)", invokeResolveUniqueDownloadFile(tmpDir, "README").name)

            // Leading dot file
            File(tmpDir, ".env").createNewFile()
            assertEquals(".env (1)", invokeResolveUniqueDownloadFile(tmpDir, ".env").name)

            // Multi-dot archive
            File(tmpDir, "archive.tar.gz").createNewFile()
            assertEquals("archive.tar (1).gz", invokeResolveUniqueDownloadFile(tmpDir, "archive.tar.gz").name)
        } finally {
            tmpDir.deleteRecursively()
        }
    }

    @Test
    fun keepAliveService_parsesStateClampsCountsAndDistinguishesStatusTextInRenderKey() {
        KeepAliveService.updateState(
            fakeCtx,
            JSONObject().apply {
                put("runningCount", -3)
                put("unreadCount", 2)
                put("waitingCount", 1)
                put("connHint", "123456789012345678901234567890")
                put("firstRunningId", "cid-r")
            }.toString()
        )
        val st = KeepAliveService.lastState
        assertEquals(0, st.runningCount)
        assertEquals(2, st.unreadCount)
        assertEquals(1, st.waitingCount)
        assertEquals(24, st.connHint.length)
        assertEquals("cid-r", st.firstRunningId)

        val renderKeyMethod = KeepAliveService.Companion::class.java.getDeclaredMethod(
            "renderKeyOf",
            KeepAliveService.KeepAliveState::class.java
        )
        renderKeyMethod.isAccessible = true
        val keyA = renderKeyMethod.invoke(KeepAliveService.Companion, st) as String
        val keyB = renderKeyMethod.invoke(KeepAliveService.Companion, st.copy(statusText = "自定义状态")) as String
        assertTrue("renderKeyOf must include statusText so updateStatus refreshes notification", keyA != keyB)
    }

    @Test
    fun notificationHelperAndAppUpdater_handleUnicodeTruncationAndOriginSafety() {
        assertEquals("你好世界😀..", NotificationHelper.truncateCodePoints("你好世界😀🎉🚀", 5, ".."))
        assertEquals(
            "测试会话(MAGA) · 审批中",
            NotificationHelper.formatAlertBody("测试会话", "MAGA", true, "审批中")
        )
        assertEquals(
            "测试会话 · 审批中",
            NotificationHelper.formatAlertBody("测试会话", "独立会话", true, "审批中")
        )
        assertEquals(
            "测试会话 · 审批中",
            NotificationHelper.formatAlertBody("测试会话", "MAGA", false, "审批中")
        )

        val safePath = AppUpdater::class.java.getDeclaredMethod("isSafeRelativeDownloadPath", String::class.java)
        safePath.isAccessible = true
        assertEquals(true, safePath.invoke(AppUpdater, "/api/android/apk"))
        assertEquals(false, safePath.invoke(AppUpdater, "//evil.invalid/apk"))
        assertEquals(false, safePath.invoke(AppUpdater, "https://evil.invalid/apk"))
        assertEquals(false, safePath.invoke(AppUpdater, "/api\\evil"))

        val sameOrigin = AppUpdater::class.java.getDeclaredMethod("isSameOrigin", String::class.java, String::class.java)
        sameOrigin.isAccessible = true
        assertEquals(true, sameOrigin.invoke(AppUpdater, "https://agy.example.invalid", "https://agy.example.invalid:443/api/android/apk"))
        assertEquals(false, sameOrigin.invoke(AppUpdater, "https://agy.example.invalid", "http://agy.example.invalid/api/android/apk"))
        assertEquals(false, sameOrigin.invoke(AppUpdater, "https://agy.example.invalid", "https://evil.example.invalid/api/android/apk"))
    }
}
