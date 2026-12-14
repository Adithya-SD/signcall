package com.gestureos.receiver

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.media.AudioAttributes
import android.media.RingtoneManager
import android.os.Build
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat

/**
 * Turning an alert into something a person understands from across a corridor,
 * with the phone still in their hand and no time to read.
 *
 * The design rule everywhere below: severity has to be legible before any text
 * is. Colour, icon, sound, vibration and whether the thing takes over the lock
 * screen all move together, so a critical alert is unmistakably different from
 * a request for water even at a glance, upside down, in a pocket.
 */
object Notifications {

    const val SERVICE_CHANNEL = "gestureos.service"
    const val SERVICE_ID = 1

    /** Group key so several alerts stack instead of burying the screen. */
    private const val GROUP = "gestureos.alerts"
    private const val SUMMARY_ID = 2

    fun ensureChannels(context: Context) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
        val nm = context.getSystemService(NotificationManager::class.java) ?: return

        // Every alert follows the phone's own notification volume: silent means
        // silent. Every alert also takes over the lock screen (see post()).
        listOf("gestureos.critical", "gestureos.urgent", "gestureos.routine", "gestureos.info")
            .forEach { nm.deleteNotificationChannel(it) }
        val attrs = AudioAttributes.Builder()
            .setUsage(AudioAttributes.USAGE_NOTIFICATION)
            .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
            .build()
        val defaultSound = RingtoneManager.getDefaultUri(RingtoneManager.TYPE_NOTIFICATION)
        val alarmTone = RingtoneManager.getDefaultUri(RingtoneManager.TYPE_ALARM) ?: defaultSound
        val specs = listOf(
            Triple(Level.CRITICAL, "Emergencies", longArrayOf(0, 400, 200, 400, 200, 400, 200, 600)),
            Triple(Level.URGENT, "Urgent requests", longArrayOf(0, 250, 150, 250)),
            Triple(Level.ROUTINE, "Routine requests", longArrayOf(0, 180, 120, 180)),
            Triple(Level.INFO, "Replies", longArrayOf(0, 180)),
        )
        for ((level, name, pattern) in specs) {
            nm.createNotificationChannel(
                NotificationChannel(level.channelId, name, NotificationManager.IMPORTANCE_HIGH).apply {
                    description = "Shows over the lock screen. Plays at the phone's notification volume."
                    lockscreenVisibility = Notification.VISIBILITY_PUBLIC
                    enableVibration(true)
                    vibrationPattern = pattern
                    enableLights(true)
                    lightColor = level.colour
                    setSound(if (level == Level.CRITICAL) alarmTone else defaultSound, attrs)
                    setShowBadge(true)
                },
            )
        }

        nm.createNotificationChannel(
            NotificationChannel(
                SERVICE_CHANNEL,
                "Connection",
                NotificationManager.IMPORTANCE_MIN,
            ).apply {
                description =
                    "The permanent notice saying alerts are being watched for. Android " +
                    "requires it; hiding it is safe and does not stop alerts."
                setShowBadge(false)
                lockscreenVisibility = Notification.VISIBILITY_SECRET
            },
        )
    }


    /* ------------------------------ the alerts ----------------------------- */

    fun post(context: Context, alert: Alert) {
        if (!allowed(context)) return
        val level = alert.level

        val ack = PendingIntent.getBroadcast(
            context,
            ("ack:" + alert.id).hashCode(),
            Intent(context, AlertActionReceiver::class.java)
                .setAction(AlertActionReceiver.ACTION_ACK)
                .putExtra(AlertActionReceiver.EXTRA_ID, alert.id),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )

        // The subtitle answers the two questions someone actually has: what is
        // wanted, and who wants it.
        val who = listOfNotNull(
            alert.patient.takeIf { it.isNotBlank() },
        ).joinToString(" · ")
        val body = listOf(alert.detail, who).filter { it.isNotBlank() }.joinToString("\n")

        val builder = NotificationCompat.Builder(context, level.channelId)
            .setSmallIcon(smallIconFor(level))
            .setContentTitle(titleFor(alert))
            .setContentText(alert.detail.ifBlank { who })
            .setStyle(NotificationCompat.BigTextStyle().bigText(body).setSummaryText(level.label))
            .setSubText(level.label)
            .setColor(level.colour)
            .setColorized(level == Level.CRITICAL)
            .setWhen(alert.sentAt)
            .setShowWhen(true)
            .setContentIntent(openApp(context, alert.id))
            .setAutoCancel(level != Level.CRITICAL)
            .setOnlyAlertOnce(false)
            .setGroup(GROUP)
            .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
            .addAction(
                R.drawable.ic_action_ack,
                context.getString(R.string.action_on_my_way),
                ack,
            )

        // Every alert takes over a locked screen the way an incoming call does,
        // and plays at the phone's notification volume.
        builder
            .setPriority(NotificationCompat.PRIORITY_MAX)
            .setCategory(NotificationCompat.CATEGORY_ALARM)
            .setFullScreenIntent(fullScreen(context, alert), true)
        when (level) {
            Level.CRITICAL -> builder
                // Ongoing so it cannot be swiped away by a sleeve.
                .setOngoing(true)
                .setVibrate(longArrayOf(0, 400, 200, 400, 200, 400, 200, 600))
                .setSound(RingtoneManager.getDefaultUri(RingtoneManager.TYPE_ALARM))
            Level.URGENT -> builder
                .setDefaults(NotificationCompat.DEFAULT_SOUND)
                .setVibrate(longArrayOf(0, 250, 150, 250))
            Level.ROUTINE -> builder
                .setDefaults(NotificationCompat.DEFAULT_SOUND)
                .setVibrate(longArrayOf(0, 180, 120, 180))
            Level.INFO -> builder
                .setDefaults(NotificationCompat.DEFAULT_SOUND)
                .setVibrate(longArrayOf(0, 180))
        }

        val nm = NotificationManagerCompat.from(context)
        try {
            nm.notify(alert.id, idFor(alert.id), builder.build())
            postSummary(context, nm)
        } catch (_: SecurityException) {
            // Permission was revoked between the check and the post.
        }
    }

    /**
     * The group header. Only posted once there are several, and it carries the
     * count of things still open — the single number worth seeing first.
     */
    private fun postSummary(context: Context, nm: NotificationManagerCompat) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.N) return
        val open = AlertStore.open()
        if (open.size < 2) {
            nm.cancel(SUMMARY_ID)
            return
        }
        val worst = open.maxByOrNull { it.level.rank } ?: return
        val summary = NotificationCompat.Builder(context, worst.level.channelId)
            .setSmallIcon(smallIconFor(worst.level))
            .setContentTitle(
                context.resources.getQuantityString(R.plurals.open_alerts, open.size, open.size),
            )
            .setContentText(open.joinToString(", ") { it.title })
            .setColor(worst.level.colour)
            .setGroup(GROUP)
            .setGroupSummary(true)
            .setContentIntent(openApp(context))
            .setOnlyAlertOnce(true)
            .setSilent(true)
            .build()
        try {
            nm.notify(SUMMARY_ID, summary)
        } catch (_: SecurityException) {
            // ignored; the individual alerts still posted
        }
    }

    /** Clears an alert's notification once it is acknowledged or withdrawn. */
    fun clear(context: Context, id: String) {
        val nm = NotificationManagerCompat.from(context)
        nm.cancel(id, idFor(id))
        try {
            postSummary(context, nm)
        } catch (_: SecurityException) {
            // ignored
        }
    }

    fun clearAll(context: Context) {
        val nm = NotificationManagerCompat.from(context)
        AlertStore.snapshot().forEach { nm.cancel(it.id, idFor(it.id)) }
        nm.cancel(SUMMARY_ID)
    }

    /* -------------------------------- helpers ------------------------------ */

    private fun titleFor(alert: Alert): String {
        val icon = alert.icon.ifBlank { defaultIcon(alert.level) }
        return "$icon  ${alert.title}"
    }

    private fun defaultIcon(level: Level) = when (level) {
        Level.CRITICAL -> "🚨"
        Level.URGENT -> "🔔"
        Level.ROUTINE -> "💧"
        Level.INFO -> "💬"
    }

    private fun smallIconFor(level: Level) = when (level) {
        Level.CRITICAL -> R.drawable.ic_notify_critical
        Level.URGENT -> R.drawable.ic_notify_urgent
        Level.ROUTINE -> R.drawable.ic_notify_routine
        Level.INFO -> R.drawable.ic_notify_info
    }

    private fun idFor(alertId: String) = 1000 + (alertId.hashCode() and 0x0FFFFFFF) % 100000

    private fun openApp(context: Context, alertId: String? = null): PendingIntent {
        val intent = Intent(context, NurseActivity::class.java)
            .setFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP)
        alertId?.let { intent.putExtra(EXTRA_FOCUS_ALERT, it) }
        return PendingIntent.getActivity(
            context,
            ("open:" + (alertId ?: "")).hashCode(),
            intent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
    }

    private fun fullScreen(context: Context, alert: Alert): PendingIntent {
        val intent = Intent(context, CriticalActivity::class.java)
            .setFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP)
            .putExtra(EXTRA_FOCUS_ALERT, alert.id)
        return PendingIntent.getActivity(
            context,
            ("full:" + alert.id).hashCode(),
            intent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
    }

    fun allowed(context: Context): Boolean =
        Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU ||
            ContextCompat.checkSelfPermission(
                context,
                android.Manifest.permission.POST_NOTIFICATIONS,
            ) == android.content.pm.PackageManager.PERMISSION_GRANTED

    const val EXTRA_FOCUS_ALERT = "focusAlert"
}
