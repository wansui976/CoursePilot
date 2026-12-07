import { act, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ProgressiveItems } from "./ProgressiveItems";
import { firstScreenCount } from "@/lib/useProgressiveCount";

const items = Array.from({ length: 100 }, (_, index) => `第 ${index + 1} 讲`);

function List({
  values = items,
  resetKey,
  onRender,
}: {
  values?: string[];
  resetKey?: string;
  onRender: (value: string) => void;
}) {
  return (
    <ul>
      <ProgressiveItems
        items={values}
        initial={10}
        step={30}
        resetKey={resetKey}
        render={(value) => {
          onRender(value);
          return <li key={value}>{value}</li>;
        }}
      />
    </ul>
  );
}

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
