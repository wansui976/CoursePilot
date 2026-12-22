package dev.courseai.mobilefiles

import android.system.Os
import android.system.OsConstants
import app.tauri.plugin.JSObject
import java.io.File

/** Only disposable copies, never picked/, course directories or WebView profile files. */
internal fun cacheReport(root: File, clean: Boolean): JSObject {
  val report = JSObject()
  val cutoff = System.currentTimeMillis() - 24 * 60 * 60 * 1000L
  var eligible = 0L
  var freed = 0L
  for (name in listOf("shared-files", "feynman")) {
    val dir = File(root, name)
    var total = 0L
    if (dir.isDirectory && dir.canonicalFile == File(root.canonicalFile, name)) {
      for (file in dir.listFiles().orEmpty()) {
        val stat = runCatching { Os.lstat(file.path) }.getOrNull() ?: continue
        if (!OsConstants.S_ISREG(stat.st_mode)) continue
        val modified = file.lastModified()
        if (modified in 1L until cutoff) {
          if (clean && file.delete()) {
            freed += stat.st_size
            continue
          }
          eligible += stat.st_size
        }
        total += stat.st_size
      }
    }
    report.put(name, total)
  }
  report.put("free", root.usableSpace)
  report.put("eligible", eligible)
  report.put("freed", freed)
  return report
}
