import { Eraser, Highlighter, Lasso, Pen, Pointer, Redo2, Undo2 } from "lucide-react";
import { useTranslation } from "react-i18next";
import { INK_SIZES, MARKER_COLORS, PEN_COLORS } from "@/lib/ink";
import { useInkPrefs } from "@/stores/inkPrefs";

/** 有触摸屏才给「用手指写」。 */
const hasTouch = () => typeof navigator !== "undefined" && (navigator.maxTouchPoints ?? 0) > 0;

/** 大图上面那行工具：笔 / 荧光笔 / 橡皮 / 圈一块、颜色、粗细、撤销重做。选中的是中性底，不用主题色。 */
export function InkToolbar({
  canUndo,
  canRedo,
  onUndo,
  onRedo,
}: {
  canUndo: boolean;
  canRedo: boolean;
  onUndo: () => void;
  onRedo: () => void;
}) {
  const { t } = useTranslation();
  const prefs = useInkPrefs();
  const { tool } = prefs;
  const colors = tool === "marker" ? MARKER_COLORS : PEN_COLORS;
  const color = tool === "marker" ? prefs.markerColor : prefs.penColor;
  const size = tool === "marker" ? prefs.markerSize : prefs.penSize;
  const colorless = tool === "eraser" || tool === "lasso";

  return (
    <div className="ca-ink-tools" role="group" aria-label={t("slideInk.tools")}>
      <div role="group" aria-label={t("slideInk.tool")} className="ca-ink-group">
        {(
          [
            ["pen", Pen],
            ["marker", Highlighter],
            ["eraser", Eraser],
            ["lasso", Lasso],
          ] as const
        ).map(([id, Icon]) => (
          <button
            key={id}
            type="button"
            className="ca-ink-tool"
            aria-pressed={tool === id}
            aria-label={t(`slideInk.${id}`)}
            title={t(`slideInk.${id}`)}
            onClick={() => prefs.set({ tool: id })}
          >
            <Icon className="h-4 w-4" />
          </button>
        ))}
      </div>
      {/* 橡皮、圈一块没有颜色、粗细：位置留着，切来切去旁边的钮不跳。 */}
      <div
        role="group"
        aria-label={t("slideInk.color")}
        aria-hidden={colorless || undefined}
        className="ca-ink-group ca-ink-group--style"
        data-idle={colorless || undefined}
      >
        {colors.map((name) => (
          <button
            key={name}
            type="button"
            className="ca-ink-tool ca-ink-tool--small"
            disabled={colorless}
            aria-pressed={!colorless && color === name}
            aria-label={t(`slideInk.colors.${name}`)}
            title={t(`slideInk.colors.${name}`)}
            onClick={() =>
              prefs.set(
                tool === "marker"
                  ? { markerColor: name as (typeof MARKER_COLORS)[number] }
                  : { penColor: name as (typeof PEN_COLORS)[number] },
              )
            }
          >
            <i
              className="ca-ink-swatch"
              style={{ background: `var(--ink-${tool === "marker" ? "marker" : "pen"}-${name})` }}
            />
          </button>
        ))}
      </div>
      <div
        role="group"
        aria-label={t("slideInk.size")}
        aria-hidden={colorless || undefined}
        className="ca-ink-group ca-ink-group--style"
        data-idle={colorless || undefined}
      >
        {INK_SIZES.map((step) => (
          <button
            key={step}
            type="button"
            className="ca-ink-tool ca-ink-tool--small"
            disabled={colorless}
            aria-pressed={!colorless && size === step}
            aria-label={t(`slideInk.sizes.${step}`)}
            title={t(`slideInk.sizes.${step}`)}
            onClick={() => prefs.set(tool === "marker" ? { markerSize: step } : { penSize: step })}
          >
            <i className="ca-ink-dot" data-size={step} />
          </button>
        ))}
      </div>
      <div role="group" aria-label={t("slideInk.history")} className="ca-ink-group">
        <button
          type="button"
          className="ca-ink-tool"
          disabled={!canUndo}
          aria-label={t("slideInk.undo")}
          title={t("slideInk.undo")}
          onClick={onUndo}
        >
          <Undo2 className="h-4 w-4" />
        </button>
        <button
          type="button"
          className="ca-ink-tool"
          disabled={!canRedo}
          aria-label={t("slideInk.redo")}
          title={t("slideInk.redo")}
          onClick={onRedo}
        >
          <Redo2 className="h-4 w-4" />
        </button>
        {hasTouch() && (
          <button
            type="button"
            className="ca-ink-tool"
            aria-pressed={prefs.finger}
            aria-label={t("slideInk.finger")}
            title={t("slideInk.fingerTitle")}
            onClick={() => prefs.set({ finger: !prefs.finger })}
          >
            <Pointer className="h-4 w-4" />
          </button>
        )}
      </div>
    </div>
  );
}
