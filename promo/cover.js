// 封面：黑板 + 粉笔手写标题 + 一张复习卡 + Clawd。?r=16x9（1920×1080）或 ?r=4x3（1440×1080）。
import { el, svg } from './lib/core.js';
import { loadHanzi, loadLineFont, ChalkWriter, ChalkCanvas } from './lib/chalk.js';
import { Clawd } from './lib/clawd.js';
import { box } from './lib/scene.js';

const q = new URLSearchParams(location.search);
const R43 = q.get('r') === '4x3';
const W = R43 ? 1440 : 1920, H = 1080;
const stage = document.getElementById('stage');
Object.assign(stage.style, { width: W + 'px', height: H + 'px' });

async function main() {
  await loadHanzi('学完就忘复习交给它');
  const script = await loadLineFont('EMSAllure');
  await document.fonts.ready;

  // 黑板
  const B = R43 ? { x: 28, y: 28, w: W - 56, h: H - 100 } : { x: 36, y: 30, w: W - 72, h: H - 100 };
  const board = box(stage, { ...B, cls: 'board-surface' });
  board.style.backgroundImage = `url(${boardTexture(B.w, B.h)})`;
  box(stage, { x: B.x - 16, y: B.y + B.h - 8, w: B.w + 32, h: 40, cls: 'ledge', style: { left: B.x - 16 + 'px', width: B.w + 32 + 'px' } });

  // 粉笔字
  const cc = new ChalkCanvas(stage, { x: 0, y: 0, w: W, h: H, res: 2, z: 2 });
  const w = new ChalkWriter({ seed: 5 });
  const L = R43
    ? { lx: 84, lb: 205, lsz: 250, lmax: 640, h1: { x: 78, y: 262, s: 172 }, h2: { x: 84, y: 470, s: 138 } }
    : { lx: 108, lb: 225, lsz: 300, lmax: 820, h1: { x: 100, y: 290, s: 196 }, h2: { x: 108, y: 530, s: 156 } };
  let lsz = L.lsz;
  const lw = ChalkWriter.measureLine('CoursePilot', script, lsz);
  if (lw > L.lmax) lsz *= L.lmax / lw;
  w.addLine('CoursePilot', script, { x: L.lx, y: L.lb, size: lsz, t0: 0, width: R43 ? 8 : 9.5, speed: 9000 });
  const r1 = w.addHan('学完就忘', { ...L.h1, size: L.h1.s, x: L.h1.x, y: L.h1.y, gap: 1.04, t0: 0, speed: 9000 });
  // 手画的问号
  const qx = L.h1.x + L.h1.s * 1.04 * 4 + L.h1.s * 0.12, qy = L.h1.y + L.h1.s * 0.12, qs = L.h1.s / 190;
  w.addStroke([[0, 40], [10, 8], [44, -6], [80, 8], [88, 44], [64, 78], [44, 100], [42, 128]].map(([x, y]) => ({ x: qx + x * qs, y: qy + y * qs })), { t0: 0, dur: 0.1, width: 15 * qs });
  w.addLoop({ cx: qx + 43 * qs, cy: qy + 160 * qs, rx: 5 * qs, ry: 5 * qs, t0: 0, dur: 0.05, width: 14 * qs, turns: 1.3 });
  w.addHan('复习交给它', { x: L.h2.x, y: L.h2.y, size: L.h2.s, gap: 1.04, t0: 0, speed: 9000 });
  for (const s of w.strokes) s.opacity = 0.96;
  // 「复习」底下划一道
  const ux = L.h2.x + 4, uy = L.h2.y + L.h2.s * 1.0;
  w.addStroke([{ x: ux, y: uy }, { x: ux + L.h2.s * 1.04, y: uy + 6 }, { x: ux + L.h2.s * 2.0, y: uy + 2 }], { t0: 0, dur: 0.1, width: 9 });
  cc.writers.push(w);

  // 版本号
  box(stage, { x: R43 ? W - 230 : W - 280, y: R43 ? 66 : 72, w: 10, h: 10, cls: 'tag', text: 'v0.4.3', style: { width: 'auto', height: 'auto', fontSize: (R43 ? 46 : 54) + 'px', transform: 'rotate(3deg)', zIndex: 5 } });

  // 功能标签
  const feats = ['翻卡复习', '错题本', '多设备同步', '网盘导入', '免费开源'];
  const fe = box(stage, R43 ? { x: 84, y: 720, w: 660, h: 200, cls: 'feat' } : { x: 108, y: 820, w: 1080, h: 120, cls: 'feat' });
  fe.style.zIndex = 5;
  feats.forEach((f) => el('span', { text: f, style: { fontSize: (R43 ? 34 : 34) + 'px' } }, fe));

  // 复习卡
  const C = R43 ? { x: 790, y: 612, w: 570, h: 370 } : { x: 1150, y: 340, w: 660, h: 450 };
  const card = box(stage, { ...C, cls: 'paper-card', style: { zIndex: 4, transform: 'rotate(-4.5deg)', boxShadow: '0 30px 70px rgba(0,0,0,0.45)', display: 'flex', flexDirection: 'column', alignItems: 'center', padding: R43 ? '34px 30px' : '40px 34px', textAlign: 'center' } });
  const k = R43 ? 0.9 : 1;
  el('div', { class: 'serif', text: '学习率过大时，梯度下降会出现什么现象？', style: { fontSize: 40 * k + 'px', fontWeight: 600, color: 'var(--text-strong)', lineHeight: 1.35 } }, card);
  el('div', { style: { height: '1px', background: 'var(--border-subtle)', width: '100%', margin: `${22 * k}px 0` } }, card);
  el('div', { html: '参数会在谷底两侧来回<b style="color:var(--text-strong)">震荡</b>，甚至发散。', style: { fontFamily: 'var(--font-reading)', fontSize: 28 * k + 'px', color: 'var(--text-normal)', lineHeight: 1.6 } }, card);
  const rates = el('div', { class: 'rates', style: { marginTop: 'auto', gap: 10 * k + 'px', width: '100%' } }, card);
  [['重来', '1 分钟', 'again'], ['困难', '6 小时', 'hard'], ['良好', '2 天', 'good on'], ['容易', '5 天', 'easy']].forEach(([n, d, c]) => {
    const b = el('div', { class: `rate ${c}`, style: { flex: 1, height: 96 * k + 'px', fontSize: 26 * k + 'px' } }, rates);
    el('span', { class: 'n', text: n }, b);
    el('span', { class: 'd', text: d }, b);
  });

  // 粉笔箭头：从「它」指向卡片
  const ax = L.h2.x + L.h2.s * 1.04 * 5 + 10, ay = L.h2.y + L.h2.s * 0.55;
  const tx = C.x - 26, ty = C.y + C.h * (R43 ? 0.3 : 0.45);
  if (!R43) {
    const mid = { x: (ax + tx) / 2, y: Math.min(ay, ty) - 60 };
    const pts = [];
    for (let i = 0; i <= 20; i++) { const t = i / 20; pts.push({ x: (1 - t) ** 2 * ax + 2 * (1 - t) * t * mid.x + t * t * tx, y: (1 - t) ** 2 * ay + 2 * (1 - t) * t * mid.y + t * t * ty }); }
    w.addStroke(pts, { t0: 0, dur: 0.1, width: 9 });
    w.addStroke([{ x: tx - 34, y: ty - 26 }, { x: tx, y: ty }, { x: tx - 38, y: ty + 14 }], { t0: 0, dur: 0.1, width: 9 });
  }
  cc.draw(1000);

  // Clawd 站在卡片上沿，举手
  const cs = svg('svg', { width: W, height: H, viewBox: `0 0 ${W} ${H}`, style: 'position:absolute;left:0;top:0;z-index:6;overflow:visible' }, stage);
  const clawd = new Clawd(cs, { unit: 9 });
  const cxp = C.x + C.w * (R43 ? 0.62 : 0.5), cyp = C.y - 4 + Math.tan((-4.5 * Math.PI) / 180) * (C.w * 0.22);
  clawd.update({ x: cxp, y: cyp, scale: R43 ? 1.45 : 1.75, wave: 1, waveFlip: true, look: -0.6, tilt: -4.5 });

  // 暗角
  el('div', { class: 'layer', style: { background: 'radial-gradient(ellipse at 45% 45%, transparent 60%, rgba(0,0,0,0.4) 100%)', zIndex: 7 } }, stage);
  window.__ready = true;
}
main().catch((e) => { window.__error = String(e.stack || e); });

function boardTexture(BW, BH) {
  const c = document.createElement('canvas');
  c.width = BW; c.height = BH;
  const x = c.getContext('2d');
  const g = x.createLinearGradient(0, 0, 0, BH);
  g.addColorStop(0, '#1b2620'); g.addColorStop(0.55, '#17211c'); g.addColorStop(1, '#131b17');
  x.fillStyle = g; x.fillRect(0, 0, BW, BH);
  let s = 42;
  const r = () => ((s = (s * 16807) % 2147483647) / 2147483647);
  x.filter = 'blur(14px)';
  for (let i = 0; i < 40; i++) {
    x.strokeStyle = `rgba(230,240,232,${0.008 + r() * 0.014})`;
    x.lineWidth = 50 + r() * 120;
    x.beginPath();
    const a0 = r() * 6.28;
    x.arc(r() * BW, r() * BH, 120 + r() * 380, a0, a0 + 0.6 + r() * 1.4);
    x.stroke();
  }
  x.filter = 'none';
  for (let i = 0; i < 8000; i++) { x.fillStyle = `rgba(235,242,236,${0.02 + r() * 0.05})`; x.fillRect(r() * BW, r() * BH, 1.3, 1.3); }
  return c.toDataURL('image/jpeg', 0.93);
}
