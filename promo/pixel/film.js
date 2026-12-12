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

  function drawParallax(camX, day) {
    g.drawImage(day ? skyDay : skyNight, 0, 0);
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
    const y0 = Math.round(lerp(-L.hudH - 2, 0, easeOut(a)));
    rect(g, 0, y0, W, L.hudH, P.ink);
    rect(g, 0, y0 + L.hudH - 1, W, 1, P.white);
    const row = (yy) => y0 + yy;
    for (let i = 0; i < 3; i++) heart(g, 6 + i * 9, row(PT ? 6 : 8), i < hearts);
    // 复习卡数
    rect(g, 40, row(PT ? 5 : 7), 7, 9, P.white); rect(g, 41, row(PT ? 6 : 8), 5, 1, P.slate); rect(g, 41, row(PT ? 9 : 11), 5, 1, P.slate);
    text(g, `×${cards}`, 50, row(PT ? 3 : 5), { color: P.white });
    const cd = Math.max(0, 12 - Math.floor(Math.max(0, t - 18.6) / 1.2));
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
    drawParallax(t * 10, false);
    drawGround(t * 10);
    const sc = PT ? 3 : 4;
    const ly = PT ? 120 : 52;
    const k = bounce(prog(t, 0.9, 1.7));
    const yy = Math.round(lerp(-80, ly, k));
    text(g, 'CoursePilot', W / 2, yy, { scale: sc, color: P.gold, outline: P.ink, shadow: P.orange, align: 'center' });
    const sub = prog(t, 1.6, 2.0);
    if (sub > 0) {
      text(g, 'Clawd 的学习大冒险', W / 2, yy + (PT ? 46 : 58), { scale: PT ? 1 : 2, color: P.white, outline: P.ink, align: 'center', chars: Math.floor(sub * 11) });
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
    [14.2, BLOCK_X + 200, 'run'], [17.0, BLOCK_X + 200, 'idle'], [17.6, BLOCK_X + 290, 'hop'], [30, BLOCK_X + 290, 'idle'],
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

  function level1(t) {
    const c = clawdState(t);
    const camX = Math.max(0, Math.round(c.x - W * (PT ? 0.5 : 0.36)));
    drawParallax(camX, true);
    drawGround(camX);
    // 问号方块
    const hitT = 8.55;
    const bump = t > hitT && t < hitT + 0.2 ? Math.round(Math.sin(Math.PI * prog(t, hitT, hitT + 0.2)) * 6) : 0;
    qblock(g, Math.round(BLOCK_X - camX), L.ground - 64, { hit: t > hitT, bump });
    // 金币从方块里跳出来
    if (t > hitT && t < hitT + 0.6) coin(g, Math.round(BLOCK_X - camX) + 5, L.ground - 76 - Math.round(Math.sin(Math.PI * prog(t, hitT, hitT + 0.6)) * 30), t * 12);
    drawBoxAndPipe(t, camX);
    const hurt = t > QT.wrong && t < QT.wrong + 0.8;
    if (!(hurt && Math.floor(t * 14) % 2)) drawClawd(g, Math.round(c.x - camX), Math.round(c.y), { s: 3, pose: c.pose, frame: Math.floor(t * 10), blink: t % 2.9 > 2.8 });
    drawQuiz(t);
    hearts = t > QT.wrong ? 2 : 3;
    cards = t > QT.land ? 13 : 12;
  }

  // =============== 每一帧 ===============
  let T = 0;
  function seek(t) {
    T = t;
    g.imageSmoothingEnabled = false;
    if (t < 5.2) title(t);
    else if (t < L1) worldCard(t, 'WORLD 1-1', '考试模式');
    else {
      level1(t);
      drawHUD(t, prog(t, L1 + 0.3, L1 + 0.7));
      const k = prog(t, L1, L1 + 0.5);
      if (k < 1) iris(g, W, H, W * (PT ? 0.5 : 0.36), L.ground - 10, lerp(0, Math.max(W, H), easeInOut(k)));
    }
    drawDialog(t);
  }

  const allText = narr.map((l) => l.sub).join('') + quiz.map((q) => q[0]).join('') + 'CoursePilotClawd的学习大冒险PRESS STARTWORLD考试模式倒计时天收进复习卡卡片盒导出Anki牌组良好震荡大小+100v0.5.0×✓✗▼0123456789';
  await Promise.all([document.fonts.load(`12px ${FONT12}`, allText), document.fonts.load(`8px ${FONT8}`, allText)]);
  await document.fonts.ready;
  return { duration: A.until || 18.5, seek, events, narration: narr };
}
