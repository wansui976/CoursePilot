import { lectureNumberOf } from "@/lib/lectureOrder";
import type { Course } from "@/lib/types";
import { useEffect, useRef, useState } from "react";
import { useSeenOnce } from "@/lib/useSeenOnce";
import { useVideoCover } from "@/lib/useVideoCoverUrl";
import { cn } from "@/lib/utils";
import { CourseBoardCover } from "./CourseBoardCover";

/**
 * 一讲的封面。传了 videoId 就用视频自己的首帧（单个视频认得出是哪一段）；
 * 首帧取不到（或等了一会儿还没来）、没传 videoId 时，退回黑板 + 讲次号。课程、牌堆这类「一叠视频」才固定用黑板。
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

/** 首帧迟迟没来（新导入的课排队截帧）就先画黑板，来了再换。 */
const COVER_GRACE_MS = 800;

export function LectureCover(props: LectureCoverProps) {
  if (!props.videoId) return <BoardFallback {...props} />;
  return <FrameCover {...props} videoId={props.videoId} />;
}

function FrameCover(props: LectureCoverProps & { videoId: string }) {
  // 卡片滚到附近才去要首帧：几百讲的课一打开不至于一下子排几百个截帧。
  // 看见之前不发查询（几百个查询一起跑本身就要几十毫秒），但缓存里已经有的首帧第一次渲染就用上。
  const ref = useRef<HTMLSpanElement>(null);
  const seen = useSeenOnce(ref);
  const cover = useVideoCover(props.videoId, seen);
  const [waited, setWaited] = useState(false);
  const pending = !cover.url && !cover.settled;
  useEffect(() => {
    if (!seen || !pending) return;
    const timer = window.setTimeout(() => setWaited(true), COVER_GRACE_MS);
    return () => window.clearTimeout(timer);
  }, [seen, pending]);
  // 首帧取到之前只是一块素黑板（和首帧底下的底色一样），不先把整块板书画出来再换掉：
  // 板书的图、讲次和木槽一张卡要排一毫秒多，课程页首屏一打开就是十来张。
  if (!cover.url && (cover.settled || waited)) return <BoardFallback {...props} />;
  return (
    <span ref={ref} className={cn("ca-video-cover", props.className)}>
      {cover.url && <img src={cover.url} alt="" draggable={false} />}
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
