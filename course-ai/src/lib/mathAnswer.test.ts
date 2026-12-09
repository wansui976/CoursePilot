import { describe, expect, it } from "vitest";
import { looksMathematical, tidyAsciiMath } from "./mathAnswer";

describe("填空题的数学答案", () => {
  it("公式输入框写出来的多余括号去掉，函数的括号留着", () => {
    expect(tidyAsciiMath("(1)/(2)")).toBe("1/2");
    expect(tidyAsciiMath("-(3)/(4)")).toBe("-3/4");
    expect(tidyAsciiMath("(sqrt(2))/(2)")).toBe("(sqrt(2))/2");
    expect(tidyAsciiMath("sqrt(2)")).toBe("sqrt(2)");
    expect(tidyAsciiMath("(x+1)^2")).toBe("(x+1)^2");
    expect(tidyAsciiMath("e^(-x)")).toBe("e^(-x)");
    expect(tidyAsciiMath(" root(3)(8) ")).toBe("root(3)(8)");
  });

  it("像数或式子的才算", () => {
    expect(looksMathematical("1/2")).toBe(true);
    expect(looksMathematical("√2")).toBe(true);
    expect(looksMathematical("学习率")).toBe(false);
    expect(looksMathematical("eta")).toBe(false);
  });
});
