import { createContext, useContext } from "react";
import { ipc } from "@/lib/ipc";
import type { DownloadRequest, ImportStages } from "@/lib/ipc/types";

export const ImportStageContext = createContext<ImportStages | undefined>(undefined);

// 只给当前导入的任务带上选择，排队、重试、切换课程都不需要临时改全局设置。
export function useImportActions() {
  const stages = useContext(ImportStageContext);
  return {
    enqueue: (courseId: string, items: DownloadRequest[]) =>
      ipc.downloads.enqueue(courseId, stages ? items.map((item) => ({ ...item, importStages: stages })) : items),
    addLocal: (courseId: string, path: string, duration?: number | null) =>
      stages ? ipc.videos.addLocal(courseId, path, duration, stages) : ipc.videos.addLocal(courseId, path, duration),
    addBatch: (courseId: string, paths: string[]) =>
      stages ? ipc.videos.addLocalBatch(courseId, paths, stages) : ipc.videos.addLocalBatch(courseId, paths),
  };
}

export async function importDefaults(): Promise<ImportStages> {
  const [slides, ai] = await Promise.all([
    ipc.settings.get("slides_auto_extract").catch(() => null),
    ipc.settings.get("auto_ai_tasks").catch(() => null),
  ]);
  let chapters = true;
  try {
    chapters = JSON.parse(ai ?? "{}")?.chapters !== false;
  } catch {
    // 与后端一致，损坏的设置按默认开启处理。
  }
  return { slides: !["off", "false"].includes(slides?.trim() ?? ""), slidesOcr: true, chapters };
}
