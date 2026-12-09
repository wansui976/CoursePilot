import "@testing-library/jest-dom/vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it } from "vitest";
import i18n from "@/i18n";
import { useNoteTemplates } from "@/stores/noteTemplates";
import { NoteStampGroup } from "./NoteStampGroup";

describe("记笔记的模板", () => {
  beforeEach(async () => {
    await i18n.changeLanguage("zh-CN");
    localStorage.clear();
    useNoteTemplates.setState({ stamp: "{{time}} ", frame: "{{time}} " });
  });

  it("改完离开输入框就存下，并按示例写出效果", () => {
    render(<NoteStampGroup />);
    const input = screen.getByLabelText("「记一笔」写成");
    fireEvent.change(input, { target: { value: "{{time}} {{chapter}}：" } });
    expect(screen.getByTestId("stamp-template-preview")).toHaveTextContent("▶ 07:32 学习率：步子迈多大：");
    fireEvent.blur(input);
    expect(useNoteTemplates.getState().stamp).toBe("{{time}} {{chapter}}：");
    expect(localStorage.getItem("course-ai-stamp-template")).toBe("{{time}} {{chapter}}：");
    fireEvent.click(screen.getByRole("button", { name: "恢复默认" }));
    expect(useNoteTemplates.getState().stamp).toBe("{{time}} ");
    expect(localStorage.getItem("course-ai-stamp-template")).toBeNull();
  });

  it("列出能用的占位符", () => {
    render(<NoteStampGroup />);
    expect(screen.getByText("{{sentence}}")).toBeInTheDocument();
    expect(screen.getByText(/正在讲的那句/)).toBeInTheDocument();
  });
});
