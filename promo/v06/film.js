// CoursePilot v0.6.0 宣传片：发布会风格。音乐 Voxel Revolution（122 BPM），段落切在小节线上。
// seek(t) 画出第 t 秒那一帧；所有动画只由 t 决定。
import { clamp, lerp, prog, ease, rng, cue, events } from '../lib/core.js';
import { kf } from '../lib/scene.js';
import { Clawd } from '../lib/clawd.js';

const B0 = 0.56, BEAT = 60 / 122, BAR = BEAT * 4;
const bar = (k) => B0 + k * BAR;
const S = {
  intro: [0, bar(7)], title: [bar(7), bar(9)], work: [bar(9), bar(13)], fsrs: [bar(13), bar(18)], exam: [bar(18), bar(23)],
  route: [bar(23), bar(26)], book: [bar(26), bar(29)], board: [bar(29), bar(34)], draw: [bar(34), bar(39)],
  notes: [bar(39), bar(43)], sync: [bar(43), bar(47)], phone: [bar(47), bar(51)], wall: [bar(51), bar(57)], end: [bar(57), 126],
};
const DROP1 = bar(7), DROP2 = bar(39), BREAK = bar(30);

function el(tag, cls, parent, style = {}, text) {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  Object.assign(n.style, style);
  if (text !== undefined) n.textContent = text;
  if (parent) parent.appendChild(n);
  return n;
}
const px = (v) => v + 'px';
const E = { out: ease.outCubic, io: ease.inOut, cam: ease.camera, expo: ease.outExpo, back: (k) => ease.outBack(k, 1.3) };

export async function build(stage, A) {
  const { W, H, portrait: P } = A;
  const L = (a, b) => (P ? b : a);
  const narr = (await (await fetch('script/narration.json')).json()).lines;

  // ---------- 背景 ----------
  el('div', 'fill', stage, { background: '#040605' });
  const glows = [0, 1, 2].map((i) => el('div', 'abs', stage, { width: px(L(1500, 1400)), height: px(L(1500, 1400)), borderRadius: '50%',
    background: `radial-gradient(circle, ${['rgba(29,107,82,0.55)', 'rgba(111,208,168,0.22)', 'rgba(40,90,120,0.28)'][i]} 0%, transparent 62%)` }));
  const gridBg = el('div', 'fill', stage, { backgroundImage: 'linear-gradient(rgba(255,255,255,0.028) 1px, transparent 1px), linear-gradient(90deg, rgba(255,255,255,0.028) 1px, transparent 1px)', backgroundSize: '64px 64px', maskImage: 'radial-gradient(ellipse at 50% 55%, #000 20%, transparent 75%)', WebkitMaskImage: 'radial-gradient(ellipse at 50% 55%, #000 20%, transparent 75%)' });
  const persp = el('div', 'persp', stage);
  const top = el('div', 'fill', stage); // 屏幕层文字
  const vignette = el('div', 'fill', stage, { background: 'radial-gradient(ellipse at 50% 50%, transparent 55%, rgba(0,0,0,0.65) 100%)', pointerEvents: 'none' });
  const grain = el('div', 'fill', stage, { backgroundImage: `url(${grainTile()})`, mixBlendMode: 'overlay', opacity: 0.07, pointerEvents: 'none' });
  const subsBox = el('div', 'subs', stage, { bottom: px(L(54, 130)) });
  const subsSpan = el('span', '', subsBox, { fontSize: px(L(34, 42)) });
  const flash = el('div', 'fill', stage, { background: '#fff', opacity: 0, pointerEvents: 'none' });
  const black = el('div', 'fill', stage, { background: '#000', pointerEvents: 'none' });

  const groups = {};
  const grp = (name, parent = top) => (groups[name] = el('div', 'fill', parent, { pointerEvents: 'none' }));

  // ---------- 组件：窗口 ----------
  const SHOT_W = 5120, SHOT_H = 3200;
  function makeWin(parent, src, w) {
    const h = Math.round((w * SHOT_H) / SHOT_W);
    const win = el('div', 'win', parent, { width: px(w), height: px(h) });
    const content = el('div', 'content', win, { width: px(w), height: px(h) });
    const img = el('img', '', content);
    img.src = src;
    el('div', 'glare', win);
    const rings = [];
    return {
      win, w, h, content,
      ring(f, t0, t1) { const r = el('div', 'ring', content, { left: px(f[0] * w), top: px(f[1] * h), width: px((f[2] - f[0]) * w), height: px((f[3] - f[1]) * h), opacity: 0 }); rings.push({ r, t0, t1 }); return r; },
      set(st, t) {
        const { x = W / 2, y = H / 2, s = 1, rx = 0, ry = 0, rz = 0, z = 0, o = 1, zs = 1, zx = 0.5, zy = 0.5 } = st;
        win.style.transform = `translate3d(${x - w / 2}px, ${y - h / 2}px, ${z}px) rotateX(${rx}deg) rotateY(${ry}deg) rotateZ(${rz}deg) scale(${s})`;
        win.style.opacity = o;
        win.style.visibility = o < 0.002 ? 'hidden' : '';
        const tx = clamp(w / 2 - zx * w * zs, w - w * zs, 0), ty = clamp(h / 2 - zy * h * zs, h - h * zs, 0);
        content.style.transform = `translate(${tx}px, ${ty}px) scale(${zs})`;
        for (const { r, t0, t1 } of rings) {
          const k = E.out(prog(t, t0, t0 + 0.35)) * (1 - prog(t, t1 - 0.25, t1));
          r.style.opacity = k;
          r.style.transform = `scale(${lerp(1.08, 1, k)})`;
        }
      },
    };
  }
  // 关键帧里的状态插值：每段都写 [t, {…}]
  const track = (t, keys) => kf(t, keys, E.cam);

  // ---------- 组件：逐字出现的标题 ----------
  function makeHead(parent, text, { x, y, size, green = [], align = 'center', font, weight, cls = 'headline' }) {
    const h = el('div', cls, parent, { left: px(x), top: px(y), fontSize: px(size) });
    if (font) h.style.fontFamily = font;
    if (weight) h.style.fontWeight = weight;
    const chars = [...text].map((c, i) => {
      const s = el('span', 'ch' + (green.includes(i) ? ' g' : ''), h, {}, c === ' ' ? '\u00a0' : c);
      return s;
    });
    h.style.transform = align === 'center' ? 'translateX(-50%)' : '';
    return {
      el: h, chars,
      show(t, t0, t1, { stagger = 0.035, dur = 0.5 } = {}) {
        const on = t > t0 - 0.01 && t < t1 + 0.6;
        h.style.display = on ? '' : 'none';
        if (!on) return;
        const out = E.io(prog(t, t1 - 0.35, t1));
        chars.forEach((c, i) => {
          const k = E.out(prog(t, t0 + i * stagger, t0 + i * stagger + dur));
          c.style.opacity = k * (1 - out);
          c.style.transform = `translateY(${(1 - k) * 0.55 + out * -0.25}em) scale(${lerp(0.92, 1, k)})`;
        });
      },
    };
  }
  function makeText(parent, cls, text, x, y, size, extra = {}) {
    const n = el('div', cls, parent, { left: px(x), top: px(y), fontSize: px(size), transform: extra.center === false ? '' : 'translateX(-50%)', ...extra.style }, text);
    return n;
  }
  const fadeIn = (n, t, t0, t1, dy = 24) => {
    const k = E.out(prog(t, t0, t0 + 0.5)) * (1 - E.io(prog(t, t1 - 0.35, t1)));
    n.style.opacity = k;
    const base = n.dataset.base || (n.dataset.base = n.style.transform || '');
    n.style.transform = `${base} translateY(${(1 - k) * dy}px)`;
    n.style.display = k > 0.001 ? '' : 'none';
  };

  // 段落公共的「小标题 + 大标题」
  const headY = L(78, 250), headSize = L(82, 78), eyeSize = L(22, 26);
  function sectionHead(name, eyebrow, title, green, t0, t1) {
    const g = grp(name + '-head');
    const eb = makeText(g, 'eyebrow', eyebrow, W / 2, headY, eyeSize);
    const hd = makeHead(g, title, { x: W / 2, y: headY + L(38, 46), size: headSize, green });
    return (t) => {
      g.style.display = t > t0 - 0.1 && t < t1 + 0.7 ? '' : 'none';
      fadeIn(eb, t, t0 + 0.05, t1);
      hd.show(t, t0 + 0.12, t1);
    };
  }

  const updaters = [];
  const at = (t, sec) => t >= S[sec][0] - 0.8 && t <= S[sec][1] + 0.8;

  // =============== 0. 开场：上周看完的那节课 ===============
  {
    const g = grp('intro');
    const fs = L(66, 58);
    const l1 = makeHead(g, '上周看完的那节课，', { x: W / 2, y: L(330, 640), size: fs, font: '"Noto Serif SC", serif', weight: 700 });
    const l2 = makeHead(g, '现在还记得多少？', { x: W / 2, y: L(420, 730), size: fs, green: [6, 7], font: '"Noto Serif SC", serif', weight: 700 });
    // 遗忘曲线
    const cw = L(980, 900), ch = L(300, 360);
    const svgNS = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(svgNS, 'svg');
    svg.setAttribute('width', cw); svg.setAttribute('height', ch + 60);
    Object.assign(svg.style, { position: 'absolute', left: px((W - cw) / 2), top: px(L(540, 880)), overflow: 'visible' });
    g.appendChild(svg);
    const mk = (tag, attrs) => { const n = document.createElementNS(svgNS, tag); for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, v); svg.appendChild(n); return n; };
    mk('line', { x1: 0, y1: ch, x2: cw, y2: ch, stroke: 'rgba(255,255,255,0.18)', 'stroke-width': 2 });
    const pts = [];
    for (let i = 0; i <= 120; i++) { const d = (i / 120) * 7; pts.push([(d / 7) * cw, ch - ch * (0.18 + 0.82 * Math.exp(-d / 1.25))]); }
    const path = mk('path', { d: 'M' + pts.map((p) => p.map((v) => v.toFixed(1)).join(' ')).join(' L'), fill: 'none', stroke: '#6fd0a8', 'stroke-width': 5, 'stroke-linecap': 'round' });
    const area = mk('path', { d: 'M0 ' + ch + ' L' + pts.map((p) => p.map((v) => v.toFixed(1)).join(' ')).join(' L') + ` L${cw} ${ch} Z`, fill: 'url(#fadeg)', opacity: 0 });
    const defs = mk('defs', {});
    defs.innerHTML = '<linearGradient id="fadeg" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="rgba(111,208,168,0.35)"/><stop offset="1" stop-color="rgba(111,208,168,0)"/></linearGradient>';
    const plen = path.getTotalLength();
    path.setAttribute('stroke-dasharray', `${plen} ${plen}`);
    const dot = mk('circle', { r: 11, fill: '#fff' });
    const halo = mk('circle', { r: 26, fill: 'rgba(111,208,168,0.25)' });
    const labels = [['看完', 0], ['1 天', 1], ['3 天', 3], ['7 天', 7]].map(([s, d]) => { const n = mk('text', { x: (d / 7) * cw, y: ch + 44, fill: '#8f9a94', 'font-size': L(26, 28), 'text-anchor': d === 0 ? 'start' : d === 7 ? 'end' : 'middle', 'font-family': 'JetBrains Mono Variable, monospace' }); n.textContent = s; return n; });
    const big = makeHead(g, '看完，不等于学会。', { x: W / 2, y: L(440, 820), size: L(120, 96), green: [6, 7], font: '"Noto Serif SC", serif', weight: 900 });
    const streaks = [0, 1, 2, 3, 4, 5].map((i) => el('div', 'abs', g, { height: '2px', width: px(W * 0.6), background: 'linear-gradient(90deg, transparent, rgba(111,208,168,0.9), transparent)' }));
    cue(1.4, 'tick'); cue(4.2, 'tick'); cue(9.35, 'boom_soft'); cue(12.2, 'riser', { dur: DROP1 - 12.2 });
    updaters.push((t) => {
      g.style.display = t < DROP1 + 0.3 ? '' : 'none';
      if (t > DROP1 + 0.3) return;
      const up = E.io(prog(t, 5.0, 6.0)) * L(70, 90);
      l1.el.style.top = px(L(330, 640) - up); l2.el.style.top = px(L(420, 730) - up);
      l1.show(t, 1.35, 9.0, { stagger: 0.07, dur: 0.4 });
      l2.show(t, 4.15, 9.0, { stagger: 0.07, dur: 0.4 });
      const dk = E.io(prog(t, 5.4, 8.6));
      const vis = prog(t, 5.0, 5.4) * (1 - prog(t, 8.8, 9.3));
      svg.style.opacity = vis;
      path.setAttribute('stroke-dashoffset', (1 - dk) * plen);
      area.setAttribute('opacity', dk * 0.8);
      const p = pts[Math.min(120, Math.round(dk * 120))];
      dot.setAttribute('cx', p[0]); dot.setAttribute('cy', p[1]);
      halo.setAttribute('cx', p[0]); halo.setAttribute('cy', p[1]); halo.setAttribute('r', 22 + 6 * Math.sin(t * 6));
      labels.forEach((n, i) => n.setAttribute('opacity', dk >= [0, 1, 3, 7][i] / 7 ? 1 : 0.15));
      // 「看完，不等于学会」，最后冲向镜头
      big.show(t, 9.35, DROP1 + 0.2, { stagger: 0.06, dur: 0.45 });
      const zk = ease.inExpo(prog(t, 12.6, DROP1));
      big.el.style.transform = `translateX(-50%) scale(${1 + zk * 0.9})`;
      big.el.style.filter = zk > 0.02 ? `blur(${zk * 8}px)` : 'none';
      streaks.forEach((s, i) => {
        const k = prog(t, 12.4 + i * 0.12, DROP1);
        const y = H / 2 + (i - 2.5) * L(90, 160);
        s.style.top = px(y);
        s.style.left = px(lerp(i % 2 ? -W : W, W * 0.2, ease.inCubic(k)));
        s.style.opacity = k > 0 && k < 1 ? k : 0;
      });
    });
  }

  // =============== 1. 片名 ===============
  {
    const g = grp('title');
    const icon = el('img', 'abs', g, { width: px(L(150, 190)), height: px(L(150, 190)), left: px(W / 2 - L(75, 95)), top: px(L(250, 560)), filter: 'drop-shadow(0 20px 60px rgba(59,125,221,0.45))' });
    icon.src = 'icon.png';
    const word = el('div', 'abs', g, { left: px(W / 2), top: px(L(420, 790)), transform: 'translateX(-50%)', fontFamily: 'var(--serif)', fontWeight: 600, fontSize: px(L(150, 128)), color: '#fff', letterSpacing: '-0.01em', whiteSpace: 'nowrap', lineHeight: 1 });
    word.innerHTML = 'CoursePilot';
    const sweep = el('div', 'abs', g, { left: px(W / 2), top: px(L(420, 790)), transform: 'translateX(-50%)', fontFamily: 'var(--serif)', fontWeight: 600, fontSize: px(L(150, 128)), letterSpacing: '-0.01em', whiteSpace: 'nowrap', lineHeight: 1, color: 'transparent', WebkitBackgroundClip: 'text', backgroundClip: 'text', backgroundImage: 'linear-gradient(100deg, transparent 40%, rgba(160,255,214,0.95) 50%, transparent 60%)', backgroundSize: '300% 100%' }, 'CoursePilot');
    const ver = el('div', 'abs', g, { left: px(W / 2), top: px(L(600, 945)), transform: 'translateX(-50%)', fontFamily: 'var(--sans)', fontWeight: 700, fontSize: px(L(58, 60)), color: 'var(--g)', letterSpacing: '0.04em' }, 'v0.6.0');
    const tag = el('div', 'abs', g, { left: px(W / 2), top: px(L(690, 1045)), transform: 'translateX(-50%)', fontFamily: '"Noto Serif SC", serif', fontWeight: 600, fontSize: px(L(44, 46)), color: '#c3cdc8', whiteSpace: 'nowrap' }, '把网课变成记得住的东西');
    cue(DROP1, 'hit'); cue(DROP1 + 0.9, 'shimmer');
    updaters.push((t) => {
      const [t0, t1] = S.title;
      g.style.display = t > t0 - 0.05 && t < t1 + 0.5 ? '' : 'none';
      if (g.style.display) return;
      const out = E.io(prog(t, t1 - 0.4, t1 + 0.2));
      const ik = E.back(prog(t, t0, t0 + 0.7));
      icon.style.opacity = clamp(ik * 2) * (1 - out);
      icon.style.transform = `scale(${lerp(0.4, 1, ik) * (1 - out * 0.2)}) translateY(${-out * 40}px)`;
      const wk = E.expo(prog(t, t0 + 0.15, t0 + 0.9));
      word.style.opacity = wk * (1 - out);
      word.style.transform = `translateX(-50%) scale(${lerp(1.25, 1, wk) * (1 - out * 0.1)})`;
      word.style.letterSpacing = `${lerp(0.2, -0.01, wk)}em`;
      word.style.filter = wk < 0.98 ? `blur(${(1 - wk) * 14}px)` : 'none';
      sweep.style.opacity = wk * (1 - out);
      sweep.style.backgroundPosition = `${lerp(110, -10, E.io(prog(t, t0 + 0.9, t0 + 2.0)))}% 0`;
      sweep.style.transform = word.style.transform; sweep.style.letterSpacing = word.style.letterSpacing;
      fadeIn(ver, t, t0 + 0.7, t1 + 0.2);
      fadeIn(tag, t, t0 + 1.1, t1 + 0.2);
    });
  }

  // =============== 通用：带截图的功能段 ===============
  const WW = L(1280, 1000);           // 窗口宽
  const WC = { x: W / 2, y: L(655, 1010) }; // 窗口中心
  const WINH = Math.round(WW * 0.625);
  const CHX = L(WC.x + 330, W / 2), CHY = WC.y - WINH / 2 - L(24, 28); // 说明签：骑在窗口上沿
  function featureWin(name, src, keys, rings = []) {
    const g = grp(name + '-win', persp);
    const w = makeWin(g, 'shots/' + src + '.png', WW);
    rings.forEach((r) => w.ring(r.f, r.t0, r.t1));
    updaters.push((t) => {
      const on = t > keys[0][0] - 0.05 && t < keys[keys.length - 1][0] + 0.05;
      g.style.display = on ? '' : 'none';
      if (on) w.set(track(t, keys), t);
    });
    return w;
  }
  function chip(name, text, x, y, t0, t1, size = L(28, 30)) {
    const g = grp(name);
    const c = el('div', 'chip', g, { left: px(x), top: px(y), fontSize: px(size), transform: 'translateX(-50%)' }, text);
    cue(t0, 'tick');
    updaters.push((t) => {
      const on = t > t0 - 0.05 && t < t1 + 0.4;
      g.style.display = on ? '' : 'none';
      if (!on) return;
      const k = E.back(prog(t, t0, t0 + 0.4)) * (1 - E.io(prog(t, t1 - 0.25, t1)));
      c.style.opacity = clamp(k * 1.5);
      c.style.transform = `translateX(-50%) scale(${lerp(0.7, 1, Math.min(1, k))})`;
    });
  }
  const base = (o = {}) => ({ x: WC.x, y: WC.y, s: 1, rx: 0, ry: 0, rz: 0, z: 0, o: 1, zs: 1, zx: 0.5, zy: 0.5, ...o });
  const transition = (t0) => cue(t0 - 0.2, 'whoosh');

  // =============== 2. 一节课进来 ===============
  {
    const [t0, t1] = S.work;
    updaters.push(sectionHead('work', 'Import · 一节课进来', '拖进来，就备好了', [5, 6, 7], t0, t1));
    featureWin('work', 'readme-workbench', [
      [t0 - 0.3, base({ y: WC.y + 500, rx: 38, z: -700, o: 0 })],
      [t0 + 1.1, base({ rx: 4, z: -80 })],
      [t0 + 3.0, base({ rx: 0, z: 0, zs: L(1.0, 1.25), zx: 0.3 })],
      [t0 + 4.2, base({ zs: L(1.85, 2.3), zx: 0.82, zy: 0.2 })],
      [t0 + 6.0, base({ zs: L(1.85, 2.3), zx: 0.32, zy: 0.95 })],
      [t1, base({ x: WC.x - L(900, 700), ry: -35, z: -300, o: 0, zs: 1.3, zx: 0.4, zy: 0.7 })],
    ], [{ f: [0.63, 0.115, 0.995, 0.335], t0: t0 + 4.3, t1: t0 + 5.9 }, { f: [0.04, 0.925, 0.62, 0.955], t0: t0 + 6.0, t1: t1 }]);
    chip('work-c1', '本讲要点 · 自动生成', L(WC.x + 360, WC.x), L(WC.y + 300, WC.y + 360), t0 + 4.5, t0 + 5.9);
    chip('work-c2', '直尺进度条 · 章节和笔记都标在上面', CHX, CHY, t0 + 6.2, t1);
    transition(t0);
  }

  // =============== 3. FSRS-6 + 原片 ===============
  {
    const [t0, t1] = S.fsrs;
    updaters.push(sectionHead('fsrs', 'Review · FSRS-6', '照着你的记性排', [5, 6], t0, t1));
    // 左边一块 FSRS 曲线面板
    const g = grp('fsrs-panel');
    const pw = L(470, 900), ph = L(420, 330);
    const pnl = el('div', 'glass', g, { left: px(L(120, (W - 900) / 2)), top: px(L(330, 1360)), width: px(pw), height: px(ph) });
    el('div', 'abs mono', pnl, { left: '32px', top: '26px', fontSize: px(52), fontWeight: 700, color: 'var(--g)' }, 'FSRS-6');
    el('div', 'abs', pnl, { left: '34px', top: '96px', fontSize: px(24), color: '#9aa59f', whiteSpace: 'nowrap' }, '用你自己的复习记录训练参数');
    const svgNS = 'http://www.w3.org/2000/svg';
    const s = document.createElementNS(svgNS, 'svg');
    const sw = pw - 64, sh = ph - 190;
    s.setAttribute('width', sw); s.setAttribute('height', sh);
    Object.assign(s.style, { position: 'absolute', left: '32px', top: '150px', overflow: 'visible' });
    pnl.appendChild(s);
    const pathOf = (tau) => { let d = ''; for (let i = 0; i <= 60; i++) { const x = (i / 60) * sw; const y = sh - sh * Math.exp(-(i / 60) * 6 / tau); d += (i ? ' L' : 'M') + x.toFixed(1) + ' ' + y.toFixed(1); } return d; };
    const gen = document.createElementNS(svgNS, 'path'); gen.setAttribute('fill', 'none'); gen.setAttribute('stroke', 'rgba(255,255,255,0.35)'); gen.setAttribute('stroke-width', 3); gen.setAttribute('stroke-dasharray', '8 8'); s.appendChild(gen);
    const mine = document.createElementNS(svgNS, 'path'); mine.setAttribute('fill', 'none'); mine.setAttribute('stroke', '#6fd0a8'); mine.setAttribute('stroke-width', 5); mine.setAttribute('stroke-linecap', 'round'); s.appendChild(mine);
    const lg = el('div', 'abs', pnl, { left: '34px', bottom: '22px', fontSize: px(20), color: '#9aa59f', whiteSpace: 'nowrap' });
    lg.innerHTML = '<span style="color:#cfd7d2">– – 通用参数</span>　<span style="color:#6fd0a8">━ 你的记性</span>';
    updaters.push((t) => {
      const on = t > t0 && t < t0 + 6.2;
      g.style.display = on ? '' : 'none';
      if (!on) return;
      const k = E.out(prog(t, t0 + 0.6, t0 + 1.2)) * (1 - E.io(prog(t, t0 + 5.4, t0 + 6.0)));
      pnl.style.opacity = k;
      pnl.style.transform = `translateX(${(1 - k) * -60}px)`;
      gen.setAttribute('d', pathOf(1.6));
      mine.setAttribute('d', pathOf(lerp(1.6, 3.4, E.io(prog(t, t0 + 1.6, t0 + 3.4)))));
    });
    const wx = L(WC.x + 250, WC.x), ww = 1;
    featureWin('fsrs', 'readme-review', [
      [t0 - 0.3, base({ x: wx + L(900, 700), ry: 35, z: -300, o: 0, s: L(0.84, 1), zs: L(1.6, 1.95), zy: 0.48 })],
      [t0 + 0.9, base({ x: wx, s: L(0.84, 1), ry: L(-8, 0), zs: L(1.6, 1.95), zy: 0.48 })],
      [t0 + 5.3, base({ x: wx, s: L(0.84, 1), ry: 0, zs: L(1.7, 2.0), zy: 0.48 })],
      [t0 + 6.4, base({ s: 1, zs: L(2.3, 2.6), zx: 0.47, zy: 0.51 })],
      [t1 - 0.2, base({ s: 1, zs: L(2.4, 2.7), zx: 0.47, zy: 0.52 })],
      [t1 + 0.3, base({ s: 0.9, z: -400, o: 0, zs: L(2.4, 2.7), zx: 0.47, zy: 0.52 })],
    ], [{ f: [0.405, 0.465, 0.535, 0.555], t0: t0 + 6.6, t1: t1 }]);
    chip('fsrs-c1', '翻面就有原片 · 只放那一句', CHX, CHY, t0 + 6.8, t1);
    transition(t0);
  }

  // =============== 4. 模拟考 ===============
  {
    const [t0, t1] = S.exam;
    updaters.push(sectionHead('exam', 'Mock exam · 模拟考', '交卷才判分', [0, 1], t0, t1));
    featureWin('exam1', 'mock-exam-sheet', [
      [t0 - 0.3, base({ y: WC.y + 600, rx: -30, z: -400, o: 0, zs: L(1.2, 1.7), zx: 0.35, zy: 0.5 })],
      [t0 + 0.9, base({ zs: L(1.2, 1.7), zx: 0.35, zy: 0.5 })],
      [t0 + 2.6, base({ zs: L(1.5, 2.2), zx: L(0.74, 0.86), zy: 0.2 })],
      [t0 + 4.4, base({ zs: L(1.55, 2.25), zx: L(0.74, 0.86), zy: 0.2 })],
      [t0 + 4.9, base({ rz: -2, ry: -40, x: WC.x - L(500, 300), o: 0, zs: L(1.55, 2.25), zx: L(0.74, 0.86), zy: 0.2 })],
    ], [{ f: [0.886, 0.01, 0.988, 0.06], t0: t0 + 2.7, t1: t0 + 4.4 }, { f: [0.108, 0.655, 0.392, 0.685], t0: t0 + 1.0, t1: t0 + 2.4 }]);
    chip('exam-c1', '限时 · 时间到自动交卷', CHX, CHY, t0 + 2.8, t0 + 4.5);
    featureWin('exam2', 'mock-exam-review', [
      [t0 + 4.5, base({ x: WC.x + L(600, 400), ry: 40, o: 0, zs: L(1.5, 2.0), zx: 0.5, zy: 0.62 })],
      [t0 + 5.2, base({ zs: L(1.5, 2.0), zx: 0.5, zy: 0.62 })],
      [t1 - 0.3, base({ zs: L(1.65, 2.2), zx: 0.5, zy: 0.66 })],
      [t1 + 0.3, base({ y: WC.y - 300, rx: 30, z: -400, o: 0, zs: L(1.65, 2.2), zx: 0.5, zy: 0.66 })],
    ], [{ f: [0.405, 0.44, 0.885, 0.6], t0: t0 + 5.6, t1: t1 }]);
    chip('exam-c2', '逐题对照 · 点出处回看原片', CHX, CHY, t0 + 6.0, t1);
    transition(t0);
    cue(t0 + 4.6, 'whoosh');
  }

  // =============== 5. 学习路线 ===============
  {
    const [t0, t1] = S.route;
    updaters.push(sectionHead('route', 'Learning route · 学习路线', '先补哪块，一目了然', [5, 6, 7, 8], t0, t1));
    featureWin('route', 'concepts-route', [
      [t0 - 0.3, base({ y: WC.y - 500, rx: -35, z: -400, o: 0, zs: L(1.3, 1.9), zx: 0.68, zy: 0.4 })],
      [t0 + 0.8, base({ zs: L(1.3, 1.9), zx: 0.68, zy: 0.4 })],
      [t1 - 0.3, base({ zs: L(1.5, 2.2), zx: 0.68, zy: 0.45 })],
      [t1 + 0.3, base({ x: WC.x - L(800, 600), ry: -35, o: 0, zs: L(1.5, 2.2), zx: 0.68, zy: 0.45 })],
    ], [{ f: [0.632, 0.37, 0.97, 0.42], t0: t0 + 1.0, t1: t0 + 3.2 }, { f: [0.632, 0.63, 0.97, 0.745], t0: t0 + 3.3, t1: t1 }]);
    transition(t0);
  }

  // =============== 6. 教材 ===============
  {
    const [t0, t1] = S.book;
    updaters.push(sectionHead('book', 'Textbooks · PDF / Word', '教材也能当课学', [0, 1], t0, t1));
    featureWin('book', 'textbook-notes', [
      [t0 - 0.3, base({ x: WC.x + L(900, 700), ry: 40, z: -300, o: 0, zs: L(1.15, 1.6), zx: 0.55, zy: 0.45 })],
      [t0 + 0.8, base({ zs: L(1.15, 1.6), zx: 0.55, zy: 0.45 })],
      [t0 + 3.4, base({ zs: L(1.8, 2.4), zx: 0.8, zy: 0.4 })],
      [t1 + 0.3, base({ y: WC.y + 200, s: 0.85, z: -300, o: 0, zs: L(1.8, 2.4), zx: 0.8, zy: 0.4 })],
    ], [{ f: [0.785, 0.255, 0.835, 0.285], t0: t0 + 3.5, t1: t1 }, { f: [0.035, 0.08, 0.295, 0.74], t0: t0 + 1.0, t1: t0 + 3.2 }]);
    chip('book-c1', '[p.12] 点了翻到那一页', CHX, CHY, t0 + 3.7, t1);
    transition(t0);
  }

  // =============== 7. 暂停即板书（音乐的间奏，镜头放慢） ===============
  {
    const [t0, t1] = S.board;
    updaters.push(sectionHead('board', 'Pause board · 暂停即板书', '看不懂？按暂停', [5, 6], t0, t1));
    featureWin('board1', 'pause-board', [
      [t0 - 0.3, base({ s: 0.8, z: -600, o: 0, zs: L(1.1, 1.6), zx: 0.4, zy: 0.4 })],
      [t0 + 1.2, base({ zs: L(1.1, 1.6), zx: 0.4, zy: 0.4 })],
      [t0 + 4.6, base({ zs: L(1.9, 2.6), zx: 0.48, zy: 0.42 })],
      [t0 + 5.3, base({ zs: L(1.9, 2.6), zx: 0.48, zy: 0.42, o: 0 })],
    ], [{ f: [0.345, 0.29, 0.615, 0.545], t0: t0 + 1.6, t1: t0 + 5.0 }]);
    featureWin('board2', 'pause-board-discussion', [
      [t0 + 4.9, base({ o: 0, zs: L(1.9, 2.6), zx: 0.45, zy: 0.47 })],
      [t0 + 5.4, base({ zs: L(1.9, 2.6), zx: 0.45, zy: 0.47 })],
      [t1 - 0.3, base({ zs: L(2.1, 2.8), zx: 0.45, zy: 0.47 })],
      [t1 + 0.3, base({ x: WC.x + L(800, 600), ry: 35, o: 0, zs: L(2.1, 2.8), zx: 0.45, zy: 0.47 })],
    ], [{ f: [0.284, 0.295, 0.617, 0.645], t0: t0 + 5.6, t1: t1 }]);
    chip('board-c1', 'AI 读这一段，写几行', CHX, CHY, t0 + 2.0, t0 + 5.0);
    chip('board-c2', '听同学讨论 · 一个提问，一个想错，老师小结', CHX, CHY, t0 + 6.0, t1);
    transition(t0);
  }

  // =============== 8. 助手画图 ===============
  {
    const [t0, t1] = S.draw;
    updaters.push(sectionHead('draw', 'AI assistant · 示意图', '问流程，它画给你看', [6, 7], t0, t1));
    const srcs = [['assistant-diagram-flow', 0.4, 4.3], ['assistant-diagram-timeline', 4.3, 6.6], ['assistant-diagram-compare', 6.6, 9.9]];
    srcs.forEach(([src, a, b], i) => {
      const ta = t0 + a, tb = t0 + b;
      featureWin('draw' + i, src, [
        [ta - 0.3, base({ x: WC.x + (i ? L(260, 180) : 0), o: 0, z: i ? -200 : -500, zs: L(1.7, 2.3), zx: 0.8, zy: 0.38 })],
        [ta + 0.2, base({ zs: L(1.7, 2.3), zx: 0.8, zy: 0.38 })],
        [tb - 0.2, base({ zs: L(1.85, 2.5), zx: 0.8, zy: 0.4 + i * 0.02 })],
        [tb + 0.25, base({ x: WC.x - L(260, 180), o: 0, z: -200, zs: L(1.85, 2.5), zx: 0.8, zy: 0.4 })],
      ]);
      if (i) cue(ta - 0.1, 'whoosh');
    });
    chip('draw-c1', '流程图', CHX, CHY, t0 + 1.2, t0 + 4.2);
    chip('draw-c2', '时间线', CHX, CHY, t0 + 4.6, t0 + 6.5);
    chip('draw-c3', '对比表 · 存进笔记照样是图', CHX, CHY, t0 + 6.9, t1);
    transition(t0);
    cue(t1 - 2.0, 'riser', { dur: 2.0 });
  }

  // =============== 9. 笔记（第二个 drop） ===============
  {
    const [t0, t1] = S.notes;
    updaters.push(sectionHead('notes', 'Notes · 高亮与互链', '五色高亮，[[ 一下就链上', [0, 1, 2, 3], t0, t1));
    featureWin('notes1', 'notes-highlight-marks', [
      [t0 - 0.2, base({ s: 1.35, o: 0, zs: L(2.0, 2.6), zx: 0.8, zy: 0.3 })],
      [t0 + 0.35, base({ zs: L(2.0, 2.6), zx: 0.8, zy: 0.3 })],
      [t0 + 3.4, base({ zs: L(2.2, 2.8), zx: 0.8, zy: 0.32 })],
      [t0 + 3.9, base({ x: WC.x - L(700, 500), ry: -30, o: 0, zs: L(2.2, 2.8), zx: 0.8, zy: 0.32 })],
    ], [{ f: [0.875, 0.315, 0.985, 0.34], t0: t0 + 0.8, t1: t0 + 3.6 }]);
    featureWin('notes2', 'note-links-inserted', [
      [t0 + 3.5, base({ x: WC.x + L(700, 500), ry: 30, o: 0, zs: L(1.9, 2.5), zx: 0.8, zy: 0.92 })],
      [t0 + 4.1, base({ zs: L(1.9, 2.5), zx: 0.8, zy: 0.92 })],
      [t1 - 0.3, base({ zs: L(2.05, 2.7), zx: 0.8, zy: 0.92 })],
      [t1 + 0.3, base({ y: WC.y + 400, rx: 30, o: 0, zs: L(2.05, 2.7), zx: 0.8, zy: 0.92 })],
    ], [{ f: [0.595, 0.86, 0.995, 0.99], t0: t0 + 4.5, t1: t1 }]);
    chip('notes-c1', '五种颜色 · ⌘⇧H', CHX, CHY, t0 + 1.0, t0 + 3.6);
    chip('notes-c2', '提到这一讲的笔记 · 双向链接', CHX, CHY, t0 + 4.6, t1);
    cue(t0, 'hit');
  }

  // =============== 10. 端到端加密 ===============
  {
    const [t0, t1] = S.sync;
    updaters.push(sectionHead('sync', 'Sync · 端到端加密', '网盘上只剩密文', [3, 4, 5, 6], t0, t1));
    const wx = L(WC.x - 280, WC.x);
    featureWin('sync', 'settings-sync-e2ee-enable', [
      [t0 - 0.3, base({ x: wx - L(600, 0), y: WC.y + L(0, 600), ry: L(-35, 0), rx: L(0, 30), o: 0, s: L(0.8, 1), zs: L(1.6, 2.4), zx: 0.5, zy: 0.5 })],
      [t0 + 0.8, base({ x: wx, s: L(0.8, 1), ry: L(6, 0), zs: L(1.6, 2.4), zx: 0.5, zy: 0.5 })],
      [t1 - 0.3, base({ x: wx, s: L(0.8, 1), ry: L(6, 0), zs: L(1.75, 2.6), zx: 0.5, zy: 0.52 })],
      [t1 + 0.3, base({ x: wx, y: WC.y - 300, s: 0.7, o: 0, zs: L(1.75, 2.6), zx: 0.5, zy: 0.52 })],
    ], [{ f: [0.365, 0.38, 0.635, 0.425], t0: t0 + 1.2, t1: t1 }]);
    // 密文瀑布 + 锁
    const g = grp('sync-cipher');
    const cwid = L(560, 900), chei = L(560, 330);
    const box = el('div', 'glass', g, { left: px(L(W - 120 - cwid, (W - cwid) / 2)), top: px(L(360, 1360)), width: px(cwid), height: px(chei), overflow: 'hidden' });
    const cols = Math.floor(cwid / 34);
    const r = rng(5);
    const colEls = Array.from({ length: cols }, (_, i) => {
      const s = Array.from({ length: 40 }, () => '0123456789abcdef+/='[Math.floor(r() * 19)]).join('\n');
      return { n: el('div', 'abs mono', box, { left: px(14 + i * 34), top: '0px', fontSize: px(24), lineHeight: '30px', color: 'rgba(111,208,168,0.55)', whiteSpace: 'pre' }, s), sp: 60 + r() * 90, off: r() * 600 };
    });
    const lockWrap = el('div', 'abs', box, { left: '50%', top: '50%', width: '150px', height: '150px', marginLeft: '-75px', marginTop: '-75px', borderRadius: '50%', background: 'rgba(4,6,5,0.85)', boxShadow: '0 0 0 2px rgba(111,208,168,0.6), 0 0 60px rgba(111,208,168,0.4)' });
    lockWrap.innerHTML = '<svg width="150" height="150" viewBox="0 0 150 150"><rect x="47" y="70" width="56" height="44" rx="8" fill="#6fd0a8"/><path d="M57 70 V58 a18 18 0 0 1 36 0 V70" fill="none" stroke="#6fd0a8" stroke-width="9" stroke-linecap="round"/><circle cx="75" cy="90" r="6" fill="#040605"/></svg>';
    const cap = el('div', 'abs', box, { left: '0', right: '0', bottom: '18px', textAlign: 'center', fontSize: px(24), color: '#cfe8dd' }, '本机先加密，再上传');
    cue(t0 + 1.4, 'lock');
    updaters.push((t) => {
      const on = t > t0 && t < t1 + 0.4;
      g.style.display = on ? '' : 'none';
      if (!on) return;
      const k = E.out(prog(t, t0 + 0.7, t0 + 1.3)) * (1 - E.io(prog(t, t1 - 0.3, t1 + 0.2)));
      box.style.opacity = k;
      box.style.transform = `translateX(${(1 - k) * 60}px)`;
      colEls.forEach((c) => { c.n.style.transform = `translateY(${-(((t - t0) * c.sp + c.off) % 600)}px)`; });
      const lk = E.back(prog(t, t0 + 1.4, t0 + 1.8));
      lockWrap.style.transform = `scale(${lerp(0.4, 1, lk)})`;
      lockWrap.style.opacity = clamp(lk * 2);
    });
    transition(t0);
  }

  // =============== 11. 手机 ===============
  {
    const [t0, t1] = S.phone;
    updaters.push(sectionHead('phone', 'Mobile · iOS / Android', '切走了，课还在放', [4, 5, 6, 7], t0, t1));
    const g = grp('phones', persp);
    const pw = L(330, 330), ph = Math.round(pw * 2532 / 1170) + 24;
    const srcs = ['phone-readme-review', 'phone-readme-workbench', 'phone-pause-board-discussion'];
    const ph3 = srcs.map((src, i) => {
      const p = el('div', 'phone', g, { width: px(pw), height: px(ph), left: px(-pw / 2 - 12), top: px(-ph / 2 - 12) });
      const scr = el('div', 'scr', p);
      const im = el('img', '', scr); im.src = 'shots/' + src + '.png';
      el('div', 'island', p);
      return p;
    });
    const pill = el('div', 'chip', g, { fontSize: px(28), left: px(W / 2), top: px(L(WC.y + 330, WC.y + 460)), transform: 'translateX(-50%)' });
    pill.innerHTML = '<span style="display:inline-flex;gap:4px;align-items:flex-end;height:22px;margin-right:12px;vertical-align:-3px">' + [0, 1, 2, 3, 4].map((i) => `<i data-b="${i}" style="display:inline-block;width:5px;background:#6fd0a8;border-radius:3px;height:10px"></i>`).join('') + '</span>后台播放 · 熄屏也接着放';
    const bars = [...pill.querySelectorAll('i')];
    cue(t0 + 0.4, 'whoosh'); cue(t0 + 0.6, 'whoosh');
    updaters.push((t) => {
      const on = t > t0 - 0.3 && t < t1 + 0.5;
      g.style.display = on ? '' : 'none';
      if (!on) return;
      const out = E.io(prog(t, t1 - 0.3, t1 + 0.3));
      ph3.forEach((p, i) => {
        const k = E.out(prog(t, t0 + 0.2 + i * 0.15, t0 + 1.2 + i * 0.15));
        const spread = L(400, 330);
        const x = W / 2 + (i - 1) * spread * k, y = WC.y + L(40, 80) + (1 - k) * 900 + out * 300;
        const ry = (i - 1) * -16 * k, rz = (i - 1) * 4 * k;
        const sc = (i === 1 ? 1.08 : 0.92) * (L(1, 1.25));
        p.style.transform = `translate3d(${x}px, ${y}px, ${i === 1 ? 60 : 0}px) rotateY(${ry}deg) rotateZ(${rz}deg) scale(${sc})`;
        p.style.opacity = k * (1 - out);
        p.style.zIndex = i === 1 ? 3 : 1;
      });
      const pk = E.back(prog(t, t0 + 1.6, t0 + 2.0)) * (1 - out);
      pill.style.opacity = clamp(pk * 1.5); pill.style.transform = `translateX(-50%) scale(${lerp(0.7, 1, Math.min(1, pk))})`;
      bars.forEach((b, i) => { b.style.height = px(6 + 16 * Math.abs(Math.sin(t * 7 + i * 1.3))); });
    });
  }

  // =============== 12. 还有一大堆 ===============
  {
    const [t0, t1] = S.wall;
    updaters.push(sectionHead('wall', 'And more · 还有', '还有一大堆', [], t0, t1 - 1));
    const g = grp('wall', persp);
    const items = [
      ['填空按数学等价判分', '0.5 和 1/2 都算对', 'quiz-formula-answered', [0.6, 0.47, 0.99, 0.62]],
      ['拍下手写解答', '先认字，再判分', 'quiz-photo-graded', [0.64, 0.52, 0.86, 0.77]],
      ['导出到日历', '考试日和每天复习量', 'calendar-export-done', [0.33, 0.38, 0.67, 0.62]],
      ['⌘K 跳到 12:30', '命令面板直接跳时间', 'command-palette-time', [0.27, 0.1, 0.73, 0.34]],
      ['复习播客', '一章改写成两人对谈'], ['逐句暂停', '跟读、听写正合适'], ['从画面读字幕', '烧在画面里的也能认'], ['双语字幕导出', 'SRT · VTT · Markdown'],
      ['全局代理', '一处设置，处处生效'], ['助手记忆', '记住你的基础和目标'], ['导入 PPT', '课件页换成原文'], ['朗读笔记', '念到哪句标到哪句'],
    ];
    const cols = L(4, 2), tw = L(400, 480), th = L(230, 180), gx = L(28, 24), gy = L(28, 20);
    const rows = Math.ceil(items.length / cols);
    const gw = cols * tw + (cols - 1) * gx, gh = rows * th + (rows - 1) * gy;
    const ox = (W - gw) / 2, oy = L(250, 430);
    const tiles = items.map(([t, d, shot, f], i) => {
      const c = i % cols, r = Math.floor(i / cols);
      const tl = el('div', 'tile', g, { width: px(tw), height: px(th), left: px(ox + c * (tw + gx)), top: px(oy + r * (th + gy)) });
      if (shot) {
        const sw = tw - 32, sh = th - 92;
        const bgW = sw / (f[2] - f[0]);
        const bgH = bgW * SHOT_H / SHOT_W;
        const sh2 = Math.min(sh, (f[3] - f[1]) * bgH);
        el('div', 'shot', tl, { left: '16px', top: '16px', width: px(sw), height: px(sh2), backgroundImage: `url(shots/${shot}.png)`, backgroundSize: `${bgW}px ${bgH}px`, backgroundPosition: `${-f[0] * bgW}px ${-f[1] * bgH}px`, boxShadow: '0 0 0 1px rgba(255,255,255,0.1)' });
        el('div', 't', tl, { left: '18px', bottom: '40px', fontSize: px(26) }, t);
        el('div', 'd', tl, { left: '18px', bottom: '12px', fontSize: px(20) }, d);
      } else {
        el('div', 't', tl, { left: '24px', top: px(th / 2 - 46), fontSize: px(L(36, 38)) }, t);
        el('div', 'd', tl, { left: '24px', top: px(th / 2 + 6), fontSize: px(L(24, 26)) }, d);
      }
      return tl;
    });
    // 「就不一个个念了」：更多小签飞进来铺满
    const more = ['考理解的出题风格', '答题标把握', '同义知识点合并', '掌握依据', '扫描版 PDF 认字', 'Word 公式转 LaTeX', '看课变暗模式', '按意思重新断句', '翻译术语表', '课件公式页重认', '笔记三方合并', '考试日跨设备同步', '截图框选', '笔记模板', '查找替换', '中英文自动加空格', 'Kimi / 硅基流动余额', '手动导入习题', '画中画', 'MCP 跳回链接'];
    const r = rng(11);
    const mEls = more.map((s) => ({ n: el('div', 'chip', g, { fontSize: px(L(24, 26)), left: '0', top: '0' }, s), x: r() * (W - 300) + 150, y: L(260, 420) + r() * (L(700, 1200)), a: r() * 30 - 15 }));
    const pops = items.map((_, i) => t0 + 0.6 + i * BEAT);
    pops.forEach((p) => cue(p, 'pop'));
    more.forEach((_, i) => cue(t0 + 6.0 + i * 0.09, 'pop_small'));
    cue(t1 - 1.0, 'riser', { dur: 1.0 });
    updaters.push((t) => {
      const on = t > t0 - 0.2 && t < t1 + 0.3;
      g.style.display = on ? '' : 'none';
      if (!on) return;
      const pull = E.io(prog(t, t0 + 5.6, t1 - 1.2));
      const rush = ease.inExpo(prog(t, t1 - 0.9, t1));
      g.style.transform = `translateZ(${-pull * 500 + rush * 1500}px) rotateX(${pull * 10}deg) rotateZ(${pull * -3}deg)`;
      g.style.opacity = 1 - prog(t, t1 - 0.25, t1 + 0.1);
      tiles.forEach((tl, i) => {
        const k = E.back(prog(t, pops[i], pops[i] + 0.35));
        tl.style.opacity = clamp(k * 1.6);
        tl.style.transform = `scale(${lerp(0.6, 1, Math.min(1, k))})`;
      });
      mEls.forEach((m, i) => {
        const k = E.back(prog(t, t0 + 6.0 + i * 0.09, t0 + 6.35 + i * 0.09));
        m.n.style.opacity = clamp(k * 1.6);
        m.n.style.transform = `translate(${m.x}px, ${m.y}px) translateX(-50%) rotate(${m.a * (1 - k) * 0.3}deg) scale(${lerp(0.4, 1, Math.min(1, k))})`;
      });
    });
  }

  // =============== 13. 结尾 ===============
  {
    const [t0, t1] = S.end;
    const g = grp('end');
    const cy = L(330, 620);
    const icon = el('img', 'abs', g, { width: px(130), height: px(130), left: px(W / 2 - 65), top: px(cy - 170) });
    icon.src = 'icon.png';
    const word = el('div', 'abs', g, { left: px(W / 2), top: px(cy), transform: 'translateX(-50%)', fontFamily: 'var(--serif)', fontWeight: 600, fontSize: px(L(132, 120)), color: '#fff', whiteSpace: 'nowrap', lineHeight: 1 }, 'CoursePilot');
    const ver = el('div', 'abs', g, { left: px(W / 2), top: px(cy + L(150, 140)), transform: 'translateX(-50%)', fontFamily: 'var(--sans)', fontWeight: 700, fontSize: px(46), color: 'var(--g)', letterSpacing: '0.04em' }, 'v0.6.0');
    const tags = el('div', 'abs', g, { left: px(W / 2), top: px(cy + L(230, 230)), transform: 'translateX(-50%)', fontSize: px(L(40, 44)), fontWeight: 700, color: '#e4ebe7', whiteSpace: 'nowrap', letterSpacing: '0.06em' }, '免费 · 开源 · 本地优先');
    const plat = el('div', 'abs', g, { left: px(W / 2), top: px(cy + L(305, 315)), transform: 'translateX(-50%)', fontFamily: 'var(--sans)', fontSize: px(L(30, 32)), fontWeight: 500, color: '#9aa59f', whiteSpace: 'nowrap', letterSpacing: '0.05em' }, 'macOS · Windows · iOS · Android');
    const url = el('div', 'abs mono', g, { left: px(W / 2), top: px(cy + L(385, 400)), transform: 'translateX(-50%)', fontSize: px(L(32, 30)), color: '#cfe8dd', whiteSpace: 'nowrap', padding: '0.35em 0.9em', borderRadius: '12px', background: 'rgba(111,208,168,0.10)', border: '1px solid rgba(111,208,168,0.4)' }, 'github.com/wansui976/CoursePilot');
    const credit = el('div', 'abs', g, { left: px(W / 2), top: px(H - L(60, 120)), transform: 'translateX(-50%)', fontFamily: 'var(--sans)', fontSize: px(L(18, 20)), color: 'rgba(200,210,205,0.55)', whiteSpace: 'nowrap', textAlign: 'center' }, 'Music: “Voxel Revolution” by Kevin MacLeod (incompetech.com) · CC BY 4.0 · Clawd 客串 · Made with Claude Code');
    const cl = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    cl.setAttribute('width', 200); cl.setAttribute('height', 120);
    Object.assign(cl.style, { position: 'absolute', left: px(L(W - 260, W / 2 - 100)), top: px(L(H - 230, H - 330)), overflow: 'visible' });
    g.appendChild(cl);
    const clawd = new Clawd(cl, { unit: 7 });
    cue(t0 + 0.05, 'hit_soft'); cue(t0 + 2.4, 'tick'); cue(t0 + 3.0, 'tick'); cue(t0 + 3.6, 'tick');
    updaters.push((t) => {
      const on = t > t0 - 0.2;
      g.style.display = on ? '' : 'none';
      if (!on) return;
      const ik = E.back(prog(t, t0 + 0.1, t0 + 0.8));
      icon.style.opacity = clamp(ik * 2); icon.style.transform = `scale(${lerp(0.5, 1, ik)})`;
      const wk = E.expo(prog(t, t0 + 0.3, t0 + 1.1));
      word.style.opacity = wk; word.style.transform = `translateX(-50%) scale(${lerp(1.15, 1, wk)})`;
      word.style.filter = wk < 0.98 ? `blur(${(1 - wk) * 10}px)` : 'none';
      fadeIn(ver, t, t0 + 1.0, 999); fadeIn(tags, t, t0 + 2.4, 999); fadeIn(plat, t, t0 + 3.0, 999); fadeIn(url, t, t0 + 3.6, 999); fadeIn(credit, t, t0 + 5.0, 999, 8);
      // Clawd 从下面跳上来挥手
      const ck = prog(t, t0 + 4.2, t0 + 4.8);
      const hop = t < t0 + 4.8 ? Math.sin(Math.PI * ck) * 50 : 0;
      clawd.update({ x: 100, y: 100 - hop + (t < t0 + 4.2 ? 200 : 0), opacity: t < t0 + 4.2 ? 0 : 1, wave: t > t0 + 5.0 && t < t0 + 8 ? 1 : 0, waveFlip: Math.sin(t * 25) > 0, blink: t % 3 > 2.9 ? 1 : 0, shadow: 0.5, squash: t > t0 + 4.8 && t < t0 + 5.1 ? 0.4 : 0 });
    });
  }

  // =============== 每一帧 ===============
  function seek(t) {
    // 背景光：开场暗，drop 时亮，间奏时收一点
    const energy = t < DROP1 ? lerp(0.25, 0.55, prog(t, 0, DROP1)) : t < BREAK ? 1 : t < DROP2 ? 0.7 : t < S.end[0] ? 1 : 0.8;
    glows.forEach((gl, i) => {
      const a = t * (0.07 + i * 0.03) + i * 2.1;
      const x = W / 2 + Math.cos(a) * W * (0.25 + i * 0.08) - parseFloat(gl.style.width) / 2;
      const y = H * (0.55 + 0.1 * i) + Math.sin(a * 1.3) * H * 0.18 - parseFloat(gl.style.height) / 2;
      gl.style.transform = `translate(${x}px, ${y}px)`;
      gl.style.opacity = energy * (i === 0 ? 0.9 : 0.7);
    });
    gridBg.style.opacity = 0.5 + 0.5 * energy;
    // 打在拍子上的轻微脉冲（两个 drop 段）
    let pulse = 0;
    if ((t > DROP1 && t < BREAK) || (t > DROP2 && t < S.end[0])) { const ph = ((t - B0) % BEAT) / BEAT; pulse = Math.exp(-ph * 9) * 0.006; }
    persp.style.transform = `scale(${1 + pulse})`;
    for (const u of updaters) u(t);
    // 闪白
    const fl = Math.max(0.55 * Math.exp(-Math.max(0, t - DROP1) * 7) * (t >= DROP1 ? 1 : 0), 0.4 * Math.exp(-Math.max(0, t - DROP2) * 7) * (t >= DROP2 ? 1 : 0), 0.35 * Math.exp(-Math.max(0, t - S.end[0]) * 6) * (t >= S.end[0] ? 1 : 0));
    flash.style.opacity = fl;
    grain.style.backgroundPosition = `${Math.floor(rng(Math.floor(t * 24) + 3)() * 256)}px ${Math.floor(rng(Math.floor(t * 24) + 9)() * 256)}px`;
    black.style.opacity = Math.max(1 - E.out(prog(t, 0, 1.2)), E.io(prog(t, 124.6, 125.9)));
    // 字幕
    if (A.subs) {
      const line = narr.find((l) => t >= l.start && t <= l.end + 0.15);
      if (line) {
        const txt = P ? wrapPortrait(line.sub) : line.sub;
        if (subsSpan.textContent !== txt) subsSpan.textContent = txt;
        subsBox.style.display = 'flex';
        subsSpan.style.opacity = Math.min(prog(t, line.start, line.start + 0.12), 1 - prog(t, line.end, line.end + 0.15));
      } else subsBox.style.display = 'none';
    } else subsBox.style.display = 'none';
  }

  // 字体都加载好
  const allText = stage.innerText + narr.map((l) => l.sub).join('');
  await Promise.all([
    ...['500', '600', '700', '800', '900'].map((w) => document.fonts.load(`${w} 40px "Noto Sans SC"`, allText)),
    ...['600', '700', '900'].map((w) => document.fonts.load(`${w} 40px "Noto Serif SC"`, allText)),
    document.fonts.load('600 40px "Newsreader Variable"', 'CoursePilot'),
    document.fonts.load('600 40px "Instrument Sans Variable"', allText),
    document.fonts.load('500 40px "JetBrains Mono Variable"', allText),
  ]);
  await document.fonts.ready;
  await Promise.all([...stage.querySelectorAll('img')].map((im) => (im.complete ? 0 : new Promise((r) => { im.onload = r; im.onerror = r; }))));
  // 背景图（拼贴里的截图）也先解码
  await Promise.all(['quiz-formula-answered', 'quiz-photo-graded', 'calendar-export-done', 'command-palette-time'].map((n) => new Promise((r) => { const im = new Image(); im.onload = r; im.onerror = r; im.src = `shots/${n}.png`; })));
  return { duration: A.until || 126, seek, events, narration: narr };
}

function wrapPortrait(text, max = 14) {
  const wid = (c) => (/[\x00-\x7f]/.test(c) ? 0.5 : 1);
  const out = [];
  for (const para of text.split('\n')) {
    let rest = [...para];
    while (rest.reduce((w, c) => w + wid(c), 0) > max) {
      let cut = -1, w = 0;
      for (let i = 0; i < rest.length; i++) { w += wid(rest[i]); if (w > max) break; if (/[，、；：？！。]/.test(rest[i]) && i > 3) cut = i + 1; }
      if (cut < 0) { w = 0; cut = 0; while (cut < rest.length && (w += wid(rest[cut])) <= max) cut++; }
      out.push(rest.slice(0, cut).join('').trim());
      rest = [...rest.slice(cut).join('').trim()];
    }
    if (rest.length) out.push(rest.join(''));
  }
  return out.join('\n');
}

function grainTile() {
  const n = 256;
  const c = document.createElement('canvas');
  c.width = c.height = n;
  const x = c.getContext('2d');
  const img = x.createImageData(n, n);
  const r = rng(99);
  for (let i = 0; i < n * n; i++) { const v = 128 + (r() - 0.5) * 255; img.data[i * 4] = img.data[i * 4 + 1] = img.data[i * 4 + 2] = v; img.data[i * 4 + 3] = 255; }
  x.putImageData(img, 0, 0);
  return c.toDataURL('image/png');
}
