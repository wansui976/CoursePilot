import { describe, expect, it } from "vitest";
import { appendChunks, readsInput, runnableLang } from "./runnableCode";

describe("能不能跑", () => {
  it("认 Python 和 JavaScript 的几种写法，要先编译的不算", () => {
    expect(["python", "py", "Python3", " JS "].map(runnableLang)).toEqual(["python", "python", "python", "js"]);
    expect(["ts", "tsx", "java", "output", "", null, undefined].map(runnableLang)).toEqual(Array(7).fill(null));
  });

  it("看得出代码会不会停下来等输入", () => {
    expect(readsInput("python", 'name = input("名字：")')).toBe(true);
    expect(readsInput("python", "import sys\nfor line in sys.stdin:\n    print(line)")).toBe(true);
    expect(readsInput("python", "user_input(1)\nself.input()\n# input()")).toBe(false);
    expect(readsInput("js", "const n = prompt('几？')")).toBe(true);
    expect(readsInput("js", "console.log(input) // prompt()")).toBe(false);
  });

  it("同一路的输出并成一段", () => {
    const first = appendChunks([], [{ err: false, text: "a\n" }]);
    expect(appendChunks(first, [{ err: false, text: "b\n" }, { err: true, text: "!" }])).toEqual([
      { err: false, text: "a\nb\n" },
      { err: true, text: "!" },
    ]);
    expect(first).toEqual([{ err: false, text: "a\n" }]);
  });
});
