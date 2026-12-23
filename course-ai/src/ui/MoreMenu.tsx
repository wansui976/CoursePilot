import { useEffect, useRef, useState } from "react";
import { MoreHorizontal, type LucideIcon } from "lucide-react";
import { Menu, MenuItem } from "@/ui/menu";

export type MoreAction = {
  icon: LucideIcon;
  /** 图标在转：这件事正在做。 */
  spinning?: boolean;
  label: string;
  title?: string;
  disabled?: boolean;
  /** 课件「重认文字」要看有没有按住 Shift，所以把它带过去。 */
  onSelect: (shiftKey: boolean) => void;
};

/** 工具条、页头最右边的「⋯」：偶尔才用一次的操作，或者窄屏上放不下的那几样。 */
export function MoreMenu({
  label,
  className,
  items,
}: {
  label: string;
  className: string;
  items: MoreAction[];
}) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!open) return;
    const close = (event: PointerEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener("pointerdown", close);
    return () => document.removeEventListener("pointerdown", close);
  }, [open]);
  return (
    <div ref={rootRef} className="relative flex-none">
      <button
        ref={triggerRef}
        type="button"
        aria-label={label}
        title={label}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen((current) => !current)}
        className={className}
      >
        <MoreHorizontal className="h-4 w-4" />
      </button>
      {open && (
        <Menu
          aria-label={label}
          triggerRef={triggerRef}
          onClose={() => setOpen(false)}
          className="absolute right-0 top-full z-30 mt-1 w-max min-w-[160px]"
        >
          {items.map(({ icon: Icon, spinning, label: text, title, disabled, onSelect }) => (
            <MenuItem
              key={text}
              disabled={disabled}
              title={title}
              className="flex items-center gap-2"
              onClick={(event) => {
                setOpen(false);
                onSelect(event.shiftKey);
              }}
            >
              <Icon className={`h-3.5 w-3.5 flex-none ${spinning ? "animate-spin" : ""}`} aria-hidden="true" />
              {text}
            </MenuItem>
          ))}
        </Menu>
      )}
    </div>
  );
}
