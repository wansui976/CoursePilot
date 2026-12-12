import { useId, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import {
  diagramSpeech,
  FLOW_STYLE,
  layoutFlow,
  textWidth,
  wrapText,
  type CompareDiagram,
  type Diagram,
  type FlowDiagram,
  type SequenceDiagram,
  type TimelineDiagram,
  type TreeDiagram,
  type TreeNode,
} from "@/lib/diagram";

/**
 * 一张示意图（```diagram 校验过的 JSON）。流程和几方来回用 SVG 元素画（不插原始 SVG），
 * 时间线、层级、对比用 HTML 排，窄屏也能读。发丝线卡片、中性色，不用主题色和荧光黄。
 */
type RenderText = (text: string, key: string) => ReactNode;

/** 没给行内渲染（笔记里）时：方括号时间戳去掉括号，按文字显示。 */
const plainText: RenderText = (text) => text.replace(/\[(\d{1,2}(?::[0-5]\d){1,2})\]/g, "$1");

export function DiagramBlock({ diagram, renderText = plainText }: { diagram: Diagram; renderText?: RenderText }) {
  const { t } = useTranslation();
  const label = diagram.title ?? t(`diagram.kind.${diagram.kind}`);
  // 层级图的标题和根一样时不再写一遍。
  const showTitle = diagram.title && !(diagram.kind === "tree" && diagram.title === diagram.root.label);
  return (
    <figure className="ca-diagram" data-kind={diagram.kind} aria-label={label}>
      {showTitle && <figcaption className="ca-diagram-title">{diagram.title}</figcaption>}
      {diagram.kind === "flow" && <FlowView diagram={diagram} />}
      {diagram.kind === "sequence" && <SequenceView diagram={diagram} />}
      {diagram.kind === "timeline" && <TimelineView diagram={diagram} renderText={renderText} />}
      {diagram.kind === "tree" && <TreeView diagram={diagram} renderText={renderText} />}
      {diagram.kind === "compare" && <CompareView diagram={diagram} renderText={renderText} />}
    </figure>
  );
}

/** 流式输出时围栏还没闭合：先占个位，免得一行行 JSON 闪过。 */
export function DiagramPending() {
  const { t } = useTranslation();
  return (
    <div className="ca-diagram ca-diagram-pending" role="status">
      {t("diagram.drawing")}
    </div>
  );
}

/** SVG 宽：不放大；缩到八成还放不下就横向滚。 */
function svgStyle(width: number) {
  return { width: "100%", maxWidth: width, minWidth: Math.round(width * 0.8) };
}

function Arrowhead({ id }: { id: string }) {
  return (
    <marker id={id} viewBox="0 0 8 8" refX="7" refY="4" markerWidth="8" markerHeight="8" orient="auto-start-reverse">
      <path d="M0,0 L8,4 L0,8 z" className="ca-diagram-arrowhead" />
    </marker>
  );
}

function EdgeLabel({ x, y, text }: { x: number; y: number; text: string }) {
  const width = textWidth(text, 11) + 8;
  return (
    <g>
      <rect x={x - width / 2} y={y - 8} width={width} height={16} rx={3} className="ca-diagram-edge-label-bg" />
      <text x={x} y={y} className="ca-diagram-edge-label" textAnchor="middle" dominantBaseline="central">
        {text}
      </text>
    </g>
  );
}

function FlowView({ diagram }: { diagram: FlowDiagram }) {
  const arrow = `ca-diagram-arrow-${useId().replace(/:/g, "")}`;
  const layout = layoutFlow(diagram);
  const byId = new Map(layout.nodes.map((node) => [node.id, node]));
  const back = layout.edges.filter((edge) => edge.back);
  // 回线走右边一条道，道上的字居中压在线上，右边留够半个字宽。
  const labelHalf = Math.max(0, ...back.map((edge) => (edge.label ? textWidth(edge.label, 11) / 2 + 4 : 0)));
  const width = layout.width + (back.length ? 22 + labelHalf : 0);
  // 同一节点出、入的几条线沿边均匀分开，不挤在正中一点。
  const ports = (id: string, side: "out" | "in") => {
    const list = layout.edges.filter((edge) => !edge.back && (side === "out" ? edge.from : edge.to) === id);
    return (edge: (typeof layout.edges)[number]) => (list.indexOf(edge) + 1) / (list.length + 1);
  };
  return (
    <div className="ca-diagram-scroll">
      <svg
        viewBox={`0 0 ${width} ${layout.height}`}
        style={svgStyle(width)}
        role="img"
        aria-label={diagramSpeech(diagram)}
        className="ca-diagram-svg"
      >
        <defs>
          <Arrowhead id={arrow} />
        </defs>
        {layout.edges.map((edge, index) => {
          const from = byId.get(edge.from)!;
          const to = byId.get(edge.to)!;
          if (edge.back) {
            // 回到前面的线绕到右边：从源的右侧出去，沿右缘往上，回到目标右侧。
            const lane = layout.width + 6 + (index % 3) * 6;
            const y1 = from.y + from.h / 2;
            const y2 = to.y + to.h / 2;
            const x1 = from.x + from.w;
            const x2 = to.x + to.w;
            return (
              <g key={index}>
                <path
                  d={`M${x1},${y1} L${lane - 6},${y1} Q${lane},${y1} ${lane},${y1 - 6} L${lane},${y2 + 6} Q${lane},${y2} ${lane - 6},${y2} L${x2 + 2},${y2}`}
                  className="ca-diagram-edge"
                  data-back=""
                  markerEnd={`url(#${arrow})`}
                />
                {edge.label && <EdgeLabel x={lane} y={(y1 + y2) / 2} text={edge.label} />}
              </g>
            );
          }
          const x1 = from.x + from.w * ports(edge.from, "out")(edge);
          const y1 = from.y + from.h;
          const x2 = to.x + to.w * ports(edge.to, "in")(edge);
          const y2 = to.y - 2;
          const bend = Math.max(14, (y2 - y1) / 2);
          const d = `M${x1},${y1} C${x1},${y1 + bend} ${x2},${y2 - bend} ${x2},${y2}`;
          return (
            <g key={index}>
              <path d={d} className="ca-diagram-edge" markerEnd={`url(#${arrow})`} />
              {edge.label && <EdgeLabel x={(x1 + x2) / 2} y={(y1 + y2) / 2} text={edge.label} />}
            </g>
          );
        })}
        {layout.nodes.map((node) => (
          <g key={node.id}>
            <rect x={node.x} y={node.y} width={node.w} height={node.h} rx={6} className="ca-diagram-node" />
            <text className="ca-diagram-node-text" textAnchor="middle">
              {node.lines.map((line, index) => (
                <tspan
                  key={index}
                  x={node.x + node.w / 2}
                  y={node.y + FLOW_STYLE.padY + FLOW_STYLE.lineH * index + FLOW_STYLE.lineH / 2}
                  dominantBaseline="central"
                >
                  {line}
                </tspan>
              ))}
            </text>
          </g>
        ))}
      </svg>
    </div>
  );
}

const SEQ = { font: 13, actorH: 34, padX: 10, minGap: 120, margin: 8, lineH: 16, stepGap: 14 };

function SequenceView({ diagram }: { diagram: SequenceDiagram }) {
  const arrow = `ca-diagram-arrow-${useId().replace(/:/g, "")}`;
  const actorW = Math.max(72, ...diagram.actors.map((actor) => textWidth(actor, SEQ.font) + SEQ.padX * 2));
  const gap = Math.max(SEQ.minGap, actorW + 24);
  const last = diagram.actors[diagram.actors.length - 1];
  // 自己对自己的一步画在右边：最右那个角色有这种步时，右边多留出一段。
  const selfRoom = diagram.steps.some((step) => step.from === last && step.to === last) ? gap * 0.6 : 0;
  const width = SEQ.margin * 2 + actorW + gap * (diagram.actors.length - 1) + selfRoom;
  const centre = (actor: string) => SEQ.margin + actorW / 2 + gap * diagram.actors.indexOf(actor);
  let y = SEQ.margin + SEQ.actorH + 18;
  const steps = diagram.steps.map((step) => {
    const self = step.from === step.to;
    const span = self ? gap * 0.6 : Math.abs(centre(step.to) - centre(step.from));
    const lines = wrapText(step.label, 12, Math.max(60, span - 12), 2);
    const top = y;
    const arrowY = top + lines.length * SEQ.lineH + 4;
    y = arrowY + (self ? 18 : 0) + SEQ.stepGap;
    return { ...step, self, lines, top, arrowY };
  });
  const height = y + SEQ.margin;
  return (
    <div className="ca-diagram-scroll">
      <svg
        viewBox={`0 0 ${width} ${height}`}
        style={svgStyle(width)}
        role="img"
        aria-label={diagramSpeech(diagram)}
        className="ca-diagram-svg"
      >
        <defs>
          <Arrowhead id={arrow} />
        </defs>
        {diagram.actors.map((actor) => (
          <g key={actor}>
            <line
              x1={centre(actor)}
              x2={centre(actor)}
              y1={SEQ.margin + SEQ.actorH}
              y2={height - SEQ.margin}
              className="ca-diagram-lifeline"
            />
            <rect
              x={centre(actor) - actorW / 2}
              y={SEQ.margin}
              width={actorW}
              height={SEQ.actorH}
              rx={6}
              className="ca-diagram-node"
            />
            <text
              x={centre(actor)}
              y={SEQ.margin + SEQ.actorH / 2}
              className="ca-diagram-node-text"
              textAnchor="middle"
              dominantBaseline="central"
            >
              {actor}
            </text>
          </g>
        ))}
        {steps.map((step, index) => {
          const x1 = centre(step.from);
          const x2 = centre(step.to);
          const mid = step.self ? x1 + gap * 0.3 : (x1 + x2) / 2;
          return (
            <g key={index}>
              <text className="ca-diagram-step-text" textAnchor="middle">
                {step.lines.map((line, k) => (
                  <tspan key={k} x={mid} y={step.top + SEQ.lineH * k + SEQ.lineH / 2} dominantBaseline="central">
                    {k === 0 ? `${index + 1}. ${line}` : line}
                  </tspan>
                ))}
              </text>
              {step.self ? (
                <path
                  d={`M${x1},${step.arrowY} L${x1 + 28},${step.arrowY} L${x1 + 28},${step.arrowY + 18} L${x1 + 2},${step.arrowY + 18}`}
                  className="ca-diagram-edge"
                  markerEnd={`url(#${arrow})`}
                />
              ) : (
                <line
                  x1={x1}
                  y1={step.arrowY}
                  x2={x2 + (x2 > x1 ? -2 : 2)}
                  y2={step.arrowY}
                  className="ca-diagram-edge"
                  markerEnd={`url(#${arrow})`}
                />
              )}
            </g>
          );
        })}
      </svg>
    </div>
  );
}

function TimelineView({ diagram, renderText }: { diagram: TimelineDiagram; renderText: RenderText }) {
  const hasWhen = diagram.items.some((item) => item.when);
  return (
    <ol className="ca-diagram-timeline" data-when={hasWhen ? "" : undefined}>
      {diagram.items.map((item, index) => (
        <li key={index} className="ca-diagram-timeline-item">
          {hasWhen && <span className="ca-diagram-when">{item.when ? renderText(item.when, `w${index}`) : ""}</span>}
          <span className="ca-diagram-dot" aria-hidden="true" />
          <span className="ca-diagram-timeline-body">
            <span className="ca-diagram-timeline-label">{renderText(item.label, `l${index}`)}</span>
            {item.note && <span className="ca-diagram-timeline-note">{renderText(item.note, `n${index}`)}</span>}
          </span>
        </li>
      ))}
    </ol>
  );
}

function TreeBranch({ node, path, renderText }: { node: TreeNode; path: string; renderText: RenderText }) {
  return (
    <li>
      <span className="ca-diagram-tree-label">{renderText(node.label, path)}</span>
      {node.children.length > 0 && (
        <ul>
          {node.children.map((child, index) => (
            <TreeBranch key={index} node={child} path={`${path}-${index}`} renderText={renderText} />
          ))}
        </ul>
      )}
    </li>
  );
}

function TreeView({ diagram, renderText }: { diagram: TreeDiagram; renderText: RenderText }) {
  return (
    <ul className="ca-diagram-tree">
      <TreeBranch node={diagram.root} path="t" renderText={renderText} />
    </ul>
  );
}

function CompareView({ diagram, renderText }: { diagram: CompareDiagram; renderText: RenderText }) {
  return (
    <div className="ca-diagram-scroll">
      <table className="ca-diagram-compare">
        <thead>
          <tr>
            <td />
            {diagram.columns.map((column, index) => (
              <th key={index} scope="col">
                {renderText(column, `c${index}`)}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {diagram.rows.map((row, index) => (
            <tr key={index}>
              <th scope="row">{renderText(row.label, `r${index}`)}</th>
              {row.cells.map((cell, k) => (
                <td key={k}>{cell ? renderText(cell, `r${index}-${k}`) : "—"}</td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
