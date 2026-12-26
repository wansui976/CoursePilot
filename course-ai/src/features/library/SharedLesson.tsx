import { useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useQueryClient } from "@tanstack/react-query";
import { ChevronRight, Plus } from "lucide-react";
import { Modal } from "@/ui/dialog";
import { ErrorNote } from "@/ui/ErrorNote";
import { ipc } from "@/lib/ipc";
import { qk } from "@/lib/queryKeys";
import { pickDirectoryPath } from "@/lib/mobileFiles";
import { bilibiliShare } from "@/lib/sourceUrl";
import { courseTone } from "@/lib/coverKind";
import type { Course } from "@/lib/types";
import { colorStyle } from "./colorStyle";
import { BilibiliOnlineDialog } from "./BilibiliOnlineDialog";

const ROW =
  "flex min-h-[48px] w-full items-center gap-2.5 px-3 text-left transition-colors first:rounded-t-lg last:rounded-b-lg hover:bg-[var(--surface-card-hover)] disabled:opacity-60";

/** Android 从 B 站分享进来：选导入到哪门课（或新建一门），再接着打开在线学习。 */
export default function SharedLesson({ text, courses, close, openCourse }: {
  text: string;
  courses: (Pick<Course, "id" | "name"> & { color?: Course["color"] })[];
  close: () => void;
  /** 导入好了带到那门课：分享进来时眼前多半是别的页面。 */
  openCourse: (courseId: string) => void;
}) {
  const { t } = useTranslation();
  const [id, select] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const ref = useRef<HTMLButtonElement>(null);
  const client = useQueryClient();
  async function create() {
    setBusy(true);
    setError(null);
    try {
      // 名字要避开已有的课：Android 上课程文件夹按名字建，同名就会和那门课共用一个文件夹。
      const taken = new Set(courses.map((course) => course.name));
      let index = courses.length + 1;
      while (taken.has(t("bilibiliOnline.defaultCourseName", { index }))) index += 1;
      const name = t("bilibiliOnline.defaultCourseName", { index });
      const dir = await pickDirectoryPath(["courses", name]);
      if (!dir) return;
      const course = await ipc.courses.create(name, dir);
      await client.invalidateQueries({ queryKey: qk.courses() });
      select(course.id);
    } catch (e) { setError(e); } finally { setBusy(false); }
  }
  if (id) return <BilibiliOnlineDialog courseId={id} initialLink={text} onImported={() => openCourse(id)} onClose={close} returnFocusRef={ref} />;
  const share = bilibiliShare(text);
  const valid = share || /https?:\/\/b23\.tv\/[a-z0-9]+/i.test(text);
  return (
    <Modal
      open
      locked={busy}
      title={t("bilibiliOnline.shareTitle")}
      description={
        valid ? (
          <span className="line-clamp-2 [overflow-wrap:anywhere]">{share?.title || text}</span>
        ) : (
          t("bilibiliOnline.shareInvalid")
        )
      }
      onOpenChange={(open) => {
        if (!open) close();
      }}
    >
      {valid && (
        <div className="mt-4 divide-y divide-[var(--border-faint)] rounded-lg border border-[var(--border-subtle)] bg-[var(--surface-card)]">
          {courses.map((course) => (
            <button key={course.id} type="button" disabled={busy} className={ROW} onClick={() => select(course.id)}>
              <span
                className="ca-nav-swatch"
                data-color={course.color ?? undefined}
                style={colorStyle(courseTone(course.color ?? null, course.name))}
                aria-hidden="true"
              />
              <span className="ca-name min-w-0 flex-1 truncate" title={course.name}>{course.name}</span>
              <ChevronRight className="h-4 w-4 flex-none text-[var(--text-faint)]" aria-hidden="true" />
            </button>
          ))}
          <button type="button" disabled={busy} className={ROW} onClick={() => void create()}>
            <Plus className="h-4 w-4 flex-none text-[var(--text-faint)]" aria-hidden="true" />
            <span className="text-sm text-[var(--text-normal)]">{t("bilibiliOnline.newCourse")}</span>
          </button>
        </div>
      )}
      {error != null && <ErrorNote className="mt-3" error={error} />}
    </Modal>
  );
}
