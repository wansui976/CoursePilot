import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useQueryClient } from "@tanstack/react-query";
import { humanizeError } from "@/lib/errors";
import { notesCoordinator } from "@/lib/notesCoordinator";
import { qk } from "@/lib/queryKeys";
import { visibleAnswer } from "./socratic";
import type { Turn } from "./turnModel";

/** 「已复制」「已存进笔记」的提示停留多久。 */
const MARK_MS = 1500;

/**
 * 把回答拿出助手：复制一条回答、存进当前视频的笔记、把整段对话按 Markdown 复制。
 *
 * 前两种按完会在那一条回答上短暂标一下（`copiedTurnId` / `savedToNotesTurnId`），切会话时
 * 用 `clearMarks` 清掉。
 */
export function useAnswerExports({
  contextVideoId,
  turns,
  setError,
  setStatusAnnouncement,
}: {
  contextVideoId: string | null | undefined;
  turns: Turn[];
  setError: (message: string) => void;
  setStatusAnnouncement: (message: string) => void;
}) {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const [copiedTurnId, setCopiedTurnId] = useState<string | null>(null);
  const [savedToNotesTurnId, setSavedToNotesTurnId] = useState<string | null>(null);
  const copyTimerRef = useRef<number | null>(null);
  const saveToNotesTimerRef = useRef<number | null>(null);

  useEffect(
    () => () => {
      if (copyTimerRef.current != null) window.clearTimeout(copyTimerRef.current);
      if (saveToNotesTimerRef.current != null) window.clearTimeout(saveToNotesTimerRef.current);
    },
    [],
  );

  async function copyAnswer(turn: Turn) {
    const answer = visibleAnswer(turn);
    if (!answer || !navigator.clipboard?.writeText) {
      setError(t("assistant.clipboardUnavailable"));
      return;
    }
    try {
      await navigator.clipboard.writeText(answer);
      setCopiedTurnId(turn.id);
      if (copyTimerRef.current != null) window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = window.setTimeout(() => setCopiedTurnId(null), MARK_MS);
    } catch (e) {
      setError(t("assistant.copyFailed", { error: humanizeError(e) }));
    }
  }

  /** 把一条回答追加进当前视频的笔记（Tiptap 文档）。 */
  async function saveToNotes(turn: Turn) {
    const videoId = turn.context?.video_id ?? contextVideoId;
    if (!videoId) {
      setError(t("assistant.notesNeedVideo"));
      return;
    }
    try {
      await notesCoordinator.appendAnswer(videoId, visibleAnswer(turn, { keepDiagrams: true }));
      void queryClient.invalidateQueries({ queryKey: qk.artifact("notes", videoId) });
      setSavedToNotesTurnId(turn.id);
      if (saveToNotesTimerRef.current != null) window.clearTimeout(saveToNotesTimerRef.current);
      saveToNotesTimerRef.current = window.setTimeout(() => setSavedToNotesTurnId(null), MARK_MS);
    } catch (e) {
      setError(humanizeError(e));
    }
  }

  /** 整段对话按 Markdown 复制：拿去存笔记、发给同学或贴进别的工具都方便。 */
  async function copyConversation() {
    const visible = turns.filter((turn) => !turn.pending);
    if (visible.length === 0) return;
    const me = t("assistant.transcriptMe");
    const ai = t("assistant.title");
    const text = visible
      .map((turn) => {
        const images = turn.imageCount
          ? `\n${t("assistant.transcriptImages", { count: turn.imageCount })}`
          : "";
        const answer = visibleAnswer(turn).trim() || t("assistant.emptyAnswerFallback");
        return `**${me}**：${turn.question}${images}\n\n**${ai}**：\n${answer}`;
      })
      .join("\n\n---\n\n");
    try {
      if (!navigator.clipboard?.writeText) throw new Error("clipboard unavailable");
      await navigator.clipboard.writeText(text);
      setStatusAnnouncement(t("assistant.conversationCopied"));
    } catch {
      setError(t("assistant.clipboardUnavailable"));
    }
  }

  function clearMarks() {
    setCopiedTurnId(null);
    setSavedToNotesTurnId(null);
  }

  return {
    copiedTurnId,
    savedToNotesTurnId,
    copyAnswer,
    saveToNotes,
    copyConversation,
    clearMarks,
  };
}
