import "@testing-library/jest-dom/vitest";
import { render, screen } from "@testing-library/react";
import { expect, it } from "vitest";
import { cardHeadline } from "@/lib/cardText";
import { CardText } from "./CardText";

const FRONT = "改成从大到小排：`f([1, 2])` 是 `[2, 1]`。\n```python\ndef f(xs):\n    ...\n```";

it("编程题卡上的代码照原样分行，前后的字照旧排", () => {
  const { container } = render(<CardText text={`${FRONT}\n**切片**倒过来。`} />);
  expect(container.querySelector(".ca-card-code")?.textContent).toBe("def f(xs):\n    ...\n");
  expect(screen.getByText("切片").tagName).toBe("STRONG");
  expect(container).not.toHaveTextContent("```");
});

it("小卡只写题面", () => {
  expect(cardHeadline(FRONT)).toBe("改成从大到小排：`f([1, 2])` 是 `[2, 1]`。");
  expect(cardHeadline("栈是先进先出的。")).toBe("栈是先进先出的。");
});
