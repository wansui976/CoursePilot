package dev.courseai.mobilefiles

import android.graphics.Bitmap
import android.media.MediaMetadataRetriever
import android.os.Build

// 与 Rust slides.rs 的 8×8 分块一致。只传各块亮度和（最大 16320），不丢精度。
internal fun blockSums(pixels: IntArray, width: Int, height: Int): ByteArray {
  require(width % 8 == 0 && height % 8 == 0 && pixels.size == width * height)
  val out = ByteArray(width / 8 * (height / 8) * 2)
  var pos = 0
  for (y in 0 until height step 8) {
    for (x in 0 until width step 8) {
      var sum = 0
      for (dy in 0 until 8) {
        val row = (y + dy) * width + x
        for (dx in 0 until 8) {
          val color = pixels[row + dx]
          val r = (color shr 16) and 0xff
          val g = (color shr 8) and 0xff
          val b = color and 0xff
          sum += (0.2126 * r + 0.7152 * g + 0.0722 * b).toInt().coerceIn(0, 255)
        }
      }
      out[pos++] = sum.toByte()
      out[pos++] = (sum shr 8).toByte()
    }
  }
  return out
}

internal class SlideSampler(
  private val retriever: MediaMetadataRetriever,
  private val width: Int,
  private val height: Int,
) {
  private val pixels = IntArray(width * height)

  fun sample(atMs: Long): ByteArray {
    val us = atMs * 1000
    val sync = MediaMetadataRetriever.OPTION_CLOSEST_SYNC
    // 8.1 起可向解码器直接要小图，避免每秒分配一张 1080p / 4K 位图。
    val small = if (Build.VERSION.SDK_INT >= 27) {
      try {
        retriever.getScaledFrameAtTime(us, sync, width, height)
      } catch (_: RuntimeException) {
        null // 部分厂商的解码器不支持缩放，按原路径取帧。
      }
    } else null
    val bitmap = small ?: retriever.getFrameAtTime(us, sync)
      ?: retriever.getFrameAtTime(us, MediaMetadataRetriever.OPTION_CLOSEST)
      ?: retriever.getFrameAtTime(-1)
      ?: throw IllegalStateException("No decodable frame at ${atMs}ms")
    try {
      val scaled = Bitmap.createScaledBitmap(bitmap, width, height, true)
      try {
        scaled.getPixels(pixels, 0, width, 0, 0, width, height)
      } finally {
        if (scaled !== bitmap) scaled.recycle()
      }
    } finally {
      bitmap.recycle()
    }
    return blockSums(pixels, width, height)
  }
}
