import { memo, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { MathText } from "@/ui/MathText";
import { formatMs } from "@/lib/time";
import { usePlayer } from "@/stores/player";
import type { TranscriptSegment } from "@/lib/types";
import { bookCode, figureNote, isDocumentMs } from "@/lib/documents";

/* 文稿里的一行，以及它用到的高亮、口头禅淡化、教材原文排版。 */

// 搜索高亮：把命中的子串包成 <mark>（q 已小写，按下标切原文保留大小写）。
// 含 $$ 数学公式的行不切——拆散后 MathText 就解析不了公式了，宁可不高亮。
function highlightText(text: string, q: string): ReactNode {
  const lowered = text.toLocaleLowerCase();
  const parts: ReactNode[] = [];
  let cursor = 0;
  let at = lowered.indexOf(q);
  let key = 0;
  while (at !== -1) {
    if (at > cursor) parts.push(text.slice(cursor, at));
    parts.push(
      <mark key={key++} className="rounded-sm bg-[var(--surface-card-active)] text-[var(--text-strong)] shadow-[0_0_0_1px_var(--line-quiet)]">
        {text.slice(at, at + q.length)}
      </mark>,
    );
    cursor = at + q.length;
    at = lowered.indexOf(q, cursor);
  }
  parts.push(text.slice(cursor));
  return <>{parts}</>;
}

/** 搜索命中高亮：公式照常渲染，只在公式以外的文字里标出命中词。 */
function highlightSegment(text: string, q: string): ReactNode {
  if (!q || !text.toLocaleLowerCase().includes(q)) return <MathText text={text} />;
  return <MathText text={text} renderText={(segment) => highlightText(segment, q)} />;
}

// 文稿头部的「播放位置」：只让这个小组件订阅进度（每秒几次重渲染），不波及文稿主体。
export function TranscriptPosition() {
  const currentMs = usePlayer((s) => s.currentMs);
  const durationMs = usePlayer((s) => s.durationMs);
  if (durationMs <= 0) return null;
  const percent = Math.min(100, Math.max(0, Math.round((currentMs / durationMs) * 100)));
  return (
    <span className="tabular-nums">
      {formatMs(currentMs)} / {formatMs(durationMs)} · {percent}%
    </span>
  );
}

// 单行文稿：memo 化，只有活动态变化的行才重渲染（换句时仅两行更新，避免整表重排）。
// 长文稿性能由块级 content-visibility 承担（见 globals.css .ca-transcript-chunk）——
// 浏览器原生跳过屏外块的渲染，滚动是原生的，不存在虚拟列表那种量高回改 scrollTop 的抽搐。
export const TranscriptRow = memo(function TranscriptRow({
  index,
  segment,
  active,
  highlight,
  currentMatch,
  translation,
  onSeek,
  onEdit,
  fillerReason,
  fillerStartMs,
  onKeepFiller,
}: {
  index: number;
  segment: TranscriptSegment;
  /** 落在精华版水分段里：整行变淡；fillerStartMs 只给该段第一行，在它上方标一句理由与「这段有用」。 */
  fillerReason?: string;
  fillerStartMs?: number;
  onKeepFiller?: (startMs: number) => void;
  /** 双语 / 译文模式下这一句的译文，显示在原文下方。 */
  translation?: string;
  active: boolean;
  /** 搜索词（小写）。为空不做高亮。 */
  highlight: string;
  /** 当前命中的搜索匹配行（跳转目标）。 */
  currentMatch: boolean;
  onSeek: (ms: number) => void;
  onEdit: (id: number, text: string) => void;
}) {
  const { t } = useTranslation();
  return (
    <div className={`px-3 py-0.5 ${fillerReason ? "ca-transcript-filler" : ""}`}>
      {fillerReason && fillerStartMs != null && (
        <div className="ca-fold">
          <span className="ca-fold-pill">
            {t("highlights.hover", { reason: fillerReason })}
          </span>
          <button
            type="button"
            onClick={() => onKeepFiller?.(fillerStartMs)}
            className="ca-touch-44 text-[var(--text-muted)] underline-offset-2 hover:text-[var(--text-strong)] hover:underline"
          >
            {t("highlights.keep")}
          </button>
        </div>
      )}
      <div
        data-row={index}
        // 触屏上只有当前句露出纠错按钮（styles/responsive.css）。
        data-active={active ? "" : undefined}
        className={`ca-tr-row group relative rounded-md ${
          // 当前这处搜索结果：深一档中性底 + 一道墨色细框（和笔记查找同一写法）。荧光黄只给用户
          // 自己划的和播放头，主题色淡底是正在播放的那句，都不拿来标搜索结果。
          currentMatch && !active
            ? "bg-[var(--border-strong)] shadow-[inset_0_0_0_1.5px_var(--text-muted)]"
            : "hover:bg-[var(--surface-card-hover)]"
        }`}
      >
        {/* 文字占满整行宽度：纠错按钮改为绝对定位在右下角，不再在行内流式占位。 */}
        {/* 不用 <button>：按钮里的文字在 Chromium / WebView2 里拖不出选区，划选「问 AI /
            摘到笔记 / 挖空成卡」就用不了。改成可聚焦的 div，回车 / 空格同样跳转。 */}
        <div
          role="button"
          tabIndex={0}
          onClick={() => {
            // 划选文字后抬手会触发这次 click——此时有非空选区，别误触跳转（留给「问 AI」）。
            const sel = window.getSelection();
            if (sel && !sel.isCollapsed) return;
            onSeek(segment.start_ms);
          }}
          onKeyDown={(event) => {
            if (event.target !== event.currentTarget) return;
            if (event.key === "Enter" || event.key === " ") {
              event.preventDefault();
              onSeek(segment.start_ms);
            }
          }}
          className="ca-transcript-text ca-prose w-full cursor-pointer select-text px-2 py-1 text-left text-sm leading-relaxed"
        >
          <span className="ca-tr-time">{formatMs(segment.start_ms)}</span>
          {/* 外层是网格里的一格（块级），高亮要画在里面这层行内元素上，才会每一行各画一条。 */}
          <span className="ca-tr-body">
            <span className="ca-tr-ink">
              {highlight ? (
                highlightSegment(segment.text, highlight)
              ) : isDocumentMs(segment.start_ms) ? (
                <BookText text={segment.text} />
              ) : (
                <TranscriptText text={segment.text} />
              )}
            </span>
          </span>
          {translation && (
            <span data-transcript-translation="" className="mt-0.5 block text-[0.92em] text-[var(--text-muted)]">
              {translation}
            </span>
          )}
        </div>
        <button
          data-transcript-edit-id={segment.id}
          aria-label={t("transcript.editButton")}
          title={t("transcript.editButtonTitle")}
          onClick={() => onEdit(segment.id, segment.text)}
          // 用轻量字形代替 lucide SVG：每行少一棵 SVG 子树，屏外行渲染更快、快滑空白更小。
          // 悬停才出现且盖在文字上方；按钮表面保持透明，不挡住文稿内容。
          // 触屏没有 hover：.ca-transcript-edit 在 pointer:coarse 下强制可见（globals.css）。
          className="ca-transcript-edit ca-touch-44 ca-workbench-touch absolute bottom-0.5 right-1 grid h-7 w-7 place-items-center rounded border border-transparent bg-transparent ca-t-md leading-none text-[var(--text-muted)] opacity-0 shadow-none transition hover:bg-transparent hover:text-[var(--text-strong)] focus-visible:opacity-100 group-hover:opacity-100"
        >
          <span aria-hidden="true">✎</span>
        </button>
      </div>
    </div>
  );
});

/**
 * 教材原文：标题（导入时写成 `## 标题`）去掉井号、用标题字；正文不淡化口头禅（书里的「那么」是正经词）；
 * 图（`【图】说明`）前面挂一个「图」字小签；代码块照原样换行。
 */
function BookText({ text }: { text: string }) {
  const { t } = useTranslation();
  const heading = /^#{1,6}\s+(.*)$/s.exec(text);
  if (heading) {
    return (
      <span className="font-[family-name:var(--font-display)] font-medium text-[var(--text-strong)]">
        {heading[1]}
      </span>
    );
  }
  const figure = figureNote(text);
  if (figure != null) {
    return (
      <>
        <span className="ca-tr-fig">{t("documentReader.figure")}</span>
        {figure ? <MathText text={figure} /> : t("documentReader.figureWithoutNote")}
      </>
    );
  }
  const code = bookCode(text);
  if (code != null) return <code className="ca-tr-code">{code}</code>;
  return text.includes("$") ? <MathText text={text} /> : <>{text}</>;
}

/** 老师的口头禅：在句子里变浅色，不删除（引用原话时仍然准确）。只认句首或逗号前后的独立用法。 */
const VERBAL_TICS = /(^|[，,。\s])((?:那么|然后呢|然后|对吧|对不对|就是说|这个这个|嗯|呃|啊)[，,]?)/g;

function TranscriptText({ text }: { text: string }) {
  // 有公式的句子交给 MathText，不拆分。
  if (text.includes("$")) return <MathText text={text} />;
  const parts: ReactNode[] = [];
  let last = 0;
  for (const match of text.matchAll(VERBAL_TICS)) {
    const start = (match.index ?? 0) + match[1].length;
    if (start > last) parts.push(text.slice(last, start));
    parts.push(
      <span key={start} className="ca-tic">
        {match[2]}
      </span>,
    );
    last = start + match[2].length;
  }
  if (parts.length === 0) return <MathText text={text} />;
  if (last < text.length) parts.push(text.slice(last));
  return <>{parts}</>;
}
