// CoursePilot 0.5.0 像素游戏宣传片：Clawd 的学习大冒险。seek(t) 画出第 t 秒那一帧。
import { P, FONT12, FONT8, rect, ditherV, text, textW, panel, drawClawd, qblock, heart, coin, star, iris, rnd } from './lib/px.js';

const clamp = (x, a = 0, b = 1) => Math.min(b, Math.max(a, x));
const lerp = (a, b, k) => a + (b - a) * k;
const prog = (t, a, b) => clamp((t - a) / (b - a));
const easeOut = (k) => 1 - Math.pow(1 - k, 3);
const easeInOut = (k) => (k < 0.5 ? 4 * k * k * k : 1 - Math.pow(-2 * k + 2, 3) / 2);
const bounce = (k) => {
  if (k < 1 / 2.75) return 7.5625 * k * k;
  if (k < 2 / 2.75) return 7.5625 * (k -= 1.5 / 2.75) * k + 0.75;
  if (k < 2.5 / 2.75) return 7.5625 * (k -= 2.25 / 2.75) * k + 0.9375;
  return 7.5625 * (k -= 2.625 / 2.75) * k + 0.984375;
};
const events = [];
const cue = (t, type, extra = {}) => events.push({ t: +t.toFixed(3), type, ...extra });

export async function build(cv, A) {
  const { W, H, portrait: PT } = A;
  const g = cv.getContext('2d');
  g.imageSmoothingEnabled = false;
  const narr = (await (await fetch('script/narration.json')).json()).lines;

  // ---------- 布局 ----------
  const L = {
    hudH: PT ? 34 : 22,
    box: PT ? { x: 6, y: H - 92, w: W - 12, h: 86 } : { x: 8, y: H - 56, w: W - 16, h: 50 },
    ground: PT ? H - 128 : H - 66,
  };

  // ---------- 预先画好的背景 ----------
  const mk = (w, h, f) => { const c = document.createElement('canvas'); c.width = w; c.height = h; const k = c.getContext('2d'); f(k); return c; };
  const skyNight = mk(W, H, (k) => ditherV(k, 0, 0, W, H, [P.ink, P.night, P.navy]));
  const skyDay = mk(W, H, (k) => ditherV(k, 0, 0, W, H, [P.navy, P.sky, P.ice]));
  const skyDusk = mk(W, H, (k) => ditherV(k, 0, 0, W, H, [P.night, P.plum, P.red, P.orange]));
  const skyCave = mk(W, H, (k) => ditherV(k, 0, 0, W, H, [P.ink, '#2b1840', P.plum]));
  const TILE = 960;
  const mountains = mk(TILE, 120, (k) => {
    for (let x = 0; x < TILE; x++) {
      const h = Math.round(56 + 22 * Math.sin((x / TILE) * Math.PI * 6) + 12 * Math.sin((x / TILE) * Math.PI * 22 + 1));
      for (let y = 120 - h; y < 120; y++) {
        const shade = (y - (120 - h)) / h;
        k.fillStyle = shade < 0.12 && (x + y) % 2 ? '#7d8fae' : shade > 0.5 && bayerAt(x, y) < shade - 0.5 ? P.dark : P.slate;
        k.fillRect(x, y, 1, 1);
      }
    }
  });
  const hills = mk(TILE, 80, (k) => {
    for (let x = 0; x < TILE; x++) {
      const h = Math.round(30 + 14 * Math.sin((x / TILE) * Math.PI * 8 + 2) + 6 * Math.sin((x / TILE) * Math.PI * 30));
      k.fillStyle = P.teal;
      k.fillRect(x, 80 - h, 1, h);
      k.fillStyle = P.grass;
      k.fillRect(x, 80 - h, 1, 2);
    }
  });
  function bayerAt(x, y) { return [[0, 8, 2, 10], [12, 4, 14, 6], [3, 11, 1, 9], [15, 7, 13, 5]][y & 3][x & 3] / 16; }
  const r0 = rnd(7);
  const stars = Array.from({ length: PT ? 70 : 90 }, () => ({ x: Math.floor(r0() * W), y: Math.floor(r0() * (L.ground - 60)), p: r0() * 6.28, s: r0() }));
  const clouds = Array.from({ length: 6 }, (_, i) => ({ x: r0() * 1400, y: 30 + r0() * (PT ? 140 : 70), w: 28 + Math.floor(r0() * 30) }));

  function drawParallax(camX, mode) {
    const day = mode === 'day' || mode === true;
    g.drawImage(mode === 'dusk' ? skyDusk : mode === 'cave' ? skyCave : day ? skyDay : skyNight, 0, 0);
    if (mode === 'cave') {
      // 紫色晶簇（像 Obsidian 的图标）
      for (let i = 0; i < 9; i++) {
        const x = Math.round(((i * 97 - camX * 0.5) % (W + 60) + W + 60) % (W + 60)) - 30, h = 20 + (i * 37) % 40;
        g.fillStyle = i % 2 ? '#7c5cbf' : '#a78bfa';
        for (let y = 0; y < h; y++) g.fillRect(x - Math.round(y / 3), L.ground - y, 1 + Math.round(y / 3) * 2, 1);
      }
      for (const st of stars) if (Math.sin(T * 2 + st.p) > 0.6) rect(g, st.x, st.y, 1, 1, '#c4b5fd');
      return;
    }
    if (!day) {
      for (const s of stars) if (Math.sin(T * 3 + s.p) > -0.2) rect(g, s.x, s.y, s.s > 0.85 ? 2 : 1, s.s > 0.85 ? 2 : 1, s.s > 0.6 ? P.white : P.grey);
    }
    for (const c of clouds) {
      const x = Math.round(((c.x - camX * 0.15) % (W + 120) + W + 120) % (W + 120)) - 60;
      rect(g, x, c.y, c.w, 6, day ? P.white : P.slate);
      rect(g, x + 6, c.y - 4, c.w - 12, 4, day ? P.white : P.slate);
      rect(g, x - 4, c.y + 2, c.w + 8, 4, day ? '#dfeefb' : P.dark);
    }
    const mx = -Math.round(camX * 0.3) % TILE;
    for (let x = mx - TILE; x < W; x += TILE) g.drawImage(mountains, x, L.ground - 112);
    const hx = -Math.round(camX * 0.6) % TILE;
    for (let x = hx - TILE; x < W; x += TILE) g.drawImage(hills, x, L.ground - 72);
  }
  function drawGround(camX) {
    const gy = L.ground;
    const off = -Math.round(camX) % 16;
    for (let x = off - 16; x < W; x += 16) {
      rect(g, x, gy, 16, 5, P.grass);
      rect(g, x, gy, 16, 1, P.lime);
      rect(g, x, gy + 5, 16, 2, P.teal);
      for (let y = gy + 7, row = 0; y < H; y += 8, row++) {
        const ix = Math.floor((x - off + Math.round(camX)) / 16);
        rect(g, x, y, 16, 8, (ix + row) % 2 ? P.plum : '#73275d');
        rect(g, x, y, 16, 1, P.red);
        rect(g, x + (row % 2 ? 8 : 0), y, 1, 8, P.red);
      }
    }
  }

  // ---------- HUD ----------
  let cards = 12, hearts = 3;
  function drawHUD(t, a) {
    // 由时间算，别依赖上一帧（渲染时各进程从不同的时间点开始）
    cards = t > 13.8 ? 13 : 12;
    hearts = (t > 11.3 && t < 28.4) || (t > 33.4 && t < 46.2) ? 2 : 3;
    const y0 = Math.round(lerp(-L.hudH - 2, 0, easeOut(a)));
    rect(g, 0, y0, W, L.hudH, P.ink);
    rect(g, 0, y0 + L.hudH - 1, W, 1, P.white);
    const row = (yy) => y0 + yy;
    for (let i = 0; i < 3; i++) heart(g, 6 + i * 9, row(PT ? 6 : 8), i < hearts);
    // 复习卡数
    rect(g, 40, row(PT ? 5 : 7), 7, 9, P.white); rect(g, 41, row(PT ? 6 : 8), 5, 1, P.slate); rect(g, 41, row(PT ? 9 : 11), 5, 1, P.slate);
    text(g, `×${cards}`, 50, row(PT ? 3 : 5), { color: P.white });
    const cd = t < 20.55 ? 13 : 12;
    if (PT) {
      text(g, 'WORLD ' + world(t), W - 6, row(3), { color: P.white, align: 'right' });
      text(g, `考试倒计时 ${cd} 天`, 6, row(18), { color: P.orange, size: 12 });
      text(g, 'CoursePilot', W - 6, row(18), { color: P.gold, align: 'right' });
    } else {
      text(g, `考试倒计时 ${cd} 天`, 94, row(5), { color: P.orange });
      text(g, 'CoursePilot', W / 2 + 40, row(5), { color: P.gold, align: 'center' });
      text(g, 'WORLD ' + world(t), W - 8, row(5), { color: P.white, align: 'right' });
    }
  }
  const world = (t) => (t < 28.5 ? '1-1' : t < 46 ? '1-2' : t < 62 ? '1-3' : t < 80 ? '1-4' : t < 98 ? '1-5' : '1-6');

  // ---------- 字幕：游戏对话框 ----------
  function wrap(s, maxW) {
    const out = [];
    for (const para of s.split('\n')) {
      let cur = '';
      for (const ch of [...para]) {
        if (textW(cur + ch) > maxW && cur) { out.push(cur); cur = ch.trim() ? ch : ''; } else cur += ch;
      }
      if (cur) out.push(cur);
    }
    return out;
  }
  const subLines = narr.map((l) => ({ ...l, lines: wrap(l.sub, L.box.w - (PT ? 58 : 60)) }));
  function drawDialog(t) {
    const l = subLines.find((x) => t >= x.start - 0.1 && t <= x.end + 0.25);
    if (!l || !A.subs) return;
    const b = L.box;
    panel(g, b.x, b.y, b.w, b.h, { fill: P.ink, border: P.white, inner: P.slate });
    // 头像
    panel(g, b.x + 6, b.y + 7, 30, 30, { fill: P.dark, border: P.grey, inner: P.dark });
    drawClawd(g, b.x + 21, b.y + 28, { s: 1, pose: Math.floor(t * 4) % 2 ? 'idle' : 'idle', blink: (t % 3) > 2.85 });
    const total = l.lines.reduce((n, s) => n + [...s].length, 0);
    const shown = Math.floor(prog(t, l.start, l.start + Math.max(0.6, (l.end - l.start) * 0.72)) * total);
    let left = shown;
    l.lines.forEach((s, i) => {
      text(g, s, b.x + 44, b.y + 7 + i * 15, { color: i === 0 ? P.white : P.white, chars: left });
      left -= [...s].length;
    });
    if (shown >= total && Math.floor(t * 3) % 2 === 0) text(g, '▼', b.x + b.w - 14, b.y + b.h - 15, { size: 8, color: P.white });
  }

  // =============== 片头 ===============
  const START = 4.5;
  cue(1.0, 'logo');
  cue(START, 'start');
  function title(t) {
    drawParallax(t * 10, 'night');
    drawGround(t * 10);
    const sc = PT ? 3 : 4;
    const ly = PT ? 120 : 52;
    const k = bounce(prog(t, 0.9, 1.7));
    const yy = Math.round(lerp(-80, ly, k));
    text(g, 'CoursePilot', W / 2, yy, { scale: sc, color: P.gold, outline: P.ink, shadow: P.orange, align: 'center' });
    const sub = prog(t, 1.6, 2.0);
    if (sub > 0) {
      text(g, 'Clawd 的学习大冒险', W / 2, yy + (PT ? 46 : 58), { scale: PT ? 1 : 2, color: P.white, outline: P.ink, align: 'center', chars: Math.ceil(sub * 12) });
    }
    if (t > 2.1) {
      const vx = W / 2 + (PT ? 70 : 128), vy = yy - (PT ? 12 : 16);
      panel(g, vx - 2, vy - 2, 40, 14, { fill: P.ice, border: P.ink, inner: P.ice });
      text(g, 'v0.5.0', vx + 18, vy, { size: 8, color: P.ink, align: 'center' });
    }
    const blink = t < 4.1 ? Math.floor(t * 2) % 2 === 0 : Math.floor(t * 12) % 2 === 0;
    if (t > 2.4 && blink) text(g, 'PRESS START', W / 2, PT ? 270 : 150, { color: P.white, outline: P.ink, align: 'center', scale: PT ? 1 : 1 });
    // Clawd 在地上蹦
    const cx = PT ? W / 2 : W / 2 + 130;
    const hop = t > 3.2 && t < 3.8 ? Math.sin(Math.PI * prog(t, 3.2, 3.8)) * 26 : 0;
    const bob = Math.floor(t * 3) % 2;
    drawClawd(g, cx, L.ground - Math.round(hop), { s: 3, pose: hop > 0 ? 'jump' : t > 2.6 && t < 3.2 ? 'wave' : 'idle', frame: Math.floor(t * 6), blink: t % 2.7 > 2.6, squash: hop === 0 ? bob * 0 : 0 });
    if (t > START) {
      const k2 = prog(t, START, START + 0.12);
      if (k2 < 1) { g.fillStyle = `rgba(255,255,255,${1 - k2})`; g.fillRect(0, 0, W, H); }
      iris(g, W, H, cx, L.ground - 10, lerp(Math.max(W, H), 0, easeInOut(prog(t, START + 0.15, START + 0.65))));
    }
  }
  cue(3.2, 'jump');

  // =============== 关卡标题卡 ===============
  function worldCard(t, name, sub) {
    rect(g, 0, 0, W, H, '#000');
    text(g, name, W / 2, H / 2 - 40, { scale: 2, color: P.white, align: 'center' });
    text(g, sub, W / 2, H / 2 - 8, { scale: 2, color: P.gold, align: 'center' });
    drawClawd(g, W / 2 - 18, H / 2 + 44, { s: 1, pose: 'idle' });
    text(g, '×  3', W / 2 - 4, H / 2 + 32, { color: P.white });
  }

  // =============== 第一关：考试模式 ===============
  const L1 = 7.2;
  // Clawd 的走位（世界坐标）
  const BLOCK_X = PT ? 160 : 300;
  const run = [
    [7.3, 40, 'idle'], [8.2, BLOCK_X + 8, 'run'], [8.9, BLOCK_X + 8, 'jumpHit'], [12.8, BLOCK_X + 8, 'idle'],
    [14.2, BLOCK_X + 200, 'run'], [17.0, BLOCK_X + 200, 'idle'], [17.7, BLOCK_X + 340, 'hop'],
    [19.4, BLOCK_X + 480, 'run'], [22.7, BLOCK_X + 480, 'idle'], [23.8, BLOCK_X + 610, 'run'], [30, BLOCK_X + 610, 'idle'],
  ];
  function clawdState(t) {
    let i = run.findIndex((k) => k[0] > t);
    if (i <= 0) i = i === 0 ? 1 : run.length - 1;
    const [ta, xa] = run[i - 1], [tb, xb, mode] = run[i];
    const k = prog(t, ta, tb);
    let x = lerp(xa, xb, mode === 'run' ? k : mode === 'hop' ? easeInOut(k) : k);
    let y = L.ground, pose = 'idle';
    if (mode === 'run' && k < 1) pose = 'run';
    if (mode === 'jumpHit' && k < 1) {
      // 起跳顶方块：0.3 秒上去、0.3 秒下来
      const jt = t - ta;
      if (jt < 0.7) { const h = 4 * 52 * (jt / 0.7) * (1 - jt / 0.7); y -= h; pose = 'jump'; }
    }
    if (mode === 'hop' && k < 1) { y -= Math.sin(Math.PI * k) * 46; pose = 'jump'; }
    return { x, y, pose };
  }
  cue(8.2, 'jump');
  cue(8.55, 'bump');
  // 填空题面板
  const quiz = PT
    ? [['第 4 题 · 填空', 8, P.grey], ['学习率太大，参数会在', 12, P.chalk], ['谷底两侧来回', 12, P.chalk, 'b1'], ['所以要把学习率调', 12, P.chalk, 'b2']]
    : [['第 4 题 · 填空', 8, P.grey], ['学习率太大，参数会在谷底两侧来回', 12, P.chalk, 'b1'], ['所以要把学习率调', 12, P.chalk, 'b2']];
  const QR = PT ? { x: 12, y: 48, w: W - 24, h: 104 } : { x: 70, y: 32, w: 340, h: 82 };
  const QT = { open: 8.65, b1: 9.9, ok1: 10.7, wrong: 11.3, ok2: 12.0, stamp: 12.6, fly: 13.2, land: 13.8 };
  cue(QT.ok1, 'coin'); cue(QT.wrong, 'hurt'); cue(QT.ok2, 'coin'); cue(QT.stamp, 'stamp'); cue(QT.land, 'card');
  function drawQuiz(t) {
    if (t < QT.open || t > QT.land) return;
    const open = easeOut(prog(t, QT.open, QT.open + 0.25));
    const fly = easeInOut(prog(t, QT.fly, QT.land));
    // 飞向 HUD 的复习卡
    if (t >= QT.fly) {
      const x = lerp(QR.x + QR.w / 2, 44, fly), y = lerp(QR.y + QR.h / 2, 10, fly), s = lerp(1, 0.05, fly);
      const w = Math.max(6, Math.round(QR.w * s * 0.4)), h = Math.max(8, Math.round(QR.h * s * 0.5));
      rect(g, x - w / 2, y - h / 2, w, h, P.white);
      rect(g, x - w / 2 + 1, y - h / 2 + 1, w - 2, 1, P.grass);
      return;
    }
    const w = Math.round(QR.w * open), h = Math.round(QR.h * open);
    const x0 = Math.round(QR.x + (QR.w - w) / 2), y0 = Math.round(QR.y + (QR.h - h) / 2);
    panel(g, x0, y0, w, h, { fill: P.board, border: P.wood, inner: P.woodD });
    if (open < 1) return;
    let yy = QR.y + 8;
    for (const [s, size, col, blank] of quiz) {
      const tw = text(g, s, QR.x + 10, yy, { size, color: col });
      if (blank) {
        const bx = QR.x + 12 + tw, bw = blank === 'b1' ? 30 : 16;
        let val = '', ok = null;
        if (blank === 'b1') { val = t > QT.b1 + 0.3 ? '震荡' : t > QT.b1 ? '震' : ''; ok = t > QT.ok1 ? true : null; }
        else { val = t > QT.ok2 - 0.2 ? '小' : t > QT.wrong - 0.2 ? '大' : ''; ok = t > QT.ok2 ? true : t > QT.wrong ? false : null; }
        const bc = ok === true ? P.lime : ok === false ? P.orange : P.grey;
        rect(g, bx, yy - 1, bw + 4, 15, bc);
        rect(g, bx + 1, yy, bw + 2, 13, P.board);
        if (ok === false && Math.floor(t * 10) % 2) rect(g, bx + 1, yy, bw + 2, 13, P.red);
        text(g, val, bx + 3, yy, { color: ok === true ? P.lime : ok === false ? P.orange : P.white });
        if (ok !== null) text(g, ok ? '✓' : '✗', bx + bw + 8, yy, { color: ok ? P.lime : P.orange });
        if (blank === 'b1' && t > QT.ok1 && t < QT.ok1 + 0.8) text(g, '+100', bx + bw + 20, yy - Math.round((t - QT.ok1) * 20), { size: 8, color: P.gold });
        if (blank === 'b2' && t > QT.ok2 && t < QT.ok2 + 0.8) text(g, '+100', bx + bw + 20, yy - Math.round((t - QT.ok2) * 20), { size: 8, color: P.gold });
      }
      yy += size === 8 ? 14 : 18;
    }
    // 盖章
    if (t > QT.stamp) {
      const k = prog(t, QT.stamp, QT.stamp + 0.18);
      const sc = k < 1 ? 3 - Math.floor(k * 2) : 1;
      const sx = QR.x + QR.w - (PT ? 60 : 70), sy = QR.y + QR.h - (PT ? 30 : 26);
      text(g, '收进复习卡', sx, sy, { color: P.lime, outline: P.ink, scale: sc, align: 'center' });
    }
  }
  // 卡片盒 + Anki 管道
  const BOX_X = BLOCK_X + 150, PIPE_X = BLOCK_X + 280;
  cue(15.1, 'blip'); cue(15.9, 'blip'); cue(16.6, 'pipe'); cue(17.6, 'jump'); cue(17.95, 'land');
  function drawBoxAndPipe(t, camX) {
    const gy = L.ground;
    // 卡片盒：5 格
    const bx = Math.round(BOX_X - camX);
    rect(g, bx, gy - 26, 92, 26, P.woodD);
    rect(g, bx + 2, gy - 24, 88, 22, P.wood);
    for (let i = 0; i < 5; i++) {
      rect(g, bx + 2 + i * 18, gy - 24, 1, 22, P.woodD);
      text(g, String(i + 1), bx + 7 + i * 18, gy - 12, { size: 8, color: P.gold });
    }
    text(g, '卡片盒', bx + 46, gy - 40, { color: P.white, outline: P.ink, align: 'center' });
    // 两张卡从 1 格升到 2 格、从 2 格升到 3 格
    const hopCard = (t0, from, to, col) => {
      const k = prog(t, t0, t0 + 0.6);
      const x = bx + 6 + lerp(from, to, easeInOut(k)) * 18;
      const y = gy - 30 - Math.sin(Math.PI * k) * 18;
      rect(g, Math.round(x), Math.round(y), 10, 12, P.white);
      rect(g, Math.round(x) + 1, Math.round(y) + 2, 8, 1, col);
      if (k > 0 && k < 1) text(g, '良好', Math.round(x) + 5, Math.round(y) - 12, { size: 8, color: P.lime, align: 'center' });
    };
    hopCard(15.1, 0, 1, P.grass);
    hopCard(15.9, 1, 2, P.sky);
    // Anki 管道
    const px = Math.round(PIPE_X - camX);
    rect(g, px, gy - 40, 34, 40, P.grass);
    rect(g, px - 3, gy - 46, 40, 10, P.lime);
    rect(g, px + 4, gy - 40, 4, 40, P.lime);
    rect(g, px - 3, gy - 37, 40, 1, P.teal);
    text(g, '导出 Anki', px + 17, gy - 62, { color: P.white, outline: P.ink, align: 'center' });
    // 一叠卡掉进管道
    for (let i = 0; i < 6; i++) {
      const k = prog(t, 16.4 + i * 0.09, 16.9 + i * 0.09);
      if (k <= 0 || k >= 1) continue;
      const x = lerp(bx + 60, px + 12, k), y = lerp(gy - 40, gy - 50, k) - Math.sin(Math.PI * k) * 30;
      rect(g, Math.round(x), Math.round(y), 9, 11, P.white);
    }
    if (t > 17.0 && t < 18.2) text(g, '牌组 +36', px + 17, gy - 78 - Math.round((t - 17) * 10), { size: 8, color: P.gold, align: 'center' });
  }

  // 第一关后半：考试倒计时小黑板 + 复习书宝箱
  const BOARD_X = BLOCK_X + 520, CHEST_X = BLOCK_X + 640;
  cue(19.9, 'blip'); cue(20.6, 'tick'); cue(24.0, 'chest'); cue(24.5, 'item'); cue(25.3, 'item'); cue(26.1, 'item'); cue(27.3, 'card');
  function drawBoardChest(t, camX) {
    const gy = L.ground;
    // 倒计时小黑板
    const bx = Math.round(BOARD_X - camX);
    rect(g, bx + 8, gy - 30, 3, 30, P.woodD); rect(g, bx + 61, gy - 30, 3, 30, P.woodD);
    panel(g, bx, gy - 78, 72, 50, { fill: P.board, border: P.wood, inner: P.woodD });
    text(g, '离期末还有', bx + 36, gy - 72, { size: 8, color: P.grey, align: 'center' });
    const flip = prog(t, 20.4, 20.7);
    const n = t < 20.55 ? 13 : 12;
    const sh = flip > 0 && flip < 1 ? Math.round(Math.sin(Math.PI * flip) * 6) : 0;
    text(g, String(n), bx + 30, gy - 60 + sh, { color: P.chalk, scale: 2, align: 'center' });
    text(g, '天', bx + 52, gy - 50, { color: P.chalk });
    // 宝箱
    const cx = Math.round(CHEST_X - camX);
    const open = prog(t, 24.0, 24.25);
    rect(g, cx, gy - 18, 34, 18, P.woodD); rect(g, cx + 1, gy - 17, 32, 16, P.wood);
    rect(g, cx + 15, gy - 12, 4, 5, P.gold);
    if (open < 1) { rect(g, cx - 1, gy - 28, 36, 11, P.woodD); rect(g, cx, gy - 27, 34, 9, '#a0522d'); }
    else {
      rect(g, cx - 1, gy - 34, 36, 6, P.woodD);
      // 光
      if (t < 27.4) for (let i = 0; i < 5; i++) rect(g, cx + 4 + i * 6, gy - 50 - (i % 2) * 8, 2, 30, 'rgba(255,205,117,0.5)');
    }
    const items = [['公式表', 24.5], ['术语表', 25.3], ['三轮复习', 26.1]];
    items.forEach(([name, t0], i) => {
      if (t < t0) return;
      const k = easeOut(prog(t, t0, t0 + 0.5));
      const fly = easeInOut(prog(t, 27.2 + i * 0.08, 27.8 + i * 0.08));
      let x = cx + 17 + (i - 1) * (PT ? 50 : 66) * k, y = gy - 30 - 52 * k - (PT ? i * 0 : 0);
      x = lerp(x, 44 + camX * 0 - 0, fly) ; y = lerp(y, 10, fly);
      if (fly >= 1) return;
      // 卷轴
      rect(g, x - 18, y - 6, 36, 14, P.white); rect(g, x - 20, y - 7, 3, 16, P.wood); rect(g, x + 17, y - 7, 3, 16, P.wood);
      text(g, name, x, y - 5, { size: 8, color: P.ink, align: 'center' });
      if (k < 1) star(g, x + 22, y - 8, P.gold);
    });
    if (t > 26.4 && t < 27.4) text(g, '复习书附录', cx + 17, gy - 118, { color: P.gold, outline: P.ink, align: 'center' });
  }

  function level1(t) {
    const c = clawdState(t);
    const camX = Math.max(0, Math.round(c.x - W * (PT ? 0.5 : 0.36)));
    drawParallax(camX, 'day');
    drawGround(camX);
    const hitT = 8.55;
    const bump = t > hitT && t < hitT + 0.2 ? Math.round(Math.sin(Math.PI * prog(t, hitT, hitT + 0.2)) * 6) : 0;
    qblock(g, Math.round(BLOCK_X - camX), L.ground - 64, { hit: t > hitT, bump });
    if (t > hitT && t < hitT + 0.6) coin(g, Math.round(BLOCK_X - camX) + 5, L.ground - 76 - Math.round(Math.sin(Math.PI * prog(t, hitT, hitT + 0.6)) * 30), t * 12);
    drawBoxAndPipe(t, camX);
    drawBoardChest(t, camX);
    const hurt = t > QT.wrong && t < QT.wrong + 0.8;
    const pose = t > 19.6 && t < 20.4 ? 'wave' : c.pose;
    if (!(hurt && Math.floor(t * 14) % 2)) drawClawd(g, Math.round(c.x - camX), Math.round(c.y), { s: 3, pose, frame: Math.floor(t * 10), blink: t % 2.9 > 2.8 });
    drawQuiz(t);
    hearts = t > QT.wrong ? 2 : 3;
    cards = t > QT.land ? 13 : 12;
  }

  // 通用：一个站着 / 走 / 跳的 Clawd 走位（屏幕坐标）
  function path(t, keys) {
    let i = keys.findIndex((k) => k[0] > t);
    if (i === -1) return { x: keys[keys.length - 1][1], y: keys[keys.length - 1][2], pose: 'idle' };
    if (i === 0) return { x: keys[0][1], y: keys[0][2], pose: 'idle' };
    const [ta, xa, ya] = keys[i - 1], [tb, xb, yb, mode = 'run'] = keys[i];
    const k = prog(t, ta, tb);
    if (mode === 'stay') return { x: xa, y: ya, pose: 'idle' };
    if (mode === 'hop') return { x: lerp(xa, xb, easeInOut(k)), y: lerp(ya, yb, k) - Math.sin(Math.PI * k) * 40, pose: k < 1 ? 'jump' : 'idle' };
    if (mode === 'warp') return { x: k < 0.5 ? xa : xb, y: k < 0.5 ? ya : yb, pose: 'idle', warp: Math.abs(k - 0.5) * 2 };
    return { x: lerp(xa, xb, k), y: lerp(ya, yb, k), pose: k < 1 && Math.abs(xb - xa) > 2 ? 'run' : 'idle' };
  }
  function cl(t, st, extra = {}) {
    if (st.warp !== undefined && st.warp < 0.6) {
      for (let i = 0; i < 6; i++) star(g, Math.round(st.x + Math.cos(i + t * 9) * 20 * (1 - st.warp)), Math.round(st.y - 14 + Math.sin(i + t * 9) * 14 * (1 - st.warp)), P.gold);
      if (st.warp < 0.3) return;
    }
    drawClawd(g, Math.round(st.x), Math.round(st.y), { s: 3, frame: Math.floor(t * 10), blink: t % 3.1 > 3.0, ...st, ...extra });
  }

  // =============== 第二关：数学 Boss ===============
  const L2 = 29.4;
  const BT = { l1: 30.6, wrong: 32.4, strike: 33.4, l3: 34.6, hit1: 35.0, l4: 35.9, hit2: 36.3, verify: 37.2, hit3: 37.6, zoom: 39.0, stomp: 42.1, boom: 42.3, clear: 43.4 };
  cue(L2 + 0.4, 'boss'); cue(BT.l1, 'type', { dur: 0.6 }); cue(BT.wrong, 'type', { dur: 0.6 }); cue(BT.strike, 'hurt');
  cue(BT.l3, 'type', { dur: 0.4 }); cue(BT.hit1, 'shoot'); cue(BT.hit1 + 0.25, 'hit');
  cue(BT.l4, 'type', { dur: 0.3 }); cue(BT.hit2, 'shoot'); cue(BT.hit2 + 0.25, 'hit');
  cue(BT.verify, 'coin'); cue(BT.hit3, 'shoot'); cue(BT.hit3 + 0.25, 'hit');
  cue(BT.stomp - 0.5, 'jump'); cue(BT.stomp, 'hit'); cue(BT.boom, 'boom'); cue(BT.clear, 'clear');
  const bossX = PT ? W * 0.7 : W * 0.76, bossY = PT ? L.ground - 70 : L.ground - 60;
  const clX = PT ? W * 0.24 : W * 0.18;
  const lines2 = [
    [BT.l1, '∫ x² dx  (0 → 1) = ?', P.ink],
    [BT.wrong, '= x²/2 = 1/2', P.ink, 'wrong'],
    [BT.l3, '= x³/3 |₀¹', P.ink],
    [BT.l4, '= 1/3', P.teal],
  ];
  function level2(t) {
    drawParallax((t - L2) * 6, 'dusk');
    drawGround((t - L2) * 6);
    const hp = t < BT.hit1 + 0.25 ? 1 : t < BT.hit2 + 0.25 ? 0.55 : t < BT.hit3 + 0.25 ? 0.22 : t < BT.stomp ? 0.08 : 0;
    // Boss：一个会飘的大积分号
    if (t < BT.boom + 0.9) {
      const dead = prog(t, BT.boom, BT.boom + 0.9);
      const bob = Math.round(Math.sin(t * 3) * 4);
      const shake = (t > BT.hit1 + 0.25 && t < BT.hit1 + 0.5) || (t > BT.hit2 + 0.25 && t < BT.hit2 + 0.5) || (t > BT.hit3 + 0.25 && t < BT.hit3 + 0.5) || (t > BT.stomp && t < BT.boom) ? (Math.floor(t * 30) % 2 ? 3 : -3) : 0;
      if (dead === 0 || Math.floor(t * 20) % 2) {
        const flash = shake !== 0 && Math.floor(t * 20) % 2;
        text(g, '∫', bossX + shake, bossY - 64 + bob, { scale: PT ? 6 : 7, color: flash ? P.white : '#7c5cbf', outline: P.ink, align: 'center' });
        rect(g, bossX - 10 + shake, bossY - 30 + bob, 5, 5, P.white); rect(g, bossX + 4 + shake, bossY - 32 + bob, 5, 5, P.white);
        rect(g, bossX - 8 + shake, bossY - 28 + bob, 2, 3, P.ink); rect(g, bossX + 6 + shake, bossY - 30 + bob, 2, 3, P.ink);
      }
      if (dead > 0) for (let i = 0; i < 14; i++) { const a = i * 0.45; rect(g, Math.round(bossX + Math.cos(a) * 60 * dead), Math.round(bossY - 20 + Math.sin(a) * 50 * dead), 4, 4, i % 2 ? P.gold : P.orange); }
    }
    // Boss 血条
    const by = L.hudH + 6;
    const bw = PT ? W - 40 : 200, bx = PT ? 20 : W - bw - 14;
    text(g, 'BOSS  ∫ x² dx', bx, by, { size: 8, color: P.white, outline: P.ink });
    rect(g, bx, by + 12, bw, 7, P.ink); rect(g, bx + 1, by + 13, Math.round((bw - 2) * hp), 5, P.red);
    // 方格草稿纸
    const zoom = easeInOut(prog(t, BT.zoom, BT.zoom + 0.6)) * (1 - easeInOut(prog(t, BT.stomp - 0.9, BT.stomp - 0.4)));
    const pw0 = PT ? W - 28 : 210, ph0 = PT ? 92 : 96;
    const pw = Math.round(lerp(pw0, PT ? W - 20 : 300, zoom)), ph = Math.round(lerp(ph0, PT ? 120 : 130, zoom));
    const px = Math.round(lerp(PT ? 14 : 18, (W - pw) / 2, zoom)), py = Math.round(lerp(by + (PT ? 26 : 26), PT ? 110 : 44, zoom));
    if (t > L2 + 0.8 && t < BT.clear) {
      rect(g, px - 2, py - 2, pw + 4, ph + 4, P.ink);
      rect(g, px, py, pw, ph, '#f7f6ee');
      for (let x = px + 8; x < px + pw; x += 8) rect(g, x, py, 1, ph, '#d8e3ec');
      for (let y = py + 8; y < py + ph; y += 8) rect(g, px, y, pw, 1, '#d8e3ec');
      text(g, '草稿纸', px + pw - 4, py + ph - 12, { size: 8, color: P.slate, align: 'right' });
      lines2.forEach(([t0, s, col, wrong], i) => {
        if (t < t0) return;
        const n = Math.floor((t - t0) * 24);
        const yy = py + 6 + i * 20;
        const w = text(g, s, px + 8, yy, { color: col, chars: n });
        if (wrong && t > BT.strike) {
          const k = prog(t, BT.strike, BT.strike + 0.25);
          rect(g, px + 6, yy + 6, Math.round((w + 4) * k), 2, P.red);
          if (zoom > 0.5) text(g, '划掉，留着', px + w + 16, yy, { size: 8, color: P.red });
        }
      });
      if (t > BT.verify) {
        const k = prog(t, BT.verify, BT.verify + 0.2);
        const sc = k < 1 ? 2 : 1;
        panel(g, px + pw - 78, py + 6, 72, 16, { fill: P.grass, border: P.ink, inner: P.grass });
        text(g, '计算引擎 ✓', px + pw - 42, py + 8, { size: 8, color: P.white, align: 'center', scale: sc > 1 ? 1 : 1 });
      }
    }
    // 子弹：一行算式飞向 Boss
    for (const th of [BT.hit1, BT.hit2, BT.hit3]) {
      const k = prog(t, th, th + 0.25);
      if (k > 0 && k < 1) {
        const x = lerp(clX + 30, bossX - 20, k), y = lerp(L.ground - 20, bossY - 30, k);
        rect(g, Math.round(x) - 6, Math.round(y) - 2, 12, 4, P.gold); rect(g, Math.round(x) - 12, Math.round(y) - 1, 6, 2, P.orange);
      }
      if (t > th + 0.25 && t < th + 0.9) text(g, '-' + (th === BT.hit1 ? 45 : th === BT.hit2 ? 33 : 14), bossX + 30, bossY - 70 - Math.round((t - th) * 30), { color: P.gold, outline: P.ink });
    }
    // Clawd
    const keys = [[L2, clX, L.ground], [BT.stomp - 0.5, clX, L.ground, 'stay'], [BT.stomp, bossX - 6, bossY - 10, 'hop'], [BT.stomp + 0.5, bossX - 60, L.ground, 'hop'], [60, bossX - 60, L.ground, 'stay']];
    const st = path(t, keys);
    const hurt = t > BT.strike && t < BT.strike + 0.6 && Math.floor(t * 14) % 2;
    if (!hurt) cl(t, st, { pose: t > BT.clear ? (Math.floor(t * 4) % 2 ? 'wave' : 'jump') : st.pose });
    if (t > BT.clear) {
      text(g, 'BOSS CLEAR!', W / 2, PT ? 150 : 70, { scale: 2, color: P.gold, outline: P.ink, align: 'center' });
      for (let i = 0; i < 10; i++) coin(g, (i * 53 + 20) % W, ((t - BT.clear) * 120 + i * 37) % (L.ground - 20), t * 10 + i);
    }
    hearts = t > BT.strike ? 2 : 3;
  }

  // =============== 第三关：钻水管进 Obsidian ===============
  const L3 = 47.2;
  const T3 = { dive: 49.0, under: 49.6, items: 50.0, link: 52.4, touch: 53.4, video: 53.6, ai: 57.4, lock: 58.6, toggle: 59.6 };
  cue(T3.dive, 'pipe'); cue(T3.items, 'item'); cue(50.5, 'item'); cue(51.0, 'item'); cue(T3.touch, 'coin'); cue(T3.video, 'warp'); cue(T3.lock, 'blip'); cue(T3.toggle, 'tick');
  function level3(t) {
    const pipeX = PT ? W * 0.55 : W * 0.5;
    if (t < T3.under) {
      drawParallax((t - L3) * 40, 'day');
      drawGround((t - L3) * 40);
      const px = Math.round(pipeX);
      rect(g, px - 17, L.ground - 40, 34, 40, '#7c5cbf');
      rect(g, px - 20, L.ground - 46, 40, 10, '#a78bfa');
      rect(g, px - 13, L.ground - 40, 4, 40, '#a78bfa');
      text(g, 'Obsidian', px, L.ground - 64, { color: P.white, outline: P.ink, align: 'center' });
      const keys = [[L3, W * 0.12, L.ground], [48.4, pipeX - 30, L.ground], [48.8, pipeX, L.ground - 46, 'hop'], [T3.under, pipeX, L.ground + 4, 'run']];
      const st = path(t, keys);
      // 钻进去：从水管口往下沉，被水管挡住
      g.save();
      if (t > 48.8) { g.beginPath(); g.rect(0, 0, W, L.ground - 46); g.clip(); }
      cl(t, st);
      g.restore();
      return;
    }
    // 地下：紫色的库
    drawParallax((t - T3.under) * 8, 'cave');
    for (let x = 0; x < W; x += 16) { rect(g, x, L.ground, 16, H - L.ground, '#2b1840'); rect(g, x, L.ground, 16, 2, '#7c5cbf'); rect(g, x, L.ground + 2, 1, 14, '#3d2260'); }
    // 库：一个紫色的大箱
    const vx = PT ? W * 0.62 : W * 0.66, vy = L.ground;
    rect(g, vx - 44, vy - 40, 88, 40, '#3d2260'); rect(g, vx - 42, vy - 38, 84, 36, '#5b3b8c');
    text(g, 'Obsidian 库', vx, vy - 56, { color: '#e9d5ff', outline: P.ink, align: 'center' });
    const kinds = [['笔记', P.white], ['图片', P.sky], ['课件页', P.gold]];
    kinds.forEach(([name, col], i) => {
      const t0 = T3.items + i * 0.5;
      const k = prog(t, t0, t0 + 0.6);
      if (k <= 0) return;
      const x = lerp(vx - 60 + i * 30, vx - 24 + i * 22, k), y = lerp(-10, vy - 28, easeOut(k));
      rect(g, Math.round(x), Math.round(y), 14, 16, col); rect(g, Math.round(x) + 2, Math.round(y) + 4, 10, 1, P.slate); rect(g, Math.round(x) + 2, Math.round(y) + 8, 8, 1, P.slate);
      if (k < 1) text(g, name, Math.round(x) + 7, Math.round(y) - 12, { size: 8, color: P.white, align: 'center' });
    });
    // 链接：coursepilot:// 一点，视频跳回那一秒
    const lx = PT ? W * 0.3 : W * 0.34;
    if (t > T3.link && t < T3.touch) {
      const bob = Math.round(Math.sin(t * 5) * 3);
      text(g, '🔗', lx, L.ground - 70 + bob, { color: P.gold, align: 'center' });
      text(g, 'coursepilot://', lx, L.ground - 86 + bob, { size: 8, color: P.ice, outline: P.ink, align: 'center' });
    }
    if (t > T3.video && t < T3.ai + 0.2) {
      const k = easeOut(prog(t, T3.video, T3.video + 0.3));
      const vw = Math.round((PT ? 200 : 180) * k), vh = Math.round((PT ? 110 : 96) * k);
      const x0 = Math.round((PT ? W / 2 : W * 0.38) - vw / 2), y0 = PT ? 70 : 34;
      panel(g, x0, y0, vw, vh, { fill: P.board, border: P.white, inner: P.slate });
      if (k >= 1) {
        text(g, '学习率过大，', x0 + 12, y0 + 14, { color: P.chalk });
        text(g, '会在谷底两侧来回震荡', x0 + 12, y0 + 30, { color: P.chalk });
        const jp = easeInOut(prog(t, T3.video + 0.5, T3.video + 1.2));
        rect(g, x0 + 10, y0 + vh - 20, vw - 20, 3, P.slate);
        rect(g, x0 + 10, y0 + vh - 20, Math.round((vw - 20) * lerp(0.15, 0.48, jp)), 3, P.lime);
        rect(g, x0 + 10 + Math.round((vw - 20) * lerp(0.15, 0.48, jp)) - 2, y0 + vh - 22, 5, 7, P.gold);
        text(g, jp < 1 ? '03:40 → 12:48' : '▶ 12:48', x0 + 12, y0 + vh - 15, { size: 8, color: P.white });
      }
    }
    // 本机 AI：一台小电脑探头看笔记（只读，默认关）
    if (t > T3.ai) {
      const k = easeOut(prog(t, T3.ai, T3.ai + 0.6));
      const ax = Math.round(lerp(W + 30, PT ? W * 0.22 : W * 0.3, k)), ay = L.ground;
      rect(g, ax - 14, ay - 30, 28, 22, P.grey); rect(g, ax - 12, ay - 28, 24, 16, P.ink);
      rect(g, ax - 7, ay - 23, 3, 3, P.lime); rect(g, ax + 4, ay - 23, 3, 3, P.lime); rect(g, ax - 4, ay - 17, 8, 1, P.lime);
      rect(g, ax - 3, ay - 8, 6, 4, P.grey); rect(g, ax - 10, ay - 4, 20, 4, P.slate);
      text(g, '本机 AI', ax, ay - 44, { size: 8, color: P.white, outline: P.ink, align: 'center' });
      if (t > T3.lock) {
        panel(g, ax + 20, ay - 62, 52, 16, { fill: P.ink, border: P.gold, inner: P.ink });
        text(g, '🔒 只读', ax + 46, ay - 60, { size: 8, color: P.gold, align: 'center' });
      }
      if (t > T3.toggle) {
        const tx = ax + 20, ty = ay - 40;
        rect(g, tx, ty, 22, 10, P.slate); rect(g, tx + 1, ty + 1, 8, 8, P.white);
        text(g, '默认关', tx + 26, ty, { size: 8, color: P.white });
      }
    }
    const keys = [[T3.under, PT ? W * 0.5 : W * 0.5, -10], [T3.under + 0.5, PT ? W * 0.5 : W * 0.5, L.ground, 'run'], [T3.link + 0.4, lx + 30, L.ground], [T3.touch, lx, L.ground - 40, 'hop'], [T3.touch + 0.4, lx - 10, L.ground, 'hop'], [T3.ai + 1.0, lx - 10, L.ground, 'stay'], [80, lx - 10, L.ground, 'stay']];
    const st = path(t, keys);
    cl(t, st, { pose: t > T3.ai + 0.6 && t < T3.ai + 1.6 ? 'wave' : st.pose });
  }

  // =============== 第四关：捡道具 ===============
  const L4 = 63.4;
  const T4 = { a: 64.9, b: 65.9, c: 66.9, shelf: 67.4, bv: 69.4, n1: 70.4, n2: 71.4, srt: 74.4, merge: 75.4, done: 76.2 };
  [T4.a, T4.b, T4.c, T4.bv].forEach((x) => { cue(x - 0.35, 'jump'); cue(x, 'item'); });
  cue(T4.shelf, 'card'); cue(T4.n1, 'blip'); cue(T4.n2, 'blip'); cue(T4.merge, 'zap'); cue(T4.done, 'coin');
  function level4(t) {
    const speed = 80;
    const camX = Math.round(Math.min(t - L4, 13) * speed);
    drawParallax(camX, 'day');
    drawGround(camX);
    const cx = PT ? W * 0.35 : W * 0.3;
    const caps = [['学习通', P.orange, T4.a], ['小鹅通', P.gold, T4.b], ['B站收藏夹', '#fb7299', T4.c]];
    caps.forEach(([name, col, th], i) => {
      const wx = cx + (th - L4) * speed;
      const x = Math.round(wx - camX);
      if (t < th) {
        const bob = Math.round(Math.sin(t * 4 + i) * 3);
        const w = textW(name) + 12;
        panel(g, x - w / 2, L.ground - 74 + bob, w, 18, { fill: col, border: P.white, inner: col });
        text(g, name, x, L.ground - 71 + bob, { color: P.ink, align: 'center' });
      } else {
        // 变成一本书飞到右边的书架
        const k = easeInOut(prog(t, th, T4.shelf + i * 0.15));
        const sx = lerp(x, W - (PT ? 50 : 70) + i * 9, k), sy = lerp(L.ground - 70, L.ground - 46, k);
        rect(g, Math.round(sx), Math.round(sy), 8, 22, col);
        rect(g, Math.round(sx), Math.round(sy) + 4, 8, 1, P.white);
        if (t < th + 0.5) text(g, '+1', x, L.ground - 90 - Math.round((t - th) * 30), { color: P.gold, outline: P.ink });
      }
    });
    // 书架
    if (t > T4.a) {
      const shx = W - (PT ? 58 : 78);
      rect(g, shx - 4, L.ground - 52, PT ? 52 : 64, 4, P.woodD);
      rect(g, shx - 4, L.ground - 24, PT ? 52 : 64, 4, P.woodD);
      text(g, '课程书架', shx + (PT ? 22 : 28), L.ground - 66, { size: 8, color: P.white, outline: P.ink, align: 'center' });
    }
    // B 站链接 → 带时间的笔记
    const bvX = Math.round(cx + (T4.bv - L4) * speed - camX);
    if (t < T4.bv) {
      const bob = Math.round(Math.sin(t * 5) * 3);
      panel(g, bvX - 26, L.ground - 74 + bob, 52, 18, { fill: '#fb7299', border: P.white, inner: '#fb7299' });
      text(g, '🔗 BV 链接', bvX, L.ground - 71 + bob, { size: 8, color: P.white, align: 'center' });
    }
    if (t > T4.bv && t < T4.srt - 0.2) {
      const k = easeOut(prog(t, T4.bv, T4.bv + 0.3));
      const nw = Math.round((PT ? 210 : 220) * k), nh = Math.round(70 * k);
      const nx = Math.round((W - nw) / 2), ny = PT ? 70 : 34;
      panel(g, nx, ny, nw, nh, { fill: P.white, border: P.ink, inner: P.grey });
      if (k >= 1) {
        text(g, 'B 站在线学习 · 只存链接', nx + 8, ny + 6, { size: 8, color: P.slate });
        if (t > T4.n1) { text(g, '03:12', nx + 8, ny + 22, { color: P.grass }); text(g, '梯度指向上坡', nx + 48, ny + 22, { color: P.ink }); }
        if (t > T4.n2) { text(g, '07:40', nx + 8, ny + 40, { color: P.grass }); text(g, '学习率别太大', nx + 48, ny + 40, { color: P.ink }); }
      }
    }
    // 本地视频 + .srt
    if (t > T4.srt - 0.6) {
      const vx = Math.round(PT ? W * 0.62 : W * 0.6), vy = L.ground;
      rect(g, vx - 22, vy - 34, 44, 30, P.ink); rect(g, vx - 20, vy - 32, 40, 26, P.dark);
      text(g, '▶', vx - 3, vy - 26, { color: P.white });
      text(g, '本地视频', vx, vy - 48, { size: 8, color: P.white, outline: P.ink, align: 'center' });
      const sk = prog(t, T4.srt, T4.merge);
      if (t < T4.merge + 0.1) {
        const sx = lerp(vx - 70, vx - 14, easeInOut(sk));
        rect(g, Math.round(sx), vy - 30, 18, 20, P.white); rect(g, Math.round(sx) + 2, vy - 26, 14, 1, P.slate); rect(g, Math.round(sx) + 2, vy - 22, 10, 1, P.slate);
        text(g, '.srt', Math.round(sx) + 9, vy - 18, { size: 8, color: P.ink, align: 'center' });
      }
      if (t > T4.merge && t < T4.merge + 0.4) { for (let i = 0; i < 4; i++) rect(g, vx - 30 + i * 18, vy - 60 + (i % 2) * 6, 3, 14, P.gold); }
      if (t > T4.done) {
        panel(g, vx - 40, vy - 80, 80, 18, { fill: P.grass, border: P.white, inner: P.grass });
        text(g, '直接当文稿 ✓', vx, vy - 77, { size: 8, color: P.white, align: 'center' });
        if (t < T4.done + 0.8) text(g, '跳过识别', vx, vy - 96 - Math.round((t - T4.done) * 10), { size: 8, color: P.gold, outline: P.ink, align: 'center' });
      }
    }
    // Clawd 一路跑，到道具下面起跳
    const jumps = [T4.a, T4.b, T4.c, T4.bv];
    let y = L.ground, pose = t - L4 < 13 ? 'run' : 'idle';
    for (const th of jumps) if (t > th - 0.35 && t < th + 0.35) { const k = prog(t, th - 0.35, th + 0.35); y -= Math.sin(Math.PI * k) * 46; pose = 'jump'; }
    const xx = t - L4 < 13 ? cx : cx + Math.min(1, (t - L4 - 13) / 0.8) * 0;
    cl(t, { x: xx, y, pose: t > T4.done && t < T4.done + 1.2 ? 'wave' : pose });
  }

  // =============== 第五关：技能树 ===============
  const L5 = 81.2;
  const T5 = { s1: 82.6, s2: 83.6, s3: 84.6, ruler: 86.4, cmd: 91.8, type: 92.6, enter: 94.6 };
  [T5.s1, T5.s2, T5.s3].forEach((x) => cue(x, 'levelup'));
  cue(T5.ruler, 'card'); cue(T5.cmd, 'blip'); cue(T5.type, 'type', { dur: 0.7 }); cue(T5.enter, 'warp');
  function level5(t) {
    drawParallax((t - L5) * 10, 'night');
    drawGround((t - L5) * 10);
    // 技能树
    if (t < T5.ruler + 0.4) {
      const fade = 1 - prog(t, T5.ruler, T5.ruler + 0.4);
      const skills = [['画中画', T5.s1], ['A-B 复读', T5.s2], ['定时关', T5.s3]];
      const cx = W / 2, top = PT ? 70 : 40;
      if (fade > 0.5) {
        text(g, '技能树', cx, top, { scale: 2, color: P.gold, outline: P.ink, align: 'center' });
        skills.forEach(([name, th], i) => {
          const x = PT ? cx : cx + (i - 1) * 130, y = PT ? top + 46 + i * 50 : top + 52;
          const on = t > th;
          if (i > 0 && !PT) rect(g, x - 130 + 26, y + 14, 78, 2, on ? P.gold : P.slate);
          if (i > 0 && PT) rect(g, x, y - 22, 2, 18, on ? P.gold : P.slate);
          panel(g, x - 46, y, 92, 30, { fill: on ? P.ink : P.dark, border: on ? P.gold : P.slate, inner: on ? P.orange : P.dark });
          text(g, name, x, y + 8, { color: on ? P.white : P.slate, align: 'center' });
          if (on && t < th + 0.6) text(g, 'LV UP!', x, y - 14 - Math.round((t - th) * 20), { size: 8, color: P.lime, outline: P.ink, align: 'center' });
        });
      }
    }
    // 直尺进度条
    const rx = PT ? 14 : 30, rw = W - rx * 2, ry = PT ? 150 : 100;
    if (t > T5.ruler) {
      const k = easeOut(prog(t, T5.ruler, T5.ruler + 0.5));
      const w = Math.round(rw * k);
      rect(g, rx, ry, w, 22, '#e9d8a6'); rect(g, rx, ry + 22, w, 2, P.woodD);
      for (let x = 0; x < w; x += 6) rect(g, rx + x, ry, 1, x % 30 === 0 ? 10 : 5, P.woodD);
      if (k >= 1) {
        const marks = [[0.08, '章', P.navy], [0.22, '记', P.grass], [0.37, '摘', P.orange], [0.5, '章', P.navy], [0.64, '记', P.grass], [0.81, '章', P.navy]];
        marks.forEach(([f, s, col], i) => {
          if (t < T5.ruler + 0.6 + i * 0.25) return;
          const mx = rx + Math.round(rw * f);
          rect(g, mx - 1, ry - 10, 2, 10, col); panel(g, mx - 7, ry - 24, 14, 14, { fill: col, border: P.white, inner: col });
          text(g, s, mx, ry - 23, { size: 8, color: P.white, align: 'center' });
        });
        // 播放头
        const ph = t < T5.enter ? 0.2 + (t - T5.ruler) * 0.01 : 0.56;
        rect(g, rx + Math.round(rw * ph) - 2, ry - 4, 4, 30, P.gold);
        text(g, t < T5.enter ? '04:10' : '12:30', rx + Math.round(rw * ph), ry + 28, { size: 8, color: P.gold, align: 'center' });
      }
    }
    // ⌘K 命令面板
    if (t > T5.cmd && t < T5.enter + 0.5) {
      const cw = PT ? W - 30 : 240, cx0 = Math.round((W - cw) / 2), cy0 = PT ? 220 : 30 + 0;
      const yy = PT ? cy0 : 130;
      panel(g, cx0, yy, cw, 54, { fill: P.white, border: P.ink, inner: P.grey });
      panel(g, cx0 + 6, yy + 6, 26, 16, { fill: P.ink, border: P.ink, inner: P.ink });
      text(g, '⌘K', cx0 + 19, yy + 8, { size: 8, color: P.white, align: 'center' });
      const q = '12:30';
      const n = Math.floor((t - T5.type) * 8);
      text(g, t > T5.type ? q : '搜所有课程…', cx0 + 38, yy + 8, { color: t > T5.type ? P.ink : P.slate, chars: t > T5.type ? n : undefined });
      if (t > T5.type + 0.7) {
        rect(g, cx0 + 4, yy + 30, cw - 8, 18, t > T5.enter - 0.2 ? '#cfe8d8' : '#e8eef2');
        text(g, '跳到 12:30 · 第 3 讲 梯度下降', cx0 + 10, yy + 33, { size: 8, color: P.ink });
        text(g, '↵', cx0 + cw - 12, yy + 33, { size: 8, color: P.slate });
      }
    }
    // Clawd：在技能树下面，后来站上直尺，最后传送到 12:30
    const keys = [[L5, W * 0.2, L.ground], [T5.ruler + 0.6, W * 0.2, L.ground, 'stay'], [T5.ruler + 1.1, rx + rw * 0.22, ry, 'hop'], [T5.ruler + 2.6, rx + rw * 0.3, ry, 'run'], [T5.enter, rx + rw * 0.3, ry, 'stay'], [T5.enter + 0.5, rx + rw * 0.56, ry, 'warp'], [99, rx + rw * 0.56, ry, 'stay']];
    const st = path(t, keys);
    const glow = [T5.s1, T5.s2, T5.s3].some((x) => t > x && t < x + 0.4);
    cl(t, st, { color: glow && Math.floor(t * 16) % 2 ? P.gold : P.clawd, pose: t > T5.enter + 0.6 && t < T5.enter + 1.6 ? 'wave' : st.pose });
  }

  // =============== 第六关：清小怪 + 书架 ===============
  const L6 = 99.2;
  const bugs = [['78% 重下', 100.6], ['译文覆盖', 101.8], ['斜杠判错', 103.0]];
  bugs.forEach(([, th]) => { cue(th - 0.35, 'jump'); cue(th, 'stomp'); });
  cue(104.7, 'card_in'); cue(105.6, 'tick'); [0,1,2,3,4,5].forEach((i) => cue(106.5 + i * 0.08, 'blip')); cue(107.4, 'jump'); cue(107.8, 'land'); cue(108.0, 'item');
  function level6(t) {
    const camX = Math.round((Math.min(t, 104.2) - L6) * 30);
    drawParallax(camX, 'day');
    drawGround(camX);
    const cx = PT ? W * 0.3 : W * 0.28;
    bugs.forEach(([name, th], i) => {
      const startX = W + 20 + i * 70;
      const bx = Math.round(lerp(startX, cx + 22, prog(t, th - 1.4 - i * 0.2, th)));
      if (t > th + 0.6) return;
      if (t > th) { // 被踩扁
        rect(g, cx + 12, L.ground - 4, 22, 4, P.grass);
        text(g, '+500', cx + 24, L.ground - 30 - Math.round((t - th) * 30), { size: 8, color: P.gold, outline: P.ink, align: 'center' });
        return;
      }
      const step = Math.floor(t * 8) % 2;
      rect(g, bx - 10, L.ground - 14, 20, 12, P.red); rect(g, bx - 8, L.ground - 16, 16, 4, P.red);
      rect(g, bx - 6, L.ground - 12, 3, 3, P.white); rect(g, bx + 3, L.ground - 12, 3, 3, P.white);
      rect(g, bx - 9 + step, L.ground - 2, 3, 2, P.ink); rect(g, bx + 6 - step, L.ground - 2, 3, 2, P.ink);
      text(g, name, bx, L.ground - 30, { size: 8, color: P.white, outline: P.ink, align: 'center' });
    });
    let y = L.ground, pose = t < 104.2 ? 'run' : 'idle';
    for (const [, th] of bugs) if (t > th - 0.35 && t < th + 0.3) { const k = prog(t, th - 0.35, th + 0.3); y -= Math.sin(Math.PI * k) * 40; pose = 'jump'; }
    const sh = drawShelf(t);
    // 课程库打开时先退到面板外面
    let x = PT ? cx : lerp(cx, 34, easeInOut(prog(t, 104.2, 104.6)));
    if (!PT && t > 104.2 && t < 104.6) pose = 'run';
    if (sh && t > 107.4) {
      // 跳上书架顶，站在第一本书上面
      const k = prog(t, 107.4, 107.8);
      x = lerp(PT ? cx : 34, sh.topX, easeInOut(k));
      y = lerp(L.ground, sh.topY, k) - Math.sin(Math.PI * k) * 40;
      pose = k < 1 ? 'jump' : t > 108.0 && t < 109.0 ? 'wave' : 'idle';
    }
    cl(t, { x, y, pose });
  }

  // 课程库：先是网格，切到「书架」后卡片变成书立在架上（照 0.5.0 的书架样式）
  const COURSES = [['机器学习导论', 9, P.red], ['线性代数的本质', 6, P.grass], ['操作系统', 12, P.orange], ['宏观经济学', 12, '#7c5cbf'], ['日语N3语法', 44, '#fb7299'], ['数据结构与算法', 40, P.navy]];
  function drawShelf(t) {
    if (t < 104.6) return null;
    const LP = PT ? { x: 12, y: 54, w: W - 24, h: 262 } : { x: 64, y: 30, w: 352, h: 170 };
    const k0 = easeOut(prog(t, 104.6, 104.95));
    const ph = Math.round(LP.h * k0);
    panel(g, LP.x, LP.y + Math.round((LP.h - ph) / 2), LP.w, ph, { fill: P.ink, border: P.white, inner: P.slate });
    if (k0 < 1) return null;
    text(g, '课程库', LP.x + 10, LP.y + 8, { color: P.white });
    // 网格 | 书架 切换
    const shelfOn = t > 105.6;
    const tw = 34, tx = LP.x + LP.w - tw * 2 - 10, ty = LP.y + 7;
    rect(g, tx - 1, ty - 1, tw * 2 + 2, 16, P.grey);
    rect(g, tx, ty, tw, 14, shelfOn ? P.ink : P.gold); rect(g, tx + tw, ty, tw, 14, shelfOn ? P.gold : P.ink);
    text(g, '网格', tx + tw / 2, ty + 3, { size: 8, color: shelfOn ? P.grey : P.ink, align: 'center' });
    text(g, '书架', tx + tw * 1.5, ty + 3, { size: 8, color: shelfOn ? P.ink : P.grey, align: 'center' });
    if (t > 105.6 && t < 105.9) rect(g, tx + tw - 2, ty - 3, 4, 20, P.white);
    // 书架的木板和背板
    const bw = PT ? 30 : 30, gap = PT ? 7 : 16, bh = PT ? 172 : 124;
    const rowW = COURSES.length * bw + (COURSES.length - 1) * gap;
    const bx0 = Math.round(LP.x + (LP.w - rowW) / 2), base = LP.y + LP.h - 16;
    const wood = prog(t, 105.8, 106.2);
    if (wood > 0) {
      rect(g, LP.x + 8, base - bh - 10, Math.round((LP.w - 16) * wood), bh + 10, '#3a2414');
      rect(g, LP.x + 6, base, Math.round((LP.w - 12) * wood), 6, P.wood);
      rect(g, LP.x + 6, base + 6, Math.round((LP.w - 12) * wood), 2, P.woodD);
    }
    // 卡片 → 书
    const cols = 3, cw = Math.floor((LP.w - 20 - 2 * 8) / cols), chh = PT ? 90 : 56;
    let first = null;
    COURSES.forEach(([name, n, col], i) => {
      const r0 = { x: LP.x + 10 + (i % cols) * (cw + 8), y: LP.y + 30 + Math.floor(i / cols) * (chh + 10), w: cw, h: chh };
      const r1 = { x: bx0 + i * (bw + gap), y: base - bh, w: bw, h: bh };
      const m = easeInOut(prog(t, 105.8 + i * 0.08, 106.5 + i * 0.08));
      const land = t > 106.5 + i * 0.08 ? Math.round(Math.sin(Math.PI * prog(t, 106.5 + i * 0.08, 106.75 + i * 0.08)) * -5) : 0;
      // 被拿出来的那本往上抽出一截
      const pull = i === 0 ? Math.round(easeOut(prog(t, 107.9, 108.2)) * 22) : 0;
      const x = Math.round(lerp(r0.x, r1.x, m)), y = Math.round(lerp(r0.y, r1.y, m)) + land - pull;
      const w = Math.round(lerp(r0.w, r1.w, m)), h = Math.round(lerp(r0.h, r1.h, m));
      if (m < 0.5) {
        // 网格里的卡片：上半是黑板封面，写着讲数
        rect(g, x, y, w, h, P.white);
        rect(g, x + 2, y + 2, w - 4, Math.round(h * 0.62), P.board);
        text(g, String(n), x + 8, y + 6, { color: col, scale: 2 });
        text(g, '讲', x + 8 + textW(String(n)) * 2 + 4, y + 14, { size: 8, color: P.chalk });
        text(g, name, x + 4, y + Math.round(h * 0.62) + 5, { size: 8, color: P.ink });
      } else {
        // 书脊：竖写书名，底下是讲数
        rect(g, x, y, w, h, col);
        rect(g, x, y + 6, w, 2, P.gold); rect(g, x, y + h - 22, w, 2, P.gold);
        rect(g, x + w - 3, y, 3, h, 'rgba(0,0,0,0.25)');
        const chars = [...name];
        const step = PT ? 13 : 12;
        chars.forEach((c, j) => { if (12 + j * step < h - 28) text(g, c, x + Math.round(w / 2) - 1, y + 11 + j * step, { color: P.white, align: 'center' }); });
        text(g, `${n}讲`, x + Math.round(w / 2), y + h - 17, { size: 8, color: P.white, align: 'center' });
      }
      if (i === 0) first = { x, y, w };
    });
    // 抽出来的那本：闪一下，旁边出「继续学习」
    if (t > 108.0 && first) {
      for (let j = 0; j < 3; j++) if (Math.floor(t * 6 + j) % 2) star(g, first.x - 4 + j * 14, first.y - 6 + (j % 2) * 8, P.gold);
      const lx = first.x + first.w + 6, ly = first.y + 4;
      panel(g, lx, ly, 70, 18, { fill: P.grass, border: P.white, inner: P.grass });
      text(g, '继续学习 ▶', lx + 35, ly + 3, { size: 8, color: P.white, align: 'center' });
    }
    return first ? { topX: first.x + first.w / 2, topY: first.y + 22 } : null;
  }

  // =============== 通关画面 ===============
  const LE = 109.6;
  cue(LE, 'fanfare'); cue(111.0, 'tick'); cue(111.6, 'tick'); cue(112.2, 'tick'); cue(114.6, 'save'); cue(116.0, 'coin');
  function ending(t) {
    drawParallax((t - LE) * 6, 'night');
    drawGround((t - LE) * 6);
    // 烟花
    for (let i = 0; i < 4; i++) {
      const t0 = LE + 0.3 + i * 1.3;
      const k = ((t - t0) % 5.2) / 1.4;
      if (t < t0 || k > 1) continue;
      const fx = W * (0.2 + 0.2 * i), fy = (PT ? 120 : 60) + (i % 2) * 20;
      for (let j = 0; j < 12; j++) { const a = (j / 12) * Math.PI * 2; rect(g, Math.round(fx + Math.cos(a) * 36 * k), Math.round(fy + Math.sin(a) * 36 * k + 10 * k * k), 2, 2, [P.gold, P.ice, '#fb7299', P.lime][i]); }
    }
    const top = PT ? 70 : 26;
    text(g, 'STAGE CLEAR!', W / 2, top, { scale: 2, color: P.gold, outline: P.ink, align: 'center' });
    const tally = [['复习卡', '×13', 111.0], ['打败 BOSS', '×1', 111.6], ['新道具', '×20+', 112.2]];
    tally.forEach(([a, b, th], i) => {
      if (t < th) return;
      const y = top + 36 + i * 16;
      text(g, a, W / 2 - 10, y, { color: P.white, align: 'right' });
      text(g, b, W / 2 + 10, y, { color: P.gold });
    });
    if (t > 113.0) {
      const k = bounce(prog(t, 113.0, 113.6));
      const ly = Math.round(lerp(-40, top + (PT ? 110 : 88), k));
      text(g, 'CoursePilot', W / 2, ly, { scale: PT ? 3 : 3, color: P.gold, outline: P.ink, shadow: P.orange, align: 'center' });
      text(g, 'v0.5.0 · 免费 · 开源', W / 2, ly + (PT ? 44 : 44), { color: P.white, outline: P.ink, align: 'center' });
    }
    if (t > 114.6) {
      const k = prog(t, 114.6, 115.8);
      const sx = W / 2 - 50, sy = PT ? 300 : 186;
      if (k < 1) { panel(g, sx, sy, 100, 18, { fill: P.ink, border: P.white, inner: P.slate }); rect(g, sx + 4, sy + 6, Math.round(92 * k), 6, P.lime); text(g, '存档中…', W / 2, sy - 14, { size: 8, color: P.white, align: 'center' }); }
      else text(g, '存档完成 ✓', W / 2, sy, { color: P.lime, outline: P.ink, align: 'center' });
    }
    if (t > 116.0) text(g, 'github.com/wansui976/CoursePilot', W / 2, PT ? 330 : 206, { size: 8, color: P.ice, outline: P.ink, align: 'center' });
    if (t > 116.6 && Math.floor(t * 2) % 2 === 0) text(g, 'PRESS START TO CONTINUE', W / 2, PT ? 352 : 220, { size: 8, color: P.white, outline: P.ink, align: 'center' });
    drawClawd(g, PT ? W / 2 : W * 0.82, L.ground, { s: 3, pose: t > 113.6 && t < 116 ? (Math.floor(t * 3) % 2 ? 'wave' : 'idle') : 'idle', frame: Math.floor(t * 6), blink: t % 2.7 > 2.6 });
  }

  // =============== 关卡标题卡 ===============
  const cards2 = [[28.4, L2, 'WORLD 1-2', '数学 BOSS'], [46.2, L3, 'WORLD 1-3', '钻水管'], [62.4, L4, 'WORLD 1-4', '捡道具'], [80.2, L5, 'WORLD 1-5', '技能树'], [98.2, L6, 'WORLD 1-6', '清小怪']];
  cards2.forEach(([a]) => cue(a, 'card_in'));

  // =============== 每一帧 ===============
  let T = 0;
  function seek(t) {
    T = t;
    g.imageSmoothingEnabled = false;
    if (t < 5.2) { title(t); return finish(t); }
    if (t < L1) { worldCard(t, 'WORLD 1-1', '考试模式'); return finish(t); }
    const card = cards2.find(([a, b]) => t >= a && t < b);
    if (card) {
      // 上一关收圈 → 黑底标题卡 → 下一关开圈
      worldCard(t, card[2], card[3]);
      return finish(t);
    }
    if (t < 28.4) level1(t);
    else if (t < 46.2) level2(t);
    else if (t < 62.4) level3(t);
    else if (t < 80.2) level4(t);
    else if (t < 98.2) level5(t);
    else if (t < LE) level6(t);
    else ending(t);
    if (t < LE) drawHUD(t, t < L1 + 1 ? prog(t, L1 + 0.3, L1 + 0.7) : 1);
    // 每关开头开圈、结尾收圈
    const starts = [L1, L2, L3, L4, L5, L6, LE], ends = [28.4, 46.2, 62.4, 80.2, 98.2, LE];
    for (const s0 of starts) { const k = prog(t, s0, s0 + 0.5); if (t >= s0 && k < 1) iris(g, W, H, W / 2, L.ground - 20, lerp(0, Math.max(W, H), easeInOut(k))); }
    for (const e0 of ends) { if (e0 === LE) continue; const k = prog(t, e0 - 0.5, e0); if (t < e0 && k > 0) iris(g, W, H, W / 2, L.ground - 20, lerp(Math.max(W, H), 0, easeInOut(k))); }
    finish(t);
  }
  function finish(t) {
    drawDialog(t);
    const fo = prog(t, 119.2, 120);
    if (fo > 0) { g.fillStyle = `rgba(0,0,0,${fo})`; g.fillRect(0, 0, W, H); }
  }

  const allText = narr.map((l) => l.sub).join('') + quiz.map((q) => q[0]).join('') + lines2.map((l) => l[1]).join('') + cards2.map((c) => c[2] + c[3]).join('') +
    '课程库网格书架继续学习▶机器学习导论线性代数的本质操作系统宏观经济学日语N3语法数据结构与算法讲CoursePilotClawd的学习大冒险PRESS STARTWORLD考试模式倒计时天收进复习卡卡片盒导出Anki牌组良好震荡大小+100v0.5.0×✓✗▼0123456789离期末还有公式表术语表三轮复习复习书附录BOSS CLEAR!∫x²dx草稿纸划掉留着计算引擎Obsidian库笔记图片课件页🔗coursepilot://学习率过大会在谷底两侧来回震荡03:40→12:48▶本机AI🔒只读默认关学习通小鹅通B站收藏夹课程书架BV链接B站在线学习只存链接梯度指向上坡学习率别太大本地视频.srt直接当文稿跳过识别技能树画中画A-B复读定时关LV UP!章记摘04:1012:30⌘K搜所有课程…跳到12:30第3讲梯度下降↵78%重下译文覆盖斜杠判错+500机器学习线代操作系统宏观经济日语数据结构书架样式STAGE CLEAR!打败新道具×20+v0.5.0·免费·开源存档中…存档完成github.com/wansui976/CoursePilotPRESS START TO CONTINUE';
  await Promise.all([document.fonts.load(`12px ${FONT12}`, allText), document.fonts.load(`8px ${FONT8}`, allText)]);
  await document.fonts.ready;
  return { duration: A.until || 120, seek, events, narration: narr };
}
