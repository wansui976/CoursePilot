import type { QueryClient } from "@tanstack/react-query";
import type { JSONContent } from "@tiptap/core";
import { ipc } from "@/lib/ipc";
import { stripMindmapTimestamps } from "@/lib/mindmapTimestamps";
import { noteDocForDocx } from "@/lib/noteDocx";
import { qk } from "@/lib/queryKeys";
import { CARD_SCALE, canvasToPngBase64, renderMindmapFigure } from "@/lib/shareCard/render";

/** 笔记导出成 Word：公式转成 Word 原生公式；这一讲有脑图就画一张附在最后一页。 */
export async function exportNotesDocx(
  queryClient: QueryClient,
  videoId: string,
  doc: JSONContent,
  { title, mindmapHeading }: { title: string; mindmapHeading: string },
): Promise<string> {
  const md = await queryClient.fetchQuery({
    queryKey: qk.artifact("mindmap", videoId),
    queryFn: () => ipc.ai.getMindmap(videoId),
  });
  return ipc.export.notesDocx(
    videoId,
    noteDocForDocx(doc),
    md?.trim() ? await mindmapFigure(md, title, mindmapHeading) : null,
  );
}

async function mindmapFigure(md: string, title: string, heading: string) {
  // markmap 解析库不小，笔记面板平时用不到，导出时才加载。
  const { markmapToTree } = await import("@/lib/shareCard/mindmapTree");
  const tree = markmapToTree(stripMindmapTimestamps(md), title);
  if (!tree) return null;
  return { heading, pngBase64: canvasToPngBase64(renderMindmapFigure(tree)), scale: CARD_SCALE };
}
