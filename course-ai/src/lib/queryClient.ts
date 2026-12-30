import { QueryClient } from "@tanstack/react-query";

/**
 * 全应用唯一的 QueryClient。
 *
 * 查询失败默认不自动重试：数据几乎都来自本机后端（IPC），同样的请求再发一次多半还是同样的错，
 * 默认的「重试 3 次、指数退避」只会让用户多等七八秒才看到报错。真想重试的地方单独打开，
 * 或者让界面上的「重试」按钮去 refetch。
 *
 * 断网时照样查、照样存（networkMode）：库默认断网就把所有请求停着等，而这里问的是本机，
 * 停着的话地铁里连本机的课程和笔记都打不开。真要联网的那几条自己会报错。
 */
export function createQueryClient(): QueryClient {
  return new QueryClient({
    defaultOptions: {
      queries: {
        retry: false,
        networkMode: "always",
        // 联网恢复时重新读一次（networkMode 改了以后库里默认不读）。
        refetchOnReconnect: true,
      },
      mutations: { networkMode: "always" },
    },
  });
}
