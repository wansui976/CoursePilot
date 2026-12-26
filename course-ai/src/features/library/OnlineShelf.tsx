import { lazy, Suspense, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useQuery } from "@tanstack/react-query";
import { ipc } from "@/lib/ipc";
import { onlineStudyQuery } from "@/lib/bilibiliOnlineStudy";
import { Button } from "@/ui/button";
import { ImportOptionsContext } from "./importStages";

const Dialog = lazy(() => import("./BilibiliOnlineDialog").then(m => ({ default: m.BilibiliOnlineDialog })));

export function OnlineShelf({ courseId, folderId }: { courseId: string; folderId: string | null }) {
  const { t } = useTranslation();
  const ref = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const { data } = useQuery({
    queryKey: onlineStudyQuery(courseId),
    queryFn: () => ipc.onlineStudy.list(courseId),
  });
  return <>
    <Button ref={ref} variant="ghost" size="sm" className="ca-touch-44" onClick={() => setOpen(true)}>
      {data?.length ? t("bilibiliOnline.shelfCount", { count: data.length }) : t("bilibiliOnline.shelf")}
    </Button>
    {/* 在里面整理出来的讲，放进现在开着的这个文件夹。 */}
    {open && <ImportOptionsContext.Provider value={{ folderId }}>
      <Suspense fallback={null}><Dialog courseId={courseId} returnFocusRef={ref} onClose={() => setOpen(false)} /></Suspense>
    </ImportOptionsContext.Provider>}
  </>;
}
