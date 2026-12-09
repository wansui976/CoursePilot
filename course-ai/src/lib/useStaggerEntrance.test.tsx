import { render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { STAGGER_COUNT, STAGGER_STEP_MS, markEntrance, useStaggerEntrance } from "./useStaggerEntrance";

function marked(container: Element) {
  return [...container.children]
    .filter((child) => child.hasAttribute("data-ca-enter"))
    .map((child) => [child.textContent, (child as HTMLElement).style.getPropertyValue("--ca-enter-delay")]);
}

describe("markEntrance", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
    document.body.innerHTML = "";
  });

  it("前 16 个按位置每个晚 28ms；列表表头占位但不播；播完摘掉", () => {
    const list = document.createElement("div");
    list.innerHTML = `<div class="ca-list-head">表头</div>${Array.from({ length: 20 }, (_, i) => `<div>${i + 1}</div>`).join("")}`;
    document.body.append(list);
    markEntrance(list);
    const shown = marked(list);
    // 表头占了第 1 个位置：第 1 行晚 28ms，一共 15 行。
    expect(shown).toHaveLength(STAGGER_COUNT - 1);
    expect(shown[0]).toEqual(["1", `${STAGGER_STEP_MS}ms`]);
    expect(shown[shown.length - 1]).toEqual(["15", `${(STAGGER_COUNT - 1) * STAGGER_STEP_MS}ms`]);

    vi.advanceTimersByTime(2000);
    expect(marked(list)).toEqual([]);
    expect(list.children[1].getAttribute("style")).toBeFalsy();
  });

  it("开始后不久才插到前几位的（文件夹晚一步到）也播；本来就在、挪进前几位的和过了窗口才插的不播", async () => {
    const grid = document.createElement("div");
    grid.innerHTML = Array.from({ length: 20 }, (_, i) => `<div>v${i + 1}</div>`).join("");
    document.body.append(grid);
    markEntrance(grid);
    const folder = document.createElement("div");
    folder.textContent = "文件夹";
    grid.prepend(folder);
    // 前面删两张：v17 挪到第 16 位，但它不是新来的。
    grid.children[1].remove();
    grid.children[1].remove();
    await Promise.resolve();
    expect(folder.hasAttribute("data-ca-enter")).toBe(true);
    expect(folder.style.getPropertyValue("--ca-enter-delay")).toBe("0ms");
    // 已经在播的不改延迟（改了会倒回去闪一下）：v3 照旧晚两格。
    expect(grid.children[1].textContent).toBe("v3");
    expect((grid.children[1] as HTMLElement).style.getPropertyValue("--ca-enter-delay")).toBe(`${2 * STAGGER_STEP_MS}ms`);
    expect(grid.children[STAGGER_COUNT - 1].textContent).toBe("v17");
    expect(grid.children[STAGGER_COUNT - 1].hasAttribute("data-ca-enter")).toBe(false);

    vi.advanceTimersByTime(500);
    const later = document.createElement("div");
    grid.prepend(later);
    await Promise.resolve();
    expect(later.hasAttribute("data-ca-enter")).toBe(false);
    vi.advanceTimersByTime(1500);
    expect(marked(grid)).toEqual([]);
  });

  it("撤销函数马上摘掉标记", () => {
    const grid = document.createElement("div");
    grid.innerHTML = "<div>a</div><div>b</div>";
    const undo = markEntrance(grid);
    expect(marked(grid)).toEqual([
      ["a", "0ms"],
      ["b", `${STAGGER_STEP_MS}ms`],
    ]);
    undo();
    expect(marked(grid)).toEqual([]);
  });
});

function Grid({ entranceKey, items }: { entranceKey: string; items: string[] }) {
  const ref = useStaggerEntrance<HTMLDivElement>(entranceKey);
  return (
    <div ref={ref} data-testid="grid">
      {items.map((item) => (
        <div key={item}>{item}</div>
      ))}
    </div>
  );
}

describe("useStaggerEntrance", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("容器挂上时入场；同一个 key 重渲染、增删卡片都不重播；换 key（换课程 / 文件夹）再入场", () => {
    const { getByTestId, rerender } = render(<Grid entranceKey="a" items={["1", "2"]} />);
    const grid = getByTestId("grid");
    expect(marked(grid).map(([text]) => text)).toEqual(["1", "2"]);
    vi.advanceTimersByTime(2000);
    expect(marked(grid)).toEqual([]);

    rerender(<Grid entranceKey="a" items={["0", "1", "2"]} />);
    expect(marked(grid)).toEqual([]);

    rerender(<Grid entranceKey="b" items={["x", "y"]} />);
    expect(marked(grid).map(([text]) => text)).toEqual(["x", "y"]);
  });
});
