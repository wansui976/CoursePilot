// cai-dark-launch - AppProcess.cs
// course-ai 的存活检测、启动、以及「单实例静默退出码 0」的识别。
//
// 关键事实（docs/02-runtime-findings.md §3）：
//   应用在跑时再启动一次 → 约 126ms 退出、ExitCode = 0、进程数不变。
//   ⇒ 绝不能用「我 spawn 成功了」当成功判据；也不能把 ExitCode=0 当异常。
//
// 目标框架 .NET Framework 4.x / C# 5。

using System;
using System.Diagnostics;
using System.IO;
using System.Threading;

namespace CaiDark.Launcher
{
    internal static class AppProcess
    {
        /// <summary>同名进程里，可执行文件路径等于 appExe 的那些（避免误判同名别的程序）。</summary>
        public static int Count(string procName, string appExe)
        {
            int n = 0;
            Process[] all;
            try { all = Process.GetProcessesByName(procName); }
            catch { return 0; }
            foreach (Process p in all)
            {
                try
                {
                    // MainModule 在 32/64 位差异或权限不足时会抛，退化为「只按名字算」
                    string path = null;
                    try { path = p.MainModule.FileName; } catch { }
                    if (path == null || string.Equals(path, appExe, StringComparison.OrdinalIgnoreCase)) n++;
                }
                catch { n++; }
                finally { try { p.Dispose(); } catch { } }
            }
            return n;
        }

        /// <summary>取第一个匹配进程的 MainWindowHandle（用于把旧窗口提到前台）。</summary>
        public static IntPtr MainWindowHandle(string procName)
        {
            try
            {
                Process[] all = Process.GetProcessesByName(procName);
                foreach (Process p in all)
                {
                    try
                    {
                        if (!p.HasExited && p.MainWindowHandle != IntPtr.Zero) return p.MainWindowHandle;
                    }
                    catch { }
                    finally { try { p.Dispose(); } catch { } }
                }
            }
            catch { }
            return IntPtr.Zero;
        }

        public sealed class LaunchResult
        {
            public bool Spawned;        // Process.Start 返回了进程对象
            public bool AlreadyRunning; // 启动后进程数没变 ⇒ 单实例接管，应用没真的新起
            public int ExitCode = int.MinValue; // 启动后若 <800ms 就退了，记录其退出码
            public long ExitAfterMs = -1;
            public string Error;
        }

        /// <summary>
        /// 启动应用。env 会**合并**进当前环境（不覆盖其它变量）。
        /// 启动后做两段观察：800ms 内是否秒退（单实例特征）。
        /// </summary>
        public static LaunchResult Start(Layout L, string[] envKeys, string[] envVals, bool forceNewWindow)
        {
            LaunchResult r = new LaunchResult();
            int before = Count(L.AppProcName, L.AppExe);
            Log.Info("启动前 " + L.AppProcName + " 进程数 = " + before);

            ProcessStartInfo psi = new ProcessStartInfo();
            psi.FileName = L.AppExe;
            psi.WorkingDirectory = L.WorkDir;
            psi.UseShellExecute = false;
            psi.CreateNoWindow = false;
            psi.ErrorDialog = false;
            for (int i = 0; i < envKeys.Length; i++)
            {
                if (string.IsNullOrEmpty(envKeys[i])) continue;
                psi.EnvironmentVariables[envKeys[i]] = envVals[i] == null ? "" : envVals[i];
                Log.Info("env " + envKeys[i] + " = " + Redact(envKeys[i], envVals[i]));
            }

            Stopwatch sw = new Stopwatch();
            try
            {
                sw.Start();
                Process p = Process.Start(psi);
                r.Spawned = p != null;
                Log.Info("已 spawn " + L.AppExe + (r.Spawned ? " pid=" + SafePid(p) : " （Process.Start 返回 null）"));
            }
            catch (Exception e)
            {
                r.Error = e.GetType().Name + ": " + e.Message;
                Log.Error("启动失败：" + r.Error);
                return r;
            }

            // 观察窗口：应用正常启动后进程数应 +1，且不会在 800ms 内退出。
            int waited = 0;
            int after = before;
            while (waited < 800)
            {
                Thread.Sleep(80);
                waited += 80;
                after = Count(L.AppProcName, L.AppExe);
                if (after == before)
                {
                    // 还没涨，可能是慢启动，继续等满 800ms
                    continue;
                }
                break;
            }
            after = Count(L.AppProcName, L.AppExe);
            if (after <= before)
            {
                r.AlreadyRunning = true;
                Log.Warn("启动后进程数未增加（" + before + "→" + after + "）⇒ 判定为单实例接管/秒退。" +
                         "这不是错误：应用本来就在运行，ExitCode 会是 0。");
            }
            else
            {
                Log.Info("启动成功，进程数 " + before + "→" + after + "（耗时 " + sw.ElapsedMilliseconds + "ms）");
            }
            return r;
        }

        static int SafePid(Process p)
        {
            try { return p.Id; } catch { return -1; }
        }

        static string Redact(string key, string val)
        {
            if (val == null) return "(null)";
            if (val.Length <= 400) return val;
            return val.Substring(0, 400) + "…(共 " + val.Length + " 字符)";
        }

        /// <summary>等应用真的把 DevToolsActivePort 写出来（=0 模式的唯一发现途径）。</summary>
        public static bool WaitForPortFile(Layout L, int timeoutMs, out string contents)
        {
            contents = null;
            Stopwatch sw = Stopwatch.StartNew();
            int polls = 0;
            while (sw.ElapsedMilliseconds <= timeoutMs)
            {
                polls++;
                try
                {
                    if (File.Exists(L.ActivePortFile))
                    {
                        // 内核可能正在写；读到两行且首行是数字才算数
                        string[] lines = null;
                        try { lines = File.ReadAllLines(L.ActivePortFile); }
                        catch (IOException) { }
                        if (lines != null && lines.Length >= 1)
                        {
                            int port;
                            if (int.TryParse(lines[0].Trim(), out port) && port > 0 && port <= 65535)
                            {
                                contents = string.Join("\n", lines);
                                Log.Info("DevToolsActivePort 就绪：" + L.ActivePortFile + " → " + contents.Replace("\n", " | ") +
                                         "（轮询 " + polls + " 次 / " + sw.ElapsedMilliseconds + "ms）");
                                return true;
                            }
                        }
                    }
                }
                catch (Exception e)
                {
                    Log.Debug("读 DevToolsActivePort 异常（继续等）：" + e.GetType().Name + " " + e.Message);
                }
                Thread.Sleep(100);
            }
            Log.Error("等 DevToolsActivePort 超时 " + timeoutMs + "ms（" + polls + " 次轮询）。文件：" + L.ActivePortFile);
            return false;
        }

        /// <summary>清理残留端口文件。**只在应用没跑时**做（跑着删了就找不回端口）。</summary>
        public static bool CleanPortFileIfSafe(Layout L)
        {
            int n = Count(L.AppProcName, L.AppExe);
            if (n > 0)
            {
                Log.Info("应用运行中（" + n + " 个），跳过 DevToolsActivePort 清理（当前端口文件即本实例的，不可删）");
                return false;
            }
            try
            {
                if (File.Exists(L.ActivePortFile))
                {
                    File.Delete(L.ActivePortFile);
                    Log.Info("已删除残留 DevToolsActivePort：" + L.ActivePortFile);
                }
                else
                {
                    Log.Info("DevToolsActivePort 不存在，无需清理");
                }
                return true;
            }
            catch (Exception e)
            {
                Log.Warn("删除 DevToolsActivePort 失败（不阻断，继续）：" + e.GetType().Name + " " + e.Message);
                return false;
            }
        }

        /// <summary>lockfile 作为辅助判据。</summary>
        public static bool IsLockFilePresent(Layout L)
        {
            try { return File.Exists(L.LockFile); } catch { return false; }
        }
    }
}
