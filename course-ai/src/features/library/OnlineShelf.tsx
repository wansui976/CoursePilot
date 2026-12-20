import { lazy, Suspense, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { ipc } from "@/lib/ipc";
import { onlineStudyQuery } from "@/lib/bilibiliOnlineStudy";
import { Button } from "@/ui/button";

const Dialog = lazy(() => import("./BilibiliOnlineDialog").then(m => ({ default: m.BilibiliOnlineDialog })));

export function OnlineShelf({ courseId }: { courseId: string }) {
  const ref = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const { data } = useQuery({
    queryKey: onlineStudyQuery(courseId),
    queryFn: () => ipc.onlineStudy.list(courseId),
  });
  return <>
    <Button ref={ref} variant="outline" onClick={() => setOpen(true)}>
      B 站在线{data?.length ? " · " + data.length : ""}
    </Button>
    {open && <Suspense fallback={null}><Dialog courseId={courseId} returnFocusRef={ref} onClose={() => setOpen(false)} /></Suspense>}
  </>;
}
