import { useEffect, useRef } from "react";
import { addPluginListener, invoke } from "@tauri-apps/api/core";
import { ipc } from "@/lib/ipc";
import { isAndroid } from "@/lib/platform";
import { displayTitle } from "@/lib/videoTitle";
import type { HomeLocation } from "./homeRoute";

export function nextExam(plans: { name: string; date: string }[], today: Date) {
  const midnight = Date.UTC(today.getFullYear(), today.getMonth(), today.getDate());
  for (const plan of plans) {
    const days = (Date.parse(plan.date + "T00:00:00Z") - midnight) / 86400000;
    if (days >= 0) return (days === 0 ? "今天 · " : "还有 " + days + " 天 · ") + plan.name;
  }
  return "";
}

async function updateWidget() {
  const { installed } = await invoke<{ installed: boolean }>("plugin:mobile-files|has_widget");
  if (!installed) return;
  const [due, recent, plans] = await Promise.all([
    ipc.srs.countDue(), ipc.stats.continueLearning(), ipc.examPlans.list(),
  ]);
  const now = new Date();
  await invoke("plugin:mobile-files|update_widget", {
    due,
    title: displayTitle(recent[0]?.video_title ?? "").slice(0, 100),
    exam: nextExam(plans, now).slice(0, 100),
    time: now.toLocaleString(undefined, { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" }),
  });
}

export function useAndroidLauncher(navigate: (route: Partial<HomeLocation>) => void, share: (text: string) => void) {
  const latest = useRef(navigate);
  useEffect(() => { latest.current = navigate; }, [navigate]);
  useEffect(() => {
    if (!isAndroid()) return;
    let disposed = false;
    let refreshing = false;
    const refresh = () => {
      if (refreshing) return;
      refreshing = true;
      void updateWidget().catch(() => {}).finally(() => { refreshing = false; });
    };
    const consume = async () => {
      if (disposed) return;
      const { target, text } = await invoke<{ target: string; text?: string }>("plugin:mobile-files|take_launch");
      if (text && !disposed) share(text);
      if (target === "resume") {
        const [row] = await ipc.stats.continueLearning();
        if (!disposed) latest.current({
          view: "library", courseId: row?.course_id ?? null, videoId: row?.video_id ?? null, folderId: null,
        });
      } else if (!disposed && target === "dashboard") latest.current({ view: "dashboard" });
      else if (!disposed && target === "queue") latest.current({ view: "queue" });
      else if (!disposed && target === "storage") latest.current({ view: "settings", settingsCategory: "storage" });
    };
    const read = () => { void consume().catch(() => {}); };
    // Subscribe before draining the cold-start intent to avoid losing a second tap.
    const listener = addPluginListener("mobile-files", "launch", read).catch(() => null);
    void listener.then(read);
    refresh();
    document.addEventListener("visibilitychange", refresh);
    const timer = setInterval(() => { if (!document.hidden) refresh(); }, 60000);
    return () => {
      disposed = true;
      clearInterval(timer);
      document.removeEventListener("visibilitychange", refresh);
      void listener.then((handle) => handle?.unregister()).catch(() => {});
    };
  }, [share]);
}
