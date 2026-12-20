import { memo, useCallback, useDeferredValue, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { queries } from "@/lib/queries";
import { qk } from "@/lib/queryKeys";
import { useTranslation } from "react-i18next";
import { GhostSelect } from "@/ui/select";
import { notesCoordinator } from "@/lib/notesCoordinator";
import { useMutation, useMutationState, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  BookA,
  Check,
  Languages,
  ChevronDown,
  ChevronUp,
  FileUp,
  Info,
  Locate,
  LocateFixed,
  ScanText,
  Search,
  WrapText,
  X,
} from "lucide-react";
import { Button } from "@/ui/button";
import { PanelEmptyState } from "@/ui/empty-state";
import { ErrorNote } from "@/ui/ErrorNote";
import { TextSkeleton } from "@/ui/skeleton";
import { Modal } from "@/ui/dialog";
import { Menu, MenuItem, MenuSeparator } from "@/ui/menu";
import { isMobile } from "@/lib/platform";
import { ExportMenu } from "./ExportMenu";
import { TranslationGlossaryDialog } from "./TranslationGlossaryDialog";
import { MathText } from "@/ui/MathText";
import { ipc } from "@/lib/ipc";
import { buildCloze } from "@/lib/cloze";
import { readVideoResumeState, writeVideoResumeState } from "@/lib/resumeState";
import { formatMs } from "@/lib/time";
import { usePlayer } from "@/stores/player";
import { useInlineAsk } from "@/stores/inlineAsk";
import { useObsidianWritable } from "@/lib/useObsidian";
import { usePlaybackTools } from "@/stores/playbackTools";
import { MIN_LOOP_MS } from "@/lib/abLoop";
import type { SubtitleMissing, TranscriptSegment } from "@/lib/types";
import { findActiveSegmentIndex } from "@/lib/transcript";
import { TRANSLATION_LANGS, useCaptionPrefs, useTranslationLang } from "@/stores/captionPrefs";
import type { HardSubProgress, TranslateOutcome, TranslateProgress } from "@/lib/ipc";
import { activeSegments } from "@/lib/highlights";
import { useHighlightPrefs } from "@/stores/highlightPrefs";
import { figureNote, isDocumentMs } from "@/lib/documents";
import { isImeComposing } from "@/lib/ime";
import { clampLeft, screenInsets } from "@/lib/safeInsets";
import { humanizeError } from "@/lib/errors";

// 手动滚动后暂停「跟随播放自动居中」的时长；停手超过该窗口才恢复跟随。
const FOLLOW_PAUSE_MS = 4000;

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
      <mark key={key++} className="rounded-sm bg-[var(--surface-card-active)] text-[var(--text-strong)] shadow-[0_0_0_1px_var(--border-strong)]">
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
function TranscriptPosition() {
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

// content-visibility 按「块」而非按行：每块行数。块少两个数量级，滚动时浏览器的可见性
// 簿记开销小得多；快滑时整块（约一屏半）一次性渲染进来，而不是一行行往外挤，基本不见空白。
const CHUNK_SIZE = 30;
const EMPTY_SEGMENTS: TranscriptSegment[] = [];

// 单行文稿：memo 化，只有活动态变化的行才重渲染（换句时仅两行更新，避免整表重排）。
// 长文稿性能由块级 content-visibility 承担（见 globals.css .ca-transcript-chunk）——
// 浏览器原生跳过屏外块的渲染，滚动是原生的，不存在虚拟列表那种量高回改 scrollTop 的抽搐。
const TranscriptRow = memo(function TranscriptRow({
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
 * 图（`【图】说明`）前面挂一个「图」字小签。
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

export function TranscriptPanel({
  videoId,
  subtitleMissing = null,
}: {
  videoId: string;
  /** 下载时没拿到字幕的原因：顶上说明这份文稿是语音识别生成的，可以点掉。 */
  subtitleMissing?: SubtitleMissing | null;
}) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const [missingDismissed, setMissingDismissed] = useState(false);
  const missingNote =
    subtitleMissing && !missingDismissed ? t(`transcript.subtitleMissing.${subtitleMissing}`) : null;
  const dismissMissing = () => {
    setMissingDismissed(true);
    void ipc.videos
      .dismissSubtitleMissing(videoId)
      .then(() => qc.invalidateQueries({ queryKey: qk.videos.all() }))
      .catch(() => {});
  };
  const transcriptQuery = useQuery(queries.transcripts(videoId));
  const segments = transcriptQuery.data ?? EMPTY_SEGMENTS;
  const requestSeek = usePlayer((s) => s.requestSeek);
  // 精华版开着时，水分段里的句子变淡，并在每段第一句上标出理由（与播放器同一份数据）。
  const highlightMode = useHighlightPrefs((state) => state.mode);
  const highlightStrength = useHighlightPrefs((state) => state.strength);
  const keptFillers = useHighlightPrefs((state) => state.kept[videoId]);
  const { data: highlightData } = useQuery({
    queryKey: qk.artifact("highlights", videoId),
    queryFn: () => ipc.ai.getHighlights(videoId),
    enabled: highlightMode !== "off",
  });
  const fillerRows = useMemo(() => {
    const rows = new Map<number, { reason: string; segmentStart: number; startMs?: number }>();
    if (highlightMode === "off" || !highlightData) return rows;
    const active = activeSegments(highlightData, highlightStrength, keptFillers ?? []);
    let cursor = 0;
    segments.forEach((row, index) => {
      while (cursor < active.length && active[cursor].end_ms <= row.start_ms) cursor += 1;
      const filler = active[cursor];
      if (!filler || row.start_ms < filler.start_ms) return;
      const reason = filler.reason || t(`highlights.kind.${filler.kind}`);
      const first = rows.get(index - 1)?.segmentStart !== filler.start_ms;
      rows.set(index, {
        reason,
        segmentStart: filler.start_ms,
        ...(first ? { startMs: filler.start_ms } : {}),
      });
    });
    return rows;
  }, [highlightData, highlightMode, highlightStrength, keptFillers, segments, t]);
  const keepFiller = useCallback(
    (startMs: number) => useHighlightPrefs.getState().keep(videoId, startMs),
    [videoId],
  );
  // 字幕翻译：译文存在本地库里，播放器字幕和这里的双语文稿共用。
  const captionMode = useCaptionPrefs((s) => s.mode);
  const translationLang = useTranslationLang(segments);
  const setTranslationLang = useCaptionPrefs((s) => s.setLang);
  const setCaptionMode = useCaptionPrefs((s) => s.setMode);
  const translationsQuery = useQuery({
    queryKey: qk.translations(videoId, translationLang),
    queryFn: () => ipc.translation.list(videoId, translationLang),
  });
  const translationByIdx = useMemo(
    () => new Map((translationsQuery.data ?? []).map((row) => [row.segment_idx, row.text])),
    [translationsQuery.data],
  );
  const [translateProgress, setTranslateProgress] = useState<TranslateProgress | null>(null);
  const translateRequest = useRef<string | null>(null);
  // 翻完写一行结果（新翻几句、改了几句、术语表加了几条），点「知道了」收起；用户自己停的不报错。
  const [translateResult, setTranslateResult] = useState<TranslateOutcome | null>(null);
  const [translateStopped, setTranslateStopped] = useState(false);
  const [glossaryOpen, setGlossaryOpen] = useState(false);
  const translate = useMutation({
    mutationFn: () => {
      const requestId = crypto.randomUUID();
      translateRequest.current = requestId;
      setTranslateProgress(null);
      setTranslateResult(null);
      setTranslateStopped(false);
      return ipc.translation.run(videoId, translationLang, requestId, setTranslateProgress);
    },
    onSuccess: (outcome) => {
      setTranslateResult(outcome);
      // 翻完直接切到双语，免得用户还要去找开关。
      if (useCaptionPrefs.getState().mode === "original") setCaptionMode("bilingual");
    },
    onSettled: () => {
      translateRequest.current = null;
      setTranslateProgress(null);
      void qc.invalidateQueries({ queryKey: qk.translations(videoId, translationLang) });
      void qc.invalidateQueries({ queryKey: qk.glossary(videoId, translationLang) });
    },
  });
  const resetTranslate = translate.reset;
  useEffect(() => {
    // 换了视频或语言，上一次的结果和报错不再相关。
    setTranslateResult(null);
    resetTranslate();
  }, [videoId, translationLang, resetTranslate]);
  const scrollerRef = useRef<HTMLDivElement>(null);
  // 用户手动滚动时间戳：其后一小段窗口内暂停「跟随播放自动居中」，避免与手滚打架而抽搐。
  const userScrollRef = useRef(0);
  const [editingId, setEditingId] = useState<number | null>(null);
  const [draft, setDraft] = useState("");
  // 就地追问：文稿里选中文字后，在选区上方浮出「问 AI」按钮。
  const [askAnchor, setAskAnchor] = useState<{
    left: number;
    top: number;
    /** 选区下沿：上方放不下时工具条翻到选区下面。 */
    bottom: number;
    text: string;
    startMs: number | null;
    segmentText: string | null;
    /** 选区覆盖的句子从哪到哪：「复读这段」用。 */
    loop: { startMs: number; endMs: number } | null;
  } | null>(null);
  // 挖空成卡成功后短暂提示。
  // 划选操作完成后的就地提示（已加入复习 / 已摘到笔记），一会儿自动消失。
  const [notice, setNotice] = useState<string | null>(null);
  const noticeTimer = useRef<number | undefined>(undefined);
  const showNotice = useCallback((message: string) => {
    window.clearTimeout(noticeTimer.current);
    setNotice(message);
    noticeTimer.current = window.setTimeout(() => setNotice(null), 1600);
  }, []);
  useEffect(() => () => window.clearTimeout(noticeTimer.current), []);
  // 跟随播放的活动行下标。只在「跨段」时更新（见下方订阅），不随每个进度 tick 重渲染。
  const [activeRowIndex, setActiveRowIndex] = useState(-1);
  // 「跟随播放」显式开关：默认开。手滚暂停跟随的隐式行为保留，开关是显式覆盖——
  // 想钉住某处看别处时不被打断，而不是等 4 秒超时。
  const [followEnabled, setFollowEnabled] = useState(true);
  // 文稿内搜索：open 后出现搜索行；命中高亮 + 上一处/下一处跳转。
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [matchIndex, setMatchIndex] = useState(0);
  const searchTriggerRef = useRef<HTMLButtonElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const restoreSearchFocusRef = useRef(false);
  const editOriginIdRef = useRef<number | null>(null);
  const editOriginalTextRef = useRef("");
  const restoreEditFocusRef = useRef(false);
  const updatePendingRef = useRef(false);
  // 高亮词用 deferred：打字时不逐键重渲染整表（上千行），松手后一次收敛。
  const deferredHighlight = useDeferredValue(searchQuery.trim().toLocaleLowerCase());

  // 仅渲染非空分段：空段是纠错清空的语气词，原本也不显示（且无法被点开编辑）。
  const rows = useMemo(
    () =>
      segments
        .filter((segment) => segment.text.trim() !== "")
        .sort((a, b) => a.start_ms - b.start_ms),
    [segments],
  );
  // 文字教材的「文稿」是书里的原文（位置是页码）：没有字幕可导、没有区间复读，
  // 也不导出成 SRT / VTT。
  const isDocument = rows.length > 0 && isDocumentMs(rows[0].start_ms);
  // 按块分组，块级 content-visibility（见 CHUNK_SIZE 注释）。
  const chunks = useMemo(() => {
    const out: TranscriptSegment[][] = [];
    for (let i = 0; i < rows.length; i += CHUNK_SIZE) {
      out.push(rows.slice(i, i + CHUNK_SIZE));
    }
    return out;
  }, [rows]);

  const update = useMutation({
    mutationFn: ({ id, text }: { id: number; text: string }) =>
      ipc.transcripts.update(id, text),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: qk.transcripts(videoId) });
      setEditingId(null);
    },
    onSettled: () => {
      updatePendingRef.current = false;
    },
  });
  const resetUpdateRef = useRef(update.reset);
  resetUpdateRef.current = update.reset;

  // memo 化行的稳定回调：身份不变，非活动行才不会因父组件重渲染而跟着重渲染。
  const startEdit = useCallback((id: number, text: string) => {
    editOriginIdRef.current = id;
    editOriginalTextRef.current = text;
    restoreEditFocusRef.current = false;
    resetUpdateRef.current();
    setEditingId(id);
    setDraft(text);
  }, []);
  const cancelEdit = useCallback(() => {
    // 保存已经交给后端后不能让返回/取消把编辑器先撤掉，否则失败时草稿和重试入口都会丢失。
    if (updatePendingRef.current) return;
    restoreEditFocusRef.current = true;
    setEditingId(null);
  }, []);
  useEffect(() => {
    if (editingId != null || !restoreEditFocusRef.current) return;
    restoreEditFocusRef.current = false;
    const id = editOriginIdRef.current;
    if (id == null) return;
    document.querySelector<HTMLButtonElement>(`[data-transcript-edit-id="${id}"]`)?.focus();
  }, [editingId]);
  function save() {
    if (editingId == null || updatePendingRef.current) return;
    updatePendingRef.current = true;
    update.mutate({ id: editingId, text: draft });
  }
  const editDirty = editingId != null && draft !== editOriginalTextRef.current;

  // 跟随播放：订阅进度，只在活动行真正变化时 setState，避免每个 tick 重渲染可见行。
  useEffect(() => {
    const compute = (ms: number) => {
      const idx = findActiveSegmentIndex(rows, ms);
      setActiveRowIndex((prev) => (prev === idx ? prev : idx));
    };
    compute(usePlayer.getState().currentMs);
    return usePlayer.subscribe((state, previousState) => {
      if (state.currentMs !== previousState.currentMs) compute(state.currentMs);
    });
  }, [rows]);

  // 手动滚动打时间戳：wheel / 触摸滑动 / 滚动条拖拽 / 键盘翻页都算。程序化 scrollTo
  // 不触发这些事件，只捕获真实手滚。滚动条拖拽不产生 wheel，只能靠「pointer 按住期间
  // 出现的 scroll 事件」识别（见 onScroll）。
  // 依赖 hasRows：字幕异步到达前 scroller 尚未挂载（组件早退），到达后需重跑本效果补挂监听。
  const pointerDownRef = useRef(false);
  const hasRows = rows.length > 0;
  useEffect(() => {
    const el = scrollerRef.current;
    if (!el) return;
    const mark = () => {
      userScrollRef.current = Date.now();
    };
    const pointerDown = () => {
      pointerDownRef.current = true;
    };
    const pointerUp = () => {
      pointerDownRef.current = false;
    };
    el.addEventListener("wheel", mark, { passive: true });
    el.addEventListener("touchmove", mark, { passive: true });
    el.addEventListener("pointerdown", pointerDown, { passive: true });
    el.addEventListener("keydown", mark);
    window.addEventListener("pointerup", pointerUp, { passive: true });
    // 触屏上手指滑动列表时，浏览器接管滚动、只发 pointercancel 不发 pointerup：不一起收的话
    // 「按住」一直为真，之后自动居中自己引起的滚动也被当成手滚，跟随播放就断断续续。
    window.addEventListener("pointercancel", pointerUp, { passive: true });
    return () => {
      el.removeEventListener("wheel", mark);
      el.removeEventListener("touchmove", mark);
      el.removeEventListener("pointerdown", pointerDown);
      el.removeEventListener("keydown", mark);
      window.removeEventListener("pointerup", pointerUp);
      window.removeEventListener("pointercancel", pointerUp);
    };
  }, [hasRows]);

  // 活动行居中。被跟随播放与搜索跳转共用。
  //
  // 文稿按块 content-visibility：没画过的块只占一个估计高度（1200px）。远距离跳转时，
  // 按估计算出的目标与块真正画出来后的位置对不上——平滑滚过去会停在几分钟之前的地方。
  // 所以远跳直接定位、再逐帧量一次纠偏直到对准；近处（周边块已画好、量得准）才平滑滚。
  const centerOnRow = useCallback(
    (rowIndex: number) => {
      const scroller = scrollerRef.current;
      if (!scroller) return;
      const targetTop = () => {
        const row = scroller.querySelector<HTMLElement>(`[data-row="${rowIndex}"]`);
        if (!row) return null;
        const sRect = scroller.getBoundingClientRect();
        const rRect = row.getBoundingClientRect();
        const target =
          scroller.scrollTop +
          (rRect.top - sRect.top) -
          (scroller.clientHeight - row.clientHeight) / 2;
        return Math.max(0, target);
      };
      const top = targetTop();
      if (top == null) return;
      const reduceMotion =
        typeof window.matchMedia === "function" &&
        window.matchMedia("(prefers-reduced-motion: reduce)").matches;
      const far = Math.abs(top - scroller.scrollTop) > scroller.clientHeight * 1.5;
      if (!far && !reduceMotion && typeof scroller.scrollTo === "function") {
        scroller.scrollTo({ top, behavior: "smooth" });
        return;
      }
      const jump = (y: number) => {
        if (typeof scroller.scrollTo === "function") scroller.scrollTo({ top: y, behavior: "auto" });
        else scroller.scrollTop = y;
      };
      jump(top);
      let lastTarget = top;
      let corrections = 0;
      const correct = () => {
        const next = targetTop();
        if (next == null || Math.abs(next - lastTarget) <= 1 || corrections++ >= 6) return;
        lastTarget = next;
        jump(next);
        requestAnimationFrame(correct);
      };
      requestAnimationFrame(correct);
    },
    [],
  );

  // 跟随播放：活动行变化时放回视区中线（编辑时不打扰用户）。刚手动滚过则暂停；
  // 关闭开关后完全不跟随——手滚暂停的隐式行为叠加在显式开关之上。
  useEffect(() => {
    if (!followEnabled || activeRowIndex < 0 || editingId != null) return;
    if (Date.now() - userScrollRef.current < FOLLOW_PAUSE_MS) return;
    centerOnRow(activeRowIndex);
  }, [followEnabled, activeRowIndex, editingId, centerOnRow]);

  // 译文晚于居中到达：上方每行都多出一行译文，当前句被挤离中线。跟随时随即再对准一次。
  const showsTranslation = captionMode !== "original";
  useEffect(() => {
    if (!showsTranslation || translationByIdx.size === 0) return;
    if (!followEnabled || activeRowIndex < 0 || editingId != null) return;
    if (Date.now() - userScrollRef.current < FOLLOW_PAUSE_MS) return;
    requestAnimationFrame(() => centerOnRow(activeRowIndex));
    // 只在译文内容变化时触发；活动行变化已由上面的跟随负责。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [translationByIdx, showsTranslation]);

  // 重新开启跟随：立即回到当前句，而不是等下一次换句才动。
  function setFollow(next: boolean) {
    setFollowEnabled(next);
    if (next) {
      userScrollRef.current = 0;
      requestAnimationFrame(() => centerOnRow(activeRowIndex));
    }
  }

  // 搜索命中行（在 rows 里的下标）；打开搜索后打开自动聚焦。
  const searchMatches = useMemo(() => {
    if (!deferredHighlight) return [];
    return rows.reduce<number[]>((acc, row, index) => {
      if (row.text.toLocaleLowerCase().includes(deferredHighlight)) acc.push(index);
      return acc;
    }, []);
  }, [rows, deferredHighlight]);
  useEffect(() => setMatchIndex(0), [deferredHighlight]);
  useEffect(() => {
    if (searchOpen) {
      searchInputRef.current?.focus();
      return;
    }
    if (!restoreSearchFocusRef.current) return;
    restoreSearchFocusRef.current = false;
    searchTriggerRef.current?.focus();
  }, [searchOpen]);

  const closeSearch = useCallback((clearQuery = false) => {
    restoreSearchFocusRef.current = true;
    setSearchOpen(false);
    if (clearQuery) setSearchQuery("");
  }, []);

  function jumpToMatch(index: number) {
    if (searchMatches.length === 0) return;
    const clamped = (index + searchMatches.length) % searchMatches.length;
    setMatchIndex(clamped);
    centerOnRow(searchMatches[clamped]);
  }

  // 滚动位置恢复：每个视频各恢复一次（组件被 TabsPanel 保活，换视频只变 prop 不重挂，
  // 必须按 videoId 重读、重恢复，否则新视频既不恢复位置、又会被写入旧视频的 scrollTop）。
  // 滚动时节流写入，切走 / 换视频时再补一次。
  const savedScrollTop = useRef(0);
  const restoredForRef = useRef<string | null>(null);
  const saveTimer = useRef<number | undefined>(undefined);
  useEffect(() => {
    if (restoredForRef.current === videoId) return;
    const saved = readVideoResumeState(videoId);
    // 切视频不能继承上一视频的手滚暂停窗口；但恢复了非零位置时，把恢复本身视作
    // 一次用户定位，避免紧随其后的活动句更新立刻把保存位置抢走。
    userScrollRef.current = saved.transcriptScrollTop > 0 ? Date.now() : 0;
    // 先记下本视频已存的值：即使字幕还没加载就切走，卸载写入也只会原值写回，不会污染。
    savedScrollTop.current = saved.transcriptScrollTop;
    if (rows.length === 0) return;
    const scroller = scrollerRef.current;
    if (!scroller) return;
    // 旧版虚拟列表存的是顶部行号：换算成该行的像素偏移，一次性迁移后清零。
    if (saved.transcriptScrollTop === 0 && saved.transcriptTopIndex > 0) {
      const row = scroller.querySelector<HTMLElement>(
        `[data-row="${Math.min(saved.transcriptTopIndex, rows.length - 1)}"]`,
      );
      if (row) {
        savedScrollTop.current = Math.max(
          0,
          scroller.scrollTop +
            row.getBoundingClientRect().top -
            scroller.getBoundingClientRect().top,
        );
        writeVideoResumeState(videoId, {
          transcriptScrollTop: savedScrollTop.current,
          transcriptTopIndex: 0,
        });
      }
    }
    scroller.scrollTop = savedScrollTop.current;
    restoredForRef.current = videoId;
  }, [videoId, rows.length]);
  useEffect(() => {
    return () => {
      if (saveTimer.current) {
        window.clearTimeout(saveTimer.current);
        // 必须归位：否则换视频后 onScroll 一直以为有定时器在跑，节流写入永久失效。
        saveTimer.current = undefined;
      }
      writeVideoResumeState(videoId, {
        transcriptScrollTop: savedScrollTop.current,
      });
    };
  }, [videoId]);

  function onScroll() {
    const scroller = scrollerRef.current;
    if (!scroller) return;
    // pointer 按住期间的滚动 = 拖滚动条（wheel/touchmove 捕获不到），也算手动滚动。
    if (pointerDownRef.current) userScrollRef.current = Date.now();
    savedScrollTop.current = scroller.scrollTop;
    if (saveTimer.current) return;
    saveTimer.current = window.setTimeout(() => {
      saveTimer.current = undefined;
      writeVideoResumeState(videoId, {
        transcriptScrollTop: savedScrollTop.current,
      });
    }, 400);
  }

  // 选区结束（抬手）后计算「问 AI」浮层锚点：取选中文本 + 选区所在句的时间戳。
  function refreshAskAnchor() {
    const sel = window.getSelection();
    const scroller = scrollerRef.current;
    if (!sel || sel.isCollapsed || !scroller) {
      setAskAnchor(null);
      return;
    }
    const text = sel.toString().trim();
    if (!text || !sel.anchorNode || !scroller.contains(sel.anchorNode)) {
      setAskAnchor(null);
      return;
    }
    const anchorEl =
      sel.anchorNode.nodeType === Node.ELEMENT_NODE
        ? (sel.anchorNode as Element)
        : sel.anchorNode.parentElement;
    const rowEl = anchorEl?.closest<HTMLElement>("[data-row]");
    const index = rowEl ? Number(rowEl.getAttribute("data-row")) : -1;
    const seg = index >= 0 ? rows[index] : undefined;
    const startMs = seg ? seg.start_ms : null;
    // 选区可能跨好几句（从下往上划也行）：取两头所在句，复读整段。
    const focusEl =
      sel.focusNode && sel.focusNode.nodeType === Node.ELEMENT_NODE
        ? (sel.focusNode as Element)
        : (sel.focusNode?.parentElement ?? null);
    const focusRow = focusEl?.closest<HTMLElement>("[data-row]");
    const focusIndex = focusRow ? Number(focusRow.getAttribute("data-row")) : index;
    const first = rows[Math.min(index, focusIndex)];
    const last = rows[Math.max(index, focusIndex)];
    const rect = sel.getRangeAt(0).getBoundingClientRect();
    setAskAnchor({
      left: rect.left + rect.width / 2,
      top: rect.top,
      bottom: rect.bottom,
      text,
      startMs,
      segmentText: seg ? seg.text : null,
      loop: !isDocumentMs(first?.start_ms ?? 0) && index >= 0 && first && last ? { startMs: first.start_ms, endMs: last.end_ms } : null,
    });
  }

  const askBarRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const bar = askBarRef.current;
    if (!bar || !askAnchor) return;
    const { width, height } = bar.getBoundingClientRect();
    bar.style.left = `${clampLeft(askAnchor.left - width / 2, width, 8)}px`;
    const above = askAnchor.top - 6 - height;
    bar.style.top = `${above >= screenInsets().top + 8 ? above : askAnchor.bottom + 6}px`;
  }, [askAnchor]);

  const closeAskAnchor = useCallback((restoreFocus = false) => {
    window.getSelection()?.removeAllRanges();
    setAskAnchor(null);
    if (restoreFocus) {
      queueMicrotask(() => scrollerRef.current?.focus());
    }
  }, []);

  // 挖空成卡：把所选词在其所在句里挖空，做成 cloze 复习卡。
  const addCloze = useMutation({
    mutationFn: (vars: { front: string; back: string; startMs: number | null }) =>
      ipc.srs.addCard(videoId, "cloze", vars.front, vars.back, vars.startMs),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: qk.srs.countDue() });
      showNotice(t("transcript.addedToReview"));
    },
  });

  // 摘到笔记：选中的文字作为引用追加到笔记末尾，带上所在句的时间戳（点它跳回原处）。
  // 「存到 Obsidian」：这一句（带回到视频那一秒的链接）追加到这一讲那篇的「摘录」一节。
  const obsidianWritable = useObsidianWritable();
  const clipToObsidian = useMutation({
    mutationFn: (vars: { text: string; startMs: number | null }) =>
      ipc.obsidian.saveClip(videoId, vars.text, vars.startMs),
    onSuccess: (result) => showNotice(t("transcript.savedToObsidian", { path: result.path })),
    onError: (error) => showNotice(t("transcript.saveToObsidianFailed", { error: humanizeError(error) })),
  });

  const quoteToNotes = useMutation({
    mutationFn: (vars: { text: string; startMs: number | null }) =>
      notesCoordinator.appendAnswer(
        videoId,
        `> ${vars.text.replace(/\s*\n\s*/g, " ")}${vars.startMs != null ? ` [${formatMs(vars.startMs)}]` : ""}`,
      ),
    onSuccess: () => showNotice(t("transcript.quotedToNotes")),
    onError: () => showNotice(t("transcript.quoteToNotesFailed")),
  });

  // 导入字幕文件（SRT / VTT / ASS / SSA）：没有文稿时直接选文件；已有文稿先确认会被替换。
  // 从画面读字幕（硬字幕 OCR，只有桌面）：同一个入口的第二项，同样先确认替换。
  const subtitleInputRef = useRef<HTMLInputElement>(null);
  const importTriggerRef = useRef<HTMLButtonElement>(null);
  const [importMenuOpen, setImportMenuOpen] = useState(false);
  const [confirmReplace, setConfirmReplace] = useState<"file" | "screen" | "resegment" | null>(null);
  const canReadScreen = !isMobile();
  const importSubtitle = useMutation({
    mutationFn: (file: File) => ipc.transcripts.importSubtitle(videoId, file),
    onSuccess: (count) => {
      void qc.invalidateQueries({ queryKey: qk.transcripts(videoId) });
      void qc.invalidateQueries({ queryKey: qk.videos.all() });
      void qc.invalidateQueries({ queryKey: qk.pipelineJobs(videoId) });
      showNotice(t("transcript.importSubtitleDone", { count }));
    },
  });
  // 进度、「按了停止」都记着是哪一讲的：面板换讲不重挂，别把上一讲的进度显示到这一讲上。
  const [screenProgressOf, setScreenProgressOf] = useState<{
    videoId: string;
    progress: HardSubProgress;
  } | null>(null);
  const screenProgress = screenProgressOf?.videoId === videoId ? screenProgressOf.progress : null;
  // 按了停止：后端以「已停止」结束，不当成出错。
  const [screenStoppedFor, setScreenStoppedFor] = useState<string | null>(null);
  const screenStopped = screenStoppedFor === videoId;
  // 从画面读字幕要跑好几分钟，读的时候可以切去别的讲。mutationKey 带上视频：切走后这次读取
  // 的回调还按原来那一讲走，这一讲的面板也不会显示别的讲的进度、按停止停到别的讲上。
  // 「在读」从 mutation 缓存里按视频查，切回来还看得到。
  const hardSubKey = ["transcript", "read-hard-subtitles", videoId] as const;
  const readScreen = useMutation({
    mutationKey: hardSubKey,
    mutationFn: () => {
      const id = videoId;
      setScreenStoppedFor(null);
      setScreenProgressOf(null);
      return ipc.transcripts.readHardSubtitles(id, (progress) =>
        setScreenProgressOf({ videoId: id, progress }),
      );
    },
    onSuccess: (count) => showNotice(t("transcript.readScreenDone", { count })),
    onSettled: () => {
      setScreenProgressOf((current) => (current?.videoId === videoId ? null : current));
      void qc.invalidateQueries({ queryKey: qk.transcripts(videoId) });
      void qc.invalidateQueries({ queryKey: qk.videos.all() });
      void qc.invalidateQueries({ queryKey: qk.pipelineJobs(videoId) });
    },
  });
  const readingScreen =
    useMutationState({ filters: { mutationKey: hardSubKey, exact: true, status: "pending" } })
      .length > 0;
  // 按意思重新断句：大模型只说在哪儿断，字不改。断在半句话中间的接起来、太长的拆开。
  const resegmentKey = ["transcript", "resegment", videoId] as const;
  const resegment = useMutation({
    mutationKey: resegmentKey,
    mutationFn: () => ipc.transcripts.resegment(videoId),
    onSuccess: (outcome) => {
      if (outcome.kind === "applied") {
        showNotice(t("transcript.resegmentDone", { before: outcome.before, after: outcome.after }));
      } else {
        showNotice(t("transcript.resegmentUnchanged"));
      }
    },
    onSettled: () => {
      void qc.invalidateQueries({ queryKey: qk.transcripts(videoId) });
      void qc.invalidateQueries({ queryKey: qk.translationsOfVideo(videoId) });
    },
  });
  const resegmenting =
    useMutationState({ filters: { mutationKey: resegmentKey, exact: true, status: "pending" } })
      .length > 0;
  const subtitleBusy = importSubtitle.isPending || readingScreen || resegmenting;
  const pickSubtitle = () => {
    importSubtitle.reset();
    subtitleInputRef.current?.click();
  };
  const startReplace = (kind: "file" | "screen" | "resegment") => {
    setImportMenuOpen(false);
    if (kind === "resegment") resegment.reset();
    if (rows.length > 0) setConfirmReplace(kind);
    else if (kind === "file") pickSubtitle();
    else readScreen.mutate();
  };
  const stopReadScreen = () => {
    setScreenStoppedFor(videoId);
    void ipc.transcripts.cancelHardSubtitles(videoId);
  };
  const screenStatus = (() => {
    if (!screenProgress) return t("transcript.readScreenStarting");
    const { phase, done, total } = screenProgress;
    const percent = total > 0 ? Math.min(100, Math.round((done / total) * 100)) : 0;
    switch (phase) {
      case "locate":
        return t("transcript.readScreenLocate");
      case "scan":
        return t("transcript.readScreenScan", { percent });
      case "read":
        return t("transcript.readScreenRead", { done, total });
      case "correct":
        return t("transcript.readScreenCorrect", { percent });
    }
  })();
  const confirmingScreen = confirmReplace === "screen";
  const confirmText = {
    file: {
      title: "transcript.importSubtitleConfirmTitle",
      body: "transcript.importSubtitleConfirm",
      go: "transcript.importSubtitleChoose",
    },
    screen: {
      title: "transcript.readScreenConfirmTitle",
      body: "transcript.readScreenConfirm",
      go: "transcript.readScreenStart",
    },
    resegment: {
      title: "transcript.resegmentConfirmTitle",
      body: "transcript.resegmentConfirm",
      go: "transcript.resegmentStart",
    },
  }[confirmReplace ?? "file"];
  const subtitleImport = (
    <>
      <input
        ref={subtitleInputRef}
        type="file"
        // iOS 按 UTI 过滤，不认识 .srt / .vtt 会把文件全置灰；手机上不限类型，交给后端判断。
        accept={isMobile() ? undefined : ".srt,.vtt,.ass,.ssa"}
        className="hidden"
        tabIndex={-1}
        aria-hidden="true"
        data-testid="subtitle-file-input"
        onChange={(event) => {
          const file = event.target.files?.[0];
          event.target.value = "";
          if (file) importSubtitle.mutate(file);
        }}
      />
      <Modal
        open={confirmReplace !== null}
        onOpenChange={(open) => {
          if (!open) setConfirmReplace(null);
        }}
        title={t(confirmText.title)}
        icon={
          confirmReplace === "resegment" ? (
            <WrapText className="h-4 w-4 text-[var(--text-muted)]" />
          ) : confirmingScreen ? (
            <ScanText className="h-4 w-4 text-[var(--text-muted)]" />
          ) : (
            <FileUp className="h-4 w-4 text-[var(--text-muted)]" />
          )
        }
        description={t(confirmText.body)}
        size="sm"
      >
        <div className="mt-4 flex justify-end gap-2">
          <Button variant="ghost" size="sm" onClick={() => setConfirmReplace(null)}>
            {t("transcript.cancel")}
          </Button>
          <Button
            size="sm"
            onClick={() => {
              setConfirmReplace(null);
              if (confirmReplace === "resegment") resegment.mutate();
              else if (confirmingScreen) readScreen.mutate();
              else pickSubtitle();
            }}
          >
            {t(confirmText.go)}
          </Button>
        </div>
      </Modal>
    </>
  );
  // 工具条的字幕菜单：导入字幕文件、从画面读字幕（只有桌面）、按意思重新断句。
  // 没有文稿时工具条不出现，空状态里的按钮直接选文件。
  const importMenu = importMenuOpen ? (
    <Menu
      aria-label={t("transcript.importSubtitle")}
      onClose={() => setImportMenuOpen(false)}
      triggerRef={importTriggerRef}
      className="absolute right-0 top-full z-30 mt-1 w-max min-w-[200px]"
    >
      <MenuItem className="flex items-center gap-2" onClick={() => startReplace("file")}>
        <FileUp className="h-3.5 w-3.5" aria-hidden="true" />
        {t("transcript.importSubtitleFile")}
      </MenuItem>
      {canReadScreen && (
        <MenuItem className="flex items-center gap-2" onClick={() => startReplace("screen")}>
          <ScanText className="h-3.5 w-3.5" aria-hidden="true" />
          {t("transcript.readScreen")}
        </MenuItem>
      )}
      <MenuSeparator />
      <MenuItem className="flex items-center gap-2" onClick={() => startReplace("resegment")}>
        <WrapText className="h-3.5 w-3.5" aria-hidden="true" />
        {t("transcript.resegment")}
      </MenuItem>
    </Menu>
  ) : null;
  const importErrorNote = importSubtitle.isError ? (
    <ErrorNote
      className="mx-3 my-2"
      error={importSubtitle.error}
      onRetry={pickSubtitle}
    />
  ) : readScreen.isError && !screenStopped ? (
    <ErrorNote
      className="mx-3 my-2"
      error={readScreen.error}
      onRetry={() => readScreen.mutate()}
    />
  ) : resegment.isError ? (
    <ErrorNote
      className="mx-3 my-2"
      error={resegment.error}
      onRetry={() => resegment.mutate()}
    />
  ) : null;
  const screenStrip = readingScreen ? (
    <div
      role="status"
      className="flex flex-none items-center gap-2 border-b border-[var(--border-subtle)] px-3 py-1.5 text-xs text-[var(--text-muted)]"
    >
      <ScanText aria-hidden="true" className="h-3.5 w-3.5 flex-none text-[var(--text-faint)]" />
      <span className="min-w-0 flex-1 truncate tabular-nums">
        {t("transcript.readScreenRunning")}
        {" · "}
        {screenStatus}
      </span>
      <Button variant="ghost" size="sm" onClick={stopReadScreen} disabled={screenStopped}>
        {t("transcript.readScreenStop")}
      </Button>
    </div>
  ) : resegmenting ? (
    <div
      role="status"
      className="flex flex-none items-center gap-2 border-b border-[var(--border-subtle)] px-3 py-1.5 text-xs text-[var(--text-muted)]"
    >
      <WrapText aria-hidden="true" className="h-3.5 w-3.5 flex-none text-[var(--text-faint)]" />
      <span className="min-w-0 flex-1 truncate">{t("transcript.resegmentRunning")}</span>
    </div>
  ) : null;

  if (transcriptQuery.isPending) {
    return <TextSkeleton lines={6} label={t("transcript.loading")} />;
  }

  if (transcriptQuery.isError) {
    return (
      <ErrorNote
        className="m-4"
        error={transcriptQuery.error}
        onRetry={() => void transcriptQuery.refetch()}
      />
    );
  }

  if (rows.length === 0) {
    return (
      <div className="flex h-full flex-col">
        {screenStrip}
        {importErrorNote}
        <div className="min-h-0 flex-1">
          <PanelEmptyState
            title={t("transcript.emptyTitle")}
            description={missingNote ?? t("transcript.emptyDescription")}
            action={
              <div className="flex flex-wrap items-center justify-center gap-2">
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => startReplace("file")}
                  disabled={subtitleBusy}
                >
                  <FileUp aria-hidden="true" className="h-4 w-4" />
                  {importSubtitle.isPending
                    ? t("transcript.importingSubtitle")
                    : t("transcript.importSubtitle")}
                </Button>
                {canReadScreen && (
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() => startReplace("screen")}
                    disabled={subtitleBusy}
                    title={t("transcript.readScreenTitle")}
                  >
                    <ScanText aria-hidden="true" className="h-4 w-4" />
                    {t("transcript.readScreen")}
                  </Button>
                )}
              </div>
            }
          />
        </div>
        {subtitleImport}
      </div>
    );
  }

  const translateLabel = !translate.isPending
    ? t("transcript.translate")
    : translateProgress?.phase === "glossary"
      ? t("transcript.translateGlossaryPhase")
      : translateProgress && translateProgress.total > 0
        ? t(
            translateProgress.phase === "polish"
              ? "transcript.translatePolishProgress"
              : "transcript.translateProgress",
            { done: translateProgress.done, total: translateProgress.total },
          )
        : t("transcript.translating");
  const translateLangLabel = t(`transcript.translateLangs.${translationLang}`);
  const translateSummary = translateResult
    ? (
        [
          ["translated", translateResult.translated],
          ["polished", translateResult.polished],
          ["termsAdded", translateResult.termsAdded],
        ] as const
      )
        .filter(([, count]) => count > 0)
        .map(([key, count]) => t(`transcript.translateSummary.${key}`, { count }))
        .join(t("transcript.translateSummary.sep")) || t("transcript.translateSummary.upToDate")
    : null;
  const translateStrip =
    translate.isError && !translateStopped ? (
      <ErrorNote className="mx-3 my-2" error={translate.error} onRetry={() => translate.mutate()} />
    ) : translateSummary ? (
      <div
        role="status"
        className="flex flex-none flex-wrap items-center gap-x-2 gap-y-1 border-b border-[var(--border-subtle)] px-3 py-1.5 text-xs text-[var(--text-muted)]"
      >
        <Languages aria-hidden="true" className="h-3.5 w-3.5 flex-none text-[var(--text-faint)]" />
        <span className="min-w-[14em] flex-1 tabular-nums">{translateSummary}</span>
        <div className="ml-auto flex items-center gap-1">
          <Button variant="ghost" size="sm" onClick={() => setGlossaryOpen(true)}>
            {t("transcript.glossaryOpen")}
          </Button>
          <Button variant="ghost" size="sm" onClick={() => setTranslateResult(null)}>
            {t("transcript.translateSummaryDismiss")}
          </Button>
        </div>
      </div>
    ) : null;

  return (
    <div className="flex h-full flex-col text-[var(--text-normal)]">
      <div className="flex flex-none flex-col border-b border-[var(--border-subtle)]">
        {/* 工具条按自身宽度（面板可拖 384–720）取舍：状态文字只在够宽时显示，再窄「翻译」
            只留图标；按钮文字一律不折行（原先挤到「跟/随」「翻/译」逐字竖排）。 */}
        <div className="@container flex items-center gap-2 px-3 py-1.5 text-xs">
          <button
            type="button"
            onClick={() => setFollow(!followEnabled)}
            aria-pressed={followEnabled}
            title={followEnabled ? t("transcript.followOff") : t("transcript.followOn")}
            className={`ca-touch-44 inline-flex flex-none items-center gap-1 whitespace-nowrap rounded px-1.5 py-1 font-medium transition-colors ${
              followEnabled
                ? "text-[var(--accent-text)]"
                : "text-[var(--text-muted)] hover:text-[var(--text-normal)]"
            }`}
          >
            {followEnabled ? (
              <LocateFixed aria-hidden="true" className="h-3.5 w-3.5" />
            ) : (
              <Locate aria-hidden="true" className="h-3.5 w-3.5" />
            )}
            {t("transcript.follow")}
          </button>
          <span className="hidden min-w-0 truncate text-[var(--text-faint)] @lg:block">
            {t("transcript.rowOf", { current: activeRowIndex + 1, total: rows.length })}
            {" · "}
            <TranscriptPosition />
          </span>
          <div className="ml-auto flex items-center gap-0.5">
            <GhostSelect
              aria-label={t("transcript.translateLang")}
              value={translationLang}
              disabled={translate.isPending}
              onChange={setTranslationLang}
              options={TRANSLATION_LANGS.map((lang) => ({
                value: lang,
                label: t(`transcript.translateLangs.${lang}`),
              }))}
            />
            <button
              type="button"
              onClick={() => {
                if (translate.isPending) {
                  setTranslateStopped(true);
                  if (translateRequest.current) void ipc.translation.cancel(translateRequest.current);
                } else {
                  translate.mutate();
                }
              }}
              title={translate.isPending ? t("transcript.translateStop") : t("transcript.translateTitle")}
              aria-label={translateLabel}
              className="ca-touch-44 inline-flex h-8 flex-none items-center gap-1 whitespace-nowrap rounded-md px-1.5 text-xs text-[var(--text-muted)] transition-colors hover:bg-[var(--surface-card-hover)] hover:text-[var(--text-strong)]"
            >
              <Languages aria-hidden="true" className="h-4 w-4" />
              <span aria-hidden="true" className="hidden @sm:inline">
                {translateLabel}
              </span>
            </button>
            <button
              type="button"
              onClick={() => setGlossaryOpen(true)}
              disabled={translate.isPending}
              aria-label={t("transcript.glossaryOpen")}
              title={t("transcript.glossaryOpenTitle")}
              // 手机上工具条放不下第七个按钮：窄于 28rem 时只从翻完那一行「术语表」打开。
              className="ca-touch-44 hidden h-8 w-8 flex-none place-items-center @md:grid rounded-md text-[var(--text-muted)] transition-colors hover:bg-[var(--surface-card-hover)] hover:text-[var(--text-strong)] disabled:opacity-50"
            >
              <BookA aria-hidden="true" className="h-4 w-4" />
            </button>
            <button
              ref={searchTriggerRef}
              type="button"
              onClick={() => {
                if (searchOpen) closeSearch();
                else setSearchOpen(true);
              }}
              aria-pressed={searchOpen}
              aria-label={searchOpen ? t("transcript.closeSearch") : t("transcript.searchInTranscript")}
              title={searchOpen ? t("transcript.closeSearch") : t("transcript.searchInTranscript")}
              className={`ca-touch-44 grid h-8 w-8 place-items-center rounded-md transition-colors ${
                searchOpen
                  ? "bg-[var(--accent-weak)] text-[var(--accent-text)]"
                  : "text-[var(--text-muted)] hover:bg-[var(--surface-card-hover)] hover:text-[var(--text-strong)]"
              }`}
            >
              <Search aria-hidden="true" className="h-4 w-4" />
            </button>
            {!isDocument && (
              <div className="relative flex-none">
                <button
                  ref={importTriggerRef}
                  type="button"
                  onClick={() => setImportMenuOpen((open) => !open)}
                  disabled={subtitleBusy}
                  aria-label={t("transcript.importSubtitle")}
                  aria-haspopup="menu"
                  aria-expanded={importMenuOpen}
                  title={t(canReadScreen ? "transcript.importSubtitleMenuTitle" : "transcript.subtitleMenuTitleMobile")}
                  className="ca-touch-44 grid h-8 w-8 place-items-center rounded-md text-[var(--text-muted)] transition-colors hover:bg-[var(--surface-card-hover)] hover:text-[var(--text-strong)] disabled:opacity-50"
                >
                  <FileUp aria-hidden="true" className="h-4 w-4" />
                </button>
                {importMenu}
              </div>
            )}
            <ExportMenu
              labelClassName="hidden @sm:inline"
              items={[
                ...(isDocument
                  ? []
                  : [
                      { label: t("transcript.srtExport"), run: () => ipc.export.subtitles(videoId, "srt"), mime: "application/x-subrip", saveAs: "subtitles.srt" },
                      { label: t("transcript.vttExport"), run: () => ipc.export.subtitles(videoId, "vtt"), mime: "text/vtt", saveAs: "subtitles.vtt" },
                    ]),
                { label: t("transcript.mdExport"), run: () => ipc.export.subtitles(videoId, "md"), mime: "text/markdown", saveAs: "transcript.md" },
                { label: t("transcript.txtExport"), run: () => ipc.export.subtitles(videoId, "txt"), mime: "text/plain", saveAs: "transcript.txt" },
                // 有译文才给双语：每句原文下面接一行译文，对照着看。
                ...(translationByIdx.size > 0
                  ? [
                      { label: t("transcript.srtBilingualExport", { lang: translateLangLabel }), run: () => ipc.export.subtitles(videoId, "srt", translationLang), mime: "application/x-subrip", saveAs: `subtitles.bilingual-${translationLang}.srt` },
                      { label: t("transcript.vttBilingualExport", { lang: translateLangLabel }), run: () => ipc.export.subtitles(videoId, "vtt", translationLang), mime: "text/vtt", saveAs: `subtitles.bilingual-${translationLang}.vtt` },
                      { label: t("transcript.mdBilingualExport", { lang: translateLangLabel }), run: () => ipc.export.subtitles(videoId, "md", translationLang), mime: "text/markdown", saveAs: `transcript.bilingual-${translationLang}.md` },
                    ]
                  : []),
              ]}
            />
          </div>
        </div>
        {searchOpen && (
          <div
            data-system-back-layer
            className="flex items-center gap-1.5 border-t border-[var(--border-subtle)] px-3 py-1.5 text-xs"
            onKeyDown={(event) => {
              if (event.key !== "Escape") return;
              event.preventDefault();
              event.stopPropagation();
              closeSearch();
            }}
          >
            <Search aria-hidden="true" className="h-3.5 w-3.5 flex-none text-[var(--text-faint)]" />
            <input
              ref={searchInputRef}
              type="search"
              aria-label={t("transcript.searchInTranscript")}
              value={searchQuery}
              onChange={(event) => setSearchQuery(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter" && !isImeComposing(event)) jumpToMatch(matchIndex + 1);
              }}
              placeholder={t("transcript.searchPlaceholder")}
              className="min-w-0 flex-1 rounded-md border border-[var(--border-subtle)] bg-[var(--surface-input)] px-2.5 py-1 text-sm text-[var(--text-strong)] placeholder:text-[var(--text-faint)] focus:border-[var(--focus-ring)] [&::-webkit-search-cancel-button]:appearance-none"
            />
            {deferredHighlight && searchMatches.length > 0 && (
              <span className="flex-none tabular-nums text-[var(--text-faint)]">
                {t("transcript.searchMatches", {
                  current: matchIndex + 1,
                  total: searchMatches.length,
                })}
              </span>
            )}
            <button
              type="button"
              onClick={() => jumpToMatch(matchIndex - 1)}
              disabled={searchMatches.length === 0}
              aria-label={t("transcript.previousMatch")}
              className="ca-touch-44 grid h-8 w-8 place-items-center rounded-md text-[var(--text-muted)] transition-colors hover:bg-[var(--surface-card-hover)] hover:text-[var(--text-strong)] disabled:opacity-35"
            >
              <ChevronUp aria-hidden="true" className="h-4 w-4" />
            </button>
            <button
              type="button"
              onClick={() => jumpToMatch(matchIndex + 1)}
              disabled={searchMatches.length === 0}
              aria-label={t("transcript.nextMatch")}
              className="ca-touch-44 grid h-8 w-8 place-items-center rounded-md text-[var(--text-muted)] transition-colors hover:bg-[var(--surface-card-hover)] hover:text-[var(--text-strong)] disabled:opacity-35"
            >
              <ChevronDown aria-hidden="true" className="h-4 w-4" />
            </button>
            <button
              type="button"
              onClick={() => closeSearch(true)}
              aria-label={t("transcript.closeSearch")}
              className="ca-touch-44 grid h-8 w-8 place-items-center rounded-md text-[var(--text-muted)] transition-colors hover:bg-[var(--surface-card-hover)] hover:text-[var(--text-strong)]"
            >
              <X aria-hidden="true" className="h-4 w-4" />
            </button>
          </div>
        )}
      </div>
      {screenStrip}
      {translateStrip}
      {importErrorNote}
      {glossaryOpen && (
        <TranslationGlossaryDialog
          videoId={videoId}
          lang={translationLang}
          langLabel={translateLangLabel}
          onClose={() => setGlossaryOpen(false)}
        />
      )}
      {missingNote && (
        <div
          role="note"
          className="flex flex-none items-start gap-2 border-b border-[var(--border-subtle)] px-4 py-2 text-xs leading-relaxed text-[var(--text-muted)]"
        >
          <Info aria-hidden="true" className="mt-0.5 h-3.5 w-3.5 flex-none text-[var(--text-faint)]" />
          <span className="min-w-0 flex-1">{missingNote}</span>
          <button
            type="button"
            onClick={dismissMissing}
            className="ca-touch-44 flex-none rounded px-1.5 text-[var(--text-muted)] transition-colors hover:bg-[var(--surface-card-hover)] hover:text-[var(--text-strong)]"
          >
            {t("transcript.subtitleMissingDismiss")}
          </button>
        </div>
      )}
      <div
        ref={scrollerRef}
        tabIndex={-1}
        aria-label={t("transcript.scrollArea")}
        // 大 DOM 标记:可见时主题切换走瞬切(见 stores/theme.ts hasVisibleHeavyDom),
        // 避免 VT 双全屏快照/全树过渡在数千节点上造成冻结;tab 非活动(display:none)不算在场。
        data-theme-heavy=""
        onScroll={() => {
          onScroll();
          setAskAnchor(null);
        }}
        onMouseDown={() => setAskAnchor(null)}
        onMouseUp={refreshAskAnchor}
        onTouchEnd={refreshAskAnchor}
        className="ca-panel-scroll-end min-h-0 flex-1 overflow-y-auto pt-2"
      >
        {chunks.map((chunk, chunkIndex) => (
          <div key={chunkIndex} className="ca-transcript-chunk">
            {chunk.map((segment, i) => {
              const index = chunkIndex * CHUNK_SIZE + i;
              return editingId === segment.id ? (
            <div
              key={segment.id}
              data-system-back-layer
              data-system-back-pending={update.isPending ? "" : undefined}
              data-system-back-dirty={editDirty ? "" : undefined}
              className="px-3 py-0.5"
              onKeyDown={(event) => {
                if (event.key !== "Escape") return;
                event.preventDefault();
                event.stopPropagation();
                if (updatePendingRef.current || editDirty) return;
                cancelEdit();
              }}
            >
              <div className="rounded bg-[var(--surface-card)] p-2">
                <textarea
                  aria-label={t("transcript.editSubtitle")}
                  autoFocus
                  value={draft}
                  onChange={(e) => setDraft(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) save();
                  }}
                  className="w-full resize-y rounded border border-[var(--border-subtle)] bg-[var(--surface-input)] px-2 py-1 text-sm text-[var(--text-strong)] outline-none"
                  rows={2}
                />
                {/* 保存失败不能无声无息：编辑框还开着、内容保留，给出原因可重试。 */}
                {update.isError && (
                  <ErrorNote className="mt-1" error={update.error} onRetry={save} />
                )}
                <div className="mt-1 flex items-center gap-2 text-xs">
                  <Button
                    variant="default"
                    size="sm"
                    onClick={save}
                    disabled={update.isPending}
                  >
                    <Check className="h-3 w-3" />
                    {t("transcript.save")}
                  </Button>
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={cancelEdit}
                    disabled={update.isPending}
                  >
                    <X className="h-3 w-3" />
                    {t("transcript.cancel")}
                  </Button>
                  <span className="ca-kbd-hint text-[var(--text-faint)]">{t("transcript.saveShortcut")}</span>
                </div>
              </div>
            </div>
          ) : (
            <TranscriptRow
              key={segment.id}
              index={index}
              segment={segment}
              active={index === activeRowIndex}
              highlight={deferredHighlight}
              currentMatch={searchMatches[matchIndex] === index}
              translation={
                captionMode === "original" ? undefined : translationByIdx.get(segment.segment_idx)
              }
              onSeek={requestSeek}
              onEdit={startEdit}
              fillerReason={fillerRows.get(index)?.reason}
              fillerStartMs={fillerRows.get(index)?.startMs}
              onKeepFiller={keepFiller}
            />
          );
            })}
          </div>
        ))}
      </div>
      {askAnchor && (
        <div
          data-system-back-layer
          // 选区上方浮出；fixed + 视口坐标，不受滚动容器裁剪。量过宽高后左右夹在屏内、让开安全区，
          // 上方放不下（选区贴着顶）就翻到选区下面；屏太窄时按钮换行。
          ref={askBarRef}
          className="fixed z-50 flex max-w-[calc(100vw-16px)] flex-wrap justify-center gap-1"
          style={{ left: askAnchor.left, top: askAnchor.top - 6 }}
          // 别让按钮抢焦点而清掉选区（文本/时间戳已存进 askAnchor，读取本就安全）。
          onMouseDown={(e) => e.preventDefault()}
          onKeyDown={(event) => {
            if (event.key !== "Escape") return;
            event.preventDefault();
            event.stopPropagation();
            closeAskAnchor(true);
          }}
        >
          <Button
            type="button"
            autoFocus
            variant="primary"
            size="sm"
            className="shadow-[var(--shadow-pop)]"
            onClick={() => {
              useInlineAsk.getState().askAbout(askAnchor.text, askAnchor.startMs);
              closeAskAnchor();
            }}
          >
            {t("transcript.askAi")}
          </Button>
          <Button
            type="button"
            size="sm"
            className="shadow-[var(--shadow-pop)]"
            onClick={() => {
              useInlineAsk.getState().askAbout(askAnchor.text, askAnchor.startMs, "socratic");
              closeAskAnchor();
            }}
          >
            {t("transcript.guideMe")}
          </Button>
          <Button
            type="button"
            size="sm"
            className="shadow-[var(--shadow-pop)]"
            onClick={() => {
              quoteToNotes.mutate({ text: askAnchor.text, startMs: askAnchor.startMs });
              closeAskAnchor();
            }}
          >
            {t("transcript.quoteToNotes")}
          </Button>
          {obsidianWritable && (
            <Button
              type="button"
              size="sm"
              className="shadow-[var(--shadow-pop)]"
              onClick={() => {
                clipToObsidian.mutate({ text: askAnchor.text, startMs: askAnchor.startMs });
                closeAskAnchor();
              }}
            >
              {t("transcript.saveToObsidian")}
            </Button>
          )}
          {askAnchor.loop && (
            <Button
              type="button"
              size="sm"
              className="shadow-[var(--shadow-pop)]"
              title={t("transcript.loopSelectionHint")}
              onClick={() => {
                const range = askAnchor.loop!;
                usePlaybackTools.getState().startLoop({
                  videoId,
                  startMs: range.startMs,
                  endMs: Math.max(range.endMs, range.startMs + MIN_LOOP_MS),
                });
                closeAskAnchor();
              }}
            >
              {t("transcript.loopSelection")}
            </Button>
          )}
          {/* 仅当所选词落在单个句子内（可挖空）时提供。 */}
          {askAnchor.segmentText?.includes(askAnchor.text) && (
            <Button
              type="button"
              size="sm"
              className="shadow-[var(--shadow-pop)]"
              onClick={() => {
                const { front, back } = buildCloze(askAnchor.segmentText!, askAnchor.text);
                addCloze.mutate({ front, back, startMs: askAnchor.startMs });
                closeAskAnchor();
              }}
            >
              {t("transcript.clozeCard")}
            </Button>
          )}
        </div>
      )}
      {subtitleImport}
      {notice && (
        <div
          role="status"
          className="fixed bottom-4 left-1/2 z-50 -translate-x-1/2 rounded-lg bg-[var(--surface-card)] px-3 py-1.5 text-xs text-[var(--text-strong)] shadow-[var(--shadow-pop)] ring-1 ring-[var(--border-subtle)]"
        >
          {notice}
        </div>
      )}
    </div>
  );
}
