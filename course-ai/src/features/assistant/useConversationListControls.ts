import { useEffect, useRef, useState, type RefObject } from "react";
import { useTranslation } from "react-i18next";
import { confirm as confirmDialog } from "@tauri-apps/plugin-dialog";
import {
  readAssistantConversation,
  tryDeleteAssistantConversation,
  tryRenameAssistantConversation,
  type AssistantConversationsState,
} from "@/lib/assistantConversations";
import type { AssistantSession } from "@/lib/assistantSession";
import { humanizeError } from "@/lib/errors";

/**
 * 会话列表里的改名和删除：正在改名的是哪一条、草稿、正在删的是哪一条，以及操作完焦点落到哪。
 *
 * 切到别的会话（`activateConversation`）由面板自己做，删掉当前会话时这里调用它。
 */
export function useConversationListControls({
  conversationState,
  setConversationState,
  activeConversationIdRef,
  isGenerating,
  activateConversation,
  setError,
  setStatusAnnouncement,
}: {
  conversationState: AssistantConversationsState;
  setConversationState: (state: AssistantConversationsState) => void;
  activeConversationIdRef: RefObject<string | null>;
  /** 正在生成或执行动作：这时不能删会话。 */
  isGenerating: () => boolean;
  activateConversation: (
    conversationId: string,
    nextState: AssistantConversationsState,
    session: AssistantSession,
  ) => void;
  setError: (message: string) => void;
  setStatusAnnouncement: (message: string) => void;
}) {
  const { t } = useTranslation();
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState("");
  const [deletingConversationId, setDeletingConversationId] = useState<string | null>(null);
  const deletingConversationIdRef = useRef<string | null>(null);
  const pendingDeleteFocusRef = useRef<string | null>(null);
  const conversationButtonRefs = useRef(new Map<string, HTMLButtonElement>());
  const renameButtonRefs = useRef(new Map<string, HTMLButtonElement>());
  const deleteButtonRefs = useRef(new Map<string, HTMLButtonElement>());

  // 删除失败后要把焦点还给删除按钮，但删除中按钮是 disabled 的：此时 focus() 静默无效。
  // 必须等 deletingConversationId 置空、按钮恢复可聚焦后的那一帧再聚焦。
  useEffect(() => {
    if (deletingConversationId !== null) return;
    const restoreId = pendingDeleteFocusRef.current;
    if (!restoreId) return;
    pendingDeleteFocusRef.current = null;
    const frame = requestAnimationFrame(() =>
      deleteButtonRefs.current.get(restoreId)?.focus(),
    );
    return () => cancelAnimationFrame(frame);
  }, [deletingConversationId]);

  function startRename(conversationId: string, title: string) {
    setRenamingId(conversationId);
    setRenameDraft(title);
  }

  /** 退出改名，不动焦点（切会话、关列表时用）。 */
  function resetRename() {
    setRenamingId(null);
    setRenameDraft("");
  }

  function focusConversationControl(
    conversationId: string,
    controls: RefObject<Map<string, HTMLButtonElement>>,
  ) {
    requestAnimationFrame(() => controls.current.get(conversationId)?.focus());
  }

  function cancelConversationRename(conversationId: string) {
    resetRename();
    focusConversationControl(conversationId, renameButtonRefs);
  }

  function submitConversationRename(conversationId: string) {
    const title = renameDraft.trim();
    if (!title) {
      cancelConversationRename(conversationId);
      return;
    }
    const renamed = tryRenameAssistantConversation(conversationId, title);
    if (!renamed.persisted) {
      setError(t("assistant.conversationHistorySaveFailed"));
      return;
    }
    setConversationState(renamed.state);
    setError("");
    setStatusAnnouncement(t("assistant.conversationRenamed", { title }));
    resetRename();
    focusConversationControl(conversationId, conversationButtonRefs);
  }

  async function removeConversation(conversationId: string) {
    if (isGenerating() || deletingConversationIdRef.current) return;
    const conversation = conversationState.conversations.find(({ id }) => id === conversationId);
    if (!conversation) return;
    const title = conversation.title || t("assistant.untitledConversation");
    const index = conversationState.conversations.findIndex(({ id }) => id === conversationId);
    const focusAfterDeleteId =
      conversationState.conversations[index + 1]?.id ??
      conversationState.conversations[index - 1]?.id ??
      null;
    let restoreDeleteFocus = true;
    deletingConversationIdRef.current = conversationId;
    setDeletingConversationId(conversationId);
    setError("");
    setStatusAnnouncement("");
    try {
      const confirmed = await confirmDialog(
        t("assistant.deleteConversationConfirm", { title }),
        {
          title: t("assistant.deleteConversationTitle"),
          kind: "warning",
          okLabel: t("assistant.deleteConversationAction"),
          cancelLabel: t("assistant.deleteConversationCancel"),
        },
      );
      if (!confirmed) return;

      const deleted = tryDeleteAssistantConversation(conversationId);
      if (!deleted.persisted) {
        setError(t("assistant.conversationHistorySaveFailed"));
        return;
      }

      const announcement = t("assistant.conversationDeleted", { title });
      if (conversationId === activeConversationIdRef.current && deleted.state.activeId) {
        const target = readAssistantConversation(deleted.state.activeId);
        if (!target) {
          setConversationState(deleted.state);
          setError(t("assistant.conversationHistorySaveFailed"));
          return;
        }
        restoreDeleteFocus = false;
        activateConversation(deleted.state.activeId, deleted.state, target.session);
        setStatusAnnouncement(announcement);
        return;
      }

      restoreDeleteFocus = false;
      setConversationState(deleted.state);
      setStatusAnnouncement(announcement);
      const nextFocusId = focusAfterDeleteId ?? deleted.state.activeId;
      if (nextFocusId) focusConversationControl(nextFocusId, conversationButtonRefs);
    } catch (cause) {
      setError(t("assistant.deleteConversationFailed", { error: humanizeError(cause) }));
    } finally {
      deletingConversationIdRef.current = null;
      setDeletingConversationId(null);
      if (restoreDeleteFocus) pendingDeleteFocusRef.current = conversationId;
    }
  }

  return {
    renamingId,
    renameDraft,
    setRenameDraft,
    deletingConversationId,
    conversationButtonRefs,
    renameButtonRefs,
    deleteButtonRefs,
    startRename,
    resetRename,
    cancelConversationRename,
    submitConversationRename,
    removeConversation,
  };
}
