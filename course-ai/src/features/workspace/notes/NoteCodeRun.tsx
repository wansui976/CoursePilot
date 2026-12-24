import { useEffect } from "react";
import type { CodeLang } from "@/lib/ipc";
import { CodeRunButton, CodeRunPanel, useCanRunCode } from "@/ui/CodeRun";
import { useCodeRun } from "@/ui/useCodeRun";

/**
 * 笔记里 Python / JavaScript 代码块上的「运行」和下面的输出（挂在代码块的节点视图里，有自己的 React 根）。
 * 输出不写进笔记；点「插进笔记」才在这块后面接一块 `output`。
 */
export function NoteCodeRun({
  lang,
  getCode,
  onInsert,
  onOpenChange,
}: {
  lang: CodeLang;
  /** 点的时候现取：代码随时在改。 */
  getCode: () => string;
  /** 只读的笔记（历史版本）不给。 */
  onInsert?: (output: string) => void;
  onOpenChange: (open: boolean) => void;
}) {
  const canRun = useCanRunCode(true);
  const run = useCodeRun(lang, getCode);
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
