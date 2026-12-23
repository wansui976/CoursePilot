import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SlideInkPage } from "@/lib/ipc";
import { InkSaver } from "./inkSaver";

function page(id: string, note: number): SlideInkPage {
  return { id, video_id: "v1", anchor: "slide", at_ms: note, frame_hash: "", strokes: [] };
}

describe("InkSaver", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("停笔以后存一次，只存最新那份", async () => {
    const save = vi.fn().mockResolvedValue(undefined);
    const saver = new InkSaver(save);
    saver.schedule(page("a", 1));
    await vi.advanceTimersByTimeAsync(400);
    saver.schedule(page("a", 2));
    await vi.advanceTimersByTimeAsync(400);
    expect(save).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(300);
    expect(save.mock.calls).toEqual([[page("a", 2)]]);
  });

  it("正在存的时候又写了，存完接着存新的那份", async () => {
    let finish!: () => void;
    const save = vi
      .fn()
      .mockImplementationOnce(() => new Promise<void>((resolve) => (finish = resolve)))
      .mockResolvedValue(undefined);
    const saver = new InkSaver(save);
    saver.schedule(page("a", 1));
    const first = saver.flush();
    saver.schedule(page("a", 2));
    const second = saver.flush();
    finish();
    await Promise.all([first, second]);
    expect(save.mock.calls.map(([one]) => one.at_ms)).toEqual([1, 2]);
  });

  it("存失败的留着：重读时补上，重试存得进去就清掉报错", async () => {
    const save = vi.fn().mockRejectedValueOnce(new Error("disk full")).mockResolvedValue(undefined);
    const onError = vi.fn();
    const saver = new InkSaver(save, onError);
    saver.schedule(page("a", 5));
    await saver.flush();
    expect(onError).toHaveBeenLastCalledWith(expect.any(Error));
    expect(saver.withPending("v1", [page("a", 1), page("b", 9)])).toEqual([page("a", 5), page("b", 9)]);
    expect(saver.withPending("v2", [])).toEqual([]);
    await saver.flush();
    expect(onError).toHaveBeenLastCalledWith(null);
    expect(saver.withPending("v1", [page("b", 9)])).toEqual([page("b", 9)]);
  });
});
