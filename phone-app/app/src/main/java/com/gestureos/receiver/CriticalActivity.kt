package com.gestureos.receiver

import android.app.KeyguardManager
import android.content.Intent
import android.os.Build
import android.os.Bundle
import android.view.WindowManager
import androidx.appcompat.app.AppCompatActivity
import androidx.core.content.ContextCompat
import com.gestureos.receiver.databinding.ActivityCriticalBinding

/**
 * What an emergency looks like on a locked phone.
 *
 * Launched as a full-screen intent, so it behaves like an incoming call: the
 * screen comes on, this appears over the lock screen, and there is exactly one
 * thing to do about it. If the alert is answered or withdrawn from anywhere
 * else, this closes itself — a screen still shouting about a handled emergency
 * is how people learn to ignore the alarm.
 */
class CriticalActivity : AppCompatActivity() {

    private lateinit var b: ActivityCriticalBinding
    private lateinit var prefs: Prefs
    private var alertId: String? = null

    private val onChanged: () -> Unit = {
        val current = alertId?.let(AlertStore::find)
        if (current == null || !current.isOpen) finish() else bind(current)
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        prefs = Prefs(this)
        AlertStore.attach(prefs)
        showOverLockScreen()

        b = ActivityCriticalBinding.inflate(layoutInflater)
        setContentView(b.root)

        alertId = intent.getStringExtra(Notifications.EXTRA_FOCUS_ALERT)
        val alert = alertId?.let(AlertStore::find)
        if (alert == null) {
            openList()
            return
        }
        bind(alert)

        b.ack.setOnClickListener {
            val by = prefs.label.ifBlank { Build.MODEL ?: "staff" }
            AlertStore.ack(alert.id, System.currentTimeMillis(), by)
            Station.ack(this, alert.id)
            Notifications.clear(this, alert.id)
            finish()
        }

        b.openApp.setOnClickListener { openList() }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        alertId = intent.getStringExtra(Notifications.EXTRA_FOCUS_ALERT)
        alertId?.let(AlertStore::find)?.let(::bind)
    }

    override fun onStart() {
        super.onStart()
        AlertStore.observe(onChanged)
    }

    override fun onStop() {
        AlertStore.unobserve(onChanged)
        super.onStop()
    }

    private fun bind(alert: Alert) {
        b.glyph.text = alert.icon.ifBlank { "🚨" }
        b.title.text = alert.title

        // The kicker carries what the title cannot: when this started. Someone
        // woken by it needs to know whether it has been going for four seconds
        // or four minutes, and repeating the word EMERGENCY above the word
        // EMERGENCY tells them nothing at all.
        b.kicker.text = getString(
            R.string.critical_raised,
            android.text.format.DateFormat.getTimeFormat(this).format(java.util.Date(alert.sentAt)),
        )
        b.detail.text = alert.detail
        val who = alert.patient
        b.who.text = who
        b.who.visibility = if (who.isBlank()) android.view.View.GONE else android.view.View.VISIBLE
    }

    private fun openList() {
        startActivity(
            Intent(this, NurseActivity::class.java)
                .setFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP),
        )
        finish()
    }

    private fun showOverLockScreen() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O_MR1) {
            setShowWhenLocked(true)
            setTurnScreenOn(true)
            ContextCompat.getSystemService(this, KeyguardManager::class.java)
                ?.requestDismissKeyguard(this, null)
        } else {
            @Suppress("DEPRECATION")
            window.addFlags(
                WindowManager.LayoutParams.FLAG_SHOW_WHEN_LOCKED or
                    WindowManager.LayoutParams.FLAG_TURN_SCREEN_ON or
                    WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON,
            )
        }
        window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
    }
}
