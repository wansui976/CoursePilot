import { ipc } from "@/lib/ipc";

/** 现在用的是不是流量（包括开着「低数据模式」）。只有手机、平板查得到；查不出就当不是。 */
export const onMeteredNetwork = (): Promise<boolean> =>
  ipc.app
    .networkInfo()
    .then((info) => info.metered)
    .catch(() => false);
