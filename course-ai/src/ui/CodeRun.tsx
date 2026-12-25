import { useEffect, useId, useMemo, useRef } from "react";
import { useTranslation } from "react-i18next";
import { Play, Square, X } from "lucide-react";
import type { CodeLang, CodeResult, CodeTable } from "@/lib/ipc";
import { formatFileSize } from "@/lib/fileSize";
import { isNumeric } from "@/lib/runnableCode";
import { cn } from "@/lib/utils";
import { useCodeRuntime } from "@/stores/codeRuntime";
import { Button } from "@/ui/button";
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

/** 「插进笔记」要插的：打印的和报错的接成一段字，SQL 的结果是几张表。 */
export interface RunOutput {
  text: string;
  tables: CodeTable[];
}

function runOutputText(run: CodeRun): string {
  const printed = run.chunks.map((chunk) => chunk.text).join("");
  const error = run.step.kind === "done" && run.step.result.error ? errorBody(run.step.result.error) : "";
  return [printed.trimEnd(), error].filter(Boolean).join("\n");
}

/** 接在代码块下面的一截：问要不要下运行环境、填输入、看输出。没跑过时不占地方。 */
export function CodeRunPanel({ run, onInsert }: { run: CodeRun; onInsert?: (output: RunOutput) => void }) {
  const { t } = useTranslation();
  const { step } = run;
  const inputId = useId();
  const input = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    if (step.kind === "input") input.current?.focus();
  }, [step.kind]);
  if (step.kind === "closed") return null;
  const output = runOutputText(run);
  const over = step.kind === "done" || step.kind === "failed";
  const error = step.kind === "done" ? step.result.error : null;

  return (
    <div className="ca-code-run" role="group" aria-label={t("codeRun.panel")}>
      {step.kind === "download" && <DownloadPrompt run={run} />}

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

      {run.tables.length > 0 && (
        <div className="ca-code-run-tables" tabIndex={0} role="group" aria-label={t("codeRun.tables")}>
          {run.tables.map((table, i) => (
            <ResultTable key={i} table={table} />
          ))}
        </div>
      )}

      {(run.chunks.length > 0 || error) && (
        <pre className="ca-code-run-output" tabIndex={0} aria-label={t("codeRun.output")}>
          {run.chunks.map((chunk, i) => (
            <span key={i} data-err={chunk.err || undefined}>
              {chunk.text}
            </span>
          ))}
          {error && (
            <span data-err role="alert">
              {run.chunks.length > 0 && !run.chunks[run.chunks.length - 1].text.endsWith("\n") ? "\n" : ""}
              {errorBody(error)}
            </span>
          )}
        </pre>
      )}

      {(over || step.kind === "running") && (
        <div className="ca-code-run-foot">
          <p role={step.kind === "failed" ? "alert" : "status"} data-err={step.kind === "failed" || undefined}>
            {step.kind === "running"
              ? t("codeRun.running")
              : step.kind === "failed"
                ? step.message
                : resultText(t, run.lang, step.result, output !== "" || run.tables.length > 0)}
          </p>
          {over && (
            <div className="ca-code-run-actions">
              {step.kind === "done" && step.result.status === "timeout" && !run.judging && step.limitMs < LONG_RUN_LIMIT_MS && (
                <Button size="sm" variant="ghost" onClick={() => run.go(LONG_RUN_LIMIT_MS)}>
                  {t("codeRun.runLonger")}
                </Button>
              )}
              {onInsert && (output || run.tables.length > 0) && (
                <Button size="sm" variant="ghost" onClick={() => onInsert({ text: output, tables: run.tables })}>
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

/** 一句查询的结果：数靠右，空值写 NULL、淡一点。 */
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

function DownloadPrompt({ run }: { run: CodeRun }) {
  const { t } = useTranslation();
  const { status, progress, error } = useCodeRuntime();
  const downloading = progress != null;
  return (
    <div className="ca-code-run-foot">
      <div className="min-w-0">
        <p role="status">
          {downloading
            ? t("codeRun.downloading", { percent: Math.floor(progress * 100) })
            : t("codeRun.askDownload", { size: formatFileSize(status?.pythonDownloadSize ?? 0) })}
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
