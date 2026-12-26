import { beforeEach, describe, expect, it } from "vitest";
import i18n from "@/i18n";
import type { DownloadJob } from "@/lib/ipc";
import { describeDownloadJob, downloadBrief, jobPercent } from "./downloadProgress";

function job(overrides: Partial<DownloadJob> = {}): DownloadJob {
  return {
    id: "d1",
    batchId: "b1",
    courseId: "c1",
    folderId: null,
    url: "u",
    title: "第一讲",
    status: "downloading",
    downloaded: 0,
    total: null,
    speed: null,
    eta: null,
    retryHeight: null,
    subtitle: null,
    subtitleWait: null,
    error: null,
    videoId: null,
    attempt: 0,
    ...overrides,
  };
}

describe("downloadBrief", () => {
  it("只有知道总大小、真在下的才写百分比", () => {
    const t = i18n.getFixedT("zh-CN");
    expect(downloadBrief(job({ downloaded: 42, total: 100 }), t)).toEqual({ percent: 42, text: "42%" });
    expect(downloadBrief(job({ downloaded: 3 * 1024 ** 2 }), t)).toEqual({ percent: null, text: "3.0 MB" });
    expect(downloadBrief(job({ status: "queued" }), t)).toEqual({ percent: null, text: "排队中" });
    expect(downloadBrief(job({ status: "merging", total: 100 }), t)).toEqual({ percent: null, text: "收尾中" });
    expect(downloadBrief(job({ downloaded: 100, total: 100, subtitle: "fetching" }), t).text).toBe("收尾中");
  });
});

describe("jobPercent", () => {
  it("reports 0 without a total and clamps to 100", () => {
    expect(jobPercent(job())).toBe(0);
    expect(jobPercent(job({ downloaded: 42, total: 100 }))).toBe(42);
    expect(jobPercent(job({ downloaded: 120, total: 100 }))).toBe(100);
  });

  it("treats merging and done as complete", () => {
    expect(jobPercent(job({ status: "merging", downloaded: 40, total: 100 }))).toBe(100);
    expect(jobPercent(job({ status: "done" }))).toBe(100);
  });
});

describe("describeDownloadJob", () => {
  beforeEach(async () => {
    await i18n.changeLanguage("zh-CN");
  });
  const t = i18n.t.bind(i18n);

  it("uses percent and speed while downloading", () => {
    expect(
      describeDownloadJob(
        job({ downloaded: 42, total: 100, speed: 3.1 * 1024 ** 2 }),
        t,
      ),
    ).toBe("下载中 42% · 3.1 MB/s");
  });

  it("writes the quality-fallback notice in the interface language", async () => {
    expect(describeDownloadJob(job({ retryHeight: 720 }), t)).toContain("720P");
    await i18n.changeLanguage("en");
    try {
      expect(describeDownloadJob(job({ retryHeight: 720 }), i18n.t.bind(i18n))).toMatch(/720p/i);
      expect(describeDownloadJob(job({ retryHeight: 720 }), i18n.t.bind(i18n))).not.toMatch(/[\u4e00-\u9fff]/);
    } finally {
      await i18n.changeLanguage("zh-CN");
    }
  });

  it("distinguishes queued and failed jobs", () => {
    expect(describeDownloadJob(job({ status: "queued" }), t)).toBe("排队中");
    expect(
      describeDownloadJob(job({ status: "failed", error: "会员专享" }), t),
    ).toBe("会员专享");
    expect(describeDownloadJob(job({ status: "failed" }), t)).toBe("下载失败");
  });

  it("字幕被限流时说明在等、放弃后说明改用语音识别，都不算失败", () => {
    expect(
      describeDownloadJob(job({ status: "merging", subtitle: "fetching" }), t),
    ).toBe("视频已下好，正在下载字幕…");
    expect(
      describeDownloadJob(job({ status: "merging", subtitle: "waiting", subtitleWait: 30 }), t),
    ).toContain("30 秒后重试");
    const skipped = describeDownloadJob(job({ status: "importing", subtitle: "rateLimited" }), t);
    expect(skipped).toContain("正在存入课程");
    expect(skipped).toContain("语音识别");
    expect(describeDownloadJob(job({ status: "importing", subtitle: "skipped" }), t)).toContain(
      "没有所选语言的字幕",
    );
    // 登录失效、超时这类失败不能说成「没有这一语言的字幕」。
    const failed = describeDownloadJob(job({ status: "importing", subtitle: "failed" }), t);
    expect(failed).toContain("没下成");
    expect(failed).not.toContain("没有所选语言");
    // 视频已经下完：不再显示停住的百分比，改说字幕的情况。
    expect(
      describeDownloadJob(job({ status: "downloading", downloaded: 97, total: 100, subtitle: "skipped" }), t),
    ).toContain("没有所选语言的字幕");
  });
});
