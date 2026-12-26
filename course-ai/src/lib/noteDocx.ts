import type { JSONContent } from "@tiptap/core";
import { diagramOutline, parseDiagram } from "./diagram";
import { markdownToTiptap } from "./markdownToTiptap";
import { latexToOmml } from "./omml";
import { formatMs } from "./time";
import { noteLinkText } from "./videoTitle";

/**
 * 导出 Word 前把笔记文档里只有前端算得出的东西补上，其余交给后端（`docx.rs`）排版：
 * 公式带上 Word 原生公式（`omml`，读不懂的没有这一项，后端写成原文），
 * 时间戳带上显示的写法，互链的讲名去掉文件后缀，示意图块换成文字大纲（Word 里放一段 JSON 没法读）。
 */
export function noteDocForDocx(doc: JSONContent): JSONContent {
  return { ...doc, content: (doc.content ?? []).flatMap(convert) };
}

function convert(node: JSONContent): JSONContent[] {
  if (node.type === "math") {
    const latex = String(node.attrs?.latex ?? "");
    const omml = latexToOmml(latex, Boolean(node.attrs?.display));
    return [{ ...node, attrs: { ...node.attrs, omml } }];
  }
  if (node.type === "timestamp") {
    return [{ ...node, attrs: { ...node.attrs, label: formatMs(Number(node.attrs?.ms ?? 0)) } }];
  }
  if (node.type === "noteLink") {
    return [{ ...node, attrs: { ...node.attrs, label: noteLinkText(node.attrs) } }];
  }
  if (node.type === "codeBlock" && node.attrs?.language === "diagram") {
    const parsed = parseDiagram((node.content ?? []).map((child) => child.text ?? "").join("").trim());
    if (parsed.ok) {
      const outline = markdownToTiptap(diagramOutline(parsed.diagram)) as JSONContent;
      return (outline.content ?? []).flatMap(convert);
    }
  }
  return [node.content ? { ...node, content: node.content.flatMap(convert) } : node];
}
