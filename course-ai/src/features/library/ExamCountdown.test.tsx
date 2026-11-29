import "@testing-library/jest-dom/vitest";
import { render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it } from "vitest";
import i18n from "@/i18n";
import { daysUntil, useExam } from "@/stores/exam";
import { ExamCountdown } from "./ExamCountdown";

const NOW = new Date(2026, 10, 29, 23, 30);

describe("考试倒计时", () => {
  beforeEach(async () => {
    await i18n.changeLanguage("zh-CN");
    useExam.setState({ name: "", date: null });
  });

  it("按本地日期算天数：深夜也不会多算一天", () => {
    expect(daysUntil("2026-12-22", NOW)).toBe(23);
    expect(daysUntil("2026-11-29", NOW)).toBe(0);
    expect(daysUntil("2026-11-28", NOW)).toBe(-1);
  });

  it("没设日期、考完了都不摆；设了就写距哪场考试还有几天", () => {
    const { rerender, container } = render(<ExamCountdown now={NOW} />);
    expect(container).toBeEmptyDOMElement();
    useExam.setState({ name: "", date: "2026-12-22" });
    rerender(<ExamCountdown now={NOW} />);
    expect(screen.getByRole("region", { name: "距期末还有 23 天" })).toBeInTheDocument();
    useExam.setState({ name: "线代期中", date: "2026-11-29" });
    rerender(<ExamCountdown now={NOW} />);
    expect(screen.getByRole("region", { name: "今天线代期中" })).toBeInTheDocument();
    useExam.setState({ name: "", date: "2026-11-01" });
    rerender(<ExamCountdown now={NOW} />);
    expect(container).toBeEmptyDOMElement();
  });
});
