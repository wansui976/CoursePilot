package dev.courseai.mobilefiles

import android.os.Build
import android.os.FileUtils
import java.io.File
import java.io.IOException
import java.io.InputStream
import java.io.OutputStream

private const val RESERVE = 64L * 1024 * 1024

private const val CHECK_EVERY = 8L * 1024 * 1024

// Cloud providers may not report a size. Check again every 8 MiB even on retries.
// usableSpace 返回 0 表示查不到（和上面的预检一样当成未知），不拦，交给写入时的真实错误。
private fun copyWithReserve(input: InputStream, output: OutputStream, destination: File) {
  val buffer = ByteArray(1024 * 1024)
  var remaining = 0L
  while (true) {
    val count = input.read(buffer)
    if (count < 0) break
    if (remaining < count) {
      val space = destination.parentFile?.usableSpace ?: 0L
      remaining = if (space > 0) minOf(CHECK_EVERY, space - RESERVE) else CHECK_EVERY
      if (remaining < count) throw IOException("ENOSPC: storage reserve reached")
    }
    output.write(buffer, 0, count)
    remaining -= count
  }
}

// 文件提供器可能返回管道，也可能在中途提前结束。只重试一次，重开源并截短目标，
// 避免在不支持 seek 的 URI 上错误续传；任何失败都不留下可被当成成品的半截文件。
internal fun copyImport(
  destination: File,
  expectedBytes: Long?,
  open: () -> InputStream,
  fastCopy: (InputStream, OutputStream) -> Unit = { input, output ->
    if (Build.VERSION.SDK_INT >= 29) {
      FileUtils.copy(input, output)
    } else {
      input.copyTo(output, 1024 * 1024)
    }
  },
) {
  try {
    val available = destination.parentFile?.usableSpace ?: 0L
    if (expectedBytes != null && available > 0 && expectedBytes > available - RESERVE) {
      throw IOException("No space left on device")
    }
    for (attempt in 0..1) {
      try {
        open().use { input ->
          destination.outputStream().use { output ->
            when {
              expectedBytes == null -> copyWithReserve(input, output, destination)
              attempt == 0 -> fastCopy(input, output)
              else -> input.copyTo(output, 1024 * 1024)
            }
          }
        }
        val copied = destination.length()
        if (copied == 0L || (expectedBytes != null && copied != expectedBytes)) {
          throw IOException("Copy was incomplete")
        }
        return
      } catch (error: IOException) {
        val message = error.message.orEmpty()
        if (attempt > 0 || "ENOSPC" in message || "No space left" in message) throw error
      }
    }
  } catch (error: Exception) {
    destination.delete()
    throw error
  }
}
