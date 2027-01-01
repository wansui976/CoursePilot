package dev.courseai.mobilefiles

import android.app.Activity
import android.content.ClipData
import android.content.Intent
import dev.courseai.app.StudyWidget
import dev.courseai.app.launchTarget
import dev.courseai.app.StudySnapshot
import android.content.pm.ActivityInfo
import android.graphics.Bitmap
import android.media.AudioFormat
import android.media.MediaCodec
import android.media.MediaExtractor
import android.media.MediaFormat
import android.media.MediaMetadataRetriever
import android.media.MediaMuxer
import android.media.MediaScannerConnection
import android.os.Environment
import android.net.Uri
import android.provider.OpenableColumns
import android.util.Base64
import app.tauri.annotation.Command
import app.tauri.annotation.InvokeArg
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin
import androidx.core.content.FileProvider
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import com.google.android.gms.tasks.Tasks
import com.google.mlkit.vision.common.InputImage
import com.google.mlkit.vision.text.TextRecognition
import com.google.mlkit.vision.text.chinese.ChineseTextRecognizerOptions
import org.json.JSONArray
import java.nio.ByteBuffer
import java.io.File
import java.io.FileOutputStream
import java.io.RandomAccessFile
import java.util.concurrent.ExecutionException
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

@InvokeArg
class PersistPickedFileArgs {
  lateinit var sourceUri: String
  lateinit var category: String
  lateinit var fallbackName: String
}

@InvokeArg
class ExportAudioForAsrArgs {
  lateinit var sourcePath: String
  lateinit var outDir: String
  lateinit var preferredFormat: String
}

@InvokeArg
class ExportFrameJpegArgs {
  lateinit var sourcePath: String
  var atMs: Long = 0
  lateinit var outPath: String
}

@InvokeArg
class ExportLumaFramesArgs {
  lateinit var sourcePath: String
  var sampleWidth: Long = 128
  var sampleHeight: Long = 72
  var intervalMs: Long = 1000
  var startMs: Long = 0
}

@InvokeArg
class ExportLumaPlaneArgs {
  lateinit var sourcePath: String
  var atMs: Long = 0
  var maxWidth: Long = 320
}

@InvokeArg
class RecognizeImageTextArgs {
  lateinit var imagePath: String
}

@InvokeArg
class KeepAliveArgs {
  var active: Boolean = false
  var title: String = ""
  var detail: String = ""
  var progress: Double = -1.0
}

@InvokeArg
class BackgroundPlaybackArgs {
  var active: Boolean = false
  var playing: Boolean = false
  var title: String = ""
}

@InvokeArg
class VideoFullscreenArgs {
  var active: Boolean = false
  var landscape: Boolean = false
}

@InvokeArg
class ShareFileArgs {
  lateinit var sourcePath: String
  lateinit var mime: String
}

@InvokeArg
class TakeCableFileArgs {
  lateinit var sourcePath: String
  lateinit var category: String
}

@InvokeArg
class ReturnCableFileArgs {
  lateinit var path: String
}

private data class AudioExportResult(val path: String, val mime: String, val format: String)

private const val CABLE_FOLDER = "导入"
private const val CABLE_README = "把视频拷到这里.txt"
private const val CABLE_SETTLE_MS = 3000L
private val CABLE_EXTENSIONS = setOf(
  "mp4", "m4v", "mov", "3gp", "mkv", "webm",
  "mp3", "m4a", "aac", "wav", "flac", "ogg", "opus",
)

@TauriPlugin
class MobileFilesPlugin(private val activity: Activity) : Plugin(activity) {
  private var browser: android.webkit.WebView? = null

  override fun load(webView: android.webkit.WebView) {
    super.load(webView)
    browser = webView
  }

  @Command
  fun clearWebCache(invoke: Invoke) {
    activity.runOnUiThread {
      val view = browser
      if (view == null) invoke.reject("WebView unavailable")
      else {
        view.clearCache(true)
        invoke.resolve()
      }
    }
  }

  @Command
  fun cacheReport(invoke: Invoke) = inspectCache(invoke, false)

  @Command
  fun cleanCache(invoke: Invoke) = inspectCache(invoke, true)

  private fun inspectCache(invoke: Invoke, clean: Boolean) {
    ioExecutor.execute {
      try {
        invoke.resolve(cacheReport(activity.cacheDir, clean))
      } catch (error: Exception) {
        invoke.reject(error.message ?: "Cache unavailable")
      }
    }
  }

  private fun shared(intent: Intent?) = if (intent?.action == Intent.ACTION_SEND && intent.type == "text/plain")
    intent.getCharSequenceExtra(Intent.EXTRA_TEXT)?.toString()?.take(4096) else null
  // 从最近任务里重新打开（包括进程被系统杀掉后恢复）时，系统交回的还是当初那个分享 / 快捷方式
  // intent，带 FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY：那次已经处理过了，不能再弹一遍、再跳一次。
  private val firstIntent = activity.intent?.takeIf {
    (it.flags and Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY) == 0
  }
  private var incoming = shared(firstIntent)
  private var launch = launchTarget(firstIntent)

  override fun onNewIntent(intent: Intent) {
    incoming = shared(intent)
    launch = launchTarget(intent)
    if (launch == null && incoming == null) return
    nativePlayer.close()
    trigger("launch", JSObject())
  }

  @Command
  fun takeLaunch(invoke: Invoke) {
    activity.runOnUiThread {
      invoke.resolve(JSObject().apply { put("target", launch ?: ""); put("text", incoming ?: "") })
      launch = null
      incoming = null
    }
  }

  @Command
  fun hasWidget(invoke: Invoke) {
    invoke.resolve(JSObject().apply { put("installed", StudyWidget.ids(activity).isNotEmpty()) })
  }

  @Command
  fun updateWidget(invoke: Invoke) {
    val data = invoke.parseArgs(StudySnapshot::class.java)
    StudyWidget.render(activity, StudyWidget.ids(activity), data)
    invoke.resolve()
  }

  @Command
  fun openBili(invoke: Invoke) {
    val uri = Uri.parse(invoke.getArgs().optString("url"))
    if (!dev.courseai.app.allowedPage(uri) || uri.path?.startsWith("/video/") != true) {
      invoke.reject("Invalid Bilibili URL")
      return
    }
    activity.runOnUiThread {
      try {
        activity.startActivity(Intent(activity, dev.courseai.app.BiliActivity::class.java).setData(uri))
        invoke.resolve()
      } catch (e: Exception) { invoke.reject("Cannot open video", e) }
    }
  }

  // Internal Rust caller only. Do not grant this command to the web frontend.
  @Command
  fun biliVault(invoke: Invoke) {
    val args = invoke.getArgs()
    ioExecutor.execute {
      try {
        val result = BiliVault.transform(args.getString("value"), args.getBoolean("decrypt"))
        invoke.resolve(JSObject().apply { put("value", result) })
      } catch (_: Exception) { invoke.reject("Bilibili credential unavailable") }
    }
  }

  private val nativePlayer = NativePlayer(activity)

  @Command
  fun playNative(invoke: Invoke) = nativePlayer.open(invoke)

  private val ioExecutor = Executors.newSingleThreadExecutor { runnable ->
    Thread(runnable, "course-ai-mobile-files")
  }

  // 选文件不排在上一节课的语音导出、OCR 后面；拷贝之间仍串行，避免抢磁盘。
  private val importExecutor = Executors.newSingleThreadExecutor { runnable ->
    Thread(runnable, "course-ai-import")
  }

  // 采样只用一个解码器，和音频导出、选文件拷贝分开排队。
  private val sampleExecutor = Executors.newSingleThreadExecutor { runnable ->
    Thread(runnable, "course-ai-slide-sampler")
  }

  init {
    // 通知栏 / 锁屏 / 耳机按键的播放暂停 → 前端的 backgroundPlayback 事件。
    BackgroundPlayback.onAction = { action ->
      trigger("backgroundPlayback", JSObject().apply { put("action", action) })
    }
  }

  override fun onDestroy(activity: androidx.appcompat.app.AppCompatActivity) {
    browser = null
    nativePlayer.close()
    importExecutor.shutdown()
    sampleExecutor.shutdown()
    ioExecutor.shutdown()
    super.onDestroy(activity)
  }

  @Command
  fun persistPickedFile(invoke: Invoke) {
    try {
      val args = invoke.parseArgs(PersistPickedFileArgs::class.java)
      // 插件命令跑在 UI 线程上，拷一节上 G 的课会卡死界面、弹「应用无响应」，拷贝放到 IO 线程。
      runOnIoThread(invoke, "Failed to persist picked file", importExecutor) {
        val source = args.sourceUri
        val uri = Uri.parse(source)
        val folderName = sanitizeName(args.category, "picked")
        val (name, size) = pickedInfo(uri)
        val displayName = sanitizeName(name ?: uri.lastPathSegment ?: args.fallbackName, args.fallbackName)
        val dir = File(File(activity.dataDir, "picked"), folderName)
        if (!dir.isDirectory && !dir.mkdirs() && !dir.isDirectory) {
          throw IllegalStateException("Failed to create picked file directory")
        }

        val outFile = createUniqueFile(dir, displayName)
        copyImport(outFile, size, open = {
          when (uri.scheme) {
            "content", "file" -> activity.contentResolver.openInputStream(uri)
            else -> File(source).inputStream()
          } ?: throw java.io.IOException("Cannot open picked file")
        })
        JSObject().apply { put("path", outFile.absolutePath) }
      }
    } catch (error: Exception) {
      invoke.reject(error.message ?: "Failed to persist picked file", error)
    }
  }

  @Command
  fun shareFile(invoke: Invoke) {
    try {
      val args = invoke.parseArgs(ShareFileArgs::class.java)
      ioExecutor.execute {
        try {
          val source = File(args.sourcePath)
          if (!source.isFile) {
            throw IllegalArgumentException("File to share was not found: ${args.sourcePath}")
          }
          val shareDir = File(activity.cacheDir, "shared-files")
          if (!shareDir.exists() && !shareDir.mkdirs()) {
            throw IllegalStateException("Failed to create share cache directory")
          }
          shareDir.listFiles()
            ?.sortedByDescending { oldFile -> oldFile.lastModified() }
            ?.drop(2)
            ?.forEach { oldFile -> oldFile.delete() }
          val sharedFile = File(shareDir, sanitizeName(source.name, "CoursePilot-backup.db"))
          source.copyTo(sharedFile, overwrite = true)

          val uri = FileProvider.getUriForFile(
            activity,
            "${activity.packageName}.fileprovider",
            sharedFile,
          )
          val sendIntent = Intent(Intent.ACTION_SEND).apply {
            type = args.mime.ifBlank { "application/octet-stream" }
            putExtra(Intent.EXTRA_STREAM, uri)
            clipData = ClipData.newRawUri(sharedFile.name, uri)
            addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
          }
          activity.runOnUiThread {
            try {
              activity.startActivity(Intent.createChooser(sendIntent, null))
              invoke.resolve(JSObject())
            } catch (error: Exception) {
              invoke.reject(error.message ?: "Failed to open share sheet", error)
            }
          }
        } catch (error: Exception) {
          invoke.reject(error.message ?: "Failed to share file", error)
        }
      }
    } catch (error: Exception) {
      invoke.reject(error.message ?: "Failed to share file", error)
    }
  }

  @Command
  fun exportAudioForAsr(invoke: Invoke) {
    try {
      val args = invoke.parseArgs(ExportAudioForAsrArgs::class.java)
      runOnIoThread(invoke, "Failed to export audio for ASR") {
        val outDir = File(args.outDir)
        if (!outDir.exists() && !outDir.mkdirs()) {
          throw IllegalStateException("Failed to create ASR audio directory")
        }
        val export = when (args.preferredFormat.lowercase()) {
          "m4a" -> exportM4a(args.sourcePath, outDir)
          "wav" -> exportWav(args.sourcePath, outDir)
          else -> throw IllegalArgumentException("Unsupported ASR audio export format: ${args.preferredFormat}")
        }

        val result = JSObject()
        result.put("path", export.path)
        result.put("mime", export.mime)
        result.put("format", export.format)
        result
      }
    } catch (error: Exception) {
      invoke.reject(error.message ?: "Failed to export audio for ASR", error)
    }
  }

  // 取视频某时刻的一帧存成 JPEG，替代桌面端的 ffmpeg 截帧（封面/截图用）。
  @Command
  fun exportFrameJpeg(invoke: Invoke) {
    try {
      val args = invoke.parseArgs(ExportFrameJpegArgs::class.java)
      runOnIoThread(invoke, "Failed to capture frame") {
        val outFile = File(args.outPath)
        outFile.parentFile?.let { if (!it.exists() && !it.mkdirs()) throw IllegalStateException("Failed to create cover directory") }
        val cover = outFile.name == "cover.part.jpg" || outFile.name == "cover.jpg"
        val bitmap = readFrameBitmap(args.sourcePath, args.atMs, cover)
        try {
          FileOutputStream(outFile).use { stream ->
            check(bitmap.compress(Bitmap.CompressFormat.JPEG, if (cover) 82 else 90, stream))
          }
        } finally {
          bitmap.recycle()
        }

        val result = JSObject()
        result.put("path", outFile.absolutePath)
        result
      }
    } catch (error: Exception) {
      invoke.reject(error.message ?: "Failed to capture frame", error)
    }
  }

  @Command
  fun exportLumaFrames(invoke: Invoke) {
    try {
      val args = invoke.parseArgs(ExportLumaFramesArgs::class.java)
      runOnIoThread(invoke, "Failed to export luma frames", sampleExecutor) {
        val width = args.sampleWidth.coerceIn(16, 512).toInt()
        val height = args.sampleHeight.coerceIn(16, 512).toInt()
        val intervalMs = args.intervalMs.coerceAtLeast(250L)
        val retriever = MediaMetadataRetriever()
        try {
          setRetrieverDataSource(retriever, args.sourcePath)
          val durationMs = retriever.extractMetadata(MediaMetadataRetriever.METADATA_KEY_DURATION)
            ?.toLongOrNull()?.coerceAtLeast(0L) ?: 0L
          val sampler = SlideSampler(retriever, width, height)
          val frames = JSONArray()
          var atMs = args.startMs.coerceAtLeast(0L)
          // 每次最多半分钟，分段之间可取消，也不会在内存里攒整节课的 JSON。
          while (frames.length() < 30 && (atMs < durationMs || atMs == 0L)) {
            frames.put(Base64.encodeToString(sampler.sample(atMs), Base64.NO_WRAP))
            atMs += intervalMs
          }
          JSObject().apply {
            put("intervalMs", intervalMs)
            put("durationMs", durationMs)
            put("frames", frames)
          }
        } finally {
          runCatching { retriever.release() }
        }
      }
    } catch (error: Exception) {
      invoke.reject(error.message ?: "Failed to export luma frames", error)
    }
  }

  // 黑边探测用：取一帧小亮度图。Android 没有 ffmpeg cropdetect，量黑边的算法在 Rust 里。
  @Command
  fun exportLumaPlane(invoke: Invoke) {
    try {
      val args = invoke.parseArgs(ExportLumaPlaneArgs::class.java)
      runOnIoThread(invoke, "Failed to export luma plane") {
        val retriever = MediaMetadataRetriever()
        try {
          setRetrieverDataSource(retriever, args.sourcePath)
          val durationMs = retriever.extractMetadata(MediaMetadataRetriever.METADATA_KEY_DURATION)
            ?.toLongOrNull()?.coerceAtLeast(0L) ?: 0L
          val atMs = if (durationMs > 0L) args.atMs.coerceIn(0L, durationMs) else args.atMs.coerceAtLeast(0L)
          val plane = readLumaPlane(retriever, atMs, args.maxWidth.coerceIn(64L, 640L).toInt())
          JSObject().apply {
            put("width", plane.width)
            put("height", plane.height)
            put("durationMs", durationMs)
            put("luma", Base64.encodeToString(plane.luma, Base64.NO_WRAP))
          }
        } finally {
          runCatching { retriever.release() }
        }
      }
    } catch (error: Exception) {
      invoke.reject(error.message ?: "Failed to export luma plane", error)
    }
  }

  // 状态栏、导航栏和挖孔占掉的边距（CSS 像素）。targetSdk 35 起强制全面屏，页面会画到
  // 系统栏下面，而 WebView 的 env(safe-area-inset-*) 只报挖孔、不报系统栏——底部导航
  // 被手势条压住，没有挖孔的机器上页头还会钻进状态栏。前端拿这组值补上。
  @Command
  fun systemBarInsets(invoke: Invoke) {
    activity.runOnUiThread {
      val insets = ViewCompat.getRootWindowInsets(activity.window.decorView)
        ?.getInsets(WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout())
      val density = activity.resources.displayMetrics.density
      val result = JSObject()
      result.put("top", (insets?.top ?: 0) / density.toDouble())
      result.put("right", (insets?.right ?: 0) / density.toDouble())
      result.put("bottom", (insets?.bottom ?: 0) / density.toDouble())
      result.put("left", (insets?.left ?: 0) / density.toDouble())
      invoke.resolve(result)
    }
  }

  // 长任务期间的前台服务，见 KeepAliveService。
  @Command
  fun setKeepAlive(invoke: Invoke) {
    val args = invoke.parseArgs(KeepAliveArgs::class.java)
    activity.runOnUiThread {
      KeepAliveService.update(
        activity,
        args.active,
        KeepAliveService.State(args.title, args.detail, args.progress),
      )
      invoke.resolve()
    }
  }

  // 后台播放：前端报开没开、在不在放、标题，起停服务和放行 WebView 见 BackgroundPlayback。
  @Command
  fun setBackgroundPlayback(invoke: Invoke) {
    val args = invoke.parseArgs(BackgroundPlaybackArgs::class.java)
    activity.runOnUiThread {
      BackgroundPlayback.update(
        activity,
        if (args.active) BackgroundPlayback.State(args.title, args.playing) else null,
      )
      invoke.resolve()
    }
  }

  // 视频全屏（#59）：前端用 CSS 把播放器铺满，但手机竖着拿时只是竖着放大。横向的视频
  // 转成横屏（跟着重力在两个横向之间翻，系统锁了自动旋转也转），收起状态栏和导航栏
  // （从边缘一划临时露出）；退出时方向放回跟随系统（清单里就是 unspecified），系统栏放回来。
  @Command
  fun setVideoFullscreen(invoke: Invoke) {
    val args = invoke.parseArgs(VideoFullscreenArgs::class.java)
    activity.runOnUiThread {
      activity.requestedOrientation =
        if (args.active && args.landscape) {
          ActivityInfo.SCREEN_ORIENTATION_SENSOR_LANDSCAPE
        } else {
          ActivityInfo.SCREEN_ORIENTATION_UNSPECIFIED
        }
      val controller = WindowCompat.getInsetsController(activity.window, activity.window.decorView)
      if (args.active) {
        controller.systemBarsBehavior = WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
        controller.hide(WindowInsetsCompat.Type.systemBars())
      } else {
        controller.show(WindowInsetsCompat.Type.systemBars())
      }
      invoke.resolve()
    }
  }

  // 按流量计费的网络（手机数据、个人热点、Wi-Fi 标了计费）。
  @Command
  fun networkInfo(invoke: Invoke) {
    val connectivity = activity.getSystemService(android.content.Context.CONNECTIVITY_SERVICE)
      as android.net.ConnectivityManager
    invoke.resolve(JSObject().apply { put("metered", connectivity.isActiveNetworkMetered) })
  }

  // 根页面按返回：照 Android 12 起系统对根 Activity 的默认做法退到后台，不结束进程——
  // 正在跑的处理任务、播放位置和页面都还在，回来时原样继续。
  @Command
  fun moveTaskToBack(invoke: Invoke) {
    activity.runOnUiThread {
      activity.moveTaskToBack(true)
      invoke.resolve()
    }
  }

  // bundled ML Kit 中文模型：图片始终留在设备上，不依赖首次联网下载。
  @Command
  fun recognizeImageText(invoke: Invoke) {
    try {
      val args = invoke.parseArgs(RecognizeImageTextArgs::class.java)
      runOnIoThread(invoke, "Failed to recognize image text") {
        val imageFile = File(args.imagePath)
        if (!imageFile.isFile) {
          throw IllegalArgumentException("OCR image not found: ${args.imagePath}")
        }
        val image = InputImage.fromFilePath(activity, Uri.fromFile(imageFile))
        val recognizer = TextRecognition.getClient(ChineseTextRecognizerOptions.Builder().build())
        val text = try {
          try {
            Tasks.await(recognizer.process(image), 60, TimeUnit.SECONDS).text.trim()
          } catch (error: InterruptedException) {
            Thread.currentThread().interrupt()
            throw error
          } catch (error: ExecutionException) {
            throw (error.cause as? Exception ?: error)
          }
        } finally {
          recognizer.close()
        }
        val result = JSObject()
        result.put("text", text)
        result
      }
    } catch (error: Exception) {
      invoke.reject(error.message ?: "Failed to recognize image text", error)
    }
  }

  // —— 数据线导入 ——
  // 手机用数据线连上电脑、USB 选「文件传输」后，电脑上能看到「内部存储」。App 的专属媒体目录
  // Android/media/<包名>/ 在电脑上可见、Android 11+ 的文件管理器里也不隐藏，App 读写它不需要
  // 任何存储权限。我们在里面建一个「导入」文件夹，用户把视频拖进去，回到 App 勾选导入。

  /** 列出「导入」文件夹里的视频 / 音频。scanned 是看到的全部文件数，用来区分「没拷进来」和「格式不对」。 */
  @Command
  fun listCableFiles(invoke: Invoke) {
    runOnIoThread(invoke, "Failed to list cable files", importExecutor) {
      val root = cableDir()
      val files = JSONArray()
      var scanned = 0
      val now = System.currentTimeMillis()
      val found = mutableListOf<File>()
      fun walk(dir: File, depth: Int) {
        val entries = dir.listFiles() ?: return
        for (entry in entries) {
          if (entry.name.startsWith(".") || entry.name == CABLE_README) continue
          if (entry.isDirectory) {
            if (depth < 5) walk(entry, depth + 1)
            continue
          }
          if (!entry.isFile) continue
          scanned += 1
          if (entry.extension.lowercase() in CABLE_EXTENSIONS) found.add(entry)
        }
      }
      walk(root, 0)
      found.sortBy { it.relativeTo(root).path.lowercase() }
      for (file in found) {
        files.put(JSObject().apply {
          put("name", file.relativeTo(root).path)
          put("path", file.absolutePath)
          put("size", file.length())
          // 电脑那头还在往里写：几秒内刚改过的先别动，前端显示「正在拷贝」。
          put("settling", now - file.lastModified() < CABLE_SETTLE_MS)
        })
      }
      JSObject().apply {
        put("files", files)
        put("scanned", scanned)
        put("folder", cableDisplayPath(root))
      }
    }
  }

  /** 把「导入」文件夹里的一个文件移进 App 资料库（与「选择文件」导入的放在一起），并读取时长。 */
  @Command
  fun takeCableFile(invoke: Invoke) {
    try {
      val args = invoke.parseArgs(TakeCableFileArgs::class.java)
      runOnIoThread(invoke, "Failed to import cable file", importExecutor) {
        val root = cableDir().canonicalFile
        val source = File(args.sourcePath).canonicalFile
        if (!source.path.startsWith(root.path + File.separator)) {
          throw IllegalArgumentException("File is not in the app's cable import folder")
        }
        if (!source.isFile) throw IllegalStateException("cable_file_missing")

        // 先确认能读，再动文件：格式不支持时文件留在原地，别把用户唯一的那份挪走。
        var durationMs: Long? = null
        if (args.category == "videos") {
          val read = try {
            readDurationMs(source.absolutePath)
          } catch (_: Exception) {
            throw IllegalStateException("unsupported_media_format: ${source.extension.lowercase()}")
          }
          durationMs = if (read > 0) read else null
        }

        val dir = File(File(activity.dataDir, "picked"), sanitizeName(args.category, "picked"))
        if (!dir.isDirectory && !dir.mkdirs() && !dir.isDirectory) {
          throw IllegalStateException("Failed to create picked file directory")
        }
        val destination = createUniqueFile(dir, sanitizeName(source.name, "video"))
        moveFile(source, destination)
        // 让电脑那头（MTP）刷新：不然导入后的文件还挂在「导入」文件夹里。
        MediaScannerConnection.scanFile(activity, arrayOf(source.absolutePath), null, null)
        JSObject().apply {
          put("path", destination.absolutePath)
          if (durationMs != null) put("durationMs", durationMs)
        }
      }
    } catch (error: Exception) {
      invoke.reject(error.message ?: "Failed to import cable file", error)
    }
  }

  /** 导入失败时把已经挪进资料库的文件放回「导入」文件夹，用户的文件不会凭空消失。 */
  @Command
  fun returnCableFile(invoke: Invoke) {
    try {
      val args = invoke.parseArgs(ReturnCableFileArgs::class.java)
      runOnIoThread(invoke, "Failed to return cable file", importExecutor) {
        val picked = File(activity.dataDir, "picked").canonicalFile
        val source = File(args.path).canonicalFile
        if (!source.path.startsWith(picked.path + File.separator)) {
          throw IllegalArgumentException("File is not in the app's library")
        }
        if (!source.isFile) throw IllegalStateException("cable_file_missing")
        val destination = createUniqueFile(cableDir(), source.name)
        moveFile(source, destination)
        MediaScannerConnection.scanFile(activity, arrayOf(destination.absolutePath), null, null)
        JSObject().apply { put("path", destination.absolutePath) }
      }
    } catch (error: Exception) {
      invoke.reject(error.message ?: "Failed to return cable file", error)
    }
  }

  private fun cableDir(): File {
    val media = activity.externalMediaDirs.firstOrNull { it != null }
      ?: throw IllegalStateException("cable_folder_unavailable")
    val dir = File(media, CABLE_FOLDER)
    if (!dir.exists() && !dir.mkdirs()) throw IllegalStateException("cable_folder_unavailable")
    val readme = File(dir, CABLE_README)
    if (!readme.exists()) {
      readme.writeText(
        "把视频拷进这个文件夹，再回到 CoursePilot：课程 → 导入 → 从电脑导入。\n" +
          "Copy videos into this folder, then open CoursePilot: Course → Import → From computer.\n",
      )
      // 新建的文件夹要被媒体库扫到，电脑上（MTP）才看得见；扫一个里面的文件就行。
      MediaScannerConnection.scanFile(activity, arrayOf(readme.absolutePath), null, null)
    }
    return dir
  }

  /** 给用户看的路径：从「内部存储」往下数，如 Android/media/dev.courseai.app/导入。 */
  private fun cableDisplayPath(dir: File): String {
    val storage = Environment.getExternalStorageDirectory().absolutePath.trimEnd('/')
    val path = dir.absolutePath
    return if (path.startsWith("$storage/")) path.substring(storage.length + 1) else path
  }

  /** 同分区直接改名；跨分区整份拷贝再删原件，拷坏了删掉半截的目标、原件不动。 */
  private fun moveFile(source: File, destination: File) {
    if (source.renameTo(destination)) return
    // 同分区改名不占额外空间，只有跨区拷贝才检查容量。
    copyImport(destination, source.length(), open = { source.inputStream() })
    source.delete()
  }

  private fun runOnIoThread(
    invoke: Invoke,
    errorMessage: String,
    executor: java.util.concurrent.Executor = ioExecutor,
    block: () -> JSObject,
  ) {
    executor.execute {
      try {
        invoke.resolve(block())
      } catch (error: Exception) {
        invoke.reject(error.message ?: errorMessage, error)
      }
    }
  }

  private fun pickedInfo(uri: Uri): Pair<String?, Long?> {
    // 部分文件提供器允许打开文件，但不支持查询列，不能因此中断导入。
    try {
      val columns = arrayOf(OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE)
      activity.contentResolver.query(uri, columns, null, null, null)?.use { cursor ->
        if (cursor.moveToFirst()) {
          val name = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME)
          val size = cursor.getColumnIndex(OpenableColumns.SIZE)
          return Pair(
            if (name >= 0) cursor.getString(name) else null,
            if (size >= 0 && !cursor.isNull(size)) cursor.getLong(size).takeIf { it > 0 } else null,
          )
        }
      }
    } catch (_: RuntimeException) {
      // 文件名用 URI 兜底，长度未知时只检查非空。
    }
    return Pair(null, null)
  }

  // 与 iOS 一致：重名时依次试「名字-1」「名字-2」……createNewFile 占位，两次导入同名文件也不会撞上。
  private fun createUniqueFile(dir: File, preferredName: String): File {
    val dot = preferredName.lastIndexOf('.')
    val stem = if (dot > 0) preferredName.substring(0, dot) else preferredName
    val extension = if (dot > 0) preferredName.substring(dot) else ""
    var index = 0
    while (true) {
      val candidate = File(dir, if (index == 0) preferredName else "$stem-$index$extension")
      if (candidate.createNewFile()) {
        return candidate
      }
      index += 1
    }
  }

  private fun sanitizeName(name: String, fallback: String): String {
    val cleaned = name
      .replace(Regex("[\\\\/<>:\"|?*\\x00-\\x1F]"), "_")
      .replace(Regex("\\s+"), " ")
      .trim()
    return if (cleaned.isBlank()) fallback else cleaned
  }

  private fun openExtractor(source: String): MediaExtractor {
    val extractor = MediaExtractor()
    val uri = Uri.parse(source)
    when (uri.scheme) {
      "content" -> extractor.setDataSource(activity, uri, null)
      "file" -> extractor.setDataSource(uri.path ?: source)
      else -> extractor.setDataSource(source)
    }
    return extractor
  }

  private fun setRetrieverDataSource(retriever: MediaMetadataRetriever, source: String) {
    val uri = Uri.parse(source)
    when (uri.scheme) {
      "content" -> retriever.setDataSource(activity, uri)
      "file" -> retriever.setDataSource(uri.path ?: source)
      else -> retriever.setDataSource(source)
    }
  }

  private fun readDurationMs(source: String): Long {
    val retriever = MediaMetadataRetriever()
    try {
      setRetrieverDataSource(retriever, source)
      return retriever.extractMetadata(MediaMetadataRetriever.METADATA_KEY_DURATION)?.toLongOrNull() ?: 0L
    } finally {
      try {
        retriever.release()
      } catch (_: Exception) {
      }
    }
  }

  private fun readFrameBitmap(source: String, atMs: Long, cover: Boolean): Bitmap {
    val retriever = MediaMetadataRetriever()
    try {
      setRetrieverDataSource(retriever, source)
      val atUs = (if (atMs < 0) 0 else atMs) * 1000L
      // Bound peak memory on 4K video. Screenshots and OCR still use full resolution.
      if (cover && android.os.Build.VERSION.SDK_INT >= 27) {
        val scaled = runCatching {
          retriever.getScaledFrameAtTime(atUs, MediaMetadataRetriever.OPTION_CLOSEST_SYNC, 960, 960)
        }.getOrNull()
        if (scaled != null) return scaled
      }
      // 小文件（在线看的讲次只取来几秒画面）解到那一刻很快：截准一点，不退回开头的关键帧。
      val exact = if (!cover && File(source).length() in 1L..(16L shl 20)) {
        retriever.getFrameAtTime(atUs, MediaMetadataRetriever.OPTION_CLOSEST)
      } else null
      val frame = exact ?: retriever.getFrameAtTime(atUs, MediaMetadataRetriever.OPTION_CLOSEST_SYNC)
        ?: retriever.getFrameAtTime(atUs, MediaMetadataRetriever.OPTION_CLOSEST)
        ?: retriever.getFrameAtTime(-1)
        ?: throw IllegalStateException("No decodable frame at ${atMs}ms")
      val edge = maxOf(frame.width, frame.height)
      if (!cover || edge <= 960) return frame
      val small = Bitmap.createScaledBitmap(frame, maxOf(1, frame.width * 960 / edge),
        maxOf(1, frame.height * 960 / edge), true)
      if (small !== frame) frame.recycle()
      return small
    } finally {
      try {
        retriever.release()
      } catch (_: Exception) {
      }
    }
  }

  private fun selectAudioTrack(extractor: MediaExtractor): Int {
    for (index in 0 until extractor.trackCount) {
      val format = extractor.getTrackFormat(index)
      val mime = format.getString(MediaFormat.KEY_MIME)
      if (mime != null && mime.startsWith("audio/")) {
        return index
      }
    }
    return -1
  }

  private fun exportM4a(sourcePath: String, outDir: File): AudioExportResult {
    var extractor: MediaExtractor? = null
    var muxer: MediaMuxer? = null
    try {
      val outFile = File(outDir, "audio.m4a")
      replaceOutput(outFile)
      extractor = openExtractor(sourcePath)
      val sourceTrack = selectAudioTrack(extractor)
      if (sourceTrack < 0) {
        throw IllegalArgumentException("No audio track found in selected video")
      }
      extractor.selectTrack(sourceTrack)
      val audioFormat = extractor.getTrackFormat(sourceTrack)

      muxer = MediaMuxer(outFile.absolutePath, MediaMuxer.OutputFormat.MUXER_OUTPUT_MPEG_4)
      val muxerTrack = muxer.addTrack(audioFormat)
      muxer.start()

      val maxInputSize = if (audioFormat.containsKey(MediaFormat.KEY_MAX_INPUT_SIZE)) {
        audioFormat.getInteger(MediaFormat.KEY_MAX_INPUT_SIZE)
      } else {
        1024 * 1024
      }
      val buffer = ByteBuffer.allocate(maxInputSize.coerceAtLeast(1024 * 1024))
      val info = MediaCodec.BufferInfo()

      while (true) {
        buffer.clear()
        val sampleSize = extractor.readSampleData(buffer, 0)
        if (sampleSize < 0) {
          break
        }
        info.offset = 0
        info.size = sampleSize
        info.presentationTimeUs = extractor.sampleTime
        info.flags = extractor.sampleFlags
        muxer.writeSampleData(muxerTrack, buffer, info)
        extractor.advance()
      }
      return AudioExportResult(outFile.absolutePath, "audio/mp4", "m4a")
    } finally {
      try {
        muxer?.stop()
      } catch (_: Exception) {
      }
      try {
        muxer?.release()
      } catch (_: Exception) {
      }
      try {
        extractor?.release()
      } catch (_: Exception) {
      }
    }
  }

  private fun exportWav(sourcePath: String, outDir: File): AudioExportResult {
    var extractor: MediaExtractor? = null
    var decoder: MediaCodec? = null
    var out: RandomAccessFile? = null
    try {
      val outFile = File(outDir, "audio.wav")
      replaceOutput(outFile)
      extractor = openExtractor(sourcePath)
      val sourceTrack = selectAudioTrack(extractor)
      if (sourceTrack < 0) {
        throw IllegalArgumentException("No audio track found in selected video")
      }
      extractor.selectTrack(sourceTrack)
      val inputFormat = extractor.getTrackFormat(sourceTrack)
      val mime = inputFormat.getString(MediaFormat.KEY_MIME)
        ?: throw IllegalArgumentException("Selected audio track has no MIME type")

      decoder = MediaCodec.createDecoderByType(mime)
      decoder.configure(inputFormat, null, null, 0)
      decoder.start()

      out = RandomAccessFile(outFile, "rw")
      out.setLength(0)
      out.write(ByteArray(44))

      val info = MediaCodec.BufferInfo()
      var inputDone = false
      var outputDone = false
      var sampleRate = inputFormat.getInteger(MediaFormat.KEY_SAMPLE_RATE)
      var channelCount = inputFormat.getInteger(MediaFormat.KEY_CHANNEL_COUNT)
      var pcmBytes = 0L
      var pcmBuffer = ByteArray(64 * 1024)

      while (!outputDone) {
        if (!inputDone) {
          val inputIndex = decoder.dequeueInputBuffer(10_000)
          if (inputIndex >= 0) {
            val inputBuffer = decoder.getInputBuffer(inputIndex)
              ?: throw IllegalStateException("Decoder input buffer unavailable")
            inputBuffer.clear()
            val sampleSize = extractor.readSampleData(inputBuffer, 0)
            if (sampleSize < 0) {
              decoder.queueInputBuffer(
                inputIndex,
                0,
                0,
                0,
                MediaCodec.BUFFER_FLAG_END_OF_STREAM,
              )
              inputDone = true
            } else {
              decoder.queueInputBuffer(inputIndex, 0, sampleSize, extractor.sampleTime, 0)
              extractor.advance()
            }
          }
        }

        when (val outputIndex = decoder.dequeueOutputBuffer(info, 10_000)) {
          MediaCodec.INFO_TRY_AGAIN_LATER -> {}
          MediaCodec.INFO_OUTPUT_FORMAT_CHANGED -> {
            val outputFormat = decoder.outputFormat
            sampleRate = outputFormat.getInteger(MediaFormat.KEY_SAMPLE_RATE)
            channelCount = outputFormat.getInteger(MediaFormat.KEY_CHANNEL_COUNT)
            if (outputFormat.containsKey(MediaFormat.KEY_PCM_ENCODING)) {
              val pcmEncoding = outputFormat.getInteger(MediaFormat.KEY_PCM_ENCODING)
              if (pcmEncoding != AudioFormat.ENCODING_PCM_16BIT) {
                throw IllegalStateException("Unsupported decoded PCM encoding: $pcmEncoding")
              }
            }
          }
          else -> {
            if (outputIndex >= 0) {
              if ((info.flags and MediaCodec.BUFFER_FLAG_END_OF_STREAM) != 0) {
                outputDone = true
              }
              if (info.size > 0) {
                val outputBuffer = decoder.getOutputBuffer(outputIndex)
                  ?: throw IllegalStateException("Decoder output buffer unavailable")
                outputBuffer.position(info.offset)
                outputBuffer.limit(info.offset + info.size)
                if (info.size > pcmBuffer.size) pcmBuffer = ByteArray(info.size)
                outputBuffer.get(pcmBuffer, 0, info.size)
                out.write(pcmBuffer, 0, info.size)
                pcmBytes += info.size.toLong()
              }
              decoder.releaseOutputBuffer(outputIndex, false)
            }
          }
        }
      }

      writeWavHeader(out, pcmBytes, sampleRate, channelCount)
      return AudioExportResult(outFile.absolutePath, "audio/wav", "wav")
    } finally {
      try {
        decoder?.stop()
      } catch (_: Exception) {
      }
      try {
        decoder?.release()
      } catch (_: Exception) {
      }
      try {
        extractor?.release()
      } catch (_: Exception) {
      }
      try {
        out?.close()
      } catch (_: Exception) {
      }
    }
  }

  private fun replaceOutput(file: File) {
    if (file.exists() && !file.delete()) {
      throw IllegalStateException("Failed to replace existing ASR audio")
    }
  }

  private fun writeWavHeader(out: RandomAccessFile, pcmBytes: Long, sampleRate: Int, channels: Int) {
    val byteRate = sampleRate * channels * 2
    out.seek(0)
    out.writeBytes("RIFF")
    writeLeInt(out, (36 + pcmBytes).toInt())
    out.writeBytes("WAVE")
    out.writeBytes("fmt ")
    writeLeInt(out, 16)
    writeLeShort(out, 1)
    writeLeShort(out, channels)
    writeLeInt(out, sampleRate)
    writeLeInt(out, byteRate)
    writeLeShort(out, channels * 2)
    writeLeShort(out, 16)
    out.writeBytes("data")
    writeLeInt(out, pcmBytes.toInt())
  }

  private fun writeLeInt(out: RandomAccessFile, value: Int) {
    out.write(value and 0xff)
    out.write((value shr 8) and 0xff)
    out.write((value shr 16) and 0xff)
    out.write((value shr 24) and 0xff)
  }

  private fun writeLeShort(out: RandomAccessFile, value: Int) {
    out.write(value and 0xff)
    out.write((value shr 8) and 0xff)
  }
}
