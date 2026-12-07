import "@testing-library/jest-dom/vitest";
import "@/i18n";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ManualImportDialog, type ManualImportKind } from "./ManualImportDialog";

const { mockIpc } = vi.hoisted(() => ({
  mockIpc: {
    srs: {
      previewQuizImport: vi.fn(),
      importQuiz: vi.fn(),
      previewCardImport: vi.fn(),
      importCards: vi.fn(),
    },
  },
}));

vi.mock("@/lib/ipc", () => ({ ipc: mockIpc }));

function renderDialog(kind: ManualImportKind, onClose = vi.fn()) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  render(
    <QueryClientProvider client={queryClient}>
      <ManualImportDialog videoId="video-1" kind={kind} open onClose={onClose} />
    </QueryClientProvider>,
  );
  return { onClose, queryClient };
}

describe("ManualImportDialog", () => {
  beforeEach(() => {
    for (const fn of Object.values(mockIpc.srs)) fn.mockReset();
  });

  it("previews pasted questions, lists the lines it can't read and imports the rest", async () => {
    mockIpc.srs.previewQuizImport.mockResolvedValue({
      questions: [
        { type: "single", stem: "1+1", options: ["1", "2"], answer: "2" },
        { type: "judge", stem: "地球是圆的", answer: true },
      ],
      problems: [{ line: 9, message: "没找到「答案：」" }],
    });
    mockIpc.srs.importQuiz.mockResolvedValue({ added: 2, skipped: 0, problems: [] });
    const { onClose } = renderDialog("quiz");

    fireEvent.change(screen.getByRole("textbox", { name: "要导入的题目" }), { target: { value: "1. 1+1\nA. 1\nB. 2\n答案：B" } });

    expect(await screen.findByText("认出 2 道题")).toBeInTheDocument();
    expect(screen.getByText("单选 1 · 判断 1")).toBeInTheDocument();
    expect(screen.getByText("第 9 行：没找到「答案：」")).toBeInTheDocument();
    expect(mockIpc.srs.previewQuizImport).toHaveBeenCalledWith("video-1", "1. 1+1\nA. 1\nB. 2\n答案：B");

    fireEvent.click(screen.getByRole("button", { name: "导入 2 道题" }));
    await waitFor(() => expect(mockIpc.srs.importQuiz).toHaveBeenCalledWith("video-1", "1. 1+1\nA. 1\nB. 2\n答案：B"));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
  });

  it("keeps the import button off until something is recognized", async () => {
    mockIpc.srs.previewCardImport.mockResolvedValue({ cards: [], problems: [] });
    renderDialog("cards");
    expect(screen.getByRole("button", { name: "导入" })).toBeDisabled();
    fireEvent.change(screen.getByRole("textbox", { name: "要导入的复习卡" }), { target: { value: "随便写写" } });
    expect(await screen.findByText("还没认出复习卡，看看下面的写法")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "导入" })).toBeDisabled();
  });

  it("imports cards and says how many were already there", async () => {
    mockIpc.srs.previewCardImport.mockResolvedValue({
      cards: [
        { front: "甲", back: "一" },
        { front: "乙", back: "二" },
      ],
      problems: [],
    });
    mockIpc.srs.importCards.mockResolvedValue({ added: 1, skipped: 1, problems: [] });
    renderDialog("cards");
    fireEvent.change(screen.getByRole("textbox", { name: "要导入的复习卡" }), { target: { value: "甲::一\n乙::二" } });
    fireEvent.click(await screen.findByRole("button", { name: "导入 2 张卡" }));
    expect(await screen.findByText("导入了 1 张卡；1 张之前导过，跳过了。")).toBeInTheDocument();
    expect(mockIpc.srs.importCards).toHaveBeenCalledWith("video-1", "甲::一\n乙::二");
  });

  it("reads a chosen text file into the box", async () => {
    mockIpc.srs.previewCardImport.mockResolvedValue({ cards: [{ front: "甲", back: "一" }], problems: [] });
    renderDialog("cards");
    const file = new File(["甲::一"], "cards.txt", { type: "text/plain" });
    fireEvent.change(screen.getByTestId("manual-import-file"), { target: { files: [file] } });
    await waitFor(() => expect(screen.getByRole("textbox", { name: "要导入的复习卡" })).toHaveValue("甲::一"));
  });
});
