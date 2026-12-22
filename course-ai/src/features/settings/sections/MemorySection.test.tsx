import "@testing-library/jest-dom/vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "@/i18n";
import type { AssistantMemoryList } from "@/lib/ipc";
import { MemorySection } from "./MemorySection";

const { memories, courses, confirm } = vi.hoisted(() => ({
  memories: { list: vi.fn(), save: vi.fn(), remove: vi.fn(), setEnabled: vi.fn() },
  courses: { list: vi.fn() },
  confirm: vi.fn(),
}));
vi.mock("@/lib/ipc", () => ({ ipc: { assistant: { memories }, courses } }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ confirm }));

const now = Date.now();
const list = (overrides: Partial<AssistantMemoryList> = {}): AssistantMemoryList => ({
  enabled: true,
  max: 40,
  memories: [
    {
      id: "m1",
      content: "在准备 12 月的考研数学",
      origin: "assistant",
      courseId: null,
      courseName: null,
      expiresOn: null,
      expired: false,
      createdAt: now,
      updatedAt: now,
    },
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
    courses.list.mockReset().mockResolvedValue([
      { id: "c-algebra", name: "线性代数" },
      { id: "c-physics", name: "大学物理" },
    ]);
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
      expect(memories.save).toHaveBeenCalledWith({
        id: "m1",
        content: "在准备 12 月的考研数学一",
        origin: "user",
        courseId: null,
        expiresOn: null,
      }),
    );

    fireEvent.click(screen.getByRole("button", { name: "删除记忆「在准备 12 月的考研数学」" }));
    await waitFor(() => expect(memories.remove).toHaveBeenCalledWith("m1"));
  });

  it("只用在一门课上的写出课程名、排在所有课程的后面；改时能换范围", async () => {
    const memory = (id: string, content: string, courseId: string | null, courseName: string | null) => ({
      id,
      content,
      origin: "user" as const,
      courseId,
      courseName,
      expiresOn: null,
      expired: false,
      createdAt: now,
      updatedAt: now,
    });
    memories.list.mockResolvedValue(
      list({
        memories: [
          memory("m-missing", "只考前五章", "c-gone", null),
          memory("m-physics", "多给实验例子", "c-physics", "大学物理"),
          memory("m-all", "在准备考研", null, null),
          memory("m-algebra", "术语给英文原词", "c-algebra", "线性代数"),
        ],
      }),
    );
    renderSection();
    await screen.findByText("在准备考研");
    // 所有课程 → 按课程库的顺序 → 课程不在本机的。
    expect(
      screen.getAllByText(/^(在准备考研|术语给英文原词|多给实验例子|只考前五章)$/).map((node) => node.textContent),
    ).toEqual(["在准备考研", "术语给英文原词", "多给实验例子", "只考前五章"]);
    expect(screen.getByText(/只在《线性代数》/)).toBeInTheDocument();
    expect(screen.getByText(/只在一门这台设备上没有的课/)).toBeInTheDocument();

    // 课程库里没有的那门课也留在选项里：不改范围就照原样存。
    fireEvent.click(screen.getByRole("button", { name: "修改记忆「只考前五章」" }));
    const scope = await screen.findByLabelText("用在");
    expect(scope).toHaveValue("c-gone");
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    await waitFor(() =>
      expect(memories.save).toHaveBeenLastCalledWith({
        id: "m-missing",
        content: "只考前五章",
        origin: "user",
        courseId: "c-gone",
        expiresOn: null,
      }),
    );

    fireEvent.click(await screen.findByRole("button", { name: "修改记忆「在准备考研」" }));
    fireEvent.change(await screen.findByLabelText("用在"), { target: { value: "c-physics" } });
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    await waitFor(() =>
      expect(memories.save).toHaveBeenLastCalledWith({
        id: "m-all",
        content: "在准备考研",
        origin: "user",
        courseId: "c-physics",
        expiresOn: null,
      }),
    );
  });

  it("写了到哪天为止的标出来，过期的排最后；改时能换日子、能改回一直有效", async () => {
    const year = new Date().getFullYear() + 1;
    const memory = (id: string, content: string, expiresOn: string | null, expired: boolean) => ({
      ...list().memories[0],
      id,
      content,
      expiresOn,
      expired,
    });
    memories.list.mockResolvedValue(
      list({
        memories: [
          memory("m-old", "期中只考前三章", "2020-11-05", true),
          memory("m-exam", "期末考线代", `${year}-01-06`, false),
          memory("m-plain", "喜欢先看例子", null, false),
        ],
      }),
    );
    renderSection();
    await screen.findByText("期末考线代");
    expect(
      screen.getAllByText(/^(期中只考前三章|期末考线代|喜欢先看例子)$/).map((node) => node.textContent),
    ).toEqual(["期末考线代", "喜欢先看例子", "期中只考前三章"]);
    expect(screen.getByText(`到 ${year} 年 1 月 6 日 ·`, { exact: false })).toBeInTheDocument();
    expect(screen.getByText(/2020 年 11 月 5 日已过期，不再带上/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "修改记忆「期中只考前三章」" }));
    fireEvent.change(await screen.findByLabelText("有效到"), { target: { value: `${year}-04-20` } });
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    await waitFor(() =>
      expect(memories.save).toHaveBeenLastCalledWith(
        expect.objectContaining({ id: "m-old", expiresOn: `${year}-04-20` }),
      ),
    );

    fireEvent.click(await screen.findByRole("button", { name: "修改记忆「期末考线代」" }));
    expect(await screen.findByLabelText("有效到")).toHaveValue(`${year}-01-06`);
    fireEvent.click(screen.getByRole("button", { name: "一直有效" }));
    expect(screen.getByText("不填就一直有效")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    await waitFor(() =>
      expect(memories.save).toHaveBeenLastCalledWith(expect.objectContaining({ id: "m-exam", expiresOn: null })),
    );
  });

  it("没有记忆时说怎么让助手记；开关能关", async () => {
    memories.list.mockResolvedValue(list({ memories: [] }));
    renderSection();
    expect(await screen.findByText(/还没有记住什么/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("switch", { name: "回答时参考这些记忆" }));
    await waitFor(() => expect(memories.setEnabled).toHaveBeenCalledWith(false));
  });
});
