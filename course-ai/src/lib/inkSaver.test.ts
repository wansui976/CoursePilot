import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { InkStroke, SlideInkChange, SlideInkPage } from "@/lib/ipc";
import { InkSaver } from "./inkSaver";

const stroke = (id: string): InkStroke => ({ id, tool: "pen", color: "red", size: 2, pts: [1, 1, 128] });
const page = (id: string, ...ids: string[]): SlideInkPage => ({
  id,
  video_id: "v1",
  anchor: "slide",
  at_ms: 1_000,
  frame_hash: "",
  strokes: ids.map(stroke),
});
const ids = (pages: SlideInkPage[]) => pages.map((one) => one.strokes.map((item) => item.id));

describe("InkSaver", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("停笔以后存一次，只交多了的和擦掉的", async () => {
    const save = vi.fn().mockResolvedValue(undefined);
    const saver = new InkSaver(save);
    saver.schedule(page("p", "a", "b"), page("p", "a", "b", "c"));
    await vi.advanceTimersByTimeAsync(400);
    saver.schedule(page("p", "a", "b", "c"), page("p", "b", "c"));
    await vi.advanceTimersByTimeAsync(400);
    expect(save).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(300);
    const { strokes: _, ...place } = page("p");
    expect(save.mock.calls).toEqual([[{ ...place, added: [stroke("c")], erased: ["a"] }]]);
  });

  it("正在存的时候又写了，存完接着存后来的", async () => {
    let finish!: () => void;
    const save = vi
      .fn()
      .mockImplementationOnce(() => new Promise<void>((resolve) => (finish = resolve)))
      .mockResolvedValue(undefined);
    const saver = new InkSaver(save);
    saver.schedule(undefined, page("p", "a"));
    const first = saver.flush();
    saver.schedule(page("p", "a"), page("p", "a", "b"));
    const second = saver.flush();
    finish();
    await Promise.all([first, second]);
    const added = save.mock.calls.map(([change]) => (change as SlideInkChange).added.map((item) => item.id));
    expect(added).toEqual([["a"], ["b"]]);
  });

  it("存失败的留着：和后来写的并在一起，重试存得进去就清掉报错", async () => {
    let fail!: (error: Error) => void;
    const save = vi
      .fn()
      .mockImplementationOnce(() => new Promise<void>((_, reject) => (fail = reject)))
      .mockResolvedValue(undefined);
    const onError = vi.fn();
    const saver = new InkSaver(save, onError);
    saver.schedule(page("p", "x"), page("p", "x", "a", "b"));
    const first = saver.flush();
    // 没存完的时候：又写了一笔，擦了一笔刚写的、一笔早就有的。
    saver.schedule(page("p", "x", "a", "b"), page("p", "b", "c"));
    fail(new Error("disk full"));
    await first;
    expect(onError).toHaveBeenLastCalledWith(expect.any(Error));
    await saver.flush();
    expect(onError).toHaveBeenLastCalledWith(null);
    const last = save.mock.calls[1][0] as SlideInkChange;
    expect(last.added.map((item) => item.id)).toEqual(["b", "c"]);
    expect(last.erased.sort()).toEqual(["a", "x"]);
  });

  it("重读时：别的设备写的在，自己还没存进去的也在", async () => {
    const saver = new InkSaver(vi.fn().mockRejectedValue(new Error("disk full")));
    saver.schedule(page("p", "a"), page("p", "b"));
    saver.schedule(undefined, page("q", "c"));
    await saver.flush();
    const read = await saver.read("v1", async () => [page("p", "a", "theirs")]);
    expect(ids(read)).toEqual([["b", "theirs"], ["c"]]);
    expect(await saver.read("v2", async () => [])).toEqual([]);
  });

  it("读到一半时存进去的那笔也补上，读出来的可能还没有它", async () => {
    let answer!: (pages: SlideInkPage[]) => void;
    const saver = new InkSaver(vi.fn().mockResolvedValue(undefined));
    const reading = saver.read("v1", () => new Promise((resolve) => (answer = resolve)));
    saver.schedule(page("p", "a"), page("p", "a", "b"));
    await saver.flush();
    answer([page("p", "a")]);
    expect(ids(await reading)).toEqual([["a", "b"]]);
  });
});
