import { useEffect, useRef, useState } from "react";
import { useObsidianAccess } from "@/lib/useObsidian";
import { confirm as confirmDialog } from "@tauri-apps/plugin-dialog";
import { qk } from "@/lib/queryKeys";
import { useTranslation } from "react-i18next";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Maximize2, Pencil, ZoomIn, ZoomOut } from "lucide-react";
import { Transformer } from "markmap-lib";
import { Markmap } from "markmap-view";
import { ipc } from "@/lib/ipc";
import { Button } from "@/ui/button";
import { ErrorNote } from "@/ui/ErrorNote";
import { LoadFailed } from "@/ui/LoadFailed";
import { PanelEmptyState } from "@/ui/empty-state";
import { Skeleton } from "@/ui/skeleton";
import { useTheme } from "@/stores/theme";
import {
  PanelActions,
  GenerateEmptyAction,
  panelActionButtonClass,
} from "./PanelActions";
import { type ExportItem } from "./ExportMenu";
import { saveShareCard, shareCardHeader, useShareCardLabels } from "./useShareCard";
import { renderMindmapCard } from "@/lib/shareCard/render";
import { markmapToTree } from "@/lib/shareCard/mindmapTree";
import { useAiGeneration } from "@/lib/useAiGeneration";
import {
  branchColor,
  linkMindmapTimestamps,
  markMindmapBranches,
  seekMsFromEvent,
  stripMindmapTimestamps,
} from "@/lib/mindmapTimestamps";
import { usePlayer } from "@/stores/player";

const transformer = new Transformer();

export function MindmapPanel({ videoId }: { videoId: string }) {
  const { t } = useTranslation();
  const theme = useTheme((s) => s.effective);
  const svgRef = useRef<SVGSVGElement>(null);
  const mmRef = useRef<Markmap | undefined>(undefined);
  const rootRef = useRef<ReturnType<typeof transformer.transform>["root"] | null>(null);
  const {
    data: md,
    isLoading,
    isLoadingError: isError,
    error,
    refetch,
  } = useQuery({
    queryKey: qk.artifact("mindmap", videoId),
    queryFn: () => ipc.ai.getMindmap(videoId),
  });
  const generate = useAiGeneration(videoId, "mindmap");
  const queryClient = useQueryClient();
  const shareLabels = useShareCardLabels();
  const obsidian = useObsidianAccess();
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<unknown>(null);
  const exportItems: ExportItem[] = md
    ? [
        {
          label: t("export.mindmapImage"),
          run: () => {
            const shareHeader = shareCardHeader(queryClient, videoId, t("shareCard.mindmapKind"));
            const tree = markmapToTree(stripMindmapTimestamps(md), shareHeader.title);
            if (!tree) return Promise.reject(new Error(t("mindmap.emptyTitle")));
            const canvas = renderMindmapCard(shareHeader, tree, shareLabels);
            return saveShareCard(canvas, { videoId, fileName: t("shareCard.mindmapFile") });
          },
          mime: "image/png",
        },
        {
          label: "Markdown",
          run: () => ipc.export.mindmap(videoId),
          mime: "text/markdown",
          saveAs: "mindmap.md",
        },
        // 导出成 Obsidian 白板：在 Obsidian 里能接着拖、接着连线（导出的是已保存的脑图）。
        ...(obsidian.writable
          ? [
              {
                label: t("export.mindmapCanvas"),
                run: async () => JSON.stringify(await ipc.obsidian.exportMindmapCanvas(videoId)),
                doneMessage: (raw: string) => {
                  const result = JSON.parse(raw) as { path: string; replaced: boolean };
                  return t(result.replaced ? "export.mindmapCanvasReplaced" : "export.mindmapCanvasCreated", {
                    path: result.path,
                  });
                },
              } satisfies ExportItem,
            ]
          : []),
      ]
    : [];

  useEffect(() => {
    if (!svgRef.current || !md) return;
    if (!mmRef.current) {
      mmRef.current = Markmap.create(svgRef.current, {
        fitRatio: 0.82,
        color: (node) => branchColor(node.payload),
      });
    }
    const { root } = transformer.transform(md);
    // 叶子节点末尾的 [mm:ss] 换成可点的小时间（老导图没有，原样显示）。
    linkMindmapTimestamps(root);
    markMindmapBranches(root);
    rootRef.current = root;
    mmRef.current.setData(root);
    void mmRef.current.fit();
  }, [md]);

  // 面板常常是先藏着挂载的（「更多」页签没选中时 display:none）：那时 markmap 量到的
  // 节点尺寸和画布都是 0，布局与 fit 全错，切过来看到的是根节点贴在右边、分支出界。
  // 从不可见变可见时按真实尺寸重排一次；之后尺寸再变（拖宽侧栏）就只重新 fit。
  useEffect(() => {
    const svg = svgRef.current;
    if (!svg || typeof ResizeObserver === "undefined") return;
    let wasVisible = svg.clientWidth > 0 && svg.clientHeight > 0;
    const observer = new ResizeObserver(() => {
      const mm = mmRef.current;
      const visible = svg.clientWidth > 0 && svg.clientHeight > 0;
      if (mm && visible) {
        if (!wasVisible && rootRef.current) void mm.setData(rootRef.current).then(() => mm.fit());
        else void mm.fit();
      }
      wasVisible = visible;
    });
    observer.observe(svg);
    return () => observer.disconnect();
  }, []);

  // 点节点后面的时间跳到视频那一刻。捕获阶段截住：markmap 自己在节点上监听点击（折叠分支），
  // 点时间不该顺带把分支收起来。
  const requestSeek = usePlayer((s) => s.requestSeek);
  useEffect(() => {
    const svg = svgRef.current;
    if (!svg) return;
    const onActivate = (event: Event) => {
      if (event instanceof KeyboardEvent && event.key !== "Enter" && event.key !== " ") return;
      const ms = seekMsFromEvent(event.target);
      if (ms == null) return;
      event.preventDefault();
      event.stopPropagation();
      requestSeek(ms);
    };
    svg.addEventListener("click", onActivate, true);
    svg.addEventListener("keydown", onActivate, true);
    return () => {
      svg.removeEventListener("click", onActivate, true);
      svg.removeEventListener("keydown", onActivate, true);
    };
  }, [requestSeek]);

  function zoom(scale: number) {
    void mmRef.current?.rescale(scale);
  }

  // 脑图现在能手动改了：已有脑图时重新生成会把改过的地方一起换掉，先问一句（和笔记一样）。
  async function requestRegenerate() {
    if (md?.trim()) {
      const confirmed = await confirmDialog(t("mindmap.regenerateConfirm"), {
        title: t("mindmap.regenerateConfirmTitle"),
        kind: "warning",
        okLabel: t("mindmap.regenerateConfirmAction"),
        cancelLabel: t("mindmap.cancel"),
      }).catch(() => false);
      if (!confirmed) return;
    }
    generate.start();
  }

  function startEditing() {
    setDraft(md ?? "");
    setSaveError(null);
    setEditing(true);
  }

  function cancelEditing() {
    if (saving) return;
    setEditing(false);
    setSaveError(null);
  }

  async function saveEditing() {
    const next = draft.trim();
    if (!next || saving) return;
    setSaving(true);
    setSaveError(null);
    try {
      await ipc.ai.saveMindmap(videoId, next);
      setEditing(false);
      // 画布跟着刚存下的内容重画，不用切走再切回来。
      await queryClient.invalidateQueries({ queryKey: qk.artifact("mindmap", videoId) });
    } catch (error) {
      setSaveError(error);
    } finally {
      setSaving(false);
    }
  }

  return (
    <div
      className={`relative flex h-full min-h-0 flex-col ${
        theme === "dark" ? "markmap-dark" : ""
      }`}
    >
      {!isError && md && !editing && (
        <div className="ca-mindmap-zoom absolute right-2 top-2 z-10 flex flex-col gap-1">
          {(
            [
              [ZoomIn, t("mindmap.zoomIn"), () => zoom(1.25)],
              [ZoomOut, t("mindmap.zoomOut"), () => zoom(0.8)],
              [Maximize2, t("mindmap.fitWindow"), () => void mmRef.current?.fit()],
            ] as const
          ).map(([Icon, label, onClick]) => (
            <button
              key={label}
              aria-label={label}
              title={label}
              onClick={onClick}
              className="ca-touch-44 grid h-8 w-8 place-items-center rounded-md border border-[var(--border-subtle)] bg-[var(--surface-panel)] text-[var(--text-muted)] shadow-[var(--shadow-raise)] transition hover:bg-[var(--surface-card-hover)] hover:text-[var(--text-strong)]"
            >
              <Icon className="h-4 w-4" />
            </button>
          ))}
        </div>
      )}
      {!isError && generate.isError && (
        <div className="shrink-0 px-4 pt-4">
        <ErrorNote error={generate.error} onRetry={generate.start} />
        </div>
      )}
      {isLoading && (
        <div className="min-h-0 flex-1 p-4" role="status" aria-label={t("mindmap.loading")}>
          <Skeleton className="h-full min-h-[200px] w-full" />
        </div>
      )}
      {!isLoading && isError && (
        <LoadFailed className="min-h-0 flex-1" error={error} onRetry={() => void refetch()} />
      )}
      {!isLoading && !isError && !md && (
        <PanelEmptyState
          title={t("mindmap.emptyTitle")}
          description={t("mindmap.emptyDescription")}
          action={<GenerateEmptyAction onGenerate={generate.start} generating={generate.isPending} />}
        />
      )}
      {editing && md && (
        <div className="flex min-h-0 flex-1 flex-col">
          <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-[var(--border-faint)] px-4 py-2">
            <span className="min-w-0 flex-1 text-xs leading-relaxed text-[var(--text-muted)]">
              {t("mindmap.editHint")}
            </span>
            <Button size="sm" variant="ghost" onClick={cancelEditing} disabled={saving}>
              {t("mindmap.cancel")}
            </Button>
            <Button
              size="sm"
              variant="primary"
              onClick={() => void saveEditing()}
              disabled={saving || !draft.trim()}
            >
              {saving ? t("mindmap.saving") : t("mindmap.save")}
            </Button>
          </div>
          {saveError ? (
            <div className="shrink-0 px-4 pt-3">
              <ErrorNote error={saveError} onRetry={() => void saveEditing()} />
            </div>
          ) : null}
          <textarea
            aria-label={t("mindmap.editorLabel")}
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Escape" && !saving) {
                event.preventDefault();
                cancelEditing();
              }
              if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
                event.preventDefault();
                void saveEditing();
              }
            }}
            spellCheck={false}
            className="min-h-0 flex-1 resize-none bg-transparent px-4 pb-[calc(var(--safe-bottom,0px)+12px)] pt-3 font-mono text-sm leading-relaxed text-[var(--text-strong)] outline-none"
          />
        </div>
      )}
      {/* svg 常驻，没图时只是藏起来。它一旦卸载再挂回来就是个新节点，而 Markmap 实例
          绑在创建它的那个节点上——沿用旧实例等于往一张已经脱离文档的画布上画，
          点了生成、请求也成功了，画面却还是空的。不卸载，这种状态就不存在。 */}
      {/* 显示隐藏写在外层：markmap 把自己的类名加在 svg 上，React 再改 svg 的 className
          会把它们一起冲掉，编辑完回来字体和颜色就全没了。 */}
      <div
        aria-hidden={isError || !md || editing}
        className={`ca-mindmap relative min-h-0 w-full flex-1 ${!isError && md && !editing ? "" : "hidden"}`}
      >
        <svg ref={svgRef} className="absolute inset-0 h-full w-full" />
      </div>
      {/* 空状态和加载中原先是提前 return 的，绕过了整个外壳——「点右下角生成」
          承诺的那个按钮，恰恰在最需要它的空状态下不存在。 */}
      {!isError && !editing && (
        <PanelActions
          leading={
            md ? (
              <button
                type="button"
                onClick={startEditing}
                aria-label={t("mindmap.edit")}
                title={t("mindmap.edit")}
                className={panelActionButtonClass}
              >
                <Pencil className="h-4 w-4" />
              </button>
            ) : null
          }
          onRegenerate={() => void requestRegenerate()}
          regenerating={generate.isPending}
          hasContent={!!md}
          exportItems={exportItems}
        />
      )}
    </div>
  );
}
