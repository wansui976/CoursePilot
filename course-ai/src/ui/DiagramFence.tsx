import { useMemo, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { parseDiagram } from "@/lib/diagram";
import { CodeBlock } from "@/ui/CodeBlock";
import { DiagramBlock, DiagramPending } from "@/ui/DiagramBlock";

/**
 * 回答里的一段 ```diagram：校验过就画图；围栏还没闭合（流式中）且 JSON 还不完整时先占位；
 * 画不出来就按原文显示，底下说一句。
 */
export function DiagramFence({
  body,
  open,
  renderText,
}: {
  body: string;
  open?: boolean;
  /** 时间线、层级、对比里的字交给外面的行内渲染（时间戳可点、加粗、公式）。 */
  renderText?: (text: string, key: string) => ReactNode;
}) {
  const { t } = useTranslation();
  const parsed = useMemo(() => parseDiagram(body.trim()), [body]);
  if (parsed.ok) return <DiagramBlock diagram={parsed.diagram} renderText={renderText} />;
  if (open) return <DiagramPending />;
  return (
    <>
      <CodeBlock code={body} lang="json" />
      <p className="ca-diagram-invalid">{t("diagram.invalid")}</p>
    </>
  );
}
