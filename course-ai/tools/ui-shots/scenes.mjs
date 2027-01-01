/**
 * 截图场景。每个场景从首页（内存路由，刷新即回到 /）独立出发，一个场景可以拍多张。
 * `devices` 缺省表示只在桌面拍；手机/平板的导航是底部 Tab，入口与桌面 rail 不同。
 */

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

const COURSE = /^机器学习导论/;
const VIDEO = /梯度下降的直觉/;

/** 桌面走 rail 的按钮，手机/平板走底部 Tab。 */
async function nav(page, railLabel, tabLabel) {
  const rail = page.getByRole("button", { name: railLabel, exact: true });
  if (await rail.first().isVisible().catch(() => false)) return rail.first().click();
  return page.getByRole("button", { name: tabLabel, exact: true }).first().click();
}

/** 应用当前是桌面式侧栏布局，还是窄屏上下叠放 + 底部 Tab（与设备无关：iPad 横屏也是侧栏）。 */
async function sidebarShell(page) {
  return (await page.locator(".ca-app").first().getAttribute("data-shell")) === "sidebar";
}

/** 竖着拿的平板首页是课程列表（和手机一样），没有牌堆、书架和课桌可拍。 */
function homeIsList(page) {
  const { width, height } = page.viewportSize();
  return width < height;
}

async function openCourse(page) {
  await page.getByRole("button", { name: COURSE }).first().click();
}

async function openVideo(page) {
  await openCourse(page);
  await page.getByRole("button", { name: VIDEO }).first().click();
  // 打开视频走共享元素过渡，工作台要等过渡回调里的导航落地才出现。
  await page.locator("[data-video-player]").first().waitFor({ timeout: 5000 });
}

/** 设置里的一个分类。只在分类列表里找：侧栏、底栏也有「AI 助手」「学习」，点到那颗会弹出助手面板、把后面的都挡住。 */
function settingsCategory(page, label) {
  return page
    .getByRole("navigation", { name: "设置分类" })
    .getByRole("button", { name: label, exact: true });
}

/** 在课件大图、暂停的画面上用触控笔画一笔。`points` 是画面上的相对位置（0～1），中间补成平滑的一串点。 */
async function penStroke(page, points) {
  await page.evaluate((path) => {
    const stage = document.querySelector('[data-testid="ink-stage"]');
    const box = (stage.querySelector("img") ?? stage).getBoundingClientRect();
    const fire = (type, [x, y], pressure, buttons) =>
      stage.dispatchEvent(
        new PointerEvent(type, {
          bubbles: true, cancelable: true, pointerId: 77, pointerType: "pen", isPrimary: true,
          clientX: box.left + x * box.width, clientY: box.top + y * box.height, pressure, buttons, button: 0,
        }),
      );
    const all = [];
    for (let i = 0; i + 1 < path.length; i += 1) {
      for (let k = 0; k < 8; k += 1) {
        const t = k / 8;
        all.push([path[i][0] + (path[i + 1][0] - path[i][0]) * t, path[i][1] + (path[i + 1][1] - path[i][1]) * t]);
      }
    }
    all.push(path[path.length - 1]);
    fire("pointerdown", all[0], 0.3, 1);
    all.forEach((at, i) => fire("pointermove", at, 0.35 + 0.35 * Math.sin((Math.PI * i) / all.length), 1));
    fire("pointerup", all[all.length - 1], 0, 0);
  }, points);
}

/** 圈一圈：首尾交叉一点，像手画的。 */
function circle(cx, cy, rx, ry) {
  return Array.from({ length: 22 }, (_, i) => {
    const a = -2.2 + (i / 20) * Math.PI * 2;
    const wobble = 1 + 0.04 * Math.sin(i * 1.7);
    return [cx + rx * wobble * Math.cos(a), cy + ry * wobble * Math.sin(a)];
  });
}

/** 写「步长」两个字的笔画（单位是课件图的宽高）。 */
function handwriting(x, y) {
  const at = (points) => points.map(([px, py]) => [x + px * 0.06, y + py * 0.1]);
  const bu = [
    [[0.5, 0], [0.5, 0.4]], [[0.5, 0.18], [0.75, 0.16]], [[0.25, 0.18], [0.25, 0.4]], [[0.1, 0.42], [0.9, 0.38]],
    [[0.5, 0.45], [0.5, 0.75]], [[0.3, 0.52], [0.2, 0.66]], [[0.7, 0.5], [0.8, 0.6]], [[0.78, 0.62], [0.5, 0.88], [0.15, 1]],
  ];
  const chang = [
    [[1.75, 0.02], [1.55, 0.2], [1.35, 0.3]], [[1.1, 0.46], [2, 0.42]], [[1.4, 0], [1.4, 0.95], [1.62, 0.82]], [[1.5, 0.46], [1.7, 0.72], [2.02, 0.96]],
  ];
  return [...bu, ...chang].map(at);
}

/** 切到笔记：平板竖屏分栏时笔记常驻右边，没有这个标签。 */
async function openNotes(page) {
  const tab = page.getByRole("tab", { name: /笔记/ });
  if (await tab.count()) await tab.click();
}

/** 写入字幕显示偏好后刷新：模式（original / bilingual / translation）与译文语言。 */
async function captionPrefs(page, mode, lang) {
  await page.evaluate(([m, l]) => {
    localStorage.setItem("course-ai-caption-mode", m);
    localStorage.setItem("course-ai-translation-lang", l);
  }, [mode, lang]);
  await page.reload({ waitUntil: "networkidle" });
}

/** 把 mock 截获的分享图（前端画好、交给后端保存的 PNG）落盘，便于直接审图。 */
async function dumpShareImages(page, out, prefix) {
  const images = await page.evaluate(() => window.__shareImages.splice(0));
  for (const [k, image] of images.entries()) {
    const suffix = images.length > 1 ? `-${k}` : "";
    writeFileSync(resolve(out, `${prefix}${suffix}.png`), Buffer.from(image.pngBase64, "base64"));
  }
  return images.length;
}

const ALL = ["desktop", "phone", "tablet"];

/**
 * 「视频画面」场景用的一段片子（ffmpeg 现场生成，放在输出目录）：前 2 秒白底课件
 * （黑色标题和正文行、红色框线、蓝色色块），后 2 秒是拍人的镜头那种满画面彩色（testsrc2）。
 * 没装 ffmpeg 返回 null。WebM/VP8：Playwright 自带的 Chromium 不解 H.264。
 */
function toneDemoVideo(out) {
  const file = resolve(out, "video-tone-demo.webm");
  if (existsSync(file)) return file;
  const lines = [520, 460, 540, 380].map(
    (width, k) => `drawbox=x=96:y=${150 + k * 46}:w=${width}:h=16:color=0x2b2b2b:t=fill`,
  );
  const slide = [
    "color=c=0xfbfbf8:s=960x540:r=10:d=2",
    "drawbox=x=72:y=64:w=360:h=44:color=0x1a1a1a:t=fill",
    ...lines,
    "drawbox=x=600:y=330:w=280:h=150:color=0xc0362c:t=6",
    "drawbox=x=96:y=360:w=200:h=110:color=0x0b6bcb:t=fill",
  ].join(",");
  try {
    execFileSync("ffmpeg", [
      "-y", "-loglevel", "error",
      "-f", "lavfi", "-i", slide,
      "-f", "lavfi", "-i", "testsrc2=s=960x540:r=10:d=2",
      "-filter_complex", "[0:v][1:v]concat=n=2:v=1[v]",
      "-map", "[v]", "-c:v", "libvpx", "-b:v", "600k", "-auto-alt-ref", "0",
      file,
    ]);
    return file;
  } catch {
    return null;
  }
}

/** 等高线：同心椭圆，中心是最低点。 */
const CONTOURS = [230, 172, 116, 62]
  .map((rx) => `<ellipse cx="250" cy="190" rx="${rx}" ry="${Math.round(rx * 0.62)}" fill="none" stroke="#c4cfc8" stroke-width="2"/>`)
  .join("") + `<circle cx="250" cy="190" r="6" fill="#22262a"/>`;
const path = (points, color) =>
  `<polyline points="${points}" fill="none" stroke="${color}" stroke-width="3.5" stroke-linejoin="round"/>` +
  points.split(" ").map((p) => `<circle cx="${p.split(",")[0]}" cy="${p.split(",")[1]}" r="5" fill="${color}"/>`).join("");

/** 「梯度下降的直觉」这一讲的四页课件，章节时间和示例课程一致（00:00 / 03:00 / 07:00 / 11:00）。 */
const LECTURE_SLIDES = [
  {
    title: "回顾：损失函数",
    formula: "L(θ) = <span class='u'>1</span>⁄<span class='u'>n</span> ∑ ℓ( f(x<sub>i</sub>; θ), y<sub>i</sub> )",
    points: ["损失越小，模型在训练数据上越准", "训练，就是在参数空间里找最低点"],
    svg: `<path d="M40 60 Q250 560 460 60" fill="none" stroke="#22262a" stroke-width="3"/>${path("380,170", "#d9822b")}<line x1="300" y1="330" x2="460" y2="10" stroke="#1f6f55" stroke-width="2.5" stroke-dasharray="8 6"/>`,
  },
  {
    title: "梯度：最陡的上坡方向",
    formula: "∇L(θ) = ( ∂L⁄∂θ<sub>1</sub>, …, ∂L⁄∂θ<sub>d</sub> )",
    points: ["梯度指向函数增长最快的方向", "沿负梯度走，下降最快", "梯度和等高线处处垂直"],
    svg: `${CONTOURS}<line x1="392" y1="282" x2="318" y2="232" stroke="#d9822b" stroke-width="4"/><path d="M318 232 l18 2 l-9 13z" fill="#d9822b"/><circle cx="392" cy="282" r="6" fill="#d9822b"/>`,
  },
  {
    title: "学习率：步子迈多大",
    formula: "θ ← θ − η ∇L(θ)",
    points: ["η 太小：走得稳，但很慢", "η 太大：来回震荡，甚至发散", "实践里常先大后小（学习率衰减）"],
    svg: `${CONTOURS}${path("40,120 64,128 88,136 112,144 136,152", "#1f6f55")}${path("440,300 90,110 400,270 140,130 330,240 200,160", "#c0392b")}`,
  },
  {
    title: "随机梯度下降与小批量",
    formula: "θ ← θ − η ∇L<sub>B</sub>(θ)",
    points: ["每一步只用一个小批量 B 估计梯度", "一步更便宜，路线带着噪声", "噪声有时还能帮着跳出浅坑"],
    svg: `${CONTOURS}${path("36,86 92,76 120,128 176,118 196,162 236,150 244,184", "#d9822b")}`,
  },
];

function slideHtml({ title, formula, points, svg }, index) {
  return `<!doctype html><html><head><meta charset="utf-8"><style>
*{box-sizing:border-box;margin:0;padding:0}
body{width:1280px;height:720px;overflow:hidden;position:relative;background:#fbfaf6;color:#22262a;
  font-family:"PingFang SC","Noto Sans CJK SC","WenQuanYi Zen Hei",sans-serif}
.top{position:absolute;left:76px;top:40px;font-size:18px;color:#8a9096}
.bar{position:absolute;left:76px;top:86px;width:56px;height:5px;border-radius:3px;background:#1f6f55}
h1{position:absolute;left:76px;top:106px;font-size:46px;font-weight:700}
.f{position:absolute;left:76px;top:200px;padding:12px 22px;border-radius:10px;background:#eaf1ec;
  font:italic 34px "Times New Roman","DejaVu Serif",serif}
.f sub{font-size:60%}.u{font-style:normal}
ul{position:absolute;left:76px;top:300px;width:600px;list-style:none;font-size:27px;line-height:1.85}
li::before{content:"";display:inline-block;width:9px;height:9px;border-radius:50%;background:#1f6f55;margin:0 18px 5px 0}
svg{position:absolute;right:70px;top:150px}
.page{position:absolute;right:76px;bottom:34px;font-size:16px;color:#a0a6ab}
</style></head><body>
<div class="top">机器学习导论 · 第 3 讲 · 梯度下降的直觉</div>
<div class="bar"></div><h1>${title}</h1><div class="f">${formula}</div>
<ul>${points.map((p) => `<li>${p}</li>`).join("")}</ul>
<svg width="500" height="380" viewBox="0 0 500 380">${svg}</svg>
<div class="page">${index} / ${LECTURE_SLIDES.length}</div>
</body></html>`;
}

/**
 * README 的图用的一段「课」：上面四页课件由 Chromium 现场画，按章节时间拼成和示例课第 3 讲
 * 一样长（26:23）的 WebM，每秒一帧。放在输出目录，同一次拍摄里只生成一次；没装 ffmpeg 返回 null。
 */
const LECTURE_CUTS = [0, 180, 420, 660, 1583];

/** 四页课件各画成一张 1280×720 的 PNG（已有就不重画），返回路径。 */
async function lectureSlidePngs(page, out) {
  const files = LECTURE_SLIDES.map((_, k) => resolve(out, `lecture-slide-${k + 1}.png`));
  if (files.every((f) => existsSync(f))) return files;
  const tab = await page.context().newPage();
  await tab.setViewportSize({ width: 1280, height: 720 });
  for (const [k, slide] of LECTURE_SLIDES.entries()) {
    await tab.setContent(slideHtml(slide, k + 1));
    await tab.screenshot({ path: files[k] });
  }
  await tab.close();
  return files;
}

async function lectureDemoVideo(page, out) {
  const file = resolve(out, "lecture-demo.webm");
  const pngs = await lectureSlidePngs(page, out);
  if (existsSync(file)) return file;
  const inputs = [];
  const cuts = LECTURE_CUTS;
  for (const [k, png] of pngs.entries()) {
    inputs.push("-loop", "1", "-framerate", "1", "-t", String(cuts[k + 1] - cuts[k]), "-i", png);
  }
  const joined = LECTURE_SLIDES.map((_, k) => `[${k}:v]scale=1920:1080,setsar=1[s${k}]`).join(";");
  const concat = LECTURE_SLIDES.map((_, k) => `[s${k}]`).join("") + `concat=n=${LECTURE_SLIDES.length}:v=1,format=yuv420p[v]`;
  try {
    execFileSync("ffmpeg", [
      "-y", "-loglevel", "error", ...inputs,
      "-filter_complex", `${joined};${concat}`,
      "-map", "[v]", "-r", "1", "-g", "10", "-c:v", "libvpx", "-b:v", "400k",
      "-deadline", "realtime", "-cpu-used", "8", "-auto-alt-ref", "0",
      file,
    ]);
    return file;
  } catch {
    return null;
  }
}

/** 把本地文件当作本机媒体服务的地址交给 <video>：带 CORS 头、支持 Range（不然 <video> 当它不能跳转，停在第 0 秒）。
 *  载入前写进 `window.__mockMediaUrl`，mock 的 `cmd_media_url` 就交出这个地址；调用方之后要刷新页面。 */
async function serveMedia(page, url, file) {
  const body = readFileSync(file);
  await page.route(`${url}*`, (route) => {
    const headers = { "content-type": "video/webm", "access-control-allow-origin": "*", "accept-ranges": "bytes" };
    const match = /bytes=(\d+)-(\d*)/.exec(route.request().headers().range ?? "");
    if (!match) return route.fulfill({ status: 200, body, headers });
    const start = Number(match[1]);
    const end = match[2] ? Math.min(Number(match[2]), body.length - 1) : body.length - 1;
    return route.fulfill({
      status: 206,
      body: body.subarray(start, end + 1),
      headers: { ...headers, "content-range": `bytes ${start}-${end}/${body.length}` },
    });
  });
  await page.addInitScript((u) => {
    window.__mockMediaUrl = u;
  }, url);
}

/** 找出 mp4 里文件头（ftyp + moov）和索引（sidx）各在哪几个字节，写成 B 站清单里那种「0-937」。 */
function segmentRanges(file) {
  const body = readFileSync(file);
  for (let at = 0; at + 8 <= body.length; ) {
    const size = body.readUInt32BE(at);
    if (body.toString("latin1", at + 4, at + 8) === "sidx") {
      return { initRange: `0-${at - 1}`, indexRange: `${at}-${at + size - 1}` };
    }
    at += size;
  }
  throw new Error(`${file} 里没有 sidx`);
}

/** 从 B 站边看边放的那种视频：画面和声音分开的两路，画面有 1080P 和 480P 两档。内容是示例课的第一页课件，
 *  只编开头一分钟（清单里照样写整讲那么长），场景只放开头几秒。VP9 + Opus：Playwright 自带的 Chromium
 *  不解 H.264。没装 ffmpeg 返回 false。 */
async function serveOnlineStream(page, out, { loginQuality = null, down = false } = {}) {
  const [slide] = await lectureSlidePngs(page, out);
  const video = (size) => ["-loop", "1", "-framerate", "5", "-t", "60", "-i", slide, "-vf", `scale=${size},format=yuv420p`, "-c:v", "libvpx-vp9", "-b:v", "300k", "-g", "25", "-deadline", "realtime", "-cpu-used", "8", "-row-mt", "1"];
  const files = {
    v80: video("1920:1080"),
    v32: video("852:480"),
    a30280: ["-f", "lavfi", "-t", "60", "-i", "anullsrc=r=48000:cl=mono", "-c:a", "libopus", "-b:a", "16k", "-frag_duration", "5000000"],
  };
  const base = "http://127.0.0.1:47999/m/stream/";
  const track = (id, extra) => ({ id, quality: Number(id.slice(1)), ...segmentRanges(resolve(out, `stream-${id}.mp4`)), ...extra });
  for (const [id, args] of Object.entries(files)) {
    const file = resolve(out, `stream-${id}.mp4`);
    try {
      const dash = ["-movflags", "+dash+global_sidx+delay_moov"];
      if (!existsSync(file)) execFileSync("ffmpeg", ["-y", "-loglevel", "error", ...args, ...dash, file]);
    } catch {
      return false;
    }
    await serveMedia(page, `${base}${id}.mp4`, file);
  }
  const vp9 = { mime: "video/mp4", codecs: "vp09.00.40.08" };
  const all = [
    track("v80", { ...vp9, bandwidth: 300_000, width: 1920, height: 1080 }),
    track("v32", { ...vp9, bandwidth: 100_000, width: 852, height: 480 }),
  ];
  await page.addInitScript((mock) => {
    window.__mockStream = mock;
  }, {
    stream: {
      durationMs: 1_583_000,
      video: loginQuality ? all.slice(1) : all,
      audio: track("a30280", { mime: "audio/mp4", codecs: "opus", bandwidth: 16_000, width: 0, height: 0 }),
      loginQuality,
    },
    down,
    urls: Object.fromEntries(Object.keys(files).map((id) => [id, `${base}${id}.mp4`])),
  });
  return true;
}

/** `pnpm shots --lecture-video`：每个场景载入前先把示例课换成上面那段课件视频（默认是一段无声音频，
 *  画面区只有占位）。官网和 README 的图这样拍；没装 ffmpeg 时报错。 */
export async function useLectureVideo(page, out) {
  const file = await lectureDemoVideo(page, out);
  if (!file) throw new Error("--lecture-video 要 ffmpeg 现场生成一段视频");
  await serveMedia(page, "http://127.0.0.1:47999/m/lecture-demo", file);
  await serveLectureSlides(page, out);
}

/** 课件面板换成示例课那四页（不用 ffmpeg）：按章节时间切开，课件文字就是页面上的字。
 *  要在载入页面之前调，已经打开的调完刷新。 */
async function serveLectureSlides(page, out) {
  const base = "http://127.0.0.1:47999/m/slides/";
  const pngs = await lectureSlidePngs(page, out);
  await page.route(`${base}*`, (route) => {
    const k = Number(/lecture-slide-(\d+)/.exec(route.request().url())?.[1] ?? 0) - 1;
    if (!pngs[k]) return route.fulfill({ status: 404 });
    return route.fulfill({
      status: 200,
      body: readFileSync(pngs[k]),
      headers: { "content-type": "image/png", "access-control-allow-origin": "*" },
    });
  });
  const strip = (html) => html.replace(/<[^>]+>/g, "");
  const slides = LECTURE_SLIDES.map((slide, k) => ({
    imagePath: `lecture-slide-${k + 1}.png`,
    startMs: LECTURE_CUTS[k] * 1000,
    endMs: LECTURE_CUTS[k + 1] * 1000,
    ocrText: [slide.title, strip(slide.formula), ...slide.points].join("\n"),
  }));
  await page.addInitScript(
    ({ slides, base }) => {
      window.__mockLectureSlides = { slides, base };
    },
    { slides, base },
  );
}

/** 把播放器停到第 `seconds` 秒，等那一帧画出来。 */
async function seekStage(page, seconds) {
  await page.evaluate(async (s) => {
    const video = document.querySelector("[data-video-player] video");
    if (!video) throw new Error("没有 <video>");
    // 按状态等，不等事件：`loadeddata` 可能早就过了，这会儿正在跳到上次进度。等不到就报出停在哪一步，不干等。
    const until = async (ready, what) => {
      for (let i = 0; !ready(); i += 1) {
        const { readyState, networkState, currentTime } = video;
        if (i === 160) throw new Error(`视频没${what}：${JSON.stringify({ readyState, networkState, currentTime })}`);
        await new Promise((r) => setTimeout(r, 50));
      }
    };
    await until(() => video.readyState >= 2, "载好");
    // 机器忙时「跳到上次进度」可能比这里晚到、把位置盖掉：停稳了再看一眼，不在就再跳一次。
    for (let tries = 0; tries < 3; tries += 1) {
      video.pause();
      video.currentTime = s;
      await until(() => !video.seeking && video.readyState >= 2, "跳到位");
      await new Promise((r) => setTimeout(r, 150));
      if (!video.seeking && Math.abs(video.currentTime - s) < 1) return;
    }
    throw new Error(`视频停不在 ${s} 秒，现在是 ${video.currentTime}`);
  }, seconds);
}

/** 文字教材场景用的 PDF：用 Chromium 现场印一本四页的小书（A5，带书签），不往仓库里放二进制。
 *  WebKit 印不了 PDF：那时不给原文件，阅读器退回文字版。 */
const TEXTBOOK_HTML = `<!doctype html><html><head><meta charset="utf-8"><style>
body{font-family:"Songti SC","Noto Serif CJK SC","WenQuanYi Zen Hei",serif;font-size:10.5pt;line-height:1.75;margin:0;color:#222}
h1{font-size:20pt;font-weight:600;margin:0 0 18pt}h2{font-size:13pt;margin:16pt 0 6pt}
p{text-indent:2em;margin:0 0 6pt;text-align:justify}.page{page-break-after:always}
</style></head><body>
<div class="page"><h1>第一章 随机事件</h1><p>概率论研究的是随机现象的统计规律。我们先从随机试验说起：在相同条件下可以重复进行、每次结果事先不能确定、但所有可能结果事先已知的试验，叫做随机试验。</p><h2>1.1 样本空间</h2><p>随机试验所有可能结果组成的集合称为样本空间，记作 Ω。样本空间中的元素称为样本点。例如掷一枚硬币，样本空间就是 {正面, 反面}。</p></div>
<div class="page"><p>样本空间可以是有限集，也可以是无限集。记录某地一天的最高气温，样本空间是一个区间；记录一部电话一天接到的呼叫次数，样本空间是全体非负整数。</p><h2>1.2 随机事件</h2><p>样本空间的子集称为随机事件，简称事件。在一次试验中，当且仅当事件包含的某个样本点出现时，称这个事件发生。</p></div>
<div class="page"><p>事件之间有包含、相等、和、积、差、互斥与对立等关系，它们和集合的运算一一对应。把事件看成集合，用文氏图来想，常常一目了然。</p><h2>1.3 频率与概率</h2><p>在相同条件下重复 n 次试验，事件 A 发生的次数与 n 之比称为事件 A 发生的频率。当 n 增大时，频率会稳定在某个常数附近。</p></div>
<div><p>概率的公理化定义：对每个事件 A 赋予一个实数 P(A)，满足非负性、规范性和可列可加性，就称 P(A) 为事件 A 的概率。</p></div>
</body></html>`;

// 导入时拍的整本书：封面、目录、两章（每章几节）、参考文献，拆讲时能看出「按章 / 按小节」。
const TEXTBOOK_BOOK_HTML = (() => {
  const para = (topic) =>
    `<p>${topic}是这一节要弄清的概念。先看定义：把试验的全部可能结果放在一起考虑，再看我们关心的那一部分结果；定义里的每个条件都对应一种常见的误解，读的时候逐条对照例子。</p>` +
    `<p>例题：掷两枚骰子，问点数之和为七的可能有多少种。把结果写成有序数对，列成六行六列的表，沿副对角线数，一共六种。换成点数之和为八，答案是五种；注意数对 (4, 4) 只算一次。</p>` +
    `<p>小结：${topic}的关键在于先说清试验是什么、结果怎么记，再谈事件和概率。习题里常见的错，几乎都出在这一步没有写清楚。</p>`;
  const chapter = (title, sections) =>
    `<h1>${title}</h1>` + sections.map((name) => `<h2>${name}</h2>${para(name.replace(/^[\d.]+\s*/, ""))}`).join("") + '<div class="page"></div>';
  return (
    TEXTBOOK_HTML.slice(0, TEXTBOOK_HTML.indexOf("<body>") + 6) +
    '<div class="page" style="padding-top:40%;text-align:center"><div style="font-size:26pt">概率论讲义</div><div style="margin-top:12pt">第二版</div></div>' +
    '<div class="page"><div style="font-size:15pt;margin-bottom:12pt">目录</div><p>第一章 随机事件……3</p><p>第二章 随机变量……6</p><p>参考文献……9</p></div>' +
    chapter("第一章 随机事件", ["1.1 样本空间", "1.2 随机事件", "1.3 频率与概率"]) +
    chapter("第二章 随机变量", ["2.1 离散型随机变量", "2.2 分布函数", "2.3 连续型随机变量"]) +
    "<h1>参考文献</h1><p>[1] 概率论与数理统计（第四版）。</p></body></html>"
  );
})();

// 考纲对照场景里导入的 PDF：排版像正式的考试大纲，一行写满会折行，页脚有页码。
const SYLLABUS_HTML = `<!doctype html><html lang="zh"><head><meta charset="utf-8"><style>
  body{font-family:serif;font-size:10.5pt;line-height:1.8} h1{font-size:15pt;text-align:center} h2{font-size:12pt}
</style></head><body><h1>机器学习导论 考试大纲</h1>
<p>考试形式：闭卷，120 分钟，满分 100 分。</p>
<h2>一、优化方法</h2><p>考试内容</p><p>梯度&emsp;学习率&emsp;随机梯度下降&emsp;牛顿法&emsp;动量法</p><p>考试要求</p>
<p>1．理解梯度的概念，掌握梯度下降法的迭代公式。</p><p>2．掌握学习率的选取与学习率衰减。</p>
<p>3．了解随机梯度下降与小批量梯度下降的区别。</p><p>4．会用牛顿法求无约束优化问题的极值点。</p>
<h2>二、模型与泛化</h2><p>考试要求</p>
<p>1．理解交叉验证的作用，会用 k 折交叉验证选择超参数，并能说明为什么测试集不能参与选择。</p>
<p>2．了解早停法。</p></body></html>`;

const shotPdfs = new Map();

async function makeShotPdf(page, html) {
  if (!shotPdfs.has(html)) {
    const maker = await page.context().browser().newPage();
    try {
      await maker.setContent(html);
      shotPdfs.set(
        html,
        await maker.pdf({ format: "A5", outline: true, tagged: true, margin: { top: "56px", bottom: "56px", left: "52px", right: "52px" } }),
      );
    } catch {
      shotPdfs.set(html, Buffer.alloc(0));
    } finally {
      await maker.close();
    }
  }
  return shotPdfs.get(html);
}

async function serveTextbookPdf(page, html = TEXTBOOK_HTML) {
  const pdf = await makeShotPdf(page, html);
  await page.route("**/__shot/textbook.pdf", (route) =>
    pdf.length ? route.fulfill({ body: pdf, contentType: "application/pdf" }) : route.fulfill({ status: 404, body: "" }),
  );
}

async function openTextbook(page) {
  await page.evaluate(() => localStorage.setItem("__shot-textbook", "1"));
  await page.reload({ waitUntil: "networkidle" });
  await openCourse(page);
  await page.getByRole("button", { name: /第一章 随机事件/ }).first().click();
  await page.locator(".ca-doc-stage").first().waitFor({ timeout: 5000 });
}


/** 找到页面上内容最长的那个滚动区，往下逐屏截（最多 5 屏）：整页截图截不到内层滚动区。 */
async function scrollShots(page, shot) {
  for (let i = 1; i <= 5; i++) {
    const moved = await page.evaluate(() => {
      let best = null;
      for (const el of document.querySelectorAll("*")) {
        const overflow = getComputedStyle(el).overflowY;
        if (overflow !== "auto" && overflow !== "scroll") continue;
        const extra = el.scrollHeight - el.clientHeight;
        if (extra > 4 && (!best || extra > best.scrollHeight - best.clientHeight)) best = el;
      }
      if (!best) return false;
      const before = best.scrollTop;
      best.scrollTop = before + best.clientHeight * 0.85;
      return best.scrollTop > before;
    });
    if (!moved) break;
    await shot(`p${i + 1}`);
  }
}

export const scenes = [
  { name: "home", devices: ALL, run: async ({ shot }) => shot() },
  {
    // 第一次打开、还没配大模型：首次使用向导（本机识别 + 大模型，标着一小时课的花费）。
    name: "setup",
    devices: ALL,
    run: async ({ page, shot }) => {
      await page.evaluate(() => {
        localStorage.setItem("__shot-setup", "1");
        localStorage.setItem("__shot-empty", "1");
      });
      await page.reload({ waitUntil: "networkidle" });
      await page.getByRole("dialog", { name: "开始之前" }).waitFor();
      await page.getByText("一小时课约").first().waitFor();
      await shot();
      await page.evaluate(() => {
        localStorage.removeItem("__shot-setup");
        localStorage.removeItem("__shot-empty");
      });
    },
  },
  {
    // 课程多于 4 门：主页课程叠成牌堆；再翻一张看「甩回牌底」后的样子。
    name: "home-deck",
    devices: ["desktop", "tablet"],
    run: async ({ page, shot }) => {
      if (homeIsList(page)) return;
      await page.evaluate(() => localStorage.setItem("__shot-many-courses", "1"));
      await page.reload({ waitUntil: "networkidle" });
      await page.locator(".ca-deck-stack").first().waitFor();
      await shot();
      await page.getByRole("button", { name: "下一门" }).first().click();
      await page.waitForTimeout(600);
      await shot("next");
    },
  },
  {
    // AI 判断的封面：第二门课写关键术语，第三门课是 AI 画的图；再打开封面选择。
    name: "home-ai-covers",
    devices: ["desktop"],
    run: async ({ page, shot }) => {
      await page.evaluate(() => localStorage.setItem("__shot-ai-covers", "1"));
      await page.reload({ waitUntil: "networkidle" });
      await page.waitForTimeout(500);
      await shot();
      await page.getByRole("button", { name: "课程操作" }).last().click({ force: true });
      await page.getByRole("menuitem", { name: /封面/ }).click();
      await page.getByRole("list", { name: "封面样式" }).waitFor();
      await shot("picker");
    },
  },
  {
    // 课程库样式选「书架」：仪表盘和课桌里的课程都换成一面书架。
    name: "home-shelf",
    devices: ["desktop", "tablet"],
    run: async ({ page, shot }) => {
      if (homeIsList(page)) return;
      await page.evaluate(() => {
        localStorage.setItem("__shot-many-courses", "1");
        localStorage.setItem("course-ai-course-shelf", "shelf");
      });
      await page.reload({ waitUntil: "networkidle" });
      // 竖屏平板的首页是课程列表（CourseSidebar），不摆书架。
      await page.waitForTimeout(800);
      if ((await page.locator(".ca-shelf").count()) === 0) return;
      await page.locator(".ca-shelf").first().scrollIntoViewIfNeeded();
      await shot();
      await page.evaluate(() => localStorage.setItem("course-ai-home-layout", "desk"));
      await page.reload({ waitUntil: "networkidle" });
      await page.locator(".ca-shelf").first().waitFor();
      await page.locator(".ca-shelf").first().scrollIntoViewIfNeeded();
      await shot("desk");
    },
  },
  {
    // 设了考试（学习面板「考试倒数」，mock 里 12 天后期中）：课桌右栏立一块小黑板倒计时。
    name: "desk-exam",
    // 手机首页是课程列表，不摆课桌。
    devices: ["desktop", "tablet"],
    run: async ({ page, shot }) => {
      if (homeIsList(page)) return;
      await page.evaluate(() => localStorage.setItem("course-ai-home-layout", "desk"));
      await page.reload({ waitUntil: "networkidle" });
      await page.locator(".ca-exam-board").waitFor();
      await page.waitForTimeout(700);
      await shot();
    },
  },
  {
    // 主页样式选「课桌」。
    name: "home-desk",
    devices: ["desktop", "tablet"],
    run: async ({ page, shot }) => {
      if (homeIsList(page)) return;
      await page.evaluate(() => {
        localStorage.setItem("__shot-many-courses", "1");
        localStorage.setItem("course-ai-home-layout", "desk");
      });
      await page.reload({ waitUntil: "networkidle" });
      await page.locator(".ca-desk-surface").first().waitFor();
      await shot();
    },
  },
  {
    // 窗外的天气：选了上海以后，白天下雨、夜里下雪、起雾、雷雨。
    name: "home-desk-weather",
    devices: ["desktop"],
    run: async ({ page, shot }) => {
      await page.evaluate(() => {
        localStorage.setItem("__shot-many-courses", "1");
        localStorage.setItem("course-ai-home-layout", "desk");
        localStorage.setItem("course-ai-weather-place", JSON.stringify({ name: "上海", region: "中国", latitude: 31.22, longitude: 121.46 }));
      });
      for (const [weather, hour] of [["rain", 10], ["snow", 21], ["fog", 7], ["thunder", 18]]) {
        await page.evaluate((value) => localStorage.setItem("__shot-weather", value), weather);
        await page.clock.setFixedTime(new Date(2026, 10, 23, hour, 0));
        await page.reload({ waitUntil: "networkidle" });
        await page.locator(".ca-desk-window-wrap figcaption").waitFor();
        await shot(weather);
      }
    },
  },
  {
    // 窄一点的窗口（侧栏展开）：课桌两栏、牌堆上下排，笔记本封面在上。
    name: "home-desk-narrow",
    devices: ["desktop"],
    run: async ({ page, shot }) => {
      await page.evaluate(() => {
        localStorage.removeItem("__shot-many-courses");
        localStorage.setItem("course-ai-home-layout", "desk");
        localStorage.setItem("course-ai-weather-place", JSON.stringify({ name: "武汉", region: "中国", latitude: 30.59, longitude: 114.31 }));
        localStorage.setItem("__shot-weather", "cloudy");
      });
      for (const width of [1000, 1240, 1600]) {
        await page.setViewportSize({ width, height: 760 });
        await page.clock.setFixedTime(new Date(2026, 10, 23, 21, 0));
        await page.reload({ waitUntil: "networkidle" });
        await page.locator(".ca-desk-surface").first().waitFor();
        await page.waitForTimeout(400);
        await shot(String(width));
        await page.locator(".ca-desk-deck").scrollIntoViewIfNeeded();
        await page.waitForTimeout(300);
        await shot(`${width}-deck`);
      }
    },
  },
  {
    // 窗外的四季和月相：春、夏、秋、冬的白天，和几个夜晚的月亮（新月后、上弦、满月、下弦）。
    name: "home-desk-seasons",
    devices: ["desktop"],
    run: async ({ page, shot }) => {
      await page.evaluate(() => {
        localStorage.setItem("course-ai-home-layout", "desk");
        localStorage.removeItem("course-ai-weather-place");
      });
      const moments = [
        ["spring", new Date(2026, 3, 15, 11)],
        ["summer", new Date(2026, 6, 15, 11)],
        ["autumn", new Date(2026, 9, 15, 11)],
        ["winter", new Date(2026, 0, 15, 11)],
        ["crescent", new Date(2026, 10, 13, 22)],
        ["quarter", new Date(2026, 10, 17, 22)],
        ["full", new Date(2026, 10, 24, 22)],
        ["waning", new Date(2026, 11, 2, 22)],
      ];
      for (const [suffix, time] of moments) {
        await page.clock.setFixedTime(time);
        await page.reload({ waitUntil: "networkidle" });
        await page.locator(".ca-desk-window").first().waitFor();
        await shot(suffix);
      }
    },
  },
  {
    // 设置 → AI 助手 → 接入其他 AI 工具（MCP）：打开开关，看两段可复制的配置。
    name: "settings-mcp",
    devices: ["desktop"],
    run: async ({ page, shot }) => {
      await nav(page, "设置", "设置");
      await page
        .getByRole("navigation", { name: "设置分类" })
        .getByRole("button", { name: "AI 助手", exact: true })
        .click();
      const toggle = page.getByRole("switch", { name: "允许本机的 AI 工具读取课程资料" });
      await toggle.scrollIntoViewIfNeeded();
      await toggle.click();
      const command = page.getByText(/claude mcp add/);
      await command.waitFor();
      await command.scrollIntoViewIfNeeded();
      await shot();
    },
  },
  {
    // 设置里选窗外天气的地点：搜「上海」出两个结果。
    name: "settings-weather",
    devices: ["desktop"],
    run: async ({ page, shot }) => {
      await page.evaluate(() => {
        localStorage.setItem("course-ai-home-layout", "desk");
        localStorage.removeItem("course-ai-weather-place");
      });
      await page.reload({ waitUntil: "networkidle" });
      await nav(page, "设置", "设置");
      await page.getByRole("button", { name: /外观/ }).first().click().catch(() => {});
      const input = page.getByPlaceholder(/输入城市名/);
      await input.scrollIntoViewIfNeeded();
      await input.fill("上海");
      await page.getByRole("button", { name: "搜索", exact: true }).click();
      await page.getByRole("list", { name: "搜索结果" }).waitFor();
      await shot();
    },
  },
  {
    // 课桌的时辰：立冬那天白天（窗外晴天、标题旁写着节气）和晚上（台灯亮、窗外夜色）。
    name: "home-desk-time",
    devices: ["desktop"],
    run: async ({ page, shot }) => {
      await page.evaluate(() => {
        localStorage.setItem("__shot-many-courses", "1");
        localStorage.setItem("course-ai-home-layout", "desk");
      });
      for (const [hour, suffix] of [[10, "day"], [21, "night"]]) {
        await page.clock.setFixedTime(new Date(2026, 10, 7, hour, 0));
        await page.reload({ waitUntil: "networkidle" });
        await page.locator(".ca-desk-window").first().waitFor();
        await page.waitForTimeout(1000);
        await shot(suffix);
      }
    },
  },
  {
    name: "course",
    devices: ALL,
    run: async ({ page, shot }) => {
      await openCourse(page);
      await shot();
    },
  },
  {
    // 课程页顶部的「导入」靠左：菜单要往右展开，不能被内容区左缘裁掉。
    name: "import-menu",
    devices: ["desktop"],
    run: async ({ page, shot }) => {
      await openCourse(page);
      await page.getByRole("button", { name: "导入" }).first().click();
      await page.getByRole("menu", { name: "导入" }).waitFor();
      await shot();
    },
  },
  {
    // 数据线导入（只有手机 / 平板）：Android 给出「导入」文件夹路径，iOS 讲 Finder / Apple 设备。
    name: "cable-import",
    devices: ["phone", "tablet"],
    run: async ({ page, shot }) => {
      await openCourse(page);
      await page.getByRole("button", { name: "导入" }).first().click();
      await page.getByRole("menuitem", { name: /从电脑导入/ }).click();
      await page.getByRole("checkbox", { name: /10 强化学习入门/ }).waitFor();
      await shot();
    },
  },
  {
    // 空课程中间的「导入」靠下：菜单下面放不下要往上弹，不能伸出窗口。
    name: "import-menu-empty",
    devices: ["desktop"],
    run: async ({ page, shot }) => {
      await page.getByRole("button", { name: /^线性代数的本质/ }).first().click();
      await page.getByText("还没有视频").waitFor();
      await page.getByRole("button", { name: "导入" }).last().click();
      await page.getByRole("menu", { name: "导入" }).waitFor();
      await shot();
    },
  },
  {
    // 导入后顺序乱了：顶栏出现「按讲次排序」，排完变成「撤销排序」。
    name: "lecture-sort",
    devices: ALL,
    run: async ({ page, shot }) => {
      await page.evaluate(() => localStorage.setItem("__shot-shuffled", "1"));
      await page.reload({ waitUntil: "networkidle" });
      await openCourse(page);
      await page.getByRole("button", { name: "按讲次排序" }).waitFor();
      await shot();
    },
  },
  {
    name: "course-list",
    devices: ALL,
    run: async ({ page, shot }) => {
      await openCourse(page);
      await page.getByRole("button", { name: "列表视图" }).click();
      await shot();
    },
  },
  {
    // 课程「…」菜单：颜色行（第二门课已标青色）。
    name: "course-menu",
    devices: ALL,
    run: async ({ page, shot }) => {
      if (!(await sidebarShell(page))) await nav(page, "课程", "课程");
      const row = page.locator(".ca-nav .ca-nav-item", { hasText: "线性代数的本质" }).first();
      await row.hover();
      await row.getByRole("button", { name: "课程操作" }).click();
      await shot();
    },
  },
  {
    // 课程内文件夹：根目录（两章 + 两个散落的视频）、进入第2章（面包屑 + 子文件夹）、文件夹菜单、移动对话框。
    name: "folders",
    devices: ALL,
    run: async ({ page, shot }) => {
      await page.evaluate(() => localStorage.setItem("__shot-folders", "1"));
      await page.reload({ waitUntil: "networkidle" });
      await openCourse(page);
      await page.getByRole("button", { name: "打开文件夹 第1章 基础" }).waitFor();
      await shot("root");
      await page.getByRole("button", { name: "列表视图" }).click();
      await shot("root-list");
      await page.getByRole("button", { name: "网格视图" }).click();
      await page.getByRole("button", { name: "打开文件夹 第2章 神经网络" }).click();
      await page.getByRole("navigation", { name: "文件夹路径" }).waitFor();
      await shot("inside");
      const card = page.locator(".ca-folder").first();
      await card.hover();
      await card.getByRole("button", { name: "文件夹操作" }).click();
      await shot("menu");
      await page.getByRole("menuitem", { name: "重命名" }).click();
      await page.getByRole("group", { name: "重命名" }).waitFor();
      await shot("rename");
      await page.keyboard.press("Escape");
      const video = page.locator("article.ca-card:not(.ca-folder)").first();
      await video.hover();
      await video.getByRole("button", { name: "视频操作" }).click();
      await page.getByRole("menuitem", { name: "移动到…" }).click();
      await page.getByRole("dialog").waitFor();
      await shot("move-dialog");
    },
  },
  {
    // 侧栏文件夹树：展开课程、展开第2章，从侧栏打开 2.1；再打开一个视频看工作台里的章节分组。
    name: "sidebar-tree",
    run: async ({ page, shot }) => {
      await page.evaluate(() => localStorage.setItem("__shot-folders", "1"));
      await page.reload({ waitUntil: "networkidle" });
      await page.getByRole("button", { name: "展开 机器学习导论" }).click();
      await page.getByRole("button", { name: "展开 第2章 神经网络" }).click();
      await shot("expanded");
      await page.getByRole("button", { name: "2.1 反向传播", exact: true }).click();
      await page.getByRole("navigation", { name: "文件夹路径" }).waitFor();
      await shot("open-folder");
      await page.getByRole("button", { name: /反向传播推导/ }).first().click();
      await page.locator("[data-video-player]").first().waitFor({ timeout: 5000 });
      const expand = page.getByRole("button", { name: "展开侧栏" });
      if (await expand.isVisible().catch(() => false)) await expand.click();
      await shot("workbench");
    },
  },
  {
    // 批量选择：选中一个文件夹和两个视频，底部出现操作条。
    name: "selection",
    devices: ALL,
    run: async ({ page, shot }) => {
      await page.evaluate(() => localStorage.setItem("__shot-folders", "1"));
      await page.reload({ waitUntil: "networkidle" });
      await openCourse(page);
      await page.getByRole("button", { name: "打开文件夹 第1章 基础" }).waitFor();
      await page.getByRole("button", { name: "选择", exact: true }).click();
      await page.getByRole("button", { name: "选择 第2章 神经网络" }).click();
      await page.getByRole("button", { name: /^选择 08/ }).click();
      await page.getByRole("button", { name: /^选择 09/ }).click();
      await shot();
      await page.getByRole("button", { name: "列表视图" }).click();
      await shot("list");
    },
  },
  {
    // 课程页搜索：标题命中在前，笔记 / 文稿命中带上下文和时间点，关键词高亮。
    name: "search",
    devices: ALL,
    run: async ({ page, shot }) => {
      await page.evaluate(() => localStorage.setItem("__shot-folders", "1"));
      await page.reload({ waitUntil: "networkidle" });
      await openCourse(page);
      await page.getByLabel("搜索本课程视频").fill("梯度");
      await page.getByRole("list", { name: "搜索结果" }).waitFor();
      await shot();
    },
  },
  {
    // 拖着视频悬停在文件夹上：文件夹卡描边高亮。
    name: "folder-drop",
    run: async ({ page, shot }) => {
      await page.evaluate(() => localStorage.setItem("__shot-folders", "1"));
      await page.reload({ waitUntil: "networkidle" });
      await openCourse(page);
      const folder = page.getByRole("button", { name: "打开文件夹 第1章 基础" });
      await folder.waitFor();
      const video = page.locator("article.ca-card:not(.ca-folder)").first();
      const from = await video.boundingBox();
      const to = await folder.boundingBox();
      await page.mouse.move(from.x + 60, from.y + 60);
      await page.mouse.down();
      await page.mouse.move(from.x + 70, from.y + 70, { steps: 3 });
      await page.mouse.move(to.x + to.width / 2, to.y + to.height / 2, { steps: 10 });
      await shot("hover");
      await page.mouse.up();
      await shot("dropped");
    },
  },
  {
    // 侧栏拖动排序：把第一门课拖到最后，拍拖动中和松手后。
    name: "course-drag",
    run: async ({ page, shot }) => {
      const rows = page.locator(".ca-nav .ca-nav-item");
      const from = await rows.nth(0).boundingBox();
      const to = await rows.nth(2).boundingBox();
      const x = from.x + 60;
      await page.mouse.move(x, from.y + from.height / 2);
      await page.mouse.down();
      await page.mouse.move(x, from.y + from.height / 2 + 12, { steps: 3 });
      await page.mouse.move(x, to.y + to.height / 2 + 6, { steps: 10 });
      await shot("dragging");
      await page.mouse.up();
      await shot("dropped");
    },
  },
  {
    name: "card-menu",
    devices: ALL,
    run: async ({ page, shot }) => {
      await openCourse(page);
      const card = page.locator("article.ca-card").nth(2);
      await card.hover();
      await shot("hover");
      await card.getByRole("button", { name: "视频操作" }).click();
      await shot("menu");
      await page.getByRole("menuitem", { name: "修改标题" }).click();
      await page.getByRole("textbox", { name: "视频标题" }).waitFor();
      await shot("rename");
      await page.keyboard.press("Escape");
      await page.getByRole("button", { name: "列表视图" }).click();
      const row = page.locator("article.ca-row").nth(2);
      await row.hover();
      await row.getByRole("button", { name: "视频操作" }).click();
      await page.getByRole("menuitem", { name: "修改标题" }).click();
      await shot("rename-list");
    },
  },
  {
    name: "import",
    devices: ALL,
    run: async ({ page, shot }) => {
      await openCourse(page);
      await page.getByRole("button", { name: /^导入/ }).first().click();
      await shot("menu");
      // 移动端只能上传本地文件（没有下载器、也不能导入文件夹）。
      const download = page.getByRole("menuitem", { name: /下载网络视频/ });
      if (!(await download.count())) return;
      await download.click();
      await page.getByRole("dialog").getByRole("textbox").first().fill("https://www.bilibili.com/video/BV1xx411c7mD");
      await shot("dialog");
    },
  },
  {
    // 导入合集：勾各集；读不出来时的报错和「让 AI 试着修复」。
    name: "import-playlist",
    devices: ["desktop"],
    run: async ({ page, shot }) => {
      await openCourse(page);
      await page.getByRole("button", { name: /^导入/ }).first().click();
      await page.getByRole("menuitem", { name: /合集|播放列表/ }).click();
      const dialog = page.getByRole("dialog");
      await dialog.getByRole("textbox").fill("https://www.bilibili.com/video/BV1bad");
      await dialog.getByRole("button", { name: "列出各集" }).click();
      await dialog.getByRole("alert").first().waitFor({ timeout: 5000 });
      await shot("failed");
      await dialog.getByRole("button", { name: "返回" }).click();
      await dialog.getByRole("textbox").fill("https://www.bilibili.com/video/BV1Et411j72N");
      await dialog.getByRole("button", { name: "列出各集" }).click();
      await page.getByText("多元线性回归").waitFor({ timeout: 5000 });
      await shot();
    },
  },
  {
    // 新手引导：空课程库 → 空课程 → 第一次进工作台，每组逐步拍下来。
    name: "tour",
    devices: ALL,
    run: async ({ page, shot }) => {
      const bubble = page.locator(".ca-tour-bubble");
      const walk = async (prefix) => {
        // 步数按设备不同（平板工作台 6 步），多给几步余量，「知道了」就停。
        for (let i = 1; i <= 8; i += 1) {
          await bubble.waitFor({ timeout: 4000 });
          await page.waitForTimeout(250);
          await shot(`${prefix}-${i}`);
          const next = bubble.getByRole("button", { name: /下一步|知道了/ });
          const label = await next.textContent();
          await next.click();
          if (label?.includes("知道了")) break;
        }
        await bubble.waitFor({ state: "detached", timeout: 2000 });
      };
      await page.evaluate(() => {
        localStorage.setItem("__shot-tours", "1");
        localStorage.setItem("__shot-empty", "1");
      });
      await page.reload({ waitUntil: "networkidle" });
      await walk("library");
      // 有课了：进一门还没有视频的课
      await page.evaluate(() => localStorage.removeItem("__shot-empty"));
      await page.reload({ waitUntil: "networkidle" });
      await page.getByRole("button", { name: /^线性代数的本质/ }).first().click();
      await walk("course");
      // 手机上进了课程页就看不到课程列表了：回首页再进有视频的课。有视频的课页面还有一段引导
      // （找讲解 / 知识点）——不先走完，平板上它的气泡正好盖在要点的视频卡上。
      await page.reload({ waitUntil: "networkidle" });
      await openCourse(page);
      if (await bubble.waitFor({ timeout: 3000 }).then(() => true, () => false)) await walk("course-videos");
      await page.getByRole("button", { name: VIDEO }).first().click();
      await page.locator("[data-video-player]").first().waitFor({ timeout: 5000 });
      await walk("workbench");
      await page.evaluate(() => localStorage.removeItem("__shot-tours"));
    },
  },
  {
    name: "queue",
    devices: ALL,
    run: async ({ page, shot }) => {
      await nav(page, "处理队列", "队列");
      await shot();
    },
  },
  {
    // 还没读出来的时候：各页的骨架。每一步只卡住这一页要用的那几条命令。
    name: "loading",
    devices: ALL,
    run: async ({ page, shot }) => {
      const hang = async (...commands) => {
        await page.evaluate((list) => localStorage.setItem("__shot-hang", list), commands.join(","));
        await page.reload({ waitUntil: "domcontentloaded" });
        await page.locator(".ca-app").first().waitFor();
      };
      const lectureTab = async (tab) => {
        // 竖着拿的平板上笔记一直摆在右边一栏，没有「笔记」页签。
        const button = page.getByRole("tab", { name: tab }).first();
        if (!(await button.isVisible())) return;
        await button.click();
        await page.waitForTimeout(300);
      };
      await hang("cmd_list_videos");
      await openCourse(page);
      await page.waitForTimeout(300);
      await shot("course");
      await hang("cmd_search_all", "cmd_search_course");
      await openCourse(page);
      await page.getByRole("searchbox").or(page.getByPlaceholder(/搜索标题/)).first().fill("梯度");
      await page.waitForTimeout(600);
      await shot("search");
      await hang("cmd_concept_mastery");
      await openCourse(page);
      await page.getByRole("button", { name: "知识点" }).click();
      await page.getByRole("tab", { name: "收集册" }).click();
      await page.waitForTimeout(300);
      await shot("collection");
      await hang("cmd_get_course_knowledge", "cmd_get_review_book");
      await openCourse(page);
      await page.getByRole("button", { name: "知识点" }).click();
      await page.getByRole("tab", { name: "知识点" }).click();
      await page.waitForTimeout(300);
      await shot("concepts");
      await hang("cmd_list_processing_videos");
      await nav(page, "处理队列", "队列");
      await page.waitForTimeout(300);
      await shot("queue");
      await hang("cmd_daily_totals", "cmd_course_totals", "cmd_due_by_course", "cmd_count_due", "cmd_weak_concepts", "cmd_exam_plans");
      await nav(page, "学习面板", "学习");
      await page.waitForTimeout(300);
      await shot("dashboard");
      await hang("cmd_get_summary", "cmd_get_chapters", "cmd_get_notes", "cmd_list_transcripts", "cmd_get_quiz", "cmd_get_mindmap", "cmd_get_slides");
      await openVideo(page);
      await lectureTab(/概览|摘要/);
      await shot("overview");
      await lectureTab("笔记");
      await shot("notes");
      await lectureTab("文稿");
      await shot("transcript");
      await page.evaluate(() => localStorage.removeItem("__shot-hang"));
    },
  },
  {
    // 首页的新版本提示：能直接装、更新包还没传好、网络不通。
    name: "update-notice",
    devices: ["desktop", "desktop-small"],
    run: async ({ page, shot }) => {
      for (const [state, text] of [
        ["ready", "立即更新"],
        ["notReady", "更新包还没传好"],
        ["failed", "暂时不能直接更新"],
      ]) {
        await page.evaluate((value) => localStorage.setItem("__shot-update", value), state);
        await page.reload({ waitUntil: "domcontentloaded" });
        await page.getByText(text).first().waitFor();
        await shot(state);
      }
      await page.evaluate(() => localStorage.removeItem("__shot-update"));
    },
  },
  {
    // 没读成的时候：各页写原因、给「重试」。
    name: "load-failed",
    devices: ALL,
    run: async ({ page, shot }) => {
      const reject = async (...commands) => {
        await page.evaluate((list) => localStorage.setItem("__shot-reject", list), commands.join(","));
        await page.reload({ waitUntil: "domcontentloaded" });
        await page.locator(".ca-app").first().waitFor();
      };
      await reject("cmd_list_videos");
      await openCourse(page);
      await page.waitForTimeout(1500);
      await shot("course");
      await reject("cmd_concept_mastery");
      await openCourse(page);
      await page.getByRole("button", { name: "知识点" }).click();
      await page.getByRole("tab", { name: "收集册" }).click();
      await page.waitForTimeout(800);
      await shot("collection");
      await reject("cmd_get_course_knowledge");
      await openCourse(page);
      await page.getByRole("button", { name: "知识点" }).click();
      await page.getByRole("tab", { name: "知识点" }).click();
      await page.waitForTimeout(1500);
      await shot("concepts");
      await reject("cmd_list_processing_videos", "cmd_list_recent_processed_videos");
      await nav(page, "处理队列", "队列");
      await page.waitForTimeout(1500);
      await shot("queue");
      await reject("cmd_get_summary", "cmd_get_chapters", "cmd_get_notes", "cmd_list_transcripts", "cmd_get_quiz", "cmd_get_mindmap", "cmd_get_slides");
      await openVideo(page);
      for (const [tab, name] of [[/概览|摘要/, "overview"], ["笔记", "notes"], ["文稿", "transcript"]]) {
        const button = page.getByRole("tab", { name: tab }).first();
        if (!(await button.isVisible())) continue;
        await button.click();
        await page.waitForTimeout(1200);
        await shot(name);
      }
      await reject("cmd_get_quiz", "cmd_get_mindmap", "cmd_get_slides", "cmd_list_clips", "cmd_get_comments");
      await openVideo(page);
      await page.getByRole("tab", { name: /更多/ }).first().click();
      const views = page.getByRole("group", { name: "更多学习资料" });
      for (const [label, name] of [["练习", "quiz"], ["脑图", "mindmap"], ["课件", "slides"], ["评论", "comments"]]) {
        await views.getByRole("button", { name: label }).first().click();
        await page.waitForTimeout(1200);
        await shot(name);
      }
      await reject("cmd_list_trash", "cmd_get_llm_profiles", "cmd_storage_usage");
      await nav(page, "设置", "设置");
      await page.waitForTimeout(800);
      const phone = !(await sidebarShell(page));
      for (const [label, name] of [["大模型", "llm"], ["存储", "storage"]]) {
        await settingsCategory(page, label).click();
        await page.waitForTimeout(1200);
        await shot(name);
        if (phone) await page.getByRole("button", { name: /^返回|设置$/ }).first().click();
      }
      await page.evaluate(() => localStorage.removeItem("__shot-reject"));
    },
  },
  {
    name: "downloads",
    devices: ALL,
    run: async ({ page, shot }) => {
      // 打开假下载队列后刷新：后端快照经过 useDownloadsSync 填进 store。
      await page.evaluate(() => localStorage.setItem("__shot-downloads", "1"));
      await page.reload({ waitUntil: "networkidle" });
      await openCourse(page);
      await shot("course");
      await nav(page, "处理队列", "队列");
      await shot("queue");
      // 失败的几行：原因、重试 / 移除、「让 AI 试着修复」。
      await page.evaluate(() => localStorage.setItem("__shot-downloads", "failed"));
      await page.reload({ waitUntil: "networkidle" });
      await nav(page, "处理队列", "队列");
      await page.getByText("让 AI 试着修复").first().waitFor();
      await shot("failed");
      // 手机上处理队列是单独一屏，先回课程列表。
      if (!(await sidebarShell(page))) await page.getByRole("button", { name: "课程", exact: true }).first().click();
      await openCourse(page);
      await shot("course-failed");
      await page.getByRole("button", { name: "列表视图" }).click();
      await shot("list-failed");
      await page.evaluate(() => localStorage.removeItem("__shot-downloads"));
    },
  },
  {
    // 迷你播放器：视频页里在放，切去别处时角落接着放；点它回来，从放到的地方接着放。
    name: "mini-player",
    devices: ["desktop", "phone"],
    run: async ({ page, shot }) => {
      await openVideo(page);
      const player = page.locator("[data-video-player] video").first();
      await player.evaluate((v) => {
        v.currentTime = 95;
        return v.play();
      });
      await page.waitForTimeout(800);
      // 桌面走 rail 去设置；手机上工作台是整屏，点返回回到课程页。
      const settings = page.getByRole("button", { name: "设置", exact: true }).first();
      if (await settings.isVisible().catch(() => false)) await settings.click();
      else await page.getByRole("button", { name: "返回", exact: true }).first().click();
      const mini = page.getByRole("region", { name: "迷你播放器" });
      await mini.waitFor();
      await page.waitForTimeout(1200);
      const miniAt = await mini.locator("video").evaluate((v) => ({ t: v.currentTime, paused: v.paused }));
      if (miniAt.paused || miniAt.t < 95) throw new Error(`小窗没有接着放：${JSON.stringify(miniAt)}`);
      await shot();
      await mini.getByRole("button", { name: /^回到「/ }).click();
      await page.locator("[data-video-player]").first().waitFor();
      await page.waitForTimeout(1200);
      const back = await page
        .locator("[data-video-player] video")
        .first()
        .evaluate((v) => ({ t: v.currentTime, paused: v.paused }));
      if (back.paused || back.t < miniAt.t) throw new Error(`回到视频页没有接着放：${JSON.stringify(back)}`);
      if (await mini.count()) throw new Error("回到视频页后小窗没收起");
    },
  },
  {
    name: "workbench",
    devices: ALL,
    run: async ({ page, shot }) => {
      await openVideo(page);
      await shot();
      // 分栏布局下再拍一张收起学习面板的样子（开关在标题行右端）。
      const collapse = page.getByRole("button", { name: "收起学习资料面板" });
      if (await collapse.count()) {
        await collapse.click();
        await shot("collapsed");
        // 专注阅读：面板占满、正文居中。
        await page.getByRole("button", { name: "专注阅读" }).click();
        await page.getByRole("tab", { name: /笔记/ }).click();
        await shot("focus");
        await page.keyboard.press("Escape");
      }
    },
  },
  {
    // README 的图：播放器里放四页课件拼成的一段「课」（不是静音的占位），
    // 拍工作台、暂停板书、笔记和助手画的流程图（手机上只拍工作台和笔记）。要 ffmpeg。
    name: "readme",
    devices: ["desktop", "phone"],
    run: async ({ page, shot, out, kind }) => {
      await useLectureVideo(page, out);
      await page.reload({ waitUntil: "networkidle" });
      await openVideo(page);
      // 字幕默认在画面下方（`captionPrefs` 的 below），不压课件正文，不用再关掉。
      await shot("workbench");
      // 复习卡翻面：答案下面的「原片」是出处那一刻的课件画面。
      const review = async () => {
        await page.evaluate(() => localStorage.setItem("assistant_open", "0"));
        await page.reload({ waitUntil: "networkidle" });
        await nav(page, "学习面板", "学习");
        await page.getByRole("button", { name: "开始复习" }).first().click();
        await page.getByRole("button", { name: /显示答案/ }).first().click();
        await page.waitForTimeout(1200);
        await shot("review");
      };
      if (kind !== "desktop") {
        await openNotes(page);
        await page.locator(".ca-paper-sheet .tiptap-notes mark").first().waitFor();
        await shot("notes");
        await review();
        return;
      }
      const board = page.getByRole("button", { name: "板书", exact: true });
      await board.waitFor({ timeout: 5000 });
      await board.click();
      await page.locator(".ca-pause-board-lines").waitFor();
      await page.waitForTimeout(1600);
      await shot("board");
      await page.reload({ waitUntil: "networkidle" });
      await openVideo(page);
      await openNotes(page);
      await page.locator(".ca-paper-sheet .tiptap-notes mark").first().waitFor();
      await shot("notes");
      if (!(await page.getByLabel("对 AI 助手说").isVisible().catch(() => false))) {
        await page.getByRole("button", { name: "切换 AI 助手" }).click();
      }
      await page.getByLabel("对 AI 助手说").fill("画一下训练的流程");
      await page.getByLabel("发送").click();
      const figure = page.locator('.ca-diagram[data-kind="flow"]').last();
      await figure.waitFor({ timeout: 4000 });
      await page.waitForTimeout(300);
      await figure.scrollIntoViewIfNeeded();
      await shot("assistant");
      await review();
    },
  },
  {
    // 课件面板：工具条「导入 PPT」，导入过的话下面一行写对上了几页、还有几张没认字，可移除。
    name: "slides-pptx",
    devices: ALL,
    run: async ({ page, shot }) => {
      await page.evaluate(() => {
        window.__mockSlideDeck = {
          fileName: "第三讲 梯度下降.pptx",
          pages: 24,
          matchedPages: 18,
          matchedSlides: 21,
          slidesWaitingOcr: 3,
          totalSlides: 26,
        };
      });
      await openVideo(page);
      await page.getByRole("tab", { name: /更多/ }).first().click();
      await page.getByRole("button", { name: "课件", exact: true }).first().click();
      await page.getByText(/已导入「第三讲/).waitFor();
      await shot();
    },
  },
  {
    // 从别的设备同步来的课件：图正在取（写到第几页），缺图的页先摆认出的字；网盘上还没有时说去哪打开上传；大图里也说一句。
    name: "slides-synced",
    devices: ALL,
    run: async ({ page, shot }) => {
      await page.evaluate(() => {
        const texts = [
          "梯度下降\n沿负梯度方向走一小步\n步长 $\\eta$ 决定走多远",
          "学习率怎么选\n太大：来回跳，甚至发散\n太小：走得慢",
          null,
          "随机梯度下降（SGD）\n每步只用一个小批量估计梯度",
        ];
        window.__mockLectureSlides = {
          base: "",
          slides: texts.map((ocrText, k) => ({ imagePath: "", startMs: k * 75_000, endMs: (k + 1) * 75_000, ocrText })),
        };
        window.__mockSlideImages = () =>
          new Promise((resolve) => {
            window.__finishSlideImages = resolve;
          });
      });
      await openVideo(page);
      await page.getByRole("tab", { name: /更多/ }).first().click();
      await page.getByRole("button", { name: "课件", exact: true }).first().click();
      await page.getByText("正在取课件图…").waitFor();
      await page.evaluate(() =>
        window.__emit("slide-images:progress", { videoId: window.__lastSlidesVideo, done: 1, total: 4 }),
      );
      await page.getByText("正在取课件图 1/4").waitFor();
      await page.waitForTimeout(500);
      await shot("fetching");
      await page.evaluate(() =>
        window.__finishSlideImages({ total: 4, missing: 4, cloud: "notUploaded", captureError: null }),
      );
      await page.getByText(/4 页课件图还不在这台设备上/).waitFor();
      await shot();
      await page.getByRole("button", { name: /在第 1 页/ }).click();
      await page.getByText("这一页的课件图还不在这台设备上").waitFor();
      await page.waitForTimeout(300);
      await shot("viewer");
    },
  },
  {
    // 课件手写批注：大图上用触控笔写几笔、划重点，缩略图和进度条跟着有；课件重截过时的提示。
    name: "slide-ink",
    devices: ALL,
    run: async ({ page, shot, out }) => {
      await serveLectureSlides(page, out);
      await page.reload({ waitUntil: "networkidle" });
      const openSlides = async () => {
        await openVideo(page);
        await page.getByRole("tab", { name: /更多/ }).first().click();
        await page.getByRole("button", { name: "课件", exact: true }).first().click();
        await page.locator('img[alt="P1"]').waitFor({ timeout: 5000 });
      };
      await openSlides();
      await page.getByRole("button", { name: "在第 2 页上写字" }).click();
      const viewer = page.getByRole("dialog");
      await viewer.locator("img").waitFor({ timeout: 5000 });
      await page.waitForTimeout(400);
      await shot("empty");
      await viewer.getByRole("button", { name: "荧光笔" }).click();
      await penStroke(page, [[0.075, 0.587], [0.18, 0.585], [0.29, 0.589]]);
      await viewer.getByRole("button", { name: "笔", exact: true }).click();
      await penStroke(page, circle(0.24, 0.325, 0.21, 0.075));
      await penStroke(page, [[0.52, 0.33], [0.57, 0.27], [0.62, 0.24]]);
      await penStroke(page, [[0.6, 0.22], [0.625, 0.238], [0.61, 0.27]]);
      await viewer.getByRole("button", { name: "蓝", exact: true }).click();
      for (const line of handwriting(0.66, 0.2)) await penStroke(page, line);
      await page.waitForTimeout(200);
      await shot();
      await viewer.getByRole("button", { name: "插进笔记" }).click();
      await viewer.getByRole("button", { name: "已插进笔记" }).waitFor({ timeout: 5000 });
      await shot("inserted");
      // 圈一块：圈外压暗，旁边三个操作；转成文字后摊开成一张小卡。
      await viewer.getByRole("button", { name: /^圈一块/ }).click();
      await penStroke(page, circle(0.72, 0.25, 0.1, 0.1));
      await viewer.getByRole("button", { name: "转成文字", exact: true }).waitFor({ timeout: 3000 });
      await shot("lasso");
      await viewer.getByRole("button", { name: "转成文字", exact: true }).click();
      await viewer.getByText("太大会来回跳").waitFor({ timeout: 3000 });
      await shot("read");
      await viewer.getByRole("button", { name: "关闭" }).click();
      await page.waitForTimeout(700);
      await shot("thumbs");
      // 写过字的课件印讲义：先问带不带手写。
      await page.getByRole("button", { name: "讲义", exact: true }).click();
      await page.getByRole("menuitem", { name: "带上我的手写" }).waitFor({ timeout: 3000 });
      await page.waitForTimeout(250);
      await shot("handout-menu");
      await page.keyboard.press("Escape");
      // 重截过、指纹对不上：说一声，给「在原画面上看」。
      await page.evaluate(() => {
        for (const ink of window.__mockSlideInk.values()) ink.frame_hash = "f0f0f0f0f0f0f0f0";
        sessionStorage.setItem("__shot-slide-ink", JSON.stringify([...window.__mockSlideInk.values()]));
      });
      await page.reload({ waitUntil: "networkidle" });
      await openSlides();
      await page.getByRole("button", { name: "在第 2 页上写字" }).click();
      await viewer.getByText("课件重新截过").waitFor({ timeout: 5000 });
      await shot("moved");
      // 圈一块问 AI：大图收起，圈的那块图挂在助手输入框上。
      await viewer.getByRole("button", { name: /^圈一块/ }).click();
      await penStroke(page, circle(0.24, 0.325, 0.22, 0.09));
      await viewer.getByRole("button", { name: "问 AI", exact: true }).click();
      await page.getByTestId("ink-stage").waitFor({ state: "detached", timeout: 5000 });
      await page.waitForTimeout(500);
      await shot("asked");
    },
  },
  {
    // 播放器里的手写：停下来在画面上写（工具在画面下面那一条里），写好以后放到这页课件就叠出来，
    // 翻到别的页收走；设置里有开关。自己换成课件视频（要 ffmpeg），画面和课件图真的比一遍。
    name: "stage-ink",
    devices: ALL,
    run: async ({ page, shot, out, kind, theme }) => {
      await useLectureVideo(page, out);
      await page.reload({ waitUntil: "networkidle" });
      await openVideo(page);
      await seekStage(page, 240);
      const pen = page.getByRole("button", { name: "在画面上写字" });
      await pen.waitFor({ timeout: 5000 });
      await shot("pen");
      await pen.click();
      await page.getByRole("group", { name: "在第 2 页课件上写字" }).waitFor({ timeout: 5000 });
      await page.waitForTimeout(300);
      await shot("empty");
      await page.getByRole("button", { name: "荧光笔" }).click();
      await penStroke(page, [[0.075, 0.587], [0.18, 0.585], [0.29, 0.589]]);
      await page.getByRole("button", { name: "笔", exact: true }).click();
      await penStroke(page, circle(0.24, 0.325, 0.21, 0.075));
      await page.getByRole("button", { name: "蓝", exact: true }).click();
      for (const line of handwriting(0.66, 0.2)) await penStroke(page, line);
      await page.waitForTimeout(200);
      await shot();
      await page.getByRole("button", { name: /^圈一块/ }).click();
      await penStroke(page, circle(0.72, 0.25, 0.1, 0.1));
      await page.getByRole("button", { name: "转成文字", exact: true }).waitFor({ timeout: 3000 });
      await shot("lasso");
      await page.getByRole("button", { name: "写好了" }).click();
      const overlay = page.getByTestId("stage-ink");
      await seekStage(page, 300);
      await overlay.waitFor({ timeout: 3000 });
      await shot("overlay");
      await seekStage(page, 430);
      await overlay.waitFor({ state: "detached", timeout: 3000 });
      await shot("next-slide");
      // 黑板主题「视频画面：变暗」：画面套滤镜，笔迹跟着套，黑墨不沉进黑底。
      if (kind !== "desktop" || theme !== "dark") return;
      await page.evaluate(() => {
        sessionStorage.setItem("__shot-slide-ink", JSON.stringify([...window.__mockSlideInk.values()]));
        localStorage.setItem("course-ai-video-tone", "dark");
      });
      await page.reload({ waitUntil: "networkidle" });
      await openVideo(page);
      await seekStage(page, 300);
      await overlay.waitFor({ timeout: 3000 });
      await shot("overlay-dark-tone");
    },
  },
  {
    // 播完了：画面右下角给下一讲；全屏时也在，点了退出全屏、打开下一讲接着放。要 ffmpeg。
    name: "next-lecture",
    devices: ALL,
    run: async ({ page, shot, out, kind }) => {
      await useLectureVideo(page, out);
      await page.reload({ waitUntil: "networkidle" });
      await openVideo(page);
      // 停在结尾前一点，真的放到完。
      await seekStage(page, (await page.locator("[data-video-player] video").evaluate((video) => video.duration)) - 2);
      await page.locator("[data-video-player] video").evaluate((video) => video.play());
      const next = page.getByRole("button", { name: /^下一讲/ });
      await next.waitFor({ timeout: 10_000 });
      await page.waitForTimeout(1000);
      await shot();
      if (kind !== "desktop") {
        await page.getByRole("button", { name: "全屏", exact: true }).click();
        await page.waitForTimeout(500);
        await shot("fullscreen");
      }
      await next.click();
      await page.waitForFunction(
        () => {
          const video = document.querySelector("[data-video-player] video");
          return localStorage.getItem("course-ai-last-video:c1") === "v4" && video && !video.paused && !video.ended;
        },
        undefined,
        { timeout: 10_000 },
      );
      await next.waitFor({ state: "detached", timeout: 3000 });
      await page.waitForTimeout(300);
      await shot("opened");
    },
  },
  {
    // 课件面板：按换页截下来的几页，带页码和时间。要 --lecture-video（不然示例课没有课件页）。
    name: "slides",
    devices: ALL,
    run: async ({ page, shot }) => {
      await openVideo(page);
      await page.getByRole("tab", { name: /更多/ }).first().click();
      await page.getByRole("button", { name: "课件", exact: true }).first().click();
      await page.locator('img[alt^="page "]').first().waitFor({ timeout: 4000 }).catch(() => {});
      await page.waitForTimeout(800);
      await shot();
    },
  },
  {
    // 文字教材：舞台上是原书页（PDF 画成图），下沿页码栏；切「文字」看排好的原文；笔记里的出处是页码。
    name: "textbook",
    devices: ALL,
    run: async ({ page, shot }) => {
      await serveTextbookPdf(page);
      await openTextbook(page);
      const drawn = page.locator(".ca-doc-canvas[data-drawn]").first();
      // 等 pdf.js 打开原书（打不开时页码栏会写原因，照样拍文字版）。
      const pagesRadio = page.getByRole("radio", { name: "原书" });
      await pagesRadio.waitFor({ timeout: 15000 }).catch(() => {});
      const note = (await page.locator(".ca-doc-note").first().textContent()) ?? "";
      if (note.trim()) console.warn(`教材页码栏提示：${note.trim()}`);
      if (await pagesRadio.count()) {
        await drawn.waitFor({ timeout: 10000 });
        await page.waitForTimeout(300);
        await shot();
        await page.getByRole("radio", { name: "文字" }).click();
      }
      await page.locator(".ca-doc-sheet").first().waitFor();
      await shot("text");
      await openNotes(page);
      await page.waitForTimeout(400);
      await shot("notes");
      const transcriptTab = page.getByRole("tab", { name: /文稿/ });
      await transcriptTab.click();
      await page.waitForTimeout(300);
      await shot("transcript");
    },
  },
  {
    // 导入教材：选好 PDF → 读文字、按书签拆讲，封面目录这类不默认勾。
    name: "textbook-import",
    devices: ["desktop", "phone"],
    run: async ({ page, shot }) => {
      await serveTextbookPdf(page, TEXTBOOK_BOOK_HTML);
      await page.evaluate(() => localStorage.setItem("__shot-folder", "/books/概率论讲义.pdf"));
      await openCourse(page);
      await page.locator('[data-tour="import"]').first().click();
      await page.getByRole("menuitem", { name: /导入教材/ }).click();
      await page.getByRole("list", { name: "要导入的部分" }).waitFor({ timeout: 15000 });
      await page.waitForTimeout(300);
      await shot();
    },
  },
  {
    // 电子书（EPUB）：导入时按目录拆讲、写清页码是估的、插图可以让 AI 看；读的时候是文字版，代码照原样换行。
    name: "textbook-epub",
    devices: ["desktop", "phone"],
    run: async ({ page, shot }) => {
      await page.evaluate(() => {
        localStorage.setItem("__shot-folder", "/books/算法讲义.epub");
        localStorage.setItem("__shot-textbook", "epub");
      });
      await page.reload({ waitUntil: "networkidle" });
      await openCourse(page);
      await page.locator('[data-tour="import"]').first().click();
      await page.getByRole("menuitem", { name: /导入教材/ }).click();
      await page.getByRole("list", { name: "要导入的部分" }).waitFor({ timeout: 15000 });
      await page.waitForTimeout(300);
      await shot("import");
      await page.getByRole("button", { name: "取消", exact: true }).click();
      await page.getByRole("button", { name: /第一章 快速排序/ }).first().click();
      await page.locator(".ca-doc-code").first().waitFor({ timeout: 5000 });
      await page.waitForTimeout(400);
      await shot();
      await page.getByRole("tab", { name: /文稿/ }).click();
      await page.waitForTimeout(300);
      await shot("transcript");
    },
  },
  {
    // 设置 → 关于 → 诊断信息：全文先摆出来看一遍，再复制 / 保存（手机是分享）。
    name: "diagnostics",
    devices: ["desktop", "phone", "phone-landscape"],
    run: async ({ page, shot }) => {
      await nav(page, "设置", "设置");
      await settingsCategory(page, "关于").click();
      const open = page.getByRole("button", { name: "查看…" });
      await open.scrollIntoViewIfNeeded();
      await shot("row");
      await open.click();
      await page.getByText(/资料库版本/).waitFor();
      await page.waitForTimeout(300);
      await shot();
    },
  },
  {
    // 直尺式进度条：章节长刻度、分钟短刻度、笔记处铅笔记号、摘录涂荧光黄；再拍一张素色的。
    name: "player-ruler",
    devices: ["desktop", "phone"],
    run: async ({ page, shot }) => {
      await openVideo(page);
      // 控制栏要鼠标在画面上才出来：小窗口里打开视频时点的那张卡不一定压在画面上。
      await page.locator(".ca-stage").hover();
      const bar = page.getByRole("slider", { name: /进度/ });
      await bar.hover({ position: { x: 300, y: 8 } });
      await shot();
      await page.evaluate(() => localStorage.setItem("course-ai-progress-style", "plain"));
      await page.reload({ waitUntil: "networkidle" });
      await openVideo(page);
      await page.locator(".ca-stage").hover();
      await page.getByRole("slider", { name: /进度/ }).hover({ position: { x: 300, y: 8 } });
      await shot("plain");
    },
  },
  {
    // 暂停即板书：停稳后右上角出现「板书」，点了滑出一块小黑板；「讲一遍」标出正在念的那行；
    // 「听同学讨论」换成老师和两个同学的几句话；「换我来讲」就这一段去讲给同学听。
    name: "pause-board",
    devices: ALL,
    run: async ({ page, shot }) => {
      await openVideo(page);
      const button = page.getByRole("button", { name: "板书", exact: true });
      await button.waitFor({ timeout: 5000 });
      await shot("button");
      await button.click();
      await page.locator(".ca-pause-board-lines").waitFor();
      await page.waitForTimeout(1600);
      await shot();
      await page.getByRole("button", { name: "讲一遍" }).click();
      await shot("speaking");
      await page.getByRole("button", { name: "听同学讨论" }).click();
      await page.locator(".ca-pause-board-talk").waitFor();
      await page.waitForTimeout(2600);
      await shot("discussion");
      await page.getByRole("button", { name: "换我来讲" }).click();
      await page.getByRole("dialog").getByRole("button", { name: "开始讲" }).waitFor();
      await shot("teach");
    },
  },
  {
    // 笔记双向同步：Obsidian 那一节改过，笔记上方提示；看改动。
    name: "notes-obsidian-sync",
    devices: ["desktop"],
    run: async ({ page, shot }) => {
      await page.evaluate(() => localStorage.setItem("__shot-obsidian-changed", "1"));
      await page.reload({ waitUntil: "networkidle" });
      await openVideo(page);
      await page.getByRole("tab", { name: /笔记/ }).click();
      await page.getByText(/两边都改过/).waitFor();
      await shot();
      await page.getByRole("button", { name: "看改动" }).click();
      await page.locator(".ca-sync-diff").waitFor();
      await page.waitForTimeout(300);
      await shot("diff");
    },
  },
  {
    // 笔记手写字（霞鹜文楷），配横线纸。
    name: "notes-hand",
    devices: ["desktop", "phone"],
    run: async ({ page, shot }) => {
      await page.evaluate(() => {
        localStorage.setItem("course-ai-note-font", "hand");
        localStorage.setItem("course-ai-note-paper", "lined");
      });
      await page.reload({ waitUntil: "networkidle" });
      await openVideo(page);
      await page.getByRole("tab", { name: /笔记/ }).click();
      await page.locator(".ca-paper-sheet .tiptap-notes").waitFor();
      await page.evaluate(() => document.fonts.ready);
      await page.waitForTimeout(800);
      await shot();
    },
  },
  {
    // 笔记字号：设置里选 20px，横线纸上每行字下面仍正好一条线。
    name: "notes-font-size",
    devices: ["desktop", "phone"],
    run: async ({ page, shot }) => {
      await page.evaluate(() => {
        localStorage.setItem("course-ai-note-paper", "lined");
        localStorage.setItem("course-ai-note-font-size", "20");
      });
      await page.reload({ waitUntil: "networkidle" });
      await openVideo(page);
      await openNotes(page);
      await page.locator(".ca-paper-sheet .tiptap-notes").waitFor();
      await page.locator(".ca-notes-wordcount").first().waitFor({ state: "attached" });
      await shot();
      // 「更多格式」底部的字号步进。
      await page.getByRole("button", { name: "更多格式" }).filter({ visible: true }).first().click();
      await page.getByRole("group", { name: "字号" }).waitFor();
      await shot("stepper");
      await page.evaluate(() => localStorage.removeItem("course-ai-note-font-size"));
    },
  },
  {
    // 学习面板放左边 / 放下面（设置 → 外观），以及上下叠放时拖矮视频。
    name: "workbench-panel-side",
    devices: ALL,
    run: async ({ page, shot }) => {
      for (const side of ["left", "bottom"]) {
        await page.evaluate((value) => localStorage.setItem("course-ai-study-panel-side", value), side);
        await page.reload({ waitUntil: "networkidle" });
        await openVideo(page);
        await shot(side);
      }
      const handle = page.getByRole("separator", { name: "调整视频高度" });
      if (await handle.isVisible()) {
        const box = await handle.boundingBox();
        await page.mouse.move(box.x + box.width / 2, box.y);
        await page.mouse.down();
        await page.mouse.move(box.x + box.width / 2, box.y - 120, { steps: 6 });
        await page.mouse.up();
        await shot("shorter");
      }
    },
  },
  {
    // 笔记纸张：横线、方格、点阵、米字格。
    name: "notes-paper",
    devices: ["desktop"],
    run: async ({ page, shot }) => {
      for (const paper of ["lined", "grid", "dots", "mi"]) {
        await page.evaluate((value) => localStorage.setItem("course-ai-note-paper", value), paper);
        await page.reload({ waitUntil: "networkidle" });
        await openVideo(page);
        await page.getByRole("tab", { name: /笔记/ }).click();
        await page.locator(".ca-paper-sheet .tiptap-notes").waitFor();
        await shot(paper);
      }
    },
  },
  {
    // 笔记高亮：示例笔记里一段黄色、一段蓝色；再选中一个词打开高亮色格。
    name: "notes-highlight",
    devices: ["desktop"],
    run: async ({ page, shot }) => {
      await openVideo(page);
      await page.getByRole("tab", { name: /笔记/ }).click();
      await page.locator(".ca-paper-sheet .tiptap-notes mark").first().waitFor();
      await shot("marks");
      await page.locator(".tiptap-notes strong").first().dblclick();
      await page.getByRole("button", { name: "高亮" }).click();
      await page.getByRole("menuitemradio", { name: "粉色" }).waitFor();
      await shot("picker");
    },
  },
  {
    // 铅笔批注：横线纸上，页边三条批注，原文下一道铅笔波浪线。
    name: "notes-pencil",
    devices: ["desktop"],
    run: async ({ page, shot }) => {
      await page.evaluate(() => {
        localStorage.setItem("__shot-pencil", "1");
        localStorage.setItem("course-ai-note-paper", "lined");
      });
      await page.reload({ waitUntil: "networkidle" });
      await openVideo(page);
      await page.getByRole("tab", { name: /笔记/ }).click();
      await page.locator(".ca-pencil-note").first().waitFor();
      await page.waitForTimeout(600);
      await shot();
      // 擦掉第二条：原地留几粒橡皮屑。
      const second = page.locator(".ca-pencil-note").nth(1);
      await second.hover();
      await second.getByRole("button", { name: "擦掉这条批注" }).click();
      await page.locator(".ca-eraser-crumbs i").first().waitFor({ state: "attached" });
      const crumbs = await page.locator(".ca-eraser-crumbs i").count();
      if (crumbs < 5) throw new Error(`橡皮屑只有 ${crumbs} 粒`);
      await page.waitForTimeout(250);
      await shot("erased");
    },
  },
  {
    // B 站在线学习时记过笔记的视频下载处理好了：笔记上方提示并进来。
    name: "notes-online-merge",
    devices: ["desktop", "phone"],
    run: async ({ page, shot }) => {
      await page.evaluate(() => localStorage.setItem("__shot-online-merge", "1"));
      await page.reload({ waitUntil: "networkidle" });
      await openVideo(page);
      await page.getByRole("tab", { name: /笔记/ }).click();
      await page.getByRole("button", { name: "并进笔记" }).waitFor({ timeout: 4000 });
      await shot();
    },
  },
  {
    // 长笔记：顶上看侧边索引标签和夹着回形针的截图，再点一张标签跳到那一节。
    name: "notes-pages",
    devices: ["desktop"],
    run: async ({ page, shot }) => {
      await page.evaluate(() => {
        localStorage.setItem("__shot-long-notes", "1");
        localStorage.setItem("course-ai-note-paper", "lined");
      });
      await page.reload({ waitUntil: "networkidle" });
      await openVideo(page);
      await page.getByRole("tab", { name: /笔记/ }).click();
      await page.locator(".ca-note-tab").first().waitFor();
      await page.waitForTimeout(500);
      await shot("top");
      // 点第四张标签，跳到那一节。
      await page.locator(".ca-note-tab").nth(3).click();
      await page.waitForTimeout(700);
      await shot();
      // 设置里换成彩色标签。
      await page.evaluate(() => localStorage.setItem("course-ai-note-tabs", "color"));
      await page.reload({ waitUntil: "networkidle" });
      await openVideo(page);
      await page.getByRole("tab", { name: /笔记/ }).click();
      await page.locator(".ca-note-tab").first().waitFor();
      await page.waitForTimeout(500);
      await shot("color");
    },
  },
  {
    name: "workbench-tabs",
    devices: ALL,
    run: async ({ page, shot }) => {
      await openVideo(page);
      for (const [label, suffix] of [["文稿", "transcript"], ["笔记", "notes"], ["更多", "more"]]) {
        const tab = page.getByRole("tab", { name: new RegExp(label) });
        // 平板竖屏分栏时笔记常驻右边、不是标签。
        if (!(await tab.count())) continue;
        await tab.click();
        await shot(suffix);
      }
    },
  },
  {
    // 「更多」里平时不常点的三页：片段、搜索（有结果）、评论（楼中楼）。
    name: "workbench-more",
    devices: ALL,
    run: async ({ page, shot }) => {
      await openVideo(page);
      await page.getByRole("tab", { name: /更多/ }).click();
      const views = page.getByRole("group", { name: "更多学习资料" });
      await views.getByRole("button", { name: "片段" }).click();
      await page.waitForTimeout(500);
      await shot("clips");
      await views.getByRole("button", { name: "搜索" }).click();
      await page.getByRole("textbox", { name: "搜索文稿内容" }).fill("学习率");
      await page.keyboard.press("Enter");
      await page.getByText(/决定每一步迈多大/).waitFor();
      await shot("search");
      await views.getByRole("button", { name: "评论" }).click();
      await page.getByText("小满同学").first().waitFor();
      await shot("comments");
    },
  },
  {
    // 压在画面上的说明：视频文件不见了、编码放不了。
    name: "stage-notice",
    devices: ALL,
    run: async ({ page, shot }) => {
      for (const codec of ["missing", "av1"]) {
        await page.evaluate((value) => localStorage.setItem("__shot-codec", value), codec);
        await page.reload({ waitUntil: "networkidle" });
        await openVideo(page);
        await page.evaluate(() => document.querySelector("[data-video-player] video")?.dispatchEvent(new Event("error")));
        await page.locator("[data-video-player] [role=alert]").waitFor();
        await shot(codec);
      }
      await page.evaluate(() => localStorage.removeItem("__shot-codec"));
    },
  },
  {
    // 一块界面渲染出错：只有这一块换成说明，别的照旧。
    name: "section-crash",
    devices: ["desktop", "phone"],
    run: async ({ page, shot }) => {
      await page.evaluate(() => localStorage.setItem("__shot-crash", "1"));
      await openVideo(page);
      await page.getByRole("tab", { name: /更多/ }).click();
      await page.getByRole("group", { name: "更多学习资料" }).getByRole("button", { name: "评论" }).click();
      await page.locator("[data-error-boundary]").waitFor();
      await shot();
      await page.evaluate(() => localStorage.removeItem("__shot-crash"));
    },
  },
  {
    name: "take-note",
    devices: ALL,
    run: async ({ page, shot }) => {
      await openVideo(page);
      // 「记一笔」：按 N → 暂停、切到笔记、末尾插入当前时间，光标停在后面。
      await page.locator("body").click({ position: { x: 5, y: 5 } }).catch(() => {});
      await page.keyboard.press("n");
      // 等笔记装载完、时间戳插进去、光标就位，再接着写。
      await page.locator(".tiptap-notes:focus").waitFor({ timeout: 5000 }).catch(() => {});
      await page.keyboard.type("这里是梯度下降的关键一步");
      await shot();
    },
  },
  {
    name: "notes-editor",
    devices: ALL,
    run: async ({ page, shot }) => {
      await openVideo(page);
      await openNotes(page);
      const editor = page.locator(".tiptap-notes").first();
      await editor.waitFor({ timeout: 5000 });
      // 末尾用 Markdown 语法敲一段：标题、待办、代码块，再截一帧画面。
      await editor.click();
      await editor.evaluate((node) => node.editor?.commands.focus("end"));
      await page.keyboard.press("Enter");
      await page.keyboard.type("## 课后\n[ ] 推一遍梯度公式\n\n");
      await page.keyboard.type("``` lr = 0.01");
      await page.keyboard.press("ArrowDown");
      await page.getByRole("button", { name: "截取当前画面" }).click();
      await page.locator(".ca-note-image[data-state=ready]").first().waitFor({ timeout: 5000 }).catch(() => {});
      await page.keyboard.type("这一帧是损失曲面");
      await page.locator(".ca-note-image").first().scrollIntoViewIfNeeded().catch(() => {});
      await shot();
      await page.getByRole("button", { name: "更多格式" }).click();
      await shot("more");
      // 滚到底：最后一行要露在右下角悬浮操作条上面，不能被它压住。
      await page.keyboard.press("Escape");
      await page.getByLabel("笔记内容滚动区").first().evaluate((node) => node.scrollTo(0, node.scrollHeight));
      await shot("end");
    },
  },
  {
    // 框选截图：截下画面后拖出要的那一块，插进笔记，下面一行按「截图说明」模板写（时间 + 所在章节）。
    name: "notes-crop",
    devices: ALL,
    run: async ({ page, shot }) => {
      await page.evaluate(() => localStorage.setItem("course-ai-frame-template", "{{time}} {{chapter}}："));
      await page.reload({ waitUntil: "networkidle" });
      await openVideo(page);
      await openNotes(page);
      const editor = page.locator(".tiptap-notes").first();
      await editor.waitFor({ timeout: 5000 });
      await editor.click();
      await editor.evaluate((node) => node.editor?.commands.focus("end"));
      await page.getByRole("button", { name: "框选截图" }).click();
      const stage = page.getByTestId("crop-stage");
      await stage.locator("img").waitFor();
      await page.waitForTimeout(300);
      const box = await stage.boundingBox();
      await page.mouse.move(box.x + box.width * 0.18, box.y + box.height * 0.22);
      await page.mouse.down();
      await page.mouse.move(box.x + box.width * 0.62, box.y + box.height * 0.7, { steps: 6 });
      await page.mouse.up();
      await shot();
      await page.getByRole("button", { name: "插入选中的部分" }).click();
      await page.locator(".ca-note-image").last().waitFor({ timeout: 5000 }).catch(() => {});
      await page.locator(".ca-note-image").last().scrollIntoViewIfNeeded().catch(() => {});
      await page.waitForTimeout(400);
      await shot("inserted");
    },
  },
  {
    // 文稿页：工具条（跟随 / 翻译 / 搜索 / 导入字幕 / 导出）各种宽度下放不放得下；
    // 再打开「导入字幕」小菜单（导入字幕文件 / 从画面读字幕（只有桌面）/ 按意思重新断句）
    // 和「按意思重新断句」的确认框。
    name: "transcript",
    devices: ALL,
    run: async ({ page, shot }) => {
      await openVideo(page);
      await page.getByRole("tab", { name: /文稿/ }).first().click();
      await page.locator(".ca-transcript-text").first().waitFor();
      await shot();
      // 导出菜单：有英文译文，多出三项双语，长名字要放得下。
      await page.getByRole("button", { name: "导出" }).first().click();
      await page.getByRole("menuitem", { name: /双语 SRT/ }).waitFor();
      await shot("export-menu");
      await page.keyboard.press("Escape");
      await page.getByRole("button", { name: "导入字幕" }).first().click();
      await page.getByRole("menuitem", { name: "按意思重新断句" }).waitFor();
      await shot("import-menu");
      await page.getByRole("menuitem", { name: "按意思重新断句" }).click();
      await page.getByRole("dialog").waitFor();
      await shot("resegment-confirm");
      await page.keyboard.press("Escape");
    },
  },
  {
    name: "transcript-glossary",
    devices: ALL,
    run: async ({ page, shot }) => {
      await openVideo(page);
      await page.getByRole("tab", { name: /文稿/ }).first().click();
      await page.locator(".ca-transcript-text").first().waitFor();
      await page.getByRole("button", { name: "翻译", exact: true }).first().click();
      await page.getByText(/新翻 412 句/).first().waitFor();
      await shot();
      await page.getByRole("button", { name: "术语表", exact: true }).first().click();
      await page.getByRole("dialog").getByRole("textbox", { name: "第 1 条原文" }).waitFor();
      await shot("dialog");
      await page.keyboard.press("Escape");
    },
  },
  {
    // 从画面读字幕：工具条下面一行进度和「停止」。
    name: "transcript-read-screen",
    devices: ["desktop"],
    run: async ({ page, shot }) => {
      await openVideo(page);
      await page.getByRole("tab", { name: /文稿/ }).first().click();
      await page.locator(".ca-transcript-text").first().waitFor();
      await page.getByRole("button", { name: "导入字幕" }).first().click();
      await page.getByRole("menuitem", { name: "从画面读字幕" }).click();
      await page.getByRole("dialog").getByRole("button", { name: "开始读" }).click();
      await page.getByText("认字 128 / 412 句").waitFor();
      await shot();
    },
  },
  {
    name: "transcript-select",
    devices: ["desktop"],
    run: async ({ page, shot }) => {
      await openVideo(page);
      await page.getByRole("tab", { name: /文稿/ }).first().click();
      const row = page.locator(".ca-transcript-text").nth(2);
      await row.scrollIntoViewIfNeeded();
      const box = await row.boundingBox();
      if (!box) throw new Error("找不到文稿句子");
      // 真实拖选：句子是 role="button"，全局样式曾把它设成不可选中，拖不出选区。
      await page.mouse.move(box.x + 70, box.y + 12);
      await page.mouse.down();
      await page.mouse.move(box.x + 230, box.y + 12, { steps: 8 });
      await page.mouse.up();
      await page.waitForTimeout(400);
      const selected = await page.evaluate(() => getSelection()?.toString() ?? "");
      if (!selected) throw new Error("文稿拖不出选区");
      await page.getByRole("button", { name: "摘到笔记" }).waitFor({ timeout: 3000 });
      await shot();
    },
  },
  {
    name: "notes-link",
    devices: ["desktop"],
    run: async ({ page, shot }) => {
      await openVideo(page);
      await openNotes(page);
      const editor = page.locator(".tiptap-notes").first();
      await editor.waitFor({ timeout: 5000 });
      // 选中末尾两个字，点格式条上的「链接」：地址框必须拿到焦点，否则接着打的网址会盖掉选中的正文。
      await editor.evaluate((node) => {
        const ed = node.editor;
        let end = 0;
        ed.state.doc.descendants((child, pos) => {
          if (child.isText) end = pos + child.nodeSize;
        });
        ed.chain().focus().setTextSelection({ from: end - 2, to: end }).run();
      });
      await page.getByRole("button", { name: "链接", exact: true }).click();
      await page.waitForTimeout(300);
      const focused = await page.evaluate(() => document.activeElement?.getAttribute("aria-label") ?? document.activeElement?.className);
      if (focused !== "链接地址") throw new Error(`链接地址框没有拿到焦点，焦点在：${focused}`);
      await page.keyboard.type("example.com");
      await page.keyboard.press("Enter");
      const href = await editor.evaluate((node) => node.editor.getAttributes("link").href ?? null);
      await editor.evaluate((node) => {
        const ed = node.editor;
        ed.commands.setTextSelection(ed.state.doc.content.size - 2);
      });
      if (href !== "https://example.com") throw new Error(`链接没加上：${href}`);
      await shot();
    },
  },
  {
    name: "assistant",
    devices: ALL,
    run: async ({ page, shot }) => {
      await openVideo(page);
      // 桌面布局从左侧工具栏打开；窄屏没有工具栏，用右下角入口。
      if (await sidebarShell(page)) {
        await page.getByRole("button", { name: "切换 AI 助手" }).click();
      } else {
        await page.getByRole("button", { name: "打开 AI 助手" }).click();
      }
      await shot();
      await page.getByLabel("对 AI 助手说").fill("学习率太大会怎样？");
      await page.getByLabel("发送").click();
      await page.getByText("课上建议先从").waitFor({ timeout: 4000 });
      await shot("answer");
      // 回答底下的回形针：这一问带了哪些资料。
      await page.getByRole("button", { name: "这一问带上的资料" }).click();
      await page.getByText("Obsidian 笔记").scrollIntoViewIfNeeded();
      await shot("attached");
      await page.getByRole("button", { name: "这一问带上的资料" }).click();
      // 换个讲法：填一句常用要求，选「这门课都这样」。
      await page.getByRole("button", { name: "换个讲法" }).click();
      await page.getByRole("button", { name: "先说结论" }).click();
      await page.getByRole("radio", { name: "这门课都这样" }).click();
      await page.getByRole("button", { name: "重讲" }).scrollIntoViewIfNeeded();
      await shot("retell");
      await page.getByRole("button", { name: "换个讲法" }).click();
      await page.getByLabel("对 AI 助手说").fill("把这两种情况做成复习卡");
      await page.getByLabel("发送").click();
      await page.getByRole("button", { name: "加进复习" }).waitFor({ timeout: 4000 });
      await shot("card");
      // 新对话接上次：预置一段昨天在这门课里问到一半的引导对话，重新打开。
      await page.evaluate(() => {
        // 助手开没开会记住：手机上刷新后抽屉盖住课程入口，先记成关着。
        localStorage.setItem("assistant_open", "0");
        const updatedAt = Date.now() - 86_400_000;
        const context = { course_id: "c1", video_id: "v3", position_ms: 1_000 };
        const turn = {
          id: "past-turn", question: "学习率衰减和动量是一回事吗？", answer: "先想想：两者各自改的是什么？",
          mode: "socratic", actions: [], tools: [], canceled: false, actionResults: [], context,
        };
        const entry = (key, value) => [key, JSON.stringify(value)];
        localStorage.setItem("__shot-client-store", JSON.stringify([
          entry("course-ai-assistant-conversations:v1", {
            version: 1,
            activeId: "blank",
            conversations: [
              { id: "blank", title: "", updatedAt: Date.now() },
              { id: "past", title: "学习率", updatedAt, socratic: true, sources: [{ course_id: "c1", video_id: "v3" }] },
            ],
          }),
          entry("course-ai-assistant-conversation:v1:blank", { turns: [], history: [], draft: "" }),
          entry("course-ai-assistant-conversation:v1:past", { turns: [turn], history: [], draft: "" }),
        ]));
      });
      await page.reload({ waitUntil: "networkidle" });
      await openVideo(page);
      if (!(await page.getByLabel("对 AI 助手说").isVisible())) {
        await page
          .getByRole("button", { name: (await sidebarShell(page)) ? "切换 AI 助手" : "打开 AI 助手" })
          .click();
      }
      await page.getByTestId("assistant-resume").waitFor({ timeout: 4000 });
      await shot("resume");
    },
  },
  {
    // 要点一下才算数的提案各来一张，点一张成功的；再看历史会话那一页。
    name: "assistant-cards",
    devices: ALL,
    run: async ({ page, shot }) => {
      await page.evaluate(() => {
        const ago = (days) => Date.now() - days * 86_400_000;
        const context = { course_id: "c1", video_id: "v3", position_ms: 1_000 };
        const turn = (id, question, answer) => ({
          id, question, answer, mode: "ask", actions: [], tools: [], canceled: false, actionResults: [], context,
        });
        const past = [
          ["a", "学习率衰减和动量是一回事吗", 1, true],
          ["b", "最小二乘的几何意义", 3, false],
          ["c", "把第三讲整理成考前要点，再按重要程度排一排顺序，最后给我三道题", 9, false],
        ];
        const entry = (key, value) => [key, JSON.stringify(value)];
        localStorage.setItem("__shot-client-store", JSON.stringify([
          entry("course-ai-assistant-conversations:v1", {
            version: 1,
            activeId: "blank",
            conversations: [
              { id: "blank", title: "", updatedAt: Date.now() },
              ...past.map(([id, title, days, socratic]) => ({
                id, title, updatedAt: ago(days), socratic, sources: [{ course_id: "c1", video_id: "v3" }],
              })),
            ],
          }),
          entry("course-ai-assistant-conversation:v1:blank", { turns: [], history: [], draft: "" }),
          ...past.map(([id, title]) =>
            entry(`course-ai-assistant-conversation:v1:${id}`, { turns: [turn(id, title, "……")], history: [], draft: "" }),
          ),
        ]));
      });
      await page.reload({ waitUntil: "networkidle" });
      await openVideo(page);
      await page
        .getByRole("button", { name: (await sidebarShell(page)) ? "切换 AI 助手" : "打开 AI 助手" })
        .click();
      await page.getByLabel("对 AI 助手说").fill("把该改的都列成确认卡");
      await page.getByLabel("发送").click();
      const rename = page.getByRole("button", { name: /^确认改名|改名/ }).first();
      await rename.waitFor({ timeout: 4000 });
      await rename.scrollIntoViewIfNeeded();
      await shot("proposals");
      await page.getByRole("button", { name: "看改动" }).click();
      await page.getByRole("region", { name: /改前/ }).scrollIntoViewIfNeeded();
      await shot("changes");
      await page.getByText(/进回收站/).last().scrollIntoViewIfNeeded();
      await shot("delete");
      await page.getByRole("button", { name: "会话历史" }).click();
      await page.getByText("最小二乘的几何意义").waitFor();
      await shot("history");
    },
  },
  {
    // 多步推导画在方格草稿纸上；再拍一张手写字的。
    name: "assistant-scratch",
    devices: ["desktop", "phone"],
    run: async ({ page, shot }) => {
      for (const font of ["serif", "hand"]) {
        await page.evaluate((value) => localStorage.setItem("course-ai-note-font", value), font);
        await page.reload({ waitUntil: "networkidle" });
        // 手机上第二轮进来时助手抽屉还开着、盖住课程列表：点遮罩收起，再进视频（横屏上遮罩只露一线，直接触发）。
        if (font === "hand" && !(await sidebarShell(page))) {
          await page.locator("button.fixed[aria-label='关闭 AI 助手']").evaluate((mask) => mask.click());
        }
        // 小窗口里浮着的助手面板会盖住「继续学习」：先收起，进了视频再打开。
        if (font === "hand" && (await sidebarShell(page))) {
          const close = page.getByRole("button", { name: "收起 AI 助手", exact: true });
          await page.getByLabel("对 AI 助手说").waitFor({ timeout: 3000 }).then(() => close.click(), () => {});
        }
        await openVideo(page);
        // 助手面板开着会被记住：重新载入后已经开着就别再点（再点就关上了）。
        if (!(await page.getByLabel("对 AI 助手说").isVisible().catch(() => false))) {
          if (await sidebarShell(page)) {
            await page.getByRole("button", { name: "切换 AI 助手" }).click();
          } else {
            await page.getByRole("button", { name: "打开 AI 助手" }).click();
          }
        }
        await page.getByLabel("对 AI 助手说").fill("推导一下学习率 1.2 时会怎样");
        await page.getByLabel("发送").click();
        await page.locator(".ca-scratch").waitFor({ timeout: 4000 });
        await page.evaluate(() => document.fonts.ready);
        await page.waitForTimeout(900);
        await shot(font);
      }
    },
  },
  {
    // 跟着敲：笔记里的代码块点「运行」——先问要不要下 Python 环境，再看输出、填输入、报错、到点停；
    // 手机上没有「运行」。助手回答里的代码块、设置里那一行各一张。
    name: "code-along",
    devices: ALL,
    run: async ({ page, shot, device }) => {
      await page.evaluate(() => localStorage.setItem("__shot-note-code", "1"));
      await page.reload({ waitUntil: "networkidle" });
      await openVideo(page);
      await openNotes(page);
      const blocks = page.locator(".tiptap-notes pre");
      await blocks.first().waitFor();
      await page.waitForTimeout(400);
      if ((await page.locator(".ca-note-code").count()) === 0) {
        await blocks.first().scrollIntoViewIfNeeded();
        await shot("no-run");
        return;
      }
      const code = (n) => page.locator(".ca-note-code").nth(n);
      const run = async (n) => {
        await code(n).scrollIntoViewIfNeeded();
        await code(n).hover();
        await code(n).getByRole("button", { name: "运行", exact: true }).first().click();
      };
      await run(0);
      await code(0).getByText(/要先下载运行环境/).waitFor();
      await shot("download");
      await code(0).getByRole("button", { name: "下载并运行" }).click();
      await code(0).getByText(/正在下载/).waitFor();
      await shot("downloading");
      await code(0).getByText(/用时/).waitFor();
      await code(0).scrollIntoViewIfNeeded();
      await shot("output");
      await code(0).getByRole("button", { name: "插进笔记" }).click();
      await page.waitForTimeout(300);
      await shot("inserted");
      await run(1);
      await code(1).getByLabel("输入").fill("小明\n17");
      await shot("input");
      await code(1).getByRole("button", { name: "运行", exact: true }).last().click();
      await code(1).getByText("小明，明年 18 岁").waitFor();
      await run(2);
      await code(2).getByText("第 2 行出错").waitFor();
      await code(2).locator(".ca-code-run").scrollIntoViewIfNeeded();
      await shot("error");
      await run(3);
      await code(3).getByText("运行中…").waitFor();
      await code(3).locator(".ca-code-run").scrollIntoViewIfNeeded();
      await shot("running");
      await code(3).getByText("还没完，停了").waitFor();
      await code(3).locator(".ca-code-run").scrollIntoViewIfNeeded();
      await shot("timeout");
      // SQL 不用下载：一句查询一张表，插进笔记也是表格。
      await run(4);
      await code(4).getByText("85.25").waitFor();
      await run(5);
      await code(5).getByText(/第 2 行出错/).waitFor();
      await code(5).locator(".ca-code-run").scrollIntoViewIfNeeded();
      await shot("sql");
      await code(4).getByRole("button", { name: "插进笔记" }).click();
      await page.waitForTimeout(300);
      await shot("sql-inserted");
      // 叠放的窄窗口里助手浮球这时收着，助手那张只在有侧栏的窗口里拍。
      if (!(await sidebarShell(page))) return;
      if (!(await page.getByLabel("对 AI 助手说").isVisible().catch(() => false)))
        await page.getByRole("button", { name: "切换 AI 助手" }).click();
      await page.getByLabel("对 AI 助手说").fill("写段代码演示一下");
      await page.getByLabel("发送").click();
      const answer = page.locator(".ca-code");
      await answer.waitFor({ timeout: 4000 });
      await answer.hover();
      await answer.getByRole("button", { name: "运行", exact: true }).click();
      await answer.getByText(/用时/).waitFor();
      await page.waitForTimeout(400);
      await shot("assistant");
      await page.evaluate(() => localStorage.removeItem("__shot-note-code"));
      if (device !== "desktop") return;
      await page.evaluate(() => localStorage.setItem("assistant_open", "0"));
      await page.reload({ waitUntil: "networkidle" });
      await nav(page, "设置", "设置");
      await page.getByRole("navigation", { name: "设置分类" }).getByRole("button", { name: "学习", exact: true }).click();
      const row = page.getByText("Python 运行环境", { exact: true });
      await row.waitFor();
      await row.scrollIntoViewIfNeeded();
      await shot("settings");
      await page.evaluate(() => localStorage.removeItem("__shot-code-python"));
    },
  },
  {
    // 用 numpy、pandas、matplotlib 的一块：一次问清要下什么，图和表按先后排，插进笔记，看大图，设置里的两行。
    name: "code-plot",
    devices: ALL,
    run: async ({ page, shot, device }) => {
      await page.evaluate(() => localStorage.setItem("__shot-note-code", "plot"));
      await page.reload({ waitUntil: "networkidle" });
      await openVideo(page);
      await openNotes(page);
      await page.locator(".tiptap-notes pre").first().waitFor();
      await page.waitForTimeout(400);
      const code = page.locator(".ca-note-code");
      if ((await code.count()) === 0) return;
      await code.hover();
      await code.getByRole("button", { name: "运行", exact: true }).click();
      await code.getByText(/numpy、pandas、matplotlib/).waitFor();
      await code.locator(".ca-code-run").scrollIntoViewIfNeeded();
      await shot("download");
      await code.getByRole("button", { name: "下载并运行" }).click();
      const figure = code.getByRole("button", { name: "画出来的图 1" });
      await figure.waitFor();
      await figure.scrollIntoViewIfNeeded();
      await shot("figure");
      await figure.click();
      await page.getByRole("dialog").waitFor();
      await page.waitForTimeout(300);
      await shot("large");
      await page.keyboard.press("Escape");
      await code.getByRole("table").scrollIntoViewIfNeeded();
      await shot("table");
      await code.getByRole("button", { name: "插进笔记" }).click();
      const inserted = page.locator(".tiptap-notes .ca-note-image[data-state=ready]");
      await inserted.waitFor();
      await code.getByRole("button", { name: "收起" }).click();
      await inserted.scrollIntoViewIfNeeded();
      await shot("inserted");
      await page.evaluate(() => localStorage.removeItem("__shot-note-code"));
      if (device === "desktop") {
        await page.reload({ waitUntil: "networkidle" });
        await nav(page, "设置", "设置");
        await page.getByRole("navigation", { name: "设置分类" }).getByRole("button", { name: "学习", exact: true }).click();
        const row = page.getByText("numpy、pandas、matplotlib", { exact: true });
        await row.waitFor();
        await row.scrollIntoViewIfNeeded();
        await shot("settings");
      }
      await page.evaluate(() => localStorage.removeItem("__shot-code-python"));
    },
  },
  {
    // 跟着敲：「更多 → 代码」——课件里有代码的讲才有这一页；抄出来、自己敲、跑一遍、和老师的对一对。
    name: "code-typing",
    devices: ALL,
    run: async ({ page, shot }) => {
      await page.evaluate(() => {
        localStorage.setItem("__shot-lecture-code", "1");
        localStorage.setItem("__shot-code-python", "1");
      });
      await openVideo(page);
      await page.getByRole("tab", { name: /更多/ }).first().click();
      await page.getByRole("button", { name: "代码", exact: true }).first().click();
      await page.getByRole("button", { name: "抄出代码" }).waitFor();
      await shot("empty");
      await page.getByRole("button", { name: "抄出代码" }).click();
      await page.getByText("正在抄 2/4").waitFor();
      await shot("scanning");
      const rows = page.locator(".ca-code-list > li");
      await rows.first().waitFor();
      await shot("list");
      await rows.first().getByRole("button", { name: /def gradient_descent/ }).click();
      const mine = page.getByLabel("你敲的代码");
      await mine.scrollIntoViewIfNeeded();
      await shot("open");
      // 真的一个键一个键敲：回车跟着缩进，冒号后面再进一格。
      await mine.click();
      for (const line of ["def gradient_descent(x, y, lr=0.1):", "w, b = 0, 0", "for step in range(100):", "w -= lr * dw"]) {
        await page.keyboard.type(line);
        await page.keyboard.press("Enter");
      }
      await page.keyboard.press("Backspace");
      await page.keyboard.type("return w, b");
      const typed = await mine.inputValue();
      const expected =
        "def gradient_descent(x, y, lr=0.1):\n    w, b = 0, 0\n    for step in range(100):\n        w -= lr * dw\n    return w, b";
      if (typed !== expected) throw new Error(`缩进不对：\n${typed}`);
      await page.keyboard.press("ControlOrMeta+z");
      if ((await mine.inputValue()) === expected) throw new Error("撤销没接上");
      await page.keyboard.press("ControlOrMeta+Shift+z");
      const run = rows.first().getByRole("button", { name: "运行", exact: true });
      if (await run.count()) {
        await run.click();
        await rows.first().getByText(/用时/).waitFor();
        await shot("ran");
      }
      await rows.first().getByRole("button", { name: "看老师的" }).click();
      await page.getByLabel("老师写的代码").scrollIntoViewIfNeeded();
      await shot("compared");
      const query = rows.nth(3);
      await query.getByRole("button", { name: /SELECT epoch/ }).click();
      await mine.fill("SELECT epoch, loss\nFROM training_log\nWHERE loss < 0.1");
      const queryRun = query.getByRole("button", { name: "运行", exact: true });
      if (await queryRun.count()) {
        await queryRun.click();
        await query.getByText(/先建好了/).waitFor();
        await query.locator(".ca-code-run").scrollIntoViewIfNeeded();
        await shot("query");
      }
      await rows.nth(4).getByRole("button", { name: /class SGD/ }).click();
      await rows.nth(4).getByRole("button", { name: "看老师的" }).click();
      await page.getByLabel("老师写的代码").scrollIntoViewIfNeeded();
      await shot("from-ocr");
      await page.evaluate(() => {
        localStorage.removeItem("__shot-lecture-code");
        localStorage.removeItem("__shot-code-python");
      });
    },
  },
  {
    // 示意图块：助手回答里五种图各一张（流程带回线、对比、时间线、层级、几方来回）；笔记里存进来的那张，再点进去露出源码。
    name: "assistant-diagram",
    devices: ALL,
    run: async ({ page, shot }) => {
      await openVideo(page);
      if (!(await page.getByLabel("对 AI 助手说").isVisible().catch(() => false))) {
        if (await sidebarShell(page)) {
          await page.getByRole("button", { name: "切换 AI 助手" }).click();
        } else {
          await page.getByRole("button", { name: "打开 AI 助手" }).click();
        }
      }
      const asks = [
        ["流程", "flow", "画一下训练的流程"],
        ["对比", "compare", "对比一下三种梯度下降"],
        ["顺序", "timeline", "这一讲按什么顺序讲的"],
        ["分类", "tree", "优化方法怎么分类"],
        ["来回", "sequence", "数据、模型、优化器怎么来回"],
      ];
      for (const [, kind, question] of asks) {
        await page.getByLabel("对 AI 助手说").fill(question);
        await page.getByLabel("发送").click();
        const figure = page.locator(`.ca-diagram[data-kind="${kind}"]`).last();
        await figure.waitFor({ timeout: 4000 });
        await page.waitForTimeout(300);
        await figure.scrollIntoViewIfNeeded();
        await shot(kind);
      }
      // 助手开着会被记住，手机上重新载入后抽屉挡住课程按钮：载入前把「开着」的记录清掉。
      await page.evaluate(() => {
        localStorage.setItem("__shot-note-diagram", "1");
        localStorage.setItem("assistant_open", "0");
      });
      await page.reload({ waitUntil: "networkidle" });
      await openVideo(page);
      await openNotes(page);
      const note = page.locator(".ca-note-diagram").first();
      await note.waitFor({ timeout: 5000 });
      await note.scrollIntoViewIfNeeded();
      await page.waitForTimeout(400);
      await shot("note");
      await note.locator(".ca-note-diagram-preview").click();
      await page.waitForTimeout(300);
      await note.scrollIntoViewIfNeeded();
      await shot("note-editing");
    },
  },
  {
    // 笔记互链：笔记下面「提到这一讲的笔记」；打 [[ 弹出候选；点 [[知识点]] 到知识点页，展开处「笔记里提到它」。
    name: "note-links",
    devices: ALL,
    run: async ({ page, shot }) => {
      await page.evaluate(() => {
        localStorage.setItem("__shot-note-links", "1");
        localStorage.setItem("assistant_open", "0");
      });
      await page.reload({ waitUntil: "networkidle" });
      await openVideo(page);
      await openNotes(page);
      const backlinks = page.locator(".ca-note-backlinks");
      await backlinks.waitFor({ timeout: 5000 });
      // 笔记装好后 2.5 秒内钉住恢复的滚动位置（不是用户滚的会被拉回），等它放手再滚。
      await page.waitForTimeout(2700);
      await backlinks.scrollIntoViewIfNeeded();
      await page.waitForTimeout(300);
      await shot("backlinks");
      const para = page.locator(".tiptap-notes p", { hasText: "正则化怎么调学习率" });
      await para.scrollIntoViewIfNeeded();
      // 点在段首（右边可能压着助手浮球），再挪到全文末尾（就是这一段的末尾）。
      await para.click({ position: { x: 8, y: 8 } });
      await page.keyboard.press("Control+End");
      await page.keyboard.type("还有 [[正则");
      await page.locator(".ca-suggest-option").first().waitFor({ timeout: 4000 });
      await page.waitForTimeout(200);
      await shot("picker");
      await page.keyboard.press("Enter");
      await page.waitForTimeout(200);
      await shot("inserted");
      await page.locator(".tiptap-notes .ca-note-link", { hasText: "学习率衰减" }).click();
      const section = page.locator(".ca-concept-backlinks");
      await section.waitFor({ timeout: 5000 });
      await section.scrollIntoViewIfNeeded();
      await page.waitForTimeout(400);
      await shot("concept");
    },
  },
  {
    // 笔记编辑器：空行打 / 出命令菜单；/公式 打开公式编辑；「更多」里的查找替换、Markdown 源码。
    name: "note-editor",
    devices: ALL,
    run: async ({ page, shot }) => {
      await page.evaluate(() => localStorage.setItem("assistant_open", "0"));
      await page.reload({ waitUntil: "networkidle" });
      await openVideo(page);
      await openNotes(page);
      // 点在「太小：收敛很慢」这行右边的空白处：光标落到行尾（无头浏览器里 End 键不动光标）。
      const item = page.locator(".tiptap-notes li", { hasText: "太小：收敛很慢" });
      await item.waitFor({ timeout: 5000 });
      // 笔记装好后 2.5 秒内钉住恢复的滚动位置，等它放手。
      await page.waitForTimeout(2700);
      // 光标真落进这一行再往下走（偶尔点下去时排版还在动，光标落到别处）。
      const caretInItem = () =>
        page.evaluate(() => (getSelection()?.anchorNode?.textContent ?? "").includes("太小：收敛很慢"));
      for (let attempt = 0; attempt < 3; attempt++) {
        await item.scrollIntoViewIfNeeded();
        const box = await item.boundingBox();
        await item.click({ position: { x: box.width - 6, y: box.height / 2 } });
        await page.waitForTimeout(300);
        if (await caretInItem()) break;
      }
      await page.keyboard.press("Enter");
      await page.keyboard.type("/");
      await page.locator(".ca-suggest-option").first().waitFor({ timeout: 4000 });
      await page.waitForTimeout(200);
      await shot("slash");
      await page.keyboard.type("gs");
      await page.waitForTimeout(200);
      await page.keyboard.press("Enter");
      const math = page.locator(".ca-math-editor textarea");
      await math.waitFor({ timeout: 4000 });
      await math.fill("\\theta \\leftarrow \\theta - \\eta \\nabla_\\theta L");
      await page.waitForTimeout(200);
      await shot("math");
      await math.press("Enter");
      await page.waitForTimeout(200);
      const more = page.getByRole("button", { name: "更多格式" });
      await more.click();
      await page.getByRole("menuitem", { name: "查找和替换" }).click();
      await page.getByRole("searchbox", { name: "查找" }).fill("学习率");
      await page.getByRole("button", { name: "显示 / 收起替换" }).click();
      await page.getByRole("textbox", { name: "替换为" }).fill("步长");
      await page.waitForTimeout(300);
      await shot("find");
      await page.getByRole("button", { name: "关闭（Esc）" }).click();
      await more.click();
      await page.getByRole("menuitem", { name: "Markdown 源码" }).click();
      await page.locator(".ca-notes-source").waitFor({ timeout: 4000 });
      await page.waitForTimeout(200);
      await shot("source");
    },
  },
  {
    // 重新生成笔记前的对话框：替换提示 + 这次的要求（自己写一句、再点一个常用要求接上）。
    name: "note-regenerate",
    devices: ALL,
    run: async ({ page, shot }) => {
      await page.evaluate(() => localStorage.setItem("assistant_open", "0"));
      await page.reload({ waitUntil: "networkidle" });
      await openVideo(page);
      await openNotes(page);
      await page.locator(".tiptap-notes li").first().waitFor({ timeout: 5000 });
      await page.locator(".ca-notes-bar").getByRole("button", { name: "重新生成" }).click();
      const dialog = page.getByRole("dialog", { name: "重新生成笔记" });
      await dialog.waitFor({ timeout: 4000 });
      await dialog.getByRole("textbox").fill("每个公式写一句什么时候用");
      await dialog.getByRole("button", { name: "补上易错点" }).click();
      await page.waitForTimeout(350);
      await shot();
    },
  },
  {
    // 助手技能：空状态露出技能、「/」菜单、挂在输入框上的技能、按技能回答；设置里的技能列表。
    name: "assistant-skills",
    devices: ALL,
    run: async ({ page, shot }) => {
      await page.evaluate(() => localStorage.setItem("__shot-skills", "1"));
      await page.reload({ waitUntil: "networkidle" });
      await openVideo(page);
      if (await sidebarShell(page)) {
        await page.getByRole("button", { name: "切换 AI 助手" }).click();
      } else {
        await page.getByRole("button", { name: "打开 AI 助手" }).click();
      }
      await page.getByRole("group", { name: "我的技能" }).waitFor({ timeout: 4000 });
      await shot();
      const input = page.getByLabel("对 AI 助手说");
      await input.fill("/");
      await shot("menu");
      await input.fill("/费");
      await input.press("Enter");
      await input.fill("梯度下降");
      await shot("picked");
      await page.getByLabel("发送").click();
      await page.getByText("最容易误解的一点").waitFor({ timeout: 4000 });
      await shot("answer");
      if (!(await sidebarShell(page))) return;
      // 先收起助手，别挡住设置页。
      await page.getByRole("button", { name: "切换 AI 助手" }).click();
      await nav(page, "设置", "设置");
      await page
        .getByRole("navigation", { name: "设置分类" })
        .getByRole("button", { name: "AI 助手", exact: true })
        .click();
      await page.getByRole("heading", { name: "助手技能" }).scrollIntoViewIfNeeded();
      await page.getByRole("button", { name: "修改技能「费曼」" }).click();
      await shot("settings");
    },
  },
  {
    // 从视频工作台进设置，再回到视频：设置页上要有明确的回去的路。
    name: "settings-from-video",
    devices: ALL,
    run: async ({ page, shot }) => {
      await openVideo(page);
      // 桌面从左侧工具栏进设置；窄屏工作台没有入口，走「去设置」这类深链（这里直接改路由）。
      const settings = page.getByRole("button", { name: "设置", exact: true });
      if (await settings.first().isVisible().catch(() => false)) {
        await settings.first().click();
      } else {
        // 窄屏工作台没有设置入口，常见的路是从报错里的「去设置」：没配模型时问助手一句。
        await page.evaluate(() => localStorage.setItem("__shot-no-llm", "1"));
        await page.getByRole("button", { name: "打开 AI 助手" }).click();
        await page.getByLabel("对 AI 助手说").fill("这节讲了什么");
        await page.getByLabel("发送").click();
        const fix = page.getByRole("alert").getByRole("button", { name: /配置大模型/ });
        await fix.waitFor({ timeout: 4000 });
        await shot("failed");
        await fix.click();
      }
      const back = page.getByRole("button", { name: /^回到视频/ });
      await back.waitFor({ timeout: 4000 });
      await shot();
      await back.click();
      await page.locator("[data-video-player]").first().waitFor({ timeout: 5000 });
    },
  },
  {
    // 笔记滚到中间 → 进设置 → 回到视频：笔记要停在原来的位置。
    name: "notes-scroll-return",
    devices: ALL,
    run: async ({ page, shot }) => {
      await page.evaluate(() => localStorage.setItem("__shot-long-notes", "1"));
      await page.reload({ waitUntil: "networkidle" });
      await openVideo(page);
      await openNotes(page);
      const area = page.getByLabel("笔记内容滚动区");
      await area.waitFor();
      await page.waitForTimeout(500);
      const max = await area.evaluate((el) => el.scrollHeight - el.clientHeight);
      await area.hover().catch(() => {});
      await page.mouse.wheel(0, Math.min(400, max));
      await page.waitForTimeout(400);
      const before = await area.evaluate((el) => el.scrollTop);
      const settings = page.getByRole("button", { name: "设置", exact: true });
      // 窄屏工作台没有设置入口（见 settings-from-video），这里只验桌面式外壳。
      if (!(await settings.first().isVisible().catch(() => false))) return;
      await settings.first().click();
      await page.getByRole("button", { name: /^回到视频/ }).click();
      await page.locator("[data-video-player]").first().waitFor({ timeout: 5000 });
      await openNotes(page);
      await page.waitForTimeout(1000);
      const after = await page.getByLabel("笔记内容滚动区").evaluate((el) => el.scrollTop);
      await shot();
      if (Math.abs(after - before) > 4) throw new Error(`笔记位置没恢复：之前 ${before}，回来 ${after}`);
    },
  },
  {
    name: "concepts",
    devices: ALL,
    run: async ({ page, shot }) => {
      await openCourse(page);
      await page.getByRole("button", { name: "知识点" }).click();
      await shot();
      await page.getByRole("button", { name: /梯度下降/ }).first().click();
      // 展开处最上面一行写合并进来的别名「也叫：…」。
      await page.getByText(/^也叫：/).first().scrollIntoViewIfNeeded();
      await shot("open");
      // 展开的知识点下面的「掌握依据」：复述、复习卡、错题。
      await page.getByText("掌握依据").first().scrollIntoViewIfNeeded();
      await shot("evidence");
      // 按先后排：行首序号，第三行写先要懂什么。
      await page.getByRole("button", { name: "按先后" }).click();
      await page.getByRole("group", { name: "知识点排法" }).scrollIntoViewIfNeeded();
      await shot("route");
      // 展开学习率衰减：「先要懂 / 学完能接着学」和该先补的前置。
      await page.getByRole("button", { name: /学习率衰减/ }).first().click();
      await page.getByText(/^先补「/).first().scrollIntoViewIfNeeded();
      await shot("prereq");
    },
  },
  {
    // 模拟考：选题数（下面是历次成绩）→ 等照错题出的新题 → 答卷（不判对错）→ 交卷后的分数和逐题对照。
    name: "mock-exam",
    devices: ALL,
    run: async ({ page, shot }) => {
      await openCourse(page);
      await page.getByRole("button", { name: "知识点" }).click();
      // 手机上页头只留「问答」，模拟考在「⋯」里。
      const entry = page.getByRole("button", { name: "模拟考" }).first();
      await page.getByRole("button", { name: "课程问答" }).first().waitFor();
      if (await entry.isVisible()) await entry.click();
      else {
        await page.getByRole("button", { name: "更多", exact: true }).first().click();
        await page.getByRole("menuitem", { name: "模拟考" }).click();
      }
      await page.getByText("历次成绩").waitFor();
      await page.getByRole("switch", { name: "只抽考纲里的" }).waitFor();
      await page.getByRole("switch", { name: "照错题出几道新题" }).click();
      await shot();
      await page.getByRole("button", { name: "开始考试" }).click();
      await page.getByText("正在照错题出新题").waitFor();
      await shot("making");
      await page.getByRole("button", { name: /把学习率调小/ }).click();
      await shot("sheet");
      await page.getByRole("button", { name: "第 4 题" }).click();
      await page.getByRole("button", { name: /把学习率调小/ }).click();
      await page.getByRole("button", { name: /使用学习率衰减/ }).click();
      await page.getByRole("button", { name: "第 6 题" }).click();
      await page.getByRole("button", { name: "正确" }).click();
      await page.getByRole("button", { name: "交卷" }).click();
      await page.getByRole("alertdialog").waitFor();
      await shot("confirm");
      await page.getByRole("alertdialog").getByRole("button", { name: "交卷" }).click();
      await page.getByText("逐题对照").waitFor();
      await shot("result");
      await page.getByText("逐题对照").scrollIntoViewIfNeeded();
      await shot("review");
    },
  },
  {
    // 知识点收集册：点亮 / 褪色 / 待点亮 / 剪影四种卡面，下面是这门课的错题本。
    name: "collection",
    devices: ALL,
    run: async ({ page, shot }) => {
      await openCourse(page);
      await page.getByRole("button", { name: "知识点" }).click();
      await page.getByRole("tab", { name: "收集册" }).click();
      await page.locator(".ca-book-grid").first().waitFor();
      await shot();
    },
  },
  {
    name: "review-book",
    devices: ALL,
    run: async ({ page, shot }) => {
      await openCourse(page);
      await page.getByRole("button", { name: "知识点" }).click();
      await page.getByRole("tab", { name: "复习资料" }).click();
      await page.getByRole("heading", { name: "梯度下降：让损失一步步变小" }).waitFor();
      await shot();
      await page.getByRole("heading", { name: "本章速查" }).scrollIntoViewIfNeeded();
      await shot("table");
      await page.getByRole("heading", { name: "过拟合与正则化" }).scrollIntoViewIfNeeded();
      await shot("later");
      // 书末附录：三轮复习安排、公式速查、术语表、闪卡（翻开一张）。
      await page.getByRole("heading", { name: "公式速查表" }).scrollIntoViewIfNeeded();
      await shot("appendix");
      await page.getByText("验证集损失开始上升说明什么？").click();
      await page.getByText("L1 和 L2 正则化的效果有什么不同？").scrollIntoViewIfNeeded();
      await shot("cards");
      // 复习播客：第一章的两人对谈稿，点播放后念到的那句标出来。
      await page.getByRole("heading", { name: "梯度下降：让损失一步步变小" }).scrollIntoViewIfNeeded();
      await page.getByRole("button", { name: "听这一章（复习播客）" }).first().click();
      await page.locator(".ca-podcast-lines").waitFor();
      await page.getByRole("button", { name: "播放" }).click();
      await page.getByRole("button", { name: /从第 3 句/ }).click();
      await page.locator(".ca-podcast-lines").scrollIntoViewIfNeeded();
      await shot("podcast");
    },
  },
  {
    // 课程问答：空状态、答完的一轮（表格、出处），再问一句停在等回答。
    name: "course-chat",
    devices: ALL,
    run: async ({ page, shot }) => {
      const open = async () => {
        await openCourse(page);
        await page.getByRole("button", { name: "知识点" }).click();
        await page.getByRole("button", { name: "课程问答", exact: true }).click();
        await page.getByRole("textbox", { name: "课程问答输入" }).waitFor();
        await page.waitForTimeout(300);
      };
      await open();
      await shot("empty");
      await page.evaluate(() =>
        localStorage.setItem(
          "course-ai-course-chat:c1",
          JSON.stringify([
            {
              id: "t1",
              query: "三种梯度下降有什么区别？",
              answer:
                "区别只在**每一步看多少样本**：\n\n| 方法 | 每步样本 | 特点 |\n| --- | --- | --- |\n| 批量 | 全部 | 稳，但每步慢 |\n| 随机 | 一个 | 快，抖动大 |\n| 小批量 | 32～256 | 两边折中 |\n\n更新公式都一样：$\\theta \\leftarrow \\theta - \\eta \\nabla L$。",
              reasoning: "先找课里讲到三种下降的地方，再按每步样本数排。",
              citations: [
                { video_id: "v3", video_title: "03 梯度下降的直觉", start_ms: 660000, end_ms: 700000, text: "接下来看随机梯度下降" },
              ],
            },
          ]),
        ),
      );
      await page.reload({ waitUntil: "networkidle" });
      await open();
      await shot();
      await page.getByRole("textbox", { name: "课程问答输入" }).fill("学习率怎么选？");
      await page.getByRole("button", { name: "发送" }).click();
      await page.waitForTimeout(400);
      await shot("waiting");
      await page.evaluate(() => localStorage.removeItem("course-ai-course-chat:c1"));
    },
  },
  {
    // 黑板主题下「视频画面：自动」（设置 → 外观，lib/videoTone）：白底课件那段明暗反过来、
    // 颜色不变，拍人的那段原样；设成「原样」再拍一张白底课件对照。浅色主题下两张都是原画面。
    name: "workbench-video-tone",
    devices: ["desktop"],
    run: async ({ page, shot, out }) => {
      const file = toneDemoVideo(out);
      if (!file) throw new Error("这个场景要 ffmpeg 现场生成一段视频");
      // 和本地媒体服务一样是 127.0.0.1 的地址、带 CORS 头：「自动」按 CORS 加载再取样。
      await serveMedia(page, "http://127.0.0.1:47999/m/video-tone-demo", file);
      await page.evaluate(() => localStorage.setItem("course-ai-video-tone", "auto"));
      await page.reload({ waitUntil: "networkidle" });
      await openVideo(page);
      await seekStage(page, 1);
      await shot("slide");
      await seekStage(page, 3);
      await shot("camera");
      await page.evaluate(() => localStorage.setItem("course-ai-video-tone", "original"));
      await page.reload({ waitUntil: "networkidle" });
      await openVideo(page);
      await seekStage(page, 1);
      await shot("original");
    },
  },
  {
    name: "settings",
    devices: ALL,
    run: async ({ page, shot }) => {
      await nav(page, "设置", "设置");
      await shot();
      // 设置页按自身宽度决定形态：宽时左侧分类导航常驻；窄时是「分类列表 → 下钻」，
      // 看完一个分类要先返回列表才点得到下一个。手机竖屏只拍列表。
      if (!(await sidebarShell(page))) return;
      for (const [label, suffix] of [
        ["语音识别", "asr"],
        ["大模型", "llm"],
        ["AI 助手", "assistant"],
        ["存储", "storage"],
      ]) {
        const category = settingsCategory(page, label);
        if (!(await category.isVisible())) {
          await page.getByRole("button", { name: "返回", exact: true }).first().click();
        }
        await category.click();
        await shot(suffix);
      }
    },
  },
  {
    // 设置里其余的分类，一页一张（只看最上面一屏）。
    name: "settings-rest",
    devices: ALL,
    run: async ({ page, shot }) => {
      await nav(page, "设置", "设置");
      await page.waitForTimeout(500);
      for (const [label, suffix] of [
        ["外观", "appearance"],
        ["学习", "study"],
        ["快捷键", "shortcuts"],
        ["存储", "storage"],
        ["AI 提示词", "prompts"],
        ["语义检索", "semantic"],
        ["知识库 / Obsidian", "obsidian"],
        ["关于", "about"],
      ]) {
        const category = settingsCategory(page, label);
        if (!(await category.isVisible())) {
          const back = page.getByRole("button", { name: "返回", exact: true }).first();
          if (await back.isVisible()) await back.click();
        }
        if (!(await category.count())) continue;
        await category.click();
        await shot(suffix);
      }
    },
  },
  {
    // 设置 → 学习 → 播放：手机上多一行「后台播放」（默认关；电脑上不出）。
    name: "settings-playback",
    devices: ["phone", "tablet"],
    run: async ({ page, shot }) => {
      await nav(page, "设置", "设置");
      await settingsCategory(page, "学习").click();
      const row = page.getByRole("switch", { name: "后台播放" });
      await row.scrollIntoViewIfNeeded();
      await shot();
    },
  },
  {
    // 设置 → 大模型：WorkBuddy 积分（非官方）。列表那一行挂「非官方」小签；展开后已登录时是账号、
    // 积分、签到三行（风险说明只在登录前写）；「用量」的余额里按积分写、不配货币。
    name: "settings-workbuddy",
    devices: ALL,
    run: async ({ page, shot }) => {
      await page.evaluate(() => localStorage.setItem("__shot-workbuddy", "1"));
      await nav(page, "设置", "设置");
      await page
        .getByRole("navigation", { name: "设置分类" })
        .getByRole("button", { name: "大模型", exact: true })
        .click();
      const row = page.locator("button[aria-expanded]", { hasText: "WorkBuddy 积分" });
      await row.click();
      const logout = page.getByRole("button", { name: "退出登录" });
      await logout.waitFor();
      await logout.scrollIntoViewIfNeeded();
      await shot();
      const balance = page.getByText("WorkBuddy", { exact: true });
      if (await balance.count()) {
        await balance.first().scrollIntoViewIfNeeded();
        await shot("balance");
      }
      await page.evaluate(() => localStorage.removeItem("__shot-workbuddy"));
    },
  },
  {
    // 设置 → 大模型：ChatGPT 套餐（官方的「使用 ChatGPT 登录」）没登录时一个登录按钮，登录后账号、后台任务开关、用量三行。
    name: "settings-chatgpt",
    devices: ALL,
    run: async ({ page, shot }) => {
      await page.evaluate(() => {
        localStorage.setItem("__shot-chatgpt", "1");
        localStorage.setItem("__shot-chatgpt-out", "1");
      });
      await nav(page, "设置", "设置");
      await page
        .getByRole("navigation", { name: "设置分类" })
        .getByRole("button", { name: "大模型", exact: true })
        .click();
      const row = page.locator("button[aria-expanded]", { hasText: "ChatGPT 套餐" });
      await row.click();
      const login = page.getByRole("button", { name: "使用 ChatGPT 登录" });
      await login.waitFor();
      await login.scrollIntoViewIfNeeded();
      await shot("signed-out");
      await page.evaluate(() => localStorage.removeItem("__shot-chatgpt-out"));
      await row.click();
      await row.click();
      const usage = page.getByRole("button", { name: "管理用量" });
      await usage.waitFor();
      await usage.scrollIntoViewIfNeeded();
      await shot();
      await page.evaluate(() => localStorage.removeItem("__shot-chatgpt"));
    },
  },
  {
    // 设置 → 大模型：Hugging Face 登录了（账号 + PRO、用量两行，不再填 Access Token），
    // OpenRouter 在 Key 上面一行「用 OpenRouter 登录」。
    name: "settings-hf-openrouter",
    devices: ALL,
    run: async ({ page, shot }) => {
      await page.evaluate(() => localStorage.setItem("__shot-hf", "1"));
      await nav(page, "设置", "设置");
      await page
        .getByRole("navigation", { name: "设置分类" })
        .getByRole("button", { name: "大模型", exact: true })
        .click();
      await page.locator("button[aria-expanded]", { hasText: "Hugging Face" }).click();
      const usage = page.getByRole("button", { name: "账单与额度" });
      await usage.waitFor();
      await usage.scrollIntoViewIfNeeded();
      await shot("huggingface");
      await page.locator("button[aria-expanded]", { hasText: "OpenRouter" }).click();
      const login = page.getByRole("button", { name: "用 OpenRouter 登录" });
      await login.waitFor();
      await login.scrollIntoViewIfNeeded();
      await shot("openrouter");
      await page.evaluate(() => localStorage.removeItem("__shot-hf"));
    },
  },
  {
    // 设置 → 大模型：Qoder 还没登录（风险说明、勾了才给登录、地区和 PAT 两行），Trae 导入过（账号、登录态两行）。
    name: "settings-qoder-trae",
    devices: ALL,
    run: async ({ page, shot }) => {
      await page.evaluate(() => localStorage.setItem("__shot-qoder", "1"));
      await nav(page, "设置", "设置");
      await page
        .getByRole("navigation", { name: "设置分类" })
        .getByRole("button", { name: "大模型", exact: true })
        .click();
      await page.locator("button[aria-expanded]", { hasText: "Qoder 积分" }).click();
      const pat = page.getByLabel("PAT", { exact: true });
      await pat.waitFor();
      await pat.scrollIntoViewIfNeeded();
      await shot("qoder");
      await page.locator("button[aria-expanded]", { hasText: "Trae 积分" }).click();
      const logout = page.getByRole("button", { name: "退出" });
      await logout.waitFor();
      await logout.scrollIntoViewIfNeeded();
      await shot("trae");
      await page.evaluate(() => localStorage.removeItem("__shot-qoder"));
    },
  },
  {
    // 设置 → 大模型：本机小模型一行（选的轻档还没下载，挂「还没下载」）；展开是档位 / 模型文件 / 速度，
    // 没有 Key、地址和「测试」。换到下好了的标准档，露出测速结果。
    name: "settings-local-llm",
    devices: ALL,
    run: async ({ page, shot }) => {
      await page.evaluate(() => localStorage.setItem("__shot-local", "1"));
      await nav(page, "设置", "设置");
      await page
        .getByRole("navigation", { name: "设置分类" })
        .getByRole("button", { name: "大模型", exact: true })
        .click();
      const row = page.locator("button[aria-expanded]", { hasText: "本机小模型" });
      await row.getByText("还没下载").waitFor();
      await shot();
      await row.click();
      const download = page.getByRole("button", { name: /^下载 / });
      await download.waitFor();
      await download.scrollIntoViewIfNeeded();
      await shot("download");
      await page.getByLabel("档位", { exact: true }).selectOption("local:qwen3.5-4b");
      const test = page.getByRole("button", { name: "测速" });
      await test.waitFor();
      await test.scrollIntoViewIfNeeded();
      await shot("speed");
      await page.evaluate(() => localStorage.removeItem("__shot-local"));
    },
  },
  {
    // 设置 → 大模型：默认模型换成在线的，列表下面问一次要不要把本机小模型写的重写一遍；重写中、写好了。
    name: "settings-local-rewrite",
    devices: ALL,
    run: async ({ page, shot }) => {
      await page.evaluate(() => localStorage.setItem("__shot-rewrite", "1"));
      await nav(page, "设置", "设置");
      await page
        .getByRole("navigation", { name: "设置分类" })
        .getByRole("button", { name: "大模型", exact: true })
        .click();
      const rewrite = page.getByRole("button", { name: "重写", exact: true });
      await rewrite.waitFor();
      await rewrite.scrollIntoViewIfNeeded();
      await shot();
      await rewrite.click();
      await page.getByText("正在重写 5 / 12 讲").waitFor();
      await shot("running");
      await page.getByText("重写好了 12 讲").waitFor();
      await shot("done");
      await page.evaluate(() => localStorage.removeItem("__shot-rewrite"));
    },
  },
  {
    // 设置 → 大模型：一份一行的列表，点开在原地编辑（连接设置收着），「添加模型」是一格格的服务商。
    name: "settings-llm",
    devices: ALL,
    run: async ({ page, shot }) => {
      await nav(page, "设置", "设置");
      await page
        .getByRole("navigation", { name: "设置分类" })
        .getByRole("button", { name: "大模型", exact: true })
        .click();
      const row = page.getByRole("button", { name: /deepseek-flash/ });
      await row.waitFor();
      await shot();
      await row.click();
      await page.getByRole("button", { name: "连接设置" }).waitFor();
      await shot("edit");
      await page.getByRole("button", { name: "连接设置" }).click();
      await page.getByRole("textbox", { name: "Base URL" }).scrollIntoViewIfNeeded();
      await shot("connection");
      await row.click();
      await page.getByRole("button", { name: "添加模型" }).click();
      await page.getByRole("dialog").waitFor();
      await page.waitForTimeout(300);
      await shot("add");
      await page.getByRole("dialog").getByLabel("搜索").fill("https://llm.example.com/v1");
      await shot("add-url");
    },
  },
  {
    // 设置 → 学习 → 复习排期：训练过的记忆参数（误差变化、恢复默认）。
    name: "settings-review",
    devices: ALL,
    run: async ({ page, shot }) => {
      await nav(page, "设置", "设置");
      // 底栏也有「学习」：只在设置的分类导航里找。
      await page
        .getByRole("navigation", { name: "设置分类" })
        .getByRole("button", { name: "学习", exact: true })
        .click();
      const row = page.getByText("记忆参数", { exact: true });
      await row.waitFor();
      await row.scrollIntoViewIfNeeded();
      await shot();
    },
  },
  {
    // 设置 → 学习 → 记笔记：「记一笔」和截图说明的模板，下面按示例写出效果。
    name: "settings-note-stamp",
    devices: ALL,
    run: async ({ page, shot }) => {
      await nav(page, "设置", "设置");
      await page
        .getByRole("navigation", { name: "设置分类" })
        .getByRole("button", { name: "学习", exact: true })
        .click();
      const input = page.getByLabel("「记一笔」写成");
      await input.waitFor();
      await input.scrollIntoViewIfNeeded();
      await input.fill("{{time}} 〔{{chapter}}〕");
      await input.blur();
      await page.getByText("{{sentence}}").scrollIntoViewIfNeeded();
      await shot();
    },
  },
  {
    // 设置 → 课件 / OCR：本地 OCR 下面一行「公式页交给大模型重认」，状态写着用哪个模型。
    name: "settings-ocr",
    devices: ALL,
    run: async ({ page, shot }) => {
      await nav(page, "设置", "设置");
      await page
        .getByRole("navigation", { name: "设置分类" })
        .getByRole("button", { name: /课件/ })
        .click();
      const row = page.getByText("公式页交给大模型重认", { exact: true });
      await row.waitFor();
      await row.scrollIntoViewIfNeeded();
      await shot();
      // 换成本机的识字模型：多出一行下载；云端引擎多几行 Key。
      for (const engine of ["paddle", "aliyun"]) {
        if (!(await page.locator(`#ocr-backend option[value="${engine}"]`).count())) continue;
        await page.locator("#ocr-backend").selectOption(engine);
        await page.waitForTimeout(300);
        await shot(engine);
      }
    },
  },
  {
    // 主界面的「同步」：上次多久、正在同步、同步好了；连不上时写原因。桌面再拍一遍收起的侧栏。
    name: "sync-button",
    devices: ALL,
    run: async ({ page, shot }) => {
      const button = page.locator("button[data-sync]");
      await button.waitFor();
      await shot();
      await button.click();
      await page.locator('button[data-sync="running"]').waitFor();
      await shot("running");
      await page.locator('button[data-sync="done"]').waitFor();
      await shot("done");
      await page.locator('button[data-sync="idle"]').waitFor();
      await page.evaluate(() => localStorage.setItem("__shot-sync", "fail"));
      await button.click();
      await page.locator('button[data-sync="failed"]').waitFor();
      await page.getByRole("button", { name: "去同步设置" }).waitFor();
      await shot("failed");
      if (!(await sidebarShell(page))) return;
      await page.getByRole("button", { name: "关闭", exact: true }).click();
      await page.getByRole("button", { name: "折叠侧栏" }).click();
      await button.click();
      await page.getByRole("button", { name: "去同步设置" }).waitFor();
      await shot("rail-failed");
    },
  },
  {
    // 设置 → 多设备同步：连接、同步状态、视频上传进度、局域网直连播放、设备列表（带「移除」）。
    name: "settings-sync",
    devices: ALL,
    run: async ({ page, shot }) => {
      await nav(page, "设置", "设置");
      await page.getByRole("button", { name: "多设备同步" }).first().click();
      await page.getByText("局域网直连播放").first().waitFor();
      await shot();
      await page.getByRole("switch", { name: "同步大模型配置" }).scrollIntoViewIfNeeded();
      await shot("llm");
      // 滚到底看设备列表。
      await page.evaluate(() => {
        for (const el of document.querySelectorAll("*")) {
          if (el.scrollHeight > el.clientHeight + 4 && getComputedStyle(el).overflowY !== "visible") el.scrollTop = el.scrollHeight;
        }
      });
      await shot("bottom");
    },
  },
  {
    // 设置 → 多设备同步 → OpenList：测试时发现没放进任何网盘，列出来选；选了百度网盘，再测就连上。
    name: "settings-sync-openlist",
    devices: ALL,
    run: async ({ page, shot }) => {
      await page.evaluate(() => localStorage.setItem("__shot-openlist", "1"));
      await nav(page, "设置", "设置");
      await page.getByRole("button", { name: "多设备同步" }).first().click();
      const test = page.getByRole("button", { name: "测试连接" });
      await test.click();
      const drives = page.getByRole("radiogroup", { name: "存到哪个网盘" });
      await drives.waitFor();
      await test.scrollIntoViewIfNeeded();
      await shot();
      await drives.getByText("百度网盘", { exact: true }).click();
      await test.click();
      await page.getByText("已连上").waitFor();
      await shot("picked");
    },
  },
  {
    // 设置 → 网络：自定义代理（地址、存过的密码、国内站点直连、另外直连的地址），再点「试一下」看四行结果。
    name: "settings-network",
    devices: ALL,
    run: async ({ page, shot }) => {
      await nav(page, "设置", "设置");
      await page.getByRole("button", { name: "网络" }).first().click();
      await page.getByRole("textbox", { name: "代理地址" }).waitFor();
      await shot();
      const test = page.getByRole("button", { name: "试一下" });
      await test.scrollIntoViewIfNeeded();
      await test.click();
      const results = page.getByRole("list", { name: "试连结果" });
      await results.waitFor();
      await results.scrollIntoViewIfNeeded();
      await shot("tested");
    },
  },
  {
    // 助手记忆：设置 → AI 助手 → 助手记忆，五条记忆（助手提议的、自己写的、只用在一门课上的、
    // 写了到哪天为止的、已经过期的），再改那条有期限的课程记忆（「用在」选着那门课）。
    name: "settings-memory",
    devices: ALL,
    run: async ({ page, shot }) => {
      await nav(page, "设置", "设置");
      await page
        .getByRole("navigation", { name: "设置分类" })
        .getByRole("button", { name: "AI 助手", exact: true })
        .click();
      const heading = page.getByRole("heading", { name: "助手记忆" });
      await heading.waitFor();
      await heading.scrollIntoViewIfNeeded();
      await shot();
      await page.getByRole("button", { name: /^修改记忆「期末只考/ }).click();
      await page.getByRole("button", { name: "保存", exact: true }).scrollIntoViewIfNeeded();
      await shot("edit");
    },
  },
  {
    // 设置 → 多设备同步 → 端到端加密：还没开时「设置同步密码」对话框（两遍密码 + 开了不能关的提醒）。
    name: "settings-sync-e2ee",
    devices: ALL,
    run: async ({ page, shot }) => {
      await page.evaluate(() => localStorage.setItem("__shot-e2ee", "off"));
      await nav(page, "设置", "设置");
      await page.getByRole("button", { name: "多设备同步" }).first().click();
      const row = page.getByText("加密网盘上的同步数据", { exact: true });
      await row.waitFor();
      await row.scrollIntoViewIfNeeded();
      await shot();
      await page.getByRole("button", { name: "设置同步密码…" }).click();
      await page.getByLabel("同步密码", { exact: true }).fill("short");
      await page.getByText("至少 8 个字").waitFor();
      await shot("enable");
    },
  },
  {
    // 别的设备开了加密：这台设备停在「输入同步密码」。
    name: "settings-sync-e2ee-locked",
    devices: ALL,
    run: async ({ page, shot }) => {
      await page.evaluate(() => localStorage.setItem("__shot-e2ee", "locked"));
      await nav(page, "设置", "设置");
      await page.getByRole("button", { name: "多设备同步" }).first().click();
      const row = page.getByText("加密网盘上的同步数据", { exact: true });
      await row.waitFor();
      await row.scrollIntoViewIfNeeded();
      await shot();
      await page.getByRole("button", { name: "输入同步密码…" }).click();
      await page.getByRole("dialog").waitFor();
      await shot("unlock");
    },
  },
  {
    // 从超星 / 学习通导入：登录（账号密码 / 粘贴 Cookie）→ 课程列表 → 按章勾选视频。
    name: "chaoxing-import",
    // 手机 / 平板上没有网络视频下载（同 B 站），菜单里没有这一项。
    devices: ["desktop"],
    run: async ({ page, shot }) => {
      await page.evaluate(() => localStorage.setItem("__shot-chaoxing-login", "1"));
      await openCourse(page);
      await page.getByRole("button", { name: "导入" }).first().click();
      await page.getByRole("menuitem", { name: /从超星/ }).click();
      const dialog = page.getByRole("dialog");
      await dialog.getByLabel("手机号 / 学号").waitFor();
      await shot("login");
      await dialog.getByRole("tab", { name: "粘贴 Cookie" }).click();
      await shot("cookie");
      await page.keyboard.press("Escape");
      await page.evaluate(() => localStorage.removeItem("__shot-chaoxing-login"));
      await page.getByRole("button", { name: "导入" }).first().click();
      await page.getByRole("menuitem", { name: /从超星/ }).click();
      await dialog.getByRole("button", { name: /机器学习/ }).click();
      await dialog.getByRole("checkbox", { name: "第一章 绪论" }).waitFor();
      await shot("videos");
    },
  },
  {
    // 从网盘导入：根目录 → 课程文件夹（全选）→ 添加网盘（OpenList 教程展开）→ 夸克（贴 Cookie）。
    name: "webdav-import",
    devices: ALL,
    run: async ({ page, shot }) => {
      await page.evaluate(() => localStorage.setItem("__shot-drive-dup", "1"));
      await openCourse(page);
      await page.getByRole("button", { name: "导入" }).first().click();
      await page.getByRole("menuitem", { name: /从网盘导入/ }).click();
      const dialog = page.getByRole("dialog");
      await dialog.getByRole("button", { name: /百度网盘/ }).waitFor();
      await shot();
      await dialog.getByRole("button", { name: /百度网盘/ }).click();
      await dialog.getByRole("button", { name: /2027 申论系统班/ }).click();
      await dialog.getByText(/全选这里的/).click();
      await shot("folder");
      await dialog.getByRole("button", { name: "添加网盘" }).click();
      await shot("add");
      await dialog.getByText(/怎么用 OpenList/).click();
      await shot("guide");
      await dialog.getByRole("radio", { name: /夸克网盘/ }).click();
      await shot("quark");
      await page.evaluate(() => localStorage.removeItem("__shot-drive-dup"));
    },
  },
  {
    // 视频文件不在这台设备上：从网盘下载 / 在局域网里找电脑。
    name: "remote-media",
    devices: ALL,
    run: async ({ page, shot }) => {
      await page.evaluate(() => localStorage.setItem("__shot-remote", "1"));
      await page.reload({ waitUntil: "networkidle" });
      await openCourse(page);
      await page.getByRole("button", { name: VIDEO }).first().click();
      await page.getByText("视频文件不在这台设备上").waitFor({ timeout: 5000 });
      await page.getByRole("button", { name: /从网盘下载/ }).waitFor();
      await shot();
      await page.evaluate(() => localStorage.removeItem("__shot-remote"));
    },
  },
  {
    // 网盘「在线看」：播放器上方的「下载到本机」。
    name: "drive-stream",
    devices: ALL,
    run: async ({ page, shot }) => {
      await page.evaluate(() => localStorage.setItem("__shot-drive", "1"));
      await page.reload({ waitUntil: "networkidle" });
      await openVideo(page);
      await page.getByRole("button", { name: "下载到本机" }).waitFor();
      await shot();
      await page.evaluate(() => localStorage.removeItem("__shot-drive"));
      // 从局域网里那台电脑在播：同一条提示。
      await page.evaluate(() => localStorage.setItem("__shot-lan", "1"));
      await page.reload({ waitUntil: "networkidle" });
      await openVideo(page);
      await page.getByRole("button", { name: /下载到本机|存到本机/ }).waitFor();
      await shot("lan");
      // 传不过来了：画面上写原因，给「重新连接」。
      await page.evaluate(() => localStorage.setItem("__shot-stream-problem", "连不上 192.168.1.20:8765（连接被拒绝）"));
      await page.evaluate(() => {
        const video = document.querySelector(".ca-stage video");
        video.src = "/__shot-no-such-video.mp4";
        video.load();
      });
      await page.getByRole("button", { name: /重新连接/ }).waitFor();
      await shot("stalled");
      await page.evaluate(() => localStorage.removeItem("__shot-stream-problem"));
      await page.evaluate(() => localStorage.removeItem("__shot-lan"));
    },
  },
  {
    name: "dashboard",
    devices: ALL,
    run: async ({ page, shot }) => {
      await nav(page, "学习面板", "学习");
      await shot();
      // 「把握和实际」：练习里标的三档把握各答对几成。
      const calibration = page.getByRole("heading", { name: "把握和实际" });
      if (await calibration.count()) {
        await calibration.scrollIntoViewIfNeeded();
        await shot("calibration");
      }
      // 热力图在页面下方：滚过去再拍一张（触屏上格子放大，看排得下几周）。
      const heatmap = page.getByRole("group", { name: /学习热力图|热力图/ }).first();
      if (await heatmap.count()) {
        await heatmap.scrollIntoViewIfNeeded();
        await shot("heatmap");
      }
      // 学习面板一屏放不下：往下逐屏截，看完整页。
      await scrollShots(page, shot);
    },
  },
  {
    // 加一场考试的表单。
    name: "exam-form",
    devices: ["desktop", "phone"],
    run: async ({ page, shot }) => {
      await nav(page, "学习面板", "学习");
      await page.getByRole("button", { name: /添加考试|加一场|设置考试/ }).first().click();
      await page.getByRole("dialog").waitFor();
      await shot();
    },
  },
  {
    // 考试倒数「导出到日历」：两项开关（考试日和复习安排、每天要复习的卡），底下写会加进几条。
    name: "calendar-export",
    devices: ALL,
    run: async ({ page, shot }) => {
      await nav(page, "学习面板", "学习");
      await page.getByRole("button", { name: "导出到日历" }).click();
      await page.getByRole("dialog").waitFor();
      await page.getByText(/会加进/).waitFor();
      await shot();
      // 手机上是系统分享面板（拍不到）；桌面上选好位置后对话框里写导出到哪了。
      if (await page.evaluate(() => /Android|iPhone|iPad|iPod/i.test(navigator.userAgent))) return;
      await page.evaluate(() => localStorage.setItem("__shot-save", "/Users/me/Desktop/CoursePilot 学习日程.ics"));
      await page.getByRole("dialog").getByRole("button", { name: "导出" }).click();
      await page.getByText(/已导出/).waitFor();
      await shot("done");
    },
  },
  {
    name: "review",
    devices: ALL,
    run: async ({ page, shot }) => {
      await nav(page, "学习面板", "学习");
      await page.getByRole("button", { name: "开始复习" }).first().click();
      await shot();
      await page.getByRole("button", { name: /显示答案/ }).first().click();
      await page.waitForTimeout(600);
      await shot("answer");
      await page.getByRole("button", { name: "记忆曲线" }).click();
      await page.locator(".ca-curve svg").waitFor();
      await shot("curve");
    },
  },
  {
    // 评完分先批改：良好盖章、重来用红笔圈住答案（停 0.38 秒再甩走，这里在中途拍）。
    name: "review-mark",
    devices: ["desktop", "phone"],
    run: async ({ page, shot }) => {
      // 批改只停 0.38 秒：拍照时把这一段停顿拉长，拍完再放行。
      const hold = () =>
        page.evaluate(() => {
          const original = window.setTimeout;
          window.__releaseMark = [];
          window.setTimeout = (fn, ms, ...args) =>
            ms === 380 ? (window.__releaseMark.push(fn), 0) : original(fn, ms, ...args);
          window.__restoreTimeout = () => {
            window.setTimeout = original;
            window.__releaseMark.forEach((fn) => fn());
          };
        });
      const release = () => page.evaluate(() => window.__restoreTimeout());
      await nav(page, "学习面板", "学习");
      await page.getByRole("button", { name: "开始复习" }).first().click();
      await page.getByRole("button", { name: /显示答案/ }).first().click();
      await page.waitForTimeout(600);
      await hold();
      await page.locator(".ca-grade[data-grade='3']").click();
      await page.locator(".ca-grade-stamp").waitFor();
      await page.waitForTimeout(300);
      await shot("stamp");
      await release();
      await page.getByRole("button", { name: /显示答案/ }).first().click();
      await page.waitForTimeout(600);
      await hold();
      await page.locator(".ca-grade[data-grade='1']").click();
      await page.locator(".ca-red-circle").waitFor();
      await page.waitForTimeout(400);
      await shot("circle");
      await release();
    },
  },
  {
    // 错题变式：连对三次的错题接着做一道同类题——正在出题、出好、做对盖「赢回来了」、没做对留下。
    name: "mistake-variant",
    devices: ALL,
    run: async ({ page, shot }) => {
      const open = async () => {
        await page.reload({ waitUntil: "networkidle" });
        await page.evaluate(() => {
          window.__variantMakingMs = 4000;
        });
        await nav(page, "学习面板", "学习");
        await page.getByRole("button", { name: "开始复习" }).first().click();
        await page.getByRole("button", { name: /显示答案/ }).first().click();
        await page.waitForTimeout(600);
        await page.locator(".ca-grade[data-grade='3']").click();
      };
      await open();
      await page.getByText("正在出一道变式题").waitFor();
      await page.waitForTimeout(300);
      await shot("making");
      await page.getByText("换了数字，同一个道理").waitFor();
      await page.waitForTimeout(400);
      await shot();
      await page.getByRole("button", { name: /来回跳/ }).click();
      await page.locator(".ca-grade-stamp").waitFor();
      await page.waitForTimeout(500);
      await shot("won");
      await open();
      await page.getByRole("button", { name: /停在/ }).click();
      await page.getByText("变式没做对，这道错题再留一阵。").waitFor();
      await page.waitForTimeout(500);
      await shot("kept");
      // 错题本里自己要一道：简答题，写完交给模型判。
      await page.reload({ waitUntil: "networkidle" });
      await nav(page, "学习面板", "学习");
      const ask = page.getByRole("button", { name: "来一道变式" });
      await page.getByRole("button", { name: /翻到下一张/ }).click();
      await page.waitForTimeout(500);
      await ask.scrollIntoViewIfNeeded();
      await page.waitForTimeout(300);
      await shot("deck");
      await ask.click();
      await page.getByText("换了个情境").waitFor();
      await page.waitForTimeout(400);
      await shot("asked");
      await page.getByRole("dialog").getByRole("textbox").fill("每步更便宜，同样的时间走的步数多；噪声还能帮它跳出鞍点。");
      await page.getByRole("button", { name: "提交批改" }).click();
      await page.locator(".ca-grade-stamp").waitFor();
      await page.waitForTimeout(600);
      await shot("asked-right");
    },
  },
  {
    // 卡片盒样式：底下一只按到期分五格的索引卡盒；评完分卡片飞进对应的格子。
    name: "review-box",
    devices: ALL,
    run: async ({ page, shot }) => {
      await page.evaluate(() => localStorage.setItem("course-ai-review-style", "box"));
      await page.reload({ waitUntil: "networkidle" });
      await nav(page, "学习面板", "学习");
      await page.getByRole("button", { name: "开始复习" }).first().click();
      await page.locator(".ca-cardbox").waitFor();
      await shot();
      await page.getByRole("button", { name: /显示答案/ }).first().click();
      await page.waitForTimeout(600);
      await shot("answer");
      await page.locator(".ca-grade[data-grade='3']").click();
      await page.waitForTimeout(120);
      await shot("filing");
    },
  },
  {
    // 复习卡「回看出处」跳到视频，再从视频返回：应回到学习面板、接着复习。
    name: "review-source",
    devices: ["desktop"],
    run: async ({ page, shot }) => {
      await nav(page, "学习面板", "学习");
      await page.getByRole("button", { name: "开始复习" }).first().click();
      await page.getByRole("button", { name: /显示答案/ }).first().click();
      await page.getByRole("button", { name: "回看出处" }).click();
      await page.locator(".wb-title").waitFor();
      await shot("video");
      await page.getByRole("button", { name: /返回/ }).first().click();
      await page.locator(".ca-review-card").waitFor();
      await shot("back");
    },
  },
  {
    name: "subscriptions",
    devices: ALL,
    run: async ({ page, shot }) => {
      // 窄屏进了课程就离开了课程列表；直接在「课程」Tab 的列表上打开菜单。
      if (await sidebarShell(page)) await openCourse(page);
      await page.getByRole("button", { name: "课程操作" }).first().click();
      await page.getByRole("menuitem", { name: /订阅更新/ }).click();
      await shot();
    },
  },
  {
    name: "player",
    devices: ALL,
    run: async ({ page, shot }) => {
      await captionPrefs(page, "bilingual", "en");
      await openVideo(page);
      await page.waitForTimeout(800);
      await shot();
      // 鼠标移到画面底部的控制条区域唤出控制条（平时自动隐藏；画面中央有字幕层挡着）。
      const stage = await page.locator(".ca-stage").first().boundingBox();
      if (stage) {
        await page.mouse.move(stage.x + stage.width / 2, stage.y + stage.height - 12);
        await shot("controls");
      }
      const bar = page.getByRole("slider", { name: "播放进度" }).first();
      if (await bar.isVisible().catch(() => false)) {
        const box = await bar.boundingBox();
        if (box) await page.mouse.move(box.x + box.width * 0.72, box.y + box.height / 2);
        else await bar.hover();
        await page.waitForTimeout(200);
        await shot("progress-hover");
      }
      // 播放设置：智能倍速 / 跳停顿 / 去黑边开关与字幕样式（窄播放器里还有倍速与弹幕）。
      const settings = page.getByRole("button", { name: "播放设置" });
      if (await settings.isVisible().catch(() => false)) {
        await settings.click();
        await page.waitForTimeout(250);
        await shot("settings");
      }
    },
  },
  {
    name: "translation",
    devices: ALL,
    run: async ({ page, shot }) => {
      await captionPrefs(page, "bilingual", "en");
      await openVideo(page);
      await page.getByRole("tab", { name: /文稿/ }).click();
      await shot();
    },
  },
  {
    name: "note-history",
    devices: ALL,
    run: async ({ page, shot }) => {
      await openVideo(page);
      await openNotes(page);
      await page.getByRole("button", { name: "历史版本" }).filter({ visible: true }).first().click();
      await page.getByRole("dialog", { name: "笔记历史" }).waitFor();
      await shot();
    },
  },
  {
    name: "share",
    devices: ALL,
    run: async ({ page, shot, out, device, theme }) => {
      const prefix = `${device}-${theme}-share`;
      let saved = 0;
      // 每拍完一张就落盘：后面要刷新页面去仪表盘，mock 重新注入会清空截获列表。
      const collect = async (name) => {
        // 等分享图真正交给「后端」再落盘（画图有快有慢，固定等 1.5 秒偶尔会漏一张）。
        await page
          .waitForFunction(() => (window.__shareImages?.length ?? 0) > 0, null, { timeout: 8000 })
          .catch(() => {});
        saved += await dumpShareImages(page, out, `${prefix}-card-${name}`);
      };
      await openVideo(page);
      await openNotes(page);
      await page.getByRole("button", { name: "导出" }).filter({ visible: true }).first().click();
      await shot("notes-menu");
      await page.getByRole("menuitem", { name: /分享长图/ }).click();
      await collect("notes");
      await page.getByRole("tab", { name: /更多/ }).click();
      await page.getByRole("button", { name: /脑图/ }).first().click();
      await page.waitForTimeout(800);
      await shot("mindmap");
      await page.getByRole("button", { name: "导出" }).filter({ visible: true }).first().click();
      await page.getByRole("menuitem", { name: /分享图片/ }).click();
      await collect("mindmap");
      await page.goto(page.url(), { waitUntil: "networkidle" });
      await nav(page, "学习面板", "学习");
      await page.getByRole("button", { name: /周报图/ }).first().click();
      await collect("weekly");
      if (saved < 3) throw new Error(`分享图只截获到 ${saved} 张（应为 3）`);
    },
  },
  {
    name: "trash",
    devices: ALL,
    run: async ({ page, shot }) => {
      await nav(page, "回收站", "回收站");
      await shot();
    },
  },
  {
    // 界面密度「紧凑」：课程库、课程页、工作台各拍一张，和默认档对比看有没有挤压换行。
    name: "density-compact",
    run: async ({ page, shot }) => {
      await page.evaluate(() => localStorage.setItem("course-ai-density", "compact"));
      await page.reload({ waitUntil: "networkidle" });
      await shot("home");
      await openCourse(page);
      await shot("course");
      await page.getByRole("button", { name: VIDEO }).first().click();
      await shot("workbench");
    },
  },
  {
    // 课程库 ⇄ 工作台的共享元素过渡：把动画放慢到 3 秒，在中途各拍一帧（不停动画）。
    name: "vt-nav",
    run: async ({ page, device, theme, out }) => {
      await page.addStyleTag({
        content: `::view-transition-group(*),
          ::view-transition-old(*),
          ::view-transition-new(*) { animation-duration: 3s !important; }`,
      });
      await openCourse(page);
      await page.waitForTimeout(800);
      const raw = async (suffix) =>
        page.screenshot({ path: resolve(out, `${device}-${theme}-vt-nav-${suffix}.png`) });
      await page.getByRole("button", { name: VIDEO }).first().click();
      await page.waitForTimeout(900);
      await raw("open-mid");
      await page.waitForTimeout(2600);
      await raw("open-end");
      const back = page.getByRole("button", { name: "返回课程库" }).first();
      await back.click();
      await page.waitForTimeout(1200);
      await raw("close-mid");
      await page.waitForTimeout(2600);
      await raw("close-end");
    },
  },
  {
    // 后台任务：在工作台点「重新生成」摘要（mock 永不返回），回课程库看入口与列表。
    name: "bg-tasks",
    devices: ALL,
    run: async ({ page, shot }) => {
      await page.evaluate(() => localStorage.setItem("__shot-slow-ai", "1"));
      await page.reload({ waitUntil: "networkidle" });
      await openVideo(page);
      await page.getByRole("button", { name: "重新生成" }).first().click();
      await shot("workbench");
      await nav(page, "返回课程库", "返回");
      await shot("library");
      await page.getByRole("button", { name: /后台任务|个任务进行中/ }).first().click();
      await shot("list");
      // 跑完了的提示：一条写好了，一条没写成。
      await page.evaluate(() => {
        localStorage.removeItem("__shot-slow-ai");
        localStorage.setItem("__shot-ai-ms", "4000");
      });
      await page.reload({ waitUntil: "networkidle" });
      await openVideo(page);
      await page.getByRole("button", { name: "重新生成" }).first().click();
      await page.evaluate(() => localStorage.setItem("__shot-ai-ms", "-3000"));
      await page.getByRole("button", { name: "重新生成" }).last().click();
      await nav(page, "返回课程库", "返回");
      await page.locator(".ca-task-notice").nth(1).waitFor({ timeout: 6000 });
      await shot("notice");
      await page.evaluate(() => localStorage.removeItem("__shot-ai-ms"));
    },
  },
  {
    // 引导模式：开开关 → 提问 → 回答画成进度 / 选项 / 提示 → 点选项 → 收尾总结。
    name: "guided",
    devices: ALL,
    run: async ({ page, shot }) => {
      await page.evaluate(() => localStorage.setItem("__shot-guided", "1"));
      await page.reload({ waitUntil: "networkidle" });
      await openVideo(page);
      await nav(page, "切换 AI 助手", "打开 AI 助手");
      await page.getByRole("button", { name: /^引导$/ }).first().click();
      await page.getByLabel("对 AI 助手说").fill("学习率太大会怎样？");
      await page.getByLabel("发送").click();
      await page.getByText("第 1 / 3 步").waitFor({ timeout: 4000 });
      await page.getByRole("button", { name: "给我个提示" }).click();
      await shot("step");
      await page.getByRole("button", { name: "迈得很远" }).click();
      await page.getByText("你自己推出了").waitFor({ timeout: 4000 });
      await shot("done");
    },
  },
  {
    // 拍题找讲解：课程页「找讲解」→ 手打题目 → 结果 → 依次播放 → 工作台顶部的队列条。
    name: "find-explanation",
    devices: ALL,
    run: async ({ page, shot }) => {
      await openCourse(page);
      await page.getByRole("button", { name: "找讲解" }).first().click();
      await shot("pick");
      // 选了图先框出题目那一块。图用画布现画一张，不进仓库。
      const picture = await page.evaluate(() => {
        const canvas = Object.assign(document.createElement("canvas"), { width: 900, height: 1200 });
        const g = canvas.getContext("2d");
        g.fillStyle = "#fbfaf5";
        g.fillRect(0, 0, 900, 1200);
        g.fillStyle = "#222";
        g.font = "30px serif";
        ["5. 设损失函数 L(w)=(w-3)²，学习率 η=1.2，", "   从 w=0 开始做梯度下降，参数会怎样变化？", "", "6. 写出小批量梯度下降的更新式，", "   并说明批量大小的影响。"].forEach((line, i) =>
          g.fillText(line, 70, 220 + i * 70),
        );
        return canvas.toDataURL("image/png").split(",")[1];
      });
      await page.getByTestId("find-image-input").setInputFiles({
        name: "question.png", mimeType: "image/png", buffer: Buffer.from(picture, "base64"),
      });
      await page.waitForTimeout(500);
      await shot("crop");
      await page.getByRole("dialog").getByRole("button", { name: "上一步" }).click();
      await page.getByRole("button", { name: "没有图？直接输入题目" }).click();
      await page.getByPlaceholder("输入或粘贴题目文字").fill("学习率 η=1.2 时梯度下降会怎样？");
      await page.getByRole("dialog").getByRole("button", { name: "找讲解" }).click();
      await page.getByRole("list", { name: "讲这道题的地方" }).waitFor({ timeout: 4000 });
      await shot("results");
      await page.getByRole("button", { name: /依次播放这/ }).click();
      await page.getByRole("region", { name: "依次播放" }).waitFor({ timeout: 6000 });
      await shot("queue");
    },
  },
  {
    // 精华版：播放设置里切到「跳过」→ 进度条斜纹、文稿水分句变淡。
    name: "highlights",
    // 手机上控制栏要先点画面唤出，设置菜单走另一套；这里只拍桌面与平板。
    devices: ["desktop", "tablet"],
    run: async ({ page, shot }) => {
      await openVideo(page);
      const stage = page.locator("[data-video-player]").first();
      await stage.hover().catch(() => {});
      await page.getByRole("button", { name: "播放设置" }).first().click();
      await page.getByRole("menuitemradio", { name: "跳过" }).click();
      await shot("menu");
      await page.keyboard.press("Escape");
      const tab = page.getByRole("tab", { name: /文稿/ });
      if (await tab.count()) await tab.first().click();
      await stage.hover().catch(() => {});
      await shot("transcript");
    },
  },
  {
    // 费曼复述：章节标题行「费曼复述」选一章 → 打字讲一遍 → 对照结果。
    name: "feynman",
    devices: ALL,
    run: async ({ page, shot }) => {
      await openVideo(page);
      // 章节标题行「费曼复述」→ 选一章。
      await page.getByRole("button", { name: "费曼复述" }).first().click();
      await page.getByRole("dialog").getByRole("button").filter({ hasText: "梯度与最速下降方向" }).first().click();
      await page.getByRole("dialog").filter({ hasText: "讲给我听" }).waitFor({ timeout: 4000 });
      await shot("speak");
      const typeInstead = page.getByRole("button", { name: "不方便出声？打字也行" });
      if (await typeInstead.count()) await typeInstead.click();
      await page
        .getByLabel("你讲的内容")
        .fill("梯度下降就是每一步都沿着负梯度的方向走一小步，走多远由学习率决定。学习率越大收敛越快。");
      await page.getByRole("button", { name: "对照课程看看" }).click();
      await page.getByText(/讲到 2 \/ 3 个要点/).waitFor({ timeout: 4000 });
      await shot("result");
    },
  },
  {
    name: "syllabus",
    devices: ALL,
    run: async ({ page, shot }) => {
      const stage = async (value) => {
        await page.evaluate((next) => localStorage.setItem("__shot-syllabus", next), value);
        await page.reload({ waitUntil: "networkidle" });
        await nav(page, "学习面板", "学习");
      };
      await stage("mapped");
      await page.getByRole("button", { name: "考纲", exact: true }).scrollIntoViewIfNeeded();
      await shot("entry");
      await page.getByRole("button", { name: "考纲", exact: true }).click();
      const map = page.getByRole("dialog");
      await map.getByText("掌握了").first().waitFor();
      await map.getByRole("button", { name: /牛顿法/ }).click();
      await shot();
      await map.getByRole("button", { name: /掌握学习率的选取/ }).click();
      await shot("concepts");
      await map.getByRole("button", { name: /了解动量法/ }).click();
      await shot("mentioned");
      // 对得不对自己改：打别名找知识点 → 存好以后写着是自己改的。
      await map.getByRole("button", { name: "改对应的知识点" }).click();
      const find = map.getByRole("combobox", { name: "找知识点" });
      await find.fill("最速");
      await map.getByRole("option", { name: /梯度下降/ }).waitFor();
      await shot("edit");
      await find.press("Enter");
      await map.getByRole("button", { name: "保存" }).click();
      await map.getByText("对应的知识点是你自己改的。").waitFor();
      await shot("edited");
      await map.getByRole("button", { name: /^课里没讲/ }).click();
      await shot("gap");
      // 在 B 站找一讲来补：结果摆在原处，点「导入」取字幕，建好了写下一步怎么办。
      await map.getByRole("button", { name: /牛顿法/ }).click();
      await map.getByRole("button", { name: "在 B 站找" }).click();
      await map.getByText("牛顿法和拟牛顿法").waitFor();
      await shot("find");
      await map.getByRole("button", { name: "导入「牛顿法和拟牛顿法」" }).click();
      await map.getByText(/^导入了，正在整理/).waitFor();
      await shot("find-imported");
      // 一场考试考两门课：考试倒数写两门课名，表单里一门一行，对照页写明是哪门课的。
      await page.evaluate(() => localStorage.setItem("__shot-two-courses", "1"));
      await stage("mapped");
      await page.getByRole("button", { name: "编辑「AI 专业课考试」" }).scrollIntoViewIfNeeded();
      await shot("two-entry");
      await page.getByRole("button", { name: "编辑「AI 专业课考试」" }).click();
      await page.getByRole("dialog").getByRole("combobox", { name: "第 2 门课" }).waitFor();
      await shot("two-form");
      await page.keyboard.press("Escape");
      await page.getByRole("button", { name: "考纲", exact: true }).click();
      await map.getByRole("button", { name: /理解梯度的概念/ }).click();
      await shot("two");
      await map.getByRole("button", { name: /了解奇异值分解/ }).click();
      await shot("two-mentioned");
      await map.getByRole("button", { name: "改对应的知识点" }).click();
      await map.getByRole("combobox", { name: "找知识点" }).click();
      await map.getByRole("option", { name: /行列式/ }).waitFor();
      await shot("two-edit");
      await page.evaluate(() => localStorage.removeItem("__shot-two-courses"));
      // 还没导入：考试倒数那行写「导入考纲」，边打边拆。
      await stage("none");
      await page.getByRole("button", { name: "导入考纲" }).click();
      // 拍两张照片：认出的字接在一起，提醒对一遍。
      await page.evaluate(() =>
        localStorage.setItem("__shot-ocr", "一、优化方法\n\n1 . 理解梯度的概念，掌握梯度下降法的迭代公式 ."),
      );
      const photo = { name: "考纲.png", mimeType: "image/png", buffer: await page.screenshot() };
      await page.getByTestId("syllabus-file").setInputFiles([photo, photo]);
      await page.getByText("从图里认出来的").waitFor();
      await page.getByText(/认出 \d+ 条/).waitFor();
      await shot("photo");
      await page.evaluate(() => localStorage.removeItem("__shot-ocr"));
      const pdf = await makeShotPdf(page, SYLLABUS_HTML);
      if (pdf.length > 0) {
        await page
          .getByTestId("syllabus-file")
          .setInputFiles({ name: "考试大纲.pdf", mimeType: "application/pdf", buffer: pdf });
      } else {
        await page.getByLabel("考纲原文").fill("一、优化方法\n1. 理解梯度的概念，掌握梯度下降法的迭代公式");
      }
      await page.getByText("认出 9 条").waitFor();
      await shot("import");
      await page.getByRole("button", { name: "存下 9 条" }).click();
      await page.getByRole("button", { name: "开始对照" }).waitFor();
      await shot("fresh");
      await page.getByRole("button", { name: "开始对照" }).click();
      await page.getByText("正在对照 5/9 条").waitFor({ timeout: 4000 });
      await shot("mapping");
    },
  },
  {
    // 讲给同学听：同学开口 → 一来一回 → 复述 → 要关时问一句 → 判分后整场对话带标记。
    name: "feynman-teach",
    devices: ALL,
    run: async ({ page, shot }) => {
      await openVideo(page);
      await page.getByRole("button", { name: "费曼复述" }).first().click();
      await page.getByRole("dialog").getByRole("button").filter({ hasText: "梯度与最速下降方向" }).first().click();
      const dialog = page.getByRole("dialog");
      await dialog.getByRole("button", { name: "讲给同学听" }).click();
      await shot("start");
      await dialog.getByRole("button", { name: "开始讲" }).click();
      const input = dialog.getByLabel("讲给同学的话");
      const tell = async (text, reply) => {
        await input.fill(text);
        await input.press("Enter");
        await dialog.getByText(reply).waitFor({ timeout: 4000 });
      };
      await dialog.getByText("上课走神了").waitFor({ timeout: 4000 });
      await tell("每一步都沿着负梯度的方向走一小步，就是最陡的下坡方向。", "每一步走多远是谁定的");
      await tell("走多远由学习率决定。学习率越大收敛越快。", "不就越快走到谷底吗");
      await input.fill("也不是，太大会冲过头，在谷底两边来回跳。");
      await shot("talk");
      await dialog.getByRole("button", { name: "让同学复述一遍" }).click();
      await dialog.getByText("我听懂的是").waitFor({ timeout: 4000 });
      await page.keyboard.press("Escape");
      await dialog.getByText("这次的对话不会保存").waitFor({ timeout: 4000 });
      await shot("leave");
      await dialog.getByRole("button", { name: "接着讲" }).click();
      await dialog.getByRole("button", { name: "讲完了" }).click();
      await page.getByText(/讲到 2 \/ 3 个要点/).waitFor({ timeout: 4000 });
      await shot("result");
      // 同学去考试：一道答对，一道没听过空着。
      await dialog.getByRole("button", { name: "让同学做 2 道题" }).click();
      await dialog.getByText("做了 2 道，答对 1 道").waitFor({ timeout: 4000 });
      await dialog.getByRole("button", { name: "再讲一遍" }).scrollIntoViewIfNeeded();
      await shot("exam");
    },
  },
  {
    // 本地识别：SenseVoice / Qwen3-ASR 的模型清单，选了 Qwen3-ASR 时的热词框。
    name: "local-asr",
    devices: ALL,
    run: async ({ page, shot }) => {
      await page.evaluate(() => {
        localStorage.setItem(
          "__shot-settings",
          JSON.stringify({
            asr_backend: "whisper",
            whisper_model: "qwen3-asr",
            asr_language: "zh",
            volcengine_asr_hotwords: "梯度下降, 反向传播, 损失函数, Transformer, softmax, 正则化",
          }),
        );
      });
      await page.reload({ waitUntil: "networkidle" });
      await nav(page, "设置", "设置");
      await page.getByRole("button", { name: "语音识别" }).first().click();
      await page.getByText("本地识别模型").first().waitFor({ timeout: 4000 });
      await shot();
      // 设置项的说明收在 ⓘ 里：点开一个看弹层。
      // 先滚到眼前、等滚动停下再点：页面一滚说明就收起。
      const hint = page.getByRole("button", { name: "「识别模型」的说明" });
      await hint.scrollIntoViewIfNeeded();
      await page.waitForTimeout(300);
      await hint.click();
      await page.getByRole("note").waitFor();
      await shot("hint");
      await page.keyboard.press("Escape");
      // Esc 后焦点还停在 ⓘ 上，会画一圈对焦框。
      await page.evaluate(() => document.activeElement?.blur());
      await page.getByText("本地识别模型").first().evaluate((el) => el.scrollIntoView({ block: "center" }));
      await shot("models");
    },
  },
  {
    // 手机内存放不下 Qwen3-ASR：模型清单上标出来。
    name: "local-asr-lowmem",
    devices: ["phone"],
    run: async ({ page, shot }) => {
      await page.evaluate(() => {
        localStorage.setItem("__shot-lowmem", "1");
        localStorage.setItem("__shot-settings", JSON.stringify({ asr_backend: "whisper", whisper_model: "sensevoice" }));
      });
      await page.reload({ waitUntil: "networkidle" });
      await nav(page, "设置", "设置");
      await page.getByRole("button", { name: "语音识别" }).first().click();
      await page.getByText("本地识别模型").first().evaluate((el) => el.scrollIntoView({ block: "center" }));
      await shot();
    },
  },
  {
    // 处理队列：本地识别进行中。
    name: "local-asr-queue",
    devices: ALL,
    run: async ({ page, shot }) => {
      await page.evaluate(() => localStorage.setItem("__shot-local-asr", "1"));
      await page.reload({ waitUntil: "networkidle" });
      await nav(page, "处理队列", "队列");
      await page.getByText(/本地识别/).first().waitFor({ timeout: 4000 });
      await shot();
    },
  },
  {
    // B 站在线学习：一个链接框加「导入」；以前存过链接的课多一行「都导入 / 不用」。
    name: "bilibili-online",
    devices: ALL,
    run: async ({ page, shot }) => {
      const open = async () => {
        await openCourse(page);
        await page.getByRole("button", { name: /^导入/ }).first().click();
        await page.getByRole("menuitem", { name: /B 站在线学习/ }).click();
        await page.getByRole("textbox", { name: /B 站分享文案/ }).waitFor({ timeout: 4000 });
      };
      await open();
      await shot();
      await page.evaluate(() => localStorage.setItem("__shot-bili-online", "1"));
      await page.reload({ waitUntil: "networkidle" });
      await open();
      await page.getByText(/以前存的/).waitFor({ timeout: 4000 });
      await shot("saved-links");
    },
  },
  {
    // 在线整理的 B 站讲次：没播时是封面；这里不给画面，点了就是没要到：电脑上载入 B 站的外链播放器（换成一块假画面），
    // 手机上给「打开 B 站」。
    // 完整版 Chromium 无头模式下，两倍像素的页面里跨站 iframe 只画出四分之一：是浏览器的毛病，不是布局。
    name: "online-lecture",
    devices: ALL,
    run: async ({ page, shot, kind }) => {
      await page.route("https://player.bilibili.com/**", (route) =>
        route.fulfill({
          contentType: "text/html; charset=utf-8",
          body: "<body style='margin:0;height:100vh;display:grid;place-items:center;background:#123;color:#fff;font:16px sans-serif'>B 站播放器</body>",
        }),
      );
      await page.evaluate(() => localStorage.setItem("__shot-online-lecture", "1"));
      await page.reload({ waitUntil: "networkidle" });
      await openCourse(page);
      await page.getByRole("button", { name: VIDEO }).first().click();
      const stage = page.locator(".ca-online-stage");
      await stage.waitFor({ timeout: 5000 });
      await page.waitForTimeout(600);
      await shot();
      // 要不到画面：电脑上换外链播放器，手机上说原因、给「打开 B 站」。
      await stage.getByRole("button", { name: /播放$/ }).click();
      await (kind === "desktop" ? stage.locator("iframe") : stage.getByRole("button", { name: /打开 B 站$/ })).waitFor();
      await page.waitForTimeout(500);
      await shot("playing");
      await page.getByRole("tab", { name: /更多/ }).first().click();
      await page.getByRole("button", { name: "课件", exact: true }).first().click();
      await page.waitForTimeout(300);
      await shot("slides");
    },
  },
  {
    // 在线讲次用应用自己的播放器放：1080P、播放设置里的清晰度，换一档；没登录时给「登录 B 站看 1080P」；
    // 取不到数据（手机上给「打开 B 站」）。要 ffmpeg。
    name: "online-stream",
    devices: ALL,
    run: async ({ page, shot, out, kind }) => {
      const touch = kind !== "desktop";
      const open = async () => {
        await page.evaluate(() => localStorage.setItem("__shot-online-lecture", "1"));
        await page.reload({ waitUntil: "networkidle" });
        await openCourse(page);
        await page.getByRole("button", { name: VIDEO }).first().click();
        // 片子只有开头一分钟：不接着上次看到的 11:04，点第一章从头放。
        await page.locator(".ca-online-stage").waitFor();
        await page.getByText("回顾：损失函数的几何意义").first().click();
      };
      const height = (value) =>
        page.waitForFunction(
          (want) => {
            const video = document.querySelector("video");
            return video && video.videoHeight === want && video.currentTime > 0 && video.readyState >= 2;
          },
          value,
          { timeout: 20_000 },
        );
      if (!(await serveOnlineStream(page, out))) return;
      await open();
      await height(1080);
      if (!touch) await page.getByLabel("课程视频舞台").hover();
      await page.getByRole("button", { name: "播放设置" }).click();
      await page.waitForTimeout(300);
      await shot();
      await page.getByRole("menuitemradio", { name: "480P" }).click();
      await height(480);
      await shot("480p");
      if (touch) {
        await page.locator(".ca-player-mobile-menu-backdrop").click({ position: { x: 5, y: 5 } });
        await page.getByRole("button", { name: "全屏", exact: true }).click();
        await page.waitForTimeout(500);
        await shot("fullscreen");
      }
      await serveOnlineStream(page, out, { loginQuality: 80 });
      await open();
      await height(480);
      await page.getByRole("button", { name: "登录 B 站看 1080P" }).waitFor();
      await shot("logged-out");
      // 连不上时说原因，可以换用 B 站自己的播放器。
      await serveOnlineStream(page, out, { loginQuality: 80, down: true });
      await open();
      await page.getByRole("button", { name: touch ? "打开 B 站" : "用 B 站播放器" }).waitFor({ timeout: 15_000 });
      await shot("stalled");
    },
  },
  {
    // 在线讲次「存到本机」（只有手机和平板）：没存、存着、存好了，课程里几讲一起存，设置里清掉。
    name: "offline-lecture",
    devices: ["phone", "tablet"],
    run: async ({ page, shot }) => {
      const open = async (saved) => {
        await page.evaluate((value) => {
          localStorage.setItem("__shot-online-lecture", "1");
          localStorage.setItem("__shot-offline", value);
        }, saved ? "1" : "0");
        await page.reload({ waitUntil: "networkidle" });
        await openCourse(page);
      };
      await open(false);
      await page.getByRole("button", { name: "选择", exact: true }).click();
      await page.getByRole("button", { name: "全选", exact: true }).click();
      await page.waitForTimeout(300);
      await shot("select");
      await open(false);
      await page.getByRole("button", { name: VIDEO }).first().click();
      await page.getByRole("button", { name: "存到本机", exact: true }).waitFor({ timeout: 5000 });
      await page.waitForTimeout(500);
      await shot();
      await page.getByRole("button", { name: "存到本机", exact: true }).click();
      await page.getByText("已存 36 MB / 216 MB").waitFor();
      await shot("saving");
      await open(true);
      await page.waitForTimeout(400);
      await shot("course");
      await page.getByRole("button", { name: VIDEO }).first().click();
      await page.getByRole("button", { name: "已存到本机", exact: true }).waitFor({ timeout: 5000 });
      await page.waitForTimeout(500);
      await shot("saved");
      await page.reload({ waitUntil: "networkidle" });
      await nav(page, "设置", "设置");
      await settingsCategory(page, "存储").click();
      const row = page.getByText("存到本机的在线视频");
      await row.waitFor();
      await row.scrollIntoViewIfNeeded();
      await shot("storage");
    },
  },
  {
    // 从链接导入时「只要字幕，不下载」：单个视频的确认步，和整个合集。
    // 手机上没有「下载网络视频」，合集一律只取字幕。
    name: "subtitle-only-import",
    devices: ALL,
    run: async ({ page, shot, kind }) => {
      const link = "https://www.bilibili.com/video/BV1xx411c7mD";
      await openCourse(page);
      if (kind !== "desktop") {
        await page.getByRole("button", { name: /^导入/ }).first().click();
        await page.getByRole("menuitem", { name: /播放列表/ }).waitFor();
        await shot("menu");
        await page.getByRole("menuitem", { name: /播放列表/ }).click();
        await page.getByLabel("播放列表链接").fill(`【机器学习】 ${link}`);
        await page.getByRole("button", { name: "列出各集" }).click();
        await page.getByRole("checkbox", { name: /订阅这个合集/ }).check();
        await shot("playlist");
        return;
      }
      await page.getByRole("button", { name: /^导入/ }).first().click();
      await page.getByRole("menuitem", { name: /下载网络视频/ }).click();
      await page.getByRole("dialog").getByRole("textbox").first().fill(link);
      await page.getByRole("button", { name: "下一步" }).click();
      await page.getByRole("button", { name: "只要字幕，不下载" }).waitFor({ timeout: 4000 });
      await shot();
      await page.keyboard.press("Escape");
      await page.getByRole("button", { name: /^导入/ }).first().click();
      await page.getByRole("menuitem", { name: /播放列表/ }).click();
      await page.getByLabel("播放列表链接").fill(link);
      await page.getByRole("button", { name: "列出各集" }).click();
      await page.getByRole("checkbox", { name: "只要字幕，不下载视频" }).check();
      await page.getByRole("checkbox", { name: /订阅这个合集/ }).check();
      await shot("playlist");
    },
  },
  {
    // B 站在线学习里导入不了的几种：没登录要扫码、没有字幕、已经有这一讲、认不出链接。
    name: "online-lecture-create",
    devices: ALL,
    run: async ({ page, shot }) => {
      for (const [status, link, text] of [
        ["needLogin", "https://www.bilibili.com/video/BV1xx411c7mD", /登录后才给/],
        ["noSubtitle", "https://www.bilibili.com/video/BV1xx411c7mD", /没有字幕/],
        ["manyParts", "https://www.bilibili.com/video/BV1xx411c7mD?p=12", /31 P，都导入吗/],
        ["exists", "https://www.bilibili.com/video/BV1xx411c7mD", /已经有这一讲/],
        ["badLink", "https://www.bilibili.com/bangumi/play/ep1", /没认出/],
      ]) {
        await page.evaluate((next) => localStorage.setItem("__shot-lecture-status", next), status);
        await page.reload({ waitUntil: "networkidle" });
        await openCourse(page);
        await page.getByRole("button", { name: /^导入/ }).first().click();
        await page.getByRole("menuitem", { name: /B 站在线学习/ }).click();
        const dialog = page.getByRole("dialog");
        await dialog.getByRole("textbox").fill(link);
        await dialog.getByRole("button", { name: "导入" }).click();
        await dialog.getByText(text).first().waitFor({ timeout: 4000 });
        await page.waitForTimeout(400);
        await shot(status);
      }
    },
  },
  {
    // Android 从 B 站分享进来：先选导入到哪门课，再接着在线学习那个对话框。
    name: "bili-share",
    devices: ["phone", "tablet"],
    run: async ({ page, shot, device }) => {
      if (!device.startsWith("android")) return;
      await page.evaluate(() =>
        localStorage.setItem("__shot-share", "【梯度下降的直觉】 https://www.bilibili.com/video/BV1Et411j72N?p=3"),
      );
      await page.reload({ waitUntil: "networkidle" });
      await page.getByRole("dialog").waitFor();
      await shot();
    },
  },
  {
    // B 站收藏夹（电脑上）：还没登录先扫码；登录了选收藏夹、勾视频。再看一眼合集导入。
    name: "bili-favorites",
    devices: ["desktop"],
    run: async ({ page, shot }) => {
      const open = async () => {
        await openCourse(page);
        await page.getByRole("button", { name: /^导入/ }).first().click();
        await page.getByRole("menuitem", { name: /导入 B 站收藏夹/ }).click();
      };
      await page.evaluate(() => localStorage.setItem("__shot-bili-logout", "1"));
      await page.reload({ waitUntil: "networkidle" });
      await open();
      await page.waitForTimeout(400);
      await shot("login");
      await page.evaluate(() => localStorage.removeItem("__shot-bili-logout"));
      await page.reload({ waitUntil: "networkidle" });
      await open();
      await page.getByText("机械制图").first().click();
      await page.getByText("轴测图的画法").waitFor({ timeout: 4000 });
      await shot();
    },
  },
  {
    // 手机上的 B 站收藏夹：不下载，只取字幕，选中的视频（多 P 逐 P）整理成在线看的讲次。
    name: "bilibili-favorites-online",
    devices: ["phone"],
    run: async ({ page, shot }) => {
      await openCourse(page);
      await page.getByRole("button", { name: /^导入/ }).first().click();
      await page.getByRole("menuitem", { name: /导入 B 站收藏夹/ }).click();
      await page.getByText("机械制图").first().click();
      await page.getByText("轴测图的画法").waitFor({ timeout: 4000 });
      await shot();
      await page.getByRole("button", { name: /^导入 \d+ 个视频分 P$/ }).click();
      await page.getByText(/已加入下载队列/).waitFor({ timeout: 4000 });
      await shot("done");
    },
  },
  {
    // B 站收藏夹里视频多的时候：列表要看得见、能滚到底（两百个以上走虚拟列表，另一条渲染路径）。
    name: "bili-favorites-many",
    devices: ALL,
    run: async ({ page, shot }) => {
      await openCourse(page);
      await page.getByRole("button", { name: /^导入/ }).first().click();
      await page.getByRole("menuitem", { name: /导入 B 站收藏夹/ }).click();
      const dialog = page.getByRole("dialog", { name: /收藏夹/ });
      for (const [folder, last, tag] of [
        [/默认收藏夹/, /^235\. /, "many"],
        [/稍后再看的公开课/, /^60\. /, "some"],
      ]) {
        await dialog.getByRole("button", { name: folder }).click();
        await dialog.getByText(/^1\. /).waitFor({ timeout: 4000 });
        await shot(tag);
        // 滚轮（手机上是手指）滚到底，最后一个得露在列表里。
        const list = dialog.getByTestId("favorite-list");
        const box = await list.boundingBox();
        await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
        for (let i = 0; i < 40; i += 1) await page.mouse.wheel(0, 600);
        const row = dialog.getByText(last);
        await row.waitFor({ timeout: 4000 });
        const bottom = await row.boundingBox();
        if (bottom.y < box.y || bottom.y + bottom.height > box.y + box.height) {
          throw new Error(`「${folder}」滚到底还看不见最后一个视频`);
        }
        await dialog.getByRole("button", { name: /返回收藏夹列表/ }).click();
      }
    },
  },
  {
    // 导入文件夹：认出 B 站客户端的离线缓存。
    name: "bilibili-cache",
    devices: ["desktop"],
    run: async ({ page, shot }) => {
      await page.evaluate(() => localStorage.setItem("__shot-folder", "/Users/demo/Movies/bilibili"));
      await page.reload({ waitUntil: "networkidle" });
      await openCourse(page);
      await page.getByRole("button", { name: /^导入/ }).first().click();
      await page.getByRole("menuitem", { name: /导入整个文件夹/ }).click();
      await page.getByRole("dialog", { name: "导入文件夹视频" }).waitFor({ timeout: 4000 });
      await shot();
    },
  },
  {
    // 手动导入题目：练习还没出题时从空状态点「导入题目」，粘一段试卷，看预览（认出几题、哪行没认出）。
    name: "quiz-import",
    devices: ["desktop", "phone"],
    run: async ({ page, shot }) => {
      await openVideo(page);
      await page.getByRole("tab", { name: /更多/ }).click();
      await page.getByRole("button", { name: "导入题目" }).click();
      await page.getByRole("textbox", { name: "要导入的题目" }).fill(
        "1. 学习率过大时，损失曲线会怎样？\nA. 平稳下降\nB. 来回震荡\n答案：B\n解析：步长太大会越过谷底。\n2. 动量法能减少震荡。（ ）\n答案：对\n3. 梯度下降沿____方向更新参数。\n答案：负梯度\n4. 简述过拟合的表现\n",
      );
      await page.getByText(/认出 3 道题/).waitFor({ timeout: 4000 });
      await shot();
      await page.getByText("能认的写法").click();
      await shot("formats");
    },
  },
  {
    // 练习：作答、逐项解析、填空逐空判、改错题判分、「再出一套」对话框。
    name: "quiz",
    devices: ALL,
    run: async ({ page, shot }) => {
      await page.evaluate(() => localStorage.setItem("__shot-quiz", "1"));
      await page.reload({ waitUntil: "networkidle" });
      await openVideo(page);
      await page.getByRole("tab", { name: /更多/ }).click();
      await page.getByText(/损失曲线前几轮/).waitFor({ timeout: 5000 });
      // 答前标把握：标「不太确定」再作答，答错的题收进错题本。
      await page.locator("article").first().getByRole("button", { name: "不太确定" }).click();
      await shot();
      await page.getByRole("button", { name: /数据量太少/ }).click();
      await shot("answered");
      const blank = page.getByRole("textbox", { name: "第 1 空" });
      await blank.scrollIntoViewIfNeeded();
      await blank.fill("η");
      await page.getByRole("textbox", { name: "第 2 空" }).fill("动量");
      await page.locator("article").filter({ has: blank }).getByRole("button", { name: "提交", exact: true }).click();
      await page.getByText("答对 1/2 空").waitFor({ timeout: 3000 });
      await shot("fill");
      const box = page.getByRole("textbox", { name: "指出错在哪，并写出正确的说法" });
      await box.scrollIntoViewIfNeeded();
      await box.fill("不是越大越快，太大反而不好");
      await page.getByRole("button", { name: "提交批改" }).first().click();
      await page.getByText("部分正确").first().waitFor({ timeout: 3000 });
      await shot("graded");
      await page.getByRole("button", { name: "再出一套" }).click();
      await page.getByRole("dialog").waitFor();
      await shot("new-set");
    },
  },
  {
    // 编程题：从老师的代码改起，交卷在本机对测试；SQL 比查出来的表；「再出一套」里的「写代码」；错题卡。
    name: "code-quiz",
    devices: ALL,
    run: async ({ page, shot }) => {
      await page.evaluate(() => {
        localStorage.setItem("__shot-code-quiz", "1");
        localStorage.setItem("__shot-lecture-code", "1");
        localStorage.setItem("__shot-code-python", "1");
      });
      await page.reload({ waitUntil: "networkidle" });
      await openVideo(page);
      await page.getByRole("tab", { name: /更多/ }).first().click();
      const [first, second] = [page.locator("article").first(), page.locator("article").nth(1)];
      await first.waitFor({ timeout: 5000 });
      await shot();
      const mine = first.getByLabel("你写的代码");
      const submit = first.getByRole("button", { name: "提交", exact: true });
      if (await submit.count()) {
        await submit.click();
        await first.getByText(/条测试过了/).waitFor();
        await first.locator(".ca-code-checks").scrollIntoViewIfNeeded();
        await shot("wrong");
        await first.getByRole("button", { name: "看参考写法" }).click();
        await mine.fill("def bubble(xs):\n    return sorted(xs, reverse=True)");
        await first.getByRole("button", { name: "再交一次" }).click();
        await first.getByText(/条测试都过了/).waitFor();
        await first.locator(".ca-code-checks").scrollIntoViewIfNeeded();
        await shot("fixed");
        await second.getByRole("button", { name: "看表和数据" }).click();
        await second.getByLabel("你写的代码").fill("SELECT name, score\nFROM student\nORDER BY score DESC, name");
        await second.getByRole("button", { name: "提交", exact: true }).click();
        await second.getByText("查出来的和参考写法不一样").waitFor();
        await second.getByRole("group", { name: "应该查出" }).scrollIntoViewIfNeeded();
        await shot("table");
      } else {
        await first.getByRole("button", { name: "显示答案" }).click();
        await first.getByLabel("参考写法").scrollIntoViewIfNeeded();
        await shot("phone-answer");
      }
      await page.evaluate(() => (window.__codeScanned = true));
      await page.getByRole("button", { name: "再出一套" }).click();
      await page.getByRole("dialog").waitFor();
      const style = page.getByRole("dialog").locator("label", { hasText: "写代码" });
      if (await style.count()) await style.click();
      await page.waitForTimeout(300);
      await shot("new-set");
      await page.keyboard.press("Escape");
      await page.reload({ waitUntil: "networkidle" });
      await nav(page, "学习面板", "学习");
      await page.getByRole("button", { name: "开始复习" }).first().click();
      await page.locator(".ca-card-code").first().waitFor();
      await shot("card");
      await page.getByRole("button", { name: /显示答案/ }).first().click();
      await page.waitForTimeout(600);
      await shot("card-answer");
      await page.evaluate(() => {
        for (const key of ["__shot-code-quiz", "__shot-lecture-code", "__shot-code-python"]) localStorage.removeItem(key);
      });
    },
  },
  {
    // 拍手写解答交卷：简答题附一张纸上写的解答照片，交给能看图的模型判，写出从照片认出的字。
    name: "quiz-photo",
    devices: ALL,
    run: async ({ page, shot }) => {
      await page.evaluate(() => localStorage.setItem("__shot-quiz", "1"));
      await page.reload({ waitUntil: "networkidle" });
      await openVideo(page);
      await page.getByRole("tab", { name: /更多/ }).click();
      const question = page.locator("article").filter({ hasText: "之」字形" });
      await question.waitFor({ timeout: 5000 });
      // 一张拍歪了一点的作业纸：几行手写、一个椭圆和之字形箭头。
      const dataUrl = await page.evaluate(() => {
        const canvas = document.createElement("canvas");
        canvas.width = 1200;
        canvas.height = 860;
        const ctx = canvas.getContext("2d");
        ctx.fillStyle = "#d9d4c7";
        ctx.fillRect(0, 0, 1200, 860);
        ctx.translate(600, 430);
        ctx.rotate(-0.025);
        ctx.translate(-600, -430);
        ctx.fillStyle = "#f7f4ec";
        ctx.fillRect(40, 30, 1120, 800);
        ctx.strokeStyle = "rgba(90, 120, 170, 0.25)";
        ctx.lineWidth = 2;
        for (let y = 110; y < 820; y += 70) {
          ctx.beginPath();
          ctx.moveTo(40, y);
          ctx.lineTo(1160, y);
          ctx.stroke();
        }
        ctx.fillStyle = "#1f2a44";
        ctx.font = "44px 'LXGW WenKai', 'Kaiti SC', 'STKaiti', serif";
        ["特征尺度差很大 → 等高线是细长的椭圆", "梯度 ⊥ 等高线，不指向最低点", "所以一步步走成「之」字形"].forEach((line, i) =>
          ctx.fillText(line, 90 + i * 6, 96 + i * 70),
        );
        ctx.strokeStyle = "#1f2a44";
        ctx.lineWidth = 4;
        ctx.beginPath();
        ctx.ellipse(600, 560, 400, 120, 0, 0, Math.PI * 2);
        ctx.stroke();
        ctx.beginPath();
        ctx.ellipse(600, 560, 220, 60, 0, 0, Math.PI * 2);
        ctx.stroke();
        ctx.beginPath();
        [[250, 520], [330, 610], [420, 515], [500, 600], [570, 540], [600, 560]].forEach(([x, y], i) =>
          i ? ctx.lineTo(x, y) : ctx.moveTo(x, y),
        );
        ctx.stroke();
        return canvas.toDataURL("image/jpeg", 0.9);
      });
      const photo = question.getByTestId("quiz-photo-input");
      await question.getByRole("button", { name: /拍解答|附照片/ }).scrollIntoViewIfNeeded();
      await photo.setInputFiles({ name: "解答.jpg", mimeType: "image/jpeg", buffer: Buffer.from(dataUrl.split(",")[1], "base64") });
      await question.getByRole("img", { name: "你交的解答照片" }).waitFor();
      await question.getByRole("button", { name: "提交批改" }).scrollIntoViewIfNeeded();
      await shot();
      await question.getByRole("button", { name: "提交批改" }).click();
      await question.getByText("从照片认出的").waitFor({ timeout: 3000 });
      await question.getByText("从照片认出的").scrollIntoViewIfNeeded();
      await shot("graded");
    },
  },
  {
    // 朗读笔记：念到哪句标到哪句（假语音引擎从不念完，停在那一句）；念的时候点哪句从哪句念。
    name: "notes-read-aloud",
    devices: ALL,
    run: async ({ page, shot }) => {
      await openVideo(page);
      await openNotes(page);
      const editor = page.locator(".tiptap-notes").first();
      await editor.waitFor({ timeout: 5000 });
      await page.getByRole("button", { name: "朗读这篇笔记" }).click();
      await page.getByRole("button", { name: "停止朗读" }).waitFor();
      const target = editor.locator("li p, p").nth(3);
      await target.scrollIntoViewIfNeeded();
      await target.click({ position: { x: 8, y: 8 } });
      await page.waitForTimeout(500);
      await shot();
    },
  },
  {
    // 填空题的公式输入（MathLive）：打开开关，打 2/5 出分数，交卷按字符串对上；触屏上还有公式键盘。
    name: "quiz-formula",
    devices: ALL,
    run: async ({ page, shot }) => {
      await page.evaluate(() => {
        localStorage.setItem("__shot-quiz", "1");
        localStorage.removeItem("course-ai-fill-formula");
      });
      await page.reload({ waitUntil: "networkidle" });
      await openVideo(page);
      await page.getByRole("tab", { name: /更多/ }).click();
      const question = page.locator("article").filter({ hasText: "参数这一步变化多少" });
      await question.waitFor({ timeout: 5000 });
      const toggle = question.getByRole("button", { name: "公式输入" });
      await toggle.scrollIntoViewIfNeeded();
      await toggle.click();
      const field = question.locator("math-field");
      await field.waitFor({ timeout: 10000 });
      const touch = await page.evaluate(() => matchMedia("(pointer: coarse)").matches);
      if (touch) await field.tap();
      else await field.click();
      await page.waitForTimeout(500);
      await page.keyboard.type("2/5");
      await page.waitForTimeout(400);
      if (touch) {
        await page.locator(".ML__keyboard.is-visible").waitFor({ timeout: 5000 });
        await page.waitForTimeout(800);
        await shot("keyboard");
        await page.evaluate(() => window.mathVirtualKeyboard?.hide());
        await page.waitForTimeout(300);
      } else {
        await shot();
      }
      await question.getByRole("button", { name: "提交", exact: true }).click();
      await question.getByText("答对 1/1 空").waitFor({ timeout: 3000 });
      await shot("answered");
    },
  },
  {
    // 设置 → AI 提示词 / 知识库（Obsidian，只有电脑上有这一页）。
    name: "settings-new",
    devices: ["desktop", "phone"],
    run: async ({ page, shot, kind }) => {
      await nav(page, "设置", "设置");
      await shot("root");
      const pages = [[/AI 提示词/, "prompts"], [/知识库/, "obsidian"]];
      for (const [label, suffix] of kind === "desktop" ? pages : pages.slice(0, 1)) {
        const category = settingsCategory(page, label);
        if (!(await category.isVisible())) {
          await page.getByRole("button", { name: "返回", exact: true }).first().click();
        }
        await category.click();
        await page.waitForTimeout(400);
        await shot(suffix);
      }
      if (kind !== "desktop") return;
      // 知识库页下面的 vault 文件夹、附件目录。
      await page.getByText("vault 文件夹", { exact: true }).scrollIntoViewIfNeeded();
      await page.waitForTimeout(300);
      await shot("obsidian-vault");
    },
  },
  {
    // 脑图：更多 → 脑图，画出来的样子（mindmap-edit 拍的是改源码）。
    name: "mindmap",
    devices: ["desktop", "phone"],
    run: async ({ page, shot }) => {
      await openVideo(page);
      await page.getByRole("tab", { name: /更多/ }).click();
      await page.getByRole("button", { name: /脑图/ }).first().click();
      await page.locator("svg .markmap-node, svg g.markmap-node").first().waitFor({ timeout: 5000 }).catch(() => {});
      await page.waitForTimeout(1200);
      await shot();
    },
  },
  {
    // 脑图手动编辑。
    name: "mindmap-edit",
    devices: ["desktop", "phone"],
    run: async ({ page, shot }) => {
      await openVideo(page);
      await page.getByRole("tab", { name: /更多/ }).click();
      await page.getByRole("button", { name: /脑图/ }).first().click();
      await page.waitForTimeout(600);
      await page.getByRole("button", { name: "编辑脑图" }).filter({ visible: true }).first().click();
      await shot();
    },
  },
  {
    // 小鹅通 m3u8：导入框里的高级选项。
    name: "xiaoe-import",
    devices: ["desktop", "phone"],
    run: async ({ page, shot }) => {
      await openCourse(page);
      await page.getByRole("button", { name: /^导入/ }).first().click();
      const download = page.getByRole("menuitem", { name: /下载网络视频/ });
      if (!(await download.count())) return;
      await download.click();
      const dialog = page.getByRole("dialog");
      await shot("empty");
      // 贴的是小鹅通课程页：步骤自动展开。
      await dialog.getByRole("textbox").first().fill("https://appabc.h5.xiaoeknow.com/p/course/video/v_123");
      await dialog.getByRole("status").waitFor();
      await shot("page-link");
      await dialog.getByRole("textbox").first().fill("https://encrypt-k-vod.xet.tech/9764a7a5/v.f230.m3u8?sign=abc&t=123");
      // m3u8 链接下高级选项默认展开。
      await dialog.getByText(/Cookie/).first().waitFor();
      await shot();
    },
  },
  {
    // ⌘K 命令面板：搜视频；开着视频时输入时间直接跳。
    name: "command-palette",
    devices: ["desktop", "desktop-small"],
    run: async ({ page, shot }) => {
      await page.keyboard.press("Control+k");
      await page.getByRole("combobox").fill("梯度");
      // 笔记与文稿的全文命中在停下打字一会儿后才出来。
      await page.getByRole("option", { name: /增长最快的方向/ }).waitFor();
      await shot();
      await page.keyboard.press("Escape");
      await openVideo(page);
      await page.keyboard.press("Control+k");
      await page.getByRole("combobox").fill("12:30");
      await page.getByRole("option", { name: /跳到 12:30/ }).waitFor();
      await shot("time");
    },
  },
  {
    name: "shortcut-help",
    devices: ["desktop"],
    run: async ({ page, shot }) => {
      await page.keyboard.press("Shift+Slash");
      await page.getByRole("dialog", { name: "键盘快捷键" }).waitFor();
      await shot();
    },
  },
  {
    // 番茄钟：侧栏里的入口菜单，开始后显示剩余时间。
    name: "focus-timer",
    devices: ["desktop"],
    run: async ({ page, shot }) => {
      const sidebarItem = page.getByRole("button", { name: "专注计时" }).first();
      if (!(await sidebarItem.isVisible().catch(() => false))) {
        await page.getByRole("button", { name: "展开侧栏" }).first().click();
      }
      await page.getByRole("button", { name: "专注计时" }).first().click();
      await page.getByRole("menu", { name: "专注计时" }).waitFor();
      await shot();
      await page.getByRole("menuitem", { name: /开始专注/ }).click();
      await page.waitForTimeout(1200);
      await shot("running");
    },
  },
  {
    // 播放设置里的「复读与定时」：设好区间后进度条上有一段。
    name: "player-loop",
    devices: ALL,
    run: async ({ page, shot }) => {
      await openVideo(page);
      await page.waitForTimeout(500);
      const settings = page.getByRole("button", { name: "播放设置" }).first();
      // 指到画面中间把控制栏叫出来：贴着底边的话，小窗口里指到的是画面下面那条字幕。
      const stage = await page.locator(".ca-stage").first().boundingBox();
      if (stage) await page.mouse.move(stage.x + stage.width / 2, stage.y + stage.height / 2);
      await settings.click();
      await page.getByRole("menuitem", { name: "复读这句" }).click();
      await page.getByRole("menuitemradio", { name: "30 分" }).click();
      await page.waitForTimeout(300);
      await shot();
    },
  },
];
