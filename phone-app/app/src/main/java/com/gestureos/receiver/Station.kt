package com.gestureos.receiver

import android.annotation.SuppressLint
import android.content.Context
import android.content.MutableContextWrapper
import android.graphics.Color
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import android.os.Handler
import android.os.Looper
import android.util.Log
import android.view.ViewGroup
import android.webkit.ConsoleMessage
import android.webkit.JavascriptInterface
import android.webkit.PermissionRequest
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.webkit.WebViewAssetLoader
import org.json.JSONArray
import org.json.JSONObject

/**
 * The ward link, owned by the process rather than by a screen.
 *
 * The link is the web page: the roads, the encryption, the receipts all live in
 * JavaScript. It used to live in the activity's WebView, so swiping the app
 * away killed the link while the "connected" notification stayed up: a phone
 * that looked on duty and paged nobody. Now one WebView belongs to the
 * process, kept alive by [ShellService]. The activity borrows it to show it
 * and hands it back; the page never reloads and never drops a road.
 *
 * It is built on a [MutableContextWrapper] so it can point at the activity
 * while shown (dialogs, pickers) and at the application otherwise (no leak).
 *
 * What the page cannot do for itself is here too: find the ward computer by
 * UDP ([Discovery]), notice the network change the moment Android does, and
 * post real notifications.
 */
@SuppressLint("StaticFieldLeak")
object Station {
    const val ASSET_HOST = "appassets.androidplatform.net"
    const val HOME = "https://$ASSET_HOST"
    private const val TAG = "GestureOSPage"

    /** The screen that shows the page and answers its camera requests. */
    interface Host {
        fun requestCamera(request: PermissionRequest)
        fun joined(role: String)
    }

    private val main = Handler(Looper.getMainLooper())
    private var web: WebView? = null
    private var wrapper: MutableContextWrapper? = null
    private var app: Context? = null
    private var pageReady = false
    private var host: Host? = null
    private var watching = false
    private val pendingAcks = ArrayDeque<String>()

    val alive: Boolean get() = web != null

    /** The page's WebView, made (and loaded with [start]) if there is none. */
    fun view(context: Context, start: () -> String): WebView {
        web?.let { return it }
        val appContext = context.applicationContext
        app = appContext
        val wrap = MutableContextWrapper(appContext)
        wrapper = wrap
        val created = build(wrap, appContext)
        web = created
        watchNetwork(appContext)
        load(start())
        seek()
        return created
    }

    /** For the boot service: bring the link back with nothing on screen. */
    fun ensure(context: Context) {
        if (web != null) return
        val prefs = Prefs(context)
        if (prefs.ward.isBlank()) return
        view(context) { "$HOME/${if (prefs.role == "patient") "patient" else "nurse"}.html?source=app" }
    }

    fun load(url: String) {
        pageReady = false
        web?.loadUrl(url)
    }

    fun attach(activity: android.app.Activity, into: ViewGroup, h: Host) {
        val w = web ?: return
        wrapper?.baseContext = activity
        (w.parent as? ViewGroup)?.removeView(w)
        into.addView(w, ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT)
        host = h
    }

    /** The screen is going: the page stays, pointed back at the application. */
    fun detach(h: Host) {
        if (host !== h) return
        host = null
        val w = web ?: return
        (w.parent as? ViewGroup)?.removeView(w)
        app?.let { wrapper?.baseContext = it }
    }

    fun canGoBack() = web?.canGoBack() == true
    fun goBack() { web?.goBack() }

    /** "I'm on my way" from a notification or the lock screen. */
    fun ack(context: Context, id: String) {
        if (id.isBlank()) return
        if (!pendingAcks.contains(id)) pendingAcks.addLast(id)
        ensure(context)
        ShellService.start(context)
        flushAcks()
    }

    private fun flushAcks() {
        val w = web ?: return
        if (!pageReady) return
        while (pendingAcks.isNotEmpty()) {
            val id = JSONObject.quote(pendingAcks.removeFirst())
            w.evaluateJavascript("window.__gestureosAck && window.__gestureosAck($id)", null)
        }
    }

    /** Leaving the ward: the link, its service and its notifications all go. */
    fun shutdown(context: Context) {
        val prefs = Prefs(context)
        prefs.ward = ""
        prefs.role = ""
        Notifications.clearAll(context)
        ShellService.stop(context)
    }

    private fun js(code: String) = main.post { web?.evaluateJavascript(code, null) }

    /* ------------------------------ finding ------------------------------ */

    /** Look for the ward computer; hand any answer to the page's Wi-Fi road. */
    private fun seek() {
        val ctx = app ?: return
        Discovery.findAsync { origin ->
            if (origin.isNullOrBlank()) return@findAsync
            Prefs(ctx).server = origin
            js("window.gestureos && window.gestureos.serverFound(${JSONObject.quote(origin)})")
        }
    }

    /**
     * Android knows about a network change before any socket does. Telling the
     * page at once makes every road redial now instead of after a timeout:
     * walking off the Wi-Fi moves alerts onto mobile data in a second or two.
     */
    private fun watchNetwork(ctx: Context) {
        if (watching || android.os.Build.VERSION.SDK_INT < 24) return
        val cm = ctx.getSystemService(ConnectivityManager::class.java) ?: return
        val changed = Runnable {
            js("window.gestureos && window.gestureos.networkChanged()")
            seek()
        }
        val debounce = { main.removeCallbacks(changed); main.postDelayed(changed, 400) }
        runCatching {
            cm.registerDefaultNetworkCallback(object : ConnectivityManager.NetworkCallback() {
                override fun onAvailable(network: Network) { debounce() }
                override fun onLost(network: Network) { debounce() }
                override fun onCapabilitiesChanged(network: Network, caps: NetworkCapabilities) {
                    if (caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_VALIDATED)) debounce()
                }
            })
            watching = true
        }
    }

    /* ------------------------------ the page ------------------------------ */

    @SuppressLint("SetJavaScriptEnabled")
    private fun build(context: Context, appContext: Context): WebView {
        // The pages ship inside the APK and are served from an https origin,
        // so they get a secure context (localStorage, getUserMedia) and the
        // broker sees a real origin rather than a null one.
        val assets = WebViewAssetLoader.Builder()
            .setDomain(ASSET_HOST)
            .addPathHandler("/", TypedAssets(appContext))
            .build()
        return WebView(context).apply {
            setBackgroundColor(Color.BLACK)
            settings.javaScriptEnabled = true
            settings.domStorageEnabled = true
            settings.mediaPlaybackRequiresUserGesture = false
            // The ward computer is plain http on a private address (no
            // certificate exists for 10.x.x.x) and the USB road is
            // ws://127.0.0.1, so a secure page must be allowed to open them.
            settings.mixedContentMode = WebSettings.MIXED_CONTENT_ALWAYS_ALLOW
            addJavascriptInterface(Bridge(appContext), "GestureOSAndroid")
            webChromeClient = object : WebChromeClient() {
                override fun onConsoleMessage(m: ConsoleMessage): Boolean {
                    Log.i(TAG, "${m.messageLevel()} ${m.message()} @${m.sourceId()?.substringAfterLast('/')}:${m.lineNumber()}")
                    return true
                }

                override fun onPermissionRequest(request: PermissionRequest) {
                    val camera = request.resources.contains(PermissionRequest.RESOURCE_VIDEO_CAPTURE)
                    val h = host
                    if (!camera || h == null) { request.deny(); return }
                    main.post { h.requestCamera(request) }
                }
            }
            webViewClient = object : WebViewClient() {
                override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse? =
                    assets.shouldInterceptRequest(request.url)

                override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
                    if (request.url.host == ASSET_HOST) return false
                    runCatching {
                        view.context.startActivity(
                            android.content.Intent(android.content.Intent.ACTION_VIEW, request.url)
                                .addFlags(android.content.Intent.FLAG_ACTIVITY_NEW_TASK),
                        )
                    }
                    return true
                }

                override fun onPageFinished(view: WebView, url: String) {
                    pageReady = true
                    flushAcks()
                }

                override fun onRenderProcessGone(view: WebView, detail: android.webkit.RenderProcessGoneDetail): Boolean {
                    // The renderer crashed or was killed for memory. A dead
                    // WebView is useless; build a fresh one on the same page.
                    Log.w(TAG, "renderer gone, rebuilding the station")
                    val url = view.url ?: "$HOME/index.html?source=app"
                    (view.parent as? ViewGroup)?.removeView(view)
                    view.destroy()
                    web = null
                    pageReady = false
                    main.post { Station.view(appContext) { url } }
                    return true
                }
            }
        }
    }

    /** What the page may ask of the phone. Runs on the WebView's bridge thread. */
    private class Bridge(private val ctx: Context) {
        @JavascriptInterface
        fun flavour(): String = BuildConfig.FLAVOR

        /** Every address a ward computer has been seen at, best first. */
        @JavascriptInterface
        fun servers(): String = JSONArray(listOf(Prefs(ctx).server).filter { it.isNotBlank() }).toString()

        @JavascriptInterface
        fun joined(ward: String, role: String) {
            val prefs = Prefs(ctx)
            prefs.ward = ward
            prefs.role = role
            main.post {
                ShellService.start(ctx)
                host?.joined(role)
            }
        }

        @JavascriptInterface
        fun alert(json: String) {
            val alert = Alert.fromPage(json) ?: return
            main.post {
                // The store first: the lock-screen alert and the notification
                // action both read it.
                AlertStore.upsert(alert)
                Notifications.post(ctx, alert)
            }
        }

        @JavascriptInterface
        fun clear(id: String) {
            if (id.isBlank()) return
            main.post {
                AlertStore.ack(id, System.currentTimeMillis(), Prefs(ctx).label.ifBlank { "staff" })
                Notifications.clear(ctx, id)
            }
        }

        @JavascriptInterface
        fun leave() {
            main.post { shutdown(ctx) }
        }
    }

    /**
     * Assets with the types a browser insists on. A module script served as
     * text/plain is refused outright, and wasm compiles fastest when it says
     * it is wasm; the stock handler guesses neither reliably.
     */
    private class TypedAssets(context: Context) : WebViewAssetLoader.PathHandler {
        private val inner = WebViewAssetLoader.AssetsPathHandler(context)
        override fun handle(path: String): WebResourceResponse? {
            val file = if (path.isEmpty() || path.endsWith("/")) "${path}index.html" else path
            val response = inner.handle(file) ?: return null
            val type = when (file.substringAfterLast('.', "").lowercase()) {
                "html" -> "text/html"
                "js", "mjs" -> "text/javascript"
                "css" -> "text/css"
                "json" -> "application/json"
                "webmanifest" -> "application/manifest+json"
                "svg" -> "image/svg+xml"
                "png" -> "image/png"
                "wasm" -> "application/wasm"
                "task" -> "application/octet-stream"
                else -> null
            }
            if (type != null) response.mimeType = type
            if (response.data == null) return null
            return response
        }
    }
}
