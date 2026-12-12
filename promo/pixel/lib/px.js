// 像素画工具：调色板、抖动、像素字（Fusion Pixel）、面板、Clawd 精灵、粒子。
// 所有坐标都是整数逻辑像素，画布最后整体放大 4 倍（不平滑）。

export const P = {
  ink: '#1a1c2c', night: '#29366f', navy: '#3b5dc9', sky: '#41a6f6', ice: '#73eff7',
  white: '#f4f4f4', grey: '#94b0c2', slate: '#566c86', dark: '#333c57',
  grass: '#38b764', lime: '#a7f070', teal: '#257179',
  red: '#b13e53', orange: '#ef7d57', gold: '#ffcd75', plum: '#5d275d',
  clawd: '#d97757', board: '#17211c', chalk: '#e8ecdf', wood: '#8b5a2b', woodD: '#5c3a1e',
};

export const FONT12 = '"Fusion Pixel 12px Proportional Simplified Chinese", "Fusion Pixel 12px Proportional Latin"';
export const FONT8 = '"Fusion Pixel 8px Proportional Simplified Chinese", "Fusion Pixel 8px Proportional Latin"';
export const FONT10 = '"Fusion Pixel 10px Proportional Simplified Chinese", "Fusion Pixel 10px Proportional Latin"';

const BAYER = [[0, 8, 2, 10], [12, 4, 14, 6], [3, 11, 1, 9], [15, 7, 13, 5]];
export const bayer = (x, y) => BAYER[y & 3][x & 3] / 16;

export function rect(g, x, y, w, h, c) {
  g.fillStyle = c;
  g.fillRect(Math.round(x), Math.round(y), Math.round(w), Math.round(h));
}

/** 竖直方向的抖动渐变：colors 从上到下。 */
export function ditherV(g, x, y, w, h, colors) {
  const n = colors.length - 1;
  for (let j = 0; j < h; j++) {
    const f = (j / h) * n;
    const i = Math.min(n - 1, Math.floor(f));
    const k = f - i;
    for (let xx = 0; xx < w; xx += 1) {
      g.fillStyle = k > bayer(x + xx, y + j) ? colors[i + 1] : colors[i];
      g.fillRect(x + xx, y + j, 1, 1);
    }
  }
}

// ---------- 像素字 ----------
const textCache = new Map();
/** 返回一张只含这串字的小画布（已去掉半透明边，颜色纯）。 */
export function textImage(s, { size = 12, color = P.white } = {}) {
  const key = `${size}|${color}|${s}`;
  if (textCache.has(key)) return textCache.get(key);
  const font = size === 8 ? FONT8 : size === 10 ? FONT10 : FONT12;
  const m = document.createElement('canvas').getContext('2d');
  m.font = `${size}px ${font}`;
  const w = Math.max(1, Math.ceil(m.measureText(s).width)) + 2;
  const h = size + 4;
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  const k = c.getContext('2d');
  k.font = `${size}px ${font}`;
  k.textBaseline = 'top';
  k.fillStyle = color;
  k.fillText(s, 0, 1);
  const d = k.getImageData(0, 0, w, h);
  for (let i = 3; i < d.data.length; i += 4) d.data[i] = d.data[i] > 90 ? 255 : 0;
  k.putImageData(d, 0, 0);
  textCache.set(key, c);
  return c;
}
export function textW(s, size = 12) {
  return textImage(s, { size }).width - 2;
}
/**
 * 画字。opts: size 8/10/12，scale 整数放大，align left/center/right，
 * shadow 投影颜色，outline 描边颜色，chars 只画前几个字（打字机）。
 */
export function text(g, s, x, y, opts = {}) {
  const { size = 12, color = P.white, scale = 1, align = 'left', shadow, outline, chars } = opts;
  const str = chars === undefined ? s : [...s].slice(0, Math.max(0, chars)).join('');
  if (!str) return 0;
  const full = textImage(s, { size }).width * scale;
  let x0 = align === 'center' ? x - Math.round(full / 2) : align === 'right' ? x - full : x;
  x0 = Math.round(x0);
  y = Math.round(y);
  const draw = (col, dx, dy) => {
    const im = textImage(str, { size, color: col });
    g.imageSmoothingEnabled = false;
    g.drawImage(im, x0 + dx, y + dy, im.width * scale, im.height * scale);
  };
  if (outline) for (const [dx, dy] of [[-1, 0], [1, 0], [0, -1], [0, 1], [-1, -1], [1, 1], [-1, 1], [1, -1]]) draw(outline, dx * scale, dy * scale);
  if (shadow) draw(shadow, scale, scale);
  draw(color, 0, 0);
  return full;
}

/** 游戏里的面板：外框 + 内框 + 填充（像 RPG 对话框）。 */
export function panel(g, x, y, w, h, { fill = P.ink, border = P.white, inner = P.slate } = {}) {
  rect(g, x + 1, y, w - 2, h, border);
  rect(g, x, y + 1, w, h - 2, border);
  rect(g, x + 2, y + 2, w - 4, h - 4, inner);
  rect(g, x + 3, y + 3, w - 6, h - 6, fill);
}

// ---------- Clawd ----------
const ROWS = [' ▐▛███▜▌', '▝▜█████▛▘', '  ▘▘ ▝▝'];
const Q = { ' ': 0, '█': 15, '▐': 5, '▌': 10, '▛': 14, '▜': 13, '▝': 4, '▘': 8 };
const CELLS = [];
ROWS.forEach((row, r) => [...row].forEach((ch, c) => {
  const m = Q[ch] || 0;
  [[8, 0, 0], [4, 1, 0], [2, 0, 1], [1, 1, 1]].forEach(([bit, dx, dy]) => { if (m & bit) CELLS.push([2 * c + dx, 2 * r + dy]); });
}));

/**
 * 画 Clawd：(x, y) 是两脚中间的地面点。s 整数倍；格子宽 s、高 2s。
 * pose: idle | run | jump | wave | hurt；frame 用来换腿 / 挥手；flip 朝左。
 */
export function drawClawd(g, x, y, { s = 2, pose = 'idle', frame = 0, flip = false, blink = false, color = P.clawd, squash = 0 } = {}) {
  const W = 18, Hh = 5;
  const sx = s, sy = 2 * s;
  const ox = Math.round(x - (W * sx) / 2);
  const body = Math.round(squash * s);
  g.fillStyle = color;
  for (const [cx, cyy] of CELLS) {
    const isLeg = cyy >= 4;
    const isArmR = cyy === 2 && cx > 14;
    const isArmL = cyy === 2 && cx < 3;
    let dy = 0, dx = 0;
    if (isLeg) {
      if (pose === 'run') dy = (cx === 4 || cx === 11) === (frame % 2 === 0) ? -1 : 0;
      if (pose === 'jump') dy = -1;
      if (pose === 'idle') dy = 0;
    }
    if (isArmR && pose === 'wave') continue;
    if ((isArmR || isArmL) && pose === 'jump') dy = -1;
    let gx = flip ? W - 1 - cx : cx;
    const px0 = ox + (gx + dx) * sx;
    const py0 = y - (Hh - cyy - dy) * sy + (isLeg ? 0 : body);
    g.fillRect(px0, py0, sx, sy);
  }
  if (pose === 'wave') {
    const up = frame % 2 === 0;
    const arm = up ? [[15, 1], [16, 0]] : [[15, 1], [16, 1]];
    for (const [cx, cyy] of arm) g.fillRect(ox + (flip ? W - 1 - cx : cx) * sx, y - (Hh - cyy) * sy + body, sx, sy);
  }
  // 眼睛
  g.fillStyle = P.ink;
  for (const ex of [5, 12]) {
    const gx = flip ? W - 1 - ex : ex;
    if (blink) g.fillRect(ox + gx * sx, y - (Hh - 1) * sy + body + sy - s, sx, s);
    else g.fillRect(ox + gx * sx, y - (Hh - 1) * sy + body, sx, sy);
  }
  return { w: W * sx, h: Hh * sy };
}

// ---------- 小物件 ----------
export function qblock(g, x, y, { hit = false, bump = 0 } = {}) {
  const yy = y - bump;
  rect(g, x, yy, 16, 16, hit ? P.woodD : '#a0522d');
  rect(g, x + 1, yy + 1, 14, 14, hit ? P.wood : P.gold);
  rect(g, x + 1, yy + 1, 14, 1, hit ? '#a8784a' : '#fff1b8');
  for (const [dx, dy] of [[2, 2], [12, 2], [2, 12], [12, 12]]) rect(g, x + dx, yy + dy, 2, 2, hit ? P.woodD : '#a0522d');
  if (!hit) text(g, '?', x + 5, yy + 2, { size: 12, color: '#a0522d' });
}
export function heart(g, x, y, full = true) {
  const c = full ? P.red : P.dark;
  const hi = full ? '#ff8a9a' : P.slate;
  const px = [[1, 0], [2, 0], [4, 0], [5, 0], [0, 1], [1, 1], [2, 1], [3, 1], [4, 1], [5, 1], [6, 1], [0, 2], [1, 2], [2, 2], [3, 2], [4, 2], [5, 2], [6, 2], [1, 3], [2, 3], [3, 3], [4, 3], [5, 3], [2, 4], [3, 4], [4, 4], [3, 5]];
  g.fillStyle = c;
  for (const [a, b] of px) g.fillRect(x + a, y + b, 1, 1);
  g.fillStyle = hi;
  g.fillRect(x + 1, y + 1, 1, 1);
}
export function coin(g, x, y, phase) {
  const w = [6, 4, 2, 4][Math.floor(phase) % 4];
  rect(g, x + (6 - w) / 2, y, w, 8, P.gold);
  rect(g, x + (6 - w) / 2, y, Math.max(1, w / 3), 8, '#fff1b8');
}
export function star(g, x, y, c = P.gold) {
  rect(g, x - 1, y - 3, 2, 6, c);
  rect(g, x - 3, y - 1, 6, 2, c);
}

/** 圆形转场：r 半径；r=0 全黑，r 很大全亮。像素化的圆。 */
export function iris(g, W, H, cx, cy, r) {
  g.fillStyle = '#000';
  for (let y = 0; y < H; y += 2) {
    const dy = y - cy;
    const half = r * r - dy * dy;
    if (half <= 0) { g.fillRect(0, y, W, 2); continue; }
    const dx = Math.sqrt(half);
    const a = Math.floor(cx - dx), b = Math.ceil(cx + dx);
    if (a > 0) g.fillRect(0, y, a, 2);
    if (b < W) g.fillRect(b, y, W - b, 2);
  }
}

/** 确定性的伪随机。 */
export function rnd(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
