import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { revealInScroller } from "./revealInScroller";

/** 让元素报一个可改的位置（jsdom 不排版，getBoundingClientRect 全是 0）。 */
function placed(element: HTMLElement, rect: { top: number; height: number }) {
  const state = { ...rect };
  element.getBoundingClientRect = () =>
    ({ top: state.top, bottom: state.top + state.height, height: state.height, left: 0, right: 100, width: 100, x: 0, y: state.top, toJSON: () => ({}) }) as DOMRect;
  return state;
}

let resize: (() => void) | null = null;

describe("revealInScroller", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    resize = null;
    vi.stubGlobal(
      "ResizeObserver",
      class {
        constructor(callback: () => void) {
          resize = callback;
        }
        observe() {}
        disconnect() {
          resize = null;
        }
      },
    );
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  function setup(cardTop: number) {
    const scroller = document.createElement("div");
    const grid = document.createElement("div");
    grid.className = "ca-grid";
    const card = document.createElement("span");
    grid.append(card);
    scroller.append(grid);
    document.body.append(scroller);
    placed(scroller, { top: 100, height: 800 });
    const cardBox = placed(card, { top: cardTop, height: 200 });
    // scrollTop 改了，卡片跟着反方向移动。
    let scrollTop = 0;
    Object.defineProperty(scroller, "scrollTop", {
      get: () => scrollTop,
      set: (value: number) => {
        cardBox.top -= value - scrollTop;
        scrollTop = value;
      },
    });
    return { scroller, card, cardBox };
  }

  it("整个在视野里就不动", () => {
    const { scroller, card } = setup(300);
    revealInScroller(scroller, card);
    expect(scroller.scrollTop).toBe(0);
  });

  it("在视野外：滚到视野中间，之后网格变了尺寸就拉回原处", () => {
    const { scroller, card, cardBox } = setup(5000);
    revealInScroller(scroller, card);
    // 视野 100～900，卡高 200：中间是 top = 400。
    expect(cardBox.top).toBe(400);
    cardBox.top += 240; // 前面换上真卡片 / 列数变了，卡片被挤下去一行
    resize?.();
    expect(cardBox.top).toBe(400);
  });

  it("用户一滚就不再钉，过了时限也不再钉", () => {
    const { scroller, card, cardBox } = setup(5000);
    revealInScroller(scroller, card);
    scroller.dispatchEvent(new Event("wheel"));
    expect(resize).toBeNull();

    const again = setup(5000);
    revealInScroller(again.scroller, again.card, 1500);
    vi.advanceTimersByTime(1600);
    expect(resize).toBeNull();
    expect(cardBox.top).toBe(400);
  });
});
