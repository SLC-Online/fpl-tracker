package com.edbeesley.fplsorted

import android.annotation.SuppressLint
import android.content.Intent
import android.graphics.Color
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import android.os.Bundle
import android.webkit.JavascriptInterface
import android.webkit.ServiceWorkerClient
import android.webkit.ServiceWorkerController
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.activity.ComponentActivity
import androidx.activity.OnBackPressedCallback
import java.io.File

/**
 * FPL Sorted's My Team and solver as an Android app that works offline.
 *
 * The page is the live site's own My Team page, so it always matches the site. OfflineStore keeps
 * what it needs (site code, projections, prices, fixtures, rules, squads, shirts) in the app's
 * private files, and serves those copies when there's no connection.
 */
class MainActivity : ComponentActivity() {
    private lateinit var web: WebView
    private lateinit var store: OfflineStore
    private var netCallback: ConnectivityManager.NetworkCallback? = null

    /** What the page can ask the app (window.FplNative). */
    inner class Bridge {
        @JavascriptInterface fun storedMb(): Double = store.sizeMb()
        @JavascriptInterface fun version(): String = BuildConfig.VERSION_NAME
        @JavascriptInterface fun missing(pathsJson: String): Int {
            val a = org.json.JSONArray(pathsJson)
            return store.missing(List(a.length()) { a.getString(it) })
        }
    }

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        store = OfflineStore(File(filesDir, "offline"), SITE_HOST)
        WebView.setWebContentsDebuggingEnabled(BuildConfig.DEBUG)
        // Requests made by a service worker bypass the WebViewClient. Route them through the store too,
        // which refuses the site's own service worker (it would otherwise take over and keep its own,
        // separate copy). The store does that job here.
        ServiceWorkerController.getInstance().setServiceWorkerClient(object : ServiceWorkerClient() {
            override fun shouldInterceptRequest(request: WebResourceRequest): WebResourceResponse? = store.handle(request)
        })
        web = WebView(this)
        web.setBackgroundColor(Color.parseColor("#0c1221"))
        with(web.settings) {
            javaScriptEnabled = true
            domStorageEnabled = true          // saved teams, player rules (kept in the app's own data)
            databaseEnabled = true
            userAgentString = "$userAgentString FplSortedApp/${BuildConfig.VERSION_NAME}"
        }
        web.addJavascriptInterface(Bridge(), "FplNative")
        web.webViewClient = object : WebViewClient() {
            override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse? = store.handle(request)
            override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
                if (request.url.host == SITE_HOST) return false
                runCatching { startActivity(Intent(Intent.ACTION_VIEW, request.url)) }   // other sites open in the browser
                return true
            }
        }
        setContentView(web)

        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() { if (web.canGoBack()) web.goBack() else finish() }
        })
        watchNetwork()
        if (savedInstanceState != null) web.restoreState(savedInstanceState) else web.loadUrl("https://$SITE_HOST/my-team")
    }

    /** Tell the page when the connection comes and goes (navigator.onLine and its events). */
    private fun watchNetwork() {
        val cm = getSystemService(ConnectivityManager::class.java)
        fun online() = cm.getNetworkCapabilities(cm.activeNetwork)?.hasCapability(NetworkCapabilities.NET_CAPABILITY_VALIDATED) == true
        web.setNetworkAvailable(online())
        val cb = object : ConnectivityManager.NetworkCallback() {
            override fun onAvailable(network: Network) { runOnUiThread { web.setNetworkAvailable(true) } }
            override fun onCapabilitiesChanged(network: Network, caps: NetworkCapabilities) { val on = online(); runOnUiThread { web.setNetworkAvailable(on) } }
            override fun onLost(network: Network) { val on = online(); runOnUiThread { web.setNetworkAvailable(on) } }
        }
        cm.registerDefaultNetworkCallback(cb)
        netCallback = cb
    }

    override fun onSaveInstanceState(outState: Bundle) { super.onSaveInstanceState(outState); web.saveState(outState) }

    override fun onDestroy() {
        netCallback?.let { getSystemService(ConnectivityManager::class.java).unregisterNetworkCallback(it) }
        super.onDestroy()
    }

    companion object { const val SITE_HOST = "fpl-tracker-one.vercel.app" }
}
