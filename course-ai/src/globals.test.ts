import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

/** 按 @import 顺序内联本地样式文件，得到与构建时同序的整份样式表。 */
function readStylesheet(file: string): string {
  return readFileSync(file, "utf8").replace(
    /^@import "(\.[^"]+)";$/gm,
    (_, relative: string) => readStylesheet(resolve(dirname(file), relative)),
  );
}

const css = readStylesheet(resolve("src/globals.css"));

function contrastRatio(foreground: string, background: string): number {
  const luminance = (hex: string) => {
    const channels = hex
      .match(/[0-9a-f]{2}/gi)!
      .map((channel) => Number.parseInt(channel, 16) / 255)
      .map((channel) =>
        channel <= 0.03928 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4,
      );
    return 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2];
  };
  const foregroundLuminance = luminance(foreground);
  const backgroundLuminance = luminance(background);
  return (
    (Math.max(foregroundLuminance, backgroundLuminance) + 0.05) /
    (Math.min(foregroundLuminance, backgroundLuminance) + 0.05)
  );
}

describe("浅色状态文字对比度", () => {
  it("成功与警告小字在各自底色上至少达到 4.5:1", () => {
    const light = css.match(/^:root(,[^{]*)?\s*\{[\s\S]*?\n\}/m)?.[0] ?? "";
    const token = (name: string) =>
      light.match(new RegExp(`--${name}:\\s*(#[0-9a-f]{6})`, "i"))?.[1] ?? "";

    expect(contrastRatio(token("status-ok"), token("status-ok-bg"))).toBeGreaterThanOrEqual(
      4.5,
    );
    expect(
      contrastRatio(token("status-warn"), token("status-warn-bg")),
    ).toBeGreaterThanOrEqual(4.5);
  });
});

describe("深色主题里控件的描边", () => {
  it("平时一档、悬停和选中更亮一档，两档一起抬", () => {
    // 只抬平时那档的话，选中的卡片反倒比没选中的更暗，看不出选了哪个。
    const dark = css.match(/^\[data-theme="dark"\]\s*\{[\s\S]*?\n\}/m)?.[0] ?? "";
    const token = (name: string) =>
      dark.match(new RegExp(`--${name}:\\s*(#[0-9a-f]{6})`, "i"))?.[1] ?? "";
    const controls = css.match(/\[data-theme="dark"\] :where\([\s\S]*?\n\}/)?.[0] ?? "";
    expect(controls).toContain("--border-subtle: var(--border-control);");
    expect(controls).toContain("--border-strong: var(--border-control-strong);");

    const panel = token("surface-panel");
    expect(contrastRatio(token("border-control"), panel)).toBeGreaterThanOrEqual(3);
    expect(contrastRatio(token("border-control-strong"), panel)).toBeGreaterThan(
      contrastRatio(token("border-control"), panel) + 1,
    );
  });
});

describe("强调色令牌的用法约束", () => {
  it("前景色一律用 --accent-text，不用 --accent", () => {
    // --accent 是实心块的底色。它在暗色主题里刻意保持原值，白字才压得住；
    // --accent-text 才是随主题走的前景变体（暗色下会变亮）。
    // 拿 --accent 当图标/文字色，在近黑底上只有 3.7:1，而且与页面别处的强调蓝
    // 明显不是同一个颜色——左栏选中项、底部选中页签、空态图标一度全踩了这个坑。
    const misuse = [
      ...css.matchAll(
        /^[ \t]*(?:color|-webkit-text-fill-color):\s*var\(--accent\)\s*;/gm,
      ),
    ].map((match) => match[0].trim());

    expect(misuse).toEqual([]);
  });

  it("--accent-text 在两套主题下都有值", () => {
    // 上一条把前景都指向了 --accent-text；它若只在亮色下定义，等于把问题挪了个地方。
    const light = css.match(/^:root(,[^{]*)?\s*\{[\s\S]*?\n\}/m)?.[0] ?? "";
    const dark = css.match(/^\[data-theme="dark"\]\s*\{[\s\S]*?\n\}/m)?.[0] ?? "";

    expect(light).toMatch(/--accent-text:/);
    expect(dark).toMatch(/--accent-text:/);
  });
});

describe("动效的实现约束", () => {
  /** 取出所有 @keyframes 块（名字 -> 块内声明的属性集合）。 */
  function keyframeProperties() {
    const out = new Map<string, Set<string>>();
    const header = /@keyframes\s+([\w-]+)\s*\{/g;
    for (let match = header.exec(css); match; match = header.exec(css)) {
      let index = match.index + match[0].length;
      let depth = 1;
      while (depth > 0 && index < css.length) {
        if (css[index] === "{") depth += 1;
        else if (css[index] === "}") depth -= 1;
        index += 1;
      }
      const body = css.slice(match.index + match[0].length, index - 1);
      const properties = new Set(
        [...body.matchAll(/^[ \t]*([a-z-]+)[ \t]*:/gm)].map((line) => line[1]),
      );
      out.set(match[1], properties);
    }
    return out;
  }

  it("关键帧只动合成器扛得住的属性", () => {
    // 动 width/height/top/margin 这类会让浏览器每帧重排整棵子树——列表长一点就掉帧。
    // transform / opacity / clip-path 走合成，与布局无关，长文稿页面上也稳。
    const allowed = new Set([
      "transform",
      "opacity",
      "clip-path",
      "visibility",
      "animation-timing-function",
    ]);

    const offenders: string[] = [];
    for (const [name, properties] of keyframeProperties()) {
      for (const property of properties) {
        if (!allowed.has(property)) offenders.push(`${name}: ${property}`);
      }
    }

    expect(offenders).toEqual([]);
  });

  it("减少动效的全局兜底还在，且过渡与动画都关得掉", () => {
    // 真正保护前庭敏感用户的是这一块：无限循环的打字点、主题圆形揭开这些没有单独
    // 包 no-preference 的动画，全靠它压平。它一旦被删，整个应用的动效就再也关不掉了，
    // 而这种缺失在开发机上永远看不出来——开发者的系统通常没开「减少动态效果」。
    const reduce =
      css.match(
        /@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{[\s\S]*?\n\}\n/m,
      )?.[0] ?? "";

    expect(reduce).toMatch(/transition-duration:\s*0\.01ms\s*!important/);
    expect(reduce).toMatch(/animation-duration:\s*0\.01ms\s*!important/);
    expect(reduce).toMatch(/animation-iteration-count:\s*1\s*!important/);
    // 这里刻意不断言「圆形揭开也被关掉」：它只在用户亲手点切换按钮时触发，属于对直接
    // 操作的即时反馈，文件里有一段注释专门解释为什么减动效下也照常展示。断言它会把
    // 那个决定反过来钉死。
  });

  it("每个关键帧都真的被用上了", () => {
    // 留着没人用的关键帧，下次改动效时会照着一段死代码猜意图。
    const unused = [...keyframeProperties().keys()].filter(
      (name) => !new RegExp(`animation:[^;]*\\b${name}\\b`).test(css),
    );

    expect(unused).toEqual([]);
  });
});

describe("WebKit 18 兼容", () => {
  it("课程卡封面显式写满宽，否则旧版 WebKit 里 flex 纵向的 button 不拉伸子项，封面塌掉", () => {
    const rule = css.match(/^\.ca-course-cover\s*\{[\s\S]*?\n\}/m)?.[0] ?? "";
    expect(rule).toMatch(/width:\s*100%/);
    expect(rule).toMatch(/aspect-ratio:\s*16 \/ 10/);
  });
});

describe("安全区", () => {
  it("四个方向都取 env() 和 Android 原生系统栏边距的较大值", () => {
    for (const side of ["top", "right", "bottom", "left"]) {
      expect(css).toMatch(
        new RegExp(
          `--safe-${side}:\\s*max\\(env\\(safe-area-inset-${side}, 0px\\), var\\(--native-inset-${side}, 0px\\)\\)`,
        ),
      );
    }
  });

  it("其余地方不直接用 env(safe-area-inset-*)，否则 Android 上拿不到系统栏的边距", () => {
    const direct = css
      .split("\n")
      .filter(
        (line) =>
          /env\(safe-area-inset-(top|right|bottom|left)/.test(line) &&
          !/--safe-(top|right|bottom|left):/.test(line),
      );
    expect(direct).toEqual([]);
  });
});

describe("窄屏 shell 的响应式约束", () => {
  it("wide 触控平板竖屏仍使用单列、底栏预留和稳定的叠放工作台", () => {
    const shell =
      css.match(/^\.ca-app\[data-shell="stacked"\]\s*\{[\s\S]*?\n\}/m)?.[0] ?? "";
    const main =
      css.match(/^\.ca-app\[data-shell="stacked"\] \.ca-main\s*\{[\s\S]*?\n\}/m)?.[0] ?? "";
    const bottomInset =
      css.match(
        /^\.ca-app\[data-shell="stacked"\]\[data-view="library"\] \.ca-main\s*\{[\s\S]*?\n\}/m,
      )?.[0] ?? "";
    const stackedWorkbench =
      css.match(/^\.ca-wb\[data-layout="stacked"\]\s*\{[\s\S]*?\n\}/m)?.[0] ?? "";

    expect(shell).toMatch(/grid-template-columns:\s*minmax\(0, 1fr\)/);
    expect(main).toMatch(/var\(--safe-top\)/);
    expect(bottomInset).toMatch(/var\(--bottom-tab-h\)\s*\+\s*var\(--safe-bottom\)/);
    expect(stackedWorkbench).toMatch(/display:\s*flex/);
    expect(stackedWorkbench).toMatch(/flex-direction:\s*column/);
    expect(css).toMatch(
      /^\.ca-wb\[data-layout="stacked"\] \.ca-stage\s*\{\s*aspect-ratio:\s*16\s*\/\s*9;/m,
    );
    expect(css).toMatch(
      /^\.ca-wb\[data-layout="stacked"\] \.ca-panel-col\s*\{[\s\S]*?min-height:\s*0;/m,
    );
  });

  it("横屏让开安全区：左右两种外壳都让，上下只有左右分栏自己让；内边距挂在 .ca-app 上", () => {
    // 挂在 .ca-app 外面（如 #root）会让外壳的 clientWidth 随内边距变：手机横屏让出挖孔后
    // 跌破 wide 档、换成叠放外壳、内边距撤掉又回到 wide，两种外壳来回闪。
    const sides = css.match(/^\.ca-app\s*\{\s*padding-right[\s\S]*?\n\}/m)?.[0] ?? "";
    const sidebarShell =
      css.match(/^\.ca-app\[data-shell="sidebar"\]\s*\{[\s\S]*?\n\}/m)?.[0] ?? "";

    expect(sides).toMatch(/padding-right:\s*var\(--safe-right\);/);
    expect(sides).toMatch(/padding-left:\s*var\(--safe-left\);/);
    expect(sidebarShell).toMatch(/padding-top:\s*var\(--safe-top\);/);
    expect(sidebarShell).toMatch(/padding-bottom:\s*var\(--safe-bottom\);/);
    expect(css).not.toMatch(/#root:has/);
  });

  it("铺满整宽、贴底的移动端元素自己让开安全区（外壳的内边距管不到 fixed / absolute）", () => {
    const bottomTab = css.match(/^\.ca-bottom-tab\s*\{[\s\S]*?\n\}/m)?.[0] ?? "";
    const panelActions =
      css.match(/^\.ca-app\[data-shell="stacked"\] \.ca-workbench-panel-actions\s*\{[\s\S]*?\n\}/m)?.[0] ?? "";
    const scrollEnd =
      css.match(/^\.ca-app\[data-shell="stacked"\] \.ca-panel-scroll-end\s*\{[\s\S]*?\n\}/m)?.[0] ?? "";

    expect(bottomTab).toMatch(/padding-right:\s*var\(--safe-right\);/);
    expect(bottomTab).toMatch(/padding-left:\s*var\(--safe-left\);/);
    expect(panelActions).toMatch(/var\(--safe-bottom\)/);
    expect(scrollEnd).toMatch(/var\(--safe-bottom\)/);
  });
});

describe("阴影与过渡的写法约束", () => {
  function componentSources() {
    const files: string[] = [];
    // 功能模块、通用 UI 与页面都扫：裸 shadow 的案发地就在 src/pages/Home.tsx，
    // 只扫组件会放走页面里的同类问题。
    const roots = [resolve("src/features"), resolve("src/ui"), resolve("src/pages")];
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (entry.name.endsWith(".tsx") && !entry.name.includes(".test."))
          files.push(full);
      }
    };
    for (const root of roots) walk(root);
    return files;
  }

  it("阴影走主题令牌，不用 Tailwind 的原生档位", () => {
    // Tailwind 的 shadow-sm/lg/xl 是按浅色背景调的 10% 纯黑，放到暗色主题近黑的底上
    // 等于没有——浮层、选中丸、划选浮出的按钮全部与背景糊在一起。
    // 裸 shadow 与 shadow-sm 同源同病（也是浅色 10% 纯黑），一并拦截。
    // 例外是视频舞台里那两处：它们永远压在纯黑上，原生阴影在那儿本来就是对的。
    // 裸 shadow 的匹配只认「后面跟空白/引号/行尾」，shadow-[var(...)] 这类令牌引用不误伤。
    const bareShadow = /(?:^|\s)["']?shadow(?=\s|["']|$)/;
    const offenders: string[] = [];
    for (const file of componentSources()) {
      readFileSync(file, "utf8")
        .split("\n")
        .forEach((line, index) => {
          if (!/\bshadow-(sm|md|lg|xl|2xl)\b/.test(line) && !bareShadow.test(line)) return;
          if (line.includes("bg-black")) return;
          offenders.push(`${file.replace(resolve("src"), "")}:${index + 1}`);
        });
    }

    expect(offenders).toEqual([]);
  });

  it("自定义阴影令牌不与 Tailwind 的同名变量撞车", () => {
    // Tailwind v4 在 @theme 里定义 --shadow-xs/sm/md/lg/xl/2xl 并据此生成工具类。
    // 在 :root 上重定义同名变量，会连带改掉全应用 shadow-* 的输出——而且只在
    // 构建产物里看得出来，源码上一切正常。
    const reserved = ["xs", "sm", "md", "lg", "xl", "2xl", "inner", "none"];
    const declared = [...css.matchAll(/^\s*--shadow-([\w-]+)\s*:/gm)].map((m) => m[1]);

    expect(declared.filter((name) => reserved.includes(name))).toEqual([]);
  });

  it("暗色主题的每档阴影都带顶部内高光", () => {
    // 底已经接近纯黑，再黑也黑不出边界——暗色下把层次分开的其实是那道 inset 亮边，
    // 不是投影。去掉它，卡片、菜单、选中丸就全平贴在背景上了。
    const dark =
      css.match(/^\[data-theme="dark"\]\s*\{[\s\S]*?\n\}/m)?.[0] ?? "";
    const tokens = [...dark.matchAll(/--shadow-([\w-]+)\s*:\s*([^;]+);/g)];

    expect(tokens.length).toBeGreaterThan(0);
    expect(
      tokens.filter(([, , value]) => !value.includes("inset")).map(([, name]) => name),
    ).toEqual([]);
  });

  it("受光层不占用 box-shadow", () => {
    // .ca-sheen 会和挂着 --shadow-pop 的浮层按钮叠在同一个元素上。
    // 两条 box-shadow 是互相覆盖而不是叠加的，所以高光只能走 background-image。
    const sheen = css.match(/^\.ca-sheen\s*\{[\s\S]*?\n\}/m)?.[0] ?? "";

    expect(sheen).toMatch(/background-image:/);
    expect(sheen).not.toMatch(/box-shadow:/);
  });

  it("分隔条的触摸热区足够宽，发丝线本身仍是 1px", () => {
    // 触屏上没有鼠标的 1px 精度：热区来自透明伪元素，必须比线宽得多。
    const line = css.match(/^\.ca-resizer\s*\{[\s\S]*?\n\}/m)?.[0] ?? "";
    expect(line).toMatch(/width:\s*1px/);

    const coarse = css.match(
      // 只在同一个 @media 块里找（块结束于顶格的「}」）：前面别的文件也有触屏样式，跨过去会抓到普通那条。
      /@media\s*\(pointer:\s*coarse\)[^{]*\{(?:(?!\n\})[\s\S])*?\.ca-resizer::after\s*\{([\s\S]*?)\}/,
    )?.[1] ?? "";
    const reach = Math.abs(Number(coarse.match(/left:\s*(-?\d+)px/)?.[1] ?? 0));
    expect(reach).toBeGreaterThanOrEqual(10);
    // 1px 的线 + 两侧各伸出 reach：触控靶至少 24px。
    expect(1 + reach * 2).toBeGreaterThanOrEqual(24);
    // 条件里必须有 any-pointer：iPad 接触控板时 pointer 是 fine，只写 pointer 会让手指拿不到热区。
    expect(css).toMatch(/@media[^{]*\(any-pointer:\s*coarse\)[^{]*\{(?:(?!\n\})[\s\S])*?\.ca-resizer::after/);
  });

  it("不用 transition-all", () => {
    // transition-all 会把「所有」属性都纳入过渡，包括 width/height 这类触发重排的。
    // 进度条正是这么写的：宽度由内联样式驱动，每帧都要重排一次父容器。
    // 写清楚要过渡哪个属性，别人也才看得出这里到底想动什么。
    const offenders = componentSources().filter((file) =>
      /\btransition-all\b/.test(readFileSync(file, "utf8")),
    );

    expect(offenders.map((file) => file.replace(resolve("src"), ""))).toEqual([]);
  });

  it("开关的触摸区靠伪元素补足，不会把药丸撑成圆", () => {
    // 开关是「控件长相即尺寸」的少数派：ca-touch-44 的 min-width/min-height 会把 38×22
    // 的药丸拉成 44×44 的圆（触屏上开与关都成了带白点的圆球，像单选按钮）。
    // 命中区必须来自居中的透明伪元素，且两个方向都不小于 44px。
    const hit = css.match(/^\.ca-switch::after\s*\{[\s\S]*?\n\}/m)?.[0] ?? "";
    expect(hit).toMatch(/width:\s*44px/);
    expect(hit).toMatch(/height:\s*44px/);
    // 居中：药丸视觉尺寸不变，命中区四周对称外扩，不会偏向一侧。
    expect(hit).toMatch(/top:\s*50%/);
    expect(hit).toMatch(/left:\s*50%/);
    expect(hit).toMatch(/translate\(\s*-50%\s*,\s*-50%\s*\)/);
  });
});

describe("iPad 长按播放器", () => {
  it("整个播放器表面（含盖在画面上的手势层）都关掉选中与 callout", () => {
    // 长按的落点通常是盖在 <video> 上的透明手势层，不是 video 本身。只给 video
    // 关选中时，选中会从覆盖层扩展成整块：iOS 给画面套一圈蓝框并弹「复制」。
    const surface =
      css.match(/\[data-video-player\],\s*\[data-video-player\] \*\s*\{([\s\S]*?)\}/)?.[1] ?? "";

    expect(surface).toMatch(/-webkit-touch-callout:\s*none/);
    expect(surface).toMatch(/-webkit-user-select:\s*none/);
    expect(surface).toMatch(/user-select:\s*none/);
    expect(surface).toMatch(/-webkit-user-drag:\s*none/);
    // 播放器外的正文（文稿、字幕、对话）仍要能选词复制：选择器不能宽到 html/body。
    expect(surface).not.toMatch(/^(html|body|\*)/);
  });
});
