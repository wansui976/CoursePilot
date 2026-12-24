import { useCallback, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Check, Copy } from "lucide-react";
import { runnableLang } from "@/lib/runnableCode";
import type { CodeLang } from "@/lib/ipc";
import { cn } from "@/lib/utils";
import { CodeRunButton, CodeRunPanel, useCanRunCode } from "@/ui/CodeRun";
import { useCodeRun } from "@/ui/useCodeRun";

/**
 * 代码块：等宽、横向滚动不折行，右上角一键复制（编程课的回答里常有整段代码）；
 * Python、JavaScript 在电脑上还能原地跑一下，输出接在下面。
 */
export function CodeBlock({ code, lang }: { code: string; lang: string }) {
  const runs = runnableLang(lang);
  const canRun = useCanRunCode(runs != null);
  return runs && canRun ? <RunnableCode code={code} lang={lang} runs={runs} /> : <PlainCode code={code} lang={lang} />;
}

function RunnableCode({ code, lang, runs }: { code: string; lang: string; runs: CodeLang }) {
  const getCode = useCallback(() => code, [code]);
  const run = useCodeRun(runs, getCode);
  return (
    <PlainCode
      code={code}
      lang={lang}
      action={<CodeRunButton run={run} className={cn(run.step.kind === "closed" && SHOWN_ON_HOVER)} />}
      below={<CodeRunPanel run={run} />}
      open={run.step.kind !== "closed"}
    />
  );
}

const SHOWN_ON_HOVER =
  "opacity-0 focus-visible:opacity-100 group-hover/code:opacity-100 [@media(hover:none)]:opacity-100";

function PlainCode({
  code,
  lang,
  action,
  below,
  open = false,
}: {
  code: string;
  lang: string;
  action?: ReactNode;
  below?: ReactNode;
  /** 下面接着一截输出：下沿的圆角和它拼起来。 */
  open?: boolean;
}) {
  const { t } = useTranslation();
  const [copied, setCopied] = useState(false);
  return (
    <div className="ca-code group/code relative my-2" data-open={open || undefined}>
      <pre className="overflow-x-auto rounded-md border border-[var(--border-faint)] bg-[var(--surface-card-hover)] px-3 py-2.5 font-[family-name:var(--mono)] text-[length:var(--fs-sm)] leading-relaxed text-[var(--text-strong)]">
        <code data-lang={lang || undefined}>{code}</code>
      </pre>
      <div className="absolute right-1.5 top-1.5 flex items-center gap-1">
        {action}
        <button
          type="button"
          aria-label={copied ? t("markdown.codeCopied") : t("markdown.copyCode")}
          title={copied ? t("markdown.codeCopied") : t("markdown.copyCode")}
          onClick={() => {
            void navigator.clipboard?.writeText(code).then(
              () => {
                setCopied(true);
                window.setTimeout(() => setCopied(false), 1500);
              },
              () => {},
            );
          }}
          className={cn(
            "grid h-7 w-7 place-items-center rounded-md bg-[var(--surface-panel)] text-[var(--text-muted)] transition-opacity hover:text-[var(--text-strong)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)] motion-reduce:transition-none",
            SHOWN_ON_HOVER,
          )}
        >
          {copied ? <Check className="h-3.5 w-3.5 text-[var(--status-ok)]" /> : <Copy className="h-3.5 w-3.5" />}
        </button>
      </div>
      {below}
    </div>
  );
}
