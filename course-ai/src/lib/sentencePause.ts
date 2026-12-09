/**
 * 按句播放（借鉴 asbplayer）：播放器的「逐句暂停」每句说完停一下；复习卡翻面后的「听原句」只放出处那一句。
 * 两处都要回答同一个问题：这一帧有没有播过某句的结尾。
 */

type Sentence = { start_ms: number; end_ms: number };

/** 一次正常播放往前走的最大步长：比这大就是拖动 / 跳转过去的，不算「播完了这句」。 */
const MAX_STEP_MS = 1500;
/** 出处落在两句之间的空当里时，往后找下一句最远找多远。 */
const GAP_LOOKAHEAD_MS = 1500;
/** 没有文稿时「听原句」放多长。 */
export const FALLBACK_CLIP_MS = 8000;

/** 最后一个开始时刻不晚于 ms 的句子下标（segments 按开始时刻排好）；都在 ms 之后时为 -1。 */
function lastStartingBy(segments: readonly Sentence[], ms: number): number {
  let lo = 0;
  let hi = segments.length - 1;
  let found = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (segments[mid].start_ms <= ms) {
      found = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return found;
}

/**
 * 从 prevMs 播到 nowMs 的这一步里跨过了哪句的结尾：返回那个结尾时刻；没跨过、往回走了、
 * 或者一步跨得太大（拖动、跳转）都返回 null。segments 按开始时刻排好。
 */
export function crossedSentenceEnd(
  segments: readonly Sentence[],
  prevMs: number,
  nowMs: number,
): number | null {
  if (nowMs <= prevMs || nowMs - prevMs > MAX_STEP_MS) return null;
  const last = lastStartingBy(segments, nowMs);
  // 结尾落在 (prev, now] 里的句子，开始时刻一定不晚于 now；往前看几句就够（句子偶尔互相重叠）。
  for (let i = last; i >= 0 && i >= last - 3; i--) {
    const end = segments[i].end_ms;
    if (prevMs < end && nowMs >= end) return end;
  }
  return null;
}

/** ms 所在的那句；落在两句之间的空当里时取紧接着的下一句（不超过 1.5 秒）。 */
export function sentenceAt<T extends Sentence>(segments: readonly T[], ms: number): T | null {
  const i = lastStartingBy(segments, ms);
  if (i >= 0 && segments[i].end_ms > ms) return segments[i];
  const next = segments[i + 1];
  if (next && next.start_ms - ms <= GAP_LOOKAHEAD_MS) return next;
  return null;
}
