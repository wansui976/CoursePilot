import "@testing-library/jest-dom/vitest";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import i18n from "@/i18n";
import { renderInlineMarkdown, renderMarkdown } from "./renderMarkdown";

function renderMd(md: string, onSeek = vi.fn()) {
  return render(<div data-testid="root">{renderMarkdown(md, onSeek)}</div>);
}

describe("renderMarkdown", () => {
  beforeEach(async () => {
    await i18n.changeLanguage("zh-CN");
  });

  it("renders fenced code blocks verbatim, without lists, timestamps or math inside", () => {
    const md = "看这段：\n\n```python\n- not a list\nprint('[12:34]', 2 * $x$)\n\n# not a heading\n```\n\n之后";
    const { container } = renderMd(md);
    const code = container.querySelector("pre > code")!;
    expect(code).toHaveAttribute("data-lang", "python");
    expect(code.textContent).toBe("- not a list\nprint('[12:34]', 2 * $x$)\n\n# not a heading");
    expect(container.querySelector("ul")).toBeNull();
    expect(container.querySelector("h1")).toBeNull();
    expect(screen.queryByRole("button", { name: /12:34/ })).toBeNull();
    expect(screen.getByText("之后")).toBeInTheDocument();
  });

  it("draws a ```diagram block, holds a placeholder while it streams, and falls back to the source when invalid", () => {
    const body = JSON.stringify({
      kind: "flow",
      title: "梯度下降",
      nodes: [
        { id: "a", label: "算梯度" },
        { id: "b", label: "更新参数" },
      ],
      edges: [{ from: "a", to: "b", label: "乘学习率" }],
    });
    const { container, unmount } = renderMd(`步骤如下：\n\n\`\`\`diagram\n${body}\n\`\`\`\n\n就这样。`);
    const figure = screen.getByRole("figure", { name: "梯度下降" });
    expect(figure).toHaveAttribute("data-kind", "flow");
    expect(screen.getByRole("img")).toHaveAccessibleName("算梯度 → 更新参数（乘学习率）");
    expect(container.querySelector("pre")).toBeNull();
    expect(screen.getByText("就这样。")).toBeInTheDocument();
    unmount();

    renderMd('```diagram\n{"kind":"flow","nodes":[{"id":"a"');
    expect(screen.getByRole("status")).toHaveTextContent("正在画示意图…");
    expect(document.querySelector("pre")).toBeNull();
    screen.getByRole("status").remove();

    const broken = renderMd('```diagram\n{"kind":"pie"}\n```');
    expect(broken.container.querySelector("pre > code")?.textContent).toBe('{"kind":"pie"}');
    expect(screen.getByText("这段示意图的格式不对，按原文显示。")).toBeInTheDocument();
  });

  it("lays out timelines, trees and comparisons as lists and tables", () => {
    const onSeek = vi.fn();
    const fence = (value: object) => `\`\`\`diagram\n${JSON.stringify(value)}\n\`\`\``;
    renderMd(
      [
        fence({ kind: "timeline", items: [{ when: "[02:15]", label: "MP 神经元" }, { when: "1958", label: "感知机", note: "能学的**线性**分类器" }] }),
        fence({ kind: "tree", root: { label: "机器学习", children: [{ label: "监督学习" }, { label: "无监督学习" }] } }),
        fence({ kind: "compare", columns: ["BGD", "SGD"], rows: [{ label: "每步样本", cells: ["全部", "一个"] }] }),
      ].join("\n\n"),
      onSeek,
    );
    const timeline = screen.getByRole("figure", { name: "时间线" });
    expect(within(timeline).getAllByRole("listitem")).toHaveLength(2);
    expect(within(timeline).getByText("线性").tagName).toBe("STRONG");
    // 课上的时间点在时间线里照样是可点的跳转。
    fireEvent.click(within(timeline).getByRole("button", { name: /02:15/ }));
    expect(onSeek).toHaveBeenCalledWith(135_000);
    const tree = screen.getByRole("figure", { name: "层级图" });
    expect(within(tree).getAllByRole("listitem").map((item) => item.firstChild?.textContent)).toEqual([
      "机器学习",
      "监督学习",
      "无监督学习",
    ]);
    const table = within(screen.getByRole("figure", { name: "对比表" })).getByRole("table");
    expect(within(table).getByRole("columnheader", { name: "SGD" })).toBeInTheDocument();
    expect(within(table).getByRole("rowheader", { name: "每步样本" })).toBeInTheDocument();
  });

  it("shows an unclosed fence as code while it is still streaming", () => {
    const { container } = renderMd("```js\nconst a = 1;\nconst b");
    expect(container.querySelector("pre > code")?.textContent).toBe("const a = 1;\nconst b");
  });

  it("copies a code block", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.assign(navigator, { clipboard: { writeText } });
    renderMd("```\nls -la\n```");
    fireEvent.click(screen.getByRole("button", { name: "复制代码" }));
    expect(writeText).toHaveBeenCalledWith("ls -la");
    expect(await screen.findByRole("button", { name: "已复制" })).toBeInTheDocument();
  });

  it("renders `inline code` literally", () => {
    const { container } = renderMd("运行 `**a** 12:34 $x$` 即可");
    const code = container.querySelector("p code")!;
    expect(code.textContent).toBe("**a** 12:34 $x$");
    expect(container.querySelector("strong")).toBeNull();
  });

  it("renders **bold** as <strong>", () => {
    const { getByText } = renderMd("这是**重点**内容");
    const strong = getByText("重点");
    expect(strong.tagName).toBe("STRONG");
  });

  it("renders bullet lists as <ul><li>", () => {
    const { container } = renderMd("- 第一点\n- 第二点");
    const items = container.querySelectorAll("ul > li");
    expect(items).toHaveLength(2);
    expect(items[0].textContent).toContain("第一点");
  });

  it("renders numbered lists as <ol><li>", () => {
    const { container } = renderMd("1. 甲\n2. 乙\n3. 丙");
    expect(container.querySelectorAll("ol > li")).toHaveLength(3);
  });

  it("preserves markdown heading levels as semantic headings", () => {
    const { container, getByText } = renderMd("# 一级\n### 三级\n###### 六级");
    expect(container.querySelector("h1")).toHaveTextContent("一级");
    expect(container.querySelector("h3")).toHaveTextContent("三级");
    expect(container.querySelector("h6")).toHaveTextContent("六级");
    // 标题不加粗，靠比正文大一档分开。
    expect(getByText("三级")).toHaveClass("font-medium", "text-[length:calc(var(--md-size,0.875rem)*15/14)]");
  });

  it("keeps KaTeX math and clickable timestamps working inside markdown", async () => {
    const onSeek = vi.fn();
    const { container } = renderMd(
      "- 公式 \\(E=mc^2\\) 在 [00:05]",
      onSeek,
    );
    // 公式经 KaTeX 渲染（KaTeX 按需加载，等它到位）。
    await waitFor(() => expect(container.querySelector(".katex")).not.toBeNull());
    // 时间戳渲染成可点击按钮。
    const tsBtn = Array.from(container.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("00:05"),
    );
    expect(tsBtn).toBeDefined();
    tsBtn!.click();
    expect(onSeek).toHaveBeenCalled();
  });

  it("appends trailing node to the last block only", () => {
    const { container } = renderMd("");
    expect(container.querySelectorAll("[data-testid='caret']")).toHaveLength(0);
    const { getAllByTestId } = render(
      <div>
        {renderMarkdown("第一段\n\n第二段", vi.fn(), (
          <span data-testid="caret" />
        ))}
      </div>,
    );
    expect(getAllByTestId("caret")).toHaveLength(1);
  });

  it("groups consecutive trailing timestamps as quiet paragraph sources", () => {
    const onSeek = vi.fn();
    renderMd(
      "核心结论。 [00:05] [00:18] [01:02]",
      onSeek,
    );

    const sources = screen.getByRole("group", { name: "来源" });
    expect(sources).toHaveTextContent("来源");
    expect(sources).not.toHaveTextContent("▶");
    expect(
      Array.from(sources.querySelectorAll("button")).every(
        (button) => !button.classList.contains("bg-primary/15"),
      ),
    ).toBe(true);

    fireEvent.click(screen.getByRole("button", { name: "跳转到 00:18" }));
    expect(onSeek).toHaveBeenCalledWith(18_000);
  });

  it("keeps a single timestamp inline", () => {
    renderMd("核心结论 [00:05]");

    expect(screen.queryByRole("group", { name: "来源" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: /00:05/ })).toHaveTextContent("▶");
  });

  it("localizes source labels and jump actions", async () => {
    await i18n.changeLanguage("en");
    const onSeek = vi.fn();
    renderMd("Conclusion. [00:05] [00:18]", onSeek);

    expect(screen.getByRole("group", { name: "Sources" })).toHaveTextContent("Sources");
    fireEvent.click(screen.getByRole("button", { name: "Jump to 00:18" }));
    expect(onSeek).toHaveBeenCalledWith(18_000);
  });

  it("merges consecutive > lines into one blockquote with inline formatting", () => {
    const { container } = renderMd("正文\n\n> 直觉：**下山**\n> 每步朝最陡处");
    const quotes = container.querySelectorAll("blockquote");
    expect(quotes).toHaveLength(1);
    // 两行合成同一个引用块（toHaveTextContent 会把换行折成空格）。
    expect(quotes[0]).toHaveTextContent("直觉：下山 每步朝最陡处");
    expect(quotes[0].querySelector("strong")).toHaveTextContent("下山");
    expect(container.textContent).not.toContain(">");
  });

  it("renders tables with inline formatting in cells", () => {
    const seek = vi.fn();
    const { container } = renderMd("## 本章速查\n\n| 考点 | 怎么答 |\n| --- | --- |\n| **学习率** | 先小后大 [12:30] |\n| 正则化 |\n\n之后", seek);
    const table = container.querySelector("table")!;
    expect(Array.from(table.querySelectorAll("th")).map((th) => th.textContent)).toEqual(["考点", "怎么答"]);
    const rows = table.querySelectorAll("tbody tr");
    expect(rows).toHaveLength(2);
    expect(rows[0].querySelector("strong")).toHaveTextContent("学习率");
    expect(rows[1].querySelectorAll("td")).toHaveLength(2);
    fireEvent.click(screen.getByRole("button", { name: /12:30/ }));
    expect(seek).toHaveBeenCalledWith(750_000);
    expect(container.textContent).not.toContain("| ---");
    expect(screen.getByText("之后")).toBeInTheDocument();
  });

  it("hands [N017 12:30] source markers to renderSource, and leaves them as text otherwise", () => {
    const renderSource = vi.fn((refs: { id: string; ms: number | null }[], key: string) => (
      <span key={key} data-testid="src">{refs.map((r) => `${r.id}@${r.ms}`).join(",")}</span>
    ));
    const md = "- 沿负梯度走 [N017 12:30]，**学习率** [N003; N020 1:02:03]\n- 普通时间 [00:05]";
    const { container } = render(<div>{renderMarkdown(md, vi.fn(), undefined, { renderSource })}</div>);
    expect(screen.getAllByTestId("src").map((el) => el.textContent)).toEqual(["N017@750000", "N003@null,N020@3723000"]);
    expect(container.textContent).not.toContain("[N017");
    expect(screen.getByRole("button", { name: /00:05/ })).toBeInTheDocument();

    const plain = render(<div data-testid="plain">{renderMarkdown("见 [N017 12:30]", vi.fn())}</div>);
    expect(plain.getByTestId("plain")).toHaveTextContent("见 [N017 12:30]");
  });
});

describe("renderInlineMarkdown", () => {
  it("renders bold without wrapping the text in block elements", () => {
    const { container } = render(<div>{renderInlineMarkdown("会来回**震荡**")}</div>);
    expect(container.querySelector("strong")).toHaveTextContent("震荡");
    expect(container.querySelector("p, ul, blockquote")).toBeNull();
    expect(container.textContent).toBe("会来回震荡");
  });
});
