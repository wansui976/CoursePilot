import { useLayoutEffect, useRef } from "react";
import { CAPTION_SIZE_SCALE, useCaptionPrefs } from "@/stores/captionPrefs";
import { CaptionText } from "./CaptionOverlay";
import { fitCaptionFontSize, TRANSLATION_SCALE } from "./captionFit";

export function CaptionStrip({ text, translation, bilingual, height }: {
  height: string;
  text: string;
  translation?: string;
  bilingual: boolean;
}) {
  const box = useRef<HTMLDivElement>(null);
  const scale = CAPTION_SIZE_SCALE[useCaptionPrefs((s) => s.size)];
  const background = useCaptionPrefs((s) => s.background);
  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    const fit = () => {
      const size = fitCaptionFontSize({
        boxWidthPx: el.clientWidth,
        boxHeightPx: el.clientHeight,
        primary: text,
        translation: bilingual ? translation || " " : undefined,
      });
      el.style.fontSize = `${Math.min(size, 24 * scale)}px`;
      el.scrollTop = 0;
    };
    fit();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(fit);
    observer.observe(el);
    return () => observer.disconnect();
  }, [text, translation, bilingual, scale]);
  return (
    <div
      ref={box}
      data-caption-strip=""
      className="flex w-full flex-none flex-col overflow-y-auto break-words px-3 text-center font-medium leading-snug text-white"
      style={{
        height,
        background: background === "solid" ? "black" : background === "none" ? "var(--surface-stage)" : "#141414",
      }}
    >
      <div className="my-auto">
        <div><CaptionText text={text} /></div>
        {bilingual && translation && (
          <div data-caption-translation="" className="font-normal text-white/90" style={{ fontSize: `${TRANSLATION_SCALE}em` }}>
            <CaptionText text={translation} />
          </div>
        )}
      </div>
    </div>
  );
}
