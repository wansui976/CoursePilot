import "@testing-library/jest-dom/vitest";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { useState } from "react";
import { expect, it } from "vitest";
import { useMovable } from "./useMovable";

function Counter() {
  const [count, setCount] = useState(0);
  return <button onClick={() => setCount((n) => n + 1)}>点了 {count} 次</button>;
}

function Page({ empty }: { empty: boolean }) {
  const counter = useMovable();
  return (
    <>
      {!empty && <header ref={counter.slot} />}
      {empty && <main ref={counter.slot} />}
      {counter.render(<Counter />)}
    </>
  );
}

it("换了位置，组件自己的状态还在", () => {
  const { rerender } = render(<Page empty />);
  fireEvent.click(within(screen.getByRole("main")).getByRole("button"));
  rerender(<Page empty={false} />);
  expect(within(screen.getByRole("banner")).getByRole("button")).toHaveTextContent("点了 1 次");
  expect(screen.getAllByRole("button")).toHaveLength(1);
});
