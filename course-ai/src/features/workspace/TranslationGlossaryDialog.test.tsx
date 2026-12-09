import "@testing-library/jest-dom/vitest";
import "@/i18n";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { GlossaryTerm, TranslationGlossary } from "@/lib/ipc";

const { translationApi } = vi.hoisted(() => ({
  translationApi: {
    glossary: vi.fn<(videoId: string, lang: string) => Promise<TranslationGlossary>>(),
    saveGlossary: vi.fn<(videoId: string, lang: string, terms: GlossaryTerm[]) => Promise<TranslationGlossary>>(),
  },
}));
vi.mock("@/lib/ipc", () => ({ ipc: { translation: translationApi } }));

import { TranslationGlossaryDialog } from "./TranslationGlossaryDialog";

function renderDialog(onClose = vi.fn()) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <TranslationGlossaryDialog videoId="v1" lang="zh" langLabel="中文" onClose={onClose} />
    </QueryClientProvider>,
  );
  return onClose;
}

describe("TranslationGlossaryDialog", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("lists AI and user terms, and editing an AI term makes it the user's", async () => {
    translationApi.glossary.mockResolvedValue({
      courseId: "c1",
      lang: "zh",
      terms: [
        { source: "gradient descent", target: "梯度下降", origin: "ai" },
        { source: "loss", target: "代价", origin: "user" },
      ],
    });
    translationApi.saveGlossary.mockImplementation(async (_v, lang, terms) => ({ courseId: "c1", lang, terms }));
    const onClose = renderDialog();

    expect(await screen.findByRole("textbox", { name: "第 1 条原文" })).toHaveValue("gradient descent");
    expect(screen.getAllByText("AI")).toHaveLength(1);
    expect(screen.getByText("共 2 条")).toBeInTheDocument();

    fireEvent.change(screen.getByRole("textbox", { name: "第 1 条译法" }), { target: { value: "梯度下降法" } });
    expect(screen.queryByText("AI")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "删掉「loss」" }));

    fireEvent.click(screen.getByRole("button", { name: "加一条" }));
    const source = screen.getByRole("textbox", { name: "第 2 条原文" });
    await waitFor(() => expect(source).toHaveFocus());
    fireEvent.change(source, { target: { value: " Hessian " } });
    fireEvent.change(screen.getByRole("textbox", { name: "第 2 条译法" }), { target: { value: "黑塞矩阵" } });
    // 只填了一半的行不保存。
    fireEvent.click(screen.getByRole("button", { name: "加一条" }));
    fireEvent.change(screen.getByRole("textbox", { name: "第 3 条原文" }), { target: { value: "half" } });

    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    await waitFor(() =>
      expect(translationApi.saveGlossary).toHaveBeenCalledWith("v1", "zh", [
        { source: "gradient descent", target: "梯度下降法", origin: "user" },
        { source: "Hessian", target: "黑塞矩阵", origin: "user" },
      ]),
    );
    await waitFor(() => expect(onClose).toHaveBeenCalled());
  });

  it("explains an empty glossary", async () => {
    translationApi.glossary.mockResolvedValueOnce({ courseId: "c1", lang: "zh", terms: [] });
    renderDialog();
    expect(await screen.findByText("还没有术语。翻译时 AI 会从讲稿里挑，也可以自己加。")).toBeInTheDocument();
  });

  it("filters when there are many terms", async () => {
    translationApi.glossary.mockResolvedValue({
      courseId: "c1",
      lang: "zh",
      terms: Array.from({ length: 12 }, (_, i) => ({ source: `term${i}`, target: `术语${i}`, origin: "ai" as const })),
    });
    renderDialog();
    const filter = await screen.findByRole("searchbox", { name: "筛选术语" });
    fireEvent.change(filter, { target: { value: "term11" } });
    expect(screen.getAllByRole("listitem")).toHaveLength(1);
    expect(screen.getByRole("textbox", { name: "第 12 条原文" })).toHaveValue("term11");
    fireEvent.change(filter, { target: { value: "nothing" } });
    expect(screen.getByText("没有对得上的术语")).toBeInTheDocument();
  });
});
