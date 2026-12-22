import { create } from "zustand";
import { ipc, type SlideInkPage } from "@/lib/ipc";

/** 写完停这么久再存：一笔接一笔写的时候不用每笔都存一次整页。 */
const SAVE_DELAY_MS = 600;

type SavePage = (page: SlideInkPage) => Promise<void>;

/**
 * 手写批注的存盘队列。和界面分开：大图关掉、换了视频，没存完的照样存完。
 * 每页只留最新一份；存失败的留在队列里，界面上给「重试」，再写一笔也会再试。
 */
export class InkSaver {
  private readonly pending = new Map<string, SlideInkPage>();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private running: Promise<void> | null = null;

  constructor(
    private readonly save: SavePage,
    private readonly onError: (error: unknown | null) => void = () => {},
  ) {}

  schedule(page: SlideInkPage) {
    this.pending.set(page.id, page);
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

  /** 从库里读出来的几页，换上还没存进去的那几页。 */
  withPending(videoId: string, pages: SlideInkPage[]): SlideInkPage[] {
    const mine = [...this.pending.values()].filter((page) => page.video_id === videoId);
    if (mine.length === 0) return pages;
    const ids = new Set(mine.map((page) => page.id));
    return [...pages.filter((page) => !ids.has(page.id)), ...mine].sort((a, b) => a.at_ms - b.at_ms);
  }

  private async drain() {
    while (this.pending.size > 0) {
      const [id, page] = this.pending.entries().next().value!;
      this.pending.delete(id);
      try {
        await this.save(page);
      } catch (error) {
        // 存的时候又写了新的，那份更新，不拿旧的盖回去。
        if (!this.pending.has(id)) this.pending.set(id, page);
        this.onError(error);
        return;
      }
    }
    this.onError(null);
  }
}

/** 最近一次没存上的原因；存上了就清掉。 */
export const useInkSaveError = create<{ error: unknown | null }>(() => ({ error: null }));

export const inkSaver = new InkSaver(
  (page) => ipc.slideInk.save(page),
  (error) => useInkSaveError.setState({ error }),
);
