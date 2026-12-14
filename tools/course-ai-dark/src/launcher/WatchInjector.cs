// cai-dark-launch - WatchInjector.cs
// 常驻注入器（--watch --reload）的生命周期管理。
//
// 为什么必须 watch（captain 实测，2026-12-12 23:56）：
//   Page.addScriptToEvaluateOnNewDocument 的注册挂在 **CDP session** 上，进程退出即失效。
//   `--once --reload` 的语义是「注册 → reload → 进程退出 ⇒ 注册消失 ⇒ 重载回来的页面是裸亮色」，
//   用户看到的就是「闪一下暗色又白回来」。所以：
//     · 一次性模式（--once）**不能**配 --reload（t3 已把它当参数错误拦掉，exit 2）
//     · 要 reload 就必须让注入器常驻，由启动器管它的生命周期
//
// 目标框架 .NET Framework 4.x / C# 5（不能用 ?. / 字符串插值 / async-await 语法糖外的现代语法）。

using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Text;
using System.Threading;

namespace CaiDark.Launcher
{
    internal sealed class WatchInjector
    {
        readonly Layout _L;
        readonly List<string> _errors = new List<string>();
        readonly List<string> _tail = new List<string>();
        Process _proc;
        long _logOffset;
        /// <summary>
        /// 注入器日志里已经出现过「注入成功，__CAI_DARK__」这个**第一手证据**。
        /// captain 实测（2026-12-13）：注入成功的日志行比 --status 探针早得多，
        /// 探针有自己的故障模式（残留 portfile → 扫端口死循环），
        /// 所以判定要「日志 OR 探针」，别让单一探针否掉已经写明的成功。
        /// </summary>
        volatile bool _sawInjected;

        /// <summary>
        /// 有人要永久退出（托盘的「完全退出」）。置位后监督循环绝不再重启注入器。
        /// 不加这个闸门，Stop() 会被 Supervise 当成「注入器意外退出」立刻重启一个，
        /// 于是「卸载了暗色」变成「暗色还在 + 退出后留一个孤儿注入器」。
        /// </summary>
        volatile bool _quitRequested;

        public WatchInjector(Layout L) { _L = L; }

        /// <summary>请求退出：监督循环不再重启注入器，并在下一轮返回 0。</summary>
        public void RequestQuit() { _quitRequested = true; }

        public bool QuitRequested { get { return _quitRequested; } }

        public Process Proc { get { return _proc; } }

        /// <summary>本次运行里出现过的 ERROR 行（给失败提示用）。</summary>
        public List<string> Errors { get { return _errors; } }

        /// <summary>本次运行里读到的最后若干行日志（诊断用）。</summary>
        public List<string> Tail { get { return _tail; } }

        public string ExePath { get { return _L.InjectorExe; } }

        public bool Running
        {
            get
            {
                try { return _proc != null && !_proc.HasExited; }
                catch { return false; }
            }
        }

        public int ExitCode
        {
            get { try { return _proc == null ? -1 : _proc.ExitCode; } catch { return -1; } }
        }

        // ---------------------------------------------------------------- 启动

        /// <summary>
        /// 起常驻注入器。**不等待退出** —— 它就是常驻的，等它退出等于等应用关闭。
        /// 记下日志文件的当前长度，之后只读本次新增的行，避免读到上次残留的 ERROR。
        /// </summary>
        public bool Start(InjectorRunner.Options opt)
        {
            _logOffset = 0;
            try
            {
                if (File.Exists(_L.InjectorLog))
                {
                    FileInfo fi = new FileInfo(_L.InjectorLog);
                    _logOffset = fi.Length;
                }
            }
            catch { }

            if (!File.Exists(_L.InjectorExe))
            {
                Log.Error("找不到注入器：" + _L.InjectorExe);
                return false;
            }

            string[] args = InjectorRunner.BuildArgs(_L, opt);
            ProcessStartInfo psi = new ProcessStartInfo();
            psi.FileName = _L.InjectorExe;
            psi.Arguments = InjectorRunner.JoinArgs(args);
            psi.WorkingDirectory = _L.ExeDir;
            psi.UseShellExecute = false;
            psi.CreateNoWindow = true;
            // 故意不重定向：常驻进程的管道没人读会写满阻塞。它的输出已经由 --log 落盘。
            psi.RedirectStandardOutput = false;
            psi.RedirectStandardError = false;

            Log.Info("启动常驻注入器：" + _L.InjectorExe + " " + psi.Arguments);
            try
            {
                _proc = Process.Start(psi);
            }
            catch (Exception e)
            {
                Log.Error("注入器无法启动：" + e.GetType().Name + ": " + e.Message);
                return false;
            }
            if (_proc == null)
            {
                Log.Error("注入器无法启动：Process.Start 返回 null");
                return false;
            }
            try { Log.Info("注入器已启动 pid=" + _proc.Id + "（常驻，日志：" + _L.InjectorLog + "）"); }
            catch { }
            return true;
        }

        /// <summary>
        /// 接管一个**已经在跑**的常驻注入器。
        ///
        /// captain 实测（2026-12-13）的缺口：应用在跑、上一代启动器被强杀留下的孤儿注入器也在跑，
        /// 但启动器不在 —— 这时双击快捷方式走「本目录已有常驻注入器 ⇒ 直接成功」，托盘整个没建。
        /// 启动器单实例锁保证「另一个注入器」不会是别的启动器在管，那就是孤儿，
        /// 接管后由本启动器负责它的生命周期（应用退出即收尾），与自起路径语义一致。
        /// </summary>
        public bool Adopt(int pid)
        {
            if (pid <= 0) return false;
            Process p = null;
            try { p = Process.GetProcessById(pid); }
            catch (Exception e) { Log.Warn("接管注入器 pid=" + pid + " 失败：" + e.GetType().Name); return false; }
            if (p == null) return false;
            if (!IsOurs(p, _L.InjectorExe))
            {
                try { p.Dispose(); } catch { }
                Log.Warn("接管失败：pid=" + pid + " 不是本目录的注入器（本目录：" + _L.InjectorExe + "）");
                return false;
            }
            try
            {
                if (p.HasExited) { p.Dispose(); Log.Warn("接管失败：pid=" + pid + " 已退出"); return false; }
            }
            catch { }

            try { if (_proc != null) _proc.Dispose(); } catch { }
            _proc = p;
            // 只读接管之后新增的行：接管前那份日志里的「注入成功」已由调用方的 --status=0 证明过了
            try { _logOffset = File.Exists(_L.InjectorLog) ? new FileInfo(_L.InjectorLog).Length : 0; }
            catch { _logOffset = 0; }
            _sawInjected = true;
            Log.Info("已接管常驻注入器 pid=" + pid + "（应用退出时由本启动器一并停止）");
            return true;
        }

        // ---------------------------------------------------------------- 日志尾部

        /// <summary>
        /// 读注入器日志里「本次启动之后新增」的行。注入器每行都 open/append/close，
        /// 所以共享读是安全的。
        /// </summary>
        public List<string> ReadNewLines()
        {
            List<string> lines = new List<string>();
            try
            {
                if (!File.Exists(_L.InjectorLog)) return lines;
                using (FileStream fs = new FileStream(_L.InjectorLog, FileMode.Open,
                                                      FileAccess.Read,
                                                      FileShare.ReadWrite | FileShare.Delete))
                {
                    if (fs.Length <= _logOffset) return lines;
                    long len = fs.Length - _logOffset;
                    if (len > 4000000L) { _logOffset = fs.Length - 4000000L; len = 4000000L; } // 防炸内存
                    fs.Seek(_logOffset, SeekOrigin.Begin);
                    byte[] buf = new byte[(int)len];
                    int read = 0;
                    while (read < buf.Length)
                    {
                        int n = fs.Read(buf, read, buf.Length - read);
                        if (n <= 0) break;
                        read += n;
                    }
                    _logOffset += read;
                    string text = new UTF8Encoding(false).GetString(buf, 0, read);
                    foreach (string raw in text.Split('\n'))
                    {
                        string s = raw.TrimEnd('\r');
                        if (s.Trim().Length == 0) continue;
                        lines.Add(s);
                        if (s.IndexOf("[ERROR]", StringComparison.Ordinal) >= 0) _errors.Add(s);
                        if (s.IndexOf("注入成功，__CAI_DARK__", StringComparison.Ordinal) >= 0) _sawInjected = true;
                        _tail.Add(s);
                        while (_tail.Count > 60) _tail.RemoveAt(0);
                    }
                }
            }
            catch (Exception e)
            {
                Log.Debug("读注入器日志失败（继续）：" + e.GetType().Name + " " + e.Message);
            }
            return lines;
        }

        /// <summary>把本次新增的日志行写进启动器日志，便于单文件追。</summary>
        public void Drain()
        {
            foreach (string s in ReadNewLines()) Log.Info("[inject] " + s);
        }

        // ---------------------------------------------------------------- 就绪判定

        /// <summary>
        /// 等注入器报告就绪（注册完成 + 对现存文档补注入完成 + 已进入 watch 循环）。
        /// 返回 0 = 就绪；否则返回建议的启动器退出码。
        /// </summary>
        public int WaitReady(int timeoutMs, out string note)
        {
            note = null;
            Stopwatch sw = Stopwatch.StartNew();
            bool sawRegister = false;
            bool sawExisting = false;

            while (sw.ElapsedMilliseconds < timeoutMs)
            {
                foreach (string s in ReadNewLines())
                {
                    Log.Info("[inject] " + s);
                    if (s.IndexOf("addScriptToEvaluateOnNewDocument", StringComparison.Ordinal) >= 0 &&
                        s.IndexOf("成功", StringComparison.Ordinal) >= 0) sawRegister = true;
                    if (s.IndexOf("注入成功，__CAI_DARK__", StringComparison.Ordinal) >= 0) sawExisting = true;
                    if (s.IndexOf("页面已存在 window.__CAI_DARK__", StringComparison.Ordinal) >= 0) sawExisting = true;
                    // 就绪锚点：Program.DoInject 在 AttachAndInject 成功后才进入 watch 循环
                    if (s.IndexOf("进入 watch 模式", StringComparison.Ordinal) >= 0)
                    {
                        note = "已就绪（注册=" + (sawRegister ? "是" : "跳过") +
                               " 补注入=" + (sawExisting ? "是" : "跳过") + "，" + sw.ElapsedMilliseconds + "ms）";
                        return 0;
                    }
                }

                if (!Running)
                {
                    // 进程已退出：把剩下的日志读完，取 ERROR 行
                    foreach (string s in ReadNewLines()) Log.Info("[inject] " + s);
                    int code = ExitCode;
                    if (code == 7)
                    {
                        // 单实例端点锁：另一个注入器已在维持注入，本启动器无需再起一个
                        note = "端点已由另一个注入器实例维持注入（exit=7），直接接管验收";
                        Log.Info("注入器以 7 退出 ⇒ " + note);
                        return 0;
                    }
                    note = "注入器启动后退出（exit=" + code + "）";
                    return 4;
                }
                Thread.Sleep(200);
            }

            note = "等注入器就绪超时（" + timeoutMs + "ms）：注册=" + (sawRegister ? "是" : "否") +
                   " 补注入=" + (sawExisting ? "是" : "否");
            return 4;
        }

        /// <summary>
        /// 用一次独立的 `--status` 短进程确认页面里真的有 window.__CAI_DARK__。
        /// reload 后新文档要重新跑脚本，所以必须带重试（期间 exit 5 / 1 / 3 都是正常的中间态）。
        ///
        /// 2026-12-13 captain 反馈后的三条硬约束：
        ///   ① 探针必须有**自己的**硬上限（8s），超时按「探针故障」收场，绝不能挂 21 秒后
        ///      再用「页面里查不到 __CAI_DARK__」这种文案去误导用户（那时注入其实成功了）。
        ///   ② 判定改为**两份证据取或**：注入器日志里的「注入成功，__CAI_DARK__」本来就是第一手结论，
        ///      探针只是旁证。日志先说成功就直接过，不必等探针。
        ///   ③ 失败必须分门别类：连不上、无 target、真未注入、探针超时是四件事，四套文案。
        /// </summary>
        public int VerifyInjected(int budgetMs, out string why)
        {
            why = null;
            Stopwatch sw = Stopwatch.StartNew();
            int last = -1;
            bool sawProbeTimeout = false;
            bool sawConnectFail = false;
            bool sawNoTarget = false;
            bool sawNotInjected = false;

            while (sw.ElapsedMilliseconds <= budgetMs)
            {
                // 应用已被关掉 ⇒ 没有可核验的页面了。按成功收场：注入器不是失败退出的。
                if (!AppStillRunning())
                {
                    Log.Info("复核期间应用已退出 ⇒ 跳过 --status 复核（注入器由监督循环收尾，不算失败）");
                    why = null;
                    return 0;
                }

                // 证据 A：注入器自己已经在日志里宣告成功了。它比探针更早、也不需要新开进程。
                if (SawInjectedInLog())
                {
                    Log.Info("注入器日志已含「注入成功，__CAI_DARK__」⇒ 判定注入在位（" +
                             sw.ElapsedMilliseconds + "ms），跳过 --status 探针");
                    why = null;
                    return 0;
                }

                // 证据 B：独立探针。硬上限取「剩余预算」与 8s 的较小者——
                // 健康时实测只要 224~358ms，而给死端点 8s 会一口吃掉 --verify-timeout
                // 的整个预算（captain 现场：预算 3000ms，单次探针跑掉 8755ms）。
                int left = (int)Math.Max(1500, budgetMs - sw.ElapsedMilliseconds);
                int probeCap = Math.Min(8000, left);
                InjectorRunner.Options so = new InjectorRunner.Options();
                so.Status = true;
                so.WaitMs = Math.Min(6000, probeCap);
                so.SuppressOutput = true;
                InjectorResult r = InjectorRunner.Run(_L, so, probeCap);
                last = r.ExitCode;
                if (r.Ok)
                {
                    Log.Info("--status 确认：页面内 __CAI_DARK__ 存在（" + sw.ElapsedMilliseconds + "ms）");
                    why = null;
                    return 0;
                }
                if (r.TimedOut || r.ExitCode == 8)
                {
                    sawProbeTimeout = true;
                    // 超时多半是应用刚被关掉、端点已经不响应。再确认一次应用状态再决定。
                    if (!AppStillRunning())
                    {
                        Log.Info("--status 超时且应用已退出 ⇒ 视为收尾，不算注入失败");
                        why = null;
                        return 0;
                    }
                    // 探针不健康时再去日志里找一次（reload 后成功行可能刚好落盘）
                    if (SawInjectedInLog())
                    {
                        Log.Info("--status 超时，但注入器日志已宣告注入成功 ⇒ 判定在位");
                        why = null;
                        return 0;
                    }
                    Log.Warn("--status 探针超时（" + r.ElapsedMs + "ms）但应用仍在运行 ⇒ 继续重试");
                    Thread.Sleep(400);
                    continue;
                }
                if (r.ExitCode == 7)
                {
                    // 另一实例持有端点锁 = 注入正由它维持，等价于「已注入」，不要再跟自己打架
                    Log.Info("--status 返回 7：端点已由另一个注入器实例维持 ⇒ 视为注入在位");
                    why = null;
                    return 0;
                }
                if (r.ExitCode == 1) { sawConnectFail = true; Log.Debug("--status：端点连不上（应用可能正在退出）"); }
                else if (r.ExitCode == 3) { sawNoTarget = true; Log.Debug("--status：暂无 page target（窗口还没出来）"); }
                else if (r.ExitCode == 5) { sawNotInjected = true; Log.Debug("--status：连上了，页面内确实没有 __CAI_DARK__"); }
                else
                {
                    // 2（参数错）/ 4（脚本缺失）/ 6（执行抛异常）：重试没有意义
                    Log.Error("--status 返回不可重试的错误：" + r.Explain());
                    why = "注入复核失败：" + r.Explain();
                    return r.ExitCode;
                }
                Thread.Sleep(600);
            }

            // 预算耗尽：按证据类别给出准确的结论，不要把超时说成未注入
            if (sawNotInjected)
            {
                why = "注入复核失败：连上了页面，但页面内确实没有 window.__CAI_DARK__（exit=5）。\n" +
                      "这是真的没注入 —— 请查注入器日志里的 evaluate 报错。";
                Log.Error(why);
                return 5;
            }
            if (sawProbeTimeout)
            {
                why = "注入复核超时：无法确认页面状态（探针在 " + budgetMs + "ms 内没拿到结论）。\n" +
                      "这**不代表注入失败** —— 注入器日志里若已出现「注入成功，__CAI_DARK__」，暗色就是生效的。\n" +
                      "可在日志里搜索「注入成功」确认：" + _L.InjectorLog;
                Log.Error(why);
                return 8;
            }
            if (sawConnectFail)
            {
                why = "注入复核时连不上调试端点（应用可能已经退出或重启换了端口）。\n" +
                      "日志：" + _L.InjectorLog;
                Log.Error(why);
                return 1;
            }
            if (sawNoTarget)
            {
                why = "注入复核时找不到 page target（应用窗口还没建好）。\n" +
                      "日志：" + _L.InjectorLog;
                Log.Error(why);
                return 3;
            }
            why = "注入复核未确认（最后 exit=" + last + "）：" + DescribeLast(last);
            Log.Error("--status 在 " + budgetMs + "ms 内始终未确认注入（最后 exit=" + last + "）");
            return 4;
        }

        static string DescribeLast(int code)
        {
            switch (code)
            {
                case 0: return "探针报成功但本轮未采纳";
                case 1: return "连接/端点失败";
                case 3: return "找不到 target";
                case 5: return "页面内没有 __CAI_DARK__";
                case 8: return "探针超时";
                default: return "未分类（exit=" + code + "）";
            }
        }

        /// <summary>注入器日志里是否已经出现过「注入成功」的第一手证据。</summary>
        public bool SawInjectedInLog()
        {
            if (_sawInjected) return true;
            // 补读一次，防止 WaitReady 结束后到现在的行还没进 _tail
            ReadNewLines();
            return _sawInjected;
        }

        bool AppStillRunning()
        {
            return AppProcess.Count(_L.AppProcName, _L.AppExe) > 0;
        }

        // ---------------------------------------------------------------- 监督

        public sealed class SuperviseResult
        {
            public int Code;          // 启动器退出码
            public string Note;
        }

        /// <summary>
        /// 常驻监督：
        ///   · 应用进程数归零 ⇒ 连带杀掉注入器，返回 0
        ///   · 注入器 exit 7（端点已被另一实例持有）⇒ 视为「别人已在维持注入」，不重启不动手，返回 0
        ///   · 注入器意外退出 ⇒ 有限次重启，耗尽后返回 6
        /// </summary>
        public SuperviseResult Supervise(int pollMs, int maxRestarts, InjectorRunner.Options restartOpts)
        {
            SuperviseResult sr = new SuperviseResult();
            int restarts = 0;
            int idle = 0;

            while (true)
            {
                // 退出被请求（托盘的「完全退出」）⇒ 绝不重启。
                // 这里必须最先判定：Stop() 之后注入器就是 !Running，监督循环看到就会
                // 当「意外退出」重启一个，于是刚卸载的暗色又回来了，还留下孤儿进程。
                // 实测过：t6 夹具里 OnQuit 先 Stop() 再派发 --teardown，1s 后监督循环
                // 拉起 pid=24332，启动器退出后它还在跑。
                if (QuitRequested)
                {
                    Stop();
                    sr.Code = 0;
                    sr.Note = "退出被请求，注入器已停止（不重启）";
                    return sr;
                }

                Thread.Sleep(pollMs);

                if (QuitRequested)
                {
                    Stop();
                    sr.Code = 0;
                    sr.Note = "退出被请求，注入器已停止（不重启）";
                    return sr;
                }

                int app = AppProcess.Count(_L.AppProcName, _L.AppExe);
                if (app <= 0)
                {
                    idle++;
                    // 连续两次都看不到应用才认定真的退了（避免进程枚举瞬时抖动）
                    if (idle >= 2)
                    {
                        Log.Info("应用已退出 ⇒ 停止注入器");
                        Stop();
                        sr.Code = 0;
                        sr.Note = "应用退出，注入器已停止";
                        return sr;
                    }
                }
                else
                {
                    idle = 0;
                }

                if (!Running)
                {
                    int code = ExitCode;
                    Drain();
                    if (code == 7)
                    {
                        // 端点已被另一个注入器实例独占：注入仍由它维持，不要去抢、也不要重启
                        Log.Info("注入器以 7 退出：端点已由另一实例维持注入 ⇒ 本启动器不再重启，交由它管");
                        sr.Code = 0;
                        sr.Note = "端点已由另一注入器实例维持（exit=7），本启动器放手";
                        return sr;
                    }
                    Log.Warn("注入器意外退出（exit=" + code + "）");
                    if (restarts >= maxRestarts)
                    {
                        sr.Code = 6;
                        sr.Note = "注入器意外退出（exit=" + code + "），重启 " + restarts + " 次后放弃";
                        return sr;
                    }
                    restarts++;
                    Log.Warn("重启注入器（第 " + restarts + "/" + maxRestarts + " 次）");
                    Thread.Sleep(1000);
                    if (!Start(restartOpts))
                    {
                        sr.Code = 6;
                        sr.Note = "注入器重启失败";
                        return sr;
                    }
                }
            }
        }

        /// <summary>停止注入器。先 CloseMainWindow（无窗口），再 Kill。</summary>
        public void Stop()
        {
            if (_proc == null) return;
            try
            {
                if (!_proc.HasExited)
                {
                    Log.Info("终止注入器 pid=" + _proc.Id);
                    _proc.Kill();
                    _proc.WaitForExit(3000);
                }
            }
            catch (Exception e)
            {
                Log.Warn("终止注入器失败：" + e.GetType().Name + " " + e.Message);
            }
            try { _proc.Dispose(); } catch { }
            _proc = null;
        }

        // ---------------------------------------------------------------- 同族进程识别
        //
        // 为什么必须按**可执行文件路径**而不是进程名（captain 2026-12-13 反馈的跨目录打架）：
        //   本产品在同一台机器上可能同时存在两份二进制：
        //     D:\...\course-ai-dark\bin\cai-dark-inject.exe        （开发目录）
        //     %LOCALAPPDATA%\cai-dark\bin\cai-dark-inject.exe      （安装副本）
        //   注入器自己用 Global\cai-dark-inject-<port> 锁按端口互斥，跨目录天然不打架；
        //   但**启动器**若按进程名枚举/清理注入器，就会：
        //     · 把另一份目录正在维持注入的注入器当成"孤儿"杀掉（对方 reload 后页面回亮色）
        //     · 把对方的注入器算进 "已有 N 个常驻注入器" 而误判为"无需重复注入"
        //   所以这里一律用「exe 完整路径相同」来归属，进程名只作为初筛。
        //
        // 拿不到 MainModule（权限/位数差异）时的保守取舍：**不认领**。
        //   · 清理：宁可留下一个孤儿也不误杀别人的
        //   · 计数：宁可少算（多起一个 watch 会被端口锁挡住并 exit=7 优雅退让）

        /// <summary>这个进程是不是「本部署目录」的注入器。拿不到路径时返回 false（不认领）。</summary>
        public static bool IsOurs(Process p, string ourExePath)
        {
            if (p == null || string.IsNullOrEmpty(ourExePath)) return false;
            try
            {
                string path = null;
                try { path = p.MainModule.FileName; } catch { }
                if (string.IsNullOrEmpty(path)) return false;
                return string.Equals(Path.GetFullPath(path), Path.GetFullPath(ourExePath),
                                     StringComparison.OrdinalIgnoreCase);
            }
            catch { return false; }
        }

        /// <summary>
        /// 清理「属于本目录」的孤儿注入器（启动器被强杀后留下的）。
        /// 只杀 exe 路径等于我们自己的那些；别的部署副本一律不动。
        /// </summary>
        public static int KillOrphans(string procName, string ourExePath)
        {
            int n = 0;
            int skipped = 0;
            try
            {
                foreach (Process p in Process.GetProcessesByName(procName))
                {
                    try
                    {
                        if (!IsOurs(p, ourExePath)) { skipped++; continue; }
                        Log.Warn("清理残留注入器 pid=" + p.Id + "（本目录：" + ourExePath + "）");
                        p.Kill();
                        p.WaitForExit(2000);
                        n++;
                    }
                    catch { }
                    finally { try { p.Dispose(); } catch { } }
                }
                if (skipped > 0)
                    Log.Info("跳过 " + skipped + " 个非本目录的同名注入器（多半是安装副本或另一份调试副本，归它们自己的启动器管）");
            }
            catch { }
            return n;
        }

        /// <summary>「本部署目录」的常驻注入器个数（按 exe 路径归属，跨目录不串）。</summary>
        public static int CountOurs(string procName, string ourExePath)
        {
            int n = 0;
            try
            {
                foreach (Process p in Process.GetProcessesByName(procName))
                {
                    try { if (IsOurs(p, ourExePath)) n++; }
                    finally { try { p.Dispose(); } catch { } }
                }
            }
            catch { }
            return n;
        }

        /// <summary>「本部署目录」的常驻注入器 pid（取最新启动的那个）；没有则 0。</summary>
        public static int FindOursPid(string procName, string ourExePath)
        {
            int best = 0;
            DateTime bestAt = DateTime.MinValue;
            try
            {
                foreach (Process p in Process.GetProcessesByName(procName))
                {
                    try
                    {
                        if (!IsOurs(p, ourExePath)) continue;
                        DateTime at;
                        try { at = p.StartTime; } catch { at = DateTime.MinValue; }
                        int id = p.Id;
                        if (best == 0 || at > bestAt) { best = id; bestAt = at; }
                    }
                    catch { }
                    finally { try { p.Dispose(); } catch { } }
                }
            }
            catch { }
            return best;
        }

        /// <summary>同名注入器总数（只用于日志对比，判断是否还有别人在跑）。</summary>
        public static int CountByName(string procName)
        {
            try { return Process.GetProcessesByName(procName).Length; }
            catch { return 0; }
        }
    }
}
