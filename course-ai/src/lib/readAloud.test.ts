import { describe, expect, it } from "vitest";
import { readableSentences, sentenceAt, sentenceSpans } from "./readAloud";

function page(html: string) {
  const root = document.createElement("div");
  root.innerHTML = html;
  document.body.appendChild(root);
  return root;
}

describe("朗读笔记的句子", () => {
  it("按中英文句末切，后面的引号括号算这一句的", () => {
    const text = "学习率太大会震荡。太小呢？收敛很慢！He said “stop.” Then 3.14 stays.";
    expect(sentenceSpans(text).map(([s, e]) => text.slice(s, e).trim())).toEqual([
      "学习率太大会震荡。",
      "太小呢？",
      "收敛很慢！",
      "He said “stop.”",
      "Then 3.14 stays.",
    ]);
  });

  it("太长的在逗号处再切", () => {
    const text = "一二三四五，六七八九十，甲乙丙丁戊，己庚辛壬癸。";
    const pieces = sentenceSpans(text, 12).map(([s, e]) => text.slice(s, e));
    expect(pieces).toEqual(["一二三四五，六七八九十，", "甲乙丙丁戊，己庚辛壬癸。"]);
  });

  it("句子跨加粗、不跨块；时间戳、公式、代码块不念", () => {
    const root = page(
      `<h2>学习率</h2>
       <p>沿<strong>负梯度</strong>走。<span class="ca-time" contenteditable="false">▶ 02:15</span>步长要合适。</p>
       <p>公式 <span data-math="true">x^2</span> 见上。</p>
       <pre><code>lr = 0.1</code></pre>
       <ul><li><p>太大：震荡</p></li></ul>`,
    );
    const sentences = readableSentences(root);
    expect(sentences.map((s) => s.text)).toEqual(["学习率", "沿负梯度走。", "步长要合适。", "公式 见上。", "太大：震荡"]);
    expect(sentences[1].range.toString()).toBe("沿负梯度走。");
    root.remove();
  });

  it("点到的位置落在哪一句", () => {
    const root = page("<p>第一句。第二句。</p><p>第三句。</p>");
    const sentences = readableSentences(root);
    const second = root.querySelector("p")!.firstChild!;
    expect(sentenceAt(sentences, second, 5)).toBe(1);
    expect(sentenceAt(sentences, root.querySelectorAll("p")[1].firstChild!, 0)).toBe(2);
    root.remove();
  });
});
