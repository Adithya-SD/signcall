package com.gestureos.receiver

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent

/**
 * "I am on my way", pressed from a lock screen.
 *
 * Someone already running down a corridor should not have to unlock a phone,
 * find the app and tap through to say they are coming. So the acknowledgement
 * goes out from the notification itself.
 *
 * Two things happen, in this order and for different reasons. The alarm is
 * silenced locally first, because whoever pressed the button must see it stop
 * whether or not the network cooperates. Then the page is told — the ward link
 * lives in JavaScript, and it is the only thing that can reach the bedside and
 * the other phones. If the page is not up yet, [Station] brings it up and
 * replays the acknowledgement once it is.
 */
class AlertActionReceiver : BroadcastReceiver() {

    override fun onReceive(context: Context, intent: Intent) {
        if (intent.action != ACTION_ACK) return
        val id = intent.getStringExtra(EXTRA_ID) ?: return

        val prefs = Prefs(context)
        AlertStore.attach(prefs)
        val by = prefs.label.ifBlank { android.os.Build.MODEL ?: "staff" }

        AlertStore.ack(id, System.currentTimeMillis(), by)
        Notifications.clear(context, id)
        Station.ack(context, id)
    }

    companion object {
        const val ACTION_ACK = "com.gestureos.receiver.ACK"
        const val EXTRA_ID = "alertId"
    }
}
