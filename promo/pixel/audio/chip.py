"""芯片音乐 + 8-bit 音效：两路方波、一路三角波、一路噪声，和红白机一样的配方。

  python3 pixel/audio/chip.py --events out/pixel-16x9.events.json --dur 18.5 --out out/pixel-16x9 [--voice out/pixel-voice/voice.wav]

音乐按画面的段落写死在 SECTIONS 里（片头 / 关卡标题卡 / 关卡），每段落在小节线上；
音效按画面事件（events.json）一个个放。出 <out>.music.wav / .sfx.wav / .mix.wav。
"""
import argparse, json, subprocess, os
import numpy as np

SR = 48000
ap = argparse.ArgumentParser()
ap.add_argument('--events', required=True)
ap.add_argument('--dur', type=float, required=True)
ap.add_argument('--out', required=True)
ap.add_argument('--voice', default=None)
ap.add_argument('--narration', default=os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), 'script', 'narration.json'))
a = ap.parse_args()
N = int(a.dur * SR)

NOTE = {'C': 0, 'C#': 1, 'D': 2, 'D#': 3, 'E': 4, 'F': 5, 'F#': 6, 'G': 7, 'G#': 8, 'A': 9, 'A#': 10, 'B': 11}


def freq(n):
    if n in ('.', '-', None):
        return None
    name, octv = n[:-1], int(n[-1])
    return 440.0 * 2 ** ((NOTE[name] + 12 * (octv + 1) - 69) / 12)


def pulse(f, n, duty=0.5, ph=0.0):
    t = (np.arange(n) / SR) * f + ph
    return np.where((t % 1.0) < duty, 1.0, -1.0)


def tri(f, n):
    t = (np.arange(n) / SR) * f
    x = 2 * np.abs(2 * (t % 1.0) - 1) - 1
    return np.round(x * 7.5) / 7.5  # 4 位量化，像红白机的三角波


def adsr(n, a=0.005, d=0.06, s=0.6, r=0.04):
    e = np.ones(n) * s
    na, nd, nr = int(a * SR), int(d * SR), int(r * SR)
    na = min(na, n); e[:na] = np.linspace(0, 1, na) if na else e[:na]
    nd2 = min(nd, max(0, n - na)); e[na:na + nd2] = np.linspace(1, s, nd2) if nd2 else e[na:na + nd2]
    nr = min(nr, n); e[n - nr:] *= np.linspace(1, 0, nr) if nr else 1
    return e


_lfsr_cache = {}
def noise(n, period=1):
    key = (n, period)
    rng = np.random.default_rng(3 + period)
    x = rng.choice([-1.0, 1.0], size=n // period + 2)
    return np.repeat(x, period)[:n]


music = np.zeros(N)


def put(buf, sig, t):
    i = int(t * SR)
    if i >= len(buf) or i + len(sig) <= 0:
        return
    j0 = max(0, i); j1 = min(len(buf), i + len(sig))
    buf[j0:j1] += sig[j0 - i:j1 - i]


def seq(t0, bpm, steps, notes, voice, vol, duty=0.5, gate=0.85, end=None):
    """notes：用空格分隔的音符串，一格一个 steps 分之一拍（'.' 休止，'-' 延长上一个音）。"""
    step = 60.0 / bpm / steps
    toks = notes.split()
    i = 0
    while i < len(toks):
        n = toks[i]
        L = 1
        while i + L < len(toks) and toks[i + L] == '-':
            L += 1
        t = t0 + i * step
        if end is not None and t >= end:
            break
        f = freq(n)
        if f:
            ln = int(step * L * gate * SR)
            if voice == 'pulse':
                s = pulse(f, ln, duty) * adsr(ln, d=0.08, s=0.55)
            elif voice == 'tri':
                s = tri(f, ln) * adsr(ln, a=0.002, d=0.02, s=0.9, r=0.01)
            put(music, s * vol, t)
        i += L


def drums(t0, bpm, pattern, vol=1.0, end=None):
    """pattern：k 底鼓 s 军鼓 h 镲 . 空，十六分音符一格。"""
    step = 60.0 / bpm / 4
    for i, c in enumerate(pattern.replace(' ', '')):
        t = t0 + i * step
        if end is not None and t >= end:
            break
        if c == 'k':
            ln = int(0.12 * SR)
            f = np.linspace(150, 40, ln)
            ph = np.cumsum(f) / SR
            s = (2 * np.abs(2 * (ph % 1) - 1) - 1) * np.exp(-np.arange(ln) / SR * 28)
            put(music, s * 0.55 * vol, t)
        elif c == 's':
            ln = int(0.14 * SR)
            put(music, noise(ln, 2) * np.exp(-np.arange(ln) / SR * 22) * 0.28 * vol, t)
        elif c == 'h':
            ln = int(0.04 * SR)
            put(music, noise(ln, 1) * np.exp(-np.arange(ln) / SR * 90) * 0.09 * vol, t)


BPM = 150
BAR = 60 / BPM * 4  # 1.6 秒

# ---------- 片头：C 大调的号角，2 小节半 ----------
T0 = 0.9
seq(T0, BPM, 4,
    'C5 . E5 . G5 . C6 - - . B5 . C6 - - - '
    'A5 . . G5 F5 . A5 . C6 - - . D6 - - - '
    'E6 - - - - - - - . . . . . . . . ', 'pulse', 0.16, 0.5, end=4.5)
seq(T0, BPM, 4,
    'E4 . G4 . C5 . E5 - - . D5 . E5 - - - '
    'F4 . . E4 D4 . F4 . A4 - - . B4 - - - '
    'C5 - - - - - - - . . . . . . . . ', 'pulse', 0.09, 0.25, end=4.5)
seq(T0, BPM, 2, 'C3 C3 G2 G2 C3 C3 E3 G3 F2 F2 C3 C3 G2 G2 B2 D3 C3 - - - . . . .', 'tri', 0.5, end=4.5)
drums(T0, BPM, 'k... h... s... h... k.k. h... s... hhhh k... h... s... h... k.k. h... s.s. ssss k... ', end=4.5)

# ---------- 段落：每段从自己的开头起算，落在小节线上 ----------
def card_jingle(t0, end):
    seq(t0, BPM, 4, 'G5 . E5 . C5 . E5 . G5 - - - C6 - - - ', 'pulse', 0.1, 0.25, end=end)
    seq(t0, BPM, 2, 'C3 . G2 . C3 - - .', 'tri', 0.4, end=end)

A = ('E5 . G5 . C6 . G5 . A5 . G5 . E5 . D5 . '
     'C5 . E5 . A5 . E5 . G5 . E5 . C5 . A4 . '
     'F5 . A5 . C6 . A5 . G5 . F5 . A5 . C6 . '
     'B5 . A5 . G5 . D5 . G5 - - - . . . . ')
B = ('C6 . . B5 C6 . E6 . D6 . C6 . B5 . G5 . '
     'A5 . . G5 A5 . C6 . B5 . A5 . E5 . . . '
     'F5 . A5 . C6 . F6 . E6 . D6 . C6 . A5 . '
     'B5 . D6 . G6 - - - F6 . E6 . D6 . B5 . ')
bass = ('C3 C4 C3 C4 C3 C4 G2 G3 A2 A3 A2 A3 E3 E4 E3 A2 '
        'F2 F3 F2 F3 C3 C4 F2 A2 G2 G3 G2 G3 D3 D4 B2 G2 ')
arp = {'C': 'C5 E5 G5 C6', 'Am': 'A4 C5 E5 A5', 'F': 'F4 A4 C5 F5', 'G': 'G4 B4 D5 G5', 'E': 'E4 G#4 B4 E5', 'Dm': 'D4 F4 A4 D5'}

def level_theme(t0, end, variant='main'):
    t = t0; loop = 0
    while t < end:
        if variant == 'cave':
            # 地下：只有琶音和低音，安静一点
            seq(t, BPM, 2, bass, 'tri', 0.45, end=end)
            for bi, ch in enumerate(['Am', 'F', 'C', 'G']):
                seq(t + bi * BAR, BPM, 4, ' '.join([arp[ch]] * 4), 'pulse', 0.06, 0.125, gate=0.5, end=end)
            drums(t, BPM, ('k...h...k.k.h...' * 4), 0.7, end=end)
        else:
            seq(t, BPM, 4, A if loop % 2 == 0 else B, 'pulse', 0.14, 0.5, end=end)
            seq(t, BPM, 2, bass, 'tri', 0.5, end=end)
            for bi, ch in enumerate(['C', 'Am', 'F', 'G']):
                seq(t + bi * BAR, BPM, 4, ' '.join([arp[ch]] * 4), 'pulse', 0.045, 0.125, gate=0.6, end=end)
            drums(t, BPM, ('k.h.s.h.k.k.s.h.' * 4), end=end)
        t += 4 * BAR; loop += 1

BOSS_M = ('A5 . A5 C6 B5 . A5 . E5 . . E5 G5 . F5 E5 '
          'F5 . F5 A5 G5 . F5 . C5 . . C5 E5 . D5 C5 '
          'D5 . D5 F5 E5 . D5 . G5 . . G5 B5 . A5 G5 '
          'E5 . G#5 . B5 . E6 . D6 . B5 . G#5 . E5 . ')
BOSS_B = ('A2 A2 A3 A2 A2 A2 A3 A2 F2 F2 F3 F2 F2 F2 F3 F2 '
          'D2 D2 D3 D2 D2 D2 D3 D2 E2 E2 E3 E2 E2 E2 E3 E2 ')
def boss_theme(t0, end):
    t = t0
    while t < end:
        seq(t, BPM, 4, BOSS_M, 'pulse', 0.13, 0.5, end=end)
        seq(t, BPM, 4, BOSS_B.replace(' ', ' ') , 'tri', 0.5, gate=0.7, end=end)
        for bi, ch in enumerate(['Am', 'F', 'Dm', 'E']):
            seq(t + bi * BAR, BPM, 4, ' '.join([arp[ch]] * 4), 'pulse', 0.05, 0.125, gate=0.5, end=end)
        drums(t, BPM, ('k.k.s.k.k.k.s.hh' * 4), 1.1, end=end)
        t += 4 * BAR

def victory(t0, end):
    seq(t0, BPM * 1.2, 4, 'C5 E5 G5 C6 - - E6 - - - G6 - - - - - - - ', 'pulse', 0.15, 0.5, end=end)
    seq(t0, BPM * 1.2, 4, 'E4 G4 C5 E5 - - G5 - - - B5 - - - - - - - ', 'pulse', 0.08, 0.25, end=end)
    seq(t0, BPM * 1.2, 2, 'C3 . G2 . C3 . . . C4 - - - ', 'tri', 0.5, end=end)

def finale(t0, end):
    # 通关：号角 + 片头主题慢一点再来一遍
    seq(t0, BPM, 4, 'G5 G5 G5 . C6 - - - . . . . . . . . E6 - - - D6 - - - C6 - - - - - - - ', 'pulse', 0.15, 0.5, end=end)
    seq(t0, BPM, 2, 'C3 C3 C3 . F2 F2 G2 G2 C3 - - - - - - - ', 'tri', 0.5, end=end)
    drums(t0, BPM, 'k.k.k...s...s...k...h...s...ssss', end=end)
    t = t0 + 2 * BAR
    melody = ('C5 . E5 . G5 . C6 - - . B5 . C6 - - - '
              'A5 . . G5 F5 . A5 . C6 - - . D6 - - - '
              'E6 - - . D6 . C6 . B5 . G5 . A5 . B5 . '
              'C6 - - - - - - - - - - - - - - - ')
    seq(t, BPM, 4, melody, 'pulse', 0.13, 0.5, end=end)
    seq(t, BPM, 2, 'C3 G2 C3 G2 F2 C3 G2 D3 A2 E3 F2 G2 C3 - - - ', 'tri', 0.45, end=end)
    drums(t, BPM, 'k...h...s...h...' * 8, 0.8, end=end)

SECTIONS = [
    ('card', 5.3, 7.1), ('level', 7.2, 28.3),
    ('card', 28.45, 29.35), ('boss', 29.4, 43.3), ('victory', 43.4, 46.1),
    ('card', 46.25, 47.15), ('level', 47.2, 49.5), ('cave', 49.6, 62.3),
    ('card', 62.45, 63.35), ('level', 63.4, 80.1),
    ('card', 80.25, 81.15), ('level', 81.2, 98.1),
    ('card', 98.25, 99.15), ('level', 99.2, 109.5),
    ('finale', 109.6, 120.0),
]
for kind, t0, t1 in SECTIONS:
    if t0 >= a.dur:
        continue
    t1 = min(t1, a.dur)
    {'card': card_jingle, 'level': level_theme, 'boss': boss_theme, 'victory': victory, 'finale': finale}.get(kind, lambda x, y: level_theme(x, y, 'cave'))(t0, t1)

# ---------- 音效 ----------
sfx = np.zeros(N)
def sweep(f0, f1, d, duty=0.5, vol=0.2):
    n = int(d * SR)
    f = np.geomspace(f0, f1, n)
    ph = np.cumsum(f) / SR
    return np.where((ph % 1) < duty, 1.0, -1.0) * np.linspace(1, 0.2, n) * vol

def tones(fs, d, duty=0.5, vol=0.18):
    return np.concatenate([pulse(f, int(d * SR), duty) * adsr(int(d * SR), d=0.03, s=0.7, r=0.01) * vol for f in fs])

events = json.load(open(a.events))
for e in events:
    ty, tt = e['type'], e['t']
    if ty == 'jump': put(sfx, sweep(260, 700, 0.16, 0.5, 0.14), tt)
    elif ty == 'bump': put(sfx, sweep(180, 90, 0.09, 0.5, 0.2), tt)
    elif ty == 'coin': put(sfx, tones([988, 1319], 0.07, 0.5, 0.13) * 1.0, tt)
    elif ty == 'hurt':
        put(sfx, sweep(600, 120, 0.3, 0.25, 0.16), tt)
        ln = int(0.25 * SR); put(sfx, noise(ln, 4) * np.linspace(0.15, 0, ln), tt)
    elif ty == 'stamp':
        ln = int(0.18 * SR); put(sfx, noise(ln, 6) * np.exp(-np.arange(ln) / SR * 18) * 0.35, tt)
        put(sfx, sweep(120, 60, 0.12, 0.5, 0.2), tt)
    elif ty == 'card': put(sfx, tones([784, 988, 1175, 1568], 0.05, 0.25, 0.12), tt)
    elif ty == 'blip': put(sfx, tones([1047, 1319], 0.05, 0.125, 0.09), tt)
    elif ty == 'pipe':
        n = int(0.5 * SR); f = 400 + 120 * np.sin(np.arange(n) / SR * 2 * np.pi * 14) - np.linspace(0, 250, n)
        ph = np.cumsum(f) / SR; put(sfx, np.where((ph % 1) < 0.5, 1.0, -1.0) * np.linspace(0.13, 0, n), tt)
    elif ty == 'land': put(sfx, sweep(140, 70, 0.06, 0.5, 0.12), tt)
    elif ty == 'start':
        put(sfx, tones([523, 659, 784, 1047, 1319], 0.06, 0.25, 0.14), tt)
    elif ty == 'logo': put(sfx, sweep(200, 1600, 0.6, 0.125, 0.07), tt)
    elif ty == 'tick': put(sfx, tones([1568], 0.03, 0.125, 0.08), tt)
    elif ty == 'chest': put(sfx, tones([392, 494, 587, 784, 988], 0.06, 0.5, 0.12), tt)
    elif ty == 'item': put(sfx, tones([659, 880, 1319], 0.05, 0.25, 0.11), tt)
    elif ty == 'boss':
        put(sfx, sweep(400, 60, 0.8, 0.5, 0.16), tt)
        ln = int(0.6 * SR); put(sfx, noise(ln, 8) * np.linspace(0.12, 0, ln), tt)
    elif ty == 'type':
        for k in range(int(e.get('dur', 0.5) * 18)): put(sfx, tones([1200 + (k % 3) * 80], 0.012, 0.25, 0.05), tt + k / 18)
    elif ty == 'shoot': put(sfx, sweep(1400, 300, 0.18, 0.25, 0.12), tt)
    elif ty == 'hit':
        ln = int(0.15 * SR); put(sfx, noise(ln, 3) * np.exp(-np.arange(ln) / SR * 20) * 0.3, tt); put(sfx, sweep(300, 80, 0.12, 0.5, 0.15), tt)
    elif ty == 'boom':
        ln = int(1.0 * SR); put(sfx, noise(ln, 10) * np.exp(-np.arange(ln) / SR * 3.5) * 0.35, tt)
    elif ty == 'clear': put(sfx, tones([523, 659, 784, 1047], 0.08, 0.5, 0.1), tt)
    elif ty == 'warp': put(sfx, sweep(300, 2400, 0.35, 0.125, 0.09), tt); put(sfx, sweep(2400, 600, 0.25, 0.125, 0.07), tt + 0.35)
    elif ty == 'zap':
        ln = int(0.3 * SR); put(sfx, noise(ln, 1) * np.linspace(0.2, 0, ln), tt); put(sfx, sweep(2000, 200, 0.3, 0.5, 0.08), tt)
    elif ty == 'levelup': put(sfx, tones([523, 659, 784, 1047, 1319, 1568], 0.045, 0.25, 0.11), tt)
    elif ty == 'stomp': put(sfx, sweep(500, 100, 0.12, 0.5, 0.18), tt); put(sfx, tones([1319, 1760], 0.05, 0.5, 0.08), tt + 0.1)
    elif ty == 'card_in': put(sfx, tones([784, 659, 523], 0.07, 0.25, 0.08), tt)
    elif ty == 'fanfare': pass
    elif ty == 'save': put(sfx, tones([880, 1109, 1319, 1760], 0.08, 0.125, 0.09), tt + 1.2)

# 轻微低通，去掉方波太刺的高频（像电视机喇叭）
def lp(x, a_=0.35):
    y = np.zeros_like(x); acc = 0.0
    # 一阶低通：向量化写法
    from scipy.signal import lfilter
    return lfilter([a_], [1, a_ - 1], x)

music = lp(music, 0.45)
sfx = lp(sfx, 0.5)

# 给旁白让位
t_axis = np.arange(N) / SR
duck = np.ones(N)
if os.path.exists(a.narration):
    for l in json.load(open(a.narration))['lines']:
        duck = np.minimum(duck, np.interp(t_axis, [l['start'] - 0.2, l['start'], l['end'], l['end'] + 0.3], [1, 0.35, 0.35, 1], left=1, right=1))
music *= duck
music *= np.clip((a.dur - t_axis) / 0.6, 0, 1)

mix = music * 0.45 + sfx * 0.8
if a.voice and os.path.exists(a.voice):
    v = np.frombuffer(subprocess.run(['ffmpeg', '-v', 'quiet', '-i', a.voice, '-ac', '1', '-ar', str(SR), '-f', 'f32le', '-'], capture_output=True).stdout, np.float32).astype(np.float64)[:N]
    vv = np.zeros(N); vv[:len(v)] = v
    mix = mix * 0.85 + vv * 1.0
peak = np.abs(mix).max()
if peak > 0.97:
    mix *= 0.97 / peak


def write(path, x):
    st = np.stack([x, x], 1).astype(np.float32)
    p = subprocess.Popen(['ffmpeg', '-v', 'error', '-y', '-f', 'f32le', '-ar', str(SR), '-ac', '2', '-i', '-', path], stdin=subprocess.PIPE)
    p.communicate(st.tobytes())


write(a.out + '.music.wav', music)
write(a.out + '.sfx.wav', sfx)
write(a.out + '.mix.wav', mix)
print('ok', a.out)
