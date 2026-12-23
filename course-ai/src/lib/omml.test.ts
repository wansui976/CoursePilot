import { describe, expect, it } from "vitest";
import { latexToOmml } from "./omml";

const NS =
  'xmlns:m="http://schemas.openxmlformats.org/officeDocument/2006/math" xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"';

/** 转出来必须是格式良好的 XML；返回解析好的根和去掉字体说明的紧凑写法。 */
function omml(latex: string, display = true) {
  const xml = latexToOmml(latex, display);
  expect(xml, latex).not.toBeNull();
  const doc = new DOMParser().parseFromString(`<m:oMath ${NS}>${xml}</m:oMath>`, "application/xml");
  expect(doc.getElementsByTagName("parsererror"), latex).toHaveLength(0);
  const root = doc.documentElement;
  const short = xml!
    .replace(/<w:rPr>.*?<\/w:rPr>/g, "")
    .replace(/ xml:space="preserve"/g, "")
    .replace(/<m:r>(?:<m:rPr>.*?<\/m:rPr>)?<m:t>(.*?)<\/m:t><\/m:r>/g, "$1");
  return { root, short, text: root.textContent };
}

describe("latexToOmml", () => {
  it("turns fractions, roots and scripts into Word structures", () => {
    expect(omml("\\frac{a}{b}").short).toBe("<m:f><m:num>a</m:num><m:den>b</m:den></m:f>");
    expect(omml("\\sqrt[3]{x}").short).toBe("<m:rad><m:deg>3</m:deg><m:e>x</m:e></m:rad>");
    expect(omml("x_i^2").short).toBe("<m:sSubSup><m:e>x</m:e><m:sub>i</m:sub><m:sup>2</m:sup></m:sSubSup>");
    expect(omml("\\binom{n}{k}").short).toContain('<m:type m:val="noBar"/>');
  });

  it("gives a big operator its limits and the term after it", () => {
    const sum = omml("\\sum_{i=1}^n x_i + 1");
    expect(sum.short).toBe(
      '<m:nary><m:naryPr><m:chr m:val="∑"/><m:limLoc m:val="undOvr"/></m:naryPr>' +
        "<m:sub>i=1</m:sub><m:sup>n</m:sup><m:e><m:sSub><m:e>x</m:e><m:sub>i</m:sub></m:sSub></m:e></m:nary>+1",
    );
    // 行内写法上下限在右边；两个连着的套进去。
    expect(omml("\\sum_i\\sum_j a", false).root.querySelectorAll("nary nary").length).toBe(1);
    // 后面没有东西时放零宽空格，不然 Word 画一个虚线框。
    expect(omml("\\sum = 1").short).toContain("<m:e>\u200b</m:e></m:nary>=1");
  });

  it("keeps stretchy brackets, cases and matrices", () => {
    expect(omml("\\left(\\frac{a}{b}\\right)").short).toContain('<m:begChr m:val="("/><m:endChr m:val=")"/>');
    expect(omml("P\\left(A\\middle|B\\right)").short).toContain('<m:sepChr m:val="|"/>');
    expect(omml("\\left.x\\right|_{0}").short).toContain('<m:begChr m:val=""/><m:endChr m:val="|"/>');
    const cases = omml("\\begin{cases}x&y>0\\\\-x&y<0\\end{cases}");
    expect(cases.short).toContain('<m:begChr m:val="{"/><m:endChr m:val=""/>');
    expect(cases.root.getElementsByTagName("m:mr")).toHaveLength(2);
    expect(cases.text).toContain("y<0");
    const aligned = omml("\\begin{aligned}a&=b\\\\&=c\\end{aligned}").short;
    expect(aligned).toMatch(/mcJc m:val="right".*mcJc m:val="left"/);
  });

  it("maps accents, bars, braces and labelled arrows", () => {
    expect(omml("\\hat{x}").short).toContain('<m:accPr><m:chr m:val="\u0302"/>');
    expect(omml("\\vec{x}").short).toContain('<m:chr m:val="\u20d7"/>');
    expect(omml("\\overline{ab}").short).toContain('<m:bar><m:barPr><m:pos m:val="top"/>');
    expect(omml("\\underbrace{a+b}_{\\text{和}}").short).toMatch(/^<m:limLow><m:e><m:groupChr>.*<m:lim>和<\/m:lim>/);
    expect(omml("\\xrightarrow{k}").short).toMatch(/<m:groupChr>.*→.*<m:e>k<\/m:e>/);
    expect(omml("\\lim_{x\\to0} f").short).toBe("<m:limLow><m:e>lim</m:e><m:lim>x→0</m:lim></m:limLow>f");
  });

  it("keeps letter styles and drops invisible operators", () => {
    const xml = latexToOmml("\\mathbb{R}\\mathbf{x}\\sin\\theta")!;
    expect(xml).toContain('<m:scr m:val="double-struck"/><m:sty m:val="p"/>');
    expect(xml).toContain('<m:sty m:val="b"/>');
    expect(xml).toMatch(/<m:rPr><m:sty m:val="p"\/><\/m:rPr><w:rPr>.*?<\/w:rPr><m:t xml:space="preserve">sin</);
    expect(omml("\\sin\\theta").text).toBe("sinθ");
  });

  it("writes an equation number after the formula", () => {
    expect(omml("a=b\\tag{1}").text).toBe("a=b\u2003(1)");
  });

  it("returns null for what KaTeX cannot read", () => {
    expect(latexToOmml("\\frac{a}{")).toBeNull();
    expect(latexToOmml("\\notacommand{x}")).toBeNull();
    expect(latexToOmml("  ")).toBeNull();
  });
});
