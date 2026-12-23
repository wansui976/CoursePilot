import { useCallback, useEffect } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ipc, type SlideInkPage } from "@/lib/ipc";
import { inkMarks } from "@/lib/ink";
import { inkSaver } from "@/lib/inkSaver";
import { qk } from "@/lib/queryKeys";

const NONE: SlideInkPage[] = [];

/**
 * 一讲课件上的手写批注。改动先落在缓存里（缩略图、进度条记号马上跟着变），
 * 停笔一小会儿再存库。读一次就不用再读；别的设备的笔迹同步进来时缓存整个作废重取
 * （`app/remoteSyncEvents`），还没存进去的几笔由 `inkSaver` 补在上面。
 */
export function useSlideInk(videoId: string, enabled = true) {
  const client = useQueryClient();
  const query = useQuery({
    queryKey: qk.slideInk(videoId),
    queryFn: () => inkSaver.read(videoId, () => ipc.slideInk.list(videoId)),
    staleTime: Infinity,
    enabled,
  });

  const update = useCallback(
    (change: (pages: SlideInkPage[]) => SlideInkPage[]) => {
      const before = client.getQueryData<SlideInkPage[]>(qk.slideInk(videoId));
      // 还没读出来就不让改：这时新建一页，会和库里那页重复。
      if (!before) return;
      const next = change(before);
      if (next === before) return;
      client.setQueryData(qk.slideInk(videoId), next);
      client.setQueryData(qk.slideInkMarks(videoId), inkMarks(next));
      const old = new Map(before.map((page) => [page.id, page]));
      for (const page of next) if (old.get(page.id) !== page) inkSaver.schedule(old.get(page.id), page);
    },
    [client, videoId],
  );

  // 切到别的 App、关窗口之前把没存的存掉（手机上切走以后随时可能被系统收掉）。
  useEffect(() => {
    const flush = () => void inkSaver.flush();
    const onVisibility = () => {
      if (document.visibilityState === "hidden") flush();
    };
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("pagehide", flush);
    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("pagehide", flush);
      flush();
    };
  }, []);

  /** 事件里取最新的笔迹：一笔接一笔写得很快时，组件手里那份可能晚一拍。 */
  const read = useCallback(
    () => client.getQueryData<SlideInkPage[]>(qk.slideInk(videoId)) ?? NONE,
    [client, videoId],
  );

  return {
    pages: query.data ?? NONE,
    ready: query.data != null,
    error: query.error,
    refetch: query.refetch,
    read,
    update,
  };
}

export type SlideInk = ReturnType<typeof useSlideInk>;
