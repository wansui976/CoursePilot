import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { skipToken, useMutation, useMutationState, useQuery, useQueryClient } from "@tanstack/react-query";
import { ChevronDown, Play, RotateCw, Square } from "lucide-react";
import { taskMeta } from "@/lib/backgroundTasks";
import { compareCode } from "@/lib/codeCompare";
import { readCodeDraft, writeCodeDraft } from "@/lib/codeDrafts";
import { humanizeError } from "@/lib/errors";
import { ipc } from "@/lib/ipc";
import { isAppError } from "@/lib/ipc/error";
import type { CodeLang, CodeScanProgress, CodeScanReport, CodeSnippet } from "@/lib/ipc";
import { queries } from "@/lib/queries";
import { qk } from "@/lib/queryKeys";
import { runnableLang } from "@/lib/runnableCode";
import { renderStampTemplate } from "@/lib/stampTemplate";
import { formatMs } from "@/lib/time";
import { cn } from "@/lib/utils";
import { useNoteTemplates } from "@/stores/noteTemplates";
import { usePlayer } from "@/stores/player";
import { Button } from "@/ui/button";
import { CodeEditor } from "@/ui/CodeEditor";
import { CodeRunPanel, useCanRunCode } from "@/ui/CodeRun";
import { ErrorNote } from "@/ui/ErrorNote";
import { LoadFailed } from "@/ui/LoadFailed";
import { PanelEmptyState } from "@/ui/empty-state";
import { TextSkeleton } from "@/ui/skeleton";
import { useCodeRun, type CodeRun } from "@/ui/useCodeRun";
import { HintButton } from "@/features/settings/primitives";
import { stampContext } from "./notes/stampContext";
import { useNoteAppend } from "./notes/useNoteAppend";

/** 展开着的是哪一段：切到别的页签再回来还是它（只在这次打开时记着）。 */
const lastOpen = new Map<string, string | null>();

/** 第一行有字的代码，去掉缩进：列表里认段落用。 */
function headline(code: string): string {
  return code.split("\n").find((line) => line.trim())?.trim() ?? "";
}

/** 正放到哪一段：已经出现、还没翻过去的最后一段。 */
function playingIndex(snippets: CodeSnippet[], ms: number): number {
  for (let i = snippets.length - 1; i >= 0; i -= 1) {
    if (snippets[i].startMs <= ms) return ms < Math.max(snippets[i].endMs, snippets[i].startMs + 1000) ? i : -1;
  }
  return -1;
}

/** 认代码：在后端跑，离开这一页也接着认（后台任务里看得见）；进度存在 Query 缓存里，回来接得上。 */
function useCodeScan(videoId: string) {
  const client = useQueryClient();
  const mutationKey = useMemo(() => ["code-scan", videoId], [videoId]);
  const progressKey = useMemo(() => ["code-scan-progress", videoId], [videoId]);
  const progress = useQuery<CodeScanProgress>({ queryKey: progressKey, queryFn: skipToken, gcTime: Infinity }).data;
  const scan = useMutation({
    mutationKey,
    meta: taskMeta("code-scan", { videoId }),
    mutationFn: async (): Promise<CodeScanReport | null> => {
      client.setQueryData<CodeScanProgress>(progressKey, { done: 0, total: 0 });
      try {
        return await ipc.code.scan(videoId, (next) => client.setQueryData(progressKey, next));
      } catch (error) {
        // 自己停的不算失败。
        if (isAppError(error, "cancelled")) return null;
        throw error;
      }
    },
    onSettled: () => client.invalidateQueries({ queryKey: qk.lectureCode(videoId) }),
  });
  const runs = useMutationState({
    filters: { mutationKey, exact: true },
    select: ({ state }) => ({
      status: state.status,
      report: state.data as CodeScanReport | null | undefined,
      error: state.error,
    }),
  });
  const latest = runs[runs.length - 1];
  return {
    start: () => scan.mutate(),
    stop: () => void ipc.code.cancelScan(videoId),
    pending: latest?.status === "pending",
    progress,
    report: latest?.status === "success" ? latest.report : null,
    error: latest?.status === "error" ? latest.error : null,
  };
}

/** 学习面板「更多 → 代码」：课件里出现过的代码，一段段自己敲一遍、跑一遍、和老师的对一对。 */
export function CodePanel({ videoId }: { videoId: string }) {
  const { t } = useTranslation();
  const code = useQuery(queries.lectureCode(videoId));
  const scan = useCodeScan(videoId);
  const snippets = useMemo(() => code.data?.snippets ?? [], [code.data]);
  const [open, setOpen] = useState<string | null>(() => lastOpen.get(videoId) ?? null);
  const playing = usePlayer((s) => (s.videoId === videoId ? playingIndex(snippets, s.currentMs) : -1));

  // 建表和查询常在两页：查询那段用到前面老师建的表时，先照着建好。
  const sqlBefore = useMemo(() => {
    const seen: string[] = [];
    return snippets.map((snippet) => {
      const before = [...seen];
      if (runnableLang(snippet.lang) === "sql") seen.push(snippet.code);
      return before;
    });
  }, [snippets]);

  function toggle(id: string) {
    const next = open === id ? null : id;
    lastOpen.set(videoId, next);
    setOpen(next);
  }

  if (code.isPending) {
    return (
      <div className="p-4">
        <TextSkeleton lines={6} />
      </div>
    );
  }
  if (code.isLoadingError) return <LoadFailed error={code.error} onRetry={() => void code.refetch()} />;

  const failure = scan.error != null && <ErrorNote error={scan.error} onRetry={scan.start} />;
  const { done = 0, total = 0 } = scan.progress ?? {};
  const working = scan.pending && (
    <div role="status" className="flex min-h-[28px] items-center gap-2 text-sm text-[var(--text-muted)]">
      <span className="tabular-nums">
        {total > 0 ? t("lectureCode.running", { done, total }) : t("lectureCode.starting")}
      </span>
      <Button size="sm" variant="ghost" onClick={scan.stop}>
        {t("lectureCode.stop")}
      </Button>
    </div>
  );

  if (snippets.length === 0) {
    const nothing = code.data.scanned;
    return (
      <div className="h-full overflow-y-auto">
        {failure && <div className="px-4 pt-4">{failure}</div>}
        <PanelEmptyState
          title={nothing ? t("lectureCode.noneTitle") : t("lectureCode.emptyTitle", { count: code.data.spots })}
          description={nothing ? t("lectureCode.noneHint") : t("lectureCode.emptyHint")}
          action={
            working || (
              <span className="inline-flex items-center gap-1">
                <Button variant={nothing ? "outline" : "primary"} onClick={scan.start} disabled={code.data.spots === 0}>
                  {nothing ? t("lectureCode.rescan") : t("lectureCode.scan")}
                </Button>
                <HintButton label={t("lectureCode.hintLabel")} hint={t("lectureCode.hint")} />
              </span>
            )
          }
        />
      </div>
    );
  }

  const report = scan.report;
  return (
    <div className="ca-panel-scroll-end h-full overflow-y-auto px-4">
      <div className="flex min-h-[44px] items-center gap-2">
        <span className="text-xs tabular-nums text-[var(--text-muted)]">
          {t("lectureCode.count", { count: snippets.length })}
        </span>
        <span className="ml-auto inline-flex items-center gap-1">
          {working || (
            <>
              <HintButton label={t("lectureCode.hintLabel")} hint={t("lectureCode.hint")} />
              <Button size="sm" variant="ghost" onClick={scan.start} disabled={code.data.spots === 0}>
                <RotateCw className="!h-3.5 !w-3.5" aria-hidden="true" />
                {t("lectureCode.rescan")}
              </Button>
            </>
          )}
        </span>
      </div>
      {failure && <div className="mb-3">{failure}</div>}
      {report?.error && (
        <p role="status" className="mb-3 text-xs text-[var(--text-muted)]">
          {t("lectureCode.someFailed", { count: report.failed, error: humanizeError(report.error) })}
        </p>
      )}
      <ol className="ca-code-list">
        {snippets.map((snippet, index) => (
          <Snippet
            key={snippet.id}
            videoId={videoId}
            snippet={snippet}
            before={sqlBefore[index]}
            open={open === snippet.id}
            playing={index === playing}
            onToggle={() => toggle(snippet.id)}
          />
        ))}
      </ol>
    </div>
  );
}

function Snippet({
  videoId,
  snippet,
  before,
  open,
  playing,
  onToggle,
}: {
  videoId: string;
  snippet: CodeSnippet;
  /** 这一讲里前面的 SQL。 */
  before: string[];
  open: boolean;
  playing: boolean;
  onToggle: () => void;
}) {
  const { t } = useTranslation();
  const requestSeek = usePlayer((s) => s.requestSeek);
  const bodyId = useId();
  const row = useRef<HTMLLIElement>(null);
  const time = formatMs(snippet.startMs);
  // 切回这一页时，展开着的那段还在眼前。
  const openAtFirst = useRef(open);
  useEffect(() => {
    if (openAtFirst.current) row.current?.scrollIntoView?.({ block: "nearest" });
  }, []);

  return (
    <li ref={row} data-playing={playing || undefined} data-open={open || undefined}>
      <div className="ca-code-row">
        <button
          type="button"
          className="ca-code-row-time"
          aria-label={t("lectureCode.jump", { time })}
          onClick={() => requestSeek(snippet.startMs)}
        >
          {time}
        </button>
        <button
          type="button"
          className="ca-code-row-main"
          aria-expanded={open}
          aria-controls={open ? bodyId : undefined}
          aria-current={playing ? "true" : undefined}
          onClick={onToggle}
        >
          <code>{headline(snippet.code)}</code>
          <span>{t("lectureCode.lines", { count: snippet.code.split("\n").length })}</span>
          <ChevronDown className="h-3.5 w-3.5" aria-hidden="true" />
        </button>
      </div>
      {open && (
        <div id={bodyId} className="ca-code-body">
          <Practice videoId={videoId} snippet={snippet} before={before} />
        </div>
      )}
    </li>
  );
}

function Practice({ videoId, snippet, before }: { videoId: string; snippet: CodeSnippet; before: string[] }) {
  const lang = runnableLang(snippet.lang);
  const canRun = useCanRunCode(lang != null);
  const [draft, setDraft] = useState(() => readCodeDraft(videoId, snippet.id));
  const write = (next: string) => {
    setDraft(next);
    writeCodeDraft(videoId, snippet.id, next);
  };
  const desk = { videoId, snippet, draft, write };
  return lang && canRun ? <RunnableDesk {...desk} lang={lang} before={before} /> : <Desk {...desk} />;
}

interface DeskProps {
  videoId: string;
  snippet: CodeSnippet;
  /** 自己敲的。 */
  draft: string;
  write: (code: string) => void;
}

function RunnableDesk({ lang, before, ...desk }: DeskProps & { lang: CodeLang; before: string[] }) {
  const { draft } = desk;
  const run = useCodeRun(
    lang,
    useCallback(() => draft, [draft]),
    useCallback(() => before, [before]),
  );
  return <Desk {...desk} run={run} />;
}

/** 展开的一段：自己敲的框、运行、老师写的、存进笔记。 */
function Desk({
  videoId,
  snippet,
  draft,
  write,
  run,
}: DeskProps & {
  /** 这种语言、这台设备能跑时才有。 */
  run?: CodeRun;
}) {
  const { t } = useTranslation();
  const client = useQueryClient();
  const [showTheirs, setShowTheirs] = useState(false);
  const note = useNoteAppend(videoId);
  const typed = draft.trim() !== "";
  const difference = useMemo(
    () => (typed ? compareCode(draft, snippet.code, snippet.lang) : null),
    [typed, draft, snippet],
  );
  // 敲到一半不提：看了老师的、或者自己跑过了，才说有几行不一样。
  const compared = difference != null && (showTheirs || run?.step.kind === "done");
  const differs = difference ? Math.max(difference.mine.length, difference.theirs.length) : 0;
  const running = run?.step.kind === "running";

  const save = () =>
    note.append(() => {
      const at = snippet.startMs;
      const stamp = renderStampTemplate(useNoteTemplates.getState().stamp, stampContext(client, videoId, at));
      return [
        { type: "paragraph", content: stamp },
        {
          type: "codeBlock",
          attrs: { language: snippet.lang || null },
          content: [{ type: "text", text: draft.replace(/\s+$/, "") }],
        },
      ];
    });

  return (
    <>
      <div className="ca-code" data-open={(run && run.step.kind !== "closed") || undefined}>
        <CodeEditor
          value={draft}
          onChange={write}
          onRun={typed ? run?.start : undefined}
          lang={snippet.lang}
          label={t("lectureCode.mine")}
          placeholder={t("lectureCode.placeholder")}
          marks={compared ? difference?.mine : undefined}
          minLines={6}
        />
        {run && <CodeRunPanel run={run} />}
      </div>
      <div className="ca-code-tools">
        {run && (
          <Button size="sm" variant={running ? "outline" : "primary"} disabled={!running && !typed} onClick={running ? run.stop : run.start}>
            {running ? <Square className="!h-3 !w-3" aria-hidden="true" /> : <Play className="!h-3 !w-3" aria-hidden="true" />}
            {running ? t("lectureCode.stopRun") : t("lectureCode.run")}
          </Button>
        )}
        <Button size="sm" variant="ghost" aria-expanded={showTheirs} onClick={() => setShowTheirs((shown) => !shown)}>
          {showTheirs ? t("lectureCode.hide") : t("lectureCode.show")}
        </Button>
        {typed && (
          <Button size="sm" variant="ghost" disabled={note.state === "busy"} onClick={() => void save()}>
            {note.state === "done" ? t("lectureCode.saved") : t("lectureCode.save")}
          </Button>
        )}
        {compared && (
          <span role="status" className="ca-code-difference">
            {differs === 0 ? t("lectureCode.same") : t("lectureCode.differs", { count: differs })}
          </span>
        )}
      </div>
      {note.error != null && <ErrorNote className="mt-2" error={note.error} />}
      {showTheirs && (
        <div className="mt-2">
          <CodeEditor
            readOnly
            value={snippet.code}
            lang={snippet.lang}
            label={t("lectureCode.theirs")}
            marks={compared ? difference?.theirs : undefined}
          />
          <div className={cn("ca-code-tools", !snippet.fromOcr && "justify-end")}>
            {snippet.fromOcr && <span className="text-xs text-[var(--text-muted)]">{t("lectureCode.fromOcr")}</span>}
            {!typed && (
              <Button size="sm" variant="ghost" className="ml-auto" onClick={() => write(snippet.code)}>
                {t("lectureCode.startFrom")}
              </Button>
            )}
          </div>
        </div>
      )}
    </>
  );
}
