import { useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useQueryClient } from "@tanstack/react-query";
import { Modal } from "@/ui/dialog";
import { Button } from "@/ui/button";
import { ipc } from "@/lib/ipc";
import { qk } from "@/lib/queryKeys";
import { humanizeError } from "@/lib/errors";
import { pickDirectoryPath } from "@/lib/mobileFiles";
import { bilibiliShare } from "@/lib/sourceUrl";
import { BilibiliOnlineDialog } from "./BilibiliOnlineDialog";

export default function SharedLesson({ text, courses, close }: {
  text: string; courses: { id: string; name: string }[]; close: () => void;
}) {
  const { t } = useTranslation();
  const [id, select] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const ref = useRef<HTMLButtonElement>(null);
  const client = useQueryClient();
  async function create() {
    setBusy(true);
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
    } catch (e) { setError(humanizeError(e)); } finally { setBusy(false); }
  }
  if (id) return <BilibiliOnlineDialog courseId={id} initialLink={text} onClose={close} returnFocusRef={ref} />;
  const valid = bilibiliShare(text) || /https?:\/\/b23\.tv\/[a-z0-9]+/i.test(text);
  return <Modal open locked={busy} title={t("bilibiliOnline.shareTitle")} onOpenChange={(open) => { if (!open) close(); }}>
    {!valid ? <p>{t("bilibiliOnline.shareInvalid")}</p> : <div className="grid gap-2">
      <p className="line-clamp-3 break-all">{text}</p>
      {courses.map((c) => <Button key={c.id} disabled={busy} onClick={() => select(c.id)}>{c.name}</Button>)}
      <Button disabled={busy} onClick={() => void create()}>{t("bilibiliOnline.newCourse")}</Button>
      {error && <p role="alert">{error}</p>}
    </div>}
  </Modal>;
}
