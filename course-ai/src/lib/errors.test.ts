import { beforeEach, describe, expect, it } from "vitest";
import i18n from "@/i18n";
import { errorText, errorFixFor, humanizeError, isChatGptUsageLimit } from "./errors";

describe("humanizeError", () => {
  beforeEach(async () => {
    await i18n.changeLanguage("zh-CN");
  });

  it("normalizes Error, string and unknown inputs", () => {
    expect(humanizeError(new Error("请求超时"))).toContain("超时");
    expect(humanizeError("timed out")).toContain("超时");
    // 兜底：无法识别的原文原样返回，不吞掉信息。
    expect(humanizeError("some weird thing")).toBe("some weird thing");
    expect(humanizeError(null)).toBe("发生未知错误。");
  });

  it("explains long model generation timeouts without encouraging an immediate retry", () => {
    const message = humanizeError(
      "大模型请求超时（已等待 10 分钟）。服务端可能仍在生成，请稍后检查，避免立即重复提交。",
    );
    expect(message).toContain("10 分钟");
    expect(message).toContain("避免立即重复生成");
  });

  it("explains videos the iOS native layer can't open instead of showing AVFoundation's error", () => {
    // iOS 插件 reject 的原样格式：「<NSError domain> (<code>): <errorDescription>」。
    const raw = "course_ai.MobileFilesError (6): unsupported_media_format: mkv";
    expect(humanizeError(raw)).toContain("转成 MP4");
    expect(humanizeError(raw, "en")).toContain("Convert it to MP4");
  });

  it("说清资料库正忙，不把 SQLite 的英文原话摆出来", () => {
    expect(humanizeError("database error: database is locked")).toBe("资料库正忙，稍等几秒再试。");
    expect(humanizeError("database is locked", "en")).toBe("The library is busy. Wait a few seconds and retry.");
  });

  it("maps API key / auth errors", () => {
    expect(humanizeError("HTTP 401 Unauthorized")).toContain("API Key");
    expect(humanizeError("未配置大模型")).toContain("API Key");
  });

  it("tells 余额不足 apart from 密钥无效", () => {
    // 真实遇到的那一条。密钥是对的，就是没钱了——让人去「检查 API Key」是白跑一趟。
    const raw =
      '大模型账户余额不足：请充值或更换 API Key 后重试。（OpenAI 402 Payment Required: {"error":{"message":"Insufficient Balance"}}）';
    expect(humanizeError(raw)).toContain("余额不足");
    // 后端给的提示里就带着「API Key」四个字，顺序错了就会被下面那条鉴权规则截胡。
    expect(humanizeError(raw)).not.toContain("未配置或密钥无效");
    // 没经过后端提示的原始应答也要认得。
    expect(humanizeError("OpenAI 402: Insufficient Balance")).toContain("余额不足");
    expect(humanizeError("You exceeded your current quota")).toContain("余额不足");
  });

  it("id 里恰好出现的数字不算状态码", () => {
    // uuid 是十六进制，含着 402 / 401 / 412 的概率各在千分之七上下。按子串匹配的话，
    // 「找不到这个视频」会被翻译成「账户余额不足」——比不翻译糟得多。
    expect(humanizeError("not found: video a4028f3c-4011-41ab-9d5e-0c1")).toBe(
      "not found: video a4028f3c-4011-41ab-9d5e-0c1",
    );
    // 真的带状态码时照旧认得出来。
    expect(humanizeError("OpenAI 402 Payment Required")).toContain("余额不足");
    expect(humanizeError("HTTP 401 Unauthorized")).toContain("API Key");
    expect(humanizeError("HTTP Error 412: Precondition Failed")).toContain("412");
  });

  it("maps network and rate-limit errors", () => {
    expect(humanizeError("fetch failed: dns")).toContain("网络");
    expect(humanizeError("rate limit exceeded")).toContain("频繁");
  });

  it("把 reqwest 的 error sending request 当成网络问题，不把带签名的长地址摆到界面上", () => {
    // B 站字幕 CDN 偶尔连不上时后端的原文：地址里带着 auth_key，不该原样显示。
    const raw =
      "bilibili request: error sending request for url (https://aisubtitle.hdslb.com/bfs/ai_subtitle/prod/117750571731254442827433077ed6668ab3d9a902902c362b0a526446?auth_key=1798296093-4894980092e049a1921d060c2106f408-0-81fbd74d6dd6d0bea073ae55b3319959)";
    expect(humanizeError(raw)).toBe("网络连接失败，请检查网络后重试。");
    expect(humanizeError(raw)).not.toContain("auth_key");
    expect(errorText(raw)).toBe("网络连接失败，请检查网络后重试。");
  });

  it("maps Bilibili 412 / login-state errors to a cookie hint", () => {
    const msg = humanizeError(
      "yt-dlp failed: ERROR: [BiliBili] Unable to download JSON metadata: HTTP Error 412: Precondition Failed",
    );
    expect(msg).toContain("cookies");
    expect(msg).toContain("登录");
  });

  it("treats Bilibili's anti-crawler page (no sign-in) as a cookie problem, not a broken link", () => {
    // 2026-10 起 B 站对未登录请求直接回风控页；最新版 yt-dlp 也报这句。
    const raw =
      "yt-dlp failed: ERROR: [BiliBili] 1uv411q7Mv: Unable to extract initial state; please report this issue on https://github.com/yt-dlp/yt-dlp/issues";
    const msg = humanizeError(raw);
    expect(msg).toContain("cookies");
    expect(msg).not.toContain("检查链接");
  });

  it("maps generic download failures", () => {
    expect(humanizeError("yt-dlp failed: unable to extract")).toContain("下载");
  });

  it("does not blame the link when the CDN cuts the stream mid-download", () => {
    const raw =
      "视频流在传输中途被服务器断开（已自动降低清晰度重试），链接本身没有问题。请稍后重试，或换低一档清晰度。\n" +
      "ERROR: [download] Got error: 512 bytes read, 109722057 more expected. Giving up after 10 retries";
    expect(humanizeError(raw)).toContain("中途");
    expect(humanizeError(raw)).not.toContain("检查链接");
    expect(humanizeError("yt-dlp failed: Got error: 512 bytes read, 1 more expected")).toContain(
      "中途",
    );
  });

  it("maps disk / permission errors", () => {
    expect(humanizeError("No space left on device")).toContain("磁盘");
    expect(humanizeError("Permission denied (os error 13)")).toContain("权限");
  });

  it("maps Windows access-denied errors to the permission hint", () => {
    expect(humanizeError("io error: 拒绝访问。 (os error 5)")).toContain("权限");
    expect(humanizeError("io error: Access is denied. (os error 5)")).toContain("权限");
    // 别的错误码不能被当成权限问题。
    expect(humanizeError("io error: (os error 53)")).not.toContain("权限");
  });

  it("uses the requested language for recognized errors", () => {
    expect(humanizeError("timed out", "en")).toBe(
      "The request timed out. Check your network and retry.",
    );
    expect(humanizeError("HTTP 402 Payment Required", "en")).toContain(
      "insufficient balance",
    );
    expect(humanizeError(null, "en")).toBe("Something went wrong.");
    expect(humanizeError("some weird thing", "en")).toBe("some weird thing");
  });
});

describe("errorFixFor", () => {
  it("大模型未配置 / 密钥无效 → 大模型设置", () => {
    expect(errorFixFor("尚未配置可用的大模型（设置 → 大模型）")).toBe("llm");
    expect(errorFixFor("Profile「A」未设置 API Key")).toBe("llm");
    expect(errorFixFor(new Error("HTTP 401 Unauthorized"))).toBe("llm");
  });

  it("本机小模型没下载、起不来、做不了这一步 → 大模型设置；只能在电脑上用的不给", () => {
    expect(errorFixFor("本机小模型 Qwen3.5 2B 还没下载（设置 → 大模型）")).toBe("llm");
    expect(errorFixFor("本机小模型没能启动（模型文件可能损坏，可在 设置 → 大模型 删掉重下）：")).toBe("llm");
    expect(errorFixFor("本机小模型做不了这件事，还未配置能用的在线大模型（设置 → 大模型）")).toBe("llm");
    expect(errorFixFor("本机小模型只能在电脑上用")).toBeNull();
  });

  it("语音识别的密钥错误 → 语音识别设置（即使也带着 API Key）", () => {
    expect(errorFixFor("缺少阿里云百炼 API Key：请在设置 → 语音识别里填写并保存")).toBe("asr");
    expect(errorFixFor("invalid whisper model")).toBe("asr");
    expect(errorFixFor("这个视频在 B 站上没有字幕，语音识别也尚未配置：在 设置 → 语音识别 里配好再试，或者用自己的字幕文件")).toBe("asr");
  });

  it("ChatGPT 套餐额度用完、登录失效 → 大模型设置（额度用完的 429 也给，下一步就是换模型）", () => {
    const limit =
      "ChatGPT 套餐给 CoursePilot 的额度用完了。可以到 ChatGPT 的用量设置（https://chatgpt.com/settings/usage）看看什么时候恢复、调整给 CoursePilot 的上限；也可以先换一个用自己 API Key 的模型。（ChatGPT 429 Too Many Requests: …）";
    expect(errorFixFor(limit)).toBe("llm");
    expect(isChatGptUsageLimit(limit)).toBe(true);
    expect(errorFixFor("ChatGPT 登录已失效：请到「设置 → 大模型」重新登录 ChatGPT。（登录已过期）")).toBe("llm");
    expect(isChatGptUsageLimit("HTTP 429 Too Many Requests")).toBe(false);
    expect(errorFixFor("ChatGPT 套餐这会儿用不了，稍后再试。")).toBeNull();
    expect(
      errorFixFor("Hugging Face 登录已过期：请到「设置 → 大模型」里 Hugging Face 那份配置重新登录。"),
    ).toBe("llm");
  });

  it("网络、超时这类不是配置问题的不给", () => {
    expect(errorFixFor("network error: connect refused")).toBeNull();
    expect(errorFixFor("大模型请求超时")).toBeNull();
    expect(errorFixFor("not found: video a4028f3c-401b")).toBeNull();
    expect(errorFixFor(null)).toBeNull();
  });

  it("passes human-written config errors through instead of guessing a category", () => {
    expect(
      humanizeError("config error: 有模型在下载或视频在处理，等它们结束后再换存放位置", "zh-CN"),
    ).toBe("有模型在下载或视频在处理，等它们结束后再换存放位置");
  });

  it("does not call a failed model download a broken video link", () => {
    const message = "SenseVoice 的 model.int8.onnx 所有下载源都失败了：timeout";
    expect(humanizeError(message, "zh-CN")).not.toContain("链接");
  });
});

describe("errorText", () => {
  it("keeps the backend's own Chinese sentence and drops the technical prefix", () => {
    expect(errorText(new Error("config error: 还没有登录 ChatGPT：在这份配置里点「使用 ChatGPT 登录」"), "zh-CN")).toBe(
      "还没有登录 ChatGPT：在这份配置里点「使用 ChatGPT 登录」",
    );
    // 已经说清楚的不再归类：归成「网络异常」就看不出是哪一步了。
    expect(errorText("下载 Python 失败：connect timeout", "zh-CN")).toBe("下载 Python 失败：connect timeout");
  });

  it("explains raw database, file and English errors", () => {
    expect(errorText(new Error("database error: database is locked"), "zh-CN")).toContain("资料库正忙");
    expect(errorText("io error: 拒绝访问。 (os error 5)", "zh-CN")).not.toContain("os error");
    expect(errorText(new Error("error sending request: connection refused"), "zh-CN")).toContain("网络");
    expect(errorText(null, "zh-CN")).not.toBe("");
  });
});
