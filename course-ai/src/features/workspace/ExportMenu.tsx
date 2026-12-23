import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  Check,
  ChevronDown,
  Download,
  FileCode,
  FileDown,
  FileText,
  FileType,
  FileType2,
  Image as ImageIcon,
  Send,
  Share2,
  X,
  type LucideIcon,
} from "lucide-react";
import { revealItemInDir } from "@tauri-apps/plugin-opener";
import { Button } from "@/ui/button";
import { humanizeError } from "@/lib/errors";
import { isMobile, shareFile } from "@/lib/mobileFiles";
import { panelActionButtonClass } from "./PanelActions";

export interface ExportItem {
  label: string;
  /** 执行导出，返回落地文件路径（用于反馈）。 */
  run: () => Promise<string>;
  mime?: string;
  saveAs?: string;
  /**
   * 不是导出成文件、而是送到别处（如 Obsidian）：完成后显示这句话，不给「在文件夹中显示」。
   * 拿到的是 run 的结果。
   */
  doneMessage?: (result: string) => string;
}

/** 按导出格式配图标：与应用里其它菜单一样，条目带图标更好扫读。 */
function exportIcon(item: ExportItem): LucideIcon {
  const kind = `${item.mime ?? ""} ${item.saveAs ?? ""}`.toLowerCase();
  if (item.doneMessage) return Send;
  if (kind.includes("image") || kind.includes(".png")) return ImageIcon;
  if (kind.includes(".docx")) return FileType2;
  if (kind.includes("pdf")) return FileType;
  if (kind.includes("html")) return FileCode;
  if (kind.includes("markdown") || kind.includes("text") || kind.includes(".md")) return FileText;
  return FileDown;
}

function ExportItemIcon({ item }: { item: ExportItem }) {
  const Icon = exportIcon(item);
  return <Icon aria-hidden="true" className="h-4 w-4 flex-none text-[var(--text-3)]" />;
}

/**
 * 统一的「导出」按钮：单格式直接导出，多格式弹出下拉；导出后就地给出
 * 「已导出 / 失败」反馈。
 * - `icon`：纯图标形态（贴边的悬浮操作用），不显示文字。
 * - `placement`：下拉与反馈气泡的方向，贴底放置时用 "up" 向上弹出。
 */
export function ExportMenu({
  items,
  disabled,
  icon,
  labelClassName,
  placement = "down",
}: {
  items: ExportItem[];
  disabled?: boolean;
  icon?: boolean;
  /** 按钮文字的类名：放在 @container 工具条里时可以 `hidden @sm:inline`，窄了只留图标。 */
  labelClassName?: string;
  placement?: "up" | "down";
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  // path：桌面端导出成功后的文件位置。导出落在课程目录下的隐藏目录里，
  // 只报文件名用户找不到它，所以给一个「在文件夹中显示」。
  const [msg, setMsg] = useState<{ text: string; error?: boolean; path?: string } | null>(null);
  const [activeIndex, setActiveIndex] = useState(0);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const itemRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const messageTimerRef = useRef<number | null>(null);
  // 导出期间触发按钮是 disabled，焦点进不去；先记下，导出结束后再还。
  const pendingFocusRef = useRef(false);
  const menuId = useId();

  useEffect(() => {
    return () => {
      if (messageTimerRef.current !== null) {
        window.clearTimeout(messageTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    if (!open) return;
    setActiveIndex(0);
    window.requestAnimationFrame(() => itemRefs.current[0]?.focus());
  }, [open]);

  // 菜单宽度跟着最长的条目走（双语导出的名字带语言），最窄 12rem、最宽不出屏幕；
  // 条目多、屏幕矮（手机横屏）时不伸出屏幕：按弹出方向量出剩下的高度，超了就在菜单里滚。
  const [roomPx, setRoomPx] = useState<number | null>(null);
  useLayoutEffect(() => {
    if (!open) return;
    const rect = triggerRef.current?.getBoundingClientRect();
    if (!rect) return;
    setRoomPx(placement === "up" ? rect.top - 12 : window.innerHeight - rect.bottom - 12);
  }, [open, placement]);

  useEffect(() => {
    if (busy || !pendingFocusRef.current) return;
    pendingFocusRef.current = false;
    triggerRef.current?.focus();
  }, [busy]);

  if (items.length === 0) return null;
  const mobile = isMobile();
  const directShare = mobile && items.length === 1;
  const up = placement === "up";
  const popClass = up ? "bottom-full mb-1" : "top-full mt-1";

  function restoreTriggerFocus() {
    pendingFocusRef.current = true;
    window.requestAnimationFrame(() => {
      const trigger = triggerRef.current;
      // 导出已经开始、按钮禁用中：留给上面的 effect 在 busy 结束时还焦点。
      if (!pendingFocusRef.current || !trigger || trigger.disabled) return;
      pendingFocusRef.current = false;
      trigger.focus();
    });
  }

  function closeMenu(restoreFocus = false) {
    setOpen(false);
    if (restoreFocus) restoreTriggerFocus();
  }

  function showMessage(next: { text: string; error?: boolean; path?: string }) {
    setMsg(next);
    if (messageTimerRef.current !== null) {
      window.clearTimeout(messageTimerRef.current);
      messageTimerRef.current = null;
    }
    if (!next.error) {
      // 带「在文件夹中显示」时多留一会儿，来得及点。
      messageTimerRef.current = window.setTimeout(
        () => {
          setMsg(null);
          messageTimerRef.current = null;
        },
        next.path ? 10000 : 4000,
      );
    }
  }

  async function share(item: ExportItem) {
    closeMenu(true);
    setMsg(null);
    setBusy(true);
    try {
      const sourcePath = await item.run();
      await shareFile(sourcePath, item.mime ?? "application/octet-stream");
      showMessage({ text: t("export.shared", { path: shorten(sourcePath) }) });
    } catch (error) {
      showMessage({ text: humanizeError(error), error: true });
    } finally {
      setBusy(false);
    }
  }

  async function run(item: ExportItem) {
    closeMenu(true);
    setMsg(null);
    setBusy(true);
    try {
      const path = await item.run();
      if (item.doneMessage) showMessage({ text: item.doneMessage(path) });
      else showMessage({ text: t("export.exported", { path: shorten(path) }), path });
    } catch (error) {
      showMessage({ text: humanizeError(error), error: true });
    } finally {
      setBusy(false);
    }
  }

  function onMenuKeyDown(event: React.KeyboardEvent<HTMLDivElement>) {
    let next = activeIndex;
    if (event.key === "ArrowDown") next = (activeIndex + 1) % items.length;
    else if (event.key === "ArrowUp") next = (activeIndex - 1 + items.length) % items.length;
    else if (event.key === "Home") next = 0;
    else if (event.key === "End") next = items.length - 1;
    else if (event.key === "Escape") {
      event.preventDefault();
      closeMenu(true);
      return;
    } else if (event.key === "Tab") {
      closeMenu();
      return;
    } else {
      return;
    }
    event.preventDefault();
    setActiveIndex(next);
    itemRefs.current[next]?.focus();
  }

  return (
    <div className="relative">
      {icon ? (
        <button
          ref={triggerRef}
          type="button"
          disabled={disabled || busy}
          onClick={() => {
            if (directShare) {
              void share(items[0]);
              return;
            }
            setOpen((o) => !o);
          }}
          aria-label={directShare ? t("export.exportAndShare") : t("export.exportButton")}
          aria-haspopup={directShare ? undefined : "menu"}
          aria-expanded={directShare ? undefined : open}
          aria-controls={!directShare && open ? menuId : undefined}
          aria-busy={busy}
          title={directShare ? t("export.exportAndShare") : t("export.exportButton")}
          className={panelActionButtonClass}
        >
          {directShare ? (
            <Share2 className={`h-4 w-4 ${busy ? "animate-pulse" : ""}`} />
          ) : (
            <Download className={`h-4 w-4 ${busy ? "animate-pulse" : ""}`} />
          )}
        </button>
      ) : (
        <Button
          ref={triggerRef}
          size="sm"
          variant="outline"
          disabled={disabled || busy}
          onClick={() => {
            if (directShare) {
              void share(items[0]);
              return;
            }
            setOpen((o) => !o);
          }}
          title={directShare ? t("export.exportAndShare") : t("export.exportButton")}
          aria-label={
            labelClassName
              ? directShare
                ? t("export.exportAndShare")
                : t("export.exportButton")
              : undefined
          }
          aria-haspopup={directShare ? undefined : "menu"}
          aria-expanded={directShare ? undefined : open}
          aria-controls={!directShare && open ? menuId : undefined}
          aria-busy={busy}
        >
          {directShare ? (
            <Share2 className="h-3.5 w-3.5" />
          ) : (
            <Download className="h-3.5 w-3.5" />
          )}
          <span className={labelClassName}>
            {busy ? (directShare ? t("export.sharing") : t("export.exporting")) : t("export.exportButton")}
          </span>
          {!directShare && <ChevronDown className="h-3 w-3 opacity-70" />}
        </Button>
      )}
      {open && (
        <>
          <div
            aria-hidden="true"
            className="fixed inset-0 z-10"
            onClick={() => closeMenu(true)}
          />
          <div
            id={menuId}
            role="menu"
            aria-label={t("export.exportButton")}
            onKeyDown={onMenuKeyDown}
            className={`ca-menu absolute right-0 z-20 w-max min-w-48 max-w-[min(20rem,calc(100vw-24px))] overflow-y-auto overscroll-contain ${popClass}`}
            style={
              roomPx === null
                ? undefined
                : {
                    maxHeight: `max(132px, calc(${Math.round(roomPx)}px - var(${up ? "--safe-top" : "--safe-bottom"}, 0px)))`,
                  }
            }
          >
            {items.map((item, index) => (
              <div key={item.label} className="flex items-center">
                <button
                  ref={(element) => {
                    itemRefs.current[index] = element;
                  }}
                  type="button"
                  role="menuitem"
                  tabIndex={index === activeIndex ? 0 : -1}
                  onFocus={() => setActiveIndex(index)}
                  onClick={() => void (mobile ? share(item) : run(item))}
                  className="ca-menu-item ca-touch-44 flex-1"
                >
                  {/* .ca-menu-item 是 display:block（未分层，压过 Tailwind 的 flex），横排放在内层。 */}
                  <span className="flex items-center gap-2">
                    <ExportItemIcon item={item} />
                    <span className="min-w-0 truncate">{item.label}</span>
                  </span>
                </button>
              </div>
            ))}
          </div>
        </>
      )}
      {msg && (
        <div
          role={msg.error ? "alert" : "status"}
          aria-live={msg.error ? "assertive" : "polite"}
          aria-atomic="true"
          className={`absolute right-0 z-30 w-max max-w-[min(320px,calc(100vw-1rem))] whitespace-normal break-words rounded-md border border-[var(--border-subtle)] bg-[var(--surface-panel)] px-2 py-1 text-xs shadow-[var(--shadow-pop)] ${popClass} ${
            msg.error ? "text-[var(--status-err)]" : "text-[var(--status-ok)]"
          }`}
          title={msg.text}
        >
          {msg.error ? (
            <span className="flex items-start gap-2">
              <span className="min-w-0 flex-1">{msg.text}</span>
              <button
                type="button"
                aria-label={t("common.close")}
                title={t("common.close")}
                onClick={() => setMsg(null)}
                className="ca-touch-44 -m-2 grid h-8 w-8 flex-none place-items-center rounded-md hover:bg-[var(--status-err-bg)]"
              >
                <X aria-hidden="true" className="h-3.5 w-3.5" />
              </button>
            </span>
          ) : (
            <span className="inline-flex flex-wrap items-center gap-x-2 gap-y-1">
              <span className="inline-flex items-center gap-1">
                <Check className="h-3 w-3 flex-none" />
                {msg.text}
              </span>
              {msg.path && (
                <button
                  type="button"
                  onClick={() => {
                    const path = msg.path;
                    if (!path) return;
                    revealItemInDir(path).catch((error) =>
                      showMessage({ text: humanizeError(error), error: true }),
                    );
                  }}
                  className="rounded px-1 text-[var(--accent-text)] underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
                >
                  {t("export.revealInFolder")}
                </button>
              )}
            </span>
          )}
        </div>
      )}
    </div>
  );
}

function shorten(path: string): string {
  const parts = path.split(/[\\/]/);
  return parts[parts.length - 1] || path;
}
