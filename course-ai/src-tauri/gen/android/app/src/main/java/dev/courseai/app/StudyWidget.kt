package dev.courseai.app

import android.app.PendingIntent
import android.appwidget.AppWidgetManager
import android.appwidget.AppWidgetProvider
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.widget.RemoteViews
import app.tauri.annotation.InvokeArg

@InvokeArg
class StudySnapshot {
  var due = 0
  var title = ""
  var exam = ""
  var time = ""
}

class StudyWidget : AppWidgetProvider() {
  override fun onUpdate(context: Context, manager: AppWidgetManager, ids: IntArray) {
    render(context, ids, null)
  }

  companion object {
    fun ids(context: Context): IntArray = AppWidgetManager.getInstance(context)
      .getAppWidgetIds(ComponentName(context, StudyWidget::class.java))

    fun render(context: Context, ids: IntArray, data: StudySnapshot?) {
      if (ids.isEmpty()) return
      val views = RemoteViews(context.packageName, R.layout.study_widget)
      fun link(id: Int, destination: String) {
        val intent = Intent(context, MainActivity::class.java).apply {
          action = "dev.courseai.OPEN.$destination"
        }
        views.setOnClickPendingIntent(id, PendingIntent.getActivity(context, id, intent,
          PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE))
      }
      link(R.id.widget_due, "dashboard")
      link(R.id.widget_resume, "resume")
      link(R.id.widget_exam, "dashboard")
      if (data != null) {
        views.setTextViewText(R.id.widget_due, "待复习 ${data.due} 张 · ${data.time}")
        views.setTextViewText(R.id.widget_resume, if (data.title.isBlank()) "打开课程库" else "▶  ${data.title}")
        views.setTextViewText(R.id.widget_exam, data.exam.ifBlank { "在学习面板规划考试" })
      }
      AppWidgetManager.getInstance(context).updateAppWidget(ids, views)
    }
  }
}
