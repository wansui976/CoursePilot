import { useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Camera, ImagePlus, X } from "lucide-react";
import { isMobile } from "@/lib/platform";
import { prepareAssistantImage } from "@/lib/assistantImages";
import { Button } from "@/ui/button";
import { ImageLightbox } from "@/features/assistant/ImageLightbox";

/**
 * 简答 / 改错题交手写解答：手机上直接拍，电脑上选一张图（也可以粘贴、拖进答题框）。
 * 照片和助手附图一样压到长边 2048 再交给能看图的大模型判。
 */
export function PhotoAnswerButton({
  disabled,
  onPhoto,
  onError,
}: {
  disabled: boolean;
  onPhoto: (dataUrl: string) => void;
  onError: (error: unknown) => void;
}) {
  const { t } = useTranslation();
  const inputRef = useRef<HTMLInputElement>(null);
  const mobile = isMobile();
  const label = mobile ? t("quiz.photo.take") : t("quiz.photo.attach");
  return (
    <>
      <Button
        type="button"
        size="sm"
        variant="ghost"
        className="ca-touch-44 gap-1.5"
        disabled={disabled}
        title={t("quiz.photo.hint")}
        onClick={() => inputRef.current?.click()}
      >
        {mobile ? <Camera className="h-3.5 w-3.5" aria-hidden="true" /> : <ImagePlus className="h-3.5 w-3.5" aria-hidden="true" />}
        {label}
      </Button>
      <input
        ref={inputRef}
        type="file"
        accept="image/*"
        // 手机上直接开后置相机拍纸上的字。
        capture={mobile ? "environment" : undefined}
        hidden
        data-testid="quiz-photo-input"
        onChange={(event) => {
          const file = Array.from(event.target.files ?? []).find((one) => one.type.startsWith("image/"));
          // 清空，同一张图去掉后还能再选一次。
          event.target.value = "";
          if (file) prepareAssistantImage(file).then(onPhoto, onError);
        }}
      />
    </>
  );
}

/** 交上来的照片：点开看大图；判分前角上有个叉可以去掉。 */
export function PhotoAnswerPreview({ src, onRemove }: { src: string; onRemove?: () => void }) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  return (
    <div className="relative mt-2 inline-block max-w-full align-top">
      <button
        type="button"
        aria-label={t("quiz.photo.view")}
        title={t("quiz.photo.view")}
        onClick={() => setOpen(true)}
        className="block max-w-full overflow-hidden rounded-md border border-[var(--border-subtle)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
      >
        <img src={src} alt={t("quiz.photo.alt")} className="block max-h-40 max-w-full object-contain" />
      </button>
      {onRemove && (
        <button
          type="button"
          aria-label={t("quiz.photo.remove")}
          title={t("quiz.photo.remove")}
          onClick={onRemove}
          className="ca-hit-expand absolute -right-1.5 -top-1.5 grid h-5 w-5 place-items-center rounded-full border border-[var(--border-subtle)] bg-[var(--surface-panel)] text-[var(--text-muted)] transition-colors hover:text-[var(--text-strong)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
        >
          <X className="h-3 w-3" aria-hidden="true" />
        </button>
      )}
      <ImageLightbox images={[src]} index={open ? 0 : null} onClose={() => setOpen(false)} />
    </div>
  );
}
