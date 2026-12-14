// cai-dark-launch - Program.cs
// course-ai 暗色模式启动器（t4）。
//
// 设计要点（全部来自 docs/02-runtime-findings.md 的运行时实测）：
//   1. 端口发现统一走 --remote-debugging-port=0 + 读 EBWebView\DevToolsActivePort；
//      拉起应用前必须先删残留文件，否则会读到上次的端口。
//   2. 单实例重复启动是静默 ExitCode=0、进程数不变 ⇒ 不能靠"spawn 成功"判断成功；
//      必须先 GetProcessesByName 检测，lockfile 作辅助判据。
//   3. WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS 是**追加合并**语义，直接塞自己的 flag。
//   4. 注入器永不设 Origin 头（那是 t3 的事，这里只调用）。
//
// 退出码（启动器自身）：
//   0 成功（含"应用已在运行且已接管注入"）
//   1 找不到应用/注入器/脚本等前置依赖缺失
//   2 应用启动失败
//   3 等 DevToolsActivePort 超时
//   4 注入失败（注入器就绪超时、或页面内确实没有 __CAI_DARK__）
//   5 参数错误
//   6 注入器常驻进程意外退出且重启耗尽
//   8 复核超时 = 未能确认（probe 没拿到结论）—— 不等于注入失败，注入器继续常驻
//
// ★ exit=4 与 exit=8 的文案判据（改写这两条之前先读这段）：
//   · 「页面里查不到 window.__CAI_DARK__」只对 exit=4/5 成立（探针连上了、页面答了、答案是没有）。
//   · exit=8 绝不能出现这句话：那时探针根本没拿到答案，注入器日志里的「注入成功」才是第一手结论。
//     历史上正是把 8 当 4 处理（wi.Stop() + 这句文案），才出现「注入成功却被报成失败」。
//
// 会话模型（captain 2026-12-12 实测定的）：
//   Page.addScriptToEvaluateOnNewDocument 的注册挂在本条 CDP session 上，进程退出即失效，
//   所以 `--once --reload` 会造成「闪一下暗色又白回来」。启动器因此常驻一个
//   `cai-dark-inject.exe --watch --reload` 子进程来持有 session，应用退出时连带终止它。
//
// 编译（/target:winexe ⇒ 双击不闪黑框；--console 才接控制台）：
//   csc /nologo /target:winexe /platform:anycpu /out:bin\cai-dark-launch.exe src\launcher\*.cs

using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Text;
using System.Threading;

namespace CaiDark.Launcher
{
    internal static class Program
    {
        const string AppTitle = "course-ai 暗色启动器";
        const string Version = "1.2.2";

        static int Main(string[] rawArgs)
        {
            Options o;
            try { o = Options.Parse(rawArgs); }
            catch (Exception e)
            {
                SafeConsole();
                Console.Error.WriteLine("参数错误：" + e.Message);
                Console.Error.WriteLine(Options.Usage);
                return 5;
            }

            if (o.Help)
            {
                SafeConsole();
                Console.WriteLine(Options.Usage);
                return 0;
            }

            Layout L = Layout.Resolve(o.AppExe, o.Root);
            if (!string.IsNullOrEmpty(o.PortFile)) L.PointPortFileAt(o.PortFile);
            if (o.Console || o.DryRun || o.Status) { SafeConsole(); Log.Echo = true; }
            Log.Quiet = o.Quiet;
            Log.Init(L.LauncherLog);

            Log.Info("==== cai-dark-launch " + Version + " 启动 ====");
            Log.Info("args: " + string.Join(" ", rawArgs));
            Log.Info(L.Describe());

            // 单实例：第二个启动器只会和第一个抢着管注入器，直接把用户送到已存在的那个。
            // 只对「真正的启动动作」上锁；--status / --self-test / --dry-run / --tray-probe
            // 是只读探针，允许并发（--tray-probe 只读状态 + 打开一次「设置 → 外观」，不管注入会话）。
            bool needsLock = !(o.Status || o.SelfTest || o.DryRun || o.Help || o.TrayProbe);
            LauncherSelf self = null;
            if (needsLock && !o.ForceNew)
            {
                self = new LauncherSelf();
                if (!self.TryAcquire())
                {
                    Log.Warn("已有另一个 cai-dark-launch 在运行 ⇒ 本次不做任何事，直接退出（单实例保护）");
                    try { Win.TryForeground(AppProcess.MainWindowHandle(L.AppProcName)); } catch { }
                    // 用户主动双击第二次时给一句解释（走控制台时能看见），避免「点了没反应」的错觉
                    Log.Info("（另一个启动器正在管理暗色注入，无需重复启动）");
                    return 0;
                }
            }

            try
            {
                if (o.Status) return DoStatus(L, o);
                if (o.SelfTest) return DoSelfTest(L, o);
                if (o.TrayProbe) return DoTrayProbe(L, o);
                return DoLaunch(L, o);
            }
            catch (Exception e)
            {
                Log.Error("未捕获异常：" + e);
                if (!o.Quiet) Win.ErrorBox(AppTitle, "启动器内部错误：" + e.Message + "\n\n日志：\n" + L.LauncherLog);
                return 2;
            }
            finally
            {
                if (self != null) self.Dispose();
            }
        }

        static void SafeConsole()
        {
            try { if (!Win.AttachOrAllocConsole()) { /* 没有控制台就只写日志 */ } } catch { }
        }

        // ---------------------------------------------------------------- self-test

        static int DoSelfTest(Layout L, Options o)
        {
            Console.WriteLine("== 环境自检 ==");
            Console.WriteLine("root        : " + L.Root);
            Console.WriteLine("launcher    : " + Path.Combine(L.ExeDir, "cai-dark-launch.exe"));
            Console.WriteLine("injector    : " + L.InjectorExe + (File.Exists(L.InjectorExe) ? "  [OK]" : "  [缺失]"));
            Console.WriteLine("script      : " + L.ScriptJs + (File.Exists(L.ScriptJs) ? "  [OK] " + new FileInfo(L.ScriptJs).Length + "B" : "  [缺失]"));
            Console.WriteLine("appExe      : " + L.AppExe + (File.Exists(L.AppExe) ? "  [OK]" : "  [缺失]"));
            Console.WriteLine("portFileDir : " + L.WebViewDir + (Directory.Exists(L.WebViewDir) ? "  [OK]" : "  [缺失]"));
            Console.WriteLine("appProcess  : " + AppProcess.Count(L.AppProcName, L.AppExe) + " 个在运行");
            Console.WriteLine("lockfile    : " + (AppProcess.IsLockFilePresent(L) ? "存在（应用在跑）" : "不存在"));
            Console.WriteLine("portFile    : " + (File.Exists(L.ActivePortFile) ? "存在 → " + string.Join(" | ", File.ReadAllLines(L.ActivePortFile)) : "不存在"));
            Console.WriteLine("envVar现在  : " + (Environment.GetEnvironmentVariable(EnvArgs.VarName) ?? "(未设置)"));
            Console.WriteLine("将注入env   : " + EnvArgs.Build(o.FixedPort, o.Port, false));
            bool ok = File.Exists(L.InjectorExe) && File.Exists(L.ScriptJs) && File.Exists(L.AppExe);
            Console.WriteLine(ok ? "\n结论：依赖齐全，可以启动。" : "\n结论：有依赖缺失（见上 [缺失]）。");
            return ok ? 0 : 1;
        }

        // ---------------------------------------------------------------- status

        static int DoStatus(Layout L, Options o)
        {
            InjectorRunner.Options io = new InjectorRunner.Options();
            io.Status = true;
            io.WaitMs = o.WaitMs;
            // 硬上限 8s：健康探针实测 224~358ms。给到 20s 只会让「端点卡住」这种
            // 情况把用户晾在那儿等（captain 2026-12-13 实测挂死 21 秒）。
            InjectorResult r = InjectorRunner.Run(L, io, 8000);
            if (r.TimedOut)
            {
                Console.WriteLine("injector 超时（" + r.ElapsedMs + "ms）→ " +
                    "注入复核超时，无法确认状态（**不是**注入失败）。可在日志里搜索「注入成功」确认：" + L.InjectorLog);
                return 8;
            }
            Console.WriteLine("injector exit=" + r.ExitCode + " → " + r.Explain());
            if (!string.IsNullOrEmpty(r.StdOut)) Console.WriteLine(r.StdOut.TrimEnd());
            if (!string.IsNullOrEmpty(r.StdErr)) Console.WriteLine("[err] " + r.StdErr.TrimEnd());
            // 原样透传注入器退出码（0/1/3/5/7/8 语义不同，压成 4 会把「探针故障」和
            // 「真的没注入」混成一件事）。
            return r.ExitCode;
        }

        // ---------------------------------------------------------------- tray-probe

        /// <summary>
        /// 无头验收探针：建托盘 → 打印状态 → 调「外观设置…」同款入口（页面的 openAppearance()）
        /// → 回读「视频暗色」分组已挂 → 截图 → 销毁托盘退出。
        /// 三条纪律：
        ///   · 绝不走 teardown 路径（不能动用户正在用的注入会话）；
        ///   · 不改模式与主题：只读状态，外加打开一次「设置 → 外观」（等同用户自己点了一下；
        ///     脚本没有 closeAppearance，所以面板会留着，不还原）；
        ///   · 全程不参与启动器单实例锁（只读探针）。
        /// 退出码：0 通过 / 1 注入器缺失 / 5 读不到页面状态 / 6 托盘建不起来 /
        ///         7 外观入口没生效 / 8 截图失败 / 9 异常
        /// </summary>
        static int DoTrayProbe(Layout L, Options o)
        {
            // 需要控制台才有意义（要打印 name=value 供人判读），没控制台就自己开一个
            SafeConsole();
            Log.Echo = true;

            Console.WriteLine("== tray-probe ==");
            Console.WriteLine("root      : " + L.Root);
            Console.WriteLine("injector  : " + L.InjectorExe + (File.Exists(L.InjectorExe) ? "  [OK]" : "  [缺失]"));
            Console.WriteLine("portFile  : " + L.ActivePortFile + (File.Exists(L.ActivePortFile) ? "  [OK]" : "  [缺失]"));
            Console.WriteLine("appProcess: " + AppProcess.Count(L.AppProcName, L.AppExe) + " 个在运行");
            if (!File.Exists(L.InjectorExe))
            {
                Console.WriteLine("结论：注入器缺失，无法读状态。");
                return 1;
            }

            int rc = 0;
            TrayHost tray = null;
            string dir = Path.Combine(L.Root, "evidence", "tray");

            try
            {
                // 1) 状态初值（只读）
                DarkState st = TrayApi.Read(L);
                Console.WriteLine("--- 状态初值 ---");
                Console.WriteLine("mode        = " + (st.Mode ?? "(未知)"));
                Console.WriteLine("appTheme    = " + (st.AppTheme ?? "(未知)"));
                Console.WriteLine("appearance  = " + (st.AppearanceMounted
                    ? "「视频暗色」分组已挂"
                    : "「视频暗色」分组未挂（外观面板没开，属正常）"));
                Console.WriteLine("reachable   = " + st.Reachable);
                if (st.Note != null) Console.WriteLine("note        = " + st.Note);
                if (!st.Reachable)
                {
                    Console.WriteLine("结论：读不到页面状态（注入没生效或应用没跑），无法做验收。");
                    return 5;
                }

                // 2) 建托盘（真建，含 STA 消息泵与 NotifyIcon）
                string note;
                tray = TrayHost.TryStart(L, null, out note);
                Console.WriteLine("--- 托盘 ---");
                Console.WriteLine("tray        = " + (tray != null ? "已创建" : "创建失败"));
                Console.WriteLine("note        = " + (note ?? ""));
                if (tray == null)
                {
                    Console.WriteLine("结论：托盘建不起来，验收无法代表用户路径。");
                    return 6;
                }
                tray.RefreshNow();
                Thread.Sleep(700);   // 给托盘重绘

                // 3) 「外观设置…」同款入口：受理 → 等页面渲染 → 回读分组
                DarkState r = TrayApi.OpenAppearance(L);
                bool ok = r.Reachable && r.OpenOk && r.AppearanceMounted;
                Console.WriteLine("--- 外观入口 ---");
                Console.WriteLine("open        = " + (r.OpenOk
                    ? "已定位到「视频暗色」分组"
                    : "未生效（" + (r.OpenNote ?? "无结论") + "）"));
                Console.WriteLine("mounted     = " + r.AppearanceMounted + "  mode=" + (r.Mode ?? "(未读到)"));
                if (!ok) rc = 7;

                // 4) 整幅证据（图标近景 + 右下角条 + 整屏），供人工判读位置与外观
                try
                {
                    string evNote;
                    System.Collections.Generic.List<string> pngs =
                        TrayEvidence.CaptureIconEvidence(dir, "course-ai 暗色", "final", true, out evNote);
                    Console.WriteLine("--- 截图 ---");
                    if (evNote != null) Console.WriteLine("locate      = " + evNote);
                    foreach (string png in pngs)
                        Console.WriteLine("png         = " + png + "  " +
                                          (File.Exists(png) ? new FileInfo(png).Length + "B" : "(未生成)"));
                    if (pngs.Count == 0) rc = 8;
                }
                catch (Exception se)
                {
                    Console.WriteLine("截图失败：" + se.GetType().Name + ": " + se.Message);
                    rc = 8;
                }
            }
            catch (Exception e)
            {
                Console.WriteLine("tray-probe 异常：" + e.GetType().Name + ": " + e.Message);
                Log.Error("tray-probe 异常：" + e);
                rc = 9;
            }
            finally
            {
                // 5) 销毁托盘（顺序：先读完状态，再拆 UI）
                if (tray != null)
                {
                    try { tray.Dispose(); Console.WriteLine("tray        = 已销毁"); }
                    catch (Exception e) { Console.WriteLine("托盘销毁异常：" + e.Message); }
                }
            }

            Console.WriteLine("结论：tray-probe " + (rc == 0 ? "通过（退出 0）" : "未通过（退出 " + rc + "）"));
            return rc;
        }

        // ---------------------------------------------------------------- launch

        static int DoLaunch(Layout L, Options o)
        {
            // 0) 前置依赖
            if (!File.Exists(L.AppExe))
            {
                Fail(L, o, "找不到应用：" + L.AppExe, 1);
                return 1;
            }
            if (!o.NoInject && !o.DryRun && !File.Exists(L.InjectorExe))
            {
                Fail(L, o, "找不到注入器：" + L.InjectorExe + "\n\n请确认 t3 产物已编译。", 1);
                return 1;
            }

            int running = AppProcess.Count(L.AppProcName, L.AppExe);
            bool lockFile = AppProcess.IsLockFilePresent(L);
            Log.Info("现状：进程 " + running + " 个，lockfile " + (lockFile ? "存在" : "不存在"));

            // --dry-run：只打印计划，绝不启动、绝不注入。必须放在「已在运行」分支之前 ——
            // 否则应用开着时 dry-run 会走 attach-only 分支，真的把脚本注进去了。
            if (o.DryRun)
            {
                string mineD = EnvArgs.Build(o.FixedPort, o.Port, false);
                string existingD = Environment.GetEnvironmentVariable(EnvArgs.VarName);
                string mergedD = EnvArgs.Merge(existingD, mineD);

                Console.WriteLine("== dry-run（不启动、不注入、不改任何文件）==");
                Console.WriteLine("exe        : " + L.AppExe);
                Console.WriteLine("workdir    : " + L.WorkDir);
                Console.WriteLine("现状       : 进程 " + running + " 个，lockfile " + (lockFile ? "存在" : "不存在"));
                Console.WriteLine("将走分支   : " + (running > 0 ? "已在运行 ⇒ 只起常驻注入器 attach（不 reload）"
                    : "未运行 ⇒ 启动 + 等端口 + 常驻注入器" + (o.Reload ? "（--reload：注册后刷一次页面）" : "（不 reload）")));
                Console.WriteLine("env 现值   : " + (existingD ?? "(未设置)"));
                Console.WriteLine("env 合并后 : " + mergedD);
                Console.WriteLine("portFile   : " + L.ActivePortFile);
                Console.WriteLine("将清理     : " + (running > 0 ? "(跳过：应用在跑，删端口文件会丢端点)" : L.ActivePortFile));
                Console.WriteLine("injector   : " + L.InjectorExe + (File.Exists(L.InjectorExe) ? " [OK]" : " [缺失]"));
                Console.WriteLine("script     : " + L.ScriptJs + (File.Exists(L.ScriptJs) ? " [OK]" : " [缺失]"));
                Console.WriteLine("将常驻     : " + LauncherSelf.InstanceMutexName + "（启动器单实例互斥体）");
                Console.WriteLine("复核预算   : " + o.VerifyTimeoutMs + "ms（单次 --status 探针硬上限 8000ms）");
                InjectorRunner.Options dry = MakeWatchOptions(o, o.Reload);
                Console.WriteLine("注入命令   : " + L.InjectorExe + " " +
                    string.Join(" ", InjectorRunner.BuildArgs(L, dry)));
                return 0;
            }

            // 1) 已经在跑：不再启动（会静默退出码 0），改为对现有实例补一层常驻注入
            if (running > 0)
            {
                Log.Info("应用已在运行 ⇒ 跳过启动，对现有实例补注入（不 reload，避免用户正看的页面被刷掉）");
                try { Win.TryForeground(AppProcess.MainWindowHandle(L.AppProcName)); } catch { }
                if (o.NoInject) { Log.Info("--no-inject，直接返回"); return 0; }

                // 先问一次 --status（只读探针，不参与单实例锁，watch 活着时也能随时调）：
                //   · 已注入 + 已有注入器常驻 ⇒ 接管那个注入器（建托盘、负责收尾），见下方
                //   · 已注入但没有常驻注入器 ⇒ 注入只活在当前 document 上，导航就没了 ⇒ 起 watch
                //   · 未注入 ⇒ 起 watch
                int st = ProbeStatus(L);
                // 只数「本部署目录」的注入器：另一份副本（安装目录 / 开发目录）的注入器不归我们管，
                // 也不能因为它在跑就误判"无需重复注入"（captain 2026-12-13 反馈的跨目录打架）
                int watchers = WatchInjector.CountOurs(InjectorRunner.ProcName, L.InjectorExe);
                int watchersAll = WatchInjector.CountByName(InjectorRunner.ProcName);
                if (watchersAll > watchers)
                    Log.Info("另有 " + (watchersAll - watchers) + " 个注入器属于别的部署副本（不计入本次判定）");
                if (st == 0 && watchers > 0)
                {
                    // 早期实现在这里直接 return 0，于是「应用+注入器都在跑、只是启动器不在」
                    // 这个最常见的重启状态双击后没有任何反应 —— 尤其没有托盘图标。
                    // 现在改为接管那个注入器：托盘照建，应用退出时照收尾。
                    int adoptPid = WatchInjector.FindOursPid(InjectorRunner.ProcName, L.InjectorExe);
                    Log.Info("--status=INJECTED 且本目录已有 " + watchers + " 个常驻注入器 ⇒ 接管它"
                             + (adoptPid > 0 ? "（pid=" + adoptPid + "）" : "（找不到 pid，退回新起）")
                             + "，不再重复注入");
                    if (adoptPid > 0) return AttachAndSupervise(L, o, false, adoptPid);
                    Log.Warn("找不到可接管的注入器 pid ⇒ 按「新起一个」继续（它会以 7 退让给已有实例）");
                }
                if (st == 8)
                    Log.Warn("--status 探针超时（应用在跑但端点没响应）；仍按「补注入」继续，" +
                             "常驻注入器若发现端点已被别的实例维持会以 7 退让");
                if (st == 0 && watchers == 0 && watchersAll > 0)
                {
                    // 暗色由**别的部署副本**维持着（本目录一个注入器都没有）。
                    // 这时新起的注入器只会以 7 退让，监督循环随即放手 —— 托盘建了又拆，闪一下。
                    // 本目录既不能接管它的生命周期，也不能可靠地 --teardown，所以不建托盘、直接退出。
                    Log.Warn("暗色已由别的部署副本的注入器维持（本目录 0 个、其他路径 " + watchersAll +
                             " 个）⇒ 本启动器不接管也不建托盘，直接退出。要接管请用那一份部署的启动器。");
                    return 0;
                }
                Log.Info("准备起常驻注入器（--status=" + st + "，现有注入器 " + watchers + " 个）");
                return AttachAndSupervise(L, o, o.Reload);
            }

            // 2) 上次异常退出留下的孤儿注入器：应用都没跑，它们只会碍事
            //    只清本目录的（别的部署副本的注入器归它们自己的启动器管）
            WatchInjector.KillOrphans(InjectorRunner.ProcName, L.InjectorExe);

            // 3) 清理残留端口文件（必须在拉起之前；应用没跑时才安全）
            if (!o.DryRun) AppProcess.CleanPortFileIfSafe(L);

            // 4) 组 env（追加合并，不覆盖已有）
            string mine = EnvArgs.Build(o.FixedPort, o.Port, false);
            string existing = Environment.GetEnvironmentVariable(EnvArgs.VarName);
            string merged = EnvArgs.Merge(existing, mine);
            string[] keys = new string[] { EnvArgs.VarName };
            string[] vals = new string[] { merged };

            // 5) 拉起
            AppProcess.LaunchResult lr = AppProcess.Start(L, keys, vals, false);
            if (lr.Error != null)
            {
                Fail(L, o, "启动 course-ai 失败：\n" + lr.Error, 2);
                return 2;
            }
            if (lr.AlreadyRunning)
            {
                // 竞态：我们检测时没在跑，spawn 时已经有别的实例了 ⇒ 应用自己静默退出（exit 0）
                Log.Warn("spawn 后进程数未增加 ⇒ 单实例接管。按「已运行」处理，改为 attach。");
                if (o.NoInject) return 0;
                return AttachAndSupervise(L, o, false);
            }

            // 6) 等端口文件（=0 模式的唯一发现途径）
            string contents;
            if (!AppProcess.WaitForPortFile(L, o.PortTimeoutMs, out contents))
            {
                if (AppProcess.Count(L.AppProcName, L.AppExe) == 0)
                {
                    Fail(L, o, "course-ai 启动后立即退出了，且没有产生 DevToolsActivePort。\n" +
                               "可能：另一个实例抢占了单实例锁，或应用启动即崩。", 3);
                    return 3;
                }
                Fail(L, o, "应用已启动但等不到 DevToolsActivePort（" + o.PortTimeoutMs + "ms）。\n\n" +
                           "排查：\n" +
                           "· env 是否真的传进去了（当前进程 env：" + EnvArgs.VarName + "）\n" +
                           "· 文件是否被占用：" + L.ActivePortFile + "\n" +
                           "· 完整诊断见日志：" + L.LauncherLog, 3);
                return 3;
            }
            Log.Info("端口就绪：" + contents.Replace("\n", " | "));

            if (o.NoInject)
            {
                Log.Info("--no-inject：已启动，跳过注入。");
                return 0;
            }

            // 7) 起常驻注入器（--watch）：注册 new-document 脚本 + 对现存 document 补注入。
            //    默认**不** reload —— captain 2026-12-13 隔离实验证明：三步走完
            //    （注册 identifier → evaluate 补注入 → status 全绿）主题就已生效，
            //    reload 只是「让脚本从文档起点执行」，代价是用户眼前白闪一次。不值得。
            //    确实要从文档起点执行的场合，显式加 --reload。
            return AttachAndSupervise(L, o, o.Reload);
        }

        /// <summary>起常驻注入器、等它报告就绪、用 --status 复核，然后进监督循环。</summary>
        static int AttachAndSupervise(Layout L, Options o, bool reload)
        {
            return AttachAndSupervise(L, o, reload, 0);
        }

        /// <summary>
        /// 同上，但 adoptPid>0 时**接管**那个已有的常驻注入器而不是新起一个。
        ///
        /// 为什么需要：应用在跑、注入器也在跑（上一代启动器被强杀留下的），而启动器不在。
        /// 旧代码在「--status=INJECTED 且本目录已有常驻注入器」处直接 return 0，
        /// 于是双击快捷方式什么都不发生 —— 没有托盘。接管后托盘和收尾都归本启动器。
        /// </summary>
        static int AttachAndSupervise(Layout L, Options o, bool reload, int adoptPid)
        {
            WatchInjector wi = new WatchInjector(L);
            InjectorRunner.Options wopt = MakeWatchOptions(o, reload);
            bool adopted = false;
            if (adoptPid > 0)
            {
                adopted = wi.Adopt(adoptPid);
                if (!adopted)
                {
                    Log.Warn("接管 pid=" + adoptPid + " 失败 ⇒ 改走「新起一个常驻注入器」");
                }
            }

            string note;
            if (adopted)
            {
                // --status=0 已经是「页面里有 window.__CAI_DARK__」的直接证据，
                // 就绪/复核两步是为「刚起的注入器」设计的，接管路径直接跳过。
                note = "接管已有注入器 pid=" + adoptPid + "（--status=INJECTED 已证实注入在位）";
                Log.Info("注入器就绪判定：" + note);
            }
            else
            {
                if (!wi.Start(wopt))
                {
                    Fail(L, o, "常驻注入器无法启动：" + L.InjectorExe, 4);
                    return 4;
                }

                int rc = wi.WaitReady(o.ReadyTimeoutMs, out note);
                Log.Info("注入器就绪判定：" + note);
                if (rc != 0)
                {
                    // 只把 ERROR 行列出来，完整输出指向日志（captain 反馈：别把整段输出塞进弹窗）
                    string errs = JoinErrors(wi.Errors);
                    wi.Stop();
                    Fail(L, o,
                        "暗色注入失败：" + note + "\n\n" +
                        (errs.Length > 0 ? "注入器报错：\n" + errs + "\n\n" : "") +
                        "完整日志：\n" + L.InjectorLog, 4);
                    return 4;
                }
            }

            bool unconfirmed = false;
            if (adopted || o.NoVerify)
            {
                Log.Info(adopted ? "接管路径：跳过 --status 复核（接管前 --status 已返回 0）"
                                 : "--no-verify：跳过 --status 复核");
            }
            else
            {
                string why;
                int v = wi.VerifyInjected(o.VerifyTimeoutMs, out why);
                if (v == 8)
                {
                    // 探针故障 ≠ 注入失败。**绝不能**在这里 Stop()——那正是 captain 复现的事故：
                    // 注入其实成功了，复核探针挂死，启动器把健康的常驻注入器杀掉还弹了个
                    // 「页面里查不到 window.__CAI_DARK__」。注入器还在跑，就让它继续维持。
                    Log.Warn(why);
                    Log.Warn("复核探针不可用，但常驻注入器仍在运行（pid=" + SafePid(wi.Proc) +
                             "）⇒ 按「未能确认」继续，不终止注入器。");
                    if (o.Strict)
                    {
                        wi.Stop();
                        Fail(L, o, why + "\n\n（--strict 模式下按失败处理；注入器已停止）\n" +
                                    "完整日志：\n" + L.InjectorLog, 8);
                        return 8;
                    }
                    unconfirmed = true;
                }
                else if (v != 0)
                {
                    string errs = JoinErrors(wi.Errors);
                    wi.Stop();
                    Fail(L, o,
                        why + "\n\n" +
                        (errs.Length > 0 ? "注入器报错：\n" + errs + "\n\n" : "") +
                        "完整日志：\n" + L.InjectorLog, v == 5 ? 4 : v);
                    return v == 5 ? 4 : v;
                }
            }

            if (unconfirmed)
            {
                Log.Warn("暗色注入器常驻中（pid=" + SafePid(wi.Proc) + "），但状态未能确认；" +
                         "进入监督：应用退出即收尾。请查看日志里的「注入成功」行确认效果。");
                // exit=8 的 UI 呈现：黄色警告 + 「要打开日志吗」。
                //   · 标题是「未确认」不是「失败」；绝不说「页面里查不到 __CAI_DARK__」（那句只对 exit=5 成立）。
                //   · 主按钮给动作（打开日志并定位关键词），次按钮「否」= 我知道了，继续用。
                if (!o.Quiet && !o.NoPopup)
                {
                    string tip =
                        "暗色注入器已在运行，但状态复核超时，暂时无法确认效果。\n" +
                        "\n" +
                        "这不等于注入失败 —— 复核探针没拿到结论而已，注入器仍在后台维持暗色。\n" +
                        "\n" +
                        "怎么确认：打开日志，搜索「注入成功」。\n" +
                        "  有这一行 ⇒ 暗色已生效。\n" +
                        "  没有这一行 ⇒ 才是真的没注进去。\n" +
                        "\n" +
                        "要现在打开日志吗？\n" +
                        "（点「是」打开日志；点「否」继续使用）\n" +
                        "\n" +
                        "日志：" + L.InjectorLog;
                    if (Win.UnconfirmedBox(AppTitle + " — 未确认", tip))
                        Win.OpenFile(L.InjectorLog);
                }
            }
            else
                Log.Info("暗色已生效（注入器常驻 pid=" + SafePid(wi.Proc) + "）。进入监督：应用退出即收尾。");
            if (o.NoSupervise)
            {
                Log.Info("--no-supervise：就绪后退出，注入器保留（pid=" + SafePid(wi.Proc) + "）");
                return 0;
            }

            // 托盘（t6）：建成在监督循环**旁边**的独立 STA 线程上，绝不替换/阻塞 Supervise 的轮询。
            // 构造失败只记 WARN 然后继续 —— 托盘坏了不能连累注入主链路。
            // 探针模式（--status/--self-test/--dry-run/--help/--no-supervise）已经在上面 return 掉了。
            TrayHost tray = null;
            if (!o.NoTray)
            {
                string trayNote;
                tray = TrayHost.TryStart(L, wi, out trayNote);
                if (tray == null) Log.Warn(trayNote);
                else Log.Info(trayNote);
            }
            else
            {
                Log.Info("--no-tray：不建系统托盘图标");
            }

            try
            {
                WatchInjector.SuperviseResult sr = wi.Supervise(o.PollMs, o.MaxRestarts, wopt);
                Log.Info("监督结束：" + sr.Note);
                if (sr.Code != 0)
                {
                    Fail(L, o, "暗色注入中断：" + sr.Note + "\n\n完整日志：\n" + L.InjectorLog, sr.Code);
                }
                return sr.Code;
            }
            finally
            {
                // 应用退出（或监督异常收场）时托盘一起消失，不留孤零零的图标
                if (tray != null)
                {
                    try { tray.Dispose(); Log.Info("托盘已销毁（随监督循环收尾）"); }
                    catch (Exception te) { Log.Warn("托盘销毁异常（已忽略）：" + te.Message); }
                }
            }
        }

        /// <summary>
        /// 只读探针：跑一次 `--status` 短进程，直接返回它的退出码。
        ///   · 0 = 页面里已有 window.__CAI_DARK__
        ///   · 5 = 连上了但页面内没有 __CAI_DARK__
        ///   · 1 = 端点连不上（端口/浏览器还没真起来）
        ///   · 3 = 没有 page target    · 4 = 脚本缺失    · 2 = 参数错误
        ///   · 7 = 端点被另一个注入器实例独占（说明注入正被它维持，等价于已注入）
        ///   · 8 = 探针超时（没拿到结论，**不等于**未注入）
        ///   · -1 = 注入器进程都没起来
        /// --status 不参与注入器的单实例锁，watch 活着时也能随时调，所以这是最干净的判据。
        /// 输出全部抑制，不污染启动器日志。
        /// </summary>
        static int ProbeStatus(Layout L)
        {
            InjectorRunner.Options io = new InjectorRunner.Options();
            io.Status = true;
            io.WaitMs = 6000;
            io.SuppressOutput = true;
            // 硬上限 8s：健康探针实测 305ms，超过 8s 就是探针本身出了问题，
            // 不能再让它拖到 20s 才被杀（captain 2026-12-13 实测挂死 21 秒）。
            InjectorResult r = InjectorRunner.Run(L, io, 8000);
            if (r.ExeError != null)
            {
                Log.Warn("--status 探针起不来：" + r.ExeError);
                return -1;
            }
            if (r.TimedOut)
            {
                // 超时 ≠ 未注入：这是探针故障。返回专用的 8，别让调用方把它当成 exit 1（连不上）。
                Log.Warn("--status 探针超时（" + r.ElapsedMs + "ms）⇒ 按探针故障处理，不是「未注入」");
                return 8;
            }
            return r.ExitCode;
        }

        static InjectorRunner.Options MakeWatchOptions(Options o, bool reload)
        {
            InjectorRunner.Options io = new InjectorRunner.Options();
            io.Watch = true;
            io.Reload = reload && !o.NoReload;
            io.WaitMs = o.WaitMs;
            io.PollMs = o.PollMs;
            return io;
        }

        static string JoinErrors(System.Collections.Generic.List<string> errs)
        {
            if (errs == null || errs.Count == 0) return "";
            StringBuilder sb = new StringBuilder();
            int n = 0;
            foreach (string s in errs)
            {
                if (n >= 5) { sb.Append("…(共 ").Append(errs.Count).Append(" 行 ERROR)"); break; }
                sb.Append(s).Append('\n');
                n++;
            }
            return sb.ToString().TrimEnd();
        }

        static int SafePid(Process p)
        {
            try { return p == null ? -1 : p.Id; } catch { return -1; }
        }

        static InjectorRunner.Options MakeOnceOptions(Options o)
        {
            InjectorRunner.Options io = new InjectorRunner.Options();
            io.WaitMs = o.WaitMs;
            io.Reload = false;   // --once 不能配 --reload（注入器 exit 2）
            return io;
        }

        static InjectorRunner.Options MakeAttachOptions(Options o)
        {
            InjectorRunner.Options io = new InjectorRunner.Options();
            io.AttachOnly = true;
            io.WaitMs = o.WaitMs;
            return io;
        }

        static string Truncate(string s, int n)
        {
            s = (s ?? "").Trim();
            return s.Length <= n ? s : s.Substring(0, n) + "…";
        }

        static void Fail(Layout L, Options o, string msg, int code)
        {
            Log.Error("失败[" + code + "]：" + msg.Replace("\n", " ⏎ "));
            if (o.Quiet) return;
            if (o.NoPopup) return;
            Win.ErrorBox(AppTitle, msg);
        }

        // ---------------------------------------------------------------- options

        sealed class Options
        {
            public string AppExe;
            public string Root;
            public string PortFile;   // --portfile：测试夹具用，把端点发现指到指定的端口文件
            public bool Console;
            public bool Quiet;
            public bool NoPopup;
            public bool DryRun;
            public bool Status;
            public bool SelfTest;
            public bool NoInject;
            public bool NoReload;
            public bool Reload;       // 显式要求「从文档起点执行」：默认关，开了会白闪一次
            public bool NoVerify;
            public bool Strict;       // 复核未确认（exit=8）也按失败处理并停掉注入器
            public bool NoSupervise;
            public bool NoTray;       // 不建系统托盘图标（对照/排障用）
            public bool TrayProbe;    // 无头验收：建托盘 + 调「外观设置…」入口并回读 + 截图 + 销毁
            public bool ForceNew;
            public bool VerboseStatus;
            public bool FixedPort;
            public int Port = 9333;
            public int WaitMs = 15000;
            public int PortTimeoutMs = 30000;
            public int ReadyTimeoutMs = 40000;
            public int VerifyTimeoutMs = 12000;
            public int PollMs = 1000;
            public int MaxRestarts = 3;
            public bool Help;

            public const string Usage =
@"cai-dark-launch — course-ai 暗色模式启动器

用法：
  cai-dark-launch.exe                 正常启动（静默，无控制台窗口；常驻监督注入器）
  cai-dark-launch.exe --console       带控制台输出（调试用）
  cai-dark-launch.exe --dry-run       只打印将要做什么，不启动不注入
  cai-dark-launch.exe --self-test     检查依赖与端口文件状态
  cai-dark-launch.exe --status        查询运行中实例的注入状态后退出

可选：
  --app <exe>            指定 course-ai.exe（默认 D:\apps\course-ai\course-ai.exe）
  --root <dir>           指定工作根目录（默认启动器上一级）
  --portfile <file>      把端点发现指到指定 DevToolsActivePort（测试夹具用）
  --no-inject            只启动，不注入（回滚/对照用）
  --reload               显式要求「脚本从文档起点执行」：注入后 Page.reload 一次
                         （默认不 reload：三次注入步骤做完主题就已生效，reload 只会白闪）
  --no-reload            兼容旧参数，等价于默认行为
  --no-verify            跳过 --status 复核（只信注入器自己日志里的「注入成功」）
  --strict               复核未确认（exit=8）也按失败处理，并停掉常驻注入器
                         （默认不这样：探针不可用不等于注入失败，注入器继续跑）
  --no-supervise         就绪后启动器退出，注入器留作孤儿常驻（手工调试）
  --no-tray              不建系统托盘图标（默认建：右下角月牙，右键：外观设置… / 刷新页面 /
                         打开 course-ai / 打开日志 / 完全退出）
  --tray-probe           无头验收托盘：读状态→建托盘→调「外观设置…」入口→回读分组→截图→退出
                          （不改模式与主题；但会打开一次「设置 → 外观」且不还原：脚本没有
                           closeAppearance，面板会留在屏幕上）
  --fixed-port [n]       用固定端口而非 0（手工调试；默认 9333）
  --port-timeout <ms>    等 DevToolsActivePort 上限（默认 30000）
  --ready-timeout <ms>   等注入器报告就绪上限（默认 40000）
  --verify-timeout <ms>  --status 复核总预算（默认 12000；单次探针硬上限 8s）
  --poll <ms>            注入器 watch 轮询间隔（默认 1000）
  --max-restarts <n>     注入器意外退出后的重启上限（默认 3）
  --status-verbose       成功后追加一次 --status 详情
  --quiet                不弹窗、不写 DEBUG
  --no-popup             失败只写日志，不弹窗
  --help                 本说明

退出码：0 成功 / 1 依赖缺失或复核时端点连不上 / 2 启动失败 / 3 端口超时或复核时无 target
        4 注入失败（页面内确实没有 __CAI_DARK__）/ 5 参数错误 / 6 注入器常驻进程异常
        8 复核超时（探针没拿到结论，**不等于**注入失败，日志里搜「注入成功」确认）
        仅 --tray-probe：0 通过 / 1 注入器缺失 / 5 读不到页面状态 / 6 托盘建不起来 /
        7 外观入口没生效 / 8 截图失败 / 9 异常";

            public static Options Parse(string[] a)
            {
                Options o = new Options();
                for (int i = 0; i < a.Length; i++)
                {
                    string s = a[i];
                    string next = (i + 1 < a.Length) ? a[i + 1] : null;
                    switch (s.ToLowerInvariant())
                    {
                        case "--app": o.AppExe = Need(s, next); i++; break;
                        case "--root": o.Root = Need(s, next); i++; break;
                        case "--portfile": o.PortFile = Need(s, next); i++; break;
                        case "--console": o.Console = true; break;
                        case "--quiet": o.Quiet = true; o.NoPopup = true; break;
                        case "--no-popup": o.NoPopup = true; break;
                        case "--dry-run": o.DryRun = true; break;
                        case "--status": o.Status = true; break;
                        case "--self-test": o.SelfTest = true; break;
                        case "--no-inject": o.NoInject = true; break;
                        case "--reload": o.Reload = true; break;
                        case "--no-reload": o.NoReload = true; o.Reload = false; break;
                        case "--no-verify": o.NoVerify = true; break;
                        case "--strict": o.Strict = true; break;
                        case "--no-supervise": o.NoSupervise = true; break;
                        case "--no-tray": o.NoTray = true; break;
                        case "--tray-probe": o.TrayProbe = true; break;
                        case "--force-new": o.ForceNew = true; break;
                        case "--status-verbose": o.VerboseStatus = true; break;
                        case "--fixed-port":
                            o.FixedPort = true;
                            if (next != null && !next.StartsWith("--")) { o.Port = Int(next, s); i++; }
                            break;
                        case "--wait": o.WaitMs = Int(Need(s, next), s); i++; break;
                        case "--port-timeout": o.PortTimeoutMs = Int(Need(s, next), s); i++; break;
                        case "--ready-timeout": o.ReadyTimeoutMs = Int(Need(s, next), s); i++; break;
                        case "--verify-timeout": o.VerifyTimeoutMs = Int(Need(s, next), s); i++; break;
                        case "--poll": o.PollMs = Int(Need(s, next), s); i++; break;
                        case "--max-restarts": o.MaxRestarts = Int(Need(s, next), s); i++; break;
                        case "--help": case "-h": case "/?": o.Help = true; break;
                        default:
                            if (s.StartsWith("--")) throw new ArgumentException("未知参数 " + s);
                            break;
                    }
                }
                return o;
            }

            static string Need(string flag, string v)
            {
                if (string.IsNullOrEmpty(v)) throw new ArgumentException(flag + " 需要一个值");
                return v;
            }

            static int Int(string v, string flag)
            {
                int n;
                if (!int.TryParse(v, out n) || n <= 0) throw new ArgumentException(flag + " 需要正整数，收到 " + v);
                return n;
            }
        }
    }
}
