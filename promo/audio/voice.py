"""旁白：Kokoro-82M v1.1-zh（ONNX）逐句合成，按 narration.json 的时间放好。

  python audio/voice.py --model <Kokoro-82M-v1.1-zh-ONNX 目录> --voice zm_010 --out out/voice

模型文件：huggingface.co/onnx-community/Kokoro-82M-v1.1-zh-ONNX（onnx/model.onnx、tokenizer.json、voices/*.bin）。
中文转音素用 misaki[zh] 0.9（version='1.1'）；少量英文词的音素手写在 EN 里。
每句太长放不进时间格时略微加快语速（最多 1.3 倍），并把实际结束时间写回 narration.json，字幕跟着配音走。
出：<out>/Lxx.wav（24 kHz 单声道）、<out>/voice.wav（整条 120 秒，48 kHz）、<out>/voice.json（每句实际起止）。
"""
import argparse, json, os, re, subprocess, warnings
import numpy as np

warnings.filterwarnings('ignore')
HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)

ap = argparse.ArgumentParser()
ap.add_argument('--model', required=True)
ap.add_argument('--voice', default='zf_001')
ap.add_argument('--out', default=os.path.join(ROOT, 'out', 'voice'))
ap.add_argument('--dur', type=float, default=120)
ap.add_argument('--speed', type=float, default=1.0, help='基础语速')
ap.add_argument('--write-back', action='store_true', help='把每句实际结束时间写回 narration.json')
ap.add_argument('--narration', default=None, help='旁白文件，默认 script/narration.json')
a = ap.parse_args()

import onnxruntime as ort
from misaki import zh

SR = 24000
EN = {
    'coursepilot': 'kˈɔɹs pˈIlət', 'mac': 'mˈæk', 'windows': 'wˈɪndOz', 'iphone': 'ˈIfˌOn',
    'wi': 'wˈI', 'fi': 'fˌI', 'a': 'ˈA', 'i': 'ˈI', 'ai': 'ˌAˈI',
    'anki': 'ˈæŋki', 'boss': 'bˈɔs', 'word': 'wˈɜɹd', 'app': 'ˈæp', 'f': 'ˈɛf', 's': 'ˈɛs', 'r': 'ˈɑɹ', 'd': 'dˈi', 'pdf': 'pˌidˌiˈɛf', 'obsidian': 'əbsˈɪdiən', 'command': 'kəmˈænd', 'b': 'bˈi', 'c': 'sˈi', 'k': 'kˈA', 'm': 'ˈɛm', 'p': 'pˈi',
}


def en(text):
    out = []
    for w in re.findall(r"[A-Za-z]+", text):
        k = w.lower()
        out.append(EN.get(k) or ' '.join(EN.get(c, c) for c in k))
    return ' '.join(out)


g2p = zh.ZHG2P(version='1.1', en_callable=en)
vocab = json.load(open(os.path.join(a.model, 'tokenizer.json')))['model']['vocab']
sess = ort.InferenceSession(os.path.join(a.model, 'onnx', 'model.onnx'), providers=['CPUExecutionProvider'])
voice = np.fromfile(os.path.join(a.model, 'voices', f'{a.voice}.bin'), dtype=np.float32).reshape(-1, 1, 256)


def synth(text, speed):
    ph, _ = g2p(text)
    ids = [vocab[c] for c in ph if c in vocab][:508]
    style = voice[len(ids)]
    wav = sess.run(None, {'input_ids': np.array([[0, *ids, 0]], dtype=np.int64), 'style': style, 'speed': np.array([speed], dtype=np.float32)})[0]
    wav = np.asarray(wav, dtype=np.float32).reshape(-1)
    # 去掉头尾的静音
    thr = 0.01 * np.abs(wav).max()
    nz = np.where(np.abs(wav) > thr)[0]
    if len(nz):
        wav = wav[max(0, nz[0] - int(0.02 * SR)):nz[-1] + int(0.08 * SR)]
    return wav, ph


narr_path = a.narration or os.path.join(ROOT, 'script', 'narration.json')
narr = json.load(open(narr_path))
lines = narr['lines']
os.makedirs(a.out, exist_ok=True)
track = np.zeros(int(a.dur * SR) + SR, dtype=np.float32)
report = []
for i, l in enumerate(lines):
    nxt = lines[i + 1]['start'] if i + 1 < len(lines) else a.dur - 1.0
    avail = nxt - l['start'] - 0.25
    sp = a.speed * l.get('ttsSpeed', 1.0)
    if l.get('parts'):
        # 分几段念，每段放在自己的时间点上（比如「不亦说乎」跟着粉笔落下）
        import soundfile as sf
        allw = []
        for j, (pt, text, psp) in enumerate(l['parts']):
            w, _ = synth(text, a.speed * psp)
            i0 = int(pt * SR)
            track[i0:i0 + len(w)] += w[:len(track) - i0]
            allw.append((pt, w))
        end = max(pt + len(w) / SR for pt, w in allw)
        seg = np.zeros(int((end - l['start']) * SR) + 1, dtype=np.float32)
        for pt, w in allw:
            k = int((pt - l['start']) * SR)
            seg[k:k + len(w)] += w[:len(seg) - k]
        sf.write(os.path.join(a.out, f"{l['id']}.wav"), seg, SR)
        report.append({'id': l['id'], 'start': l['start'], 'end': round(end, 3), 'speed': a.speed, 'fits': True})
        print(f"{l['id']} {l['start']:6.1f}s  分段 {[p[1] for p in l['parts']]} 到 {end:.2f}s")
        continue
    wav, ph = synth(l['tts'], sp)
    d = len(wav) / SR
    if d > avail:
        sp = min(1.3, sp * d / avail * 1.02)
        wav, ph = synth(l['tts'], sp)
        d = len(wav) / SR
    import soundfile as sf
    sf.write(os.path.join(a.out, f"{l['id']}.wav"), wav, SR)
    i0 = int(l['start'] * SR)
    track[i0:i0 + len(wav)] += wav[:len(track) - i0]
    report.append({'id': l['id'], 'start': l['start'], 'end': round(l['start'] + d, 3), 'speed': round(sp, 3), 'fits': d <= avail + 1e-3})
    print(f"{l['id']} {l['start']:6.1f}s  {d:4.2f}s / 可用 {avail:4.2f}s  语速 {sp:.2f}  {l['tts']}")

peak = np.abs(track).max()
track *= 0.89 / peak
json.dump(report, open(os.path.join(a.out, 'voice.json'), 'w'), ensure_ascii=False, indent=1)
p = subprocess.Popen(['ffmpeg', '-v', 'error', '-y', '-f', 'f32le', '-ar', str(SR), '-ac', '1', '-i', '-', '-ar', '48000', '-ac', '2', os.path.join(a.out, 'voice.wav')], stdin=subprocess.PIPE)
p.communicate(track[:int(a.dur * SR)].tobytes())

if a.write_back:
    for i, (l, r) in enumerate(zip(lines, report)):
        nxt = lines[i + 1]['start'] if i + 1 < len(lines) else a.dur
        l['end'] = round(min(r['end'] + 0.3, nxt - 0.1), 2)
    with open(narr_path, 'w') as f:
        f.write(json.dumps(narr, ensure_ascii=False, indent=2) + '\n')
    print('已写回 narration.json')
