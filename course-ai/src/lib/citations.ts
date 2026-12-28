import { parseTimestamp } from "@/lib/markdownToTiptap";
import type { Citation, EvidenceSpan, EvidenceVideo } from "@/lib/types";

/**
 * 引用校验：回答里的时间点逐个和「模型看得到的时间点」对照。
 *
 * 界面把 `[12:34]` 画成可点的跳转，等于替它担保「这里讲过」。模型会写错、也会编，
 * 所以对得上的才给跳转；对不上的只当普通文字。依据由后端收集
 * （`pipeline/assistant/evidence.rs`），在正文之前送到，所以能边生成边核对。
 */

/** 到目前为止收到的依据。 */
export interface TurnEvidence {
  spans: EvidenceSpan[];
  videos: Record<string, EvidenceVideo>;
}

/**
 * - `verified`：依据里有这个时间，`video` 是它所在的视频；
 * - `unlocated`：依据里有，但分不清属于哪个视频，或者它是操作的目标而不是出处——不给跳转，也不算错；
 * - `unmatched`：依据里没有。
 */
export type CitationStatus = "verified" | "unlocated" | "unmatched";

export interface CheckedCitation {
  ms: number;
  status: CitationStatus;
  video?: EvidenceVideo;
}

/** 时间点，带不带方括号都算；前后不能再连着数字或冒号。 */
const CLOCK_RE = /(^|[^\d:])(\d{1,3}:[0-5]\d(?::[0-5]\d)?)(?![\d:])/g;

/** 标题和时间之间只隔着这些，说明标题就是在说这个时间出自哪里。 */
const ADJACENT_RE = /^[\s》」』〉"'”’)）\]】:：,，·\-–—(（[【在的处]*$/;

export const EMPTY_EVIDENCE: TurnEvidence = { spans: [], videos: {} };

export function mergeEvidence(
  base: TurnEvidence,
  spans: EvidenceSpan[],
  videos: EvidenceVideo[],
): TurnEvidence {
  return {
    spans: [...base.spans, ...spans],
    videos: { ...base.videos, ...Object.fromEntries(videos.map((v) => [v.video_id, v])) },
  };
}

/** 前面几轮已经核对通过的出处：模型在对话里看得见，这一轮再提到同样算有依据。 */
export function evidenceFromEarlier(earlier: (CheckedCitation[] | undefined)[]): TurnEvidence {
  const checked = earlier.flatMap((citations) => citations ?? []);
  const located = checked.filter((c) => c.status === "verified" && c.video);
  return mergeEvidence(
    EMPTY_EVIDENCE,
    located.map((c) => ({ video_id: c.video!.video_id, start_ms: c.ms, end_ms: c.ms })),
    located.map((c) => c.video!),
  );
}

/**
 * 精确到秒，不留容差：给模型的材料里时间都已截到整秒，它只需照抄。讲稿每隔几十秒就有一个
 * 时间点，放宽一秒，随口编的时间蒙对的机会就涨到三倍（实测 3% → 9%）。
 */
function covers(span: { start_ms: number; end_ms: number }, ms: number) {
  // 课程问答的来源带毫秒，交给模型时同样是舍到秒的。
  return ms >= Math.floor(span.start_ms / 1000) * 1000 && ms <= span.end_ms;
}

/**
 * 文字里最后一次提到的标题属于哪些视频，以及标题后面还剩什么。
 * 不同课程里的视频常常同名（「第 1 集」），所以给的是一组 id。
 */
function lastMention(text: string, videos: EvidenceVideo[]) {
  let best: { title: string; end: number } | null = null;
  for (const video of videos) {
    const title = video.title.trim();
    if (title.length < 2) continue;
    const index = text.lastIndexOf(title);
    if (index < 0) continue;
    const end = index + title.length;
    // 「第一讲」和「第一讲 补充」都匹配时取更长的那个。
    if (!best || end > best.end || (end === best.end && title.length > best.title.length)) {
      best = { title, end };
    }
  }
  if (!best) return null;
  const { title, end } = best;
  return {
    ids: videos.filter((video) => video.title.trim() === title).map((video) => video.video_id),
    rest: text.slice(end),
  };
}

/**
 * 核对回答里的每个时间点，返回按出现顺序去重的结果。
 *
 * 同一个时间可能在好几个视频里都有。归属按这个顺序定：紧挨在时间前面的标题；同一行里
 * 提到的标题；正在看的视频；更前面提到的标题。都定不下来就是 `unlocated`。
 */
export function checkCitations(
  answer: string,
  evidence: TurnEvidence,
  currentVideoId?: string | null,
  navigatedMs: number[] = [],
): CheckedCitation[] {
  const videos = Object.values(evidence.videos);
  const checked = new Map<number, CheckedCitation>();
  for (const match of answer.matchAll(CLOCK_RE)) {
    const ms = parseTimestamp(match[2]);
    if (ms === 0 && !/^0+:00(?::00)?$/.test(match[2])) continue;
    const at = (match.index ?? 0) + match[1].length;
    const before = answer.slice(0, at);
    const result = locate(ms, before, evidence, videos, currentVideoId);
    const existing = checked.get(ms);
    if (existing && existing.video?.video_id !== result.video?.video_id) {
      // 同一个时间在两处指向不同的视频：界面按时间认，分不开就都不给跳转。
      checked.set(ms, { ms, status: "unlocated" });
    } else if (!existing) {
      checked.set(ms, result);
    }
  }
  return [...checked.values()].map((citation) =>
    // 「跳到 20:00」里的时间是操作目标，不是出处；下面本来就有对应的按钮，不该说它没有依据。
    citation.status === "unmatched" &&
    navigatedMs.some((target) => Math.abs(target - citation.ms) < 1000)
      ? { ms: citation.ms, status: "unlocated" }
      : citation,
  );
}

function locate(
  ms: number,
  before: string,
  evidence: TurnEvidence,
  videos: EvidenceVideo[],
  currentVideoId?: string | null,
): CheckedCitation {
  const hits = evidence.spans.filter((span) => covers(span, ms));
  if (hits.length === 0) return { ms, status: "unmatched" };
  let ids = [...new Set(hits.flatMap((span) => (span.video_id ? [span.video_id] : [])))];

  const inLine = lastMention(before.slice(before.lastIndexOf("\n") + 1), videos);
  if (inLine && ADJACENT_RE.test(inLine.rest)) {
    // 明写了「《第二讲》[12:34]」就只认第二讲：恰好在别的视频里也有 12:34 不算对上。
    ids = ids.filter((id) => inLine.ids.includes(id));
    if (ids.length === 0) return { ms, status: "unmatched" };
  }

  // 依次收窄到唯一的一个；收不到唯一就是分不清。
  const only = (candidates: string[]) => (candidates.length === 1 ? candidates[0] : undefined);
  const among = (mention: ReturnType<typeof lastMention>) =>
    only(ids.filter((id) => mention?.ids.includes(id)));
  const picked =
    among(inLine) ??
    ids.find((id) => id === currentVideoId) ??
    only(ids) ??
    among(lastMention(before, videos.filter((video) => ids.includes(video.video_id))));
  const video = picked ? evidence.videos[picked] : undefined;
  return video ? { ms, status: "verified", video } : { ms, status: "unlocated" };
}

export function citationAt(
  citations: CheckedCitation[] | undefined,
  ms: number,
): CheckedCitation | undefined {
  return citations?.find((citation) => citation.ms === ms);
}

const BRACKETED_RE = /\[(\d{1,3}:[0-5]\d(?::[0-5]\d)?)([^[\]\n]{0,12})\]/g;

/**
 * 正文里写成 `[mm:ss]`、却没有依据的时间有几个。只数方括号的：那是模型在标出处。
 * 裸写的「今晚 19:30 复习」本来就不是出处，说它没核对到反而莫名其妙。
 */
export function countUnmatched(text: string, citations: CheckedCitation[] | undefined): number {
  const seen = new Set<number>();
  for (const match of text.matchAll(BRACKETED_RE)) {
    const ms = parseTimestamp(match[1]);
    if (citationAt(citations, ms)?.status === "unmatched") seen.add(ms);
  }
  return seen.size;
}

/**
 * 复制、存进笔记用的正文：不该再变成跳转的时间去掉方括号，只留数字。
 *
 * 笔记里的 `[12:34]` 一律跳到笔记所在的视频，所以存笔记时传 `videoId`，
 * 别的视频里的时间也要一起拆掉括号，否则点下去跳错地方。
 */
export function withoutUnverifiedLinks(
  text: string,
  citations: CheckedCitation[] | undefined,
  videoId?: string,
): string {
  if (!citations) return text;
  return text.replace(BRACKETED_RE, (whole, clock: string, tail: string) => {
    const citation = citationAt(citations, parseTimestamp(clock));
    const keep =
      videoId === undefined
        ? citation?.status !== "unmatched"
        : citation?.status === "verified" && citation.video?.video_id === videoId;
    return keep ? whole : `${clock}${tail}`;
  });
}

/**
 * 课程问答的「来源」就是交给模型的全部时间点，换成同一种依据来核对。
 * 每条来源标给模型的只有起点，中间某一秒它无从得知，所以不收整段。
 */
export function evidenceFromSources(sources: Citation[]): TurnEvidence {
  const located = sources.filter((source) => source.video_id);
  return mergeEvidence(
    EMPTY_EVIDENCE,
    located.map((source) => ({
      video_id: source.video_id!,
      start_ms: source.start_ms,
      end_ms: source.start_ms,
    })),
    located.map((source) => ({
      video_id: source.video_id!,
      course_id: "",
      title: source.video_title ?? "",
    })),
  );
}

/** 「〈视频标题 12:34〉」：课程问答的出处写法。标题和时间都要对得上。 */
export const TITLED_CITE_RE = /〈([^〈〉\n]{1,200}?)\s+(\d{1,3}:[0-5]\d(?::[0-5]\d)?)〉/g;

export function findTitledSource(
  title: string,
  ms: number,
  evidence: TurnEvidence,
): EvidenceVideo | null {
  const wanted = title.trim();
  const hit = evidence.spans.find(
    (span) =>
      span.video_id && covers(span, ms) && evidence.videos[span.video_id]?.title.trim() === wanted,
  );
  return hit?.video_id ? evidence.videos[hit.video_id] : null;
}
