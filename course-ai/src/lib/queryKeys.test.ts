import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { QueryClient } from "@tanstack/react-query";
import { describe, expect, it } from "vitest";
import { qk } from "./queryKeys";

// 前缀失效是缓存契约：这些断言守的是「整组失效能打到每个成员」。
describe("qk prefix contract", () => {
  function isInvalidatedBy(member: readonly unknown[], prefix: readonly unknown[]) {
    const client = new QueryClient();
    client.setQueryData(member, 1);
    void client.invalidateQueries({ queryKey: prefix });
    return client.getQueryState(member)?.isInvalidated === true;
  }

  it("videos.all covers every course's list", () => {
    expect(isInvalidatedBy(qk.videos.list("c1"), qk.videos.all())).toBe(true);
    expect(isInvalidatedBy(qk.videos.list(null), qk.videos.all())).toBe(true);
  });

  it("mediaUrl.all covers per-video urls", () => {
    expect(isInvalidatedBy(qk.mediaUrl.video("v1"), qk.mediaUrl.all())).toBe(true);
  });

  it("srs.conceptDue.all covers each course", () => {
    expect(isInvalidatedBy(qk.srs.conceptDue.course("c1"), qk.srs.conceptDue.all())).toBe(true);
  });

  it("artifact keys are keyed by pipeline stage name", () => {
    // 流水线完成事件按阶段名失效产物，产物名与阶段名必须一致。
    expect(qk.artifact("summary", "v1")).toEqual(["summary", "v1"]);
    expect(isInvalidatedBy(qk.artifact("notes", "v1"), ["notes"])).toBe(true);
  });

  it("does not let one video's key invalidate another's", () => {
    expect(isInvalidatedBy(qk.transcripts("v1"), qk.transcripts("v2"))).toBe(false);
  });
});

describe("qk 新增的整组键", () => {
  function isInvalidatedBy(member: readonly unknown[], prefix: readonly unknown[]) {
    const client = new QueryClient();
    client.setQueryData(member, 1);
    void client.invalidateQueries({ queryKey: prefix });
    return client.getQueryState(member)?.isInvalidated === true;
  }

  it("整组键能打到每个成员", () => {
    expect(isInvalidatedBy(qk.srs.mistakes("c1"), qk.srs.mistakesAll())).toBe(true);
    expect(isInvalidatedBy(qk.srs.quizCalibration(null), qk.srs.quizCalibrationAll())).toBe(true);
    expect(isInvalidatedBy(qk.translations("v1", "en"), qk.translationsOfVideo("v1"))).toBe(true);
    expect(isInvalidatedBy(qk.feynman.mastered.course("c1", ["concept:1"]), qk.feynman.mastered.all())).toBe(true);
    expect(isInvalidatedBy(qk.webdav.browse("s1", "/a"), qk.webdav.browseSource("s1"))).toBe(true);
    expect(isInvalidatedBy(qk.reviewBookRunning("c1"), qk.reviewBook("c1"))).toBe(true);
  });
});

describe("缓存键只从 qk 来", () => {
  function sources(dir: string): string[] {
    return readdirSync(dir).flatMap((name) => {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) return sources(path);
      return /\.tsx?$/.test(path) && !/\.test\.tsx?$/.test(path) ? [path] : [];
    });
  }

  // 手写的键数组很容易和 qk 里的形状对不上，前缀失效就悄悄打不到。
  it("非测试代码里不直接写 queryKey: [...]", () => {
    const offenders = sources(resolve("src")).flatMap((file) =>
      readFileSync(file, "utf8")
        .split("\n")
        .map((line, index) => ({ line, index }))
        .filter(({ line }) => /queryKey:\s*\[/.test(line))
        .map(({ index }) => `${file}:${index + 1}`),
    );
    expect(offenders).toEqual([]);
  });
});
