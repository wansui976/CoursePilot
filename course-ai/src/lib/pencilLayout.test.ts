import { describe, expect, it } from "vitest";
import { findQuoteRange, stackTops } from "./pencilLayout";

function page(html: string) {
  const root = document.createElement("div");
  root.innerHTML = html;
  return root;
}

describe("pencil layout", () => {
  it("finds a quote across bold and plain text nodes", () => {
    const root = page("<p>学习率<strong>太大</strong>：在谷底两侧来回震荡</p>");
    const found = findQuoteRange(root, "太大：在谷底");
    expect(found?.range.toString()).toBe("太大：在谷底");
    expect(found?.exact).toBe(true);
    expect(findQuoteRange(root, "没有这句")).toBeNull();
  });

  it("模型照抄了 Markdown 记号和换行也锚得上", () => {
    const root = page("<ul><li><p><strong>太大</strong>：在谷底</p></li><li><p>两侧来回震荡</p></li></ul>");
    const found = findQuoteRange(root, "**太大**：在谷底\n两侧");
    expect(found?.range.toString()).toBe("太大：在谷底两侧");
  });

  it("同一段原文出现几次时按前后文认是哪一处", () => {
    const root = page("<p>学习率太大会发散。</p><p>批量太大会占满显存。</p>");
    const found = findQuoteRange(root, { quote: "太大", prefix: "发散。批量", suffix: "会占满显存。" });
    const range = found!.range;
    expect(range.startContainer.textContent).toBe("批量太大会占满显存。");
  });

  it("笔记改过了：贴在最像的那段旁边，标成不是原样", () => {
    const root = page("<p>前面一段。</p><p>学习率过大时参数会在谷底两侧来回地震荡，甚至发散。</p>");
    const found = findQuoteRange(root, {
      quote: "参数在谷底两侧来回震荡",
      prefix: "前面一段。学习率太大时",
      suffix: "，甚至发散。",
    });
    expect(found?.exact).toBe(false);
    expect(found?.range.toString()).toContain("谷底两侧来回");
  });

  it("pushes overlapping notes down", () => {
    expect(stackTops([10, 12, 100], [30, 30, 30])).toEqual([10, 48, 100]);
  });
});
