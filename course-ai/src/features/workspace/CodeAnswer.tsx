import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Check, Play, Square, X } from "lucide-react";
import type { CodeCheck, CodeCheckResult, CodeTask, CodeTest } from "@/lib/ipc";
import { gradeCode, type GradedOutcome } from "@/lib/quizGrade";
import { isMobile } from "@/lib/platform";
import { Button } from "@/ui/button";
import { CodeEditor } from "@/ui/CodeEditor";
import { CodeRunPanel, ResultTable, useCanRunCode } from "@/ui/CodeRun";
import { useCodeRun, type CodeRun } from "@/ui/useCodeRun";

interface CodeAnswerProps {
  task: CodeTask;
  /** 参考写法：SQL 判分时拿它查出来的比。 */
  solution: string;
  code: string;
  onCode: (code: string) => void;
  /** 判过的是哪一档；第一次交的算数，之后再交只看结果。 */
  outcome?: GradedOutcome | "skip";
  onJudged: (outcome: GradedOutcome) => void;
}

/** 编程题的作答区：从起点写起，能先跑着看，提交时在本机把测试对一遍。 */
export function CodeAnswer(props: CodeAnswerProps) {
  const canRun = useCanRunCode(true);
  return canRun ? <JudgedDesk {...props} /> : <Desk {...props} />;
}

function JudgedDesk(props: CodeAnswerProps) {
  const { task, solution, code, onJudged } = props;
  const run = useCodeRun(
    task.lang,
    useCallback(() => code, [code]),
    useCallback(() => [task.setup], [task.setup]),
    task.tests[0]?.input ?? "",
  );
  // 判完时可能已经又改了几个字，作答情况要按那时的来。
  const judged = useRef(onJudged);
  useEffect(() => {
    judged.current = onJudged;
  }, [onJudged]);

  const submit = () => {
    const sql = task.lang === "sql";
    const check: CodeCheck = { tests: task.tests, setup: task.setup, solution: sql ? solution : "" };
    run.submit(check, (checks, result) => {
      const outcome = gradeCode(sql ? 1 : task.tests.length, checks, result.status);
      if (outcome) judged.current(outcome);
    });
  };
  return <Desk {...props} run={run} submit={submit} />;
}

function Desk({
  task,
  code,
  onCode,
  outcome,
  run,
  submit,
}: CodeAnswerProps & {
  /** 这台设备能跑代码时才有。 */
  run?: CodeRun;
  submit?: () => void;
}) {
  const { t } = useTranslation();
  const [showSetup, setShowSetup] = useState(false);
  const running = run?.step.kind === "running";
  const written = code.trim() !== "";
  // 交卷时没打印东西、也没出错，就只看测试那几行。
  const quiet =
    run?.judging != null &&
    run.step.kind === "done" &&
    run.step.result.status === "ok" &&
    run.chunks.length === 0 &&
    run.tables.length === 0;

  return (
    <div className="mt-3">
      {task.setup && (
        <div className="mb-2">
          <Button size="sm" variant="ghost" className="-ml-2.5" aria-expanded={showSetup} onClick={() => setShowSetup((on) => !on)}>
            {showSetup ? t("quiz.code.hideSetup") : t("quiz.code.showSetup")}
          </Button>
          {showSetup && (
            <div className="mt-1">
              <CodeEditor readOnly value={task.setup} lang={task.lang} label={t("quiz.code.setup")} />
            </div>
          )}
        </div>
      )}
      <div className="ca-code" data-open={(run && run.step.kind !== "closed" && !quiet) || undefined}>
        <CodeEditor
          value={code}
          onChange={onCode}
          onRun={written ? run?.start : undefined}
          lang={task.lang}
          label={t("quiz.code.mine")}
          placeholder={t("quiz.code.placeholder")}
          minLines={6}
        />
        {run && !quiet && <CodeRunPanel run={run} />}
      </div>
      <div className="ca-code-tools">
        {!run && isMobile() && <span className="ca-t-xs text-[var(--text-muted)]">{t("quiz.code.onComputer")}</span>}
        {code !== task.starter && !running && (
          <Button size="sm" variant="ghost" className="-ml-2.5" onClick={() => onCode(task.starter)}>
            {t("quiz.code.restart")}
          </Button>
        )}
        {run && (
          <span className="ml-auto inline-flex items-center gap-2">
            {running ? (
              <Button size="sm" variant="outline" onClick={run.stop}>
                <Square className="!h-3 !w-3" aria-hidden="true" />
                {t("codeRun.stop")}
              </Button>
            ) : (
              <>
                <Button size="sm" variant="ghost" disabled={!written} onClick={run.start}>
                  <Play className="!h-3 !w-3" aria-hidden="true" />
                  {t("codeRun.run")}
                </Button>
                <Button size="sm" variant={outcome ? "outline" : "primary"} disabled={!written} onClick={submit}>
                  {outcome ? t("quiz.code.again") : t("quiz.submit")}
                </Button>
              </>
            )}
          </span>
        )}
      </div>
      {run?.judging && run.step.kind === "done" && run.step.result.status !== "stopped" && (
        <Verdict
          lang={task.lang}
          tests={run.judging.tests}
          checks={run.checks}
          now={gradeCode(task.lang === "sql" ? 1 : run.judging.tests.length, run.checks, run.step.result.status)}
          kept={outcome}
        />
      )}
    </div>
  );
}

/** 交卷以后：过了几条，一条条写得到什么、应该是什么；SQL 答错时摆出应该查出的那张表。 */
function Verdict({
  lang,
  tests,
  checks,
  now,
  kept,
}: {
  lang: CodeTask["lang"];
  tests: CodeTest[];
  checks: CodeCheckResult[];
  now: GradedOutcome | null;
  kept?: GradedOutcome | "skip";
}) {
  const { t } = useTranslation();
  if (now == null) {
    return (
      <p role="status" className="ca-t-xs mt-2 text-[var(--text-muted)]">
        {t(kept ? "quiz.code.didNotRun" : "quiz.code.notCounted")}
      </p>
    );
  }
  const passed = checks.filter((one) => one.ok).length;
  const want = lang === "sql" && !checks[0]?.ok ? checks[0]?.want : null;
  const summary =
    lang === "sql"
      ? t(passed ? "quiz.code.sameTable" : "quiz.code.otherTable")
      : passed === tests.length
        ? t("quiz.code.allPassed", { count: tests.length })
        : t("quiz.code.somePassed", { passed, count: tests.length });
  return (
    <div className="mt-2">
      <p role="status" className="ca-t-xs tabular-nums text-[var(--text-normal)]">
        {summary}
        {kept && kept !== "skip" && kept !== now && (
          <span className="text-[var(--text-muted)]">
            {t("common.clauseSep")}
            {t("quiz.code.firstCounts")}
          </span>
        )}
      </p>
      {lang !== "sql" && (
        <ol className="ca-code-checks">
          {tests.map((test, i) => (
            <TestRow key={i} test={test} result={checks[i]} />
          ))}
        </ol>
      )}
      {want && (
        <div className="mt-2">
          <p className="ca-t-2xs mb-1 font-medium text-[var(--text-faint)]">{t("quiz.code.wantTable")}</p>
          <div className="ca-code-run" data-alone>
            <div className="ca-code-run-tables" tabIndex={0} role="group" aria-label={t("quiz.code.wantTable")}>
              <ResultTable table={want} />
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

function TestRow({ test, result }: { test: CodeTest; result?: CodeCheckResult }) {
  const { t } = useTranslation();
  const printed = test.call == null;
  const Icon = result?.ok ? Check : X;
  return (
    <li>
      {result ? (
        <Icon
          className={`h-3.5 w-3.5 ${result.ok ? "text-[var(--status-ok)]" : "text-[var(--status-err)]"}`}
          aria-label={t(result.ok ? "quiz.code.passed" : "quiz.code.failed")}
        />
      ) : (
        <span className="ca-code-check-skipped" aria-hidden="true" />
      )}
      <div className="min-w-0">
        <p>
          {printed && <span>{t("quiz.code.input")}</span>}
          <code>{(test.call ?? test.input ?? "").trimEnd() || t("quiz.code.nothing")}</code>
        </p>
        {!result && <p>{t("quiz.code.notReached")}</p>}
        {result && !result.ok && (
          <>
            {result.error ? (
              <p>
                <span>{t("quiz.code.raised")}</span>
                <code>{result.error}</code>
              </p>
            ) : (
              <p>
                <span>{t(printed ? "quiz.code.printed" : "quiz.code.got")}</span>
                <code>{result.got?.trimEnd() || t("quiz.code.nothing")}</code>
              </p>
            )}
            <p>
              <span>{t(printed ? "quiz.code.shouldPrint" : "quiz.code.want")}</span>
              <code>{test.expect.trimEnd() || t("quiz.code.nothing")}</code>
            </p>
          </>
        )}
      </div>
    </li>
  );
}
