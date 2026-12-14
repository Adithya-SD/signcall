package com.gestureos.receiver

import android.app.PendingIntent
import android.app.Service
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder
import android.os.PowerManager
import androidx.core.app.NotificationCompat
import androidx.core.app.ServiceCompat

/**
 * Keeps the process, and so the [Station] page holding the ward link, alive
 * while the phone is in a pocket or the app has been swiped away. Started when
 * a page joins a ward, after a reboot, and when an alert is answered from the
 * lock screen; stopped when the page leaves the ward.
 */
class ShellService : Service() {
    private var wake: PowerManager.WakeLock? = null

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (intent?.action == ACTION_STOP) {
            ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE)
            stopSelf()
            return START_NOT_STICKY
        }
        val open = PendingIntent.getActivity(
            this, 0, Intent(this, NurseActivity::class.java),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        val prefs = Prefs(this)
        val bedside = prefs.role == "patient"
        val n = NotificationCompat.Builder(this, Notifications.SERVICE_CHANNEL)
            .setSmallIcon(R.drawable.ic_notify_info)
            .setContentTitle(if (bedside) "Bedside on ward ${prefs.ward}" else "On duty · ward ${prefs.ward}")
            .setContentText(if (bedside) "Watching for hand signals" else "Listening for patient alerts over USB, Wi-Fi and internet")
            .setOngoing(true)
            .setSilent(true)
            .setContentIntent(open)
            .build()
        val type = if (Build.VERSION.SDK_INT >= 34) ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE else 0
        ServiceCompat.startForeground(this, NOTIFICATION_ID, n, type)
        if (wake == null) {
            wake = (getSystemService(POWER_SERVICE) as PowerManager)
                .newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "gestureos:link").apply { acquire() }
        }
        // After a reboot or a process restart there is no page yet: make one.
        Station.ensure(this)
        return START_STICKY
    }

    override fun onDestroy() {
        runCatching { wake?.release() }
        wake = null
        super.onDestroy()
    }

    companion object {
        private const val NOTIFICATION_ID = 41
        const val ACTION_STOP = "com.gestureos.receiver.SHELL_STOP"

        fun start(context: Context) {
            if (Prefs(context).ward.isBlank()) return
            val i = Intent(context, ShellService::class.java)
            runCatching {
                if (Build.VERSION.SDK_INT >= 26) context.startForegroundService(i) else context.startService(i)
            }
        }

        fun stop(context: Context) {
            runCatching { context.startService(Intent(context, ShellService::class.java).setAction(ACTION_STOP)) }
        }
    }
}

/** Brings the ward link back after a reboot or an app update, before anyone opens the app. */
class BootReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        when (intent.action) {
            Intent.ACTION_BOOT_COMPLETED, Intent.ACTION_MY_PACKAGE_REPLACED -> {
                // A bedside needs its camera, and that needs the screen: only
                // a nurse station comes back on its own.
                if (Prefs(context).role == "nurse") ShellService.start(context)
            }
        }
    }
}
