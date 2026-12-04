import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { useEffect, useRef } from "react";

/** 后端解析好的一条 coursepilot:// 链接。course_id 为空 = 视频已经删了 / 不在这台设备上。 */
export interface DeepLinkTarget {
  video_id: string;
  ms: number;
  course_id: string | null;
}

/** 链接写法（与后端 deep_link::open_url 一致）：秒数，小数舍掉。 */
export function deepLinkUrl(videoId: string, ms: number) {
  return `coursepilot://open?video=${encodeURIComponent(videoId)}&t=${Math.floor(Math.max(0, ms) / 1000)}`;
}

/**
 * 在外壳挂一次：挂载时取一次（被链接冷启动时，链接比界面先到），之后每收到「有新链接」的
 * 提醒再取。取走即清空，同一条不会跳两次。只有桌面会有链接；手机上 invoke 失败就当没有。
 */
export function useDeepLinks(onOpen: (target: DeepLinkTarget) => void) {
  const handlerRef = useRef(onOpen);
  handlerRef.current = onOpen;
  useEffect(() => {
    let cancelled = false;
    // 包一层 Promise：取不到（手机、测试里的替身返回 undefined）就当没有链接，别把外壳弄崩。
    const drain = () =>
      Promise.resolve()
        .then(() => invoke<DeepLinkTarget[]>("cmd_take_deep_links"))
        .then((targets) => {
          if (!Array.isArray(targets)) return;
          if (cancelled) return;
          // 一次来了好几条（连点）：只跳最后一条，前面的跳过去也会马上被盖掉。
          const last = targets[targets.length - 1];
          if (last) handlerRef.current(last);
        })
        .catch(() => undefined);
    void drain();
    let unlisten: (() => void) | undefined;
    Promise.resolve()
      .then(() => listen("deep-link", () => void drain()))
      .then((fn) => {
        if (typeof fn !== "function") return;
        if (cancelled) fn();
        else unlisten = fn;
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
      unlisten?.();
    };
  }, []);
}
