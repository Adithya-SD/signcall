package com.gestureos.receiver

import android.content.Context
import android.content.SharedPreferences
import org.json.JSONArray

/**
 * What the app remembers between launches: the ward it is on (so a reboot
 * brings the link back), where the ward computer was last seen, and the alert
 * history. An alert that vanished in a restart looks exactly like one that was
 * handled, so the history is kept too.
 */
class Prefs(context: Context) {

    private val sp: SharedPreferences =
        context.applicationContext.getSharedPreferences("gestureos", Context.MODE_PRIVATE)

    /** Last ward computer origin found by discovery or a QR, e.g. http://10.0.0.5:8080. */
    var server: String
        get() = sp.getString("server", "") ?: ""
        set(v) = sp.edit().putString("server", v).apply()

    /** The ward this phone has joined; blank once it leaves. */
    var ward: String
        get() = sp.getString("ward", "") ?: ""
        set(v) = sp.edit().putString("ward", v).apply()

    /** "nurse" or "patient": which page to bring back after a reboot. */
    var role: String
        get() = sp.getString("role", "") ?: ""
        set(v) = sp.edit().putString("role", v).apply()

    /** Who this phone says it is when acknowledging from the lock screen. */
    var label: String
        get() = sp.getString("label", "") ?: ""
        set(v) = sp.edit().putString("label", v).apply()

    fun loadAlerts(): List<Alert> = try {
        Alert.listFromJson(JSONArray(sp.getString("alerts", "[]")))
    } catch (_: Exception) {
        emptyList()
    }

    fun saveAlerts(alerts: List<Alert>) {
        val arr = JSONArray()
        alerts.take(HISTORY).forEach { arr.put(it.toJson()) }
        sp.edit().putString("alerts", arr.toString()).apply()
    }

    companion object {
        const val HISTORY = 60
    }
}
