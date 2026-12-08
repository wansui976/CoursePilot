import { afterEach, describe, expect, it, vi } from "vitest";
import i18n, { changeLanguage } from "./index";

describe("i18n document metadata", () => {
  afterEach(async () => {
    await changeLanguage("zh-CN");
  });

  it("keeps the document language and title in sync", async () => {
    await changeLanguage("en");

    expect(document.documentElement.lang).toBe("en");
    expect(document.title).toBe("CoursePilot · Learning workspace");
    expect(localStorage.getItem("course-ai-lang")).toBe("en");

    await changeLanguage("zh-CN");
    expect(document.documentElement.lang).toBe("zh-CN");
    expect(document.title).toBe("CoursePilot · 学习工作台");
  });

  it("also follows language changes made through i18next", async () => {
    await i18n.changeLanguage("en");

    expect(document.documentElement.lang).toBe("en");
    expect(document.title).toContain("CoursePilot");
  });
});

describe("t() 的语言代码规范化", () => {
  afterEach(async () => {
    vi.restoreAllMocks();
    await changeLanguage("zh-CN");
  });

  it("同一个语言代码只规范化一次（i18next 自己每次 t() 都重算），换语言照常生效", async () => {
    await changeLanguage("zh-CN");
    i18n.t("app.title");
    const canonical = vi.spyOn(Intl, "getCanonicalLocales");
    for (let i = 0; i < 50; i++) expect(i18n.t("app.title")).toBe("CoursePilot · 学习工作台");
    expect(canonical).not.toHaveBeenCalled();

    await changeLanguage("en");
    expect(i18n.t("app.title")).toBe("CoursePilot · Learning workspace");
    expect(i18n.t("app.title", { lng: "zh-CN" })).toBe("CoursePilot · 学习工作台");
  });
});
