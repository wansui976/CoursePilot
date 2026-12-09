import "@testing-library/jest-dom/vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "@/i18n";
import { FrameCropDialog } from "./FrameCropDialog";

describe("框选截图", () => {
  beforeEach(async () => {
    await i18n.changeLanguage("zh-CN");
    URL.createObjectURL = vi.fn(() => "blob:frame");
    URL.revokeObjectURL = vi.fn();
  });

  function stage() {
    const element = screen.getByTestId("crop-stage");
    element.getBoundingClientRect = () =>
      ({ left: 100, top: 50, width: 400, height: 225, right: 500, bottom: 275, x: 100, y: 50 }) as DOMRect;
    return element;
  }

  it("拖出一块才能插入选中的部分，交出去的是画面里的比例", () => {
    const onInsert = vi.fn();
    render(<FrameCropDialog image={new Blob(["x"])} onCancel={vi.fn()} onInsert={onInsert} />);
    const insert = screen.getByRole("button", { name: "插入选中的部分" });
    expect(insert).toBeDisabled();
    const area = stage();
    fireEvent.pointerDown(area, { button: 0, clientX: 500, clientY: 275, pointerId: 1 });
    fireEvent.pointerMove(area, { clientX: 300, clientY: 140, pointerId: 1 });
    fireEvent.pointerUp(area, { clientX: 300, clientY: 140, pointerId: 1 });
    expect(insert).toBeEnabled();
    fireEvent.click(insert);
    expect(onInsert).toHaveBeenCalledWith({ x: 0.5, y: 0.4, w: 0.5, h: 0.6 });
  });

  it("点一下不算选区；整张照样能插", () => {
    const onInsert = vi.fn();
    render(<FrameCropDialog image={new Blob(["x"])} onCancel={vi.fn()} onInsert={onInsert} />);
    const area = stage();
    fireEvent.pointerDown(area, { button: 0, clientX: 200, clientY: 100, pointerId: 1 });
    fireEvent.pointerUp(area, { clientX: 202, clientY: 101, pointerId: 1 });
    expect(screen.getByRole("button", { name: "插入选中的部分" })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "整张插入" }));
    expect(onInsert).toHaveBeenCalledWith(null);
  });

  it("没有画面就不打开", () => {
    render(<FrameCropDialog image={null} onCancel={vi.fn()} onInsert={vi.fn()} />);
    expect(screen.queryByRole("dialog")).toBeNull();
  });
});
