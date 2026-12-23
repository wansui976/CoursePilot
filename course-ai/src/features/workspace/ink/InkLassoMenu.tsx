import { useEffect, useMemo, useRef, useState } from "react";
import { useMutation } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { WritingPencil } from "@/features/assistant/WritingPencil";
import { prepareAssistantImage } from "@/lib/assistantImages";
import { frameRect, strokesInLoop, type InkLoop, type Insets } from "@/lib/ink";
import { ipc, type InkStroke } from "@/lib/ipc";
import { useInlineAsk } from "@/stores/inlineAsk";
import { Button } from "@/ui/button";
import { ErrorNote } from "@/ui/ErrorNote";
import { MathText } from "@/ui/MathText";
import { composeHandwriting, composeInk } from "./composeInk";
import { useInkInsert } from "./useInkInsert";

const COPIED_MS = 1500;

/**
 * 圈住一块以后能做的：问 AI（连图带字附给助手）、把圈里的手写转成文字、只把这一块插进笔记。
 * 转文字只在圈里有笔写的字时给；认字要请模型，点了才请求。
 */
export function InkLassoMenu({
  videoId,
  ms,
  loop,
  strokes,
  picture,
  onLeave,
}: {
  videoId: string;
  /** 这一块在视频的哪一刻。 */
  ms: number;
  loop: InkLoop;
  strokes: readonly InkStroke[];
  /** 底下那张图和它裁掉的边。 */
  picture: () => Promise<{ image: HTMLImageElement; crop: Insets }>;
  /** 问出去了、或者要去设置：把整屏的大图收起来。 */
  onLeave: () => void;
}) {
  const { t } = useTranslation();
  const insert = useInkInsert(videoId);
  const copyTimer = useRef(0);
  const [copied, setCopied] = useState(false);
  useEffect(() => () => window.clearTimeout(copyTimer.current), []);
  const written = useMemo(
    () => strokesInLoop(strokes.filter((stroke) => stroke.tool === "pen"), loop),
    [strokes, loop],
  );

  const region = async () => {
    const { image, crop } = await picture();
    return composeInk(image, strokes, crop, loop);
  };
  const ask = useMutation({
    mutationFn: async () => prepareAssistantImage(await region()),
    onSuccess: (image) => {
      useInlineAsk.getState().askAbout("", ms, undefined, { template: "region", images: [image] });
      onLeave();
    },
  });
  const read = useMutation({
    mutationFn: async () => {
      const { image, crop } = await picture();
      const frame = frameRect({ x: 0, y: 0, w: image.naturalWidth, h: image.naturalHeight }, crop);
      const drawn = await composeHandwriting(written, frame.w / frame.h);
      return ipc.slideInk.readHandwriting(videoId, ms, await prepareAssistantImage(drawn));
    },
  });

  async function copy(text: string) {
    // 剪贴板可能不可用（没给权限）：不显示假的成功。
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      return;
    }
    setCopied(true);
    window.clearTimeout(copyTimer.current);
    copyTimer.current = window.setTimeout(() => setCopied(false), COPIED_MS);
  }

  const insertLabel = insert.state === "done" ? t("slideInk.inserted") : t("slideInk.insert");
  const failure = ask.error ?? read.error ?? insert.error;
  return (
    <div role="group" aria-label={t("slideInk.lassoActions")} className="ca-ink-pop-body">
      {read.data ? (
        <div className="ca-ink-read">
          <div className="ca-ink-read-text" tabIndex={0}>
            <MathText text={read.data} />
          </div>
          <div className="flex justify-end gap-1">
            <Button type="button" size="sm" variant="ghost" onClick={() => void copy(read.data)}>
              {copied ? t("slideInk.copied") : t("slideInk.copy")}
            </Button>
            <Button
              type="button"
              size="sm"
              disabled={insert.state === "busy"}
              onClick={() => void insert.insertText(ms, read.data)}
            >
              {insertLabel}
            </Button>
          </div>
        </div>
      ) : read.isPending ? (
        <div className="ca-ink-read ca-ink-reading" role="status">
          <WritingPencil />
          {t("slideInk.reading")}
        </div>
      ) : (
        <div className="ca-ink-pop-row">
          <Button
            type="button"
            size="sm"
            variant="primary"
            className="shadow-[var(--shadow-pop)]"
            disabled={ask.isPending}
            onClick={() => ask.mutate()}
          >
            {t("transcript.askAi")}
          </Button>
          {written.length > 0 && (
            <Button
              type="button"
              size="sm"
              className="shadow-[var(--shadow-pop)]"
              title={t("slideInk.readTitle")}
              onClick={() => read.mutate()}
            >
              {t("slideInk.read")}
            </Button>
          )}
          <Button
            type="button"
            size="sm"
            className="shadow-[var(--shadow-pop)]"
            disabled={insert.state === "busy"}
            onClick={() => void insert.insert(ms, region)}
          >
            {insertLabel}
          </Button>
        </div>
      )}
      {failure != null && <ErrorNote className="ca-ink-pop-error" error={failure} onLeave={onLeave} />}
    </div>
  );
}
