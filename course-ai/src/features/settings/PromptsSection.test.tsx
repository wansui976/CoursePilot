import "@/i18n";
import "@testing-library/jest-dom/vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { PromptsSection } from "./sections/PromptsSection";

const { mockIpc } = vi.hoisted(() => ({
  mockIpc: {
    ai: { promptTemplates: vi.fn() },
    settings: { get: vi.fn(), set: vi.fn() },
  },
}));

vi.mock("@/lib/ipc", () => ({ ipc: mockIpc }));

const TEMPLATES = [
  { id: "summary", default_prompt: "默认摘要提示词" },
  { id: "mindmap", default_prompt: "默认脑图提示词" },
];

describe("PromptsSection", () => {
  beforeEach(() => {
    mockIpc.ai.promptTemplates.mockReset().mockResolvedValue(TEMPLATES);
    mockIpc.settings.get.mockReset().mockResolvedValue(null);
    mockIpc.settings.set.mockReset().mockResolvedValue(undefined);
  });

  it("loads the built-in prompts and saves only the edited one", async () => {
    render(<PromptsSection />);

    const mindmap = await screen.findByLabelText("脑图");
    expect(mindmap).toHaveValue("默认脑图提示词");

    fireEvent.change(mindmap, { target: { value: "按五层展开" } });
    fireEvent.blur(mindmap);

    await waitFor(() =>
      expect(mockIpc.settings.set).toHaveBeenCalledWith(
        "ai_prompt_overrides",
        JSON.stringify({ mindmap: "按五层展开" }),
      ),
    );
    expect(await screen.findByText("已保存")).toBeInTheDocument();
  });

  it("shows saved overrides and can fall back to the built-in prompt", async () => {
    mockIpc.settings.get.mockResolvedValue(
      JSON.stringify({ mindmap: "我的脑图提示词", unknown: "忽略" }),
    );
    render(<PromptsSection />);

    const mindmap = await screen.findByLabelText("脑图");
    expect(mindmap).toHaveValue("我的脑图提示词");
    expect(screen.getByText("已自定义")).toBeInTheDocument();

    // 每一项都有自己的「恢复默认」；第二项是脑图。
    fireEvent.click(screen.getAllByRole("button", { name: "恢复默认" })[1]);

    expect(mindmap).toHaveValue("默认脑图提示词");
    await waitFor(() =>
      expect(mockIpc.settings.set).toHaveBeenCalledWith("ai_prompt_overrides", "{}"),
    );
    expect(screen.queryByText("已自定义")).not.toBeInTheDocument();
  });

  it("ignores a broken override map instead of failing to render", async () => {
    mockIpc.settings.get.mockResolvedValue("not json");
    render(<PromptsSection />);

    expect(await screen.findByLabelText("整体摘要")).toHaveValue("默认摘要提示词");
  });
});
