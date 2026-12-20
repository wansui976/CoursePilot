import { useCallback, useEffect, useState, type RefObject } from "react";
import { useTranslation } from "react-i18next";
import { measureSafeInsets } from "@/lib/nativeInsets";
import { tabLabel } from "@/lib/noteTabs";
import { COURSE_COLORS } from "@/lib/types";
import { useNotePaper } from "@/stores/notePaper";
import type { Editor } from "@tiptap/react";
import { prefersReducedMotion } from "@/lib/viewTransition";

/** 至少这么多个二级标题、而且笔记比一屏长出一半，才贴标签。 */
const MIN_SECTIONS = 3;

type Section = { text: string; el: HTMLElement };



/**
 * 长笔记的侧边索引标签：每个二级标题一张小纸签，竖着贴在页面右边缘（让开滚动条）。
 * 默认单色：都是同一种纸色，只有当前读到的那一节用主题色、多探出来一点——一页上只有一处强调色。
 * 设置里可以换成彩色：每张一个标签色，当前那张探出来、加粗。
 * 点一下跳到那一节。
 */
export function NoteTabs({
  editor,
  scrollRef,
}: {
  editor: Editor | null;
  scrollRef: RefObject<HTMLDivElement | null>;
}) {
  const { t } = useTranslation();
  const tabStyle = useNotePaper((state) => state.tabStyle);
  const [sections, setSections] = useState<Section[]>([]);
  const [active, setActive] = useState(0);

  const collect = useCallback(() => {
    const root = editor && !editor.isDestroyed ? (editor.view.dom as HTMLElement) : null;
    const scroller = scrollRef.current;
    if (!root || !scroller) return;
    const headings = Array.from(root.querySelectorAll<HTMLElement>("h2"))
      .map((el) => ({ text: tabLabel(el.textContent ?? ""), el }))
      .filter((section) => section.text);
    const long = scroller.scrollHeight > scroller.clientHeight * 1.5;
    const next = headings.length >= MIN_SECTIONS && long ? headings : [];
    setSections((prev) =>
      prev.length === next.length && prev.every((section, i) => section.el === next[i].el && section.text === next[i].text)
        ? prev
        : next,
    );
  }, [editor, scrollRef]);

  const track = useCallback(() => {
    const scroller = scrollRef.current;
    if (!scroller || sections.length === 0) return;
    const top = scroller.getBoundingClientRect().top + 48;
    let current = 0;
    sections.forEach((section, i) => {
      if (section.el.getBoundingClientRect().top <= top) current = i;
    });
    setActive(current);
  }, [scrollRef, sections]);

  useEffect(() => {
    collect();
    if (!editor) return;
    let timer = 0;
    const later = () => {
      window.clearTimeout(timer);
      timer = window.setTimeout(collect, 250);
    };
    // 换一篇笔记时内容是 setContent(…, { emitUpdate: false }) 换上去的，不发 update；
    // 滚动容器自己的大小也不变。所以认「改了文档的事务」，再看正文本身的高度变化——
    // 否则换到短笔记时还挂着上一篇的标签（点了没反应），换到长笔记时一张都不出来。
    const onTransaction = ({ transaction }: { transaction: { docChanged: boolean } }) => {
      if (transaction.docChanged) later();
    };
    editor.on("update", later);
    editor.on("transaction", onTransaction);
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(later);
    if (scrollRef.current) observer?.observe(scrollRef.current);
    if (!editor.isDestroyed) observer?.observe(editor.view.dom);
    return () => {
      window.clearTimeout(timer);
      editor.off("update", later);
      editor.off("transaction", onTransaction);
      observer?.disconnect();
    };
  }, [collect, editor, scrollRef]);

  useEffect(() => {
    const scroller = scrollRef.current;
    if (!scroller) return;
    track();
    scroller.addEventListener("scroll", track, { passive: true });
    return () => scroller.removeEventListener("scroll", track);
  }, [scrollRef, track]);

  if (sections.length === 0) return null;
  // 标签多时变矮，一排总能放进可视区；每张能写几个字跟着高度走。笔记一直铺到屏幕底边时
  // （手机），最下面一张要让开底部指示条 / 手势条。
  const available = visibleHeight(scrollRef.current) - 40;
  const tabHeight = Math.max(18, Math.min(64, Math.floor(available / sections.length) - 3));
  const chars = Math.max(1, Math.min(4, Math.floor((tabHeight - 10) / 11.5)));
  return (
    <nav className="ca-note-tabs" aria-label={t("notes.tabs")}>
      <div className="ca-note-tabs-rail" data-style={tabStyle} style={{ "--tab-h": `${tabHeight}px` } as React.CSSProperties}>
        {sections.map((section, i) => {
          return (
            <button
              key={`${i}-${section.text}`}
              type="button"
              className="ca-note-tab"
              // 硬卡纸的纸纹是渐变画的，属于固定几处实物质感之一。
              data-allow-gradient=""
              aria-current={i === active ? "location" : undefined}
              title={section.text}
              // 彩色样式用：每张一个标签色，按顺序循环。单色样式里这两个变量不用。
              style={
                {
                  "--tab-bg": `var(--tag-${COURSE_COLORS[i % COURSE_COLORS.length]}-bg)`,
                  "--tab-ink": `var(--tag-${COURSE_COLORS[i % COURSE_COLORS.length]}-text)`,
                  // 每张纸签歪得不一样，像手贴的：-0.8° 到 0.8° 之间，按序号固定。
                  "--tilt": `${(((i * 37) % 9) - 4) * 0.2}deg`,
                } as React.CSSProperties
              }
              // 签上只露一两个字，读屏要念完整小节名。
              aria-label={section.text}
              onClick={() =>
                section.el.scrollIntoView({
                  behavior: prefersReducedMotion() ? "auto" : "smooth",
                  block: "start",
                })
              }
            >
              {/[\u3400-\u9fff]/.test(section.text) ? (
                // 中文：一个字一行直立排，不靠竖排排版（各平台的竖排字体度量不一致，会叠字）。
                <span className="stack">
                  {Array.from(section.text)
                    .filter((char) => char.trim())
                    .slice(0, chars)
                    .map((char, k) => (
                      <i key={k}>{char}</i>
                    ))}
                </span>
              ) : (
                <span className="turn">{section.text.slice(0, chars * 2)}</span>
              )}
            </button>
          );
        })}
      </div>
    </nav>
  );
}

/** 滚动区在屏幕上露出来、又不压着底部安全区的那一段高度。 */
function visibleHeight(scroller: HTMLElement | null): number {
  if (!scroller) return 600;
  const rect = scroller.getBoundingClientRect();
  const screenBottom = window.innerHeight - measureSafeInsets().bottom;
  const overlap = Math.max(0, rect.bottom - screenBottom);
  return Math.max(0, scroller.clientHeight - overlap);
}
