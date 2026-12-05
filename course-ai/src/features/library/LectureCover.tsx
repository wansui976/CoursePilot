import { lectureNumberOf } from "@/lib/lectureOrder";
import type { Course } from "@/lib/types";
import { useRef } from "react";
import { useSeenOnce } from "@/lib/useSeenOnce";
import { useVideoCoverUrl } from "@/lib/useVideoCoverUrl";
import { cn } from "@/lib/utils";
import { CourseBoardCover } from "./CourseBoardCover";

/**
 * 一讲的封面。传了 videoId 就用视频自己的首帧（单个视频认得出是哪一段）；
 * 首帧还没取到、取不到或没传 videoId 时，退回黑板 + 讲次号。课程、牌堆这类「一叠视频」才固定用黑板。
 *
 * 黑板版：讲次从标题里读（「第 3 讲」「03 …」），读不到用它在列表里的位置。
 * 学科图按课程名猜，同一门课的每一讲用同一种图，颜色跟课程走。
 */
type LectureCoverProps = {
  /** 这一讲的视频 id：有首帧就显示首帧。 */
  videoId?: string;
  title: string;
  course?: (Pick<Course, "name" | "color"> & { id?: string }) | null;
  /** 在课程里的位置（从 0 开始），标题里没有讲次时用。 */
  index?: number;
  /** 课程页里每一讲都是同一门课，封面上就不再写课程名。 */
  showCaption?: boolean;
  className?: string;
  children?: React.ReactNode;
};

export function LectureCover(props: LectureCoverProps) {
  // 卡片滚到附近才去要首帧：几百讲的课一打开不至于一下子排几百个截帧。
  // 看见之前连取封面的查询都不建——几百个查询观察者本身就要几十毫秒。
  const sentinelRef = useRef<HTMLSpanElement>(null);
  const seen = useSeenOnce(sentinelRef);
  if (props.videoId && seen) return <CoverWithThumb {...props} videoId={props.videoId} />;
  return (
    <BoardFallback {...props}>
      {props.videoId && (
        <span ref={sentinelRef} aria-hidden="true" className="pointer-events-none absolute h-0 w-0" />
      )}
      {props.children}
    </BoardFallback>
  );
}

function CoverWithThumb(props: LectureCoverProps & { videoId: string }) {
  const thumb = useVideoCoverUrl(props.videoId);
  if (!thumb) return <BoardFallback {...props} />;
  return (
    <span className={cn("ca-video-cover", props.className)}>
      <img src={thumb} alt="" draggable={false} />
      {props.children}
    </span>
  );
}

function BoardFallback({ title, course, index, showCaption = true, className, children }: LectureCoverProps) {
  const fromTitle = lectureNumberOf(title);
  const number = fromTitle ?? (index != null ? index + 1 : null);
  return (
    <CourseBoardCover
      course={course ?? { name: title, color: null }}
      hints={[title]}
      number={number}
      caption={showCaption ? (course?.name ?? title) : undefined}
      className={className}
    >
      {children}
    </CourseBoardCover>
  );
}
