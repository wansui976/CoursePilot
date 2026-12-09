import { QueryClient } from "@tanstack/react-query";
import { describe, expect, it } from "vitest";
import { qk } from "@/lib/queryKeys";
import { stampContext } from "./stampContext";

describe("模板用的这一刻", () => {
  it("从缓存里取视频名、所在章节和正在讲的那句", () => {
    const client = new QueryClient();
    client.setQueryData(qk.videos.list("c1"), [{ id: "v3", title: "03 梯度下降的直觉" }]);
    client.setQueryData(qk.artifact("chapters", "v3"), [
      { id: 2, title: "学习率", start_ms: 420_000, end_ms: 600_000 },
      { id: 1, title: "回顾", start_ms: 0, end_ms: 420_000 },
    ]);
    client.setQueryData(qk.transcripts("v3"), [
      { id: 1, start_ms: 450_000, end_ms: 455_000, text: "学习率太大会震荡" },
    ]);
    expect(stampContext(client, "v3", 452_000, new Date(2026, 11, 9))).toEqual({
      ms: 452_000,
      title: "03 梯度下降的直觉",
      chapter: "学习率",
      sentence: "学习率太大会震荡",
      date: "2026-12-09",
    });
  });

  it("缓存里没有的就空着", () => {
    const context = stampContext(new QueryClient(), "v9", 1000, new Date(2026, 0, 1));
    expect(context).toMatchObject({ title: null, chapter: null, sentence: null, date: "2026-01-01" });
  });
});
