// cai-dark-launch - InjectorRunner.cs
// 调 t3 的 bin\cai-dark-inject.exe，并把它的退出码翻译成人话。
//
// 契约（t3 已确认）：
//   0 注入成功 / 1 连接或端点失败 / 2 参数错误 / 3 找不到 target
//   4 脚本缺失 / 5 --status 无 __CAI_DARK__ / 6 注入执行失败 / 其它 未分类
//
// 目标框架 .NET Framework 4.x / C# 5。

using System;
using System.Diagnostics;
using System.IO;
using System.Text;
using System.Threading;

namespace CaiDark.Launcher
{
    internal sealed class InjectorResult
    {
        public int ExitCode;
        public string StdOut;
        public string StdErr;
        public bool TimedOut;
        public string ExeError;   // 进程都起不来时
        public long ElapsedMs;

        public bool Ok { get { return ExitCode == 0 && !TimedOut && ExeError == null; } }

        /// <summary>是否值得重试（刚出端口时 target 还没建好是常态）。</summary>
        public bool Retryable
        {
            get
            {
                if (ExeError != null) return false;
                if (TimedOut) return true;
                return ExitCode == 1 || ExitCode == 3;
            }
        }

        public string Explain()
        {
            if (ExeError != null) return "注入器无法启动：" + ExeError;
            if (TimedOut) return "注入器超时被终止（exit=" + ExitCode + "）";
            switch (ExitCode)
            {
                case 0: return "注入成功";
                case 1: return "连接/端点失败：端口没起或 ws 连不上（DevToolsActivePort 是否为本实例？）";
                case 2: return "参数错误（启动器与注入器 CLI 不匹配，需修启动器）";
                case 3: return "找不到 target：/json/list 里没有 page 或 url 不是 tauri.localhost（页面还没加载完）";
                case 4: return "注入脚本缺失或不可读（src\\cai-dark.js）";
                case 5: return "页面里没有 window.__CAI_DARK__（--status 模式）";
                case 6: return "脚本执行抛异常（细节见 injector.log）";
                case 7: return "端点已被另一个 cai-dark-inject 实例独占（单实例锁）——不是失败，注入由它维持";
                case 8: return "状态探针超时：预算内没拿到结论（≠ 未注入，端点应已不响应或探针卡住）";
                default: return "未分类失败 exit=" + ExitCode;
            }
        }
    }

    internal static class InjectorRunner
    {
        /// <summary>注入器进程名（WatchInjector.KillOrphans / 自检用）。</summary>
        public const string ProcName = "cai-dark-inject";

        public sealed class Options
        {
            public bool AttachOnly;     // 只对当前 document 补一次，不 reload
            public bool Reload;         // 注册 new-document 脚本后 Page.reload 一次（只能配 Watch）
            public bool Status;         // 只读状态
            public bool CleanPortFile;  // 删残留端口文件后退出
            public bool Watch;          // 常驻
            public bool Quiet;          // 转发 --quiet
            public bool SuppressOutput; // 不把注入器输出灌进启动器日志（轮询 --status 时用）
            public string EvalExpr;     // --eval <表达式>：结果打到注入器 stdout
            public bool Teardown;       // --teardown：撤销页面内暗色（不需要 cai-dark.js）
            public bool ReloadPage;     // --reload-page：只触发一次 Page.reload
            public int WaitMs = 15000;
            public int PollMs = 1000;

            /// <summary>这三种模式都不需要 --script（teardown 尤其不该因脚本缺失而失败）。</summary>
            public bool NeedsScript
            {
                get { return EvalExpr == null && !Teardown && !ReloadPage && !CleanPortFile; }
            }
        }

        public static string[] BuildArgs(Layout L, Options o)
        {
            var a = new System.Collections.Generic.List<string>();
            a.Add("--portfile");
            a.Add(L.ActivePortFile);
            a.Add("--wait");
            a.Add(o.WaitMs.ToString());

            if (o.CleanPortFile) { a.Add("--clean-portfile"); return a.ToArray(); }
            if (o.Watch)
            {
                a.Add("--watch");
                a.Add("--poll");
                a.Add(o.PollMs.ToString());
            }
            else if (o.Status) { a.Add("--status"); }
            else if (o.Teardown) { a.Add("--teardown"); }
            else if (o.ReloadPage) { a.Add("--reload-page"); }
            else if (o.EvalExpr != null) { a.Add("--eval"); a.Add(o.EvalExpr); }
            else if (o.AttachOnly) { a.Add("--attach-only"); }
            else { a.Add("--once"); }

            if (o.NeedsScript)
            {
                a.Add("--script");
                a.Add(L.ScriptJs);
            }
            a.Add("--log");
            a.Add(L.InjectorLog);
            if (o.Quiet) a.Add("--quiet");
            // --reload 只允许和 --watch 一起出现：注入器会拦 --once --reload（exit 2）
            if (o.Reload && o.Watch) a.Add("--reload");
            return a.ToArray();
        }

        public static InjectorResult Run(Layout L, Options o, int hardTimeoutMs)
        {
            InjectorResult r = new InjectorResult();
            if (!System.IO.File.Exists(L.InjectorExe))
            {
                r.ExeError = "找不到 " + L.InjectorExe + "（t3 产物未落盘或路径不对）";
                r.ExitCode = -1;
                return r;
            }

            string[] args = BuildArgs(L, o);
            Log.Info("调用注入器：" + L.InjectorExe + " " + string.Join(" ", args));

            ProcessStartInfo psi = new ProcessStartInfo();
            psi.FileName = L.InjectorExe;
            psi.Arguments = JoinArgs(args);
            psi.WorkingDirectory = L.ExeDir;
            psi.UseShellExecute = false;
            psi.CreateNoWindow = true;
            psi.RedirectStandardOutput = true;
            psi.RedirectStandardError = true;
            // 编码不在这里定：注入器重定向到管道时写 UTF-8，但继承了控制台时
            // 会按 OEM 代码页(936)写。所以下面按原始字节收流再自适应解码。

            Stopwatch sw = Stopwatch.StartNew();
            Process p = null;
            try
            {
                p = Process.Start(psi);
            }
            catch (Exception e)
            {
                r.ExeError = e.GetType().Name + ": " + e.Message;
                Log.Error(r.ExeError);
                return r;
            }

            // 按字节收流：不用 BeginOutputReadLine —— 它强制用控制台 OEM 代码页(936)解码，
            // 会把注入器的 UTF-8 输出解成乱码。这里拿原始字节，等进程退出后自适应解码。
            MemoryStream so = new MemoryStream();
            MemoryStream se = new MemoryStream();
            Thread tOut = PumpBytes(p.StandardOutput.BaseStream, so);
            Thread tErr = PumpBytes(p.StandardError.BaseStream, se);

            int waited = 0;
            while (waited < hardTimeoutMs)
            {
                if (p.WaitForExit(100)) break;
                waited += 100;
            }
            if (!p.HasExited)
            {
                r.TimedOut = true;
                try { p.Kill(); } catch { }
                try { p.WaitForExit(2000); } catch { }
            }
            try { p.WaitForExit(); } catch { }
            try { tOut.Join(3000); } catch { }
            try { tErr.Join(3000); } catch { }

            try { r.ExitCode = p.ExitCode; } catch { r.ExitCode = -1; }
            r.ElapsedMs = sw.ElapsedMilliseconds;
            lock (so) { r.StdOut = DecodeSmart(so.ToArray()); }
            lock (se) { r.StdErr = DecodeSmart(se.ToArray()); }
            try { p.Dispose(); } catch { }

            Log.Info("注入器 exit=" + r.ExitCode + " 耗时 " + r.ElapsedMs + "ms → " + r.Explain());
            if (!o.SuppressOutput) AppendInjectorOutput(r);
            else Log.Debug("[inject 输出已抑制] " + Head(StripAnsi(r.StdOut), 200));
            return r;
        }

        static string StripAnsi(string s) { return s == null ? "" : s.Replace("\r", " ").Replace("\n", " "); }

        static string Head(string s, int n)
        {
            s = (s ?? "").Trim();
            return s.Length <= n ? s : s.Substring(0, n) + "…";
        }

        /// <summary>把子进程的一个流搬到 MemoryStream，直到 EOF。</summary>
        static Thread PumpBytes(Stream src, MemoryStream dst)
        {
            Thread t = new Thread(delegate()
            {
                byte[] buf = new byte[8192];
                try
                {
                    while (true)
                    {
                        int n = src.Read(buf, 0, buf.Length);
                        if (n <= 0) break;
                        lock (dst) { dst.Write(buf, 0, n); }
                    }
                }
                catch { }
                finally { try { src.Close(); } catch { } }
            });
            t.IsBackground = true;
            t.Start();
            return t;
        }

        /// <summary>
        /// 自适应解码：注入器写管道时是 UTF-8，写继承的控制台时是 OEM(936)。
        /// 先按严格 UTF-8 试，非法就回落 GBK；一行 NVARCHAR 里两者不会都合法到混淆。
        /// </summary>
        static string DecodeSmart(byte[] b)
        {
            if (b == null || b.Length == 0) return "";
            // 有 BOM 就按 BOM
            if (b.Length >= 3 && b[0] == 0xEF && b[1] == 0xBB && b[2] == 0xBF)
                return new UTF8Encoding(false).GetString(b, 3, b.Length - 3);
            try
            {
                UTF8Encoding strict = new UTF8Encoding(false, true); // throwOnInvalid: 严格
                return strict.GetString(b);
            }
            catch (DecoderFallbackException) { }
            catch (ArgumentException) { }
            try { return Encoding.GetEncoding(936).GetString(b); } catch { }
            return Encoding.Default.GetString(b);
        }

        static void AppendInjectorOutput(InjectorResult r)
        {
            if (!string.IsNullOrEmpty(r.StdOut))
                foreach (string line in r.StdOut.Split('\n'))
                    if (line.Trim().Length > 0) Log.Info("[inject] " + line.TrimEnd('\r'));
            if (!string.IsNullOrEmpty(r.StdErr))
                foreach (string line in r.StdErr.Split('\n'))
                    if (line.Trim().Length > 0) Log.Warn("[inject:err] " + line.TrimEnd('\r'));
        }

        /// <summary>带重试的注入：target 未建好（exit 3）是常态，必须重试。</summary>
        public static InjectorResult RunWithRetry(Layout L, Options o, int hardTimeoutMs, int attempts, int gapMs)
        {
            InjectorResult last = null;
            for (int i = 1; i <= attempts; i++)
            {
                last = Run(L, o, hardTimeoutMs);
                if (last.Ok) return last;
                if (!last.Retryable || i == attempts) break;
                Log.Warn("第 " + i + "/" + attempts + " 次注入未成功（" + last.Explain() + "），" + gapMs + "ms 后重试");
                Thread.Sleep(gapMs);
            }
            return last;
        }

        public static string JoinArgs(string[] args)
        {
            StringBuilder sb = new StringBuilder();
            foreach (string a in args)
            {
                if (sb.Length > 0) sb.Append(' ');
                if (a.IndexOf(' ') >= 0 || a.IndexOf('\t') >= 0)
                    sb.Append('"').Append(a.Replace("\"", "\\\"")).Append('"');
                else
                    sb.Append(a);
            }
            return sb.ToString();
        }
    }
}
