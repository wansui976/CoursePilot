import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useObsidianWritable } from "@/lib/useObsidian";
import { useTranslation } from "react-i18next";
import { ipc, type MistakeCard } from "@/lib/ipc";
import { qk } from "@/lib/queryKeys";
import { renderInlineMarkdown } from "@/lib/renderMarkdown";
import { cardHeadline } from "@/lib/cardText";
import { prefersReducedMotion } from "@/lib/viewTransition";
import { Button } from "@/ui/button";
import { humanizeError } from "@/lib/errors";
import { MistakeVariantDialog } from "./MistakeVariantDialog";

/** 连对几次赢回来（与后端 MISTAKE_STREAK_TO_CLEAR 一致）。 */
const STREAK_TO_CLEAR = 3;
/** 翻一张：最上面那张绕活页环转开的时长（与 design.css 的 ca-ring-flip 一致）。 */
const FLIP_MS = 340;
/** 环上最多看得见几张（最上面一张 + 后面两张露出的边）。 */
const VISIBLE = 3;

/**
 * 错题本：答错过的卡打了孔、串在一只活页环上，像考前那串抽认卡。最上面一张写题面、
 * 答错次数和「连对 ●○○」；后面的卡绕着环微微张开，露得越多还剩越多。点一下（或按 →）
 * 最上面那张绕环转开、翻到最后。连对三次、再做对一道变式题的那张从环上取下（数据刷新后它就
 * 不在了）；连对够了、变式还没做对的写「还差一道变式题」。「来一道变式」给最上面那张现出一道
 * 同类题，不用等连对够次数。
 * 这次打开时还有错题、后来都赢回来了：只剩一只空环和一句话；一开始就没有错题：什么都不显示。
 * courseId 为空时是全部课程。
 */
export function MistakeDeck(props: { courseId?: string | null; onReview: () => void; className?: string }) {
  // 做完的那张可能就离开了错题本、整本都空了：对话框挂在外面，不跟着卡片环一起换掉。
  const [asked, setAsked] = useState<MistakeCard | null>(null);
  return (
    <>
      <CardRing {...props} onAskVariant={setAsked} />
      {asked && (
        <MistakeVariantDialog
          card={asked}
          streakLeft={Math.max(0, STREAK_TO_CLEAR - asked.streak)}
          onClose={() => setAsked(null)}
        />
      )}
    </>
  );
}

function CardRing({
  courseId = null,
  onReview,
  onAskVariant,
  className,
}: {
  courseId?: string | null;
  onReview: () => void;
  onAskVariant: (card: MistakeCard) => void;
  className?: string;
}) {
  const { t } = useTranslation();
  const { data: mistakes = [] } = useQuery({
    queryKey: qk.srs.mistakes(courseId),
    queryFn: () => ipc.srs.mistakes(courseId),
    retry: false,
  });
  // 「导出到 Obsidian」：整本错题本（所有课程）写成一篇，题面写成 问题::答案。
  const obsidianWritable = useObsidianWritable();
  const exportMistakes = useMutation({ mutationFn: () => ipc.obsidian.exportMistakes() });
  const [offset, setOffset] = useState(0);
  const [flipping, setFlipping] = useState(false);
  const hadMistakes = useRef(false);
  if (mistakes.length > 0) hadMistakes.current = true;

  useEffect(() => {
    if (offset >= mistakes.length) setOffset(0);
  }, [mistakes.length, offset]);

  if (mistakes.length === 0) {
    if (!hadMistakes.current) return null;
    return (
      <section className={`ca-mistakes ${className ?? ""}`} aria-labelledby="mistake-deck-title">
        <div className="ca-mistakes-head">
          <h3 id="mistake-deck-title">{t("mistakes.title")}</h3>
        </div>
        <div className="ca-ring-deck" data-empty="">
          <span className="ca-ring" aria-hidden="true" />
          <p className="ca-ring-empty">{t("mistakes.allWon")}</p>
        </div>
      </section>
    );
  }

  const count = mistakes.length;
  const start = offset % count;
  const order = Array.from({ length: Math.min(VISIBLE, count) }, (_, i) => mistakes[(start + i) % count]);
  const top = order[0];

  function flip() {
    if (count < 2 || flipping) return;
    if (prefersReducedMotion()) {
      setOffset((value) => value + 1);
      return;
    }
    setFlipping(true);
    window.setTimeout(() => {
      setFlipping(false);
      setOffset((value) => value + 1);
    }, FLIP_MS);
  }

  function onKeyDown(event: KeyboardEvent<HTMLButtonElement>) {
    if (event.key === "ArrowRight") {
      event.preventDefault();
      flip();
    }
  }

  return (
    <section className={`ca-mistakes ${className ?? ""}`} aria-labelledby="mistake-deck-title">
      <div className="ca-mistakes-head">
        <h3 id="mistake-deck-title">{t("mistakes.title")}</h3>
        <span className="ca-mistakes-count">{t("mistakes.count", { count })}</span>
        {obsidianWritable && (
          <button
            type="button"
            onClick={() => exportMistakes.mutate()}
            disabled={exportMistakes.isPending}
            title={t("mistakes.exportObsidianTitle")}
            className="ca-hit-expand relative ml-auto rounded-[var(--r-xs)] px-1.5 text-[length:var(--fs-xs)] text-[var(--text-muted)] hover:bg-[var(--surface-card-hover)] hover:text-[var(--text-strong)] disabled:opacity-50"
          >
            {exportMistakes.isPending ? t("mistakes.exportingObsidian") : t("mistakes.exportObsidian")}
          </button>
        )}
      </div>
      {(exportMistakes.isSuccess || exportMistakes.isError) && (
        <p role="status" className="mb-2 text-[length:var(--fs-xs)] text-[var(--text-muted)]">
          {exportMistakes.isError
            ? t("mistakes.exportObsidianFailed", { error: humanizeError(exportMistakes.error) })
            : t("mistakes.exportObsidianDone", { path: exportMistakes.data!.path })}
        </p>
      )}
      <div className="ca-ring-deck">
        {/* 后面的卡先画，绕着环一张比一张张得开一点。 */}
        {order
          .slice(1)
          .reverse()
          .map((card, index, rest) => (
            <div
              key={`${card.card_id}-under`}
              className="ca-ring-card"
              data-depth={rest.length - index}
              aria-hidden="true"
            >
              <span className="ca-ring-hole" />
            </div>
          ))}
        <button
          key={top.card_id}
          type="button"
          className="ca-ring-card ca-ring-card--top"
          data-flipping={flipping ? "" : undefined}
          disabled={count < 2}
          aria-label={count > 1 ? t("mistakes.flip", { index: start + 1, total: count }) : undefined}
          onClick={flip}
          onKeyDown={onKeyDown}
        >
          <span className="ca-ring-hole" aria-hidden="true" />
          <span className="lbl">{t("mistakes.missed", { count: top.lapses })}</span>
          <span className="q">{renderInlineMarkdown(cardHeadline(top.front))}</span>
          <span
            className="streak"
            role="img"
            aria-label={
              top.needs_variant
                ? t("mistakes.needsVariant")
                : t("mistakes.streak", { count: top.streak, total: STREAK_TO_CLEAR })
            }
          >
            {t("mistakes.streakLabel")}
            {Array.from({ length: STREAK_TO_CLEAR }, (_, i) => (
              <i key={i} className={i < top.streak ? "on" : undefined} />
            ))}
            <span>
              {top.needs_variant ? t("mistakes.needsVariant") : `${top.streak} / ${STREAK_TO_CLEAR}`}
            </span>
          </span>
        </button>
        <span className="ca-ring" aria-hidden="true" />
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <Button variant="default" size="sm" onClick={onReview}>
          {t("mistakes.review")}
        </Button>
        {/* 有的错题出不了变式（不是练习题，或原题已经不在题库里）：翻到它时空着位置，按钮不来回跳。 */}
        {mistakes.some((card) => card.can_variant) && (
          <Button
            variant="ghost"
            size="sm"
            className={top.can_variant ? undefined : "invisible"}
            title={t("mistakes.variantTitle")}
            onClick={() => onAskVariant(top)}
          >
            {t("mistakes.variant")}
          </Button>
        )}
      </div>
    </section>
  );
}
