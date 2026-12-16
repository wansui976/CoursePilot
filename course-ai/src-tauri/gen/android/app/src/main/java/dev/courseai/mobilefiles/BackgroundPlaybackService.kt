package dev.courseai.mobilefiles

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.graphics.drawable.Icon
import android.media.MediaMetadata
import android.media.session.MediaSession
import android.media.session.PlaybackState
import android.os.Build
import android.os.IBinder
import android.os.PowerManager
import android.util.Log

/**
 * 后台播放期间的 mediaPlayback 前台服务：通知栏 / 锁屏上一条媒体通知（标题、播放暂停），
 * 耳机线控和蓝牙按键也走这里的 MediaSession。按钮只是把「播放」「暂停」交给前端，
 * 真正放的还是 WebView 里的 `<video>`；什么时候起停由 [BackgroundPlayback] 定。
 */
class BackgroundPlaybackService : Service() {
  private var session: MediaSession? = null
  private var wakeLock: PowerManager.WakeLock? = null
  private var generation = 0

  override fun onBind(intent: Intent?): IBinder? = null

  override fun onCreate() {
    super.onCreate()
    generation = BackgroundPlayback.generation()
    instance = this
    session = MediaSession(this, "CoursePilot").apply {
      setCallback(object : MediaSession.Callback() {
        override fun onPlay() = BackgroundPlayback.dispatchAction(ACTION_PLAY_EVENT)
        override fun onPause() = BackgroundPlayback.dispatchAction(ACTION_PAUSE_EVENT)
        override fun onStop() = BackgroundPlayback.dispatchAction(ACTION_PAUSE_EVENT)
      })
      isActive = true
    }
  }

  override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
    when (intent?.action) {
      ACTION_PLAY -> BackgroundPlayback.dispatchAction(ACTION_PLAY_EVENT)
      ACTION_PAUSE -> BackgroundPlayback.dispatchAction(ACTION_PAUSE_EVENT)
      ACTION_DISMISS -> {
        // 用户在通知栏划掉了（只有暂停着才划得掉）：不再撑着。
        BackgroundPlayback.dispatchAction(ACTION_PAUSE_EVENT)
        stopSelf()
        return START_NOT_STICKY
      }
    }
    try {
      val notification = render()
      if (Build.VERSION.SDK_INT >= 29) {
        startForeground(NOTIFICATION_ID, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK)
      } else {
        startForeground(NOTIFICATION_ID, notification)
      }
    } catch (error: Exception) {
      // 起不来（后台限制、类型被拒……）：视频照旧，只是切走后会被系统停掉；绝不能因此崩掉 App。
      Log.w(TAG, "startForeground failed", error)
      stopSelf()
    }
    // 进程被杀后不用系统替我们重启：放的东西在 WebView 里，重启了也接不上。
    return START_NOT_STICKY
  }

  // 从最近任务里划掉：页面没了，不再撑着。
  override fun onTaskRemoved(rootIntent: Intent?) {
    stopSelf()
    super.onTaskRemoved(rootIntent)
  }

  override fun onDestroy() {
    if (instance === this) instance = null
    session?.run {
      isActive = false
      release()
    }
    session = null
    wakeLock?.let { if (it.isHeld) it.release() }
    wakeLock = null
    BackgroundPlayback.onServiceStopped(generation)
    super.onDestroy()
  }

  /** 按现在的状态重画通知、更新 MediaSession，返回通知（起服务时要用）。 */
  private fun render(): Notification {
    val state = BackgroundPlayback.current()
    val title = state?.title?.takeIf { it.isNotBlank() } ?: "CoursePilot"
    val playing = state?.playing == true
    updateWakeLock(playing)
    val media = session
    media?.setMetadata(
      MediaMetadata.Builder()
        .putString(MediaMetadata.METADATA_KEY_TITLE, title)
        .putString(MediaMetadata.METADATA_KEY_ARTIST, "CoursePilot")
        .build(),
    )
    media?.setPlaybackState(
      PlaybackState.Builder()
        .setActions(
          PlaybackState.ACTION_PLAY or PlaybackState.ACTION_PAUSE or
            PlaybackState.ACTION_PLAY_PAUSE or PlaybackState.ACTION_STOP,
        )
        .setState(
          if (playing) PlaybackState.STATE_PLAYING else PlaybackState.STATE_PAUSED,
          PlaybackState.PLAYBACK_POSITION_UNKNOWN,
          if (playing) 1f else 0f,
        )
        .build(),
    )

    val manager = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
    if (Build.VERSION.SDK_INT >= 26 && manager.getNotificationChannel(CHANNEL_ID) == null) {
      val channel = NotificationChannel(CHANNEL_ID, "后台播放", NotificationManager.IMPORTANCE_LOW)
      channel.description = "切到别的 App 或熄屏时接着放的视频"
      channel.setShowBadge(false)
      manager.createNotificationChannel(channel)
    }
    val builder = if (Build.VERSION.SDK_INT >= 26) {
      Notification.Builder(this, CHANNEL_ID)
    } else {
      @Suppress("DEPRECATION")
      Notification.Builder(this)
    }
    val launch = packageManager.getLaunchIntentForPackage(packageName)
    val open = launch?.let {
      PendingIntent.getActivity(this, 0, it, PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
    }
    val toggle = if (playing) {
      Notification.Action.Builder(
        Icon.createWithResource(this, android.R.drawable.ic_media_pause),
        "暂停",
        serviceIntent(ACTION_PAUSE, 1),
      ).build()
    } else {
      Notification.Action.Builder(
        Icon.createWithResource(this, android.R.drawable.ic_media_play),
        "播放",
        serviceIntent(ACTION_PLAY, 2),
      ).build()
    }
    builder
      .setSmallIcon(android.R.drawable.ic_media_play)
      .setContentTitle(title)
      .setContentText("CoursePilot")
      .setContentIntent(open)
      .setDeleteIntent(serviceIntent(ACTION_DISMISS, 3))
      .setVisibility(Notification.VISIBILITY_PUBLIC)
      .setShowWhen(false)
      .setOngoing(playing)
      .setCategory(Notification.CATEGORY_TRANSPORT)
      .addAction(toggle)
    if (media != null) {
      builder.setStyle(
        Notification.MediaStyle()
          .setMediaSession(media.sessionToken)
          .setShowActionsInCompactView(0),
      )
    }
    if (Build.VERSION.SDK_INT >= 31) {
      builder.setForegroundServiceBehavior(Notification.FOREGROUND_SERVICE_IMMEDIATE)
    }
    return builder.build()
  }

  private fun serviceIntent(action: String, requestCode: Int): PendingIntent {
    val intent = Intent(this, BackgroundPlaybackService::class.java).setAction(action)
    return PendingIntent.getService(
      this,
      requestCode,
      intent,
      PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
    )
  }

  // 放着的时候拿一把 CPU 唤醒锁：熄屏后解码、页面里的计时器照常跑。暂停就放掉。
  private fun updateWakeLock(playing: Boolean) {
    if (playing) {
      val lock = wakeLock ?: (getSystemService(Context.POWER_SERVICE) as PowerManager)
        .newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "CoursePilot:backgroundPlayback")
        .apply { setReferenceCounted(false) }
        .also { wakeLock = it }
      // 兜底：前端万一没报暂停，最多也就占这么久；每次刷新重新计时。
      lock.acquire(4 * 60 * 60 * 1000L)
    } else {
      wakeLock?.let { if (it.isHeld) it.release() }
    }
  }

  private fun refreshNotification() {
    try {
      val notification = render()
      val manager = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
      manager.notify(NOTIFICATION_ID, notification)
    } catch (error: Exception) {
      Log.w(TAG, "refresh notification failed", error)
    }
  }

  companion object {
    private const val TAG = "BackgroundPlayback"
    private const val CHANNEL_ID = "background_playback"
    private const val NOTIFICATION_ID = 0x5c0f
    private const val ACTION_PLAY = "dev.courseai.playback.PLAY"
    private const val ACTION_PAUSE = "dev.courseai.playback.PAUSE"
    private const val ACTION_DISMISS = "dev.courseai.playback.DISMISS"
    const val ACTION_PLAY_EVENT = "play"
    const val ACTION_PAUSE_EVENT = "pause"

    private var instance: BackgroundPlaybackService? = null

    /** 状态变了（开始 / 暂停、换了视频）：服务开着就重画通知。还没起来的那次在 onStartCommand 里画。 */
    fun refresh() {
      instance?.refreshNotification()
    }
  }
}
