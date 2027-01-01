import { createContext, useContext } from "react";
import { ipc } from "@/lib/ipc";
import { createOnlineLecture } from "@/lib/onlineLecture";
import type { DocumentDraft, SectionPlan } from "@/lib/documents";
import type { ImportOptions } from "@/lib/ipc/library";
import type { DownloadRequest, ImportStages } from "@/lib/ipc/types";

/** 这次导入带着的两样：选过的处理步骤，和点「导入」时所在的文件夹（null = 课程根目录）。 */
export const ImportOptionsContext = createContext<ImportOptions>({});

// 只给当前导入的任务带上选择，排队、重试、切换课程都不需要临时改全局设置。
// 导入对话框一律从这里发请求，不直接调 ipc：漏带文件夹的话，导进来的会落到课程根目录。
export function useImportActions() {
  const options = useContext(ImportOptionsContext);
  const { folderId } = options;
  return {
    enqueue: (courseId: string, items: DownloadRequest[]) =>
      ipc.downloads.enqueue(courseId, items.map((item) => ({ ...item, ...options }))),
    addLocal: (courseId: string, path: string, duration?: number | null) =>
      ipc.videos.addLocal(courseId, path, duration, options),
    addBatch: (courseId: string, paths: string[]) => ipc.videos.addLocalBatch(courseId, paths, options),
    importStream: (courseId: string, items: { url: string; title: string }[]) =>
      ipc.webdavImport.importStream(courseId, items, folderId),
    importDocument: (courseId: string, path: string, draft: DocumentDraft, plans: SectionPlan[], defer: boolean) =>
      ipc.documents.import(courseId, path, draft, plans, defer, folderId),
    subscribe: (courseId: string, url: string, title: string, baseline: string[], subtitleOnly: boolean) =>
      ipc.subscriptions.create(courseId, url, title, baseline, { folderId, subtitleOnly }),
    createLecture: (courseId: string, link: { url: string; title: string; single?: boolean }, subtitle?: Blob) =>
      createOnlineLecture(courseId, link, subtitle, folderId),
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
