import { useCallback, useEffect, useRef } from "react";
import { readableSentences, sentenceAt, type ReadSentence } from "@/lib/readAloud";
import { scrollParent } from "@/lib/scrollParent";
import { speechLang, useSpeech, voicesFor } from "@/lib/speech";
import { usePlayer } from "@/stores/player";

/** 正在念的那句：主题色淡底（和文稿里正在播放的那句同一写法），CSS 自定义高亮，不改笔记。 */
const HIGHLIGHT = "ca-read-aloud";

/** 只用到编辑器的这几样：根节点、内容变了的通知。 */
export interface ReadableEditor {
  isDestroyed: boolean;
  view: { dom: Element };
  on(event: "update", handler: () => void): unknown;
  off(event: "update", handler: () => void): unknown;
}

type HighlightRegistry = { set(name: string, value: unknown): void; delete(name: string): void };

function highlights(): { registry: HighlightRegistry; Highlight: new (...ranges: Range[]) => unknown } | null {
  const registry = (globalThis as { CSS?: { highlights?: HighlightRegistry } }).CSS?.highlights;
  const Highlight = (globalThis as { Highlight?: new (...ranges: Range[]) => unknown }).Highlight;
  return registry && Highlight ? { registry, Highlight } : null;
}

/** 念到的那句不在眼前（或贴着上下边）就滚到滚动区上三分之一处。 */
function bringIntoView(range: Range) {
  if (typeof range.getBoundingClientRect !== "function") return;
  const rect = range.getBoundingClientRect();
  if (!rect.height) return;
  const scroller = scrollParent(range.startContainer.parentElement);
  const box =
    scroller instanceof Element
      ? scroller.getBoundingClientRect()
      : { top: 0, bottom: window.innerHeight, height: window.innerHeight };
  const margin = 48;
  if (rect.top >= box.top + margin && rect.bottom <= box.bottom - margin) return;
  const reduce = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
  scroller.scrollBy({ top: rect.top - box.top - box.height / 3, behavior: reduce ? "auto" : "smooth" });
}

/**
 * 用系统语音念这篇笔记（借鉴 Readest：念到哪句标到哪句）。光标在正文里就从光标那句念起；
 * 念的时候点哪句从哪句念；改了笔记、视频开始放、离开都停。开始念时先把视频停下。
 */
export function useReadAloud(editor: ReadableEditor | null) {
  const { index, speaking, speak, stop } = useSpeech();
  const sentences = useRef<ReadSentence[]>([]);

  const readFrom = useCallback(
    (at: number) => {
      const list = sentences.current;
      const lang = speechLang(list.map((sentence) => sentence.text).join(""));
      const voice = voicesFor(window.speechSynthesis?.getVoices() ?? [], lang)[0] ?? null;
      speak(
        list.map((sentence) => ({ text: sentence.text, voice })),
        lang,
        at,
      );
    },
    [speak],
  );

  const start = useCallback(() => {
    if (!editor || editor.isDestroyed) return;
    const root = editor.view.dom;
    const list = readableSentences(root);
    if (list.length === 0) return;
    sentences.current = list;
    const selection = root.ownerDocument.getSelection();
    const anchor = selection?.anchorNode;
    const at = anchor && root.contains(anchor) ? sentenceAt(list, anchor, selection.anchorOffset) : 0;
    usePlayer.getState().requestPause();
    readFrom(Math.max(0, at));
  }, [editor, readFrom]);

  useEffect(() => {
    const api = highlights();
    if (index === null) {
      api?.registry.delete(HIGHLIGHT);
      return;
    }
    const range = sentences.current[index]?.range;
    if (!range) return;
    api?.registry.set(HIGHLIGHT, new api.Highlight(range));
    bringIntoView(range);
  }, [index]);

  useEffect(() => () => highlights()?.registry.delete(HIGHLIGHT), []);

  useEffect(() => {
    if (!speaking || !editor || editor.isDestroyed) return;
    const root = editor.view.dom;
    const onEdit = () => stop();
    const onPlay = (event: Event) => {
      if (event.target instanceof HTMLMediaElement) stop();
    };
    const onClick = () => {
      const selection = root.ownerDocument.getSelection();
      if (!selection?.anchorNode || !selection.isCollapsed) return;
      const at = sentenceAt(sentences.current, selection.anchorNode, selection.anchorOffset);
      if (at >= 0) readFrom(at);
    };
    editor.on("update", onEdit);
    document.addEventListener("play", onPlay, true);
    root.addEventListener("click", onClick);
    return () => {
      editor.off("update", onEdit);
      document.removeEventListener("play", onPlay, true);
      root.removeEventListener("click", onClick);
    };
  }, [speaking, editor, stop, readFrom]);

  return { speaking, start, stop };
}
