import { describe, expect, it } from "vitest";
import { canPlaceSilently, driveOf, openListUrl, placeFolder } from "./syncDrive";

const drives = ["百度网盘", "阿里云盘", "百度网盘2"];

describe("driveOf", () => {
  it("按整段路径认，名字开头一样的不算", () => {
    expect(driveOf("百度网盘/CoursePilot", drives)).toBe("百度网盘");
    expect(driveOf("/百度网盘2/CoursePilot/", drives)).toBe("百度网盘2");
    expect(driveOf("CoursePilot", drives)).toBeNull();
  });
});

describe("placeFolder", () => {
  it("没选过就放进去，选过就换掉网盘名、里面的路径照旧", () => {
    expect(placeFolder("CoursePilot", drives, "百度网盘")).toBe("百度网盘/CoursePilot");
    expect(placeFolder("百度网盘/学习/CP", drives, "阿里云盘")).toBe("阿里云盘/学习/CP");
    expect(placeFolder("", drives, "阿里云盘")).toBe("阿里云盘/CoursePilot");
    expect(placeFolder("百度网盘", drives, "阿里云盘")).toBe("阿里云盘/CoursePilot");
  });

  it("网盘挂在下一层：只写到上一层的补全", () => {
    const nested = ["网盘/百度", "网盘/阿里"];
    expect(placeFolder("网盘/CoursePilot", nested, "网盘/阿里")).toBe("网盘/阿里/CoursePilot");
    expect(placeFolder("网盘", nested, "网盘/百度")).toBe("网盘/百度/CoursePilot");
    expect(placeFolder("网盘/百度/CP", nested, "网盘/阿里")).toBe("网盘/阿里/CP");
  });
});

describe("canPlaceSilently", () => {
  it("写着别的网盘时不自动换", () => {
    expect(canPlaceSilently("CoursePilot", "阿里云盘")).toBe(true);
    expect(canPlaceSilently("网盘/CoursePilot", "网盘/阿里")).toBe(true);
    expect(canPlaceSilently("百度网盘/CoursePilot", "阿里云盘")).toBe(false);
  });
});

describe("openListUrl", () => {
  it("补上 http:// 和 /dav/，写全了的不动", () => {
    expect(openListUrl(" 192.168.1.5:5244 ")).toBe("http://192.168.1.5:5244/dav/");
    expect(openListUrl("http://127.0.0.1:5244/")).toBe("http://127.0.0.1:5244/dav/");
    expect(openListUrl("https://pan.example.com/dav/")).toBe("https://pan.example.com/dav/");
    expect(openListUrl("https://example.com/openlist/dav/")).toBe("https://example.com/openlist/dav/");
    expect(openListUrl("")).toBe("");
  });
});
