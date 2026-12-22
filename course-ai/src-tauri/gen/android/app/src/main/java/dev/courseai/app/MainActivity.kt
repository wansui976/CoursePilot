package dev.courseai.app

import android.os.Bundle
import android.view.View
import android.webkit.WebView
import androidx.activity.enableEdgeToEdge
import dev.courseai.mobilefiles.BackgroundPlayback

class MainActivity : TauriActivity() {
  override fun onCreate(savedInstanceState: Bundle?) {
    enableEdgeToEdge()
    super.onCreate(savedInstanceState)
    window.decorView.post { installStudyShortcuts(this) }
  }

  // 后台播放（见 BackgroundPlayback）：wry 把 WebView 直接设成内容视图，在它外面包一层，
  // 开着后台播放、又正在放时，窗口不可见也照样告诉 WebView「看得见」，视频不被停掉。
  override fun setContentView(view: View?) {
    if (view is WebView) {
      super.setContentView(BackgroundPlayback.wrap(this, view))
    } else {
      super.setContentView(view)
    }
  }

  override fun onStart() {
    super.onStart()
    BackgroundPlayback.onActivityStarted()
  }

  // wry 在 onPause 里调 webView.onPause()；开着后台播放、又正在放时紧接着把它恢复。
  override fun onPause() {
    super.onPause()
    BackgroundPlayback.onActivityPaused()
  }

  override fun onResume() {
    BackgroundPlayback.onActivityResumed()
    super.onResume()
  }

  override fun onStop() {
    super.onStop()
    BackgroundPlayback.onActivityStopped()
  }

  override fun onDestroy() {
    BackgroundPlayback.onActivityDestroyed()
    super.onDestroy()
  }
}
