import { useQuery } from "@tanstack/react-query";
import type { DueCard } from "@/lib/ipc";
import { courseTone } from "@/lib/coverKind";
import { queries } from "@/lib/queries";
import { formatMs } from "@/lib/time";
import { displayTitle } from "@/lib/videoTitle";
import { colorStyle } from "@/features/library/colorStyle";

/** 卡片最上面一行：这张卡是哪门课、哪一讲、讲到几分几秒时出的。
 *  名字取自课程库的缓存；取不到（课删了、手动建的卡没有出处）就少写几样，都没有时整行不出现。 */
export function ReviewOrigin({ card }: { card: DueCard }) {
  const courses = useQuery({ ...queries.courses(), enabled: card.course_id != null });
  const videos = useQuery({
    ...queries.videos(card.course_id),
    enabled: card.course_id != null && card.video_id != null,
  });
  const course = courses.data?.find((item) => item.id === card.course_id);
  const video = videos.data?.find((item) => item.id === card.video_id);
  if (!course) return null;
  return (
    <p className="ca-review-origin">
      <span
        aria-hidden="true"
        className="ca-tone-swatch"
        style={colorStyle(courseTone(course.color, course.name))}
      />
      <span className="name">{course.name}</span>
      {video && (
        <>
          <span aria-hidden="true">·</span>
          <span className="name">{displayTitle(video.title)}</span>
          {card.source_ms != null && <span className="at">{formatMs(card.source_ms)}</span>}
        </>
      )}
    </p>
  );
}
