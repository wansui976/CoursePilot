import type { CSSProperties, ReactNode } from "react";
import { courseTone, stableIndex, type CoverKind, type CoverShape } from "@/lib/coverKind";
import type { CourseColor } from "@/lib/types";
import { cn } from "@/lib/utils";
import { GENERIC_ART, SUBJECT_ART } from "./boardArt";

/**
 * 黑板封面：课程、牌堆这类「一叠视频」用它；单个视频有首帧时用首帧（见 LectureCover）。
 * 黑板底（左上来的一片柔光）+ 白粉笔学科图（要紧的一笔用彩色粉笔）+ 左上课程名 + 左下衬线大数字（课程颜色）。
 * 尺寸随容器缩放（容器查询），从列表行里的小缩略图到主页大卡都是同一张图。
 */

/** AI 为新学科画的图：逐个画成 React 元素（后端已校验过形状和坐标），不插入原始 SVG。 */
function ShapeArt({ shapes }: { shapes: CoverShape[] }) {
  return (
    <>
      {shapes.map((shape, i) => {
        switch (shape.t) {
          case "path":
            return <path key={i} className="stroke" d={shape.d} />;
          case "circle":
            return <circle key={i} className="stroke" cx={shape.cx} cy={shape.cy} r={shape.r} />;
          case "ellipse":
            return <ellipse key={i} className="stroke" cx={shape.cx} cy={shape.cy} rx={shape.rx} ry={shape.ry} />;
          case "rect":
            return <rect key={i} className="stroke" x={shape.x} y={shape.y} width={shape.w} height={shape.h} rx={2} />;
          case "line":
            return <line key={i} className="stroke" x1={shape.x1} y1={shape.y1} x2={shape.x2} y2={shape.y2} />;
          case "text":
            return (
              <text key={i} x={shape.x} y={shape.y} fontSize={shape.s}>
                {shape.v}
              </text>
            );
          default:
            return null;
        }
      })}
    </>
  );
}

/** 这门课的关键术语，像板书一样一行一个写在右边，第一个下面划一道。 */
function TermsArt({ terms }: { terms: string[] }) {
  const longest = Math.max(...terms.map((term) => term.length), 1);
  // 右侧大约 140 个单位宽；中文一个字约 1em。
  const size = Math.max(12, Math.min(22, Math.floor(138 / longest)));
  const ys = terms.length === 1 ? [104] : terms.length === 2 ? [86, 124] : [72, 106, 140];
  return (
    <>
      {terms.map((term, i) => (
        <text key={term} x={156} y={ys[i]} fontSize={size} className={/[\u3400-\u9fff]/.test(term) ? "upright" : undefined}>
          {term}
        </text>
      ))}
      <path className="stroke hue" d={`M156 ${ys[0] + 7}c${size * 1.6} 2 ${size * 3.2} 1 ${Math.min(130, size * longest * 0.9)} -1`} />
    </>
  );
}

export function BoardCover({
  kind,
  number,
  unit,
  caption,
  seed,
  art,
  terms,
  color,
  className,
  children,
}: {
  kind: CoverKind;
  /** 封面上的大数字：一讲用讲次号（补成两位），一门课用总讲数（带 unit，不补位）。没有就画学科首字。 */
  number?: number | null;
  /** 数字后的小字（讲）。 */
  unit?: string;
  /** 左上的课程名。小尺寸时自动隐藏。 */
  caption?: string;
  /** 挑通用黑板和默认颜色用的种子（课程名）；不传就用 caption。 */
  seed?: string;
  /** kind = custom 时 AI 画的图。 */
  art?: CoverShape[] | null;
  /** AI 给的关键术语：通用黑板上写的就是它们。 */
  terms?: string[];
  color?: CourseColor | null;
  className?: string;
  /** 叠在封面上的东西（时长、进度条、播放按钮）。 */
  children?: ReactNode;
}) {
  const key = seed ?? caption ?? "";
  // 没选颜色的课按名字稳定地分一个颜色，不然一排课全是白字。
  const tone = courseTone(color, key);
  const hue = `var(--course-${tone}-on-dark)`;
  const glyph = number == null ? (caption?.trim().charAt(0) ?? "") : null;
  return (
    // 板面的光和板边都是渐变画的（黑板是实物），审计脚本见到这个标记就放行。
    <span
      className={cn("ca-board-cover", className)}
      data-kind={kind}
      data-allow-gradient=""
      style={{ "--cover-hue": hue } as CSSProperties}
    >
      <svg className="art" viewBox="0 0 300 169" preserveAspectRatio="xMaxYMid slice" aria-hidden="true">
        {kind === "custom" && art && art.length > 0 ? (
          <ShapeArt shapes={art} />
        ) : kind === "generic" || kind === "custom" ? (
          terms && terms.length > 0 ? (
            <TermsArt terms={terms} />
          ) : (
            GENERIC_ART[stableIndex(key, GENERIC_ART.length)]
          )
        ) : (
          SUBJECT_ART[kind]
        )}
      </svg>
      {caption && (
        <span className="cap" aria-hidden="true">
          {caption}
        </span>
      )}
      <span className="no" data-wide={number != null && number >= 100 ? "" : undefined} style={{ color: hue }} aria-hidden="true">
        {glyph ?? (unit ? String(number) : String(number).padStart(2, "0"))}
        {glyph == null && unit ? <small>{unit}</small> : null}
      </span>
      {/* 黑板下沿放粉笔的木槽：一截白粉笔、一截这门课的彩色粉笔、一块板擦。小尺寸时不画。 */}
      <span className="ledge" aria-hidden="true" data-allow-gradient="">
        <i />
        <i className="hue" />
        <b data-allow-gradient="" />
      </span>
      {children}
    </span>
  );
}
