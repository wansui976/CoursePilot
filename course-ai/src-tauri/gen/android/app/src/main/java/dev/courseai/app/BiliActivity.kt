package dev.courseai.app

import android.app.Activity
import android.net.Uri
import android.os.Bundle
import android.webkit.WebResourceRequest
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Button
import android.widget.LinearLayout

internal fun allowedPage(uri: Uri) = uri.scheme == "https" &&
  uri.host in setOf("www.bilibili.com", "m.bilibili.com", "player.bilibili.com") &&
  uri.userInfo == null && uri.port == -1

/** No Tauri bridge, file access or arbitrary deep links in this activity. */
class BiliActivity : Activity() {
  private lateinit var bar: LinearLayout
  private var page: WebView? = null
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

  override fun onPictureInPictureModeChanged(active: Boolean, config: android.content.res.Configuration) {
    super.onPictureInPictureModeChanged(active, config)
    bar.visibility = if (active) android.view.View.GONE else android.view.View.VISIBLE
    if (active) page?.onResume()
  }
  override fun onStop() { page?.onPause(); super.onStop() }
  override fun onStart() { super.onStart(); page?.onResume() }
  override fun onDestroy() {
    page?.let { (it.parent as? LinearLayout)?.removeView(it); it.destroy() }
    page = null
    super.onDestroy()
  }
}
