package com.xiaoleng.tipsyisle

import android.os.Build
import android.os.Bundle
import android.os.SystemClock
import android.util.Log
import android.view.ViewGroup
import android.view.WindowManager
import android.webkit.WebView
import androidx.activity.enableEdgeToEdge
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat

class MainActivity : TauriActivity() {
    companion object {
        private const val CRASH_WINDOW_MS = 15_000L
        private const val MAX_RECOVERIES_IN_WINDOW = 2
        private var lastRecoveryAt = 0L
        private var recoveriesInWindow = 0
    }
    private var discoveryLock: android.net.wifi.WifiManager.MulticastLock? = null
    private var appWebView: WebView? = null
    private var fullscreenClient: FullscreenChromeClient? = null
    private var recoveringRenderer = false
    private var immersiveStatusBar = false
    private var customViewFullscreen = false
    private var foreground = false
    private var deferredGenerationPause = false
    private val pauseGenerationPage: () -> Unit = {
        if (!foreground && deferredGenerationPause) {
            deferredGenerationPause = false
            appWebView?.onPause()
        }
    }
    fun deferGenerationPause(): Boolean = (!foreground && GenerationService.keepsStoryPageActive()).also { deferredGenerationPause = it }
    private var needsForegroundFrame = false
    private val restoreForegroundFrame = Runnable {
        val webView = appWebView
        if (webView != null && foreground && hasWindowFocus() && needsForegroundFrame) {
            needsForegroundFrame = false
            // The activity's focus and IME insets can arrive after WebView.onResume().
            ViewCompat.requestApplyInsets(webView)
            webView.requestLayout()
            webView.postInvalidateOnAnimation()
        }
    }
    private fun scheduleForegroundFrame() {
        appWebView?.let { webView ->
            webView.removeCallbacks(restoreForegroundFrame)
            webView.postOnAnimation(restoreForegroundFrame)
        }
    }
    override fun onResume() {
        deferredGenerationPause = false
        super.onResume()
        foreground = true
        GenerationService.activityVisible(this, true)
        if (immersiveStatusBar || customViewFullscreen) applySystemBarVisibility()
        if (needsForegroundFrame && hasWindowFocus()) scheduleForegroundFrame()
        val wifi = applicationContext.getSystemService(android.content.Context.WIFI_SERVICE) as android.net.wifi.WifiManager
        discoveryLock = wifi.createMulticastLock("tipsy-lan-discovery").apply { setReferenceCounted(false); acquire() }
    }
    override fun onPause() {
        foreground = false
        GenerationService.activityVisible(this, false)
        needsForegroundFrame = true
        appWebView?.removeCallbacks(restoreForegroundFrame)
        discoveryLock?.let { if (it.isHeld) it.release() }
        discoveryLock = null
        super.onPause()
    }
    override fun onWindowFocusChanged(hasFocus: Boolean) {
        super.onWindowFocusChanged(hasFocus)
        if (hasFocus && (immersiveStatusBar || customViewFullscreen)) applySystemBarVisibility()
        if (hasFocus && foreground && needsForegroundFrame) scheduleForegroundFrame()
    }
    override fun onDestroy() {
        if (GenerationService.onStoryIdle === pauseGenerationPage) GenerationService.onStoryIdle = null
        fullscreenClient?.onHideCustomView()
        fullscreenClient = null
        appWebView?.removeCallbacks(restoreForegroundFrame)
        appWebView = null
        super.onDestroy()
    }
    override fun onCreate(savedInstanceState: Bundle?) {
        GenerationService.onStoryIdle = pauseGenerationPage
        enableEdgeToEdge()
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            window.attributes = window.attributes.apply {
                layoutInDisplayCutoutMode = WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_SHORT_EDGES
            }
        }
        super.onCreate(savedInstanceState)
    }
    override fun onWebViewCreate(webView: WebView) {
        super.onWebViewCreate(webView)
        appWebView = webView
        // Wry installs its WebViewClient and ChromeClient immediately after onWebViewCreate returns.
        webView.post {
            if (appWebView !== webView) return@post
            val currentViewClient = webView.webViewClient
            if (currentViewClient !is ResilientWebViewClient) {
                webView.webViewClient = ResilientWebViewClient(this, currentViewClient)
            }
            webView.webChromeClient?.let { client ->
                if (client !is FullscreenChromeClient) {
                    FullscreenChromeClient(this, client).also { fullscreenClient = it; webView.webChromeClient = it }
                }
            }
        }
        // Let WebView handle native text selection and the copy/paste action toolbar.
        webView.setOnLongClickListener(null)
        webView.isLongClickable = true
        // Resize the viewport around the IME and system bars instead of covering the composer.
        ViewCompat.setOnApplyWindowInsetsListener(webView) { view, insets ->
            val bars = insets.getInsets(WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout())
            val ime = insets.getInsets(WindowInsetsCompat.Type.ime())
            val params = view.layoutParams as? ViewGroup.MarginLayoutParams
            if (params != null) {
                val top = if (immersiveStatusBar && !customViewFullscreen) 0 else bars.top
                val bottom = maxOf(bars.bottom, if (insets.isVisible(WindowInsetsCompat.Type.ime())) ime.bottom else 0)
                if (params.leftMargin != bars.left || params.topMargin != top || params.rightMargin != bars.right || params.bottomMargin != bottom) {
                    params.setMargins(bars.left, top, bars.right, bottom)
                    view.layoutParams = params
                }
            }
            WindowInsetsCompat.CONSUMED
        }
        ViewCompat.requestApplyInsets(webView)
        if (immersiveStatusBar || customViewFullscreen) applySystemBarVisibility()
        if (foreground && needsForegroundFrame && hasWindowFocus()) scheduleForegroundFrame()
    }

    internal fun setImmersiveStatusBar(hidden: Boolean) {
        if (immersiveStatusBar == hidden) return
        immersiveStatusBar = hidden
        applySystemBarVisibility()
    }

    internal fun setCustomViewFullscreen(active: Boolean) {
        if (customViewFullscreen == active) return
        customViewFullscreen = active
        applySystemBarVisibility()
    }

    private fun applySystemBarVisibility() {
        val controller = WindowCompat.getInsetsController(window, window.decorView)
        when {
            customViewFullscreen -> {
                controller.systemBarsBehavior = WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
                controller.hide(WindowInsetsCompat.Type.systemBars())
            }
            immersiveStatusBar -> {
                controller.systemBarsBehavior = WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
                controller.hide(WindowInsetsCompat.Type.statusBars())
                controller.show(WindowInsetsCompat.Type.navigationBars())
            }
            else -> {
                controller.show(WindowInsetsCompat.Type.systemBars())
                controller.systemBarsBehavior = WindowInsetsControllerCompat.BEHAVIOR_DEFAULT
            }
        }
        appWebView?.let { ViewCompat.requestApplyInsets(it) }
    }

    internal fun recoverFromRenderProcessGone(crashed: WebView): Boolean {
        if (appWebView === crashed) {
            crashed.removeCallbacks(restoreForegroundFrame)
            appWebView = null
        }
        if (recoveringRenderer || isFinishing || isDestroyed) return true
        val now = SystemClock.elapsedRealtime()
        if (now - lastRecoveryAt > CRASH_WINDOW_MS) {
            recoveriesInWindow = 0
        }
        lastRecoveryAt = now
        recoveriesInWindow++
        if (recoveriesInWindow > MAX_RECOVERIES_IN_WINDOW) {
            Log.e("TipsyIsleWebView", "Render process crashed repeatedly; stopping automatic recreate loop")
            return false
        }
        recoveringRenderer = true
        window.decorView.post {
            if (!isFinishing && !isDestroyed) recreate()
        }
        return true
    }
}
