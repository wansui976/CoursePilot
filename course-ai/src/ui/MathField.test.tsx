import "@testing-library/jest-dom/vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { MathField } from "./MathField";

vi.mock("@/lib/mathlive", () => ({ loadMathlive: () => Promise.reject(new Error("offline")) }));

describe("MathField", () => {
  it("加载不了公式输入框就退回普通输入框，回车照样交给上层", async () => {
    const onChange = vi.fn();
    const onEnter = vi.fn();
    render(<MathField label="填在这里" value="" onChange={onChange} onEnter={onEnter} />);
    const input = await screen.findByRole("textbox", { name: "填在这里" });
    fireEvent.change(input, { target: { value: "1/2" } });
    expect(onChange).toHaveBeenCalledWith("1/2");
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onEnter).toHaveBeenCalled();
  });
});
