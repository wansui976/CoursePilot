import "@testing-library/jest-dom/vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { listPlans } = vi.hoisted(() => ({ listPlans: vi.fn() }));
vi.mock("@/lib/ipc", () => ({ ipc: { examPlans: { list: listPlans } } }));

import i18n from "@/i18n";
import { ExamCountdown } from "./ExamCountdown";

const NOW = new Date(2026, 10, 29, 23, 30);

function renderBoard() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <ExamCountdown now={NOW} />
    </QueryClientProvider>,
  );
}

// 后端按日期排好再给。
const plans = (...entries: Array<[string, string]>) =>
  entries
    .map(([name, date], i) => ({ id: `e${i}`, courseIds: ["c1"], name, date }))
    .sort((a, b) => a.date.localeCompare(b.date));

describe("课桌上的考试倒计时", () => {
  beforeEach(async () => {
    await i18n.changeLanguage("zh-CN");
    listPlans.mockReset();
  });

  it("没设考试就不摆", async () => {
    listPlans.mockResolvedValue([]);
    const { container } = renderBoard();
    await waitFor(() => expect(listPlans).toHaveBeenCalled());
    expect(container).toBeEmptyDOMElement();
  });

  it("挑最近一场还没考的，按本地日期算天数：深夜也不会多算一天", async () => {
    listPlans.mockResolvedValue(plans(["期末考试", "2027-01-10"], ["期中考试", "2026-12-22"], ["小测", "2026-11-01"]));
    renderBoard();
    expect(await screen.findByRole("region", { name: "距期中考试还有 23 天" })).toBeInTheDocument();
  });

  it("考试当天写「今天…」，都考完了就收起", async () => {
    listPlans.mockResolvedValue(plans(["线代期中", "2026-11-29"]));
    const { unmount } = renderBoard();
    expect(await screen.findByRole("region", { name: "今天线代期中" })).toBeInTheDocument();
    unmount();
    listPlans.mockResolvedValue(plans(["线代期中", "2026-11-01"]));
    const { container } = renderBoard();
    await waitFor(() => expect(listPlans).toHaveBeenCalledTimes(2));
    expect(container).toBeEmptyDOMElement();
  });
});
