import "@testing-library/jest-dom/vitest";
import "@/i18n";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useState } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ReviewSession } from "./ReviewSession";

const { due, review, mistakes, reviewMistake, prepareVariant, answerVariant, listCourses, listVideos } = vi.hoisted(() => ({
  due: vi.fn(),
  review: vi.fn(),
  mistakes: vi.fn(),
  reviewMistake: vi.fn(),
  prepareVariant: vi.fn(),
  answerVariant: vi.fn(),
  listCourses: vi.fn(),
  listVideos: vi.fn(),
}));
vi.mock("@/lib/ipc", () => ({
  ipc: {
    srs: { due, review, mistakes, reviewMistake, prepareVariant, answerVariant },
    courses: { list: listCourses },
    videos: { list: listVideos },
  },
}));

const DAY = 86_400_000;
const cards = [
  {
    id: "a",
    video_id: "v1",
    course_id: "c1",
    front: "问题一",
    back: "答案一",
    source_ms: 5000,
    question_type: "single",
    options: ["答案一", "干扰项二", "干扰项三", "干扰项四"],
    correct_options: ["答案一"],
    preview_ms: [60_000, 3 * DAY, 8 * DAY, 21 * DAY],
  },
  {
    id: "b",
    video_id: null,
    course_id: null,
    front: "问题二",
    back: "答案二",
    source_ms: null,
    // 长间隔：跨到「个月」「年」这两档。
    preview_ms: [60_000, 45 * DAY, 400 * DAY, 800 * DAY],
  },
];

function deferred() {
  let resolve!: () => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<void>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

function renderSession(onJump = vi.fn(), onClose = vi.fn()) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={qc}>
      <ReviewSession onClose={onClose} onJump={onJump} />
    </QueryClientProvider>,
  );
  return { onJump, onClose };
}

function renderMistakes() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={qc}>
      <ReviewSession onClose={vi.fn()} onJump={vi.fn()} mistakes={{ courseId: null }} />
    </QueryClientProvider>,
  );
}

// 卡片最上面的出处要查课程和视频，两组测试都用得到。
beforeEach(() => {
  listCourses.mockReset().mockResolvedValue([]);
  listVideos.mockReset().mockResolvedValue([]);
});

describe("ReviewSession（错题本）", () => {
  it("错题本里的选择题照样点选作答，普通卡照样翻面", async () => {
    mistakes.mockReset().mockResolvedValue([
      {
        card_id: "a",
        video_id: "v1",
        course_id: "c1",
        front: "问题一",
        back: "答案一",
        source_ms: 5000,
        lapses: 2,
        streak: 0,
        needs_variant: false,
        can_variant: false,
        question_type: "single",
        options: ["答案一", "干扰项二", "干扰项三"],
        correct_options: ["答案一"],
      },
      {
        card_id: "b",
        video_id: null,
        course_id: null,
        front: "问题二",
        back: "答案二",
        source_ms: null,
        lapses: 1,
        streak: 0,
        needs_variant: false,
        can_variant: false,
        question_type: null,
        options: null,
        correct_options: null,
      },
    ]);
    reviewMistake.mockReset().mockResolvedValue(undefined);
    prepareVariant.mockReset().mockResolvedValue(null);
    renderMistakes();

    expect(await screen.findByText("问题一")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /选项 B/ }));
    fireEvent.click(screen.getByRole("button", { name: /提交答案/ }));
    expect(screen.getByText("回答不正确")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /重来/ }));
    await waitFor(() => expect(reviewMistake).toHaveBeenCalledWith("a", 1));

    expect(await screen.findByText("问题二")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /选项 A/ })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /显示答案/ }));
    expect(screen.getByText("答案二")).toBeInTheDocument();
  });
});

describe("ReviewSession", () => {
  beforeEach(() => {
    due.mockReset().mockResolvedValue(cards);
    review.mockReset().mockResolvedValue(undefined);
    prepareVariant.mockReset().mockResolvedValue(null);
    answerVariant.mockReset().mockResolvedValue({ won: true });
  });

  it("卡片最上面写出处：课程、哪一讲、几分几秒；没有出处的卡不写", async () => {
    listCourses.mockResolvedValue([{ id: "c1", name: "机器学习导论", color: null }]);
    listVideos.mockResolvedValue([{ id: "v1", title: "03 梯度下降的直觉" }]);
    renderSession();
    expect(await screen.findByText("机器学习导论")).toBeInTheDocument();
    expect(await screen.findByText("03 梯度下降的直觉")).toBeInTheDocument();
    expect(screen.getByText("00:05")).toBeInTheDocument();
    expect(listVideos).toHaveBeenCalledWith("c1");

    due.mockResolvedValue([cards[1]]);
    renderSession();
    const plain = (await screen.findByText("问题二")).closest(".ca-review-card");
    expect(plain?.querySelector(".ca-review-origin")).toBeNull();
  });

  it("reveals the answer, grades, and advances through the deck", async () => {
    renderSession();
    expect(await screen.findByText("问题一")).toBeInTheDocument();
    expect(screen.getByText("1 / 2")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /选项 A/ }));
    fireEvent.click(screen.getByRole("button", { name: /提交答案/ }));
    expect(screen.getByText("回答正确")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /良好/ }));
    await waitFor(() => expect(review).toHaveBeenCalledWith("a", 3));

    // 进到第二张。
    expect(await screen.findByText("问题二")).toBeInTheDocument();
    expect(screen.getByText("2 / 2")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /显示答案/ }));
    fireEvent.click(screen.getByRole("button", { name: /容易/ }));
    await waitFor(() => expect(review).toHaveBeenLastCalledWith("b", 4));

    expect(await screen.findByText("复习完成")).toBeInTheDocument();
  });

  it("一进复习就按空格是翻面，不是退出（焦点不在「退出」按钮上）", async () => {
    due.mockResolvedValue([cards[1]]);
    const onClose = vi.fn();
    renderSession(vi.fn(), onClose);
    expect(await screen.findByText("问题二")).toBeInTheDocument();
    const target = document.activeElement ?? document.body;
    fireEvent.keyDown(target, { key: " " });
    expect(await screen.findByRole("button", { name: /良好/ })).toBeInTheDocument();
    expect(onClose).not.toHaveBeenCalled();
  });

  it("waits for the grade write and ignores duplicate submissions", async () => {
    const pending = deferred();
    review.mockReturnValueOnce(pending.promise);
    renderSession();
    await screen.findByText("问题一");
    fireEvent.click(screen.getByRole("button", { name: /选项 A/ }));
    fireEvent.click(screen.getByRole("button", { name: /提交答案/ }));

    const grade = screen.getByRole("button", { name: /良好/ });
    fireEvent.click(grade);
    fireEvent.click(grade);

    await waitFor(() => expect(review).toHaveBeenCalledTimes(1));
    expect(screen.getByText("问题一")).toBeInTheDocument();
    expect(grade).toBeDisabled();

    pending.resolve();
    expect(await screen.findByText("问题二")).toBeInTheDocument();
  });

  it("blocks every exit path while a grade write is pending", async () => {
    const pending = deferred();
    review.mockReturnValueOnce(pending.promise);

    function Harness() {
      const [open, setOpen] = useState(false);
      const qc = new QueryClient({
        defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
      });
      return (
        <QueryClientProvider client={qc}>
          <button type="button" onClick={() => setOpen(true)}>
            开始复习
          </button>
          {open && <ReviewSession onClose={() => setOpen(false)} onJump={vi.fn()} />}
        </QueryClientProvider>
      );
    }

    render(<Harness />);
    fireEvent.click(screen.getByRole("button", { name: "开始复习" }));
    await screen.findByText("问题一");
    fireEvent.click(screen.getByRole("button", { name: /选项 A/ }));
    fireEvent.click(screen.getByRole("button", { name: /提交答案/ }));
    fireEvent.click(screen.getByRole("button", { name: /良好/ }));

    const exit = screen.getByRole("button", { name: "退出复习" });
    await waitFor(() => expect(exit).toBeDisabled());
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.getByRole("dialog", { name: "复习" })).toBeInTheDocument();

    pending.resolve();
    await screen.findByText("问题二");
    expect(exit).toBeEnabled();
    fireEvent.click(exit);
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  });

  it("loads a fresh due deck when a closed session is opened again", async () => {
    due.mockResolvedValueOnce(cards).mockResolvedValueOnce([cards[1]]);

    function Harness() {
      const [open, setOpen] = useState(false);
      const qc = new QueryClient({
        defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
      });
      return (
        <QueryClientProvider client={qc}>
          <button type="button" onClick={() => setOpen(true)}>
            开始复习
          </button>
          {open && <ReviewSession onClose={() => setOpen(false)} onJump={vi.fn()} />}
        </QueryClientProvider>
      );
    }

    render(<Harness />);
    const opener = screen.getByRole("button", { name: "开始复习" });
    fireEvent.click(opener);
    await screen.findByText("问题一");
    fireEvent.click(screen.getByRole("button", { name: /选项 A/ }));
    fireEvent.click(screen.getByRole("button", { name: /提交答案/ }));
    fireEvent.click(screen.getByRole("button", { name: /良好/ }));
    await screen.findByText("问题二");
    fireEvent.click(screen.getByRole("button", { name: "退出复习" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());

    fireEvent.click(opener);
    expect(await screen.findByText("问题二")).toBeInTheDocument();
    expect(screen.queryByText("问题一")).not.toBeInTheDocument();
    expect(due).toHaveBeenCalledTimes(2);
  });

  it("keeps the current card visible when saving a grade fails", async () => {
    review.mockRejectedValueOnce(new Error("database locked"));
    renderSession();
    await screen.findByText("问题一");
    fireEvent.click(screen.getByRole("button", { name: /选项 A/ }));
    fireEvent.click(screen.getByRole("button", { name: /提交答案/ }));
    fireEvent.click(screen.getByRole("button", { name: /良好/ }));

    expect(await screen.findByRole("alert")).toHaveTextContent("database locked");
    expect(screen.getByText("问题一")).toBeInTheDocument();

    review.mockResolvedValueOnce(undefined);
    fireEvent.click(screen.getByRole("button", { name: /良好/ }));
    expect(await screen.findByText("问题二")).toBeInTheDocument();
  });

  it("每个评分档都写着按下去会推到多久之后", async () => {
    renderSession();
    await screen.findByText("问题一");
    fireEvent.click(screen.getByRole("button", { name: /选项 A/ }));
    fireEvent.click(screen.getByRole("button", { name: /提交答案/ }));

    // 后端给的四个间隔原样呈现，前端不另算——这四个数就是按下去会发生的事。
    expect(screen.getByRole("button", { name: /重来/ })).toHaveTextContent("1 分钟");
    expect(screen.getByRole("button", { name: /困难/ })).toHaveTextContent("3 天");
    expect(screen.getByRole("button", { name: /良好/ })).toHaveTextContent("8 天");
    expect(screen.getByRole("button", { name: /容易/ })).toHaveTextContent("21 天");
    // 读屏也要听得到后果，而不只是一个「容易」。
    expect(
      screen.getByRole("button", { name: "容易，下次复习在 21 天后" }),
    ).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /良好/ }));
    await screen.findByText("问题二");
    fireEvent.click(screen.getByRole("button", { name: /显示答案/ }));
    // 长间隔换算成月和年，40 天与 70 天不该都显示成「1 个月」。
    expect(screen.getByRole("button", { name: /困难/ })).toHaveTextContent("1.5 个月");
    expect(screen.getByRole("button", { name: /良好/ })).toHaveTextContent("1.1 年");
    expect(screen.getByRole("button", { name: /容易/ })).toHaveTextContent("2.2 年");
  });

  it("后端没给间隔时照样能打分，不会瞎写一个数字", async () => {
    due.mockResolvedValue([{ ...cards[1], preview_ms: undefined }]);
    renderSession();
    await screen.findByText("问题二");
    fireEvent.click(screen.getByRole("button", { name: /显示答案/ }));

    const good = screen.getByRole("button", { name: "良好" });
    expect(good).toHaveTextContent(/^良好3$/);
    fireEvent.click(good);
    await waitFor(() => expect(review).toHaveBeenCalledWith("b", 3));
  });

  it("翻到下一张会重播进场动画，展开答案不会在原地闪", async () => {
    renderSession();
    await screen.findByText("问题一");
    const first = screen.getByText("问题一").closest(".ca-card-enter");
    expect(first).not.toBeNull();

    fireEvent.click(screen.getByRole("button", { name: /选项 A/ }));
    fireEvent.click(screen.getByRole("button", { name: /提交答案/ }));
    // 展开答案换的是内容不是卡：卡片节点必须还是同一个，否则整张会重新淡入一次。
    expect(screen.getByText("问题一").closest(".ca-card-enter")).toBe(first);
    // 答案与四个评分档一起淡入，而不是「啪」地把卡片撑长。
    expect(
      screen.getByRole("button", { name: /良好/ }).closest(".ca-reveal-enter"),
    ).not.toBeNull();

    fireEvent.click(screen.getByRole("button", { name: /良好/ }));
    await screen.findByText("问题二");
    // 换卡则必须是新节点——key 绑的是卡片 id，重挂才会重播动画。
    expect(screen.getByText("问题二").closest(".ca-card-enter")).not.toBe(first);
  });

  it("offers 回看出处 for a card with a source and jumps on click", async () => {
    const onJump = vi.fn();
    renderSession(onJump);
    await screen.findByText("问题一");
    fireEvent.click(screen.getByRole("button", { name: /选项 A/ }));
    fireEvent.click(screen.getByRole("button", { name: /提交答案/ }));

    fireEvent.click(screen.getByRole("button", { name: /回看出处/ }));
    expect(onJump).toHaveBeenCalledWith(cards[0]);
  });

  it("selects an option by letter and submits with the space key", async () => {
    renderSession();
    await screen.findByText("问题一");
    fireEvent.keyDown(window, { key: "ArrowRight" });
    expect(screen.getByRole("button", { name: /选项 A/ })).toHaveAttribute(
      "aria-pressed",
      "false",
    );
    fireEvent.keyDown(window, { key: "a" });
    expect(screen.getByRole("button", { name: /选项 A/ })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    fireEvent.keyDown(window, { key: " " });
    expect(screen.getByText("回答正确")).toBeInTheDocument();
  });

  it("leaves Cmd/Ctrl letter shortcuts alone instead of picking an option", async () => {
    renderSession();
    await screen.findByText("问题一");
    const copy = fireEvent.keyDown(window, { key: "c", metaKey: true });
    const selectAll = fireEvent.keyDown(window, { key: "a", ctrlKey: true });
    // 没被拦下：系统的复制、全选照常。
    expect(copy).toBe(true);
    expect(selectAll).toBe(true);
    for (const letter of ["A", "C"]) {
      expect(screen.getByRole("button", { name: new RegExp(`选项 ${letter}`) })).toHaveAttribute(
        "aria-pressed",
        "false",
      );
    }
  });

  it("keeps the submit label readable and shows explicit incorrect feedback", async () => {
    renderSession();
    await screen.findByText("问题一");
    const submit = screen.getByRole("button", { name: /提交答案/ });
    // 实色强调按钮的字用 --on-accent，不继承页面文字色——否则蓝底上是深色字，看不清。
    expect(submit).toHaveClass("text-[var(--on-accent)]");
    expect(submit).toBeDisabled();

    const wrongOption = screen.getByRole("button", { name: /选项 B/ });
    const wrongMarker = wrongOption.firstElementChild as HTMLElement;
    fireEvent.click(wrongOption);
    // 选中还没判：字母块是中性的墨色实心块（选中态不用主题色），字用卡片底色反白。
    expect(wrongMarker).toHaveClass(
      "bg-[var(--text-strong)]",
      "!text-[var(--surface-card)]",
    );
    expect(submit).toBeEnabled();
    fireEvent.click(submit);

    expect(screen.getByText("回答不正确")).toBeInTheDocument();
    expect(screen.getByText("正确答案")).toBeInTheDocument();
    expect(screen.getByText("你的选择")).toBeInTheDocument();
    expect(wrongMarker).toHaveClass(
      "bg-[var(--status-err)]",
      "!text-[var(--on-status-err)]",
    );
    expect(
      (screen.getByRole("button", { name: /选项 A/ }).firstElementChild as HTMLElement),
    ).toHaveClass(
      "bg-[var(--status-ok)]",
      "!text-[var(--on-status-ok)]",
    );
  });

  it("supports multiple-choice selection and leaves focused option space alone", async () => {
    due.mockResolvedValue([
      {
        id: "multi",
        video_id: "v1",
        course_id: "c1",
        front: "哪些是质数？",
        back: "2、3\n质数只能被 1 和自身整除。",
        source_ms: null,
        question_type: "multi",
        options: ["2", "3", "4", "6"],
        correct_options: ["2", "3"],
      },
    ]);
    renderSession();
    await screen.findByText("哪些是质数？");

    const first = screen.getByRole("button", { name: "选项 A：2" });
    first.focus();
    fireEvent.keyDown(first, { key: " " });
    expect(screen.queryByText("回答正确")).not.toBeInTheDocument();

    fireEvent.click(first);
    fireEvent.click(screen.getByRole("button", { name: "选项 B：3" }));
    fireEvent.click(screen.getByRole("button", { name: /提交答案/ }));
    expect(screen.getByText("回答正确")).toBeInTheDocument();
  });

  it("keeps cards without choice metadata on the original reveal flow", async () => {
    due.mockResolvedValue([cards[1]]);
    renderSession();
    await screen.findByText("问题二");
    const reveal = screen.getByRole("button", { name: /显示答案/ });
    // 翻面是次要按钮（默认样式、按文字宽），空格键同样能翻。
    expect(reveal).toHaveClass("bg-[var(--surface-card)]", "text-[var(--text-strong)]");
    expect(reveal).not.toHaveClass("w-full");
    fireEvent.keyDown(window, { key: " " });
    expect(screen.getByText("答案二")).toBeInTheDocument();
  });

  it("shows an empty message when nothing is due", async () => {
    due.mockResolvedValue([]);
    renderSession();
    expect(
      await screen.findByText("今天没有待复习的卡片"),
    ).toBeInTheDocument();
  });

  it("shows a retry state when loading due cards fails", async () => {
    due.mockRejectedValueOnce(new Error("database unavailable")).mockResolvedValueOnce([]);
    renderSession();

    expect(await screen.findByRole("alert")).toHaveTextContent("database unavailable");
    expect(screen.queryByText("今天没有待复习的卡片")).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    expect(await screen.findByText("今天没有待复习的卡片")).toBeInTheDocument();
    expect(due).toHaveBeenCalledTimes(2);
  });

  it("traps focus in the modal and restores it after Escape", async () => {
    function Harness() {
      const [open, setOpen] = useState(false);
      const qc = new QueryClient({
        defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
      });
      return (
        <QueryClientProvider client={qc}>
          <button type="button" onClick={() => setOpen(true)}>
            开始复习
          </button>
          {open && <ReviewSession onClose={() => setOpen(false)} onJump={vi.fn()} />}
        </QueryClientProvider>
      );
    }

    render(<Harness />);
    const opener = screen.getByRole("button", { name: "开始复习" });
    opener.focus();
    fireEvent.click(opener);

    const dialog = await screen.findByRole("dialog", { name: "复习" });
    expect(dialog).toHaveAttribute("aria-modal", "true");
    const exit = screen.getByRole("button", { name: "退出复习" });
    // 焦点在整屏容器上，不在「退出」上：否则按提示的空格去翻面，按下的是退出。
    await waitFor(() => expect(dialog).toHaveFocus());

    await screen.findByText("问题一");
    fireEvent.click(screen.getByRole("button", { name: /选项 A/ }));
    const submit = screen.getByRole("button", { name: /提交答案/ });
    submit.focus();
    fireEvent.keyDown(submit, { key: "Tab" });
    expect(exit).toHaveFocus();

    fireEvent.keyDown(document, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    await waitFor(() => expect(opener).toHaveFocus());
  });
});

describe("错题变式", () => {
  const variant = {
    id: "variant-1",
    changed: "number",
    question: {
      type: "single",
      stem: "学习率从 0.1 改成 0.2，第一步迈多大？",
      options: ["0.4", "0.8", "1.6"],
      answer: "0.8",
      explanation: "步长是学习率乘梯度。",
      ref_ms: 9000,
    },
  };

  beforeEach(() => {
    due.mockReset().mockResolvedValue([cards[1], { ...cards[1], id: "c", front: "问题三" }]);
    review.mockReset().mockResolvedValue(undefined);
    prepareVariant.mockReset().mockImplementation(async (id: string) => (id === "b" ? variant : null));
    answerVariant.mockReset().mockResolvedValue({ won: true });
  });

  async function rate(name: RegExp) {
    fireEvent.click(await screen.findByRole("button", { name: /显示答案/ }));
    fireEvent.click(screen.getByRole("button", { name }));
  }

  it("评完「良好」接着出变式，做对了盖「赢回来了」，按「继续」到下一张", async () => {
    renderSession();
    await screen.findByText("问题二");
    await rate(/良好/);
    expect(await screen.findByText("换了数字，同一个道理")).toBeInTheDocument();
    expect(review).toHaveBeenCalledWith("b", 3);
    // 变式做完之前，数字键不再给原题打分，评分按钮也收起来了。
    fireEvent.keyDown(document.body, { key: "1" });
    expect(review).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("button", { name: /重来/ })).not.toBeInTheDocument();
    // 字母键选选项。
    fireEvent.keyDown(document.body, { key: "b" });
    await waitFor(() => expect(answerVariant).toHaveBeenCalledWith("variant-1", "correct", null, "B. 0.8"));
    expect((await screen.findAllByText("赢回来了")).length).toBeGreaterThan(0);
    expect(screen.getByText("步长是学习率乘梯度。")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "继续" }));
    expect(await screen.findByText("问题三")).toBeInTheDocument();
    expect(prepareVariant).toHaveBeenLastCalledWith("c");
  });

  it("错题本里点选答对之后也接着出变式，原题的选项收起来", async () => {
    mistakes.mockReset().mockResolvedValue([
      {
        card_id: "b",
        video_id: "v1",
        course_id: "c1",
        front: "问题二",
        back: "答案二",
        source_ms: 5000,
        lapses: 1,
        streak: 2,
        needs_variant: false,
        can_variant: false,
        question_type: "single",
        options: ["干扰项一", "答案二"],
        correct_options: ["答案二"],
      },
    ]);
    reviewMistake.mockReset().mockResolvedValue(undefined);
    renderMistakes();
    await screen.findByText("问题二");
    fireEvent.click(screen.getByRole("button", { name: /选项 B/ }));
    fireEvent.click(screen.getByRole("button", { name: /提交答案/ }));
    fireEvent.click(screen.getByRole("button", { name: /良好/ }));
    expect(await screen.findByText("换了数字，同一个道理")).toBeInTheDocument();
    expect(reviewMistake).toHaveBeenCalledWith("b", 3);
    expect(screen.queryByRole("button", { name: /干扰项一/ })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /0\.8/ }));
    await waitFor(() => expect(answerVariant).toHaveBeenCalledWith("variant-1", "correct", null, "B. 0.8"));
    expect((await screen.findAllByText("赢回来了")).length).toBeGreaterThan(0);
  });

  it("没做对就说错题再留一阵；猜对的另有说法", async () => {
    answerVariant.mockResolvedValue({ won: false });
    renderSession();
    await screen.findByText("问题二");
    await rate(/良好/);
    fireEvent.click(await screen.findByRole("button", { name: "猜的" }));
    fireEvent.click(screen.getByRole("button", { name: /0\.8/ }));
    await waitFor(() => expect(answerVariant).toHaveBeenCalledWith("variant-1", "correct", "guess", "B. 0.8"));
    expect(await screen.findByText("这道是猜对的，错题再留一阵。")).toBeInTheDocument();
    expect(screen.queryByText("赢回来了")).not.toBeInTheDocument();
  });

  it("评「重来」「困难」不出变式，照旧换下一张", async () => {
    renderSession();
    await screen.findByText("问题二");
    await rate(/困难/);
    expect(await screen.findByText("问题三")).toBeInTheDocument();
    expect(answerVariant).not.toHaveBeenCalled();
  });

  it("还在出题时等着，出不了就照旧换下一张", async () => {
    let finish!: (value: null) => void;
    prepareVariant.mockImplementation((id: string) =>
      id === "b" ? new Promise((resolve) => (finish = resolve)) : Promise.resolve(null),
    );
    renderSession();
    await screen.findByText("问题二");
    await rate(/良好/);
    expect(await screen.findByText("正在出一道变式题")).toBeInTheDocument();
    finish(null);
    expect(await screen.findByText("问题三")).toBeInTheDocument();
  });

  it("不想等、不想做都能「下次再做」", async () => {
    prepareVariant.mockImplementation((id: string) => (id === "b" ? new Promise(() => {}) : Promise.resolve(null)));
    renderSession();
    await screen.findByText("问题二");
    await rate(/容易/);
    fireEvent.click(await screen.findByRole("button", { name: "下次再做" }));
    expect(await screen.findByText("问题三")).toBeInTheDocument();
    expect(answerVariant).not.toHaveBeenCalled();
  });

  it("记不下结果时写出原因，能重试也能先继续", async () => {
    answerVariant.mockRejectedValueOnce(new Error("数据库忙"));
    renderSession();
    await screen.findByText("问题二");
    await rate(/良好/);
    fireEvent.click(await screen.findByRole("button", { name: /0\.8/ }));
    expect(await screen.findByText(/数据库忙/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "继续" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    expect((await screen.findAllByText("赢回来了")).length).toBeGreaterThan(0);
    expect(answerVariant).toHaveBeenCalledTimes(2);
  });
});
