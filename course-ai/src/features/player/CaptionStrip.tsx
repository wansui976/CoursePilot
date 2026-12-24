import { useLayoutEffect, useRef } from "react";
import { CAPTION_SIZE_SCALE, useCaptionPrefs } from "@/stores/captionPrefs";
import { CaptionText } from "./CaptionOverlay";
import { breaksAtPunctuation, fitCaptionFontSize, TRANSLATION_SCALE } from "./captionFit";

/** 字幕放在画面下方时的那一条：和画面外的黑边同一种舞台底色，字号按条高自适应。 */
export function CaptionStrip({ text, translation, bilingual, height }: {
  height: string;
  text: string;
  translation?: string;
  bilingual: boolean;
}) {
  const box = useRef<HTMLDivElement>(null);
  const line = useRef<HTMLDivElement>(null);
  const scale = CAPTION_SIZE_SCALE[useCaptionPrefs((s) => s.size)];
  const background = useCaptionPrefs((s) => s.background);
  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    const fit = () => {
      const fitted = fitCaptionFontSize({
        boxWidthPx: el.clientWidth,
        // 全屏时底下给手势条留的那一截不算字的地方。
        boxHeightPx: el.clientHeight - (parseFloat(getComputedStyle(el).paddingBottom) || 0),
        primary: text,
        translation: bilingual ? translation || " " : undefined,
      });
      const size = Math.min(fitted, 24 * scale);
      el.style.fontSize = `${size}px`;
      line.current?.classList.toggle("break-keep", breaksAtPunctuation(text, size, el.clientWidth));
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
      data-bg={background}
      className="ca-caption-strip flex w-full flex-none flex-col overflow-y-auto break-words px-3 text-center font-medium leading-snug"
      style={{ height: `calc(${height} + var(--strip-safe-bottom, 0px))` }}
    >
      <div className="my-auto">
        <div ref={line}><CaptionText text={text} /></div>
        {bilingual && translation && (
          <div data-caption-translation="" className="ca-caption-strip-translation font-normal" style={{ fontSize: `${TRANSLATION_SCALE}em` }}>
            <CaptionText text={translation} />
          </div>
        )}
      </div>
    </div>
  );
}
