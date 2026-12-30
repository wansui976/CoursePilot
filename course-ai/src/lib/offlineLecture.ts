import { useMutationState, useQuery, type QueryClient } from "@tanstack/react-query";
import { listen } from "@tauri-apps/api/event";
import { create } from "zustand";
import { taskMeta } from "@/lib/backgroundTasks";
import { ipc, type OfflineProgress } from "@/lib/ipc";
import { isOnlineLecture } from "@/lib/onlineLecture";
import { canPlayStreams, loadStreamQuality } from "@/lib/onlineStream";
import { isMobile } from "@/lib/platform";
import { queries } from "@/lib/queries";
import { qk } from "@/lib/queryKeys";
import type { Video } from "@/lib/types";

/**
 * 在线看的 B 站讲次「存到本机」：没网也能放。只在手机和平板上有——电脑上有「下载视频」，
 * 存成一个真正的文件。
 *
 * 存的时候是一条后台任务（mutation），离开这一讲也接着存，几讲一起点的由后端一讲一讲来。
 */
export const canKeepOffline = (video: Video): boolean =>
  isMobile() && canPlayStreams() && isOnlineLecture(video);

/** 正在存的几讲各存了多少。还在排队、刚开始的没有。 */
export const useOfflineProgress = create<{ byId: Record<string, { done: number; total: number }> }>(() => ({
  byId: {},
}));

const saving = new Set<string>();
let listening = false;
function watchProgress() {
  if (listening) return;
  listening = true;
  void listen<OfflineProgress>("online-offline:progress", ({ payload: { videoId, done, total } }) => {
    // 存完、停了以后才到的不要。
    if (!saving.has(videoId)) return;
    useOfflineProgress.setState(({ byId }) => ({ byId: { ...byId, [videoId]: { done, total } } }));
  }).catch(() => {
    listening = false;
  });
}

/** 开始存。没存成的原因留在任务上，写在那一讲的按钮下面。 */
export function keepOffline(queryClient: QueryClient, videoId: string): void {
  const cache = queryClient.getMutationCache();
  const mutationKey = qk.offlineLectures.save(videoId);
  if (cache.find({ mutationKey, status: "pending" })) return;
  watchProgress();
  saving.add(videoId);
  const quality = loadStreamQuality();
  cache
    .build(queryClient, {
      mutationKey,
      mutationFn: () => ipc.onlineStudy.offline.save(videoId, quality),
      meta: taskMeta("offline-save", { videoId }),
      onSettled: () => {
        saving.delete(videoId);
        useOfflineProgress.setState(({ byId: { [videoId]: _, ...byId } }) => ({ byId }));
        return queryClient.invalidateQueries({ queryKey: qk.offlineLectures.list() });
      },
    })
    .execute(undefined)
    .catch(() => {});
}

/** 最近一次「存到本机」现在怎么样了。 */
export function useOfflineTask(videoId: string) {
  const tasks = useMutationState({
    filters: { mutationKey: qk.offlineLectures.save(videoId), exact: true },
    select: ({ state }) => ({ pending: state.status === "pending", error: state.error }),
  });
  return tasks[tasks.length - 1];
}

/** 存在本机的几讲（没存完的 complete 是 false）。电脑上没有，不去问。 */
export function useOfflineCopies() {
  return useQuery({ ...queries.offlineLectures(), enabled: isMobile() }).data;
}
