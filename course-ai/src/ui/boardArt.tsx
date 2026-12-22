import type { ReactNode } from "react";
import type { CoverKind } from "@/lib/coverKind";

/**
 * 黑板封面上的粉笔图。viewBox 300×169，画在右边 60%、课程名那条线以下、木槽以上（y 50～152），
 * 左下留给数字。`stroke` 是白粉笔线，加 `hue` 换成这门课的彩色粉笔——老师讲到要紧处会换一支颜色，
 * 每张图只给最要紧的那一笔（特征向量、曲线下的面积、最短路……）；`thin` 是辅助线。
 */

const n = (value: number) => Math.round(value * 10) / 10;

/** 一支箭头：线加两撇，撇长随线长收一点。 */
function arrow(x1: number, y1: number, x2: number, y2: number, head = 7): string {
  const angle = Math.atan2(y2 - y1, x2 - x1);
  const barb = (turn: number) =>
    `${n(x2 - head * Math.cos(angle + turn))} ${n(y2 - head * Math.sin(angle + turn))}`;
  return `M${n(x1)} ${n(y1)}L${n(x2)} ${n(y2)}M${barb(0.45)}L${n(x2)} ${n(y2)}L${barb(-0.45)}`;
}

/** 把一个函数画成折线（采样够密，看着就是曲线）。 */
function plot(from: number, to: number, y: (x: number) => number, step = 4): string {
  let d = "";
  for (let x = from; x <= to + 0.01; x += step) d += `${d ? "L" : "M"}${n(x)} ${n(y(x))}`;
  return d;
}

const bell = (x: number) => 134 - 76 * Math.exp(-((x - 228) ** 2) / (2 * 21 ** 2));
const riemann = (x: number) => 124 - 24 * Math.sin((x - 174) / 32) - (x - 174) * 0.13;
const strandA = (x: number) => 102 + 27 * Math.sin((x - 162) / 17);
const strandB = (x: number) => 102 - 27 * Math.sin((x - 162) / 17);

/** 曲线下的斜线填充：从曲线到横轴的一道道竖线。 */
function hatch(from: number, to: number, y: (x: number) => number, base: number, step: number): string {
  let d = "";
  for (let x = from; x <= to; x += step) d += `M${n(x)} ${base}L${n(x)} ${n(y(x))}`;
  return d;
}

/** 黎曼和：几根贴着曲线的长条。 */
function bars(from: number, to: number, y: (x: number) => number, base: number, width: number): string {
  let d = "";
  for (let x = from; x < to; x += width) {
    const top = n(y(x + width / 2));
    d += `M${n(x)} ${base}V${top}H${n(x + width)}V${base}`;
  }
  return d;
}

/** 双螺旋的横档：两股之间每隔一段连一根。 */
function rungs(): string {
  let d = "";
  for (let x = 171; x < 294; x += 9) {
    if (Math.abs(strandA(x) - strandB(x)) > 14) d += `M${n(x)} ${n(strandA(x))}V${n(strandB(x))}`;
  }
  return d;
}

const NET = {
  input: [62, 89, 116, 143].map((y) => [172, y] as const),
  hidden: [72, 102.5, 133].map((y) => [229, y] as const),
  output: [[284, 102.5]] as const,
};

const wires = (a: readonly (readonly [number, number])[], b: readonly (readonly [number, number])[], r = 6) =>
  a.flatMap(([x1, y1]) => b.map(([x2, y2]) => {
    const angle = Math.atan2(y2 - y1, x2 - x1);
    const dx = r * Math.cos(angle);
    const dy = r * Math.sin(angle);
    return `M${n(x1 + dx)} ${n(y1 + dy)}L${n(x2 - dx)} ${n(y2 - dy)}`;
  })).join("");

const ROUTERS = [[172, 76], [226, 64], [281, 82], [184, 137], [240, 139]] as const;
const link = (a: number, b: number) => wires([ROUTERS[a]], [ROUTERS[b]], 8);

/** 每种学科的粉笔图。 */
export const SUBJECT_ART: Record<Exclude<CoverKind, "generic" | "custom">, ReactNode> = {
  // 一组基向量张成的平行四边形，特征向量用彩色粉笔。
  linear: (
    <>
      <text x="164" y="80" fontSize="25">Ax = λx</text>
      <path className="stroke thin" d="M170 148h122M170 148V92" strokeDasharray="2 5" />
      <path className="stroke" d={`${arrow(170, 148, 252, 139)}${arrow(170, 148, 197, 107)}`} />
      <path className="stroke thin" d="M252 139L279 98M197 107L279 98" strokeDasharray="4 4" />
      <path className="stroke hue" d={arrow(170, 148, 277, 99, 9)} />
    </>
  ),
  calculus: (
    <>
      <text x="166" y="78" fontSize="22">∫ f(x) dx</text>
      <path className="stroke hue thin" d={bars(192, 272, riemann, 148, 10)} />
      <path className="stroke" d={plot(172, 290, riemann)} />
      <path className="stroke" d={`${arrow(160, 148, 294, 148, 6)}${arrow(166, 153, 166, 94, 6)}`} />
    </>
  ),
  probability: (
    <>
      <path className="stroke hue thin" d={hatch(252, 286, bell, 134, 4.8)} />
      <path className="stroke" d={plot(166, 290, bell, 3)} />
      <path className="stroke" d="M160 134h134" />
      <path className="stroke thin" d="M228 60v80" strokeDasharray="3 4" />
      <text x="224" y="151" fontSize="13">μ</text>
      <text x="158" y="76" fontSize="16">P(A|B)</text>
    </>
  ),
  ml: (
    <>
      <path className="stroke thin" d={`${wires(NET.input, NET.hidden)}${wires(NET.hidden, NET.output)}`} />
      <path className="stroke hue" d={`${wires([NET.input[1]], [NET.hidden[0]])}${wires([NET.hidden[0]], NET.output)}`} />
      <g className="stroke">
        {NET.input.map(([x, y]) => (
          <circle key={y} cx={x} cy={y} r="6" />
        ))}
        {NET.hidden.map(([x, y]) => (
          <circle key={y} cx={x} cy={y} r="6" />
        ))}
      </g>
      <circle className="stroke hue" cx="284" cy="102.5" r="6" />
      <text x="280" y="90" fontSize="14">ŷ</text>
    </>
  ),
  // 几台路由器，彩色的是算出来的最短路。
  network: (
    <>
      <path
        className="stroke thin"
        d={`${link(0, 1)}${link(1, 2)}${link(0, 3)}${link(3, 4)}${link(1, 3)}`}
      />
      <path className="stroke hue" d={`${link(0, 4)}${link(4, 2)}`} />
      <g className="stroke">
        {ROUTERS.slice(1).map(([x, y]) => (
          <circle key={x} className={x === 281 ? "hue" : undefined} cx={x} cy={y} r="8" />
        ))}
        <circle className="hue" cx={ROUTERS[0][0]} cy={ROUTERS[0][1]} r="8" />
      </g>
    </>
  ),
  // 一段地址空间：页一格格排着，彩色的是正在映射的那一页。
  systems: (
    <>
      <g className="stroke">
        <rect x="162" y="58" width="42" height="16" rx="2.5" />
        <rect x="162" y="80" width="42" height="16" rx="2.5" />
        <rect x="162" y="102" width="42" height="16" rx="2.5" />
        <rect x="248" y="58" width="42" height="16" rx="2.5" />
        <rect x="248" y="102" width="42" height="16" rx="2.5" />
      </g>
      <rect className="stroke hue" x="248" y="80" width="42" height="16" rx="2.5" />
      <path className="stroke thin" d={`${arrow(208, 67, 244, 109, 6)}${arrow(208, 109, 244, 67, 6)}`} />
      <path className="stroke hue" d={arrow(208, 88, 244, 88, 6)} />
      <text x="163" y="144" fontSize="12.5" className="mono">fork() · mmap()</text>
    </>
  ),
  datastruct: (
    <>
      <path className="stroke thin" d="M212 71l-20 17M179 103l-9 23M193 103l9 23M264 103l9 23" />
      <path className="stroke hue" d="M230 70l22 19M255 104l-9 22" />
      <g className="stroke">
        <circle cx="186" cy="95" r="8.5" />
        <circle cx="167" cy="134" r="8.5" />
        <circle cx="205" cy="134" r="8.5" />
        <circle cx="277" cy="134" r="8.5" />
      </g>
      <g className="stroke hue">
        <circle cx="221" cy="63" r="8.5" />
        <circle cx="258" cy="95" r="8.5" />
        <circle cx="243" cy="134" r="8.5" />
      </g>
    </>
  ),
  economics: (
    <>
      <path className="stroke" d={`${arrow(162, 148, 296, 148, 6)}${arrow(168, 153, 168, 60, 6)}`} />
      <path className="stroke" d="M180 70c24 34 56 58 96 68M180 138c38-12 70-36 94-68" />
      <path className="stroke thin" d="M168 107h52M226 113v35" strokeDasharray="3 4" />
      <circle className="stroke hue" cx="226" cy="108" r="5" />
      <text x="278" y="70" fontSize="14">S</text>
      <text x="279" y="138" fontSize="14">D</text>
    </>
  ),
  language: (
    <>
      <path className="stroke hue" d="M162 70h26V60h66v12h34" />
      <text x="162" y="112" fontSize="36" className="upright">あいう</text>
      <text x="164" y="142" fontSize="15" className="upright">～ようにする</text>
    </>
  ),
  psychology: (
    <>
      <path className="stroke" d="M228 58l56 90H172zM200 103h56M186 125.5h84" />
      <path className="stroke hue" d="M228 58l14 22.5h-28z" />
    </>
  ),
  philosophy: (
    <>
      <text x="152" y="128" fontSize="104" className="upright">“</text>
      <text x="164" y="121" fontSize="18">γνῶθι σεαυτόν</text>
      <path className="stroke hue" d="M164 130c30 3 70 2 116-2" />
    </>
  ),
  // 斜面上的木块：支持力、摩擦力是白的，重力用彩色粉笔。
  physics: (
    <>
      <text x="160" y="78" fontSize="20">F = ma</text>
      <path className="stroke" d="M164 148h128V90z" />
      <path className="stroke" d="M212 122.600l22.600-10.600-8.500-18.100-22.600 10.600z" />
      <path className="stroke thin" d={`${arrow(219, 108, 207, 82, 6)}${arrow(219, 108, 248, 94, 6)}`} />
      <path className="stroke hue" d={arrow(219, 108, 219, 142, 7)} />
    </>
  ),
  chemistry: (
    <>
      <path className="stroke" d="M214 62l27 15.600v31.200L214 124.400l-27-15.600V77.600z" />
      <circle className="stroke hue" cx="214" cy="93.200" r="16" />
      <path className="stroke" d="M241 77.600l22-12.700M187 77.600l-20-11.600M214 124.400v20" />
      <text x="266" y="68" fontSize="15" className="upright">OH</text>
      <text x="221" y="150" fontSize="15" className="upright">CH₃</text>
    </>
  ),
  biology: (
    <>
      <path className="stroke thin" d={rungs()} />
      <path className="stroke hue" d={plot(162, 294, strandA, 3)} />
      <path className="stroke" d={plot(162, 294, strandB, 3)} />
    </>
  ),
  programming: (
    <>
      <text x="160" y="78" fontSize="13.5" className="mono">
        <tspan className="hue">def</tspan> f(xs):
      </text>
      <text x="176" y="100" fontSize="13.5" className="mono">
        <tspan className="hue">for</tspan> x in xs:
      </text>
      <text x="192" y="122" fontSize="13.5" className="mono">
        <tspan className="hue">yield</tspan> x*x
      </text>
      <path className="stroke thin" d="M164 86v52M180 108v24" />
      <path className="stroke" d="M192 141h9" />
    </>
  ),
  history: (
    <>
      <path className="stroke" d={arrow(160, 106, 296, 106, 7)} />
      <path className="stroke" d="M176 99v14M216 99v14M284 99v14" />
      <path className="stroke hue" d="M252 97v18" />
      <text x="162" y="86" fontSize="13" className="mono">1840</text>
      <text x="201" y="135" fontSize="13" className="mono">1911</text>
      <text x="237" y="86" fontSize="13" className="mono hue">1949</text>
      <path className="stroke hue" d="M235 91.5c12 2 24 1 35-1" />
      <path className="stroke thin" d="M176 118c2 9 8 13 19 13" strokeDasharray="3 4" />
    </>
  ),
};

/**
 * 猜不出学科时的几块「写过的黑板」，按课程名稳定地挑一块，同一屏的课不会长得一模一样。
 */
export const GENERIC_ART: ReactNode[] = [
  // 几行笔记、一个圈出的重点、一个箭头和两行要点。
  <g key="notes" className="stroke" transform="translate(0 10)">
    <path d="M156 46c6-5 10 4 16-1s9 3 15-1 10 3 16-1 9 4 15 0 11 3 17-1 9 2 14 0" />
    <path d="M156 66c6-4 11 3 17-1s9 4 15 0 10-3 16 1 8 2 14-1" />
    <path d="M234 98c5-4 9 3 13 0s8 2 12-1" />
    <path className="hue" d="M274 90c-14-12-54-10-58 6s34 22 52 14 14-20-2-24" />
    <path d="M160 98c14 0 28 0 42 0M195 92l8 6-8 6" />
    <path d="M160 130c6-4 10 3 16-1s10 3 16-1 9 3 15 0" />
    <path className="hue" d="M262 130l7 8 15-19" />
  </g>,
  // 思维导图：中间一个词，四条分支。
  <g key="map" className="stroke">
    <path className="hue" d="M250 104c0-9-12-15-28-15s-27 6-27 15 12 15 28 15 28-7 26-17" />
    <path d="M210 105c4-3 8 2 12 0s8 2 12-1" />
    <path className="thin" d="M199 96c-12-6-16-14-28-20M246 95c12-6 14-14 26-20M199 113c-12 6-16 14-28 20M246 114c12 6 14 12 26 18" />
    <path d="M150 72c5-3 9 2 14 0M276 72c5-3 9 2 14 0M150 136c5-3 9 2 14 0M276 136c5-3 9 2 14 0" />
  </g>,
  // 流程：三个框两个箭头，最后打个勾。
  <g key="flow" className="stroke">
    <rect x="152" y="66" width="36" height="24" rx="3" />
    <rect x="205" y="66" width="36" height="24" rx="3" />
    <rect className="hue" x="258" y="66" width="36" height="24" rx="3" />
    <path d={`${arrow(191, 78, 202, 78, 5)}${arrow(244, 78, 255, 78, 5)}`} />
    <path d="M154 116c6-4 11 3 17-1s9 4 15 0 10-3 16 1 8 2 14-1 10 3 16-1" />
    <path d="M154 136c6-4 10 3 16-1s10 3 16-1" />
    <path className="hue" d="M264 126l7 8 15-19" />
  </g>,
  // 编号要点：1. 2. 3.，第二条画了下划线。
  <g key="list">
    <text x="154" y="80" fontSize="15" className="mono">1.</text>
    <text x="154" y="109" fontSize="15" className="mono">2.</text>
    <text x="154" y="138" fontSize="15" className="mono">3.</text>
    <g className="stroke">
      <path d="M180 75c6-4 10 3 16-1s9 3 15-1 10 3 16-1 9 4 15 0" />
      <path d="M180 104c6-4 11 3 17-1s9 4 15 0 10-3 16 1 8 2 14-1 10 3 16-1" />
      <path className="hue" d="M180 115c30 2 60 1 92-1" />
      <path d="M180 133c6-4 10 3 16-1s10 3 16-1" />
      <path className="hue" d="M276 58l4 9 10 1-7 7 2 10-9-5-9 5 2-10-7-7 10-1z" />
    </g>
  </g>,
];
