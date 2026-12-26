import { useRef } from "react";
import { render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useClauseBreak } from "./clauseBreak";

function Sample({ text }: { text: string }) {
  const ref = useRef<HTMLParagraphElement>(null);
  useClauseBreak(ref, text);
  return (
    <p ref={ref} data-testid="text" style={{ fontSize: "20px" }}>
      {text}
    </p>
  );
}

describe("useClauseBreak", () => {
  beforeEach(() => {
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(260);
  });
  afterEach(() => vi.restoreAllMocks());

  it("折两行、标点两边都放得下就在标点后面断，换了句子重算", () => {
    const { rerender } = render(<Sample text="学习率过大时，梯度下降会出现什么现象？" />);
    expect(screen.getByTestId("text")).toHaveClass("break-keep");
    rerender(<Sample text="什么是学习率？" />);
    expect(screen.getByTestId("text")).not.toHaveClass("break-keep");
  });
});
