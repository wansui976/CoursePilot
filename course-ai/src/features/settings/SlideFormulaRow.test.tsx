import "@testing-library/jest-dom/vitest";
import "@/i18n";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SlideFormulaStatus } from "@/lib/ipc";

const { api } = vi.hoisted(() => ({
  api: {
    slides: { formulaStatus: vi.fn<() => Promise<SlideFormulaStatus>>() },
    settings: { set: vi.fn(async () => {}) },
  },
}));
vi.mock("@/lib/ipc", () => ({ ipc: api }));

import { SlideFormulaRow } from "./SlideFormulaRow";

describe("SlideFormulaRow", () => {
  beforeEach(() => vi.clearAllMocks());

  it("能看图的模型：写出用哪个模型，关掉后存设置", async () => {
    api.slides.formulaStatus.mockResolvedValueOnce({ enabled: true, model: "gpt-4o", vision: true });
    api.slides.formulaStatus.mockResolvedValueOnce({ enabled: false, model: "gpt-4o", vision: true });
    render(<SlideFormulaRow />);
    expect(await screen.findByText("用「gpt-4o」重认，只发像有公式的页，按页计费")).toBeInTheDocument();
    const toggle = screen.getByRole("switch", { name: "公式页交给大模型重认" });
    expect(toggle).toHaveAttribute("aria-checked", "true");

    fireEvent.click(toggle);
    await waitFor(() => expect(api.settings.set).toHaveBeenCalledWith("slide_formula_vision", "false"));
    expect(await screen.findByText("关着：公式页照旧用本地 OCR")).toBeInTheDocument();
  });

  it("模型看不了图、没配模型时说清楚为什么用不上", async () => {
    api.slides.formulaStatus.mockResolvedValueOnce({ enabled: true, model: "deepseek-chat", vision: false });
    const { unmount } = render(<SlideFormulaRow />);
    expect(await screen.findByText(/「deepseek-chat」看不了图/)).toBeInTheDocument();
    unmount();

    api.slides.formulaStatus.mockResolvedValueOnce({ enabled: true, model: null, vision: false });
    render(<SlideFormulaRow />);
    expect(await screen.findByText("还没配置大模型：公式页照旧用本地 OCR")).toBeInTheDocument();
  });
});
