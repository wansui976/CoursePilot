import "@/i18n";
import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { MathEditor } from "./MathEditor";

function setup(draft = { latex: "", display: false, pos: null as number | null, rect: null }) {
  const onSubmit = vi.fn();
  const onCancel = vi.fn();
  render(<MathEditor draft={draft} onSubmit={onSubmit} onCancel={onCancel} />);
  return { onSubmit, onCancel, source: screen.getByRole("textbox") };
}

describe("MathEditor", () => {
  it("previews as you type and inserts on Enter", () => {
    const { onSubmit, source } = setup();
    expect(screen.getByText("打上 LaTeX，这里跟着画出来")).toBeTruthy();
    fireEvent.change(source, { target: { value: " \\frac{a}{b} " } });
    expect(document.querySelector(".ca-math-editor-preview .katex")).not.toBeNull();
    fireEvent.keyDown(source, { key: "Enter" });
    expect(onSubmit).toHaveBeenCalledWith("\\frac{a}{b}", false);
  });

  it("says when the LaTeX can't be drawn yet, and Shift+Enter adds a line", () => {
    const { onSubmit, source } = setup();
    fireEvent.change(source, { target: { value: "\\frac{a" } });
    expect(screen.getByText(/画不出来/)).toBeTruthy();
    fireEvent.keyDown(source, { key: "Enter", shiftKey: true });
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it("edits an existing formula, can switch it onto its own line, and Esc cancels", () => {
    const { onSubmit, onCancel, source } = setup({ latex: "x^2", display: false, pos: 3, rect: null });
    expect((source as HTMLTextAreaElement).value).toBe("x^2");
    fireEvent.click(screen.getByLabelText("单独一行"));
    fireEvent.click(screen.getByRole("button", { name: "更新" }));
    expect(onSubmit).toHaveBeenCalledWith("x^2", true);
    fireEvent.keyDown(source, { key: "Escape" });
    expect(onCancel).toHaveBeenCalled();
  });
});
