import { useCallback, useEffect, useRef, useState } from "react";

/**
 * 系统语音（Web Speech API 的 speechSynthesis）：板书「讲一遍」、课堂讨论朗读用。
 * 不联网、不花钱；WebKitGTK 和部分 Android WebView 没有可用的声音，那时 `useVoices` 返回空，
 * 界面就不放朗读按钮。
 */

export interface SpeechItem {
  text: string;
  /** 不给就用这种语言的第一个声音。 */
  voice?: SpeechSynthesisVoice | null;
  pitch?: number;
  rate?: number;
}

function synth(): SpeechSynthesis | null {
  if (typeof window === "undefined") return null;
  if (!("speechSynthesis" in window) || typeof SpeechSynthesisUtterance === "undefined") return null;
  return window.speechSynthesis;
}

/** 按内容认语言：有汉字就是中文，否则英文。课讲什么语言就用什么声音，和界面语言无关。 */
export function speechLang(text: string): string {
  return /[㐀-鿿]/.test(text) ? "zh-CN" : "en-US";
}

/** 能念这种语言的声音：同地区的排前面（zh-CN 先于 zh-TW），本机的排在联网的前面。 */
export function voicesFor(voices: readonly SpeechSynthesisVoice[], lang: string): SpeechSynthesisVoice[] {
  const wanted = lang.toLowerCase();
  const base = wanted.slice(0, 2);
  const norm = (voice: SpeechSynthesisVoice) => voice.lang.replace("_", "-").toLowerCase();
  return voices
    .filter((voice) => norm(voice).startsWith(base))
    .map((voice, order) => ({
      voice,
      rank: (norm(voice) === wanted ? 0 : 2) + (voice.localService ? 0 : 1),
      order,
    }))
    .sort((a, b) => a.rank - b.rank || a.order - b.order)
    .map(({ voice }) => voice);
}

/** 这种语言能用的声音；声音列表是异步装的，装好（voiceschanged）再更新一次。 */
export function useVoices(lang: string): SpeechSynthesisVoice[] {
  const [voices, setVoices] = useState<SpeechSynthesisVoice[]>(() => {
    const s = synth();
    return s ? voicesFor(s.getVoices(), lang) : [];
  });
  useEffect(() => {
    const s = synth();
    if (!s) return;
    const update = () => setVoices(voicesFor(s.getVoices(), lang));
    update();
    s.addEventListener?.("voiceschanged", update);
    return () => s.removeEventListener?.("voiceschanged", update);
  }, [lang]);
  return voices;
}

/**
 * 一句接一句地念，`index` 是正在念的那一句（界面据此把那一行标出来）。
 * 再念一遍、停下、卸载都会掐掉上一次：旧的 onend 不会把新的进度改乱。
 */
export function useSpeech() {
  const [index, setIndex] = useState<number | null>(null);
  const run = useRef(0);

  const stop = useCallback(() => {
    run.current += 1;
    synth()?.cancel();
    setIndex(null);
  }, []);

  /** 从第 `startAt` 句念起（`index` 照原来的编号报）。 */
  const speak = useCallback((items: SpeechItem[], lang: string, startAt = 0) => {
    const s = synth();
    if (!s || startAt >= items.length) return;
    const current = ++run.current;
    s.cancel();
    const next = (i: number) => {
      if (run.current !== current) return;
      if (i >= items.length) {
        setIndex(null);
        return;
      }
      const item = items[i];
      const utterance = new SpeechSynthesisUtterance(item.text);
      utterance.lang = item.voice?.lang ?? lang;
      if (item.voice) utterance.voice = item.voice;
      utterance.pitch = item.pitch ?? 1;
      utterance.rate = item.rate ?? 1;
      utterance.onend = () => next(i + 1);
      utterance.onerror = () => {
        if (run.current === current) setIndex(null);
      };
      setIndex(i);
      s.speak(utterance);
    };
    next(startAt);
  }, []);

  useEffect(() => stop, [stop]);

  return { index, speaking: index !== null, speak, stop };
}
