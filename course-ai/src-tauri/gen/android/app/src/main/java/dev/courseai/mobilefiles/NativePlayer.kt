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
import androidx.lifecycle.DefaultLifecycleObserver
import androidx.lifecycle.LifecycleOwner
import androidx.media3.common.AudioAttributes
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
      try {
        val dialog = Dialog(activity, android.R.style.Theme_Material_NoActionBar)
        val view = PlayerView(activity)
        val player = ExoPlayer.Builder(activity).build()
        pending = player
        var failed = false
        var watched = 0L
        var since: Long? = null
        val observer = object : DefaultLifecycleObserver {
          override fun onStop(owner: LifecycleOwner) { player.pause() }
        }
        dialog.setOnDismissListener {
          active = null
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
          })
        }
        val content = FrameLayout(activity)
        content.addView(view, MATCH_PARENT, MATCH_PARENT)
        content.addView(Button(activity).apply {
          text = "返回课程"
          setOnClickListener { dialog.dismiss() }
        }, FrameLayout.LayoutParams(-2, -2, Gravity.TOP or Gravity.START))
        dialog.setContentView(content)
        dialog.show()
        active = dialog
        owner.lifecycle.addObserver(observer)
        view.player = player
        player.addListener(object : Player.Listener {
          override fun onIsPlayingChanged(isPlaying: Boolean) {
            val now = SystemClock.elapsedRealtime()
            since?.let { watched += now - it }
            since = if (isPlaying) now else null
            if (isPlaying) dialog.window?.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
            else dialog.window?.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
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
        player.setPlaybackSpeed(args.speed.toFloat().coerceIn(0.25f, 4f))
        player.prepare()
        player.play()
      } catch (error: Exception) {
        if (active != null) {
          active?.setOnDismissListener(null)
          close()
          active = null
        }
        pending?.release()
        invoke.reject("Native playback unavailable")
      }
    }
  }
}
