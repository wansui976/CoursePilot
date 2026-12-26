import { useEffect } from "react";

let bars = 0;

/**
 * 底部摆着自己的操作条或输入框时（多选、课程问答），手机 / 平板上的助手浮球收起来，不压着它
 * （design.css 的 `body[data-bottom-bar]`；电脑上没有浮球，不受影响）。
 */
export function useBottomBar(active: boolean) {
  useEffect(() => {
    if (!active) return;
    bars += 1;
    document.body.toggleAttribute("data-bottom-bar", true);
    return () => {
      bars -= 1;
      if (bars === 0) document.body.removeAttribute("data-bottom-bar");
    };
  }, [active]);
}
