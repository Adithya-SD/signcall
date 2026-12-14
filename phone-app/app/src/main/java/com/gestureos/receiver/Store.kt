package com.gestureos.receiver

import android.os.Handler
import android.os.Looper
import java.util.concurrent.CopyOnWriteArraySet


// Built on first use, not at class load, so the store can be exercised in a
// plain JVM test where no Looper exists.
private val mainHandler: Handler by lazy { Handler(Looper.getMainLooper()) }

/**
 * How a change reaches the screen. Swappable so unit tests can run listeners
 * inline instead of posting them at a Looper that is not there.
 */
internal var dispatchToMain: ((() -> Unit) -> Unit) = { block ->
    if (Looper.myLooper() == Looper.getMainLooper()) block() else mainHandler.post(block)
}

private fun onMain(block: () -> Unit) = dispatchToMain(block)

/**
 * The alerts this phone knows about, newest first.
 *
 * Backed by preferences so the list survives a reboot. An alert that quietly
 * disappeared during a restart looks exactly like an alert that was dealt
 * with, and those two must never be confusable.
 */
object AlertStore {

    private val alerts = ArrayList<Alert>()
    private val listeners = CopyOnWriteArraySet<() -> Unit>()
    private var prefs: Prefs? = null

    @Synchronized
    fun attach(p: Prefs) {
        if (prefs != null) return
        prefs = p
        alerts.addAll(p.loadAlerts())
        sort()
    }

    fun observe(l: () -> Unit) { listeners.add(l) }
    fun unobserve(l: () -> Unit) { listeners.remove(l) }

    @Synchronized
    fun snapshot(): List<Alert> = ArrayList(alerts)

    @Synchronized
    fun find(id: String): Alert? = alerts.firstOrNull { it.id == id }

    /** Open alerts: what a notification summary should count. */
    @Synchronized
    fun open(): List<Alert> = alerts.filter { it.isOpen }

    /**
     * Adds or replaces an alert.
     * @return true when this id has never been seen before, which is the only
     *         case that should make a noise.
     */
    @Synchronized
    fun upsert(alert: Alert): Boolean {
        val at = alerts.indexOfFirst { it.id == alert.id }
        if (at >= 0) {
            // A retry of something already acknowledged must not un-acknowledge
            // it: the local record is the more advanced one.
            val existing = alerts[at]
            alerts[at] = alert.copy(
                ackedAt = alert.ackedAt ?: existing.ackedAt,
                ackedBy = alert.ackedBy ?: existing.ackedBy,
                retracted = alert.retracted || existing.retracted,
            )
            save()
            return false
        }
        alerts.add(alert)
        sort()
        save()
        return true
    }

    @Synchronized
    fun retract(id: String): Alert? {
        val at = alerts.indexOfFirst { it.id == id }
        if (at < 0) return null
        alerts[at] = alerts[at].copy(retracted = true)
        save()
        return alerts[at]
    }

    @Synchronized
    fun ack(id: String, at: Long, by: String?): Alert? {
        val i = alerts.indexOfFirst { it.id == id }
        if (i < 0) return null
        if (alerts[i].ackedAt != null) return alerts[i]
        alerts[i] = alerts[i].copy(ackedAt = at, ackedBy = by)
        save()
        return alerts[i]
    }

    @Synchronized
    fun clear() {
        alerts.clear()
        save()
    }

    /**
     * Newest first. Not by severity: this is a log of what happened, and
     * reordering history so an old emergency floats above a recent request
     * makes the sequence of events unreadable. Severity drives colour, sound
     * and the summary count instead.
     */
    private fun sort() = alerts.sortByDescending { it.sentAt }

    private fun save() {
        prefs?.saveAlerts(alerts)
        onMain { listeners.forEach { it() } }
    }
}
