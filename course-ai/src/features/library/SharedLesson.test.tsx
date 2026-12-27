import "@testing-library/jest-dom/vitest";
import "@/i18n";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import SharedLesson from "./SharedLesson";

const { create, pick } = vi.hoisted(() => ({ create: vi.fn(), pick: vi.fn() }));
vi.mock("@/lib/ipc", () => ({ ipc: { courses: { create } } }));
vi.mock("@/lib/mobileFiles", () => ({ pickDirectoryPath: pick }));
vi.mock("./BilibiliOnlineDialog", () => ({
  BilibiliOnlineDialog: ({ onImported }: { onImported: () => void }) => <button onClick={onImported}>在线学习</button>,
}));
afterEach(() => { cleanup(); vi.resetAllMocks(); });

it("names a new course so it does not share a name (and folder) with an existing one", async () => {
  pick.mockImplementation(async (segments: string[]) => "/data/" + segments.join("/"));
  create.mockResolvedValue({ id: "new" });
  const openCourse = vi.fn();
  // 删过「B站学习 1」，现在只剩一门「B站学习 2」：按门数算会又叫「B站学习 2」。
  render(
    <QueryClientProvider client={new QueryClient()}>
      <SharedLesson text="https://www.bilibili.com/video/BV1xx411c7mD" courses={[{ id: "c2", name: "B站学习 2" }]} close={vi.fn()} openCourse={openCourse} />
    </QueryClientProvider>,
  );
  fireEvent.click(screen.getByRole("button", { name: "新建课程" }));
  // 导入好了带到那门课：分享进来时眼前多半是别的页面。
  fireEvent.click(await screen.findByText("在线学习"));
  expect(openCourse).toHaveBeenCalledWith("new");
  expect(pick).toHaveBeenCalledWith(["courses", "B站学习 3"]);
  await waitFor(() => expect(create).toHaveBeenCalledWith("B站学习 3", "/data/courses/B站学习 3"));
});
