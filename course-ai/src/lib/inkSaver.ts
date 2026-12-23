import { create } from "zustand";
import { ipc, type SlideInkChange, type SlideInkPage } from "@/lib/ipc";
import { applyInkChange, inkChange, mergeInkChanges } from "@/lib/ink";

/** 写完停这么久再存：一笔接一笔写的时候不用每笔都存一次。 */
const SAVE_DELAY_MS = 600;

type SaveChange = (change: SlideInkChange) => Promise<void>;

/**
 * 手写批注的存盘队列。和界面分开：大图关掉、换了视频，没存完的照样存完。
 *
 * 每页攒一份「多了哪几笔、擦了哪几笔」，不交整页：别的设备写的笔画可能已经同步进库、
 * 界面还没读到，整页一盖就把它们擦了。存失败的留在队列里，界面上给「重试」，再写一笔也会再试。
 */
export class InkSaver {
  private readonly pending = new Map<string, SlideInkChange>();
  private saving: SlideInkChange | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private running: Promise<void> | null = null;
  /** 正在读库的那几次：读的当口存进去的改动记在这里，读出来的可能还没有它们。 */
  private readonly readers = new Set<SlideInkChange[]>();

  constructor(
    private readonly save: SaveChange,
    private readonly onError: (error: unknown | null) => void = () => {},
  ) {}

  schedule(before: SlideInkPage | undefined, after: SlideInkPage) {
    const change = inkChange(before, after);
    const waiting = this.pending.get(after.id);
    this.pending.set(after.id, waiting ? mergeInkChanges(waiting, change) : change);
    if (this.timer != null) clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.flush(), SAVE_DELAY_MS);
  }

  /** 马上存；正在存就等它，存的时候又写的也一并存完。不抛错，失败走 `onError`。 */
  flush(): Promise<void> {
    if (this.timer != null) clearTimeout(this.timer);
    this.timer = null;
    this.running ??= this.drain().finally(() => {
      this.running = null;
    });
    return this.running;
  }

  /** 读一讲的笔迹，补上还没存进库的改动。 */
  async read(videoId: string, list: () => Promise<SlideInkPage[]>): Promise<SlideInkPage[]> {
    const saved: SlideInkChange[] = [];
    this.readers.add(saved);
    try {
      const pages = await list();
      const changes = [...saved, ...(this.saving ? [this.saving] : []), ...this.pending.values()];
      return changes.filter((change) => change.video_id === videoId).reduce(applyInkChange, pages);
    } finally {
      this.readers.delete(saved);
    }
  }

  private async drain() {
    while (this.pending.size > 0) {
      const [id, change] = this.pending.entries().next().value!;
      this.pending.delete(id);
      this.saving = change;
      try {
        await this.save(change);
        for (const saved of this.readers) saved.push(change);
      } catch (error) {
        // 存的时候又写了新的：接在没存上的这份后面，一笔都不丢。
        const newer = this.pending.get(id);
        this.pending.set(id, newer ? mergeInkChanges(change, newer) : change);
        this.onError(error);
        return;
      } finally {
        this.saving = null;
      }
    }
    this.onError(null);
  }
}

/** 最近一次没存上的原因；存上了就清掉。 */
export const useInkSaveError = create<{ error: unknown | null }>(() => ({ error: null }));

export const inkSaver = new InkSaver(
  (change) => ipc.slideInk.save(change),
  (error) => useInkSaveError.setState({ error }),
);
