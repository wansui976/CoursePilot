import "@testing-library/jest-dom/vitest";
import i18n from "@/i18n";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ExamPlans } from "./ExamPlans";
import type { Course } from "@/lib/types";

type Plan = { id: string; courseIds: string[]; name: string; date: string };
const { mockIpc, store } = vi.hoisted(() => {
  const store: Plan[] = [];
  return {
    store,
    mockIpc: {
      examPlans: {
        list: vi.fn(async () => [...store].sort((a, b) => a.date.localeCompare(b.date))),
        save: vi.fn(async (plan: Omit<Plan, "id"> & { id?: string | null }) => {
          const saved = { ...plan, id: plan.id ?? `e${store.length + 1}` } as Plan;
          const at = store.findIndex((one) => one.id === saved.id);
          if (at >= 0) store[at] = saved;
          else store.push(saved);
          return saved;
        }),
        remove: vi.fn(async (id: string) => {
          const at = store.findIndex((one) => one.id === id);
          if (at >= 0) store.splice(at, 1);
        }),
      },
      videos: { list: vi.fn() },
      mockExam: { history: vi.fn(async () => []), draw: vi.fn(), submit: vi.fn() },
      srs: { reviewForecast: vi.fn(), conceptMastery: vi.fn() },
      export: { calendar: vi.fn() },
      syllabus: { briefs: vi.fn(), get: vi.fn(), preview: vi.fn() },
    },
  };
});
vi.mock("@/lib/ipc", () => ({ ipc: mockIpc }));
const { saveDialog } = vi.hoisted(() => ({ saveDialog: vi.fn() }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ save: saveDialog }));

const courses = [
  { id: "c1", name: "机器学习导论" },
  { id: "c2", name: "线性代数的本质" },
] as unknown as Course[];

const lectures = Array.from({ length: 9 }, (_, i) => ({
  id: `v${i + 1}`,
  course_id: "c1",
  title: `0${i + 1} 第 ${i + 1} 讲.mp4`,
}));

function renderPlans(onResume = vi.fn()) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  // 前两讲看完了（库里的播放进度到了片尾）。
  const progressRows = [
    { video_id: "v1", position_ms: 600_000, duration_ms: 600_000, updated_at: 0 },
    { video_id: "v2", position_ms: 600_000, duration_ms: 600_000, updated_at: 0 },
  ] as never;
  render(
    <QueryClientProvider client={client}>
      <ExamPlans courses={courses} progressRows={progressRows} today="2026-11-29" onResume={onResume} />
    </QueryClientProvider>,
  );
  return onResume;
}

describe("ExamPlans", () => {
  beforeEach(async () => {
    await i18n.changeLanguage("zh-CN");
    store.length = 0;
    localStorage.clear();
    mockIpc.examPlans.save.mockClear();
    mockIpc.syllabus.briefs.mockReset().mockResolvedValue([]);
    mockIpc.syllabus.get.mockReset().mockResolvedValue(null);
    mockIpc.srs.conceptMastery.mockReset().mockResolvedValue([]);
    mockIpc.videos.list.mockReset().mockImplementation(async (courseId: string) =>
      courseId === "c1" ? lectures : [],
    );
  });

  it("exports the exam plan and the flashcards due each day to a calendar file", async () => {
    store.push({ id: "e1", courseIds: ["c1"], name: "期中考试", date: "2026-12-11" });
    mockIpc.srs.reviewForecast.mockReset().mockImplementation(async (boundaries: number[]) =>
      boundaries.slice(1).map((_, i) =>
        i === 0 ? { total: 5, courses: [{ name: "机器学习导论", count: 5 }] } : { total: 0, courses: [] },
      ),
    );
    saveDialog.mockReset().mockResolvedValue("/Users/me/Desktop/CoursePilot 学习日程.ics");
    mockIpc.export.calendar.mockReset().mockResolvedValue("/Users/me/Desktop/CoursePilot 学习日程.ics");
    renderPlans();
    await screen.findByText("今天看 1 讲：03 第 3 讲");
    fireEvent.click(screen.getByRole("button", { name: "导出到日历" }));

    const dialog = await screen.findByRole("dialog");
    // 考试日 + 每天看几讲 + 考前复习 + 一天的复习卡。
    expect(await within(dialog).findByText("会加进 4 条")).toBeInTheDocument();
    expect(mockIpc.srs.reviewForecast.mock.calls[0][0]).toHaveLength(15);
    fireEvent.click(within(dialog).getByRole("switch", { name: "每天要复习几张卡" }));
    expect(within(dialog).getByText("会加进 3 条")).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole("switch", { name: "每天要复习几张卡" }));
    fireEvent.click(within(dialog).getByRole("button", { name: "导出" }));

    await waitFor(() => expect(mockIpc.export.calendar).toHaveBeenCalled());
    const [ics, fileName, dest] = mockIpc.export.calendar.mock.calls[0];
    expect(fileName).toBe("CoursePilot 学习日程");
    expect(dest).toBe("/Users/me/Desktop/CoursePilot 学习日程.ics");
    expect(ics).toContain("SUMMARY:期中考试 · 机器学习导论");
    expect(ics).toContain("SUMMARY:每天看 1 讲 · 机器学习导论");
    expect(ics).toContain("SUMMARY:复习 5 张卡");
    expect(await within(dialog).findByText(/已导出 CoursePilot 学习日程\.ics/)).toBeInTheDocument();
  });

  it("greys out the exam option when no exam is set", async () => {
    mockIpc.srs.reviewForecast.mockReset().mockResolvedValue(
      Array.from({ length: 14 }, () => ({ total: 0, courses: [] })),
    );
    renderPlans();
    fireEvent.click(await screen.findByRole("button", { name: "导出到日历" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByRole("switch", { name: "考试日和考前安排" })).toBeDisabled();
    expect(await within(dialog).findByText("接下来 14 天没有要复习的卡")).toBeInTheDocument();
    expect(within(dialog).getByRole("button", { name: "导出" })).toBeDisabled();
  });

  it("invites setting an exam when there is none", async () => {
    renderPlans();
    expect(await screen.findByText(/设一个考试日/)).toBeInTheDocument();
  });

  it("counts down and lists today's lectures from the first unwatched one", async () => {
    // 还剩 7 讲，12 天：留 2 天复习，10 个学习日 → 每天 1 讲。
    store.push({ id: "e1", courseIds: ["c1"], name: "期中考试", date: "2026-12-11" });
    const onResume = renderPlans();
    const row = (await screen.findByText("期中考试")).closest("li")!;
    expect(within(row).getByText("12")).toBeInTheDocument();
    expect(await within(row).findByText("今天看 1 讲：03 第 3 讲")).toBeInTheDocument();
    expect(within(row).getByText("还剩 7 讲 · 考前留 2 天复习")).toBeInTheDocument();
    fireEvent.click(within(row).getByRole("button", { name: "开始" }));
    expect(onResume).toHaveBeenCalledWith("c1", "v3", 0);
  });

  it("opens a mock exam for that exam from its countdown row", async () => {
    store.push(
      { id: "e1", courseIds: ["c1"], name: "期中考试", date: "2026-12-11" },
      { id: "e0", courseIds: ["c2"], name: "上学期期末", date: "2026-11-01" },
    );
    renderPlans();
    const row = (await screen.findByText("期中考试")).closest("li")!;
    fireEvent.click(within(row).getByRole("button", { name: "模拟考" }));
    const dialog = await screen.findByRole("dialog", { name: "模拟考 · 期中考试" });
    expect(within(dialog).getByText("机器学习导论")).toBeInTheDocument();
  });

  it("says how much of the syllabus is mastered, on the exams that have one", async () => {
    store.push(
      { id: "e1", courseIds: ["c1"], name: "期中考试", date: "2026-12-11" },
      { id: "e2", courseIds: ["c2"], name: "期末考试", date: "2026-12-20" },
      { id: "e3", courseIds: ["c1"], name: "小测", date: "2026-11-01" },
    );
    mockIpc.syllabus.briefs.mockResolvedValue(
      ["e1", "e2", "e3"].map((id) => ({ exam_plan_id: id, items: 2 })),
    );
    const item = (id: string, concept: string) => ({
      id, section: "", text: id, level: null, level_in_text: false, topic: id, state: "concepts",
      partial: false, manual: false, concepts: [{ id: concept, course_id: "c1", name: concept, twins: [] }], hits: [],
    });
    mockIpc.syllabus.get.mockImplementation(async (id: string) => ({
      mapped_at: id === "e2" ? null : 1,
      items: [item("a", "k1"), item("b", "k2")],
    }));
    mockIpc.srs.conceptMastery.mockResolvedValue([
      { concept_id: "k1", cards: 2, reviewed: 2, retention: 0.9, open_mistakes: 0, feynman: null },
    ]);
    renderPlans();
    expect(await screen.findByText("考纲 2 条，掌握 1 条")).toBeInTheDocument();
    expect(await screen.findByText("考纲 2 条，还没对照")).toBeInTheDocument();
    // 考完的那场不再写。
    expect(mockIpc.syllabus.get).not.toHaveBeenCalledWith("e3");
  });

  it("offers to import a syllabus, and opens it once there is one", async () => {
    store.push(
      { id: "e1", courseIds: ["c1"], name: "期中考试", date: "2026-12-11" },
      { id: "e2", courseIds: ["c1"], name: "期末考试", date: "2027-01-11" },
      { id: "e0", courseIds: ["c1"], name: "小测", date: "2026-11-01" },
    );
    mockIpc.syllabus.briefs.mockResolvedValue([{ exam_plan_id: "e2", items: 40 }]);
    renderPlans();
    const rowOf = async (name: string) => (await screen.findByText(name)).closest("li")!;
    expect(await within(await rowOf("期末考试")).findByRole("button", { name: "考纲" })).toBeInTheDocument();
    // 考完又没考纲的不再劝人导入。
    expect(within(await rowOf("小测")).queryByRole("button", { name: /考纲/ })).not.toBeInTheDocument();
    fireEvent.click(within(await rowOf("期中考试")).getByRole("button", { name: "导入考纲" }));
    expect(await screen.findByRole("dialog", { name: "导入考纲" })).toBeInTheDocument();
    // 没导就关掉：回到考试倒数，不留一张空页面。
    fireEvent.click(screen.getByRole("button", { name: "取消" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  });

  it("adds an exam and stores it in the library", async () => {
    renderPlans();
    fireEvent.click(await screen.findByRole("button", { name: /添加考试/ }));
    const dialog = await screen.findByRole("dialog", { name: "添加考试" });
    fireEvent.change(within(dialog).getByLabelText("课程"), { target: { value: "c2" } });
    fireEvent.change(within(dialog).getByLabelText("考试日期"), { target: { value: "2027-01-10" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "保存" }));
    await waitFor(() => expect(mockIpc.examPlans.save).toHaveBeenCalled());
    // 新建不带 id：由后端发。
    expect(mockIpc.examPlans.save).toHaveBeenCalledWith({ courseIds: ["c2"], name: "期末考试", date: "2027-01-10" });
    expect(await screen.findByText("期末考试")).toBeInTheDocument();
  });

  it("counts an exam over two courses across both, one course after the other", async () => {
    store.push({ id: "e1", courseIds: ["c2", "gone", "c1"], name: "考研数学", date: "2026-12-03" });
    mockIpc.videos.list.mockImplementation(async (courseId: string) =>
      courseId === "c1" ? lectures : [{ id: "a1", course_id: "c2", title: "行列式.mp4" }],
    );
    const onResume = renderPlans();
    const row = (await screen.findByText("考研数学")).closest("li")!;
    expect(within(row).getByText("线性代数的本质、机器学习导论")).toBeInTheDocument();
    // 线代 1 讲 + 机器学习没看完的 7 讲，3 天里分完。
    expect(await within(row).findByText("还剩 8 讲 · 考前留 1 天复习")).toBeInTheDocument();
    expect(within(row).getByText("今天看 3 讲：行列式、03 第 3 讲、04 第 4 讲")).toBeInTheDocument();
    fireEvent.click(within(row).getByRole("button", { name: "开始" }));
    expect(onResume).toHaveBeenCalledWith("c2", "a1", 0);

    fireEvent.click(within(row).getByRole("button", { name: "模拟考" }));
    await waitFor(() => expect(mockIpc.mockExam.history).toHaveBeenCalledWith(["c2", "c1"]));
  });

  it("lets an exam cover more courses, and keeps the ones this device does not have", async () => {
    store.push({ id: "e1", courseIds: ["c1", "gone"], name: "考研数学", date: "2026-12-11" });
    renderPlans();
    fireEvent.click(await screen.findByRole("button", { name: "编辑「考研数学」" }));
    const dialog = await screen.findByRole("dialog", { name: "编辑考试" });
    expect(within(dialog).queryByRole("button", { name: /^去掉/ })).not.toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole("button", { name: "再加一门课" }));
    // 两门都选上了，没有可加的；下拉里也不再列别处选过的那门。
    expect(within(dialog).queryByRole("button", { name: "再加一门课" })).not.toBeInTheDocument();
    const second = within(dialog).getByRole("combobox", { name: "第 2 门课" });
    expect(second).toHaveValue("c2");
    expect(within(second).getAllByRole("option")).toHaveLength(1);
    fireEvent.click(within(dialog).getByRole("button", { name: "保存" }));
    await waitFor(() =>
      expect(mockIpc.examPlans.save).toHaveBeenCalledWith({
        id: "e1", courseIds: ["c1", "c2", "gone"], name: "考研数学", date: "2026-12-11",
      }),
    );
    // 去掉一门。
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    fireEvent.click(await screen.findByRole("button", { name: "编辑「考研数学」" }));
    const again = await screen.findByRole("dialog", { name: "编辑考试" });
    fireEvent.click(within(again).getByRole("button", { name: "去掉「机器学习导论」" }));
    fireEvent.click(within(again).getByRole("button", { name: "保存" }));
    await waitFor(() =>
      expect(mockIpc.examPlans.save).toHaveBeenLastCalledWith({
        id: "e1", courseIds: ["c2", "gone"], name: "考研数学", date: "2026-12-11",
      }),
    );
  });

  it("deletes an exam from its edit dialog", async () => {
    store.push({ id: "e1", courseIds: ["c1"], name: "期中考试", date: "2026-12-11" });
    renderPlans();
    fireEvent.click(await screen.findByRole("button", { name: "编辑「期中考试」" }));
    const dialog = await screen.findByRole("dialog", { name: "编辑考试" });
    fireEvent.click(within(dialog).getByRole("button", { name: "删除" }));
    await waitFor(() => expect(mockIpc.examPlans.remove).toHaveBeenCalledWith("e1"));
    await waitFor(() => expect(screen.queryByText("期中考试")).not.toBeInTheDocument());
  });
});
