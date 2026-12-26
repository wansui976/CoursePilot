import { Check, X } from "lucide-react";
import { useRef, useState, type Ref } from "react";
import { useTranslation } from "react-i18next";
import { isImeComposing } from "@/lib/ime";

/**
 * 卡片 / 列表行上就地改名：输入框正好落在原来写名字的地方，封面留着，看得见在改哪一个。
 * 视频和文件夹共用。Enter、点别处都保存，Esc、「×」不改；空名不提交。
 *
 * 外面那张卡 / 那一行要写 `data-renaming`：原来的名字和信息行先藏起来，给它让位置。
 */
export function RenameField({
  ref,
  title,
  label,
  initial,
  onDone,
}: {
  ref?: Ref<HTMLDivElement>;
  /** 整块的名字（「修改标题」）。 */
  title: string;
  /** 输入框的名字（「视频标题」）。 */
  label: string;
  initial: string;
  /** 改好的名字；null 是不改了。没存成（抛错）时框还开着，可以再试。 */
  onDone: (name: string | null) => void | Promise<void>;
}) {
  const { t } = useTranslation();
  const [draft, setDraft] = useState(initial);
  const settled = useRef(false);
  const finish = async (name: string | null) => {
    if (settled.current) return;
    settled.current = true;
    try {
      await onDone(name);
    } catch {
      settled.current = false;
    }
  };
  const save = () => void finish(draft.trim() || null);
  return (
    <div ref={ref} className="ca-rename" role="group" aria-label={title}>
      <div className="ca-rename-box">
        <input
          aria-label={label}
          autoFocus
          onFocus={(event) => event.currentTarget.select()}
          className="ca-rename-input ca-name"
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
          onBlur={save}
          onKeyDown={(event) => {
            if (event.key === "Enter" && !isImeComposing(event)) save();
            if (event.key === "Escape") {
              event.preventDefault();
              event.stopPropagation();
              void finish(null);
            }
          }}
        />
        <span className="ca-rename-acts">
          <button
            type="button"
            aria-label={t("home.cancelEdit")}
            // mousedown 先于输入框失焦：不拦的话失焦会先把草稿保存掉。
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => void finish(null)}
          >
            <X aria-hidden="true" className="h-4 w-4" />
          </button>
          <button
            type="button"
            aria-label={t("home.saveTitle")}
            disabled={!draft.trim()}
            onMouseDown={(event) => event.preventDefault()}
            onClick={save}
          >
            <Check aria-hidden="true" className="h-4 w-4" />
          </button>
        </span>
      </div>
    </div>
  );
}
