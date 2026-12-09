import { describe, expect, it } from "vitest";
import { speechLang, voicesFor } from "./speech";

function voice(lang: string, name: string, localService = true) {
  return { lang, name, localService, default: false, voiceURI: name } as SpeechSynthesisVoice;
}

describe("系统语音", () => {
  it("按内容认语言：有汉字念中文，否则念英文", () => {
    expect(speechLang("梯度下降 SGD")).toBe("zh-CN");
    expect(speechLang("gradient descent")).toBe("en-US");
  });

  it("同地区、本机的声音排前面，别的语言不要", () => {
    const voices = [
      voice("en-US", "Samantha"),
      voice("zh-TW", "Meijia"),
      voice("zh_CN", "Online", false),
      voice("zh-CN", "Tingting"),
    ];
    expect(voicesFor(voices, "zh-CN").map((v) => v.name)).toEqual(["Tingting", "Online", "Meijia"]);
    expect(voicesFor(voices, "ja-JP")).toEqual([]);
  });
});
