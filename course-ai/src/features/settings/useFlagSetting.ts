import { useEffect, useState } from "react";
import { errorText } from "@/lib/errors";
import { ipc } from "@/lib/ipc";

/** 存在后端设置表里的一个开关，没设过算开（只有 "false" 是关）。存不上就拨回去并给出原因。 */
export function useFlagSetting(key: string) {
  const [on, setOn] = useState(true);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let alive = true;
    ipc.settings
      .get(key)
      .then((value) => alive && setOn(value !== "false"))
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [key]);
  async function toggle(next: boolean) {
    setOn(next);
    setError(null);
    try {
      await ipc.settings.set(key, next ? "true" : "false");
    } catch (err) {
      setOn(!next);
      setError(errorText(err));
    }
  }
  return { on, error, toggle };
}
