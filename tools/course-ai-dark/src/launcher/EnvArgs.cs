// cai-dark-launch - EnvArgs.cs
// 构造 WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS。
//
// 关键事实（docs/02-runtime-findings.md §4）：
//   wry 传进来的那组参数（--disable-features=... / --autoplay-policy=...）不会被覆盖，
//   我们的内容是被**追加**在它们后面的。所以直接往这个变量里放自己的 flag 即可，无需拼全。
//
// 目标框架 .NET Framework 4.x / C# 5。

using System;
using System.Collections.Generic;
using System.Text;

namespace CaiDark.Launcher
{
    internal static class EnvArgs
    {
        public const string VarName = "WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS";

        /// <summary>
        /// 生成要注入的浏览器参数串。
        /// 生产路径固定用 --remote-debugging-port=0（内核分配 + 写 DevToolsActivePort），
        /// 避免抢端口；fixedPort &gt; 0 仅供手工调试。
        /// </summary>
        public static string Build(bool fixedPort, int port, bool extraStable)
        {
            List<string> a = new List<string>();
            if (fixedPort && port > 0)
                a.Add("--remote-debugging-port=" + port);
            else
                a.Add("--remote-debugging-port=0");

            if (extraStable)
            {
                // 减少 WebView2 自身在暗色下的干扰：让内核按暗色渲染原生控件
                // （不影响应用自己的 --surface-app，只是把 color-scheme 兜到内核层）
                a.Add("--force-color-profile=srgb");
            }
            return string.Join(" ", a.ToArray());
        }

        /// <summary>
        /// 与已存在的值合并：不覆盖用户/系统已有的参数，把我们的追加在后面。
        /// 若已存在同名 flag，去掉旧的（避免两个 --remote-debugging-port 打架）。
        /// </summary>
        public static string Merge(string existing, string mine)
        {
            if (string.IsNullOrEmpty(existing)) return mine;
            List<string> keep = new List<string>();
            foreach (string tok in existing.Split(new char[] { ' ', '\t' }, StringSplitOptions.RemoveEmptyEntries))
            {
                if (tok.StartsWith("--remote-debugging-port", StringComparison.OrdinalIgnoreCase)) continue;
                keep.Add(tok);
            }
            keep.Add(mine);
            return string.Join(" ", keep.ToArray());
        }
    }
}
