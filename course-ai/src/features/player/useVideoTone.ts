import { useEffect, useRef, useState, type RefObject } from "react";
import type { Insets } from "@/lib/blackBars";
import {
  frameStats,
  nextTone,
  sampleRect,
  SAMPLE_HEIGHT,
  SAMPLE_WIDTH,
  TONE_START,
  VIDEO_DARK_FILTER,
  type ToneState,
  type VideoTone,
} from "@/lib/videoTone";
import { useLookPrefs } from "@/stores/lookPrefs";
import { useTheme } from "@/stores/theme";
import { canBoost, isLocalMediaUrl } from "./volume";

/** 「自动」时多久取一次样。翻一页课件、切一次镜头，一两秒内跟上就够了。 */
const SAMPLE_EVERY_MS = 1000;

/**
 * 这个源要不要以 CORS 方式加载：放大音量要（见 volume.ts），「自动」变暗要把画面画进
 * canvas 取样也要——不这样加载的跨源视频画进 canvas 会被污染，读不出像素。
 * 本地媒体服务每个响应都带 CORS 头，只对它这样做。
 */
export function mediaCrossOrigin(src: string, tone: VideoTone): "anonymous" | undefined {
  return canBoost(src) || (tone === "auto" && isLocalMediaUrl(src)) ? "anonymous" : undefined;
}

/**
 * 黑板主题下给视频画面套的滤镜（`lib/videoTone`）。浅色主题、纯音频、选了「原样」时不套。
 *
 * `mountKey` 是 `<video>` 重挂用的 key（里面要含 `mediaCrossOrigin` 的结果：加载方式变了
 * 元素得重挂才按新方式加载）：换源、重挂后要重新取样，旧元素上的判断不作数。
 * `insets` 是去黑边裁掉的四边，取样只取看得见的那块。
 */
export function useVideoTone(
  ref: RefObject<HTMLVideoElement | null>,
  {
    mountKey,
    insets,
    disabled = false,
  }: { mountKey: string; insets?: Insets | null; disabled?: boolean },
): string | undefined {
  const tone = useLookPrefs((s) => s.videoTone);
  const dark = useTheme((s) => s.effective) === "dark";
  const active: VideoTone = dark && !disabled ? tone : "original";
  // 取样结论按 mountKey 记：换了源就自然作废，不用在 effect 里先清一遍。
  const [sampled, setSampled] = useState<{ key: string; dark: boolean } | null>(null);
  const insetsRef = useRef(insets);
  useEffect(() => {
    insetsRef.current = insets;
  }, [insets]);

  useEffect(() => {
    if (active !== "auto") return;
    const video = ref.current;
    if (!video) return;
    const canvas = document.createElement("canvas");
    canvas.width = SAMPLE_WIDTH;
    canvas.height = SAMPLE_HEIGHT;
    let context: CanvasRenderingContext2D | null = null;
    try {
      context = canvas.getContext("2d", { willReadFrequently: true });
    } catch {
      context = null;
    }
    if (!context) return;
    const ctx = context;
    let state: ToneState = TONE_START;
    let lastTime = -1;
    // 读不出像素（没按 CORS 加载的源）就不再试：照原样放，不猜。
    let blocked = false;

    const sample = (immediate: boolean) => {
      if (blocked || video.readyState < 2 || video.videoWidth === 0) return;
      // 停着的画面不会变：同一时刻取过就不再取。
      if (!immediate && video.currentTime === lastTime) return;
      lastTime = video.currentTime;
      const rect = sampleRect(video.videoWidth, video.videoHeight, insetsRef.current);
      try {
        ctx.drawImage(video, rect.x, rect.y, rect.width, rect.height, 0, 0, SAMPLE_WIDTH, SAMPLE_HEIGHT);
        const pixels = ctx.getImageData(0, 0, SAMPLE_WIDTH, SAMPLE_HEIGHT).data;
        const next = nextTone(state, frameStats(pixels), immediate);
        if (next.dark !== state.dark || immediate) setSampled({ key: mountKey, dark: next.dark });
        state = next;
      } catch {
        blocked = true;
      }
    };

    const fresh = () => sample(true);
    const tick = () => sample(false);
    video.addEventListener("loadeddata", fresh);
    video.addEventListener("seeked", fresh);
    video.addEventListener("play", tick);
    const timer = window.setInterval(tick, SAMPLE_EVERY_MS);
    // 开着「自动」时换到黑板主题，或者元素早就有画面了：先取一次。
    fresh();
    return () => {
      video.removeEventListener("loadeddata", fresh);
      video.removeEventListener("seeked", fresh);
      video.removeEventListener("play", tick);
      window.clearInterval(timer);
    };
  }, [active, mountKey, ref]);

  const autoDark = sampled?.key === mountKey && sampled.dark;
  return active === "dark" || (active === "auto" && autoDark) ? VIDEO_DARK_FILTER : undefined;
}

/** 视频滤镜和手势调暗（亮度）拼成一串；都没有时不写 filter（空滤镜也会给视频帧多一道合成）。 */
export function stageFilter(toneFilter: string | undefined, brightness = 1): string | undefined {
  const parts = [toneFilter, brightness < 1 ? `brightness(${brightness})` : undefined].filter(Boolean);
  return parts.length > 0 ? parts.join(" ") : undefined;
}
