import { useEffect, useMemo, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import type { Editor } from "@tiptap/react";
import { ArrowDownToLine, GitCompare } from "lucide-react";
import { ipc } from "@/lib/ipc";
import { lineDiff } from "@/lib/lineDiff";
import { markdownToTiptap } from "@/lib/markdownToTiptap";
import { tiptapToMarkdown } from "@/lib/tiptapToMarkdown";
import { Modal } from "@/ui/dialog";
import { Button } from "@/ui/button";

/**
 * 笔记双向同步的提示条：这一讲发送过 Obsidian，而 Obsidian 那一节后来改过，就在笔记上方说一声，
 * 给「看改动」「拉回来」「不用」。两边都改过时说清楚拉回来会替换这边（被替换的版本照常留在历史里）。
 * 每次打开这一讲的笔记比一次；没发送过、Obsidian 没开或连不上都什么都不显示。
 */
export function ObsidianSyncNotice({
  videoId,
  editor,
  ready,
}: {
  videoId: string;
  editor: Editor | null;
  /** 笔记已经装进编辑器（否则拿到的是空文档）。 */
  ready: boolean;
}) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const [dismissed, setDismissed] = useState(false);
  const [diffOpen, setDiffOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const queryKey = ["obsidian-note-sync", videoId];
  const { data } = useQuery({
    queryKey,
    queryFn: () => {
      const local = editor && !editor.isDestroyed ? tiptapToMarkdown(editor.getJSON()) : "";
      return ipc.obsidian.noteSyncStatus(videoId, local);
    },
    enabled: ready && Boolean(editor),
    staleTime: Infinity,
    gcTime: 0,
    retry: false,
  });
  useEffect(() => setDismissed(false), [videoId]);

  const local = useMemo(
    () => (diffOpen && editor && !editor.isDestroyed ? tiptapToMarkdown(editor.getJSON()) : ""),
    [diffOpen, editor],
  );
  if (!data?.obsidian_changed || !data.obsidian_markdown || dismissed || !editor) return null;
  const remote = data.obsidian_markdown;

  async function markSynced() {
    if (!editor || editor.isDestroyed) return;
    await ipc.obsidian.noteMarkSynced(videoId, tiptapToMarkdown(editor.getJSON())).catch(() => undefined);
    setDismissed(true);
    void qc.invalidateQueries({ queryKey });
  }

  async function pull() {
    if (!editor || editor.isDestroyed) return;
    setBusy(true);
    try {
      // 一次普通编辑：照常自动保存，被替换的内容由笔记历史留底，也能 ⌘Z 撤回。
      editor.chain().focus().setContent(markdownToTiptap(remote)).run();
      setDiffOpen(false);
      await markSynced();
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <div role="note" className="ca-callout info mb-3">
        <ArrowDownToLine className="ca-callout-icon" />
        <span className="min-w-0 flex-1 text-[var(--text-normal)]">
          {data.local_changed ? t("notes.obsidianBothChanged") : t("notes.obsidianChanged")}
        </span>
        <button type="button" className="ca-callout-act" onClick={() => setDiffOpen(true)}>
          <GitCompare className="h-3 w-3" />
          {t("notes.obsidianShowDiff")}
        </button>
        <button type="button" className="ca-callout-act" disabled={busy} onClick={() => void pull()}>
          {t("notes.obsidianPull")}
        </button>
        <button type="button" className="ca-callout-act" disabled={busy} onClick={() => void markSynced()}>
          {t("notes.obsidianKeepLocal")}
        </button>
      </div>
      <Modal
        open={diffOpen}
        onOpenChange={setDiffOpen}
        title={t("notes.obsidianDiffTitle")}
        description={data.path ?? undefined}
        size="lg"
      >
        <p className="mb-2 text-xs text-[var(--text-muted)]">{t("notes.obsidianDiffLegend")}</p>
        <pre className="ca-sync-diff">
          {lineDiff(local, remote).map((line, index) => (
            <span key={index} data-kind={line.kind}>
              {line.kind === "add" ? "+ " : line.kind === "del" ? "− " : "  "}
              {line.text}
              {"\n"}
            </span>
          ))}
        </pre>
        <div className="mt-4 flex flex-wrap justify-end gap-2">
          <Button variant="ghost" size="sm" onClick={() => void markSynced().then(() => setDiffOpen(false))}>
            {t("notes.obsidianKeepLocal")}
          </Button>
          <Button variant="primary" size="sm" disabled={busy} onClick={() => void pull()}>
            {t("notes.obsidianPull")}
          </Button>
        </div>
      </Modal>
    </>
  );
}
