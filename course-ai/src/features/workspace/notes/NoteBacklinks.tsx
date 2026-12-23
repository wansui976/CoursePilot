import { useQuery } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { ipc, type NoteBacklink } from "@/lib/ipc";
import { qk } from "@/lib/queryKeys";
import { formatMs } from "@/lib/time";
import { displayTitle } from "@/lib/videoTitle";

/** 反链的几行：哪一讲的笔记、第一处提到它的那一段；那一段有时间戳就写上，点了跳到那一刻。 */
function BacklinkRows({ links, onOpen }: { links: NoteBacklink[]; onOpen: (link: NoteBacklink) => void }) {
  const { t } = useTranslation();
  return (
    <ul className="ca-note-backlinks-list">
      {links.map((link) => (
        <li key={link.video_id}>
          <button type="button" className="ca-note-backlink" onClick={() => onOpen(link)}>
            <span className="ca-note-backlink-head">
              <span className="ca-note-backlink-title">{displayTitle(link.video_title)}</span>
              {link.mentions > 1 && (
                <span className="ca-note-backlink-count">{t("notes.links.mentions", { count: link.mentions })}</span>
              )}
              {link.ms != null && <span className="ca-note-backlink-time">{formatMs(link.ms)}</span>}
            </span>
            <span className="ca-note-backlink-snippet">{link.snippet}</span>
          </button>
        </li>
      ))}
    </ul>
  );
}

function useBacklinks(courseId: string | null | undefined, kind: "video" | "concept", targetId: string) {
  return useQuery({
    queryKey: qk.noteBacklinks(courseId ?? "", kind, targetId),
    queryFn: () => ipc.ai.noteBacklinks(courseId!, kind, targetId),
    enabled: Boolean(courseId),
  });
}

/** 笔记最下面：这门课里哪些笔记用 [[ ]] 链到了这一讲。一条都没有就不占地方。 */
export function LectureBacklinks({
  courseId,
  videoId,
  onOpen,
}: {
  courseId: string | null | undefined;
  videoId: string;
  onOpen: (link: NoteBacklink) => void;
}) {
  const { t } = useTranslation();
  const { data } = useBacklinks(courseId, "video", videoId);
  if (!data?.length) return null;
  return (
    <section className="ca-note-backlinks" aria-label={t("notes.links.lectureBacklinks")}>
      <h3 className="ca-note-backlinks-heading">
        <span>{t("notes.links.lectureBacklinks")}</span>
        <span className="ca-note-backlinks-total">{data.length}</span>
      </h3>
      <BacklinkRows links={data} onOpen={onOpen} />
    </section>
  );
}

/** 知识点展开处：哪些笔记提到它（用 [[ ]] 链过它，名字和别名都认）。没有就不显示。 */
export function ConceptBacklinks({
  courseId,
  conceptId,
  onOpen,
}: {
  courseId: string;
  conceptId: string;
  onOpen: (link: NoteBacklink) => void;
}) {
  const { t } = useTranslation();
  const { data } = useBacklinks(courseId, "concept", conceptId);
  if (!data?.length) return null;
  return (
    <div className="ca-concept-backlinks mt-3 border-t border-[var(--border-subtle)] pt-2.5">
      <p className="mb-1 text-xs font-medium text-[var(--text-faint)]">{t("notes.links.conceptBacklinks")}</p>
      <BacklinkRows links={data} onOpen={onOpen} />
    </div>
  );
}
