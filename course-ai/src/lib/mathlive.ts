import i18n from "@/i18n";

type Mathlive = typeof import("mathlive");

let loading: Promise<Mathlive> | null = null;

/** 键盘上的提示跟着界面语言走，不跟系统语言；它自带的中文缺「剪切」「粘贴」，补上。 */
function followLanguage({ MathfieldElement }: Mathlive) {
  MathfieldElement.strings = {
    "zh-cn": {
      "tooltip.cut to clipboard": i18n.t("quiz.formulaCut", { lng: "zh-CN" }),
      "tooltip.paste from clipboard": i18n.t("quiz.formulaPaste", { lng: "zh-CN" }),
    },
  };
  // 它的语言表键名是小写的，一字不差才认：传「zh-CN」会落回英文。
  const follow = (language: string) => {
    MathfieldElement.locale = language.toLowerCase();
  };
  follow(i18n.language);
  i18n.on("languageChanged", follow);
}

/**
 * 公式输入框（MathLive，约 800KB）只在第一次用公式作答时才加载。
 * 字体用 KaTeX 那份（和笔记里的公式同一套，一起注册好），不另去取；不放按键音。
 */
export function loadMathlive(): Promise<Mathlive> {
  loading ??= Promise.all([import("mathlive"), import("katex/dist/katex.min.css")]).then(([mathlive]) => {
    mathlive.MathfieldElement.fontsDirectory = null;
    mathlive.MathfieldElement.soundsDirectory = null;
    followLanguage(mathlive);
    // 公式键盘是第一次用到时才建的，建的时候才开始听「触屏上点进公式框就弹出来」。先建好。
    const keyboard = window.mathVirtualKeyboard;
    // 键盘升着时在 body 上做个记号：矮屏（横屏手机）据此收起学习面板的页签，把地方留给题目。
    keyboard.addEventListener("virtual-keyboard-toggle", () => {
      document.body.toggleAttribute("data-math-keyboard", keyboard.visible);
    });
    return mathlive;
  });
  loading.catch(() => {
    loading = null;
  });
  return loading;
}
