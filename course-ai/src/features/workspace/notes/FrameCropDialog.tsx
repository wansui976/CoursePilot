import { useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/ui/button";
import { Modal } from "@/ui/dialog";
import { rectBetween, usableCrop, type CropRect } from "@/lib/cropImage";

/**
 * 框选截图：截下来的画面摆出来，在上面拖出要的那一块再插进笔记；也可以整张插。
 * 选区按画面比例记，裁剪交给调用方（cropImage）。
 */
export function FrameCropDialog({
  image,
  busy = false,
  onCancel,
  onInsert,
}: {
  image: Blob | null;
  busy?: boolean;
  onCancel: () => void;
  /** rect 为 null 表示整张。 */
  onInsert: (rect: CropRect | null) => void;
}) {
  const { t } = useTranslation();
  const url = useMemo(() => (image ? URL.createObjectURL(image) : null), [image]);
  useEffect(() => () => {
    if (url) URL.revokeObjectURL(url);
  }, [url]);
  const stageRef = useRef<HTMLDivElement>(null);
  const startRef = useRef<{ x: number; y: number } | null>(null);
  const [rect, setRect] = useState<CropRect | null>(null);
  useEffect(() => setRect(null), [image]);

  function pointAt(event: ReactPointerEvent) {
    const box = stageRef.current!.getBoundingClientRect();
    return {
      x: (event.clientX - box.left) / Math.max(1, box.width),
      y: (event.clientY - box.top) / Math.max(1, box.height),
    };
  }

  const usable = usableCrop(rect);
  return (
    <Modal
      open={image != null}
      onOpenChange={(open) => {
        if (!open && !busy) onCancel();
      }}
      locked={busy}
      size="xl"
      title={t("notes.crop.title")}
      description={t("notes.crop.hint")}
    >
      <div className="flex justify-center">
        <div
          ref={stageRef}
          data-testid="crop-stage"
          className="ca-crop-stage relative inline-block cursor-crosshair touch-none select-none overflow-hidden rounded-md border border-[var(--border-subtle)] bg-[var(--surface-stage)]"
          onPointerDown={(event) => {
            if (event.button !== 0) return;
            event.currentTarget.setPointerCapture?.(event.pointerId);
            startRef.current = pointAt(event);
            setRect(null);
          }}
          onPointerMove={(event) => {
            if (!startRef.current) return;
            setRect(rectBetween(startRef.current, pointAt(event)));
          }}
          onPointerUp={(event) => {
            if (!startRef.current) return;
            const next = rectBetween(startRef.current, pointAt(event));
            startRef.current = null;
            setRect(usableCrop(next) ? next : null);
          }}
          onPointerCancel={() => {
            startRef.current = null;
          }}
        >
          {url && (
            <img src={url} alt={t("notes.crop.frameAlt")} draggable={false} className="block max-h-[56vh] max-w-full" />
          )}
          {rect && (
            <div
              className="ca-crop-box"
              aria-hidden="true"
              style={{
                left: `${rect.x * 100}%`,
                top: `${rect.y * 100}%`,
                width: `${rect.w * 100}%`,
                height: `${rect.h * 100}%`,
              }}
            />
          )}
        </div>
      </div>
      <div className="mt-4 flex flex-wrap items-center justify-end gap-2">
        <Button variant="ghost" onClick={onCancel} disabled={busy}>
          {t("common.cancel")}
        </Button>
        <Button variant="outline" onClick={() => onInsert(null)} disabled={busy}>
          {t("notes.crop.whole")}
        </Button>
        <Button variant="primary" onClick={() => usable && onInsert(rect)} disabled={busy || !usable}>
          {t("notes.crop.insert")}
        </Button>
      </div>
    </Modal>
  );
}
