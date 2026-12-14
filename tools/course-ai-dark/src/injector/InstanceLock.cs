using System;
using System.Diagnostics;
using System.Text;
using System.Threading;

namespace CaiDark
{
    /// <summary>
    /// 跨进程单实例锁（named mutex）。
    ///
    /// 为什么需要：启动器可能被双击两次，或上一个启动器残留 `--console` 自检进程，
    /// 结果两个 `cai-dark-inject --watch` 同时 attach 同一个 target。实测（2026-12-12）：
    /// 两个 watch 并存时页面本身是安全的（cai-dark.js 的 `window.__CAI_DARK__.installed`
    /// 判重挡住了重复装配，SVG 始终 1 份），但仍有三个真实代价：
    ///   1. 两个 CDP session 各自注册一份 new-document 脚本 → reload 时脚本执行两次；
    ///   2. 两份 MutationObserver / setInterval 同时扫 DOM，CPU 翻倍；
    ///   3. 任一份 `--teardown` 只撤自己那份注册，另一份立刻把注入打回去
    ///      —— 卸载方看到"清了又回来"，无法判定该信谁。
    /// 所以锁必须在注入器侧，而不是指望启动器自觉。
    ///
    /// 锁名按「端点」分域：同一端点上 --watch / --teardown / --attach-only 互斥，
    /// 不同端点（如 --port 9333 调试实例 vs 生产的 DevToolsActivePort）互不干扰。
    /// --status / --eval / --reload-page 是只读或短时操作，不参与。
    /// </summary>
    public static class InstanceLock
    {
        const string Prefix = "Global\\cai-dark-inject-";

        /// <summary>
        /// 尝试获取端点独占权。成功返回非 null 的持有者（须 Dispose）。
        /// 失败时 holderPid 给出当前持有者 PID（拿不到则为 0）。
        /// </summary>
        public static IDisposable TryAcquire(int port, string portFile, out int holderPid)
        {
            holderPid = 0;
            string name = Prefix + port;

            bool createdNew;
            Mutex m;
            try
            {
                m = new Mutex(false, name, out createdNew);
            }
            catch (Exception)
            {
                // Global\ 前缀在某些受限会话里不可用；退回 Local\ 语义
                try { m = new Mutex(false, "Local\\cai-dark-inject-" + port, out createdNew); }
                catch (Exception) { return null; }
            }

            bool got;
            try
            {
                // 不排队：抢不到立即返回，由调用方决定退出
                got = m.WaitOne(0, false);
            }
            catch (AbandonedMutexException)
            {
                // 上一个持有者崩了，但我们已接管
                got = true;
            }
            catch (Exception)
            {
                got = false;
            }

            if (!got)
            {
                holderPid = FindHolderPid(port, portFile);
                try { m.Dispose(); } catch { }
                return null;
            }

            return new Holder(m, port);
        }

        sealed class Holder : IDisposable
        {
            readonly Mutex _m;
            readonly int _port;
            bool _disposed;

            public Holder(Mutex m, int port) { _m = m; _port = port; }

            public void Dispose()
            {
                if (_disposed) return;
                _disposed = true;
                try { _m.ReleaseMutex(); } catch { }
                try { _m.Dispose(); } catch { }
                GC.SuppressFinalize(this);
            }
        }

        /// <summary>
        /// 找到同端点的注入器进程 PID。用于把「谁占着」写进日志，
        /// 让操作者能直接 kill 而不是猜。拿不到返回 0。
        /// </summary>
        public static int FindHolderPid(int port, string portFile)
        {
            try
            {
                string me = Process.GetCurrentProcess().ProcessName;
                string needle = port.ToString();
                int self = Process.GetCurrentProcess().Id;
                foreach (Process p in Process.GetProcessesByName(me))
                {
                    try
                    {
                        if (p.Id == self) continue;
                        string cl = Processes.CommandLine(p.Id);
                        if (cl == null) continue;
                        // 命中条件（任一）：
                        //   a) 显式 --port N，命令行含该端口号；
                        //   b) 走 portfile，命令行里 path 与我们相同
                        //      （同一 DevToolsActivePort 必然解析出同一端点）。
                        if (cl.IndexOf(needle, StringComparison.Ordinal) >= 0) return p.Id;
                        if (!string.IsNullOrEmpty(portFile) &&
                            cl.IndexOf(portFile, StringComparison.OrdinalIgnoreCase) >= 0) return p.Id;
                    }
                    catch (Exception) { }
                }
            }
            catch (Exception) { }
            return 0;
        }

    }
}
