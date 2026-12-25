import { useEffect } from "react";
import type { CodeLang } from "@/lib/ipc";
import { CodeRunButton, CodeRunPanel, useCanRunCode, type RunOutput } from "@/ui/CodeRun";
import { useCodeRun } from "@/ui/useCodeRun";

/**
 * 笔记里 Python / JavaScript / SQL 代码块上的「运行」和下面的输出（挂在代码块的节点视图里，有自己的 React 根）。
 * 输出不写进笔记；点「插进笔记」才接在这块后面：打印的字是一块 `output`，表接成表格，图存进笔记图片库。
 */
export function NoteCodeRun({
  lang,
  getCode,
  getBefore,
  onInsert,
  onOpenChange,
}: {
  lang: CodeLang;
  /** 点的时候现取：代码随时在改。 */
  getCode: () => string;
  /** 这篇笔记里前面的 SQL 代码块。 */
  getBefore: () => string[];
  /** 只读的笔记（历史版本）不给。 */
  onInsert?: (output: RunOutput) => void | Promise<void>;
  onOpenChange: (open: boolean) => void;
}) {
  const canRun = useCanRunCode(true);
  const run = useCodeRun(lang, getCode, getBefore);
  const open = run.step.kind !== "closed";
  useEffect(() => onOpenChange(open), [onOpenChange, open]);
  if (!canRun) return null;
  return (
    <>
      <CodeRunButton run={run} className="ca-note-code-button" />
      <CodeRunPanel run={run} onInsert={onInsert} />
    </>
  );
}
