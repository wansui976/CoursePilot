/** 每台设备的 WebView 都解得了的编码（H.264）：打不开不是编码的问题。 */
export function isUniversalCodec(codec: string | null): boolean {
  return codec === "avc1" || codec === "avc3";
}
