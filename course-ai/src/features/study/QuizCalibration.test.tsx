import "@testing-library/jest-dom/vitest";
import "@/i18n";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { QuizCalibration } from "./QuizCalibration";

const { quizCalibration } = vi.hoisted(() => ({ quizCalibration: vi.fn() }));
vi.mock("@/lib/ipc", () => ({ ipc: { srs: { quizCalibration } } }));

function renderIt() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <QuizCalibration />
    </QueryClientProvider>,
  );
}

describe("QuizCalibration", () => {
  it("shows how often each confidence level was right and the plain facts below", async () => {
    quizCalibration.mockResolvedValue([
      { confidence: "sure", answered: 10, correct: 8, partial: 1 },
      { confidence: "unsure", answered: 0, correct: 0, partial: 0 },
      { confidence: "guess", answered: 4, correct: 1, partial: 0 },
    ]);
    renderIt();

    expect(await screen.findByRole("heading", { name: "把握和实际" })).toBeInTheDocument();
    expect(screen.getByText("答对 8/10 · 80%")).toBeInTheDocument();
    expect(screen.getByText("答对 1/4 · 25%")).toBeInTheDocument();
    // 没答过的那一档不画。
    expect(screen.queryByText("不太确定")).toBeNull();
    expect(screen.getByText("标了有把握却没答对 2 次 · 猜对 1 次，都当错题再考")).toBeInTheDocument();
    expect(quizCalibration).toHaveBeenCalledWith(null);
  });

  it("stays hidden until some answer was marked with a confidence", async () => {
    quizCalibration.mockResolvedValue([
      { confidence: "sure", answered: 0, correct: 0, partial: 0 },
      { confidence: "unsure", answered: 0, correct: 0, partial: 0 },
      { confidence: "guess", answered: 0, correct: 0, partial: 0 },
    ]);
    const { container } = renderIt();
    await Promise.resolve();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(container).toBeEmptyDOMElement();
  });
});
