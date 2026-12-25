import type { ReactNode } from "react";
import { CARD_FENCE } from "@/lib/cardText";
import { renderInlineMarkdown } from "@/lib/renderMarkdown";

/** 卡片上的一段字：编程题的起点和参考写法是围栏代码，照原样分行、靠左；其余照行内格式排。 */
export function CardText({ text }: { text: string }) {
  if (!text.includes("```")) return <>{renderInlineMarkdown(text)}</>;
  const parts: ReactNode[] = [];
  let last = 0;
  const words = (segment: string) => {
    const body = segment.replace(/^\n+|\n+$/g, "");
    if (body) parts.push(<span key={parts.length}>{renderInlineMarkdown(body)}</span>);
  };
  for (const match of text.matchAll(CARD_FENCE)) {
    words(text.slice(last, match.index));
    parts.push(
      <code key={parts.length} className="ca-card-code">
        {match[1].split("\n").map((line, i) => {
          // 折下来的半行挂在这一行的缩进后面，看得出不是新的一行。
          const hang = `${(line.match(/^ */)?.[0].length ?? 0) + 2}ch`;
          return (
            <span key={i} style={{ paddingLeft: hang, textIndent: `-${hang}` }}>
              {`${line}\n`}
            </span>
          );
        })}
      </code>,
    );
    last = match.index + match[0].length;
  }
  words(text.slice(last));
  return <>{parts}</>;
}
