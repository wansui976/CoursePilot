#!/usr/bin/env node
/**
 * 界面性能测量：生产构建 + 伪造 IPC 的大课（400 讲、每讲 1500 句文稿），按几个常用操作
 * 计时，并记下期间的长任务（主线程一次卡住超过 50 ms）。
 *
 *   pnpm build && node tools/ui-shots/perf.mjs
 *
 * 用 vite preview 起生产包（开发模式下 React 慢好几倍，量出来的不代表真实情况）。
 * 端口 4173 已有服务就复用。
 */
import { spawn } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";
import { installMockIpc } from "./mock-ipc.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const BASE = "http://localhost:4173/";
const RUNS = Number(process.env.PERF_RUNS ?? 3);

async function serverUp() {
  try {
    return (await fetch(BASE)).ok;
  } catch {
    return false;
  }
}

async function ensureServer() {
  if (await serverUp()) return () => {};
  const vite = spawn(resolve(ROOT, "node_modules/.bin/vite"), ["preview", "--port", "4173", "--strictPort"], {
    cwd: ROOT,
    stdio: "ignore",
  });
  const stop = () => {
    if (vite.exitCode === null) vite.kill();
  };
  process.once("exit", stop);
  for (let i = 0; i < 60; i++) {
    if (await serverUp()) return stop;
    await new Promise((r) => setTimeout(r, 500));
  }
  stop();
  throw new Error("vite preview 没起来（先 pnpm build？）");
}

/** 页面里：开始记长任务。 */
function startLongTasks() {
  window.__longTasks = [];
  if (!window.__longTaskObserver) {
    window.__longTaskObserver = new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) window.__longTasks?.push(entry.duration);
    });
    window.__longTaskObserver.observe({ type: "longtask", buffered: false });
  }
}

function takeLongTasks() {
  const tasks = window.__longTasks ?? [];
  window.__longTasks = [];
  return { count: tasks.length, total: tasks.reduce((a, b) => a + b, 0), max: Math.max(0, ...tasks) };
}

/** 等两帧：让这一轮渲染真正画出来。 */
const twoFrames = () =>
  new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));

async function measure(page, label, action) {
  await page.evaluate(startLongTasks);
  const started = Date.now();
  await action();
  await page.evaluate(twoFrames);
  const elapsed = Date.now() - started;
  // 长任务的记录是异步送到的，稍等一下再取。
  await page.waitForTimeout(150);
  const tasks = await page.evaluate(takeLongTasks);
  return { label, elapsed, ...tasks };
}

const stopServer = await ensureServer();
const browser = await chromium.launch(
  process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH, headless: true } : { channel: "chrome", headless: true },
);
const results = new Map();
try {
  for (let run = 0; run < RUNS; run++) {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: "zh-CN" });
    await context.addInitScript(() => {
      try {
        localStorage.setItem("__shot-huge", "1");
      } catch {
        // 存储不可用
      }
    });
    await context.addInitScript(installMockIpc, { theme: "light", safeArea: null });
    const page = await context.newPage();
    const errors = [];
    page.on("pageerror", (error) => errors.push(String(error)));
    const rows = [];

    rows.push(
      await measure(page, "启动到首页（课程列表出现）", async () => {
        await page.goto(BASE);
        await page.getByRole("button", { name: /^机器学习导论/ }).first().waitFor();
      }),
    );
    // 课程页的卡片分批挂（ui/ProgressiveItems）：先量首屏出来，再量其余补齐（这段时间主线程不该卡）。
    rows.push(
      await measure(page, "打开 400 讲的课程（首屏）", async () => {
        await page.getByRole("button", { name: /^机器学习导论/ }).first().click();
        await page.waitForFunction(() => document.querySelectorAll(".ca-grid > :not(.ca-slot)").length > 0, null, { polling: "raf" });
      }),
    );
    rows.push(
      await measure(page, "……其余卡片补齐到 400 张", async () => {
        await page.waitForFunction(() => document.querySelectorAll(".ca-grid > :not(.ca-slot)").length >= 400, null, { polling: "raf" });
      }),
    );
    // 滚轮一格一格地滚：滚动时每帧的活（排版、合成分层）摊不成长任务，只会一帧帧地慢，
    // 所以另记超过 20ms 的帧。每张卡上挂两层看不见的磨砂时，这里一半的帧都超过 20ms，长任务却是 0。
    let slowFrames = 0;
    const wheelRow = await measure(page, "滚轮滚课程页（120 格）", async () => {
      await page.mouse.move(720, 500);
      await page.evaluate(() => {
        window.__frameGaps = [];
        window.__recordFrames = true;
        let last = performance.now();
        const tick = (now) => {
          window.__frameGaps.push(now - last);
          last = now;
          if (window.__recordFrames) requestAnimationFrame(tick);
        };
        requestAnimationFrame(tick);
      });
      for (let i = 0; i < 120; i++) {
        await page.mouse.wheel(0, 60);
        await page.waitForTimeout(16);
      }
      await page.waitForTimeout(300);
      slowFrames = await page.evaluate(() => {
        window.__recordFrames = false;
        return window.__frameGaps.filter((gap) => gap > 20).length;
      });
    });
    rows.push({ ...wheelRow, slowFrames });
    rows.push(
      await measure(page, "课程页滚到底（封面陆续加载）", async () => {
        for (let i = 0; i < 12; i++) {
          await page.mouse.wheel(0, 2500);
          await page.waitForTimeout(60);
        }
        await page.waitForTimeout(400);
      }),
    );
    rows.push(
      await measure(page, "打开视频", async () => {
        // 在页面里直接点：Playwright 的按角色查找要在几百张卡片的大 DOM 上反复扫，量的是它自己。
        await page.evaluate(() =>
          [...document.querySelectorAll("button")]
            .find((b) => b.getAttribute("aria-label") === "打开视频：03 梯度下降的直觉")
            ?.click(),
        );
        await page.waitForFunction(() => document.querySelector("[data-video-player]"), null, { polling: "raf" });
      }),
    );
    rows.push(
      await measure(page, "播放 60 步（每步跳 15 秒、文稿跟随）", async () => {
        await page.evaluate(async () => {
          const media = document.querySelector("[data-video-player] video, [data-video-player] audio, video, audio");
          if (!media) throw new Error("找不到播放器");
          for (let k = 1; k <= 60; k++) {
            media.currentTime = k * 15;
            media.dispatchEvent(new Event("timeupdate"));
            await new Promise((r) => requestAnimationFrame(() => r()));
          }
        });
      }),
    );
    rows.push(
      await measure(page, "回到课程页", async () => {
        const back = page.getByRole("button", { name: /^返回/ }).first();
        if (await back.isVisible().catch(() => false)) await back.click();
        else await page.keyboard.press("Escape");
        await page.waitForFunction(() => document.querySelectorAll(".ca-grid > :not(.ca-slot)").length >= 400, null, { polling: "raf" });
      }),
    );
    // 从靠后的一讲回来：那张卡要先挂上、滚进视野（封面缩回到它），不能一次补齐几百张卡卡住。
    rows.push(
      await measure(page, "打开第 300 讲", async () => {
        await page.evaluate(() =>
          [...document.querySelectorAll("button")]
            .find((b) => b.getAttribute("aria-label") === "打开视频：300 第 300 讲 专题复习")
            ?.click(),
        );
        await page.waitForFunction(() => document.querySelector("[data-video-player]"), null, { polling: "raf" });
      }),
    );
    rows.push(
      await measure(page, "从第 300 讲回到课程页（卡片露出来）", async () => {
        const back = page.getByRole("button", { name: /^返回/ }).first();
        if (await back.isVisible().catch(() => false)) await back.click();
        else await page.keyboard.press("Escape");
        await page.waitForFunction(() => document.querySelector('.ca-grid [data-vt-video="v300"]'), null, { polling: "raf" });
      }),
    );
    const inView = await page.evaluate(() => {
      const card = document.querySelector('.ca-grid [data-vt-video="v300"]');
      const scroller = card?.closest(".ca-scroll");
      if (!card || !scroller) return false;
      const box = card.getBoundingClientRect();
      const view = scroller.getBoundingClientRect();
      return box.top >= view.top && box.bottom <= view.bottom;
    });
    if (!inView) console.log("第 300 讲的卡片回来后不在视野里");
    for (const row of rows) {
      if (!results.has(row.label)) results.set(row.label, []);
      results.get(row.label).push(row);
    }
    if (errors.length) console.log("页面错误：", errors.slice(0, 5).join("\n"));
    await context.close();
  }
} finally {
  await browser.close();
  stopServer();
}

const median = (values) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];
console.log(`\n${RUNS} 次取中位（生产构建，1440×900）`);
for (const [label, rows] of results) {
  const pad = label.padEnd(30 - [...label].filter((c) => c.charCodeAt(0) > 255).length, " ");
  console.log(
    `${pad} 耗时 ${String(median(rows.map((r) => r.elapsed))).padStart(5)} ms   长任务 ${String(
      median(rows.map((r) => r.count)),
    ).padStart(2)} 个 / 共 ${String(Math.round(median(rows.map((r) => r.total)))).padStart(5)} ms / 最长 ${String(
      Math.round(median(rows.map((r) => r.max))),
    ).padStart(4)} ms${rows[0].slowFrames != null ? `   慢帧（>20ms）${median(rows.map((r) => r.slowFrames))} 帧` : ""}`,
  );
}
