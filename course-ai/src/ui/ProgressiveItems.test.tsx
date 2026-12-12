import { act, render, screen } from "@testing-library/react";
import { useLayoutEffect } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ProgressiveItems } from "./ProgressiveItems";
import { firstScreenCount, firstScreenGridCount } from "@/lib/useProgressiveCount";
import { mainWidth, observeMainWidth } from "@/lib/mainWidth";
import { transitionToLibrary } from "@/lib/viewTransition";

const items = Array.from({ length: 100 }, (_, index) => `第 ${index + 1} 讲`);

function List({
  values = items,
  resetKey,
  anchor,
  withSlots = false,
  onRender,
}: {
  values?: string[];
  resetKey?: string;
  anchor?: number;
  withSlots?: boolean;
  onRender: (value: string) => void;
}) {
  return (
    <ul>
      <ProgressiveItems
        items={values}
        initial={10}
        step={30}
        resetKey={resetKey}
        anchor={anchor}
        placeholder={withSlots ? (value) => <li key={value} data-slot="" aria-hidden="true" /> : undefined}
        render={(value) => {
          onRender(value);
          return <li key={value}>{value}</li>;
        }}
      />
    </ul>
  );
}

const slotCount = (container: HTMLElement) => container.querySelectorAll("[data-slot]").length;

/** 让分批的定时器和 transition 渲染都跑完。 */
async function flushBatches() {
  for (let i = 0; i < 10; i++) {
    await act(async () => {
      vi.runOnlyPendingTimers();
    });
  }
}

describe("ProgressiveItems", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("先挂首屏的几项，其余分批补齐，补的时候不重渲染已经挂上的", async () => {
    const onRender = vi.fn();
    render(<List onRender={onRender} />);
    expect(screen.getAllByRole("listitem")).toHaveLength(10);
    expect(screen.queryByText("第 11 讲")).toBeNull();

    await flushBatches();
    expect(screen.getAllByRole("listitem")).toHaveLength(100);
    expect(screen.getByText("第 100 讲")).toBeInTheDocument();
    // 每一项只渲染过一次：补一批只算新来的那几项。
    expect(onRender).toHaveBeenCalledTimes(100);
  });

  it("项数不多时一次渲染完，不再排定时器", () => {
    const onRender = vi.fn();
    render(<List values={items.slice(0, 5)} onRender={onRender} />);
    expect(screen.getAllByRole("listitem")).toHaveLength(5);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("父组件重渲染时按新的列表重来；换 resetKey 从首屏数量重新开始", async () => {
    const onRender = vi.fn();
    const { rerender } = render(<List resetKey="a" onRender={onRender} />);
    await flushBatches();
    expect(screen.getAllByRole("listitem")).toHaveLength(100);

    // 同一个 key、列表换了：已挂上的照样都在（数量只增不减），内容按新列表。
    const renamed = items.map((value) => `${value}（改）`);
    rerender(<List values={renamed} resetKey="a" onRender={onRender} />);
    expect(screen.getAllByRole("listitem")).toHaveLength(100);
    expect(screen.getByText("第 1 讲（改）")).toBeInTheDocument();

    // 换一层（新 key）：先只挂首屏，再分批补齐。
    rerender(<List values={items} resetKey="b" onRender={onRender} />);
    expect(screen.getAllByRole("listitem")).toHaveLength(10);
    await flushBatches();
    expect(screen.getAllByRole("listitem")).toHaveLength(100);
  });
});

describe("ProgressiveItems 占位格与锚点", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("没挂上的先占空格：一开始就是全长，补齐后空格都换成真的", async () => {
    const onRender = vi.fn();
    const { container } = render(<List withSlots onRender={onRender} />);
    expect(screen.getAllByRole("listitem")).toHaveLength(10);
    expect(slotCount(container)).toBe(90);
    // 占位格排在自己的位置上：第 10 项之后紧跟的是第 11 项的格子。
    expect(container.querySelectorAll("li")).toHaveLength(100);

    await flushBatches();
    expect(slotCount(container)).toBe(0);
    expect(screen.getAllByRole("listitem")).toHaveLength(100);
    expect(onRender).toHaveBeenCalledTimes(100);
  });

  it("没有锚点时首屏那一批也晚一步：第一次提交只有空格，紧接着走 transition 挂上首屏", () => {
    const commits: number[] = [];
    function Probe() {
      useLayoutEffect(() => {
        commits.push(document.querySelectorAll("li:not([data-slot])").length);
      });
      return null;
    }
    const onRender = vi.fn();
    function Page({ anchor }: { anchor?: number }) {
      return (
        <>
          <List withSlots anchor={anchor} onRender={onRender} />
          <Probe />
        </>
      );
    }
    const { unmount } = render(<Page />);
    // 渲染完（act 会把 transition 一起跑掉）是首屏 10 项；但第一次提交时一张都没有。
    expect(screen.getAllByRole("listitem")).toHaveLength(10);
    expect(commits[0]).toBe(0);
    unmount();
    // 从视频回来（锚点在首屏里）照旧第一次提交就有：收缩动画要对得上那张卡。
    commits.length = 0;
    render(<Page anchor={3} />);
    expect(commits[0]).toBe(10);
  });

  it("锚点不在首屏：先只挂它前后各约半屏，首屏那几张也先占格", async () => {
    const onRender = vi.fn();
    const { container } = render(<List withSlots anchor={80} onRender={onRender} />);
    const shown = screen.getAllByRole("listitem").map((item) => item.textContent);
    expect(shown).toContain("第 81 讲");
    expect(shown).not.toContain("第 1 讲");
    // initial 10 → 前后各 8 项：第 73～89 讲。
    expect(shown).toEqual(Array.from({ length: 17 }, (_, k) => `第 ${73 + k} 讲`));
    // 锚点那一项在列表里的位置不变（前面有 74 个格子撑着）。
    expect([...container.querySelectorAll("li")].indexOf(screen.getByText("第 81 讲"))).toBe(80);

    await flushBatches();
    expect(slotCount(container)).toBe(0);
    expect(onRender).toHaveBeenCalledTimes(100);
  });

  it("锚点在首屏里、或者没有占位格时，照常从头挂", () => {
    const onRender = vi.fn();
    const { unmount } = render(<List withSlots anchor={3} onRender={onRender} />);
    expect(screen.getAllByRole("listitem").map((item) => item.textContent)).toEqual(
      items.slice(0, 10),
    );
    unmount();
    render(<List anchor={80} onRender={onRender} />);
    expect(screen.getAllByRole("listitem").map((item) => item.textContent)).toEqual(items.slice(0, 10));
  });
});

describe("ProgressiveItems 遇上课程库 ⇄ 视频的过渡", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
    // @ts-expect-error 测试里临时挂上的 API
    delete document.startViewTransition;
    document.body.innerHTML = "";
  });

  it("过渡正在播时先不补（每补一批整个网格重排，收缩动画会一顿一顿的），播完再补齐", async () => {
    const stage = document.createElement("div");
    stage.dataset.vtStage = "";
    document.body.append(stage);
    let finish!: () => void;
    // @ts-expect-error 测试替身
    document.startViewTransition = () => ({ finished: new Promise<void>((resolve) => (finish = resolve)) });
    transitionToLibrary(null, vi.fn());

    const onRender = vi.fn();
    render(<List withSlots onRender={onRender} />);
    // 只往前拨一点：兜底收尾的计时（几秒）不能被一起触发。
    for (let i = 0; i < 5; i++) {
      await act(async () => {
        vi.advanceTimersByTime(20);
      });
    }
    expect(screen.getAllByRole("listitem")).toHaveLength(10);

    finish();
    await flushBatches();
    expect(screen.getAllByRole("listitem")).toHaveLength(100);
  });
});

describe("firstScreenCount", () => {
  it("扣掉侧栏和页头后按列宽 × 行高估，窄屏至少给够最少列数", () => {
    vi.stubGlobal("innerWidth", 1440);
    vi.stubGlobal("innerHeight", 900);
    expect(firstScreenCount(260, 200, 2)).toBe(16);
    expect(firstScreenCount(Number.POSITIVE_INFINITY, 48)).toBe(16);
    vi.stubGlobal("innerWidth", 390);
    vi.stubGlobal("innerHeight", 844);
    expect(firstScreenCount(260, 200, 2)).toBe(8);
    vi.unstubAllGlobals();
  });
});

describe("firstScreenGridCount", () => {
  const comfortable = { minColumnWidth: 240, gap: 20, bodyHeight: 70, minColumns: 2 };
  // 课程页有「继续学习」时调用方给的网格顶：页头最矮 112 + 继续卡 92。
  const top = 204;
  function measureMain(width: number) {
    class FakeResizeObserver {
      constructor(private readonly callback: ResizeObserverCallback) {}
      observe() {
        const entry = { borderBoxSize: [{ inlineSize: width }], contentRect: { width } };
        this.callback([entry as unknown as ResizeObserverEntry], this as unknown as ResizeObserver);
      }
      disconnect() {}
    }
    vi.stubGlobal("ResizeObserver", FakeResizeObserver);
    return observeMainWidth(document.createElement("main"));
  }
  function at(width: number, height: number, main: number) {
    vi.stubGlobal("innerWidth", width);
    vi.stubGlobal("innerHeight", height);
    const stop = measureMain(main);
    const count = firstScreenGridCount(comfortable, top);
    stop();
    return count;
  }

  it("按主区宽和卡片比例算：不少于看得见的张数，也不像按固定行高那样多挂好几排", () => {
    // 实测看得见：1440×900 12 张（4 列 × 3 排）、1280×800 9 张、1920×1080 24 张、1024×768 4 张。
    expect(at(1440, 900, 1184)).toBe(12);
    expect(at(1280, 800, 1024)).toBe(9);
    expect(at(1920, 1080, 1664)).toBe(24);
    expect(at(1024, 768, 768)).toBe(6);
    // 侧栏收起、主区变宽：5 列，卡片变矮，多一排。
    expect(at(1440, 900, 1376)).toBe(20);
    vi.unstubAllGlobals();
  });

  it("主区还没量到时按窗口宽扣侧栏估；停止观察后清掉", () => {
    vi.stubGlobal("innerWidth", 1440);
    vi.stubGlobal("innerHeight", 900);
    expect(mainWidth()).toBeNull();
    expect(firstScreenGridCount(comfortable, top)).toBe(12);
    const stop = measureMain(900);
    expect(mainWidth()).toBe(900);
    stop();
    expect(mainWidth()).toBeNull();
    vi.unstubAllGlobals();
  });
});

