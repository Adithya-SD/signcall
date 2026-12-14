package com.gestureos.receiver

import android.Manifest
import android.app.AlertDialog
import android.app.NotificationManager
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Color
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.provider.Settings
import android.view.WindowManager
import android.webkit.PermissionRequest
import android.widget.FrameLayout
import androidx.activity.OnBackPressedCallback
import androidx.appcompat.app.AppCompatActivity
import androidx.core.app.ActivityCompat
import androidx.core.content.ContextCompat

/**
 * The window onto the station. It owns nothing that matters: the page and its
 * link live in [Station] for as long as the process does, so closing this
 * screen, rotating it or swiping it away does not drop a single road.
 *
 * What it adds is what needs a screen: Android's permission prompts (camera,
 * notifications, lock-screen takeover), pairing links, and keeping the screen
 * on while it is a bedside camera.
 */
class NurseActivity : AppCompatActivity(), Station.Host {

    private lateinit var root: FrameLayout
    private var pendingCamera: PermissionRequest? = null

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        root = FrameLayout(this).apply { setBackgroundColor(Color.BLACK) }
        setContentView(root)

        val link = pairingUrl(intent)
        val running = Station.alive
        Station.view(this) { link ?: startUrl() }
        // A live station keeps its page; only a scanned pairing replaces it.
        if (running && link != null) Station.load(link)
        Station.attach(this, root, this)
        handleExtras(intent)

        if (Build.VERSION.SDK_INT >= 33 &&
            ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED
        ) ActivityCompat.requestPermissions(this, arrayOf(Manifest.permission.POST_NOTIFICATIONS), REQ_NOTIFY)

        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                // Back leaves the screen, not the ward: the station keeps running.
                if (Station.canGoBack()) Station.goBack() else moveTaskToBack(true)
            }
        })
        if (Prefs(this).role == "patient") keepScreenOn(true)
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        pairingUrl(intent)?.let(Station::load)
        handleExtras(intent)
    }

    override fun onDestroy() {
        Station.detach(this)
        super.onDestroy()
    }

    /** Where to open when no link says otherwise: the ward we were on, or the entry screen. */
    private fun startUrl(): String {
        val prefs = Prefs(this)
        return when {
            prefs.ward.isBlank() -> "${Station.HOME}/index.html?source=app"
            prefs.role == "patient" -> "${Station.HOME}/patient.html?source=app"
            else -> "${Station.HOME}/nurse.html?source=app"
        }
    }

    /**
     * A pairing QR: `gestureos://pair?server=…&ward=…`, or the plain
     * `http://<ward computer>/nurse.html?ward=…` one any phone camera opens.
     * Either hands the ward code and the computer's address to the bundled page.
     */
    private fun pairingUrl(intent: Intent?): String? {
        val uri = intent?.data ?: return null
        val ward = uri.getQueryParameter("ward")?.takeIf { it.isNotBlank() } ?: return null
        val server = uri.getQueryParameter("server")?.takeIf { it.isNotBlank() }
            ?: if (uri.scheme == "http" || uri.scheme == "https") "${uri.scheme}://${uri.authority}" else null
        if (server != null) Prefs(this).server = server
        return Uri.parse("${Station.HOME}/nurse.html").buildUpon()
            .appendQueryParameter("source", "app")
            .appendQueryParameter("ward", ward)
            .apply { if (server != null) appendQueryParameter("server", server) }
            .build().toString()
    }

    private fun handleExtras(intent: Intent?) {
        intent?.getStringExtra(Notifications.EXTRA_FOCUS_ALERT)?.let { Notifications.clear(this, it) }
    }

    /* ------------------------------ Station.Host ------------------------------ */

    /**
     * The bedside page asking for the camera. Android's permission comes first;
     * granting the page's while Android still says no hands it a dead stream.
     */
    override fun requestCamera(request: PermissionRequest) {
        if (ContextCompat.checkSelfPermission(this, Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED) {
            request.grant(arrayOf(PermissionRequest.RESOURCE_VIDEO_CAPTURE))
        } else {
            pendingCamera?.deny()
            pendingCamera = request
            ActivityCompat.requestPermissions(this, arrayOf(Manifest.permission.CAMERA), REQ_CAMERA)
        }
    }

    override fun joined(role: String) {
        keepScreenOn(role == "patient")
        if (role == "nurse") offerFullScreen()
    }

    override fun onRequestPermissionsResult(code: Int, perms: Array<out String>, results: IntArray) {
        super.onRequestPermissionsResult(code, perms, results)
        if (code != REQ_CAMERA) return
        val req = pendingCamera ?: return
        pendingCamera = null
        if (results.firstOrNull() == PackageManager.PERMISSION_GRANTED) {
            req.grant(arrayOf(PermissionRequest.RESOURCE_VIDEO_CAPTURE))
        } else {
            req.deny()
        }
    }

    private fun keepScreenOn(on: Boolean) {
        if (on) window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        else window.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
    }

    /**
     * From Android 14, taking over the lock screen needs a switch flipped by
     * hand, and without it an emergency is just a notification in the shade.
     */
    private fun offerFullScreen() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.UPSIDE_DOWN_CAKE) return
        val nm = getSystemService(NotificationManager::class.java) ?: return
        if (nm.canUseFullScreenIntent() || offered) return
        offered = true
        AlertDialog.Builder(this)
            .setTitle("Let emergencies wake the screen")
            .setMessage("An emergency should take over a locked screen the way a phone call does. Android needs that switched on by hand.")
            .setNegativeButton(R.string.action_not_now, null)
            .setPositiveButton(R.string.action_ok) { _, _ ->
                runCatching {
                    startActivity(Intent(Settings.ACTION_MANAGE_APP_USE_FULL_SCREEN_INTENT, Uri.parse("package:$packageName")))
                }
            }
            .show()
    }

    private companion object {
        const val REQ_NOTIFY = 1
        const val REQ_CAMERA = 2
        var offered = false
    }
}
