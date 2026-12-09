import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { usePlayer } from "@/stores/player";
import { useReadAloud, type ReadableEditor } from "./useReadAloud";

interface FakeUtterance {
  text: string;
  onend?: () => void;
}

let spoken: FakeUtterance[] = [];
const cancel = vi.fn();

function fakeEditor(html: string) {
  const root = document.createElement("div");
  root.innerHTML = html;
  document.body.appendChild(root);
  const handlers = new Set<() => void>();
  const editor: ReadableEditor & { edit: () => void; root: HTMLElement } = {
    isDestroyed: false,
    view: { dom: root },
    on: (_event, handler) => handlers.add(handler),
    off: (_event, handler) => handlers.delete(handler),
    edit: () => handlers.forEach((handler) => handler()),
    root,
  };
  return editor;
}

describe("朗读笔记", () => {
  beforeEach(() => {
    spoken = [];
    cancel.mockReset();
    Object.defineProperty(window, "speechSynthesis", {
      configurable: true,
      value: {
        getVoices: () => [{ lang: "zh-CN", name: "婷婷", localService: true }],
        speak: (utterance: FakeUtterance) => spoken.push(utterance),
        cancel,
      },
    });
    vi.stubGlobal(
      "SpeechSynthesisUtterance",
      class {
        text: string;
        constructor(text: string) {
          this.text = text;
        }
      },
    );
    window.getSelection()?.removeAllRanges();
  });
  afterEach(() => {
    document.body.innerHTML = "";
    vi.unstubAllGlobals();
  });

  it("从头一句一句念，先把视频停下；改了笔记就停", () => {
    const editor = fakeEditor("<p>第一句。第二句。</p><p>第三句。</p>");
    const before = usePlayer.getState().pauseRequest;
    const { result } = renderHook(() => useReadAloud(editor));
    act(() => result.current.start());
    expect(usePlayer.getState().pauseRequest).toBe(before + 1);
    expect(spoken.map((u) => u.text)).toEqual(["第一句。"]);
    act(() => spoken[0].onend?.());
    expect(spoken.map((u) => u.text)).toEqual(["第一句。", "第二句。"]);
    expect(result.current.speaking).toBe(true);
    act(() => editor.edit());
    expect(result.current.speaking).toBe(false);
    expect(cancel).toHaveBeenCalled();
  });

  it("光标在正文里就从那句念起，念的时候点哪句从哪句念", () => {
    const editor = fakeEditor("<p>第一句。第二句。</p><p>第三句。</p>");
    const [first, second] = Array.from(editor.root.querySelectorAll("p"));
    window.getSelection()!.collapse(first.firstChild!, 5);
    const { result } = renderHook(() => useReadAloud(editor));
    act(() => result.current.start());
    expect(spoken.map((u) => u.text)).toEqual(["第二句。"]);
    act(() => {
      window.getSelection()!.collapse(second.firstChild!, 1);
      editor.root.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(spoken[spoken.length - 1]?.text).toBe("第三句。");
  });

  it("视频开始放就停", () => {
    const editor = fakeEditor("<p>第一句。</p>");
    const { result } = renderHook(() => useReadAloud(editor));
    act(() => result.current.start());
    expect(result.current.speaking).toBe(true);
    const video = document.createElement("video");
    document.body.appendChild(video);
    act(() => {
      video.dispatchEvent(new Event("play"));
    });
    expect(result.current.speaking).toBe(false);
  });
});
