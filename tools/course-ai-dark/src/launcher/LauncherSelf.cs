// cai-dark-launch - LauncherSelf.cs
// 启动器自身的单实例保护。
//
// 为什么需要（captain 实测 2026-12-12 23:57，看到两个 cai-dark-launch 进程 1728 / 19820）：
//   第二次双击会让两个启动器各自去管注入器。第二个会检测到「应用已在运行」→ 再起一个
//   watch 注入器 ⇒ 两个注入器抢同一 page target、互相把对方的 __CAI_DARK__ 当成已注入而跳过，
//   回滚时又各 Stop 一次，行为不可预测。
//
// 做法：进程级命名 Mutex（Local\ 命名空间 = 当前会话内唯一）。
//   · 拿到锁 → 正常干活，退出时释放
//   · 拿不到 → 说明已有一个启动器在管，把自己带来的信息丢掉直接退出 0（不是错误：
//     对用户来说「已经有一个在跑」就是想要的终态）
//   用 --force-new 可绕过（两个都当独立实例跑，仅调试用）。
//
// 目标框架 .NET Framework 4.x / C# 5。

using System;
using System.Threading;

namespace CaiDark.Launcher
{
    internal sealed class LauncherSelf : IDisposable
    {
        /// <summary>
        /// 互斥体名。优先 Global\（跨 session / 跨终端服务会话，包括计划任务、RDP 另一会话里
        /// 起的启动器也互斥）；Global\ 在受限会话里可能不可用，构造失败时退回 Local\。
        /// </summary>
        public const string InstanceMutexName = @"Global\cai-dark-launch";
        const string FallbackMutexName = @"Local\cai-dark-launch";

        Mutex _mutex;
        bool _owned;
        string _usedName;

        /// <summary>实际用上的互斥体名（Global 拿不到时是 Local，写日志用）。</summary>
        public string UsedName { get { return _usedName ?? InstanceMutexName; } }

        public bool TryAcquire()
        {
            try
            {
                bool createdNew;
                try
                {
                    _mutex = new Mutex(false, InstanceMutexName, out createdNew);
                    _usedName = InstanceMutexName;
                }
                catch (Exception)
                {
                    // Global\ 命名空间被拒（例如受限令牌）⇒ 退回会话级
                    _mutex = new Mutex(false, FallbackMutexName, out createdNew);
                    _usedName = FallbackMutexName;
                    Log.Warn("Global\\ 互斥体不可用，退回 " + FallbackMutexName);
                }
                try
                {
                    // 0ms：不等待。另一个启动器活着时我们立刻就知道。
                    _owned = _mutex.WaitOne(0, false);
                }
                catch (AbandonedMutexException)
                {
                    // 前一个持有者被强杀 —— 锁归我们，这是合法接管
                    _owned = true;
                }
                return _owned;
            }
            catch (Exception e)
            {
                // 拿不到互斥体（权限/命名冲突）时不阻断主流程，只记一笔
                Log.Warn("单实例互斥体不可用（继续运行）：" + e.GetType().Name + " " + e.Message);
                _owned = true;
                return true;
            }
        }

        /// <summary>有没有另一个启动器正持有这个锁（不影响我们的持有状态）。</summary>
        public static bool AnotherInstanceRunning()
        {
            return Probe(InstanceMutexName) || Probe(FallbackMutexName);
        }

        static bool Probe(string name)
        {
            try
            {
                Mutex m;
                bool createdNew;
                try { m = new Mutex(false, name, out createdNew); }
                catch { return false; }
                if (createdNew)
                {
                    // 我们刚创建出来且没人持有 ⇒ 没有别的实例
                    try { m.Dispose(); } catch { }
                    return false;
                }
                bool busy;
                try { busy = !m.WaitOne(0, false); }
                catch (AbandonedMutexException) { busy = false; }
                if (!busy) { try { m.ReleaseMutex(); } catch { } }
                try { m.Dispose(); } catch { }
                return busy;
            }
            catch { return false; }
        }

        public void Dispose()
        {
            try { if (_owned && _mutex != null) _mutex.ReleaseMutex(); } catch { }
            try { if (_mutex != null) _mutex.Dispose(); } catch { }
            _mutex = null;
            _owned = false;
        }
    }
}
