package dev.courseai.mobilefiles

import android.graphics.Bitmap
import android.media.MediaMetadataRetriever
import android.os.Build

// 黑边探测用的一帧亮度图：按原比例缩到 maxWidth 宽，每像素一个字节（BT.709 亮度，按行存放）。
// 怎么量黑边在 Rust 那边（crop_detect.rs），这里只负责把画面取出来。
internal class LumaPlane(val width: Int, val height: Int, val luma: ByteArray)

internal fun lumaOf(pixels: IntArray): ByteArray = ByteArray(pixels.size) { index ->
  val color = pixels[index]
  val r = (color shr 16) and 0xff
  val g = (color shr 8) and 0xff
  val b = color and 0xff
  (0.2126 * r + 0.7152 * g + 0.0722 * b).toInt().coerceIn(0, 255).toByte()
}

internal fun readLumaPlane(retriever: MediaMetadataRetriever, atMs: Long, maxWidth: Int): LumaPlane {
  val us = atMs * 1000
  val sync = MediaMetadataRetriever.OPTION_CLOSEST_SYNC
  // 8.1 起可以直接向解码器要小图（保持比例、放进 maxWidth×maxWidth），不必先分配一张 4K 位图。
  val small = if (Build.VERSION.SDK_INT >= 27) {
    try {
      retriever.getScaledFrameAtTime(us, sync, maxWidth, maxWidth)
    } catch (_: RuntimeException) {
      null // 部分厂商的解码器不支持缩放，按原路径取帧。
    }
  } else null
  val bitmap = small ?: retriever.getFrameAtTime(us, sync)
    ?: retriever.getFrameAtTime(us, MediaMetadataRetriever.OPTION_CLOSEST)
    ?: throw IllegalStateException("No decodable frame at ${atMs}ms")
  try {
    val width = minOf(maxWidth, bitmap.width).coerceAtLeast(1)
    val height = Math.round(bitmap.height.toDouble() * width / bitmap.width).toInt().coerceAtLeast(1)
    val scaled = if (bitmap.width == width && bitmap.height == height) {
      bitmap
    } else {
      Bitmap.createScaledBitmap(bitmap, width, height, true)
    }
    try {
      val pixels = IntArray(width * height)
      scaled.getPixels(pixels, 0, width, 0, 0, width, height)
      return LumaPlane(width, height, lumaOf(pixels))
    } finally {
      if (scaled !== bitmap) scaled.recycle()
    }
  } finally {
    bitmap.recycle()
  }
}
