import { renderHook } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { useBottomBar } from "./useBottomBar";

const marked = () => document.body.hasAttribute("data-bottom-bar");

describe("useBottomBar", () => {
  it("摆着操作条时标在 body 上，收起、卸掉就去掉", () => {
    const { rerender, unmount } = renderHook(({ on }) => useBottomBar(on), { initialProps: { on: false } });
    expect(marked()).toBe(false);
    rerender({ on: true });
    expect(marked()).toBe(true);
    rerender({ on: false });
    expect(marked()).toBe(false);
    rerender({ on: true });
    unmount();
    expect(marked()).toBe(false);
  });

  it("两处都摆着时，收起一处还留着", () => {
    const first = renderHook(() => useBottomBar(true));
    const second = renderHook(() => useBottomBar(true));
    first.unmount();
    expect(marked()).toBe(true);
    second.unmount();
    expect(marked()).toBe(false);
  });
});
