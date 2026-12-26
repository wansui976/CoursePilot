import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { edgeFade } from "./edgeFade";

let resized: () => void = () => {};
const observed: Element[] = [];

class FakeResizeObserver {
  constructor(callback: () => void) {
    resized = callback;
  }
  observe(el: Element) {
    observed.push(el);
  }
  unobserve() {}
  disconnect() {
    observed.length = 0;
  }
}

function row(scrollWidth: number, clientWidth: number) {
  const el = document.createElement("div");
  el.append(document.createElement("button"), document.createElement("button"));
  Object.defineProperty(el, "scrollWidth", { configurable: true, value: scrollWidth });
  Object.defineProperty(el, "clientWidth", { configurable: true, value: clientWidth });
  return el;
}

function scrollTo(el: HTMLElement, left: number) {
  el.scrollLeft = left;
  el.dispatchEvent(new Event("scroll"));
}

describe("edgeFade", () => {
  beforeEach(() => vi.stubGlobal("ResizeObserver", FakeResizeObserver));
  afterEach(() => vi.unstubAllGlobals());

  it("哪边还有就淡哪边", () => {
    const el = row(500, 300);
    const stop = edgeFade(el);
    resized();
    expect(el.dataset.fade).toBe("end");
    scrollTo(el, 80);
    expect(el.dataset.fade).toBe("both");
    scrollTo(el, 200);
    expect(el.dataset.fade).toBe("start");
    stop?.();
    scrollTo(el, 0);
    expect(el.dataset.fade).toBe("start");
  });

  it("放得下就不淡", () => {
    const el = row(301, 300);
    edgeFade(el);
    resized();
    expect(el.dataset.fade).toBeUndefined();
  });

  it("里面多出来的按钮也看着", async () => {
    const el = row(300, 300);
    edgeFade(el);
    const added = document.createElement("button");
    el.append(added);
    await Promise.resolve();
    expect(observed).toContain(added);
  });
});
