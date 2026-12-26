import "@testing-library/jest-dom/vitest";
import "@/i18n";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { Dashboard } from "./Dashboard";
import { localDay } from "@/lib/studyStats";

const {
  obsidianConfig,
  writeDailyLog,
  dailyTotals,
  courseTotals,
  continueLearning,
  courseVideoIds,
  listCourses,
  countDue,
  weakConcepts,
  dueByConcept,
  dueByCourse,
  review,
  nextDueAt,
  videoProgress,
  masterySummary,
} = vi.hoisted(() => ({
  dailyTotals: vi.fn(),
  courseTotals: vi.fn(),
  continueLearning: vi.fn(),
  courseVideoIds: vi.fn(),
  listCourses: vi.fn(),
  countDue: vi.fn(),
  weakConcepts: vi.fn(),
  dueByConcept: vi.fn(),
  dueByCourse: vi.fn(),
  review: vi.fn(),
  nextDueAt: vi.fn(),
  videoProgress: vi.fn(),
  masterySummary: vi.fn(),
  obsidianConfig: vi.fn(async () => ({ enabled: false, write_enabled: true })),
  writeDailyLog: vi.fn(),
}));
vi.mock("@/lib/ipc", () => ({
  ipc: {
    stats: {
      dailyTotals,
      courseTotals,
      continueLearning,
      courseVideoIds,
      nextDueAt,
      videoProgress,
    },
    courses: { list: listCourses },
    srs: { countDue, weakConcepts, dueByConcept, dueByCourse, review },
    feynman: { masterySummary },
    obsidian: { getConfig: obsidianConfig, writeDailyLog },
    // 考试倒数读不出来时会显示报错：这里给一份空列表，免得多一条 alert 混进别的断言。
    examPlans: { list: vi.fn(async () => []) },
  },
}));

function renderDashboard(onOpenCourse = vi.fn(), onResume = vi.fn()) {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const view = render(
    <QueryClientProvider client={qc}>
      <Dashboard
        onClose={vi.fn()}
        onOpenCourse={onOpenCourse}
        onResume={onResume}
        onJump={vi.fn()}
      />
    </QueryClientProvider>,
  );
  return { onOpenCourse, onResume, ...view };
}

describe("Dashboard", () => {
  const today = localDay(new Date());

  beforeEach(() => {
    // 今天看了 30 分钟（正好达到默认目标），没有复习记录。
    dailyTotals
      .mockReset()
      .mockResolvedValue([{ day: today, watched_ms: 1_800_000, reviews: 0, good_reviews: 0 }]);
    courseTotals.mockReset().mockResolvedValue([
      { course_id: "c1", watched_ms: 3_600_000, last_ts: Date.now() },
    ]);
    listCourses.mockReset().mockResolvedValue([{ id: "c1", name: "申论课程" }]);
    countDue.mockReset().mockResolvedValue(0);
    continueLearning.mockReset().mockResolvedValue([]);
    weakConcepts.mockReset().mockResolvedValue([]);
    dueByConcept.mockReset().mockResolvedValue([]);
    dueByCourse.mockReset().mockResolvedValue([]);
    courseVideoIds.mockReset().mockResolvedValue([]);
    review.mockReset().mockResolvedValue(undefined);
    nextDueAt.mockReset().mockResolvedValue(null);
    videoProgress.mockReset().mockResolvedValue([]);
    masterySummary.mockReset().mockResolvedValue([0, 0]);
    localStorage.clear();
    Object.defineProperty(window, "innerWidth", {
      configurable: true,
      writable: true,
      value: 1024,
    });
  });

  it("开了 Obsidian 写入时可以把今天的学习记录写进日记", async () => {
    obsidianConfig.mockResolvedValue({ enabled: true, write_enabled: true });
    writeDailyLog.mockResolvedValue({ path: "2026-12-04.md", written: true });
    renderDashboard();
    fireEvent.click(await screen.findByRole("button", { name: /写进今天的日记/ }));
    await waitFor(() => expect(writeDailyLog).toHaveBeenCalledWith(false));
    expect(await screen.findByText(/已写进 Obsidian《2026-12-04.md》/)).toBeInTheDocument();
    obsidianConfig.mockResolvedValue({ enabled: false, write_enabled: true });
  });

  it("shows weekly time and a 1-day streak from today's activity", async () => {
    renderDashboard();
    const stats = await screen.findByRole("group", { name: "学习统计" });
    await waitFor(() => {
      expect(within(stats).getByRole("region", { name: "今日学习" })).toHaveTextContent(
        "30 分钟",
      );
      expect(within(stats).getByRole("region", { name: "本周学习" })).toHaveTextContent(
        "30 分钟",
      );
      expect(within(stats).getByRole("region", { name: "连续学习" })).toHaveTextContent(
        "1 天",
      );
    });
  });

  it("lists each course with time studied and last-studied, and opens it on click", async () => {
    const { onOpenCourse } = renderDashboard();
    const card = await screen.findByText("申论课程");
    expect(screen.getByText(/已学 1 小时 · 今天看过/)).toBeInTheDocument();

    fireEvent.click(card.closest("button")!);
    expect(onOpenCourse).toHaveBeenCalledWith("c1");
  });

  it("summarises how many concepts have been explained clearly", async () => {
    masterySummary.mockResolvedValue([3, 8]);
    renderDashboard();
    expect(await screen.findByText("已能讲清 3 / 8 个知识点")).toBeInTheDocument();
  });

  it("shows a continue-learning entry with progress and resumes on click", async () => {
    continueLearning.mockResolvedValue([
      {
        course_id: "c1",
        course_name: "申论课程",
        video_id: "v-last",
        video_title: "第三讲 归纳概括.mp4",
        last_ts: Date.now(),
      },
    ]);
    // 该视频的续播进度：看到 300/600 秒（50%）。
    localStorage.setItem("video-pos:v-last", "300");
    localStorage.setItem("video-dur:v-last", "600");

    const { onResume } = renderDashboard();

    const entry = await screen.findByText("第三讲 归纳概括");
    expect(screen.queryByText("第三讲 归纳概括.mp4")).not.toBeInTheDocument();
    expect(screen.getByText(/已看 50%/)).toBeInTheDocument();

    const continueHeading = screen.getByText("继续学习");
    const reviewEntry = screen.getByText("今天没有到期卡片");
    expect(
      continueHeading.compareDocumentPosition(reviewEntry) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();

    fireEvent.click(entry.closest("button")!);
    expect(onResume).toHaveBeenCalledWith("c1", "v-last", 300);
  });

  it("resumes from database progress when the device has no local playback cache", async () => {
    continueLearning.mockResolvedValue([{
      course_id: "c1",
      course_name: "申论课程",
      video_id: "v-db",
      video_title: "第四讲 材料分析.mp4",
      last_ts: Date.now(),
    }]);
    videoProgress.mockResolvedValue([{
      video_id: "v-db",
      position_ms: 420_000,
      duration_ms: 840_000,
      course_id: "c1",
      updated_at: Date.now(),
    }]);

    const { onResume } = renderDashboard();
    const entry = await screen.findByText("第四讲 材料分析");
    expect(screen.getByText(/已看 50%/)).toBeInTheDocument();
    fireEvent.click(entry.closest("button")!);
    expect(onResume).toHaveBeenCalledWith("c1", "v-db", 420);
  });

  it("surfaces weak topics and launches a concept-scoped review", async () => {
    weakConcepts.mockResolvedValue([
      {
        concept_id: "k1",
        name: "贝叶斯定理",
        course_id: "c1",
        course_name: "申论课程",
        reviews: 4,
        fails: 3,
        again_rate: 0.75,
      },
    ]);
    dueByConcept.mockResolvedValue([
      { id: "d1", video_id: "v1", course_id: "c1", front: "薄弱卡正面", back: "背面", source_ms: 1000 },
    ]);
    renderDashboard();

    expect(await screen.findByText("贝叶斯定理")).toBeInTheDocument();
    expect(screen.getByText(/差评率 75%/)).toBeInTheDocument();

    // 点「复习」→ 概念作用域会话，按概念拉到期卡。
    fireEvent.click(screen.getByText("贝叶斯定理").closest("button")!);
    await waitFor(() => expect(dueByConcept).toHaveBeenCalledWith("c1", "k1"));
    expect(await screen.findByText("薄弱卡正面")).toBeInTheDocument();
  });

  it("renders a labeled square heatmap and outlines today's activity", async () => {
    renderDashboard();
    const grid = await screen.findByRole("group", {
      name: "最近 26 周学习热力图",
    });
    const todayCell = await within(grid).findByRole("button", {
      name: `${today} · 学习 30 分钟 · 已达标`,
    });
    expect(todayCell).toHaveAttribute("aria-current", "date");
    expect(todayCell).toHaveClass(
      "ca-heat-cell",
      "outline-2",
      "outline-[var(--text-strong)]",
      "focus-visible:ring-[var(--focus-ring)]",
    );
    expect(screen.queryByText("周一")).not.toBeInTheDocument();
    expect(screen.queryByText("周三")).not.toBeInTheDocument();
    expect(screen.queryByText("周五")).not.toBeInTheDocument();
    expect(screen.getAllByText(/^\d{1,2}月$/).length).toBeGreaterThan(0);
    const monthDividers = grid.querySelectorAll("[data-month-divider]");
    expect(monthDividers.length).toBeGreaterThan(0);
    monthDividers.forEach((divider) => {
      expect(divider).toHaveAttribute("aria-hidden", "true");
      expect(divider).toHaveClass("border-dashed", "opacity-60");
      expect(divider.parentElement?.querySelector('[data-heat-day$="-01"]')).not.toBeNull();
    });
    expect(screen.getByRole("status")).toHaveTextContent(`${today} · 学习 30 分钟 · 已达标`);
  });

  it.each([
    [480, 12],
    [768, 18],
    [1024, 26],
  ])("shows %i px viewports with a %i-week heatmap", async (width, weeks) => {
    window.innerWidth = width;
    renderDashboard();
    expect(
      await screen.findByRole("group", {
        name: `最近 ${weeks} 周学习热力图`,
      }),
    ).toBeInTheDocument();
  });

  it("shows date details on focus/click and supports arrow-key navigation", async () => {
    const yesterdayDate = new Date(`${today}T00:00:00`);
    yesterdayDate.setDate(yesterdayDate.getDate() - 1);
    const yesterday = localDay(yesterdayDate);
    const priorWeekDate = new Date(`${today}T00:00:00`);
    priorWeekDate.setDate(priorWeekDate.getDate() - 7);
    const priorWeek = localDay(priorWeekDate);

    renderDashboard();
    const grid = await screen.findByRole("group", {
      name: "最近 26 周学习热力图",
    });
    const detail = screen.getByRole("status");
    const yesterdayCell = within(grid).getByRole("button", {
      name: `${yesterday} · 未学习`,
    });
    fireEvent.focus(yesterdayCell);
    expect(detail).toHaveTextContent(`${yesterday} · 未学习`);

    const todayCell = await within(grid).findByRole("button", {
      name: `${today} · 学习 30 分钟 · 已达标`,
    });
    fireEvent.click(todayCell);
    expect(detail).toHaveTextContent(`${today} · 学习 30 分钟 · 已达标`);

    fireEvent.keyDown(todayCell, { key: "ArrowLeft" });
    const priorWeekCell = within(grid).getByRole("button", {
      name: `${priorWeek} · 未学习`,
    });
    await waitFor(() => {
      expect(detail).toHaveTextContent(`${priorWeek} · 未学习`);
      expect(priorWeekCell).toHaveFocus();
    });
  });

  it("gives a tap to the nearest square even when a neighbour's enlarged hit area caught it", async () => {
    const yesterdayDate = new Date(`${today}T00:00:00`);
    yesterdayDate.setDate(yesterdayDate.getDate() - 1);
    const yesterday = localDay(yesterdayDate);
    renderDashboard();
    const grid = await screen.findByRole("group", { name: "最近 26 周学习热力图" });
    // 只给两格摆位置：昨天在上、今天在下（同一列相邻两格，中心相距 16px），其余都远远放开。
    const place = (day: string) =>
      day === yesterday ? 84 : day === today ? 100 : 10_000;
    for (const cell of grid.querySelectorAll<HTMLElement>("[data-heat-day]")) {
      const top = place(cell.dataset.heatDay ?? "");
      cell.getBoundingClientRect = () =>
        ({ left: 94, top, width: 12, height: 12, right: 106, bottom: top + 12, x: 94, y: top }) as DOMRect;
    }
    // 手指落在今天那格正中，但触点被昨天那格往外扩的点按区接住了。
    const yesterdayCell = within(grid).getByRole("button", { name: `${yesterday} · 未学习` });
    fireEvent.click(yesterdayCell, { detail: 1, clientX: 100, clientY: 106 });
    expect(screen.getByRole("status")).toHaveTextContent(`${today} · 学习 30 分钟`);
  });

  it("shows a three-column summary with daily and weekly goals, and edits the goal", async () => {
    renderDashboard();
    const stats = await screen.findByRole("group", { name: "学习统计" });
    const todayStat = within(stats).getByRole("region", { name: "今日学习" });
    const weekStat = within(stats).getByRole("region", { name: "本周学习" });
    await waitFor(() => {
      expect(todayStat).toHaveTextContent("30 分钟");
      // 今天正好达到默认目标 → 直接说「已达标」，不再只是干巴巴地写目标值。
      expect(todayStat).toHaveTextContent("已达标 · 30 分钟");
      expect(weekStat).toHaveTextContent("目标 3 小时 30 分 · 14%");
    });

    fireEvent.click(screen.getByRole("button", { name: "编辑目标" }));
    const dialog = screen.getByRole("dialog", { name: "设置每日目标" });
    const dial = within(dialog).getByRole("slider", { name: "每日学习目标" });
    expect(dial).toHaveAttribute("aria-valuenow", "30");
    fireEvent.keyDown(dial, { key: "PageUp" });
    expect(dial).toHaveAttribute("aria-valuenow", "60");
    fireEvent.click(within(dialog).getByRole("button", { name: "保存" }));
    await waitFor(() => {
      expect(todayStat).toHaveTextContent("目标 60 分钟");
      expect(weekStat).toHaveTextContent("目标 7 小时 · 7%");
    });
    expect(localStorage.getItem("course-ai-daily-goal-min")).toBe("60");
  });

  it("uses a two-row summary at phone width so the daily goal stays readable", async () => {
    window.innerWidth = 320;
    renderDashboard();
    const stats = await screen.findByRole("group", { name: "学习统计" });
    expect(stats).toHaveClass("grid-cols-2", "min-[400px]:grid-cols-3");
    expect(within(stats).getByRole("region", { name: "今日学习" })).toHaveClass(
      "col-span-2",
    );
    expect(within(stats).getByRole("region", { name: "本周学习" })).toHaveClass(
      "max-[399px]:border-t",
    );
  });

  it("counts a review-only day as studied instead of breaking the streak", async () => {
    // 今天一秒视频没看，只复习了 8 张卡。
    dailyTotals.mockResolvedValue([
      { day: today, watched_ms: 0, reviews: 8, good_reviews: 6 },
    ]);
    renderDashboard();

    const stats = await screen.findByRole("group", { name: "学习统计" });
    await waitFor(() => {
      expect(within(stats).getByRole("region", { name: "连续学习" })).toHaveTextContent("1 天");
      expect(within(stats).getByRole("region", { name: "连续学习" })).toHaveTextContent(
        "今天已学习",
      );
    });
    // 热力图上这天也不能是空白格。
    const grid = screen.getByRole("group", { name: "最近 26 周学习热力图" });
    expect(
      within(grid).getByRole("button", { name: `${today} · 复习 8 张` }),
    ).toBeInTheDocument();
  });

  it("reports the recent review output, not just time spent", async () => {
    countDue.mockResolvedValue(5);
    dailyTotals.mockResolvedValue([
      { day: today, watched_ms: 600_000, reviews: 30, good_reviews: 24 },
    ]);
    renderDashboard();

    expect(await screen.findByText("今日复习 5 张")).toBeInTheDocument();
    expect(screen.getByText("最近 7 天复习 30 张 · 良好率 80%")).toBeInTheDocument();
  });

  it("tells the user when the next batch is due instead of a dead disabled button", async () => {
    countDue.mockResolvedValue(0);
    nextDueAt.mockResolvedValue(Date.now() + 3 * 3600_000);
    renderDashboard();

    expect(await screen.findByText("今天没有到期卡片")).toBeInTheDocument();
    expect(await screen.findByText("下一批 3 小时后到期")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /复习/ })).not.toBeInTheDocument();
  });

  it("says cards have to be generated first when nothing is scheduled", async () => {
    countDue.mockResolvedValue(0);
    nextDueAt.mockResolvedValue(null);
    renderDashboard();

    expect(
      await screen.findByText("还没有排期中的卡片，在视频页出题后会自动生成"),
    ).toBeInTheDocument();
  });

  it("shows a course completion ring and a due badge on the course card", async () => {
    courseVideoIds.mockResolvedValue([
      ["c1", "v1"],
      ["c1", "v2"],
      ["c1", "v3"],
    ]);
    dueByCourse.mockResolvedValue([["c1", 4]]);
    // v1、v2 已看完（ratio 1.0），v3 才看了一点 → 完成 2/3。
    for (const id of ["v1", "v2"]) {
      localStorage.setItem(`video-pos:${id}`, "100");
      localStorage.setItem(`video-dur:${id}`, "100");
    }
    localStorage.setItem("video-pos:v3", "5");
    localStorage.setItem("video-dur:v3", "100");

    renderDashboard();

    await screen.findByText("申论课程");
    expect(screen.getByText(/完成 2\/3 讲/)).toBeInTheDocument();
    expect(screen.getByText("待复习 4")).toBeInTheDocument();
  });

  it("counts completion from stored progress even with no local record", async () => {
    courseVideoIds.mockResolvedValue([
      ["c1", "v1"],
      ["c1", "v2"],
    ]);
    // 库里记着 v1 已看到末尾、v2 只看了一点；localStorage 全空（清过缓存/换了设备）。
    videoProgress.mockResolvedValue([
      { video_id: "v1", position_ms: 600_000, duration_ms: 600_000 },
      { video_id: "v2", position_ms: 30_000, duration_ms: 600_000 },
    ]);
    renderDashboard();

    await screen.findByText("申论课程");
    expect(await screen.findByText(/完成 1\/2 讲/)).toBeInTheDocument();
  });

  it("shows an empty state when there is no study record", async () => {
    courseTotals.mockResolvedValue([]);
    renderDashboard();
    await waitFor(() =>
      expect(screen.getByText(/还没有学习记录/)).toBeInTheDocument(),
    );
  });

  it("says it once when every section fails for the same reason, and retries them together", async () => {
    const broken = new Error("数据库读不出来");
    const reads = [continueLearning, countDue, dailyTotals, weakConcepts, courseTotals];
    for (const read of reads) read.mockRejectedValueOnce(broken);

    renderDashboard();

    await waitFor(() => {
      expect(screen.getAllByRole("alert")).toHaveLength(1);
      expect(screen.getByRole("alert")).toHaveTextContent("数据库读不出来");
    });
    fireEvent.click(within(screen.getByRole("alert")).getByRole("button", { name: "重试" }));

    await waitFor(() => expect(screen.queryByRole("alert")).not.toBeInTheDocument());
    for (const read of reads) expect(read).toHaveBeenCalledTimes(2);
    expect(await screen.findByText("申论课程")).toBeInTheDocument();
  });

  it("shows and retries a continue-learning query error", async () => {
    continueLearning
      .mockRejectedValueOnce(new Error("续学记录读取失败"))
      .mockResolvedValueOnce([
        {
          course_id: "c1",
          course_name: "申论课程",
          video_id: "v-last",
          video_title: "第三讲 归纳概括.mp4",
          last_ts: Date.now(),
        },
      ]);
    renderDashboard();

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("续学记录读取失败");
    expect(screen.queryByText("第三讲 归纳概括")).not.toBeInTheDocument();

    fireEvent.click(within(alert).getByRole("button", { name: "重试" }));
    expect(await screen.findByText("第三讲 归纳概括")).toBeInTheDocument();
    expect(continueLearning).toHaveBeenCalledTimes(2);
  });

  it("does not report an empty review queue when the due-count query fails", async () => {
    countDue
      .mockRejectedValueOnce(new Error("复习计划读取失败"))
      .mockResolvedValueOnce(0);
    renderDashboard();

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("复习计划读取失败");
    expect(screen.queryByText("今天没有到期卡片")).not.toBeInTheDocument();
    expect(screen.queryByText(/还没有排期中的卡片/)).not.toBeInTheDocument();

    fireEvent.click(within(alert).getByRole("button", { name: "重试" }));
    expect(await screen.findByText("今天没有到期卡片")).toBeInTheDocument();
    expect(countDue).toHaveBeenCalledTimes(2);
  });

  it("does not show zero-value study statistics when daily totals fail", async () => {
    dailyTotals
      .mockRejectedValueOnce(new Error("学习统计读取失败"))
      .mockResolvedValueOnce([
        { day: today, watched_ms: 1_800_000, reviews: 0, good_reviews: 0 },
      ]);
    renderDashboard();

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("学习统计读取失败");
    expect(screen.queryByRole("group", { name: "学习统计" })).not.toBeInTheDocument();
    expect(screen.queryByText("今天尚未学习")).not.toBeInTheDocument();
    expect(
      screen.queryByRole("group", { name: "最近 26 周学习热力图" }),
    ).not.toBeInTheDocument();

    fireEvent.click(within(alert).getByRole("button", { name: "重试" }));
    const stats = await screen.findByRole("group", { name: "学习统计" });
    expect(within(stats).getByRole("region", { name: "今日学习" })).toHaveTextContent(
      "30 分钟",
    );
    expect(dailyTotals).toHaveBeenCalledTimes(2);
  });

  it("does not report an empty course list when course statistics fail", async () => {
    courseTotals
      .mockRejectedValueOnce(new Error("课程统计读取失败"))
      .mockResolvedValueOnce([
        { course_id: "c1", watched_ms: 3_600_000, last_ts: Date.now() },
      ]);
    renderDashboard();

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("课程统计读取失败");
    expect(screen.queryByText(/还没有学习记录/)).not.toBeInTheDocument();
    expect(screen.queryByText("申论课程")).not.toBeInTheDocument();

    fireEvent.click(within(alert).getByRole("button", { name: "重试" }));
    expect(await screen.findByText("申论课程")).toBeInTheDocument();
    expect(courseTotals).toHaveBeenCalledTimes(2);
  });
});
