import { useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { useMutation } from "@tanstack/react-query";
import { Button } from "@/ui/button";
import { ipc } from "@/lib/ipc";
import { clearImportProbeCache } from "@/lib/importProbeCache";
import { BilibiliLoginDialog } from "./BilibiliLoginDialog";

export function BiliAccount() {
  const [login, setLogin] = useState(false);
  const account = useMutation({
    mutationFn: async (logout: boolean) => {
      if (logout) {
        await invoke("cmd_bili_logout");
        clearImportProbeCache();
        return "已退出课程账号";
      }
      const state = await ipc.tools.bilibiliLoginState();
      return state == null ? "未登录或无法验证" : state ? "已登录" : "登录已失效";
    },
  });
  return <section className="grid gap-2 p-3 text-sm">
    <strong>B 站课程账号</strong>
    <p>用于收藏夹等功能。新保存的凭证由系统密钥保护，旧账号请重新登录。内置网页需要单独登录和退出。</p>
    <div className="flex flex-wrap gap-2">
      <Button disabled={account.isPending} onClick={() => setLogin(true)}>登录</Button>
      <Button disabled={account.isPending} onClick={() => account.mutate(false)}>检查状态</Button>
      <Button disabled={account.isPending} onClick={() => account.mutate(true)}>退出课程账号</Button>
    </div>
    <p role="status">{account.isError ? "操作失败，请重试" : account.data}</p>
    {login && <BilibiliLoginDialog onClose={() => setLogin(false)}
      onLoggedIn={() => { setLogin(false); account.mutate(false); }} />}
  </section>;
}
