import { describe, expect, it } from "vitest";
import { isBilibiliUrl, isXiaoePageUrl, needsHlsCredentials, titleRepeatsUrl } from "./sourceUrl";
import cases from "./titleRepeatsUrl.cases.json";

describe("isBilibiliUrl", () => {
  it("matches bilibili hosts and short links", () => {
    expect(isBilibiliUrl("https://www.bilibili.com/video/BV1xx")).toBe(true);
    expect(isBilibiliUrl("  https://b23.tv/abc ")).toBe(true);
    expect(isBilibiliUrl("https://m.bilibili.com/video/BV1xx")).toBe(true);
  });

  it("rejects other sites, look-alike hosts and non-URLs", () => {
    expect(isBilibiliUrl("https://www.youtube.com/watch?v=x")).toBe(false);
    expect(isBilibiliUrl("https://bilibili.com.example/video")).toBe(false);
    expect(isBilibiliUrl("BV1xx")).toBe(false);
  });
});

describe("titleRepeatsUrl", () => {
  // 与 Rust 端 title_repeats_url 共用同一份用例，两边规则不能各改各的。
  it.each(cases.cases)("$title → $repeats", ({ title, url, repeats }) => {
    expect(titleRepeatsUrl(title, url)).toBe(repeats);
  });
});

describe("needsHlsCredentials", () => {
  it("only m3u8 links and Xiaoe hosts need the cookie / userId fields", () => {
    expect(needsHlsCredentials("https://cdn.example.com/a/v.f230.m3u8?sign=1")).toBe(true);
    expect(needsHlsCredentials("https://appxyz.h5.xiaoeknow.com/p/course/1")).toBe(true);
    expect(needsHlsCredentials("https://encrypt-k-vod.xet.tech/x/v.ts")).toBe(true);
    expect(needsHlsCredentials("https://www.youtube.com/watch?v=abc")).toBe(false);
    expect(needsHlsCredentials("不是链接")).toBe(false);
  });
});

describe("isXiaoePageUrl", () => {
  it("tells a Xiaoe course page apart from its m3u8 link", () => {
    expect(isXiaoePageUrl("https://appabc.h5.xiaoeknow.com/p/course/video/v_123")).toBe(true);
    expect(isXiaoePageUrl("https://encrypt-k-vod.xet.tech/x/v.f230.m3u8?sign=1")).toBe(false);
    expect(isXiaoePageUrl("https://encrypt-k-vod.xet.tech/x/seg-1.ts")).toBe(false);
    expect(isXiaoePageUrl("https://www.bilibili.com/video/BV1")).toBe(false);
  });
});
