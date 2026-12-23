import { useState } from "react";
import type { InkLoop } from "@/lib/ink";
import { useInkPrefs } from "@/stores/inkPrefs";

/** 圈住的那一块。换了工具就不算圈着，再换回来也不冒出上次那圈。 */
export function useLasso() {
  const lassoing = useInkPrefs((s) => s.tool === "lasso");
  const [loop, setLoop] = useState<InkLoop | null>(null);
  if (!lassoing && loop) setLoop(null);
  return [lassoing ? loop : null, setLoop] as const;
}
