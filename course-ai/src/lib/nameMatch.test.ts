import { describe, expect, it } from "vitest";
import { rankByName } from "./nameMatch";

const items = [
  { id: "1", names: ["随机梯度下降", "SGD"] },
  { id: "2", names: ["梯度下降"] },
  { id: "3", names: ["梯度"] },
  { id: "4", names: ["反向传播", "Back Propagation"] },
];
const find = (query: string, limit?: number) =>
  rankByName(query, items, (item) => item.names, limit).map((item) => item.id);

describe("rankByName", () => {
  it("整名对上的最前，再是开头对上的，再是包含的", () => {
    expect(find("梯度")).toEqual(["3", "2", "1"]);
  });
  it("别名也认，不看大小写和空格", () => {
    expect(find("sgd")).toEqual(["1"]);
    expect(find("backprop")).toEqual(["4"]);
  });
  it("没打字时照原样给前几个，对不上就是空的", () => {
    expect(find(" ", 2)).toEqual(["1", "2"]);
    expect(find("矩阵")).toEqual([]);
  });
});
