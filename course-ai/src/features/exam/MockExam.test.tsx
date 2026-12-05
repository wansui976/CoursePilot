import "@testing-library/jest-dom/vitest";
import "@/i18n";
import i18n from "@/i18n";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ExamAttempt, ExamPreview, ExamRecord, ExamSummary } from "@/lib/ipc";
import { MockExamPanel } from "./MockExamPanel";
import { ExamAnswering } from "./ExamAnswering";
import { ExamGraded } from "./ExamGraded";

const mockExam = vi.hoisted(() => ({
  preview: vi.fn(),
  creating: vi.fn(),
  create: vi.fn(),
  cancelCreate: vi.fn(),
  list: vi.fn(),
  history: vi.fn(),
  get: vi.fn(),
  attempts: vi.fn(),
  attempt: vi.fn(),
  open: vi.fn(),
  save: vi.fn(),
  submit: vi.fn(),
  grade: vi.fn(),
  grading: vi.fn(),
  listenGrade: vi.fn(),
  selfGrade: vi.fn(),
  rename: vi.fn(),
  remove: vi.fn(),
  followupSpec: vi.fn(),
}));
const videos = vi.hoisted(() => ({ list: vi.fn() }));
vi.mock("@/lib/ipc", () => ({ ipc: { mockExam, videos } }));

function wrap(children: ReactNode) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  return render(<QueryClientProvider client={client}>{children}</QueryClientProvider>);
}

const exam: ExamRecord = {
  id: "e1",
  course_id: "c1",
  title: "线性代数模拟卷（一）",
  spec: { title: "", video_ids: [], duration_min: 30, mix: "standard", focus_weak: true, ai_fill: true },
  paper: {
    lectures: [
      { video_id: "v1", title: "行列式", index: 1, duration_ms: 3_600_000 },
      { video_id: "v2", title: "矩阵", index: 2, duration_ms: 3_000_000 },
    ],
    notes: [],
    sections: [
      {
        kind: "single",
        items: [
          {
            key: "i1",
            kind: "single",
            points: 4,
            origin: "bank",
            refs: [{ video_id: "v1", ms: 125_000 }],
            question: { type: "single", stem: "二阶行列式 ad−bc 叫什么？", options: ["迹", "行列式", "秩", "范数"], answer: "行列式" },
          },
        ],
      },
      {
        kind: "short",
        items: [
          {
            key: "i2",
            kind: "short",
            points: 10,
            origin: "bank",
            refs: [{ video_id: "v2", ms: 600_000 }],
            question: {
              type: "short",
              stem: "说说矩阵乘法为什么不满足交换律。",
              answer: "AB 与 BA 维数可能不同；即使同维结果也一般不同。",
              key_points: ["维数可能不匹配", "同维也一般不相等"],
            },
          },
        ],
      },
    ],
  },
  duration_min: 30,
  total_points: 14,
  created_at: 1_700_000_000_000,
  updated_at: 1_700_000_000_000,
};

function attempt(patch: Partial<ExamAttempt> = {}): ExamAttempt {
  return {
    id: "a1",
    exam_id: "e1",
    started_at: 1_700_000_100_000,
    elapsed_ms: 0,
    answers: {},
    submitted_at: null,
    grading: null,
    score: null,
    status: "in_progress",
    updated_at: 1_700_000_100_000,
    ...patch,
  };
}

const summary: ExamSummary = {
  id: "e1",
  course_id: "c1",
  title: exam.title,
  duration_min: 30,
  total_points: 14,
  created_at: Date.now() - 3_600_000,
  item_count: 2,
  sections: [
    ["single", 1],
    ["short", 1],
  ],
  spec: exam.spec,
  attempts: 1,
  latest: { id: "a1", status: "graded", score: 11.5, started_at: 0, submitted_at: 1, elapsed_ms: 900_000 },
  best_score: 11.5,
};

const preview: ExamPreview = {
  lectures: [
    { video_id: "v1", title: "行列式", index: 1, questions: 12, weakness: 0.2, in_mistake_book: 1, topup: false },
    { video_id: "v2", title: "矩阵", index: 2, questions: 0, weakness: 0, in_mistake_book: 0, topup: true },
  ],
  plan: {
    counts: { single: 6, short: 2 },
    cells: [
      { video_id: "v1", kind: "single", count: 4 },
      { video_id: "v2", kind: "single", count: 2 },
      { video_id: "v1", kind: "short", count: 1 },
      { video_id: "v2", kind: "short", count: 1 },
    ],
    points: { each: { single: 10 }, subjective: [18, 22], total: 100 },
    minutes: 24,
  },
  synthesis: false,
  empty: false,
  notes: ["第 2 讲还没有题：打开「AI 补题」会先给它们各出一套"],
};

beforeEach(async () => {
  vi.clearAllMocks();
  await i18n.changeLanguage("zh-CN");
  mockExam.creating.mockResolvedValue(false);
  mockExam.history.mockResolvedValue([]);
  mockExam.list.mockResolvedValue([summary]);
  mockExam.preview.mockResolvedValue(preview);
  mockExam.save.mockResolvedValue(Date.now());
  mockExam.listenGrade.mockResolvedValue(() => {});
  mockExam.grading.mockResolvedValue(false);
  mockExam.grade.mockResolvedValue(false);
  videos.list.mockResolvedValue([
    { id: "v1", title: "行列式", order_index: 0, created_at: 0 },
    { id: "v2", title: "矩阵", order_index: 1, created_at: 0 },
  ]);
});

describe("MockExamPanel", () => {
  it("lists papers with their latest score and builds a blueprint before creating", async () => {
    mockExam.create.mockImplementation(() => new Promise(() => {}));
    wrap(<MockExamPanel courseId="c1" onJump={vi.fn()} />);

    expect(await screen.findByText(exam.title)).toBeInTheDocument();
    expect(screen.getByText("11.5 / 14 分")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "出一张卷子" }));
    const dialog = await screen.findByRole("dialog", { name: "出一张模拟卷" });
    // 细目表：每讲一行，AI 补题的讲打上标记；主观题的分值写成区间。
    const table = await within(dialog).findByRole("table");
    expect(within(table).getByText("AI 补")).toBeInTheDocument();
    expect(within(table).getByText("18–22")).toBeInTheDocument();
    expect(within(dialog).getByText(/8 题 · 100 分/)).toBeInTheDocument();
    expect(within(dialog).getByText(/第 2 讲还没有题/)).toBeInTheDocument();

    // 改时长会重新预览；出卷时把表单交给后端。
    fireEvent.click(within(dialog).getByRole("radio", { name: "90 分钟" }));
    await waitFor(() =>
      expect(mockExam.preview).toHaveBeenLastCalledWith("c1", expect.objectContaining({ duration_min: 90 })),
    );
    const create = within(dialog).getByRole("button", { name: "出卷" });
    await waitFor(() => expect(create).toBeEnabled());
    fireEvent.click(create);
    await waitFor(() =>
      expect(mockExam.create).toHaveBeenCalledWith(
        "c1",
        expect.objectContaining({ duration_min: 90, video_ids: [], mix: "standard" }),
        expect.any(Function),
      ),
    );
    expect(await screen.findByRole("status")).toHaveTextContent("正在出卷");
  });

  it("opens the setup dialog with a spec handed over from the exam countdown", async () => {
    const used = vi.fn();
    wrap(<MockExamPanel courseId="c1" onJump={vi.fn()} initialSpec={{ title: "期中考试模拟卷" }} onInitialSpecUsed={used} />);
    const dialog = await screen.findByRole("dialog", { name: "出一张模拟卷" });
    expect(within(dialog).getByLabelText("卷名")).toHaveValue("期中考试模拟卷");
    expect(used).toHaveBeenCalled();
  });

  it("asks for at least one lecture when picking lectures by hand", async () => {
    wrap(<MockExamPanel courseId="c1" onJump={vi.fn()} />);
    fireEvent.click(await screen.findByRole("button", { name: "出一张卷子" }));
    const dialog = await screen.findByRole("dialog", { name: "出一张模拟卷" });
    await waitFor(() => expect(videos.list).toHaveBeenCalled());
    fireEvent.click(within(dialog).getByRole("radio", { name: "选几讲" }));
    await waitFor(() => expect(within(dialog).getByText("选了 2 / 2 讲")).toBeInTheDocument());
    fireEvent.click(within(dialog).getByRole("button", { name: "清空" }));
    expect(within(dialog).getByText("至少选一讲。")).toBeInTheDocument();
    expect(within(dialog).getByRole("button", { name: "出卷" })).toBeDisabled();
  });
});

describe("ExamAnswering", () => {
  it("records answers and submits them after confirming", async () => {
    const submitted = attempt({ status: "grading", submitted_at: Date.now() });
    mockExam.submit.mockResolvedValue(submitted);
    const onSubmitted = vi.fn();
    wrap(<ExamAnswering exam={exam} attempt={attempt()} onSubmitted={onSubmitted} onExit={vi.fn()} />);

    fireEvent.click(screen.getByRole("radio", { name: /行列式/ }));
    expect(screen.getByRole("radio", { name: /行列式/ })).toHaveAttribute("aria-checked", "true");
    fireEvent.change(screen.getByLabelText("第 2 题的作答"), { target: { value: "维数不一定匹配" } });

    fireEvent.click(screen.getAllByRole("button", { name: "交卷" })[0]);
    const confirm = await screen.findByRole("dialog", { name: "交卷？" });
    expect(confirm).toHaveTextContent("都答完了");
    fireEvent.click(within(confirm).getByRole("button", { name: "交卷" }));

    await waitFor(() => expect(onSubmitted).toHaveBeenCalledWith(submitted));
    const [, answers] = mockExam.submit.mock.calls[0];
    expect(answers.i1.choice).toEqual([1]);
    expect(answers.i2.text).toBe("维数不一定匹配");
  });

  it("covers the paper while paused", async () => {
    wrap(<ExamAnswering exam={exam} attempt={attempt()} onSubmitted={vi.fn()} onExit={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "暂停" }));
    const cover = await screen.findByRole("dialog", { name: "已暂停" });
    expect(cover).toHaveTextContent("还剩 30:00");
    await waitFor(() => expect(mockExam.save).toHaveBeenCalled());
  });
});

describe("ExamGraded", () => {
  it("shows the red-pen score and lets the student grade a written answer against its key points", async () => {
    const graded = attempt({
      status: "needs_self",
      submitted_at: Date.now(),
      elapsed_ms: 900_000,
      answers: { i1: { choice: [2] }, i2: { text: "维数可能不同" } },
      grading: {
        i1: { score: 0, max: 4, status: "wrong", by: "auto", card: "lapse" },
        i2: { score: 0, max: 10, status: "needs_self" },
      },
    });
    mockExam.attempt.mockResolvedValue(graded);
    mockExam.selfGrade.mockResolvedValue({
      ...graded,
      status: "graded",
      score: 5,
      grading: { ...graded.grading, i2: { score: 5, max: 10, status: "partial", by: "self", hits: [true, false] } },
    });
    const onJump = vi.fn();
    wrap(
      <ExamGraded
        exam={exam}
        attempt={graded}
        onClose={vi.fn()}
        onJump={onJump}
        onReport={vi.fn()}
        onRetake={vi.fn()}
        onFollowup={vi.fn()}
      />,
    );

    expect(screen.getByText("已记进错题本")).toBeInTheDocument();
    expect(screen.getByText(/还有 1 道题要你对着要点自己评/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("checkbox", { name: "维数可能不匹配" }));
    fireEvent.click(screen.getByRole("button", { name: "记 5 分" }));
    await waitFor(() => expect(mockExam.selfGrade).toHaveBeenCalledWith("a1", "i2", [true, false], null));
    expect(await screen.findByLabelText("总分 5 / 14")).toHaveTextContent("5");

    fireEvent.click(screen.getByRole("button", { name: /回看 第 1 讲 02:05/ }));
    expect(onJump).toHaveBeenCalledWith("v1", 125_000);
  });
});
