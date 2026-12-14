package com.gestureos.receiver

import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test

/**
 * The decisions that decide whether a phone makes a noise: parsing, dedup and
 * what counts as new. Mistakes here are silent; an alert filed away as a
 * duplicate looks exactly like one that never came.
 */
class AlertStoreTest {

    @Before
    fun setUp() {
        dispatchToMain = { it() }   // no Looper in a JVM test
        AlertStore.clear()
    }

    private fun alert(id: String, level: String = "urgent", sentAt: Long = 1_000L, acked: Long? = null, retracted: Boolean = false) =
        Alert(id = id, level = Level.of(level), title = "T-$id", sentAt = sentAt, ackedAt = acked, ackedBy = acked?.let { "nurse" }, retracted = retracted)

    @Test
    fun `parses an alert exactly as the nurse page hands it over`() {
        val json = JSONObject()
            .put("id", "a1").put("bed", "Bed 4").put("level", "critical").put("title", "EMERGENCY")
            .put("detail", "Patient is signalling for immediate help").put("icon", "🚨").put("ts", 1_700_000_000_000L)
            .put("road", "wifi").put("hop", 3)
            .toString()
        val a = Alert.fromPage(json)!!
        assertEquals("a1", a.id)
        assertEquals("Bed 4", a.patient)
        assertEquals(Level.CRITICAL, a.level)
        assertEquals(1_700_000_000_000L, a.sentAt)
        assertTrue(a.isOpen)
    }

    @Test
    fun `an alert missing every optional field still parses and still rings`() {
        val a = Alert.fromPage("""{"id":"bare"}""")!!
        assertEquals("Alert", a.title)
        assertEquals(Level.INFO, a.level)
        assertTrue(a.isOpen)
    }

    @Test
    fun `an alert with no id, or not JSON at all, is discarded`() {
        assertNull(Alert.fromPage("""{"title":"x"}"""))
        assertNull(Alert.fromPage("not json"))
    }

    @Test
    fun `a history array skips malformed entries instead of failing whole`() {
        val arr = JSONArray().put(alert("ok").toJson()).put(JSONObject().put("title", "no id")).put("junk")
        assertEquals(listOf("ok"), Alert.listFromJson(arr).map { it.id })
    }

    @Test
    fun `a first sighting is new and a retry of it is not`() {
        assertTrue(AlertStore.upsert(alert("x")))
        assertFalse(AlertStore.upsert(alert("x")))
        assertEquals(1, AlertStore.snapshot().size)
    }

    @Test
    fun `a retry does not un-acknowledge an alert that was already answered`() {
        AlertStore.upsert(alert("x"))
        AlertStore.ack("x", 5L, "Priya")
        AlertStore.upsert(alert("x"))
        val now = AlertStore.find("x")
        assertNotNull(now)
        assertEquals(5L, now!!.ackedAt)
        assertFalse(now.isOpen)
    }

    @Test
    fun `a retry does not un-retract a withdrawn alert`() {
        AlertStore.upsert(alert("x"))
        AlertStore.retract("x")
        AlertStore.upsert(alert("x"))
        assertTrue(AlertStore.find("x")!!.retracted)
    }

    @Test
    fun `acknowledging twice keeps the first answer`() {
        AlertStore.upsert(alert("x"))
        AlertStore.ack("x", 1L, "first")
        AlertStore.ack("x", 2L, "second")
        assertEquals("first", AlertStore.find("x")!!.ackedBy)
    }

    @Test
    fun `the loudest open alert is the one worth waking someone for`() {
        AlertStore.upsert(alert("r", level = "routine", sentAt = 3_000L))
        AlertStore.upsert(alert("c", level = "critical", sentAt = 1_000L))
        AlertStore.upsert(alert("u", level = "urgent", sentAt = 2_000L))
        AlertStore.upsert(alert("c2", level = "critical", sentAt = 500L, acked = 600L))
        assertEquals("c", AlertStore.open().maxByOrNull { it.level.rank }!!.id)
    }

    @Test
    fun `the list reads newest first regardless of severity`() {
        AlertStore.upsert(alert("old", level = "critical", sentAt = 1_000L))
        AlertStore.upsert(alert("new", level = "info", sentAt = 9_000L))
        assertEquals(listOf("new", "old"), AlertStore.snapshot().map { it.id })
    }

    @Test
    fun `open counts only what nobody has dealt with`() {
        listOf("a", "b", "c").forEach { AlertStore.upsert(alert(it)) }
        AlertStore.ack("b", 1L, "x")
        AlertStore.retract("c")
        assertEquals(listOf("a"), AlertStore.open().map { it.id })
    }

    @Test
    fun `retracting or acknowledging something unknown is harmless`() {
        assertNull(AlertStore.retract("ghost"))
        assertNull(AlertStore.ack("ghost", 1L, "x"))
    }

    @Test
    fun `an alert survives being written out and read back`() {
        val original = Alert(
            id = "rt", gesture = "peace", level = Level.URGENT, title = "Needs a nurse",
            detail = "Patient is asking someone to come over", icon = "🔔", patient = "Bed 4",
            sentAt = 1_700_000_000_000L, ackedAt = 1_700_000_001_000L, ackedBy = "night nurse",
        )
        assertEquals(original, Alert.fromJson(JSONObject(original.toJson().toString())))
    }
}
