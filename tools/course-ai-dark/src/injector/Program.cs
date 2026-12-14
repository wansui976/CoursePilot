// cai-dark-inject - Program.cs
// 命令行入口。参数解析 + 模式分派 + 退出码。
//
// 退出码（与 launcher-pack 约定的契约）：
//   0 注入成功   1 连接/端点失败   2 参数错误   3 找不到 target
//   4 脚本缺失   5 --status 未注入  6 注入执行失败   7 端点已被另一实例持有
//   其它 = 未分类
// 目标框架 .NET Framework 4.x / C# 5。

using System;
using System.Collections.Generic;
using System.IO;
using System.Text;
using System.Threading;

namespace CaiDark
{
    public enum RunMode
    {
        Once,        // 默认：注入 + 校验 + 退出
        AttachOnly,  // 只对现存 document 补一次
        Watch,       // 常驻
        Status,      // 只读状态
        ReloadPage,  // 只触发一次页面 reload（验证 new-document 脚本是否随 session 失效）
        Teardown,    // 撤销页面内的暗色注入
        Eval,        // 执行任意表达式并把结果打到 stdout（调试/验收用）
        CleanPortFile
    }

    public class Options
    {
        public RunMode Mode = RunMode.Once;
        public int Port = 0;                  // 0 = 未指定
        public string PortFile = null;        // null = 自动推导
        public string ScriptPath = null;
        public string LogPath = null;
        public int WaitMs = 15000;
        /// <summary>--status / --eval 等只读探针的硬总时限（毫秒，含端口解析阶段）。0 = 由 WaitMs 推导。</summary>
        public int DeadlineMs = 0;
        public bool Reload = false;
        public bool Quiet = false;
        public string EvalExpr = null;
        public int PollMs = 1000;
    }

    public static class Program
    {
        const string Version = "1.0.0";

        /// <summary>
        /// 端点独占锁的持有者。必须是静态字段并活到进程结束：
        /// 局部变量被 GC 回收 + Mutex 终结器释放，会让锁在进程还在跑时就变成 abandoned，
        /// 下一个实例会「成功接管」从而双开 —— 正是这把锁要防的事。
        /// </summary>
        static IDisposable _lockHold;

        public static int Main(string[] argv)
        {
            Options opt = new Options();
            string parseErr = ParseArgs(argv, opt);
            if (parseErr != null)
            {
                Console.Error.WriteLine("参数错误：" + parseErr);
                Console.Error.WriteLine();
                Console.Error.WriteLine(Usage());
                return (int)InjectOutcome.BadArgs;
            }
            // ★ 参数级校验必须在端点解析和单实例锁之前。
            //   放到后面会被锁的「页面已注入 → 0」宽松分支吞掉（实测：T2/T3 返回 0 而非 4/2）。

            // --reload 只能配 --watch：--once 时进程退出会让 new-document 注册随 CDP session 失效，
            // reload 后页面回到裸亮色（实测）。直接拦掉，避免反模式静默造成 FOUC 回归。
            if (opt.Reload && opt.Mode != RunMode.Watch)
            {
                Log.Init(opt.LogPath == "-" ? null : opt.LogPath, false);
                Log.Error("--reload 只能与 --watch 搭配：一次性模式下进程退出会使 new-document 注册随 CDP session 失效，" +
                          "reload 后页面将回到裸亮色。改用 --watch --reload，或去掉 --reload（--once 已对现存 document 补注入）。");
                return (int)InjectOutcome.BadArgs;
            }

            // --script 指定的文件必须存在（默认路径由后续 LoadScript 兜底报 4）
            if (opt.Mode != RunMode.Status && opt.Mode != RunMode.Eval &&
                opt.Mode != RunMode.Teardown && opt.Mode != RunMode.ReloadPage &&
                opt.Mode != RunMode.CleanPortFile && opt.ScriptPath != null && !File.Exists(opt.ScriptPath))
            {
                Log.Init(opt.LogPath == "-" ? null : opt.LogPath, false);
                Log.Error("脚本不存在：" + Path.GetFullPath(opt.ScriptPath));
                return (int)InjectOutcome.ScriptMissing;
            }

            // 日志
            string logPath = opt.LogPath;
            if (logPath == "-") logPath = null;
            else if (logPath == null) logPath = DefaultLogPath();
            Log.Init(logPath, opt.Quiet);

            Log.Banner("cai-dark-inject " + Version + "  pid=" + System.Diagnostics.Process.GetCurrentProcess().Id);
            Log.Info("命令行：" + Join(argv));
            Log.Info("模式=" + opt.Mode + " port=" + (opt.Port > 0 ? opt.Port.ToString() : "(自动)") +
                     " wait=" + opt.WaitMs + "ms deadline=" + (opt.DeadlineMs > 0 ? opt.DeadlineMs + "ms" : "(推导)") +
                     " reload=" + opt.Reload +
                     (logPath != null ? " log=" + logPath : " log=stderr"));

            try
            {
                if (opt.Mode == RunMode.CleanPortFile) return DoCleanPortFile(opt);
                return DoInject(opt);
            }
            catch (Exception e)
            {
                Log.Error("未捕获异常：" + CdpConnection.Flatten(e));
                Log.Debug(e.ToString());
                return 99;
            }
        }

        // ---------------- 模式实现 ----------------

        static int DoCleanPortFile(Options opt)
        {
            string file = opt.PortFile ?? DevToolsPort.ActivePortFile;
            int running = Processes.CountCourseAi();
            Log.Info("--clean-portfile：course-ai 进程数=" + running + " 目标文件=" + file);

            if (running > 0)
            {
                Log.Error("拒绝删除：" + running + " 个 course-ai.exe 正在运行。" +
                          "删掉运行中实例的 DevToolsActivePort 会让 CDP 端口永久找不回。请先退出应用。");
                return (int)InjectOutcome.ConnectFailed;
            }
            if (!File.Exists(file))
            {
                Log.Info("文件不存在，无需清理");
                return 0;
            }
            try
            {
                File.Delete(file);
                Log.Info("已删除残留 DevToolsActivePort：" + file);
                return 0;
            }
            catch (Exception e)
            {
                Log.Error("删除失败：" + CdpConnection.Flatten(e));
                return (int)InjectOutcome.ConnectFailed;
            }
        }

        // ── --teardown：撤销页面内的暗色注入 ────────────────────────────────
        // 契约（t4 launcher-pack）：0=撤销成功或本来未注入 / 1=连接失败 / 3=无 target / 6=执行失败
        // 幂等：连调两次都返回 0，第二次返回 had=false。
        static int DoTeardown(EndpointInfo ep, Options opt)
        {
            const string TeardownJs =
                "(function(){try{" +
                "var d=window.__CAI_DARK__;var r={had:!!d,detail:null};" +
                "if(d&&typeof d.teardown==='function'){try{d.teardown();r.detail='teardown()';}" +
                "catch(e){r.detail='teardown threw: '+e.message;}}" +
                "else{r.detail=d?'no teardown()':'absent';}" +
                "try{document.documentElement.style.removeProperty('background-color');}catch(e){}" +
                "try{document.body.style.removeProperty('background-color');}catch(e){}" +
                "try{var n=document.querySelectorAll('html,body');" +
                "for(var i=0;i<n.length;i++){n[i].style.removeProperty('filter');" +
                "if(n[i].style.filter)n[i].style.filter='';}}catch(e){}" +
                "try{var f=document.getElementById('cai-paper-dark-v4');if(f&&f.parentNode)f.parentNode.removeChild(f);}catch(e){}" +
                "try{var ss=document.querySelectorAll('style[data-cai-dark]');" +
                "for(var j=ss.length-1;j>=0;j--){if(ss[j].parentNode)ss[j].parentNode.removeChild(ss[j]);}}catch(e){}" +
                "try{delete window.__CAI_DARK__;}catch(e){window.__CAI_DARK__=undefined;}" +
                "r.after=(typeof window.__CAI_DARK__==='undefined'||window.__CAI_DARK__===null)?'cleared':'still-present';" +
                "return JSON.stringify(r);}catch(e){return 'ERR '+e.message;}})()";

            List<TargetInfo> ts;
            try { ts = DevToolsPort.List(ep.Port, Math.Max(4000, opt.WaitMs)); }
            catch (Exception e)
            {
                Log.Error("取 target 列表失败：" + CdpConnection.Flatten(e));
                return (int)InjectOutcome.ConnectFailed;
            }

            TargetInfo target = null;
            foreach (TargetInfo t in ts)
                if (t.IsInjectablePage) { target = t; break; }
            if (target == null)
            {
                Log.Error("找不到可注入的 page target（type=page 且 url 以 http://tauri.localhost 开头）");
                return (int)InjectOutcome.NoTarget;
            }

            try
            {
                using (CdpConnection c = new CdpConnection(target.WsUrl, 6000))
                {
                    // 本 session 里若有 new-document 注册，先撤（跨进程的注册已在上一进程退出时失效）
                    try { c.Send("Page.enable", null, 4000); } catch { }
                    string ex;
                    object r = c.Evaluate(TeardownJs, 8000, out ex);
                    string txt = (r == null) ? "(null)" : Convert.ToString(r);
                    if (ex != null)
                    {
                        Log.Error("--teardown 执行失败：" + ex);
                        return (int)InjectOutcome.InjectFailed;
                    }
                    if (txt != null && txt.StartsWith("ERR ", StringComparison.Ordinal))
                    {
                        Log.Error("--teardown 页面内报错：" + txt);
                        return (int)InjectOutcome.InjectFailed;
                    }
                    Log.Info("teardown：" + txt + " target=" + target.Id);
                }
            }
            catch (Exception e)
            {
                Log.Error("--teardown 连接失败：" + CdpConnection.Flatten(e));
                return (int)InjectOutcome.ConnectFailed;
            }
            return 0;
        }

        static int DoInject(Options opt)
        {
            // 0) 只读探针的硬总时限。
            //
            // 2026-12-13 captain 实测：应用关掉后 DevToolsActivePort 残留，
            //   --portfile ... --wait 6000 --status
            // 跑了 100+ 秒不退出（他强杀在 120s）。
            // 根因不在 ReadStatus —— 它早就有 deadline —— 而在**端口解析阶段**：
            //   旧代码这里是 Resolve(opt.Port, 4000, ...)，4000 是硬编码常量，
            //   --wait 一个字都传不进去。残留端口探测失败(~2s) + 68 个兜底端口 × ~2s
            //   = 138s，全部发生在 ReadStatus 之前。
            // 现在：所有只读模式共享一个绝对截止时间，端口解析和探活都从它扣时间。
            bool readOnlyProbe = (opt.Mode == RunMode.Status || opt.Mode == RunMode.Eval ||
                                  opt.Mode == RunMode.Teardown || opt.Mode == RunMode.ReloadPage ||
                                  opt.Mode == RunMode.CleanPortFile);
            // --status 是探针：--wait 就是它的上限（下限 1500ms 保证健康路径 305ms 有富余）。
            // 其他模式 --wait 语义是"等页面出现"，不该压死端口解析，给 5000ms 兜底。
            int probeBudget = opt.DeadlineMs > 0
                ? opt.DeadlineMs
                : (opt.Mode == RunMode.Status ? Math.Max(1500, opt.WaitMs) : Math.Max(5000, opt.WaitMs));
            DateTime hardStop = DateTime.UtcNow.AddMilliseconds(probeBudget);
            if (readOnlyProbe)
                Log.Debug("只读探针总时限 " + probeBudget + "ms（--wait=" + opt.WaitMs +
                          " --deadline=" + opt.DeadlineMs + "）");

            // 1) 端口（从总时限里扣时间，不再用硬编码 4000）
            EndpointInfo ep;
            try
            {
                int resolveBudget = Remaining(hardStop, 1200);
                ep = DevToolsPort.Resolve(opt.Port, resolveBudget, opt.PortFile);
            }
            catch (Exception e)
            {
                Log.Error(CdpConnection.Flatten(e));
                return (int)InjectOutcome.ConnectFailed;
            }
            Log.Info("端点就绪：port=" + ep.Port + " 版本=" + ep.BrowserVersion +
                     " 协议=" + ep.ProtocolVersion + " 来源=" + ep.Source +
                     "（耗时 " + Elapsed(hardStop, probeBudget) + "ms）");

            // 1b) 单实例锁：会改动页面的模式按「端点」互斥
            //     --watch / --teardown 必须拿同一把锁：否则 teardown 与正在 poll 的 watch
            //     擦肩（watch 刚拿到 /json/list 尚未 attach，teardown 已跑完），
            //     watch 下一轮又把注入打回去，卸载方看到"清了又回来"。
            //     只读模式（--status / --eval / --reload-page）不参与，随时可查。
            bool needsLock = (opt.Mode == RunMode.Watch || opt.Mode == RunMode.Once ||
                              opt.Mode == RunMode.AttachOnly || opt.Mode == RunMode.Teardown);
            if (needsLock)
            {
                int holder;
                IDisposable lk = InstanceLock.TryAcquire(ep.Port, opt.PortFile, out holder);
                if (lk == null)
                {
                    string who = (holder > 0 ? "（PID " + holder + "）" : "");
                    // --watch / --teardown：严格互斥。
                    //   两个 watch → reload 时脚本执行两次、观察者翻倍；
                    //   teardown 与正在 poll 的 watch 擦肩 → 清了又被注回去。
                    if (opt.Mode == RunMode.Watch || opt.Mode == RunMode.Teardown)
                    {
                        Log.Error("另一实例已持有端点 port=" + ep.Port + " 的独占权" + who +
                                  "，本次以 " + opt.Mode + " 模式启动被拒。" +
                                  "\n  同一端点上 --watch / --teardown 互斥；" +
                                  "先停掉它（Stop-Process -Id " + (holder > 0 ? holder.ToString() : "PID") + " -Force）再重试。" +
                                  "\n  只读查询用 --status / --eval，不受此限。");
                        return (int)InjectOutcome.Locked;
                    }
                    // --once / --attach-only：启动器语义是「确保已注入」，不是「必须由我注入」。
                    //   已有实例在维持注入时直接算成功，别把启动器的补注入分支打挂。
                    bool already;
                    bool stTimedOut;
                    string st = Injector.ReadStatus(ep.Port, Remaining(hardStop, 1000), out already, out stTimedOut);
                    if (already)
                    {
                        Log.Info("端点已由另一实例" + who + "维持注入，本次 " + opt.Mode +
                                 " 无需重复执行。" + st);
                        return 0;
                    }
                    if (stTimedOut)
                    {
                        // 端点被别人占着、我们连上去问不出结论：不当成「未注入」下结论，
                        // 交给调用方按「探针故障」处理（启动器有日志兜底判据）。
                        Log.Warn("另一实例持有端点 port=" + ep.Port + " 的独占权" + who +
                                 "，但状态探针超时无法确认是否已注入：" + st);
                        return (int)InjectOutcome.StatusTimeout;
                    }
                    Log.Error("另一实例已持有端点 port=" + ep.Port + " 的独占权" + who +
                              "，但页面尚未注入（status：" + st + "）。先停掉它再重试。");
                    return (int)InjectOutcome.Locked;
                }
                _lockHold = lk;   // 进程退出即释放；持有引用防止 Mutex 被 GC 回收成 abandoned
                Log.Debug("已取得端点独占锁 port=" + ep.Port);
            }

            // 2) --status：只读
            if (opt.Mode == RunMode.Status)
            {
                // 到这一步端口已经解析好了，剩下的时间全给探活；绝不超出 hardStop。
                int statusBudget = Remaining(hardStop, 800);
                bool injected;
                bool timedOut;
                string st = Injector.ReadStatus(ep.Port, statusBudget, out injected, out timedOut);
                Log.Info("status：" + st + "（耗时 " + Elapsed(hardStop, probeBudget) + "ms / 预算 " +
                         probeBudget + "ms）");
                if (injected) return 0;
                // 超时 != 未注入：这是探针故障，不能报成「页面里没有 __CAI_DARK__」
                if (timedOut)
                {
                    Log.Warn("状态探针在 " + statusBudget + "ms 内没拿到结论 —— 端点可能卡住，" +
                             "这不是「未注入」的证据。上报 StatusTimeout(8) 而非 NotInjected(5)。");
                    return (int)InjectOutcome.StatusTimeout;
                }
                Log.Warn("确认页面未注入（__CAI_DARK__ 不存在）→ NotInjected(5)");
                return (int)InjectOutcome.NotInjected;
            }

            // 2b) --reload-page：只 reload，不注入
            if (opt.Mode == RunMode.ReloadPage)
            {
                try
                {
                    List<TargetInfo> ts = DevToolsPort.List(ep.Port, 4000);
                    foreach (TargetInfo t in ts)
                    {
                        if (!t.IsInjectablePage) continue;
                        CdpConnection c = new CdpConnection(t.WsUrl, 6000);
                        c.Send("Page.enable", null, 6000);
                        Dictionary<string, object> rp = new Dictionary<string, object>();
                        rp["ignoreCache"] = true;
                        c.Send("Page.reload", rp, 6000);
                        Log.Info("已触发 Page.reload：" + t.Id);
                        c.Dispose();
                        break;
                    }
                }
                catch (Exception e)
                {
                    Log.Error("--reload-page 失败：" + CdpConnection.Flatten(e));
                    return (int)InjectOutcome.InjectFailed;
                }
                return 0;
            }

            // 2d) --eval：执行任意表达式（调试/验收）
            if (opt.Mode == RunMode.Eval)
            {
                List<TargetInfo> ts;
                try { ts = DevToolsPort.List(ep.Port, Math.Max(4000, opt.WaitMs)); }
                catch (Exception e2) { Log.Error("取 target 列表失败：" + CdpConnection.Flatten(e2)); return (int)InjectOutcome.ConnectFailed; }
                TargetInfo tg = null;
                foreach (TargetInfo t in ts) if (t.IsInjectablePage) { tg = t; break; }
                if (tg == null) { Log.Error("找不到可注入的 page target"); return (int)InjectOutcome.NoTarget; }
                try
                {
                    using (CdpConnection c = new CdpConnection(tg.WsUrl, 6000))
                    {
                        string ex;
                        object r = c.Evaluate(opt.EvalExpr, Math.Max(8000, opt.WaitMs), out ex);
                        if (ex != null) { Log.Error("eval 失败：" + ex); return (int)InjectOutcome.InjectFailed; }
                        string txt = (r == null) ? "null" : (r is string ? (string)r : Json.Str(r));
                        Console.Out.WriteLine(txt);
                    }
                }
                catch (Exception e3) { Log.Error("eval 连接失败：" + CdpConnection.Flatten(e3)); return (int)InjectOutcome.ConnectFailed; }
                return 0;
            }
            // 2c) --teardown：撤销注入（不需要 cai-dark.js，脚本缺失也不该让卸载失败）
            if (opt.Mode == RunMode.Teardown)
                return DoTeardown(ep, opt);

            // 3) 脚本
            string scriptPath = opt.ScriptPath ?? DefaultScriptPath();
            string loadErr;
            string body = Injector.LoadScript(scriptPath, out loadErr);
            if (body == null)
            {
                Log.Error(loadErr + "（当前路径解析为 " + Path.GetFullPath(scriptPath) + "）");
                return (int)InjectOutcome.ScriptMissing;
            }
            Log.Info("脚本：" + Path.GetFullPath(scriptPath) + "  " + body.Length + " 字符");


            Injector inj = new Injector(scriptPath, body);
            inj.ReloadAfterRegister = opt.Reload;
            inj.AttachOnly = (opt.Mode == RunMode.AttachOnly);

            // ★ 端口自愈：应用重启后 DevToolsActivePort 换端口。显式 --port 是硬绑定，不做自愈。
            if (opt.Port <= 0)
            {
                inj.PortRefresher = delegate()
                {
                    try
                    {
                        EndpointInfo ne = DevToolsPort.Resolve(0, 2500, opt.PortFile);
                        return ne != null ? ne.Port : 0;
                    }
                    catch (Exception) { return 0; }
                };
            }

            if (opt.Mode == RunMode.AttachOnly)
                Log.Info("--attach-only：只对现存 document 补一次，不注册新文档脚本");

            // 4) attach + 注入
            int attached;
            string why = inj.AttachAndInject(ep.Port, opt.WaitMs, out attached);

            if (why != null)
            {
                // 区分「没有 target」和「连不上」
                if (why.StartsWith("找不到可注入的 page target"))
                {
                    Log.Error(why);
                    return (int)InjectOutcome.NoTarget;
                }
                Log.Error(why);
                return (int)InjectOutcome.InjectFailed;
            }
            Log.Info("注入完成：attached=" + attached);

            // 5) 常驻
            if (opt.Mode == RunMode.Watch)
            {
                Console.CancelKeyPress += delegate(object s, ConsoleCancelEventArgs e)
                {
                    e.Cancel = true;
                    Log.Info("收到 Ctrl+C，开始撤离");
                    inj.Stop();
                };
                inj.Watch(ep.Port, opt.PollMs);
                inj.DetachAll();
                Log.Info("watch 已退出并卸载脚本");
                return 0;
            }

            // 6) 一次性：成功即退出。不 DetachAll —— 我们要让 new-document 脚本留在页面里，
            //    这样应用后续 reload / 导航时仍然是暗色。断开的只是我们这条调试连接。
            Log.Info("一次性模式完成，退出（new-document 脚本保留在页面内）");
            return 0;
        }

        // ---------------- 截止时间辅助 ----------------

        /// <summary>
        /// 从绝对截止时间扣出这一步能用多少毫秒，至少 floor。
        /// 用途：把「总时限」贯彻到每个子步骤，避免某一步拿一个自己的大超时把整体拖过点。
        /// </summary>
        static int Remaining(DateTime deadline, int floor)
        {
            int ms = (int)(deadline - DateTime.UtcNow).TotalMilliseconds;
            return ms < floor ? floor : ms;
        }

        /// <summary>已耗时（用于日志报出真实耗时，别再靠猜）。</summary>
        static int Elapsed(DateTime deadline, int budget)
        {
            int used = budget - (int)(deadline - DateTime.UtcNow).TotalMilliseconds;
            return used < 0 ? budget : used;
        }

        // ---------------- 默认路径 ----------------

        static string ExeDir()
        {
            try { return Path.GetDirectoryName(System.Reflection.Assembly.GetExecutingAssembly().Location); }
            catch { return Environment.CurrentDirectory; }
        }

        /// <summary>默认脚本：&lt;exeDir&gt;\..\src\cai-dark.js</summary>
        public static string DefaultScriptPath()
        {
            string b = ExeDir();
            string p1 = Path.GetFullPath(Path.Combine(Path.Combine(b, ".."), Path.Combine("src", "cai-dark.js")));
            if (File.Exists(p1)) return p1;
            string p2 = Path.GetFullPath(Path.Combine(Path.Combine(Path.Combine(b, ".."), ".."), Path.Combine("src", "cai-dark.js")));
            if (File.Exists(p2)) return p2;
            return p1;
        }

        public static string DefaultLogPath()
        {
            string b = ExeDir();
            return Path.GetFullPath(Path.Combine(Path.Combine(b, ".."), Path.Combine("logs", "injector.log")));
        }

        // ---------------- 参数解析 ----------------

        static string ParseArgs(string[] a, Options o)
        {
            for (int i = 0; i < a.Length; i++)
            {
                string s = a[i];
                switch (s.ToLowerInvariant())
                {
                    case "--once": o.Mode = RunMode.Once; break;
                    case "--attach-only": o.Mode = RunMode.AttachOnly; break;
                    case "--watch": o.Mode = RunMode.Watch; break;
                    case "--status": o.Mode = RunMode.Status; break;
                    case "--reload-page": o.Mode = RunMode.ReloadPage; break;
                    case "--teardown": o.Mode = RunMode.Teardown; break;
                    case "--eval": o.Mode = RunMode.Eval; o.EvalExpr = Next(a, ref i, s); break;
                    case "--clean-portfile": o.Mode = RunMode.CleanPortFile; break;
                    case "--reload": o.Reload = true; break;
                    case "--quiet": o.Quiet = true; break;

                    case "--port":
                        { string v = Next(a, ref i, s); int p; if (!int.TryParse(v, out p) || p <= 0 || p > 65535) return "--port 需要 1..65535 的整数，收到：" + v; o.Port = p; break; }
                    case "--portfile":
                        o.PortFile = Next(a, ref i, s); break;
                    case "--script":
                        o.ScriptPath = Next(a, ref i, s); break;
                    case "--log":
                        o.LogPath = Next(a, ref i, s); break;
                    case "--wait":
                        { string v = Next(a, ref i, s); int w; if (!int.TryParse(v, out w) || w < 0) return "--wait 需要非负整数（毫秒），收到：" + v; o.WaitMs = w; break; }
                    case "--deadline":
                        { string v = Next(a, ref i, s); int w; if (!int.TryParse(v, out w) || w < 0) return "--deadline 需要非负整数（毫秒），收到：" + v; o.DeadlineMs = w; break; }
                    case "--poll":
                        { string v = Next(a, ref i, s); int w; if (!int.TryParse(v, out w) || w < 100) return "--poll 需要 >=100 的整数（毫秒），收到：" + v; o.PollMs = w; break; }

                    case "-h":
                    case "--help":
                    case "/?":
                        Console.WriteLine(Usage());
                        Environment.Exit(0);
                        return null;

                    default:
                        if (s.StartsWith("--")) return "未知参数：" + s;
                        return "无法识别的位置参数：" + s;
                }
            }
            return null;
        }

        static string Next(string[] a, ref int i, string flag)
        {
            if (i + 1 >= a.Length) throw new ArgumentException(flag + " 缺少值");
            i++;
            return a[i];
        }

        static string Join(string[] a)
        {
            StringBuilder sb = new StringBuilder();
            for (int i = 0; i < a.Length; i++)
            {
                if (i > 0) sb.Append(' ');
                if (a[i].IndexOf(' ') >= 0) sb.Append('"').Append(a[i]).Append('"');
                else sb.Append(a[i]);
            }
            return sb.ToString();
        }

        static string Usage()
        {
            return
@"cai-dark-inject " + Version + @" — course-ai 暗色模式 CDP 注入器

用法：
  cai-dark-inject.exe [模式] [选项]

模式（默认 --once）：
  --once              注入 + 校验 + 退出（默认行为）
  --attach-only       只对现存 document 补一次注入，不注册文档启动脚本
  --watch             常驻，自动跟踪新 target / 导航 / 重连
  --status            只读：打印 window.__CAI_DARK__ 状态后退出
  --reload-page       只触发一次 Page.reload，不注入（验证脚本 session 生命周期）
  --eval <表达式>     在页面里执行表达式并把结果打到 stdout（调试/验收用）
  --teardown          撤销页面内的暗色注入（不需要 cai-dark.js），供一键卸载用
                      退出码 0=撤销成功或本来未注入 / 1=连接失败 / 3=无 target / 6=执行失败
  --clean-portfile    删除残留 DevToolsActivePort 后退出（应用在跑时拒绝）

选项：
  --port <n>          固定端口（调试用）。不给则读 DevToolsActivePort，再有限扫描 9333..9352（20 个）
  --portfile <path>   指定 DevToolsActivePort 路径。默认 %LOCALAPPDATA%\dev.courseai.app\EBWebView\DevToolsActivePort
  --script <path>     注入脚本。默认 <exeDir>\..\src\cai-dark.js
  --log <path>        日志文件。默认 <exeDir>\..\logs\injector.log；'-' 表示只写控制台
  --wait <ms>         等端点上线的上限，默认 15000。--status 时它就是整个探针的硬上限
  --deadline <ms>     只读探针的绝对总时限（含端口解析），覆盖 --wait，0=按模式推导
  --reload            注册脚本后重新加载页面，使脚本在文档起点执行（消 FOUC）
  --poll <ms>         watch 轮询间隔，默认 1000
  --quiet             控制台只输出 WARN/ERROR
  -h, --help          显示本帮助

退出码：
  0 注入成功 / 目标状态已满足
  1 连接/端点失败   2 参数错误   3 找不到 target
  4 脚本缺失       5 --status 未注入   6 注入执行失败
  7 另一实例已持有该端点（单实例锁）
  8 --status/探针在预算内拿不到结论（端点卡住，**不等于未注入**）  其它 未分类

  --status 专用语义（给 launcher-pack 的只读查询入口）：
    0 = 已注入   5 = 未注入   1 = 连不上端点   3 = 无 page target   8 = 探针超时
    该模式不参与单实例锁，注入器常驻时可随时调用。
    **总时限**：--status 的整个执行（含端口解析）受 --wait（下限 1500ms）或
    --deadline 硬约束，到点必定返回，不会挂死。健康路径实测 305ms。

单实例锁：
  --watch / --teardown 在同一端点上严格互斥，后到者以 7 退出并报出持有者 PID。
  --once / --attach-only 遇锁时先探状态：页面已注入即返回 0（启动器「确保已注入」
  语义照旧成立），页面未注入才返回 7。

示例：
  cai-dark-inject.exe --once --reload
  cai-dark-inject.exe --port 9333 --once
  cai-dark-inject.exe --status
  cai-dark-inject.exe --watch --reload
";
        }
    }
}
