"""v0.6.0 宣传片的声音：Voxel Revolution 整首 + 按画面事件放的音效 + 旁白（压低音乐给旁白让位）。

  python3 v06/audio.py --events out/v06-16x9.events.json --out out/v06-16x9
"""
import argparse, json, os, subprocess
import numpy as np
from scipy.signal import butter, sosfilt, fftconvolve

SR = 48000
HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
ap = argparse.ArgumentParser()
ap.add_argument('--events', required=True)
ap.add_argument('--out', required=True)
ap.add_argument('--dur', type=float, default=126)
ap.add_argument('--music', default=os.path.join(ROOT, 'audio', 'music', 'Voxel_Revolution.mp3'))
ap.add_argument('--voice', default=os.path.join(ROOT, 'out', 'v06-voice', 'voice.wav'))
ap.add_argument('--narration', default=os.path.join(HERE, 'script', 'narration.json'))
a = ap.parse_args()
N = int(a.dur * SR)
rng = np.random.default_rng(11)


def load(path):
    raw = subprocess.run(['ffmpeg', '-v', 'quiet', '-i', path, '-ac', '2', '-ar', str(SR), '-f', 'f32le', '-'], capture_output=True).stdout
    x = np.frombuffer(raw, np.float32).reshape(-1, 2).astype(np.float64)
    out = np.zeros((N, 2)); out[:min(N, len(x))] = x[:N]
    return out


bp = lambda x, lo, hi, o=2: sosfilt(butter(o, [lo, hi], 'bandpass', fs=SR, output='sos'), x)
lp = lambda x, f, o=2: sosfilt(butter(o, f, 'lowpass', fs=SR, output='sos'), x)
hp = lambda x, f, o=2: sosfilt(butter(o, f, 'highpass', fs=SR, output='sos'), x)
sfx = np.zeros((N, 2))


def place(sig, t, gain=1.0, pan=0.0):
    i = int(t * SR)
    if sig.ndim == 1:
        sig = np.stack([sig * np.cos((pan + 1) * np.pi / 4) * 1.414, sig * np.sin((pan + 1) * np.pi / 4) * 1.414], 1)
    j0, j1 = max(0, i), min(N, i + len(sig))
    if j1 > j0: sfx[j0:j1] += sig[j0 - i:j1 - i] * gain


def sweep_noise(dur, f0, f1, vol, shape=1.5):
    n = int(dur * SR); noise = rng.standard_normal(n); out = np.zeros(n); blk = 1024
    for i in range(0, n, blk):
        k = i / n; c = f0 * (f1 / f0) ** k
        seg = noise[max(0, i - 2048):i + blk]
        y = bp(seg, max(40, c * 0.6), min(c * 1.6, 20000)); out[i:i + blk] = y[-len(noise[i:i + blk]):]
    env = np.sin(np.pi * np.linspace(0, 1, n)) ** shape
    return out * env * vol


def whoosh(d=0.55, vol=0.09): return sweep_noise(d, 300, 3000, vol) + sweep_noise(d, 3000, 600, vol * 0.6)


def riser(d, vol=0.06):
    n = int(d * SR); s = sweep_noise(d, 300, 9000, vol, 0.2)
    return s * np.linspace(0, 1, n) ** 2.5


def boom(vol=0.5, f=48, decay=3.5, d=1.6):
    n = int(d * SR); tt = np.arange(n) / SR
    body = np.sin(2 * np.pi * f * tt * (1 - 0.25 * tt / d)) * np.exp(-tt * decay)
    click = lp(rng.standard_normal(n), 3000) * np.exp(-tt * 50) * 0.4
    air = hp(rng.standard_normal(n), 4000) * np.exp(-tt * 6) * 0.05
    return (body + click + air) * vol


def tick(vol=0.05):
    n = int(0.05 * SR); tt = np.arange(n) / SR
    return (np.sin(2 * np.pi * 2400 * tt) * np.exp(-tt * 120) + bp(rng.standard_normal(n), 2000, 8000) * np.exp(-tt * 200) * 0.5) * vol


def pop(vol=0.05, f=700):
    n = int(0.12 * SR); tt = np.arange(n) / SR
    fr = f * (1 + 0.8 * np.exp(-tt * 40))
    return np.sin(2 * np.pi * np.cumsum(fr) / SR) * np.exp(-tt * 30) * vol


def shimmer(vol=0.03):
    n = int(1.4 * SR); tt = np.arange(n) / SR; s = np.zeros(n)
    for k, f in enumerate([2093, 2637, 3136, 4186]):
        s += np.sin(2 * np.pi * f * tt) * np.exp(-((tt - k * 0.08).clip(0)) * 3) * (tt > k * 0.08)
    return s * vol


def lock(vol=0.12):
    return np.concatenate([tick(vol), np.zeros(int(0.06 * SR)), tick(vol * 1.3)]) + 0


for e in json.load(open(a.events)):
    t, ty = e['t'], e['type']
    if ty == 'whoosh': place(whoosh(), t - 0.15, pan=rng.uniform(-0.3, 0.3))
    elif ty == 'hit': place(boom(0.45), t); place(sweep_noise(0.9, 8000, 2000, 0.03, 0.4), t)
    elif ty == 'hit_soft': place(boom(0.25, 55, 4.5), t)
    elif ty == 'boom_soft': place(boom(0.18, 60, 5), t)
    elif ty == 'riser': place(riser(e['dur']), t)
    elif ty == 'tick': place(tick(), t, pan=rng.uniform(-0.2, 0.2))
    elif ty == 'pop': place(pop(0.045, 650 + rng.uniform(-80, 120)), t, pan=rng.uniform(-0.4, 0.4))
    elif ty == 'pop_small': place(pop(0.025, 900 + rng.uniform(-100, 200)), t, pan=rng.uniform(-0.6, 0.6))
    elif ty == 'shimmer': place(shimmer(), t)
    elif ty == 'lock': place(lock(), t)

# 房间感
ir_n = int(0.6 * SR); ir = rng.standard_normal((ir_n, 2)) * np.exp(-np.arange(ir_n) / SR * 8)[:, None]
sfx = sfx + np.stack([fftconvolve(sfx[:, c], lp(ir[:, c], 6000))[:N] for c in range(2)], 1) * 0.04

music = load(a.music)
voice = load(a.voice) if os.path.exists(a.voice) else np.zeros((N, 2))
t = np.arange(N) / SR
duck = np.ones(N)
for l in json.load(open(a.narration))['lines']:
    duck = np.minimum(duck, np.interp(t, [l['start'] - 0.25, l['start'], l['end'], l['end'] + 0.35], [1, 0.28, 0.28, 1], left=1, right=1))
music = music * duck[:, None] * 0.7
music *= np.clip((a.dur - t) / 0.8, 0, 1)[:, None]
voice = np.stack([hp(voice[:, c], 90) for c in range(2)], 1) * 1.05
mix = music + sfx + voice
pk = np.abs(mix).max()
if pk > 0.97: mix *= 0.97 / pk


def write(path, x):
    p = subprocess.Popen(['ffmpeg', '-v', 'error', '-y', '-f', 'f32le', '-ar', str(SR), '-ac', '2', '-i', '-', path], stdin=subprocess.PIPE)
    p.communicate(np.clip(x, -1, 1).astype(np.float32).tobytes())


write(a.out + '.music.wav', music); write(a.out + '.sfx.wav', sfx); write(a.out + '.voice.wav', voice); write(a.out + '.mix.wav', mix)
db = lambda x: 20 * np.log10(np.sqrt((x ** 2).mean()) + 1e-9)
s = slice(int(18.6 * SR), int(23.5 * SR))
print('ok', a.out, 'voice', round(db(voice[s]), 1), 'music', round(db(music[s]), 1), 'sfx', round(db(sfx[s]), 1))
