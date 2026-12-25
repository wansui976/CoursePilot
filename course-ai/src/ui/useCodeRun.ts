import { useCallback, useEffect, useRef, useState } from "react";
import { ipc } from "@/lib/ipc";
import type { CodeCheck, CodeCheckResult, CodeChunk, CodeLang, CodeResult, CodeTable } from "@/lib/ipc";
import { appendChunks, readsInput } from "@/lib/runnableCode";
import { useCodeRuntime } from "@/stores/codeRuntime";

/** 平时最多跑 10 秒；到点停了可以从头再跑，最多 1 分钟。 */
export const RUN_LIMIT_MS = 10_000;
export const LONG_RUN_LIMIT_MS = 60_000;

export type CodeRunStep =
  | { kind: "closed" }
  /** 头一回跑 Python：先问要不要下运行环境。 */
  | { kind: "download" }
  /** 代码要读输入：先让人写好。 */
  | { kind: "input" }
  | { kind: "running" }
  | { kind: "done"; result: CodeResult; limitMs: number }
  /** 没跑成（窗口开不了之类），不是代码的错。 */
  | { kind: "failed"; message: string };

export interface CodeRun {
  lang: CodeLang;
  step: CodeRunStep;
  chunks: CodeChunk[];
  /** SQL 的查询结果，一句一张。 */
  tables: CodeTable[];
  /** 编程题交卷：这一次对的是哪些测试；普通运行是 null。 */
  judging: CodeCheck | null;
  /** 已经对完的那几条，按 `judging.tests` 的先后。 */
  checks: CodeCheckResult[];
  stdin: string;
  setStdin: (stdin: string) => void;
  /** 要不要摆出「输入」那一栏。 */
  wantsInput: boolean;
  start: () => void;
  /** 不再问，直接跑。 */
  go: (limitMs?: number) => void;
  /** 交卷：跑完再对一遍测试，对完了告诉 `onJudged`；停掉、没跑成的不告诉。 */
  submit: (check: CodeCheck, onJudged: OnJudged) => void;
  downloadAndRun: () => void;
  stop: () => void;
  close: () => void;
}

export type OnJudged = (checks: CodeCheckResult[], result: CodeResult) => void;
type Judging = { check: CodeCheck; onJudged: OnJudged };

const NOTHING_BEFORE = (): string[] => [];

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

/**
 * 跑一个代码块。代码在后端的隐藏窗口里跑（见 `src-tauri/src/code_runner`），输出一段段经事件回来。
 * 同一时刻后端只跑一段：别的代码块开跑，这边就收到「停了」。
 * `getBefore`：同一篇笔记、同一段对话、同一讲里前面的 SQL，这段用到它们建的表时先照着建好。
 * `sampleStdin`：代码要读输入时，「输入」那一栏先填着什么。
 */
export function useCodeRun(
  lang: CodeLang,
  getCode: () => string,
  getBefore: () => string[] = NOTHING_BEFORE,
  sampleStdin = "",
): CodeRun {
  const [step, setStep] = useState<CodeRunStep>({ kind: "closed" });
  const [chunks, setChunks] = useState<CodeChunk[]>([]);
  const [tables, setTables] = useState<CodeTable[]>([]);
  const [judging, setJudging] = useState<CodeCheck | null>(null);
  const [checks, setChecks] = useState<CodeCheckResult[]>([]);
  const [stdin, setStdin] = useState(sampleStdin);
  const [wantsInput, setWantsInput] = useState(false);
  /** 正在跑的那次：号、退订、叫停。 */
  const live = useRef<{ off: () => void; stop: () => void } | null>(null);
  const mounted = useRef(true);
  const code = useRef(getCode);
  const before = useRef(getBefore);
  useEffect(() => {
    code.current = getCode;
    before.current = getBefore;
  }, [getBefore, getCode]);

  const release = useCallback((stopIt: boolean) => {
    const run = live.current;
    live.current = null;
    if (!run) return;
    run.off();
    if (stopIt) run.stop();
  }, []);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      release(true);
    };
  }, [release]);

  const launch = useCallback(
    (limitMs: number, job: Judging | null) => {
      release(true);
      setChunks([]);
      setTables([]);
      setJudging(job?.check ?? null);
      setChecks([]);
      setStep({ kind: "running" });
      const judged: CodeCheckResult[] = [];
      const id = crypto.randomUUID();
      let off = () => {};
      let over = false;
      let launched: Promise<unknown> = Promise.resolve();
      const run = {
        // 等后端排上号再叫停，先到的「停」它不认得。
        stop: () => void launched.then(() => ipc.code.stop(id)).catch(() => {}),
        off: () => {
          over = true;
          off();
        },
      };
      live.current = run;
      const settle = (next: CodeRunStep) => {
        if (over) return;
        run.off();
        if (live.current === run) live.current = null;
        setStep(next);
      };
      void (async () => {
        try {
          // 先听再跑：很短的代码几毫秒就跑完了。
          off = await ipc.code.onRun(id, (event) => {
            if (over) return;
            if (event.kind === "output") setChunks((current) => appendChunks(current, event.chunks));
            else if (event.kind === "table") setTables((current) => [...current, event.table]);
            else if (event.kind === "check") {
              judged.push(event.check);
              setChecks([...judged]);
            } else if (event.kind === "failed") settle({ kind: "failed", message: event.message });
            else {
              if (!job && event.result.error?.includes("EOFError")) setWantsInput(true);
              settle({ kind: "done", result: event.result, limitMs });
              if (job && event.result.status !== "stopped") job.onJudged(judged, event.result);
            }
          });
          // 等监听挂上的工夫里已经换了一次、或者关掉了。
          if (over) return off();
          launched = ipc.code.run({
            runId: id,
            lang,
            code: code.current(),
            stdin,
            before: lang === "sql" && !job ? before.current() : [],
            ...(job && { check: job.check }),
            limitMs,
          });
          await launched;
        } catch (error) {
          settle({ kind: "failed", message: errorText(error) });
        }
      })();
    },
    [lang, release, stdin],
  );

  const go = useCallback((limitMs = RUN_LIMIT_MS) => launch(limitMs, null), [launch]);

  /** 等 Python 下好了接着做的：交卷，或者（null）普通运行。 */
  const waiting = useRef<Judging | null>(null);
  const needsPython = useCallback(
    (job: Judging | null) => {
      if (lang !== "python" || useCodeRuntime.getState().status?.pythonInstalled) return false;
      waiting.current = job;
      setJudging(null);
      setStep({ kind: "download" });
      return true;
    },
    [lang],
  );

  const submit = useCallback(
    (check: CodeCheck, onJudged: OnJudged) => {
      const job = { check, onJudged };
      if (needsPython(job)) return;
      setWantsInput(false);
      launch(RUN_LIMIT_MS, job);
    },
    [launch, needsPython],
  );

  const start = useCallback(() => {
    if (needsPython(null)) return;
    setJudging(null);
    const reads = readsInput(lang, code.current());
    // 写过输入的直接跑；头一回要读输入的，先把那一栏摆出来。
    if (reads && !wantsInput) {
      setWantsInput(true);
      setChunks([]);
      setStep({ kind: "input" });
      return;
    }
    if (!reads) setWantsInput(false);
    go();
  }, [go, lang, needsPython, wantsInput]);

  const latest = useRef({ start, submit });
  useEffect(() => {
    latest.current = { start, submit };
  }, [start, submit]);
  const downloadAndRun = useCallback(() => {
    void useCodeRuntime
      .getState()
      .download()
      .then((ok) => {
        if (!ok || !mounted.current) return;
        const job = waiting.current;
        if (job) latest.current.submit(job.check, job.onJudged);
        else latest.current.start();
      });
  }, []);

  const stop = useCallback(() => live.current?.stop(), []);

  const close = useCallback(() => {
    release(true);
    setChunks([]);
    setTables([]);
    setJudging(null);
    setChecks([]);
    setWantsInput(false);
    setStep({ kind: "closed" });
  }, [release]);

  return {
    lang,
    step,
    chunks,
    tables,
    judging,
    checks,
    stdin,
    setStdin,
    wantsInput,
    start,
    go,
    submit,
    downloadAndRun,
    stop,
    close,
  };
}
