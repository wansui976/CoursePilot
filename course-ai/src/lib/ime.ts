type KeyLike = Pick<KeyboardEvent, "isComposing" | "keyCode">;

/**
 * 输入法还在组字（拼音、注音还没上屏）时按下的键，不能当成「提交」「确认」。
 *
 * 只看 `isComposing` 不够：Safari / WKWebView（macOS、iOS）先发 `compositionend`、
 * 再发回车的 keydown，这时 `isComposing` 已经是 false，但 `keyCode` 还是 229。
 * 用拼音输入法打一个英文词、按回车上屏，就会被当成发送或改名提交。
 */
export function isImeComposing(event: KeyLike | { nativeEvent: KeyLike }): boolean {
  const native = "nativeEvent" in event ? event.nativeEvent : event;
  return native.isComposing || native.keyCode === 229;
}
