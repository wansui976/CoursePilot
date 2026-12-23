import { useTranslation } from "react-i18next";
import { useQueryClient } from "@tanstack/react-query";
import type { Editor } from "@tiptap/react";
import { qk } from "@/lib/queryKeys";
import { ipc } from "@/lib/ipc";
import type { ObsidianSendResult } from "@/lib/ipc/obsidian";
import { isMobile } from "@/lib/mobileFiles";
import { useObsidianAccess } from "@/lib/useObsidian";
import { tiptapToMarkdown } from "@/lib/tiptapToMarkdown";
import { renderNotesCard } from "@/lib/shareCard/render";
import type { ExportItem } from "../ExportMenu";
import { saveShareCard, shareCardHeader, useShareCardLabels } from "../useShareCard";

/** 笔记面板「导出」菜单里的各项：发送到 Obsidian、从 Obsidian 导入复习卡、Markdown、讲义、分享长图。 */
export function useNotesExportItems(videoId: string, editor: Editor | null) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const shareLabels = useShareCardLabels();
  const obsidian = useObsidianAccess();
  // 「发送到 Obsidian」：送的是此刻编辑器里的内容；送完说清楚是新建还是更新了哪篇。
  const sendToObsidian: ExportItem = {
    label: t("export.sendToObsidian"),
    run: async () => {
      if (!editor || editor.isDestroyed) throw new Error(t("notes.editorUnavailable"));
      const result = await ipc.obsidian.sendNotes(videoId, tiptapToMarkdown(editor.getJSON()));
      return JSON.stringify(result);
    },
    doneMessage: (raw) => {
      const result = JSON.parse(raw) as ObsidianSendResult;
      let text = t(result.created ? "export.obsidianCreated" : "export.obsidianUpdated", {
        path: result.path,
      });
      if (result.attachments || result.slides) {
        text += t("export.obsidianAttachments", { images: result.attachments ?? 0, slides: result.slides ?? 0 });
      }
      if (result.images_dropped) text += t("export.obsidianImagesDropped");
      if (result.needs_vault) text += t("export.obsidianNeedsVault");
      return text;
    },
  };
  // 「从 Obsidian 导入复习卡」：读这一讲那篇里的 问题::答案，加进复习（同一题面不重复）。
  const importCardsFromObsidian: ExportItem = {
    label: t("export.importObsidianCards"),
    run: async () => JSON.stringify(await ipc.obsidian.importCards(videoId)),
    doneMessage: (raw) => {
      const result = JSON.parse(raw) as { path: string; added: number; skipped: number };
      void qc.invalidateQueries({ queryKey: qk.srs.countDue() });
      return t("export.obsidianCardsImported", {
        path: result.path,
        added: result.added,
        skipped: result.skipped,
      });
    },
  };
  const exportItems: ExportItem[] = [
    ...(obsidian.writable ? [sendToObsidian] : []),
    ...(obsidian.enabled ? [importCardsFromObsidian] : []),
    {
      label: "Markdown",
      run: () => {
        if (!editor || editor.isDestroyed) {
          return Promise.reject(new Error(t("notes.editorUnavailable")));
        }
        return ipc.export.notes(videoId, tiptapToMarkdown(editor.getJSON()));
      },
      mime: "text/markdown",
      saveAs: "notes.md",
    },
    {
      // 讲义：A4 打印页，左边留装订线、打两个孔；桌面端打开后直接弹出打印框，存成 PDF。
      label: t("export.notesPrint"),
      run: () => {
        if (!editor || editor.isDestroyed) {
          return Promise.reject(new Error(t("notes.editorUnavailable")));
        }
        return ipc.export.notesPrint(videoId, editor.getHTML(), !isMobile());
      },
      mime: "application/pdf",
      saveAs: "notes-print.html",
    },
    {
      // 分享长图：按当前编辑器里的内容画，用户刚改的也算。
      label: t("export.notesImage"),
      run: () => {
        if (!editor || editor.isDestroyed) {
          return Promise.reject(new Error(t("notes.editorUnavailable")));
        }
        const canvas = renderNotesCard(
          shareCardHeader(qc, videoId, t("shareCard.notesKind")),
          tiptapToMarkdown(editor.getJSON()),
          shareLabels,
        );
        return saveShareCard(canvas, { videoId, fileName: t("shareCard.notesFile") });
      },
      mime: "image/png",
    },
  ];
  return { obsidian, exportItems };
}
