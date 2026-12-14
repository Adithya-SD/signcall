package com.gestureos.receiver

import org.json.JSONArray
import org.json.JSONObject

/**
 * How loud an alert is allowed to be. Mirrors LEVELS in public/js/core/vocabulary.js.
 * The rank decides which open alert is worth waking someone for.
 */
enum class Level(
    val id: String,
    val label: String,
    val rank: Int,
    val colour: Int,
    val channelId: String,
) {
    CRITICAL("critical", "Critical", 3, 0xFFFF3B3B.toInt(), "gestureos.critical.v2"),
    URGENT("urgent", "Urgent", 2, 0xFFFF9F2E.toInt(), "gestureos.urgent.v2"),
    ROUTINE("routine", "Request", 1, 0xFF3EA1FF.toInt(), "gestureos.routine.v2"),
    INFO("info", "Reply", 0, 0xFF34D17C.toInt(), "gestureos.info.v2");

    companion object {
        fun of(id: String?): Level = entries.firstOrNull { it.id == id } ?: INFO
    }
}

/**
 * One alert. Every field but the id is optional and defaulted: an alert with a
 * blank subtitle should still ring, and one dropped for a missing field never
 * would.
 */
data class Alert(
    val id: String,
    val gesture: String = "",
    val level: Level = Level.INFO,
    val title: String = "Alert",
    val detail: String = "",
    val icon: String = "",
    val patient: String = "",
    val sentAt: Long = System.currentTimeMillis(),
    val retracted: Boolean = false,
    val ackedAt: Long? = null,
    val ackedBy: String? = null,
) {
    val isOpen: Boolean get() = !retracted && ackedAt == null

    fun toJson(): JSONObject = JSONObject().apply {
        put("id", id)
        put("gesture", gesture)
        put("level", level.id)
        put("title", title)
        put("detail", detail)
        put("icon", icon)
        put("patient", patient)
        put("sentAt", sentAt)
        put("retracted", retracted)
        ackedAt?.let { put("ackedAt", it) }
        ackedBy?.let { put("ackedBy", it) }
    }

    companion object {
        /** As the nurse page hands it over (nurse.js `notify`): bed, ts. */
        fun fromPage(json: String): Alert? {
            val o = runCatching { JSONObject(json) }.getOrNull() ?: return null
            val id = o.optString("id").takeIf { it.isNotBlank() } ?: return null
            return Alert(
                id = id,
                gesture = o.optString("gesture"),
                level = Level.of(o.optString("level")),
                title = o.optString("title").ifBlank { "Alert" },
                detail = o.optString("detail"),
                icon = o.optString("icon"),
                patient = o.optString("bed"),
                sentAt = o.optLong("ts", System.currentTimeMillis()),
            )
        }

        /** As this app stored it ([toJson]). */
        fun fromJson(o: JSONObject): Alert? {
            val id = o.optString("id").takeIf { it.isNotBlank() } ?: return null
            return Alert(
                id = id,
                gesture = o.optString("gesture"),
                level = Level.of(o.optString("level")),
                title = o.optString("title").ifBlank { "Alert" },
                detail = o.optString("detail"),
                icon = o.optString("icon"),
                patient = o.optString("patient"),
                sentAt = o.optLong("sentAt", System.currentTimeMillis()),
                retracted = o.optBoolean("retracted", false),
                ackedAt = if (o.isNull("ackedAt")) null else o.optLong("ackedAt").takeIf { it > 0 },
                ackedBy = if (o.isNull("ackedBy")) null else o.optString("ackedBy").takeIf { it.isNotBlank() },
            )
        }

        fun listFromJson(arr: JSONArray?): List<Alert> {
            if (arr == null) return emptyList()
            val out = ArrayList<Alert>(arr.length())
            for (i in 0 until arr.length()) arr.optJSONObject(i)?.let { fromJson(it)?.let(out::add) }
            return out
        }
    }
}
