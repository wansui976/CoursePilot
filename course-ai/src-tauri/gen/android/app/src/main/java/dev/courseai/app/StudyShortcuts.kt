package dev.courseai.app

import android.app.Activity
import android.content.Intent
import android.content.pm.ShortcutInfo
import android.content.pm.ShortcutManager
import android.graphics.drawable.Icon
import android.os.Build
import android.util.Log

private val shortcuts = linkedMapOf(
  "resume" to ("继续学习" to android.R.drawable.ic_media_play),
  "dashboard" to ("学习面板" to android.R.drawable.ic_menu_agenda),
  "queue" to ("任务队列" to android.R.drawable.ic_menu_recent_history),
  "storage" to ("缓存管理" to android.R.drawable.ic_menu_manage),
)

internal fun launchTarget(intent: Intent?): String? =
  shortcuts.keys.firstOrNull { intent?.action == "dev.courseai.OPEN.$it" }

internal fun installStudyShortcuts(activity: Activity) {
  if (Build.VERSION.SDK_INT < 25) return
  try {
    val manager = activity.getSystemService(ShortcutManager::class.java) ?: return
    val existing = manager.dynamicShortcuts + manager.manifestShortcuts
    val room = manager.maxShortcutCountPerActivity - existing.count { it.activity == activity.componentName }
    if (room <= 0 || manager.isRateLimitingActive) return
    // Only append missing entries, leaving other shortcuts and their order intact.
    val missing = shortcuts.entries.filter { entry ->
      existing.none { it.id == "coursepilot.${entry.key}" }
    }.take(room).map { (target, info) ->
      ShortcutInfo.Builder(activity, "coursepilot.$target")
        .setShortLabel(info.first)
        .setIcon(Icon.createWithResource(activity, info.second))
        .setActivity(activity.componentName)
        .setIntent(Intent(activity, MainActivity::class.java).apply { action = "dev.courseai.OPEN.$target" })
        .build()
    }
    if (missing.isNotEmpty()) manager.addDynamicShortcuts(missing)
  } catch (error: RuntimeException) {
    Log.w("CoursePilot", "Launcher shortcuts unavailable", error)
  }
}
