import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { useOptionalShell } from "@/app/shell";
import { ipc, type MistakeCard } from "@/lib/ipc";
import { qk } from "@/lib/queryKeys";
import { sanitizeQuestion } from "@/lib/quizGrade";
import { renderInlineMarkdown } from "@/lib/renderMarkdown";
import { Button } from "@/ui/button";
import { Modal } from "@/ui/dialog";
import { ErrorNote } from "@/ui/ErrorNote";
import { MistakeVariantBlock } from "./MistakeVariantBlock";

let dialogSequence = 0;

/**
 * 错题本里点的「来一道变式」：不用等连对够次数，现在就换一道同类题做。上面一行小字是原题，
 * 下面和复习里的变式题是同一块。关掉不做也行，出好的那道留着下次用。
 */
export function MistakeVariantDialog({
  card,
  streakLeft,
  onClose,
}: {
  card: MistakeCard;
  /** 原题还要再连对几次。 */
  streakLeft: number;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const shell = useOptionalShell();
  const [session] = useState(() => ++dialogSequence);
  // null 是今天已经出够了。
  const query = useQuery({
    queryKey: qk.srs.variantAsked(card.card_id, session),
    queryFn: async () => {
      const made = await ipc.srs.requestVariant(card.card_id);
      if (!made) return null;
      const question = sanitizeQuestion(made.question);
      if (!question) throw new Error(t("review.variant.unusable"));
      return { id: made.id, changed: made.changed, question };
    },
    staleTime: Infinity,
    gcTime: 0,
    retry: false,
  });

  return (
    <Modal
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      size="lg"
      title={t("review.variant.label")}
      description={
        <span className="line-clamp-2">
          {t("review.variant.original")}
          {renderInlineMarkdown(card.front)}
        </span>
      }
    >
      {query.isError ? (
        <ErrorNote className="mt-4" error={query.error} onRetry={() => void query.refetch()} />
      ) : query.data === null ? (
        <>
          <p role="status" className="mt-4 text-sm text-[var(--text-normal)]">
            {t("review.variant.dailyLimit")}
          </p>
          <div className="mt-4 flex justify-end">
            <Button variant="default" size="sm" onClick={onClose}>
              {t("common.close")}
            </Button>
          </div>
        </>
      ) : (
        <MistakeVariantBlock
          className="mt-4 border-t border-[var(--border-subtle)] pt-4"
          variant={query.data ?? null}
          videoId={card.video_id}
          streakLeft={streakLeft}
          nextLabel={t("common.close")}
          onJump={(ms) => {
            onClose();
            if (card.video_id) shell?.openVideoAt(card.video_id, ms);
          }}
          onDone={onClose}
        />
      )}
    </Modal>
  );
}
