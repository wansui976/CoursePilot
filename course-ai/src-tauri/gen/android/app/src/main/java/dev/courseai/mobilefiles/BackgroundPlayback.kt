package dev.courseai.mobilefiles

import android.app.Activity
import android.content.Context
import android.content.Intent
import android.os.Handler
import android.os.Looper
import android.util.Log
import android.view.View
import android.webkit.WebView
import android.widget.FrameLayout
import androidx.core.content.ContextCompat
import java.lang.ref.WeakReference

/**
 * 后台播放（设置 → 学习 → 播放「后台播放」）：切到别的 App、熄屏时视频的声音接着放。
 *
 * WebView 自己会在两处把视频停掉：wry 的 Activity 在 onPause 里调 `webView.onPause()`，
 * App 退到后台时窗口变成不可见、WebView 跟着把页面标成隐藏。两处都会让 Chromium 停掉
 * 带画面的视频。开着后台播放、又正在放的时候：
 *  - Activity 暂停后马上把 WebView 恢复（[onActivityPaused]）；
 *  - WebView 外面包一层 [PlaybackFrame]，窗口不可见时照样告诉 WebView「看得见」；
 *  - 起一个 mediaPlayback 前台服务（[BackgroundPlaybackService]）：通知栏 / 锁屏上一条
 *    带播放暂停的媒体通知，进程不会被当成后台挂起或杀掉。
 *
 * 在后台暂停了服务先留着（通知栏还能接着放），10 分钟没再放就收掉；回到前台时暂停着就收掉。
 * 前端只报「开没开、在不在放、标题」（`setBackgroundPlayback`），什么时候起停服务、
 * 什么时候放行 WebView 都在这里定。
 */
object BackgroundPlayback {
  private const val TAG = "BackgroundPlayback"
  /** 在后台暂停多久就不再撑着（收掉通知、让 WebView 照常隐藏）。 */
  private const val PAUSED_LINGER_MS = 10 * 60 * 1000L

  data class State(val title: String, val playing: Boolean)

  private val main = Handler(Looper.getMainLooper())
  private var state: State? = null
  private var webView = WeakReference<WebView>(null)
  private var frame = WeakReference<PlaybackFrame>(null)
  private var activityPaused = false
  private var inBackground = false
  private var serviceRunning = false
  // 每起一次服务加一：停了又马上起时，旧那个的 onDestroy 不该把新的记成停了。
  private var serviceGeneration = 0
  private var appContext: Context? = null

  /** 通知栏 / 锁屏 / 耳机按键的「播放」「暂停」交给前端（插件转成事件）。 */
  private var nativeAction: ((String) -> Unit)? = null

  fun setNativeController(controller: ((String) -> Unit)?) {
    nativeAction = controller
    state = null
    apply()
  }

  fun updateNative(next: State?) {
    if (nativeAction == null) return
    state = next
    apply()
  }

  var onAction: ((String) -> Unit)? = null

  /** 正在撑着 WebView 不被隐藏（服务开着）。 */
  val keepAwake: Boolean
    get() = serviceRunning && nativeAction == null

  /** wry 用 `setContentView(webView)` 挂上 WebView：在它外面包一层。 */
  fun wrap(activity: Activity, view: WebView): View {
    appContext = activity.applicationContext
    webView = WeakReference(view)
    val wrapper = PlaybackFrame(activity)
    wrapper.addView(view, FrameLayout.LayoutParams(FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT))
    frame = WeakReference(wrapper)
    return wrapper
  }

  fun onActivityPaused() {
    activityPaused = true
    syncWebView()
  }

  fun onActivityResumed() {
    activityPaused = false
  }

  fun onActivityStarted() {
    inBackground = false
    main.removeCallbacks(lingerTimeout)
    apply()
  }

  fun onActivityStopped() {
    inBackground = true
    apply()
  }

  /** 页面被关掉（划掉任务、Activity 销毁）：不再撑着，服务一起收掉。 */
  fun onActivityDestroyed() {
    state = null
    apply()
  }

  /** 前端报的状态：null 是没开后台播放，或者没有在放的视频。 */
  fun update(activity: Activity, next: State?) {
    appContext = activity.applicationContext
    if (nativeAction != null) return
    state = next
    apply()
  }

  internal fun generation(): Int = serviceGeneration

  /** 服务停了（系统收掉、起不来、用户划掉通知）。 */
  internal fun onServiceStopped(generation: Int) {
    if (generation != serviceGeneration || !serviceRunning) return
    serviceRunning = false
    main.removeCallbacks(lingerTimeout)
    syncWebView()
  }

  internal fun current(): State? = state

  internal fun dispatchAction(action: String) {
    try {
      (nativeAction ?: onAction)?.invoke(action)
    } catch (error: Exception) {
      Log.w(TAG, "dispatch $action failed", error)
    }
  }

  private val lingerTimeout = Runnable {
    val now = state
    if (inBackground && (now == null || !now.playing)) stopService()
  }

  private fun apply() {
    val now = state
    val context = appContext ?: return
    // 在放就要服务；后台暂停着、服务还开着就先留着（通知栏能接着放）；别的情况都收掉。
    val want = now != null && (now.playing || (inBackground && serviceRunning))
    if (!want) {
      stopService()
      return
    }
    if (now!!.playing) {
      main.removeCallbacks(lingerTimeout)
    } else {
      main.removeCallbacks(lingerTimeout)
      main.postDelayed(lingerTimeout, PAUSED_LINGER_MS)
    }
    if (serviceRunning) {
      BackgroundPlaybackService.refresh()
    } else if (!inBackground) {
      // Android 12 起不许从后台起前台服务：只在前台开始放的时候起。
      try {
        serviceGeneration += 1
        ContextCompat.startForegroundService(context, Intent(context, BackgroundPlaybackService::class.java))
        serviceRunning = true
      } catch (error: Exception) {
        Log.w(TAG, "start playback service failed", error)
      }
    }
    syncWebView()
  }

  private fun stopService() {
    main.removeCallbacks(lingerTimeout)
    val context = appContext
    if (serviceRunning && context != null) {
      context.stopService(Intent(context, BackgroundPlaybackService::class.java))
    }
    serviceRunning = false
    syncWebView()
  }

  // 撑着时：WebView 一直当自己看得见、没被暂停；不撑时还原成系统给的样子（wry 的 onPause、真实的窗口可见性）。
  private fun syncWebView() {
    frame.get()?.refresh()
    val view = webView.get() ?: return
    if (!activityPaused) return
    if (keepAwake) view.onResume() else view.onPause()
  }

  /** 包在 WebView 外面的一层：撑着时把「窗口不可见」换成「看得见」再往下传。 */
  class PlaybackFrame(context: Context) : FrameLayout(context) {
    private var realVisibility = View.VISIBLE

    override fun dispatchWindowVisibilityChanged(visibility: Int) {
      realVisibility = visibility
      super.dispatchWindowVisibilityChanged(effective())
    }

    fun refresh() {
      if (isAttachedToWindow) super.dispatchWindowVisibilityChanged(effective())
    }

    private fun effective(): Int = if (keepAwake) View.VISIBLE else realVisibility
  }
}
