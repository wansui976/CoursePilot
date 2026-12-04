import "@testing-library/jest-dom/vitest";
import "@/i18n";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AssistantSkill } from "@/lib/ipc";

const { skillsApi, confirmMock } = vi.hoisted(() => ({
  skillsApi: {
    list: vi.fn<() => Promise<AssistantSkill[]>>(),
    save: vi.fn(),
    remove: vi.fn(),
  },
  confirmMock: vi.fn(),
}));
vi.mock("@/lib/ipc", () => ({ ipc: { assistant: { skills: skillsApi } } }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ confirm: confirmMock }));

import { SkillsSection } from "./SkillsSection";

const feynman: AssistantSkill = {
  id: "s1",
  name: "费曼",
  instruction: "用费曼法讲给我听",
  created_at: 1,
  updated_at: 1,
};

function renderSection() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <SkillsSection />
    </QueryClientProvider>,
  );
}

describe("SkillsSection", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("没有技能时给示例，点了只填进表单，保存才建", async () => {
    skillsApi.list.mockResolvedValue([]);
    skillsApi.save.mockResolvedValue(feynman);
    renderSection();

    fireEvent.click(await screen.findByRole("button", { name: "试试「费曼」" }));
    expect(skillsApi.save).not.toHaveBeenCalled();
    const name = screen.getByLabelText("名字（在「/」后面打的词）");
    expect(name).toHaveValue("费曼");
    // 名字里不能有空格：打进去就被去掉。
    fireEvent.change(name, { target: { value: "费 曼" } });
    expect(name).toHaveValue("费曼");

    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    await waitFor(() =>
      expect(skillsApi.save).toHaveBeenCalledWith(
        expect.objectContaining({ id: null, name: "费曼", instruction: expect.stringContaining("费曼学习法") }),
      ),
    );
    expect(await screen.findByText("已保存")).toBeInTheDocument();
  });

  it("后端拒绝（比如重名）时原地报原因，表单不收起", async () => {
    skillsApi.list.mockResolvedValue([feynman]);
    skillsApi.save.mockRejectedValue(new Error("已经有叫「费曼」的技能了"));
    renderSection();

    fireEvent.click(await screen.findByRole("button", { name: "新建技能" }));
    fireEvent.change(screen.getByLabelText("名字（在「/」后面打的词）"), { target: { value: "费曼" } });
    fireEvent.change(screen.getByLabelText("要助手怎么做"), { target: { value: "别的要求" } });
    fireEvent.click(screen.getByRole("button", { name: "保存" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("已经有叫「费曼」的技能了");
    expect(screen.getByLabelText("要助手怎么做")).toHaveValue("别的要求");
  });

  it("修改带上 id；删除先确认", async () => {
    skillsApi.list.mockResolvedValue([feynman]);
    skillsApi.save.mockResolvedValue({ ...feynman, instruction: "先打比方" });
    skillsApi.remove.mockResolvedValue(undefined);
    renderSection();

    fireEvent.click(await screen.findByRole("button", { name: "修改技能「费曼」" }));
    fireEvent.change(screen.getByLabelText("要助手怎么做"), { target: { value: "先打比方" } });
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    await waitFor(() =>
      expect(skillsApi.save).toHaveBeenCalledWith({ id: "s1", name: "费曼", instruction: "先打比方" }),
    );

    confirmMock.mockResolvedValueOnce(false);
    fireEvent.click(screen.getByRole("button", { name: "删除技能「费曼」" }));
    await waitFor(() => expect(confirmMock).toHaveBeenCalled());
    expect(skillsApi.remove).not.toHaveBeenCalled();

    confirmMock.mockResolvedValueOnce(true);
    fireEvent.click(screen.getByRole("button", { name: "删除技能「费曼」" }));
    await waitFor(() => expect(skillsApi.remove).toHaveBeenCalledWith("s1"));
  });
});
