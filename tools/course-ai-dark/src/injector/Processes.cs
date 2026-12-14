// cai-dark-inject - Processes.cs
// 进程存在性探测。不用 System.Diagnostics.Process.GetProcessesByName 是因为
// 需要取命令行来判断"是不是我们的实例"，而 .NET Framework 下取命令行要走 WMI。
//
// 实测事实（docs/02-runtime-findings.md §3）：
//   应用单实例；已有实例时再启动会静默退出，ExitCode=0，126ms。
//   ⇒ 判断"应用在不在"只能靠 Get-Process / lockfile，不能靠"我起了个进程"。
// 目标框架 .NET Framework 4.x / C# 5。

using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Management;

namespace CaiDark
{
    public class ProcInfo
    {
        public int Pid;
        public string Name;
        public string CommandLine;
        public DateTime? StartTime;
    }

    public static class Processes
    {
        public const string AppProcessName = "course-ai";
        public const string BrowserProcessName = "msedgewebview2";

        /// <summary>course-ai.exe 进程数量。</summary>
        public static int CountCourseAi()
        {
            try
            {
                Process[] ps = Process.GetProcessesByName(AppProcessName);
                int n = ps.Length;
                foreach (Process p in ps) { try { p.Dispose(); } catch { } }
                return n;
            }
            catch (Exception e)
            {
                Log.Debug("GetProcessesByName 失败：" + CdpConnection.Flatten(e));
                return -1;
            }
        }

        /// <summary>列出 course-ai.exe 的 pid 与启动时间（不含命令行，快）。</summary>
        public static List<ProcInfo> ListCourseAi()
        {
            List<ProcInfo> result = new List<ProcInfo>();
            try
            {
                Process[] ps = Process.GetProcessesByName(AppProcessName);
                foreach (Process p in ps)
                {
                    ProcInfo pi = new ProcInfo();
                    pi.Pid = p.Id;
                    pi.Name = p.ProcessName;
                    try { pi.StartTime = p.StartTime; } catch { }
                    result.Add(pi);
                    try { p.Dispose(); } catch { }
                }
            }
            catch (Exception e)
            {
                Log.Debug("ListCourseAi 失败：" + CdpConnection.Flatten(e));
            }
            return result;
        }

        /// <summary>
        /// 用 WMI 取某个进程的命令行。取不到返回 null（WMI 在精简系统上可能不可用）。
        /// </summary>
        public static string CommandLine(int pid)
        {
            try
            {
                string q = "SELECT CommandLine FROM Win32_Process WHERE ProcessId = " + pid;
                using (ManagementObjectSearcher s = new ManagementObjectSearcher(q))
                {
                    foreach (ManagementObject mo in s.Get())
                    {
                        object v = mo["CommandLine"];
                        if (v != null) return v.ToString();
                    }
                }
            }
            catch (Exception e)
            {
                Log.Debug("WMI 取 pid=" + pid + " 命令行失败：" + CdpConnection.Flatten(e));
            }
            return null;
        }

        /// <summary>
        /// 判断某个 course-ai 实例是否带了 --remote-debugging-port 参数。
        /// 带参数的实例可被注入；不带的不能（且改不了）。
        /// </summary>
        public static bool HasDebugPortArg(int pid)
        {
            string cl = CommandLine(pid);
            if (cl == null) return false;
            return cl.IndexOf("remote-debugging-port", StringComparison.OrdinalIgnoreCase) >= 0;
        }

        /// <summary>列出 msedgewebview2.exe 子进程命令行（诊断用）。</summary>
        public static List<string> WebViewCommandLines()
        {
            List<string> outList = new List<string>();
            try
            {
                using (ManagementObjectSearcher s =
                       new ManagementObjectSearcher("SELECT ProcessId, CommandLine FROM Win32_Process"))
                {
                    foreach (ManagementObject mo in s.Get())
                    {
                        string cl = mo["CommandLine"] as string;
                        if (cl == null) continue;
                        if (cl.IndexOf("--embedded-browser-webview", StringComparison.OrdinalIgnoreCase) >= 0)
                        {
                            object p = mo["ProcessId"];
                            outList.Add((p != null ? "PID " + p : "PID ?") + " " + cl);
                        }
                    }
                }
            }
            catch (Exception e)
            {
                Log.Debug("枚举 webview 命令行失败：" + CdpConnection.Flatten(e));
            }
            return outList;
        }
    }
}
