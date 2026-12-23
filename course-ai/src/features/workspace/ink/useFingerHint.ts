import { useState } from "react";
import { useInkPrefs } from "@/stores/inkPrefs";

/** 没开「用手指写」却用手指在图上划：说一声怎么开。用过触控笔的人不用提示，手指本来就是翻页的。 */
export function useFingerHint() {
  const finger = useInkPrefs((s) => s.finger);
  const [asked, setAsked] = useState(false);
  return {
    hint: asked && !finger,
    onPen: () => {
      const prefs = useInkPrefs.getState();
      if (!prefs.penSeen) prefs.set({ penSeen: true });
      setAsked(false);
    },
    onIdleFinger: () => {
      if (!useInkPrefs.getState().penSeen) setAsked(true);
    },
  };
}
