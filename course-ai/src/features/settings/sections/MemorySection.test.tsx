import "@testing-library/jest-dom/vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "@/i18n";
import type { AssistantMemoryList } from "@/lib/ipc";
import { MemorySection } from "./MemorySection";

const { memories, confirm } = vi.hoisted(() => ({
  memories: { list: vi.fn(), save: vi.fn(), remove: vi.fn(), setEnabled: vi.fn() },
  confirm: vi.fn(),
}));
vi.mock("@/lib/ipc", () => ({ ipc: { assistant: { memories } } }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ confirm }));

const now = Date.now();
const list = (overrides: Partial<AssistantMemoryList> = {}): AssistantMemoryList => ({
  enabled: true,
  max: 40,
  memories: [
    { id: "m1", content: "在准备 12 月的考研数学", origin: "assistant", createdAt: now, updatedAt: now },
  ],
  ...overrides,
});

function renderSection() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <MemorySection />
    </QueryClientProvider>,
  );
}

describe("MemorySection", () => {
  beforeEach(async () => {
    await i18n.changeLanguage("zh-CN");
    for (const fn of Object.values(memories)) fn.mockReset().mockResolvedValue(undefined);
    confirm.mockReset().mockResolvedValue(true);
  });

  it("列出助手记下的，能改、能删", async () => {
    memories.list.mockResolvedValue(list());
    renderSection();
    expect(await screen.findByText("在准备 12 月的考研数学")).toBeInTheDocument();
    expect(screen.getByText(/助手记下的/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "修改记忆「在准备 12 月的考研数学」" }));
    fireEvent.change(screen.getByLabelText("一句关于你的话"), { target: { value: "在准备 12 月的考研数学一" } });
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    await waitFor(() =>
      expect(memories.save).toHaveBeenCalledWith({ id: "m1", content: "在准备 12 月的考研数学一", origin: "user" }),
    );

    fireEvent.click(screen.getByRole("button", { name: "删除记忆「在准备 12 月的考研数学」" }));
    await waitFor(() => expect(memories.remove).toHaveBeenCalledWith("m1"));
  });

  it("没有记忆时说怎么让助手记；开关能关", async () => {
    memories.list.mockResolvedValue(list({ memories: [] }));
    renderSection();
    expect(await screen.findByText(/还没有记住什么/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("switch", { name: "回答时参考这些记忆" }));
    await waitFor(() => expect(memories.setEnabled).toHaveBeenCalledWith(false));
  });
});
