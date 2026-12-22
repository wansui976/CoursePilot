package dev.courseai.app

import android.app.Activity
import android.net.Uri
import android.os.Bundle
import android.view.View
import android.view.ViewGroup
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Button
import android.widget.FrameLayout
import android.widget.LinearLayout
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat

/** 内置页能停留的地方：视频页、播放器，以及登录（passport）——内置页的登录和应用里的扫码登录是两份。 */
internal fun allowedPage(uri: Uri) = uri.scheme == "https" &&
  uri.host in setOf("www.bilibili.com", "m.bilibili.com", "player.bilibili.com", "passport.bilibili.com") &&
  uri.userInfo == null && uri.port == -1

/** No Tauri bridge, file access or arbitrary deep links in this activity. */
class BiliActivity : Activity() {
  private lateinit var bar: LinearLayout
  private var page: WebView? = null
  /** 播放器请求的全屏画面（HTML5 全屏交给 WebChromeClient 的 custom view）。 */
  private var fullscreen: View? = null
  private var fullscreenDone: WebChromeClient.CustomViewCallback? = null
  private var backCallback: Any? = null
  override fun onCreate(state: Bundle?) {
    super.onCreate(state)
    val uri = intent.data
    if (uri == null || !allowedPage(uri)) { finish(); return }
    val root = LinearLayout(this).apply {
      orientation = LinearLayout.VERTICAL
      fitsSystemWindows = true
    }
    bar = LinearLayout(this)
    root.addView(bar)
    val web = WebView(this)
    page = web
    web.settings.apply {
      allowFileAccess = false
      allowContentAccess = false
      javaScriptEnabled = true
      domStorageEnabled = true
      mixedContentMode = android.webkit.WebSettings.MIXED_CONTENT_NEVER_ALLOW
    }
    web.webViewClient = object : WebViewClient() {
      override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean =
        request.isForMainFrame && !allowedPage(request.url)
    }
    web.webChromeClient = object : WebChromeClient() {
      override fun onShowCustomView(view: View, callback: WebChromeClient.CustomViewCallback) =
        enterFullscreen(view, callback)
      override fun onHideCustomView() = exitFullscreen()
    }
    fun action(label: String, run: () -> Unit) {
      bar.addView(Button(this).apply { text = label; setOnClickListener { run() } }, LinearLayout.LayoutParams(0, -2, 1f))
    }
    action("返回笔记") { finish() }
    if (android.os.Build.VERSION.SDK_INT >= 26 &&
      packageManager.hasSystemFeature(android.content.pm.PackageManager.FEATURE_PICTURE_IN_PICTURE)) {
      action("小窗") {
        val entered = runCatching {
          enterPictureInPictureMode(android.app.PictureInPictureParams.Builder().build())
        }.getOrDefault(false)
        if (!entered) android.widget.Toast.makeText(this, "请检查系统画中画权限", android.widget.Toast.LENGTH_SHORT).show()
      }
    }
    action("刷新") { web.reload() }
    action("外部打开") {
      runCatching { startActivity(android.content.Intent(android.content.Intent.ACTION_VIEW, uri)) }
    }
    root.addView(web, LinearLayout.LayoutParams(-1, 0, 1f))
    setContentView(root)
    web.loadUrl(uri.toString())
  }

  private fun enterFullscreen(view: View, callback: WebChromeClient.CustomViewCallback) {
    if (fullscreen != null) { callback.onCustomViewHidden(); return }
    fullscreen = view
    fullscreenDone = callback
    val layer = FrameLayout(this).apply {
      setBackgroundColor(android.graphics.Color.BLACK)
      addView(view, FrameLayout.LayoutParams(-1, -1))
    }
    (window.decorView as ViewGroup).addView(layer, FrameLayout.LayoutParams(-1, -1))
    WindowCompat.getInsetsController(window, window.decorView).apply {
      systemBarsBehavior = WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
      hide(WindowInsetsCompat.Type.systemBars())
    }
    watchBack(true)
  }

  private fun exitFullscreen() {
    val view = fullscreen ?: return
    val done = fullscreenDone
    fullscreen = null
    fullscreenDone = null
    (view.parent as? ViewGroup)?.let { layer ->
      layer.removeView(view)
      (layer.parent as? ViewGroup)?.removeView(layer)
    }
    WindowCompat.getInsetsController(window, window.decorView).show(WindowInsetsCompat.Type.systemBars())
    watchBack(false)
    done?.onCustomViewHidden()
  }

  /** 全屏时返回键先退出全屏。Android 16 起（targetSdk 36）返回键只走 OnBackInvokedCallback，之前走 onBackPressed。 */
  private fun watchBack(on: Boolean) {
    if (android.os.Build.VERSION.SDK_INT < 33) return
    val dispatcher = onBackInvokedDispatcher
    if (on && backCallback == null) {
      val callback = android.window.OnBackInvokedCallback { exitFullscreen() }
      dispatcher.registerOnBackInvokedCallback(android.window.OnBackInvokedDispatcher.PRIORITY_DEFAULT, callback)
      backCallback = callback
    } else if (!on) {
      (backCallback as? android.window.OnBackInvokedCallback)?.let { dispatcher.unregisterOnBackInvokedCallback(it) }
      backCallback = null
    }
  }

  @Deprecated("Android 13 起返回键走 OnBackInvokedCallback（见 watchBack）")
  @Suppress("DEPRECATION")
  override fun onBackPressed() {
    if (fullscreen != null) exitFullscreen() else super.onBackPressed()
  }

  override fun onPictureInPictureModeChanged(active: Boolean, config: android.content.res.Configuration) {
    super.onPictureInPictureModeChanged(active, config)
    bar.visibility = if (active) android.view.View.GONE else android.view.View.VISIBLE
    if (active) page?.onResume()
  }
  override fun onStop() { page?.onPause(); super.onStop() }
  override fun onStart() { super.onStart(); page?.onResume() }
  override fun onDestroy() {
    exitFullscreen()
    page?.let { (it.parent as? LinearLayout)?.removeView(it); it.destroy() }
    page = null
    super.onDestroy()
  }
}
