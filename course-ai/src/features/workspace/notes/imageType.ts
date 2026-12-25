/** 按文件头认出图片类型：prepareImage 只有认得类型才肯原样保留（不重新编码）。 */
export function sniffImageType(bytes: Uint8Array): string {
  const head = (n: number) => Array.from(bytes.slice(0, n));
  const ascii = (from: number, to: number) => String.fromCharCode(...bytes.slice(from, to));
  if (head(4).join() === [0x89, 0x50, 0x4e, 0x47].join()) return "image/png";
  if (head(3).join() === [0xff, 0xd8, 0xff].join()) return "image/jpeg";
  if (ascii(0, 4) === "GIF8") return "image/gif";
  if (ascii(0, 4) === "RIFF" && ascii(8, 12) === "WEBP") return "image/webp";
  if (ascii(0, 2) === "BM") return "image/bmp";
  if (ascii(4, 8) === "ftyp") return ascii(8, 12).startsWith("avi") ? "image/avif" : "image/heic";
  return "";
}
