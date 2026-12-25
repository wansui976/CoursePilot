import { useEffect, useId, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Play, Square, X } from "lucide-react";
import type { CodeImage, CodeLang, CodeMissing, CodeResult, CodeTable } from "@/lib/ipc";
import { formatFileSize } from "@/lib/fileSize";
import { isNumeric, type RunPiece } from "@/lib/runnableCode";
import { cn } from "@/lib/utils";
import { useCodeRuntime } from "@/stores/codeRuntime";
import { Button } from "@/ui/button";
import { ImageLightbox } from "@/ui/ImageLightbox";
import { LONG_RUN_LIMIT_MS, type CodeRun } from "@/ui/useCodeRun";

/** 这台设备能不能跑代码；第一次用到时问后端一次。 */
export function useCanRunCode(wanted: boolean): boolean {
  const supported = useCodeRuntime((s) => s.status != null);
  const load = useCodeRuntime((s) => s.load);
  useEffect(() => {
    if (wanted) void load();
  }, [load, wanted]);
  return wanted && supported;
}

/** 代码块右上角的「运行」：和复制同一类的轻按钮，不用主题色。跑着的时候是「停止」。 */
export function CodeRunButton({ run, className }: { run: CodeRun; className?: string }) {
  const { t } = useTranslation();
  const running = run.step.kind === "running";
  const Icon = running ? Square : Play;
  return (
    <button
      type="button"
      onClick={running ? run.stop : run.start}
      className={cn(
        "flex h-7 items-center gap-1 rounded-md bg-[var(--surface-panel)] px-2 font-[family-name:var(--font-app)] text-xs text-[var(--text-muted)] transition-opacity hover:text-[var(--text-strong)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)] motion-reduce:transition-none",
        className,
      )}
    >
      <Icon className="h-3 w-3" aria-hidden="true" />
      {running ? t("codeRun.stop") : t("codeRun.run")}
    </button>
  );
}

/** 再快也写 0.01，不写 0.00。 */
const seconds = (ms: number) => (ms < 1000 ? (Math.max(ms, 10) / 1000).toFixed(2) : (ms / 1000).toFixed(1));

/** JavaScript 引擎自己在前面加的「Uncaught」不给看。 */
const errorBody = (error: string) => error.replace(/^Uncaught (?!\()/, "").trimEnd();

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** 「插进笔记」要插的，按跑出来的先后：打印的和报错的字、表、图。 */
export type RunOutput = (
  | { kind: "text"; text: string }
  | { kind: "table"; table: CodeTable }
  | { kind: "image"; image: CodeImage }
)[];

function runOutput(run: CodeRun): RunOutput {
  const error = run.step.kind === "done" ? run.step.result.error : null;
  const pieces: RunPiece[] = error ? withError(run.pieces, error) : run.pieces;
  return pieces.flatMap((piece): RunOutput => {
    if (piece.kind !== "text") return [piece];
    const text = piece.chunks.map((chunk) => chunk.text).join("").trimEnd();
    return text ? [{ kind: "text", text }] : [];
  });
}

/** 报错接在最后那段打印的字后面；最后是图或表就另起一段。 */
function withError(pieces: readonly RunPiece[], error: string): RunPiece[] {
  const last = pieces[pieces.length - 1];
  const printed = last?.kind === "text" ? last.chunks : [];
  const tail = printed[printed.length - 1]?.text;
  const chunk = { err: true, text: `${tail == null || tail.endsWith("\n") ? "" : "\n"}${errorBody(error)}` };
  return [...(last?.kind === "text" ? pieces.slice(0, -1) : pieces), { kind: "text", chunks: [...printed, chunk] }];
}

type Block = { kind: "text"; chunks: RunText } | { kind: "tables"; tables: CodeTable[] } | { kind: "images"; images: CodeImage[] };
type RunText = Extract<RunPiece, { kind: "text" }>["chunks"];

/** 挨着的几张表摆进一个框里滚，挨着的几张图一起看大图。 */
function blocksOf(pieces: readonly RunPiece[]): Block[] {
  const blocks: Block[] = [];
  for (const piece of pieces) {
    const last = blocks[blocks.length - 1];
    if (piece.kind === "text") blocks.push(piece);
    else if (piece.kind === "table") {
      if (last?.kind === "tables") last.tables.push(piece.table);
      else blocks.push({ kind: "tables", tables: [piece.table] });
    } else if (last?.kind === "images") last.images.push(piece.image);
    else blocks.push({ kind: "images", images: [piece.image] });
  }
  return blocks;
}

/** 接在代码块下面的一截：问要不要下运行环境、填输入、看输出。没跑过时不占地方。 */
export function CodeRunPanel({
  run,
  onInsert,
}: {
  run: CodeRun;
  /** 有图的要先存进笔记图片库，所以可能要等一下；没插成就在这里说原因。 */
  onInsert?: (output: RunOutput) => void | Promise<void>;
}) {
  const { t } = useTranslation();
  const { step } = run;
  const inputId = useId();
  const input = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    if (step.kind === "input") input.current?.focus();
  }, [step.kind]);
  const [inserting, setInserting] = useState(false);
  const [insertError, setInsertError] = useState<string | null>(null);
  const error = step.kind === "done" ? step.result.error : null;
  const blocks = useMemo(() => blocksOf(run.pieces), [run.pieces]);
  useEffect(() => setInsertError(null), [step]);
  if (step.kind === "closed") return null;
  const over = step.kind === "done" || step.kind === "failed";
  const shown = run.pieces.length > 0 || error != null;

  async function insert() {
    setInserting(true);
    setInsertError(null);
    try {
      await onInsert?.(runOutput(run));
    } catch (reason) {
      setInsertError(errorText(reason));
    } finally {
      setInserting(false);
    }
  }

  return (
    <div className="ca-code-run" role="group" aria-label={t("codeRun.panel")}>
      {step.kind === "download" && <DownloadPrompt run={run} missing={step.missing} />}

      {run.wantsInput && step.kind !== "download" && (
        <div className="ca-code-run-input">
          <label htmlFor={inputId}>{t("codeRun.stdin")}</label>
          <textarea
            ref={input}
            id={inputId}
            rows={Math.min(6, Math.max(2, run.stdin.split("\n").length))}
            spellCheck={false}
            autoCapitalize="off"
            autoCorrect="off"
            placeholder={t("codeRun.stdinPlaceholder")}
            value={run.stdin}
            onChange={(event) => run.setStdin(event.target.value)}
          />
          {step.kind === "input" && (
            <div className="flex justify-end gap-2">
              <Button size="sm" variant="ghost" onClick={run.close}>
                {t("common.cancel")}
              </Button>
              <Button size="sm" variant="outline" onClick={() => run.go()}>
                {t("codeRun.run")}
              </Button>
            </div>
          )}
        </div>
      )}

      {blocks.map((block, i) =>
        block.kind === "text" ? (
          <OutputText key={i} chunks={block.chunks} error={i === blocks.length - 1 ? error : null} />
        ) : block.kind === "tables" ? (
          <div key={i} className="ca-code-run-tables" tabIndex={0} role="group" aria-label={t("codeRun.tables")}>
            {block.tables.map((table, at) => (
              <ResultTable key={at} table={table} />
            ))}
          </div>
        ) : (
          <Figures key={i} images={block.images} />
        ),
      )}
      {error && blocks[blocks.length - 1]?.kind !== "text" && <OutputText chunks={[]} error={error} />}

      {(over || step.kind === "running") && (
        <div className="ca-code-run-foot">
          <p
            role={step.kind === "failed" || insertError ? "alert" : "status"}
            data-err={step.kind === "failed" || insertError != null || undefined}
          >
            {insertError ?? (step.kind === "running"
              ? t("codeRun.running")
              : step.kind === "failed"
                ? step.message
                : resultText(t, run.lang, step.result, shown))}
          </p>
          {over && (
            <div className="ca-code-run-actions">
              {step.kind === "done" && step.result.status === "timeout" && !run.judging && step.limitMs < LONG_RUN_LIMIT_MS && (
                <Button size="sm" variant="ghost" onClick={() => run.go(LONG_RUN_LIMIT_MS)}>
                  {t("codeRun.runLonger")}
                </Button>
              )}
              {onInsert && shown && (
                <Button size="sm" variant="ghost" disabled={inserting} onClick={() => void insert()}>
                  {t("codeRun.insert")}
                </Button>
              )}
              <button type="button" className="ca-code-run-close" aria-label={t("codeRun.close")} title={t("codeRun.close")} onClick={run.close}>
                <X className="h-3.5 w-3.5" aria-hidden="true" />
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

/** 打印的字，报错的那几段是红的；最后接上报错的原文。 */
function OutputText({ chunks, error }: { chunks: RunText; error: string | null }) {
  const { t } = useTranslation();
  return (
    <pre className="ca-code-run-output" tabIndex={0} aria-label={t("codeRun.output")}>
      {chunks.map((chunk, i) => (
        <span key={i} data-err={chunk.err || undefined}>
          {chunk.text}
        </span>
      ))}
      {error && (
        <span data-err role="alert">
          {chunks.length > 0 && !chunks[chunks.length - 1].text.endsWith("\n") ? "\n" : ""}
          {errorBody(error)}
        </span>
      )}
    </pre>
  );
}

/** 画出来的图：像素是显示大小的两倍，按一半摆、放不下就缩；点开看大图。 */
function Figures({ images }: { images: CodeImage[] }) {
  const { t } = useTranslation();
  const [large, setLarge] = useState<number | null>(null);
  const urls = useMemo(() => images.map((image) => `data:image/png;base64,${image.dataBase64}`), [images]);
  return (
    <div className="ca-code-run-figures">
      {images.map((image, i) => (
        <button key={i} type="button" title={t("codeRun.enlarge")} onClick={() => setLarge(i)}>
          <img
            src={urls[i]}
            alt={t("codeRun.figure", { index: i + 1 })}
            width={Math.round(image.width / 2)}
            height={Math.round(image.height / 2)}
          />
        </button>
      ))}
      <ImageLightbox images={urls} index={large} onClose={() => setLarge(null)} />
    </div>
  );
}

/** 一句查询的结果、pandas 的一张表：数靠右，空值写 NULL、淡一点。 */
export function ResultTable({ table }: { table: CodeTable }) {
  const { t } = useTranslation();
  const { columns, rows, more } = table;
  const numeric = useMemo(() => columns.map((_, i) => isNumeric(rows.map((row) => row[i]))), [columns, rows]);
  return (
    <table className="ca-code-run-table">
      <caption>{more ? t("codeRun.moreRows", { count: rows.length }) : t("codeRun.rows", { count: rows.length })}</caption>
      <thead>
        <tr>
          {columns.map((name, i) => (
            <th key={i} scope="col" data-numeric={numeric[i] || undefined}>
              {name}
            </th>
          ))}
        </tr>
      </thead>
      <tbody>
        {rows.map((row, y) => (
          <tr key={y}>
            {row.map((cell, x) => (
              <td key={x} data-numeric={numeric[x] || undefined} data-null={cell == null || undefined}>
                {cell ?? "NULL"}
              </td>
            ))}
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function resultText(t: ReturnType<typeof useTranslation>["t"], lang: CodeLang, result: CodeResult, shown: boolean): string {
  const text = statusText(t, lang, result, shown);
  if (result.prepared.length === 0) return text;
  const names = result.prepared.join(t("common.listSep"));
  return [text, t("codeRun.prepared", { names })].join(t("common.clauseSep"));
}

function statusText(t: ReturnType<typeof useTranslation>["t"], lang: CodeLang, result: CodeResult, shown: boolean): string {
  switch (result.status) {
    case "ok":
      if (shown) return t("codeRun.took", { seconds: seconds(result.ms) });
      return t(lang === "sql" ? "codeRun.noTable" : "codeRun.noOutput", { seconds: seconds(result.ms) });
    case "timeout":
      return t("codeRun.timeout", { seconds: Math.round(result.ms / 1000) });
    case "stopped":
      return t("codeRun.stopped");
    case "full":
      return t("codeRun.full");
    default:
      if (result.missing) {
        return t(lang === "sql" ? "codeRun.missingTable" : "codeRun.missing", { name: result.missing });
      }
      if (lang === "sql") {
        return [
          result.line ? t("codeRun.errorLine", { line: result.line }) : t("codeRun.error"),
          t("codeRun.sqlite"),
        ].join(t("common.clauseSep"));
      }
      if (result.error?.includes("EOFError")) return t("codeRun.needsInput");
      return result.line ? t("codeRun.errorLine", { line: result.line }) : t("codeRun.error");
  }
}

/** 差什么就说什么，一次问清：环境和用到的包一起下。 */
function DownloadPrompt({ run, missing }: { run: CodeRun; missing: CodeMissing }) {
  const { t } = useTranslation();
  const { progress, error } = useCodeRuntime();
  const downloading = progress != null;
  const names = missing.packages.join(t("common.listSep"));
  const size = formatFileSize(missing.size);
  const ask = !missing.python ? "codeRun.askPackages" : names ? "codeRun.askDownloadWith" : "codeRun.askDownload";
  return (
    <div className="ca-code-run-foot" data-ask>
      <div className="min-w-0">
        <p role="status">
          {downloading
            ? t("codeRun.downloading", { percent: Math.floor(progress * 100) })
            : t(ask, { size, names })}
        </p>
        {error && !downloading && (
          <p role="alert" data-err>
            {error}
          </p>
        )}
      </div>
      {!downloading && (
        <div className="ca-code-run-actions">
          <Button size="sm" variant="ghost" onClick={run.close}>
            {t("codeRun.notNow")}
          </Button>
          <Button size="sm" variant="outline" onClick={run.downloadAndRun}>
            {t("codeRun.download")}
          </Button>
        </div>
      )}
    </div>
  );
}
