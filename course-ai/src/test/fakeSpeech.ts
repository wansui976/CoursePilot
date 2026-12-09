import { vi } from "vitest";

/** jsdom 没有语音：一个假的 speechSynthesis，记下念了什么；onend 由测试手动触发。 */
export class FakeUtterance {
  text: string;
  lang = "";
  pitch = 1;
  rate = 1;
  voice: unknown = null;
  onend: (() => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(text: string) {
    this.text = text;
  }
}

export function installSpeech(voices = [{ lang: "zh-CN", name: "婷婷", localService: true }]) {
  const spoken: FakeUtterance[] = [];
  const synth = {
    getVoices: () => voices,
    speak: vi.fn((utterance: FakeUtterance) => spoken.push(utterance)),
    cancel: vi.fn(),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  };
  Object.defineProperty(window, "speechSynthesis", { value: synth, configurable: true });
  vi.stubGlobal("SpeechSynthesisUtterance", FakeUtterance);
  return { synth, spoken };
}

export function uninstallSpeech() {
  Reflect.deleteProperty(window, "speechSynthesis");
  vi.unstubAllGlobals();
}
