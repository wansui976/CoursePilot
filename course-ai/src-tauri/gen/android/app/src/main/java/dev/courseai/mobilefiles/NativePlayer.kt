package dev.courseai.mobilefiles

import android.app.Activity
import android.app.Dialog
import android.net.Uri
import android.os.SystemClock
import android.view.Gravity
import android.view.ViewGroup.LayoutParams.MATCH_PARENT
import android.view.WindowManager
import android.widget.Button
import android.widget.FrameLayout
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import androidx.lifecycle.DefaultLifecycleObserver
import androidx.lifecycle.LifecycleOwner
import androidx.media3.common.AudioAttributes
import androidx.media3.common.C
import androidx.media3.common.MediaItem
import androidx.media3.common.PlaybackException
import androidx.media3.common.Player
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.ui.PlayerView
import app.tauri.annotation.InvokeArg
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSObject

@InvokeArg
class NativeArgs {
  var url = ""
  var position = 0L
  var speed = 1.0
  var volume = 1.0
  var title = ""
  var listen = false
  var background = false
}

/** Only play a registered local stream. The WebView remains the owner of course state. */
class NativePlayer(private val activity: Activity) {
  private var active: Dialog? = null

  fun close() { active?.dismiss() }

  fun open(invoke: Invoke) {
    val args = invoke.parseArgs(NativeArgs::class.java)
    val uri = Uri.parse(args.url)
    if (uri.scheme != "http" || uri.host != "127.0.0.1" || uri.port <= 0 ||
        uri.path?.startsWith("/m/") != true) {
      invoke.reject("Unsupported media source")
      return
    }
    activity.runOnUiThread {
      if (active != null || activity.isFinishing || activity.isDestroyed) {
        invoke.reject("Player unavailable")
        return@runOnUiThread
      }
      val owner = activity as LifecycleOwner
      var pending: ExoPlayer? = null
      var failed = false
      try {
        val dialog = Dialog(activity, android.R.style.Theme_Material_NoActionBar)
        val view = PlayerView(activity)
        val player = ExoPlayer.Builder(activity).build()
        pending = player
        var listen = args.listen
        fun updatePlayback() {
          if (active !== dialog) return
          BackgroundPlayback.updateNative(
            if (listen || args.background) BackgroundPlayback.State(args.title, player.playWhenReady) else null
          )
          if (player.isPlaying && !listen) dialog.window?.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
          else dialog.window?.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        }
        val mode = Button(activity)
        fun setListening(enabled: Boolean) {
          listen = enabled
          mode.text = if (listen) "恢复画面" else "纯听课"
          player.trackSelectionParameters = player.trackSelectionParameters.buildUpon()
            .setTrackTypeDisabled(C.TRACK_TYPE_VIDEO, listen).build()
          view.controllerShowTimeoutMs = if (listen) 0 else 5000
          if (listen) view.showController()
          updatePlayback()
        }
        var watched = 0L
        var since: Long? = null
        val observer = object : DefaultLifecycleObserver {
          override fun onStop(owner: LifecycleOwner) {
            if (!listen && !args.background) player.pause()
          }
        }
        dialog.setOnDismissListener {
          active = null
          BackgroundPlayback.setNativeController(null)
          owner.lifecycle.removeObserver(observer)
          val position = player.currentPosition
          since?.let { watched += SystemClock.elapsedRealtime() - it }
          since = null
          view.player = null
          player.release()
          invoke.resolve(JSObject().apply {
            put("position", position)
            put("watched", watched)
            put("failed", failed)
            put("listen", listen)
          })
        }
        val content = FrameLayout(activity)
        ViewCompat.setOnApplyWindowInsetsListener(content) { root, insets ->
          val safe = insets.getInsets(WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout())
          root.setPadding(safe.left, safe.top, safe.right, safe.bottom)
          insets
        }
        content.addView(view, MATCH_PARENT, MATCH_PARENT)
        content.addView(Button(activity).apply {
          text = "返回课程"
          setOnClickListener { dialog.dismiss() }
        }, FrameLayout.LayoutParams(-2, -2, Gravity.TOP or Gravity.START))
        mode.setOnClickListener { setListening(!listen) }
        content.addView(mode, FrameLayout.LayoutParams(-2, -2, Gravity.TOP or Gravity.END))
        dialog.setContentView(content)
        dialog.show()
        active = dialog
        BackgroundPlayback.setNativeController { action ->
          if (action == "play") player.play() else player.pause()
        }
        owner.lifecycle.addObserver(observer)
        view.player = player
        player.addListener(object : Player.Listener {
          override fun onIsPlayingChanged(isPlaying: Boolean) {
            val now = SystemClock.elapsedRealtime()
            since?.let { watched += now - it }
            since = if (isPlaying) now else null
            updatePlayback()
          }
          override fun onPlayWhenReadyChanged(playWhenReady: Boolean, reason: Int) {
            updatePlayback()
          }
          override fun onPlayerError(error: PlaybackException) {
            failed = true
            dialog.dismiss()
          }
          override fun onPlaybackStateChanged(state: Int) {
            if (state == Player.STATE_ENDED) dialog.dismiss()
          }
        })
        player.setAudioAttributes(AudioAttributes.DEFAULT, true)
        player.setHandleAudioBecomingNoisy(true)
        player.setMediaItem(MediaItem.fromUri(uri), args.position.coerceAtLeast(0))
        player.volume = args.volume.toFloat().coerceIn(0f, 1f)
        player.setPlaybackSpeed(args.speed.toFloat().coerceIn(0.25f, 4f))
        setListening(listen)
        player.prepare()
        player.play()
      } catch (error: Exception) {
        if (active != null) {
          failed = true
          close()
          return@runOnUiThread
        }
        pending?.release()
        invoke.reject("Native playback unavailable")
      }
    }
  }
}
