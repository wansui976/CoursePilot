type Mathlive = typeof import("mathlive");

let loading: Promise<Mathlive> | null = null;

/**
 * 公式输入框（MathLive，约 800KB）只在第一次用公式作答时才加载。
 * 字体用 KaTeX 那份（和笔记里的公式同一套，一起注册好），不另去取；不放按键音。
 */
export function loadMathlive(): Promise<Mathlive> {
  loading ??= Promise.all([import("mathlive"), import("katex/dist/katex.min.css")]).then(([mathlive]) => {
    mathlive.MathfieldElement.fontsDirectory = null;
    mathlive.MathfieldElement.soundsDirectory = null;
    // 公式键盘是第一次用到时才建的，建的时候才开始听「触屏上点进公式框就弹出来」。先建好。
    void window.mathVirtualKeyboard;
    return mathlive;
  });
  loading.catch(() => {
    loading = null;
  });
  return loading;
}
