import { Fragment, type ReactNode } from "react";
import { formatMs } from "@/lib/time";
import { parseTimestamp, TIMESTAMP_RE } from "@/lib/markdownToTiptap";
import { PlainTimestamp } from "@/ui/PlainTimestamp";

/**
 * 时间戳的跳转回调，可以顺带挂一个引用校验。
 *
 * `checkTime` 对没有依据的时间返回一句原因，这个时间就只当普通文字；返回 null 才给跳转。
 * 不挂（摘要、笔记这些不经校验的地方）时照旧全部可点。挂在回调上而不是另加参数，
 * 是因为它要一路传到最里层的文字渲染，沿途每个函数都只带这一个参数。
 */
export type TimestampSeek = ((ms: number) => void) & {
  checkTime?: (ms: number) => string | null;
};

/**
 * 把一段纯文本里的 [mm:ss] / [hh:mm:ss] 时间戳渲染成可点击跳转的标记，
 * 其余部分原样保留。供问答回答、摘要等「LLM 文本带时间戳」的地方复用。
 */
export function withClickableTimestamps(
  text: string,
  seek: (ms: number) => void,
  keyPrefix = "ts",
): ReactNode[] {
  const onSeek: TimestampSeek = seek;
  const nodes: ReactNode[] = [];
  const re = new RegExp(TIMESTAMP_RE.source, "g");
  let last = 0;
  let match: RegExpExecArray | null;
  let i = 0;
  while ((match = re.exec(text)) !== null) {
    if (match.index > last) {
      nodes.push(
        <Fragment key={`${keyPrefix}-t-${i}`}>
          {text.slice(last, match.index)}
        </Fragment>,
      );
    }
    const ms = parseTimestamp(match[1]);
    const reason = onSeek.checkTime?.(ms) ?? null;
    nodes.push(
      reason !== null ? (
        <PlainTimestamp key={`${keyPrefix}-b-${i}`} ms={ms} reason={reason} />
      ) : (
        <button
          key={`${keyPrefix}-b-${i}`}
          type="button"
          onClick={() => onSeek(ms)}
          className="ca-ts-chip mx-0.5 inline-flex items-center rounded px-0.5 align-baseline [font-family:var(--font-app)] text-xs tabular-nums text-[var(--accent-text)] hover:bg-[var(--surface-card-hover)]"
        >
          ▶ {formatMs(ms)}
        </button>
      ),
    );
    last = match.index + match[0].length;
    i += 1;
  }
  if (last < text.length) {
    nodes.push(
      <Fragment key={`${keyPrefix}-t-${i}`}>{text.slice(last)}</Fragment>,
    );
  }
  return nodes;
}
