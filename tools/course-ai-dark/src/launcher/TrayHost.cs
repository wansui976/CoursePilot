// cai-dark-launch - TrayHost.cs
// 系统托盘图标：一眼看到当前视频暗色模式，并提供「外观设置…」入口。
//
// v1.2.0（用户反馈「我不想要在这边选择，我要你把那些选择放进外观里」）：
//   托盘里不再放 纸感 / 反色 / 关闭 / 强制深色主题 这些选择项 —— 模式选择只在应用的
//   「设置 → 外观 → 视频暗色」里做（页面脚本 cai-dark.js 注入的分组）。
//   托盘保留：标题行（只读，显示当前模式）、外观设置…、刷新页面、打开 course-ai、
//   打开日志、完全退出。图标仍随模式变色。
//
// 四条硬约束（captain 2026-12-13 定稿）：
//   1. 托盘活在自己的 STA 线程里（Application.Run(new ApplicationContext())），
//      **绝不能**替换或阻塞 Program 的 Supervise() 轮询主循环。
//   2. 托盘任何异常都吞掉并记日志 —— 托盘坏了也不能影响注入主链路。
//   3. 探针模式（--status / --self-test / --dry-run / --help / --no-supervise）一律不建托盘。
//   4. 图标在运行时用 System.Drawing 画，不带 .ico 资源 —— 启动器要可搬迁。
//
// 状态读取：bin\cai-dark-inject.exe --eval "JSON.stringify(window.__CAI_DARK__.status())"，
// 取 mode / appTheme / appearance.mounted / appearance.open 几个字段。每次 eval 要起一个
// 进程（实测 300~700ms），
// 所以刷新只发生在「菜单 Opening / 动作完成后 / 托盘双击时」，不做高频轮询。
//
// 「完全退出」的顺序是硬要求：先停常驻注入器（--watch 持锁时 --teardown 会 exit=7），
// 再派发 --teardown。而且 teardown 必须**异步派发**：启动器要马上 Environment.Exit(0)，
// 否则主线程的监督循环会在这一秒里把刚停掉的注入器又重启起来（→ 孤儿进程）。
//
// 目标框架 .NET Framework 4.x / C# 5（不用 string interpolation、不用 ?.）。

using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.IO;
using System.Text.RegularExpressions;
using System.Threading;
using System.Windows.Forms;

namespace CaiDark.Launcher
{
    /// <summary>页面内 __CAI_DARK__ 的状态快照（只关心 mode / appTheme / 外观分组）。</summary>
    internal sealed class DarkState
    {
        public string Mode = null;          // paper / invert / off；null = 没读到
        public string AppTheme = null;      // 应用当前实际主题：dark / light
        public bool AppearanceMounted = false;   // 「设置 → 外观」里的「视频暗色」分组此刻是否挂着
        public bool OpenQueued = false;     // openAppearance() 受理回执
        public string OpenWhy = null;       // 没受理的原因（页面给的确定值：no-script / old-script）
        public bool OpenOk = false;         // 最近一次 openAppearance() 已定位到分组
        public bool OpenPending = false;    // 最近一次 openAppearance() 还在等页面渲染
        public string OpenNote = null;      // openAppearance() 失败原因（timeout / no-settings-entry / group-not-mounted）
        public bool Reachable = false;
        public string Note = null;          // 失败原因（人话，给 tooltip 用）
        public int LastExit = 0;

        public string ModeText()
        {
            if (Mode == "paper") return "纸感暗色";
            if (Mode == "invert") return "反色";
            if (Mode == "off") return "关闭";
            return "未知";
        }
    }

    /// <summary>
    /// 与注入器 --eval 的那一层薄封装。托盘和 --tray-probe 都用它，保证两边判据一致。
    /// </summary>
    internal static class TrayApi
    {
        public const string StatusExpr = "JSON.stringify(window.__CAI_DARK__.status())";

        static readonly Regex ReMode = new Regex("\"mode\"\\s*:\\s*\"([^\"]+)\"", RegexOptions.Compiled);
        static readonly Regex ReAppTheme = new Regex("\"appTheme\"\\s*:\\s*\"([^\"]+)\"", RegexOptions.Compiled);
        static readonly Regex ReMounted = new Regex("\"mounted\"\\s*:\\s*(true|false)", RegexOptions.Compiled);
        static readonly Regex ReQueued = new Regex("\"queued\"\\s*:\\s*(true|false)", RegexOptions.Compiled);
        static readonly Regex ReWhy = new Regex("\"why\"\\s*:\\s*\"([^\"]+)\"", RegexOptions.Compiled);
        static readonly Regex ReOpen = new Regex(
            "\"open\"\\s*:\\s*\\{\\s*\"ok\"\\s*:\\s*(true|false|null)\\s*,\\s*\"note\"\\s*:\\s*(null|\"[^\"]*\")",
            RegexOptions.Compiled);

        public static DarkState Read(Layout L) { return Eval(L, StatusExpr); }

        /// <summary>
        /// 「外观设置…」：让页面自己打开「设置 → 外观」并滚到「视频暗色」分组
        /// （走应用的点击路径，不碰它的 store）。openAppearance() 是异步的（要等 React 渲染），
        /// 所以这里 = 拿受理回执 → 最多等 3.2s → 回读 status().appearance.open。
        /// v1.2.0 起托盘不再有模式 / 强制主题菜单项，原来的 TrayApi.SetMode / SetForceTheme 已删。
        /// </summary>
        public static DarkState OpenAppearance(Layout L)
        {
            // 旧脚本没有 openAppearance ⇒ 这句会抛 TypeError ⇒ 注入器 exit=6 且没有 JSON。
            // 先 typeof 探一下，老脚本/已卸载也能拿到一句确定的原因，而不是「脚本执行抛异常」。
            DarkState st = Eval(L,
                "(function(){var d=window.__CAI_DARK__;" +
                "if(!d)return JSON.stringify({queued:false,why:'no-script'});" +
                "if(typeof d.openAppearance!=='function')return JSON.stringify({queued:false,why:'old-script'});" +
                "return JSON.stringify(d.openAppearance());})()");
            if (!st.OpenQueued)
            {
                // 没受理：why 是页面给的确定原因；没有 why = 端点不通 / eval 失败
                if (st.OpenWhy == "no-script")
                    st.Note = "页面里没有暗色脚本（未注入或已卸载）。重启 course-ai 可恢复。";
                else if (st.OpenWhy == "old-script")
                    st.Note = "页面脚本版本过旧（没有 openAppearance）。刷新页面或重启 course-ai 后再试。";
                else if (st.LastExit == 6)
                    st.Note = "页面没有响应（注入脚本未注入或已卸载）。刷新页面或重启 course-ai 后再试。";
                else if (st.LastExit == 0)
                    st.Note = "页面脚本版本过旧（没有 openAppearance），重启 course-ai 后再试";
                st.Reachable = false;
                st.OpenQueued = false;
                return st;
            }
            for (int i = 0; i < 8; i++)
            {
                Thread.Sleep(400);
                DarkState now = Read(L);
                if (!now.Reachable) continue;        // 这一轮没读到：再等一轮
                st = now;
                if (now.OpenOk || !now.OpenPending) break;
            }
            return st;
        }

        /// <summary>--reload-page：只触发一次页面 reload（脚本由常驻注入器重新注册）。</summary>
        public static bool ReloadPage(Layout L, out string why)
        {
            why = null;
            InjectorRunner.Options io = new InjectorRunner.Options();
            io.ReloadPage = true;
            io.WaitMs = 8000;
            io.Quiet = true;
            io.SuppressOutput = true;
            InjectorResult r = InjectorRunner.Run(L, io, 10000);
            if (r.TimedOut) { why = "--reload-page 超时（" + r.ElapsedMs + "ms）"; return false; }
            if (r.ExeError != null) { why = r.ExeError; return false; }
            if (r.ExitCode != 0) { why = "--reload-page " + r.Explain(); return false; }
            return true;
        }

        // 注意：这里没有「同步等 --teardown」的封装，而且**不能加**。完全退出必须异步派发
        // --teardown 后立即 Environment.Exit（见 TrayHost.OnQuit 的注释），同步等会让监督循环
        // 在这一秒里把刚停掉的注入器重启成孤儿进程。

        static DarkState Eval(Layout L, string expr)
        {
            DarkState st = new DarkState();
            InjectorRunner.Options io = new InjectorRunner.Options();
            io.EvalExpr = expr;
            io.WaitMs = 8000;
            io.Quiet = true;          // 少一行 INFO：stdout 里剩下的就是那一行 JSON
            io.SuppressOutput = true;
            InjectorResult r = InjectorRunner.Run(L, io, 10000);
            st.LastExit = r.ExitCode;
            if (r.TimedOut) { st.Note = "eval 超时（" + r.ElapsedMs + "ms），端点可能卡住"; return st; }
            if (r.ExeError != null) { st.Note = "注入器起不来：" + r.ExeError; return st; }
            if (r.ExitCode != 0) { st.Note = "eval 失败（exit=" + r.ExitCode + "）：" + r.Explain(); return st; }

            string json = FindJson(r.StdOut);
            if (json == null) { st.Note = "eval 退出 0 但没有返回 JSON"; return st; }
            Match m = ReMode.Match(json);
            if (m.Success) st.Mode = m.Groups[1].Value;
            Match w = ReWhy.Match(json);
            if (w.Success) st.OpenWhy = w.Groups[1].Value;
            Match at = ReAppTheme.Match(json);
            if (at.Success) st.AppTheme = at.Groups[1].Value;
            Match mo = ReMounted.Match(json);
            if (mo.Success) st.AppearanceMounted = (mo.Groups[1].Value == "true");
            Match q = ReQueued.Match(json);
            if (q.Success) st.OpenQueued = (q.Groups[1].Value == "true");
            Match op = ReOpen.Match(json);
            if (op.Success)
            {
                st.OpenOk = (op.Groups[1].Value == "true");
                st.OpenPending = (op.Groups[1].Value == "null");
                if (op.Groups[2].Value != "null") st.OpenNote = op.Groups[2].Value.Trim('"');
            }
            st.Reachable = (st.Mode != null);
            if (!st.Reachable) st.Note = "返回里没有 mode 字段";
            return st;
        }

        /// <summary>stdout 里混着注入器自己的日志行（UTF-8 管道），取最后一个以 { 开头的行。</summary>
        static string FindJson(string stdout)
        {
            if (string.IsNullOrEmpty(stdout)) return null;
            string[] lines = stdout.Replace("\r\n", "\n").Replace('\r', '\n').Split('\n');
            for (int i = lines.Length - 1; i >= 0; i--)
            {
                string s = lines[i].Trim();
                if (s.Length > 1 && s[0] == '{' && s[s.Length - 1] == '}') return s;
            }
            return null;
        }
    }

    /// <summary>
    /// 托盘本体。构造/启动全部走 TryStart：抛异常只记日志、返回 null，
    /// 绝不把异常甩回 Program（否则托盘故障会连带注入链路一起失败）。
    /// </summary>
    internal sealed class TrayHost : IDisposable
    {
        // 图标颜色：在深色任务栏和浅色任务栏上都够亮
        static readonly Color ColPaper = Color.FromArgb(255, 233, 186, 96);
        static readonly Color ColInvert = Color.FromArgb(255, 122, 178, 255);
        static readonly Color ColOff = Color.FromArgb(255, 148, 152, 158);

        readonly Layout _L;
        readonly WatchInjector _wi;

        ManualResetEvent _ready;
        Thread _thread;
        volatile int _pumpThreadId;
        Control _marshal;
        Exception _startError;

        NotifyIcon _icon;
        ContextMenuStrip _menu;
        ToolStripMenuItem _miHeader, _miAppearance, _miReload, _miOpen, _miLog, _miQuit;

        readonly DarkState _st = new DarkState();
        long _lastReadTicks;
        volatile bool _busy;
        volatile bool _disposed;

        TrayHost(Layout L, WatchInjector wi) { _L = L; _wi = wi; }

        // ------------------------------------------------------------------ 生命周期

        /// <summary>
        /// 建托盘。失败返回 null 并给出人话原因（调用方只写日志，不弹窗、不中断注入）。
        /// </summary>
        public static TrayHost TryStart(Layout L, WatchInjector wi, out string note)
        {
            note = null;
            TrayHost t = new TrayHost(L, wi);
            try
            {
                t.Start();
                note = "托盘已就绪（thread=" + t._pumpThreadId + "）";
                return t;
            }
            catch (Exception e)
            {
                // 这里不写日志：调用方拿到 note 后自己写（否则失败原因会打两遍，实测 TrayHost.TryStart
                // + AttachAndSupervise 各写一次，日志里同一行出现两次）。
                note = "托盘启动失败（已忽略，注入主链路不受影响）：" + e.GetType().Name + ": " + e.Message;
                try { t.Dispose(); } catch { }
                return null;
            }
        }

        void Start()
        {
            _ready = new ManualResetEvent(false);
            _thread = new Thread(PumpThread);
            _thread.IsBackground = true;
            _thread.SetApartmentState(ApartmentState.STA);
            _thread.Name = "cai-dark-tray";
            _thread.Start();
            if (!_ready.WaitOne(8000)) throw new Exception("托盘线程 8s 内没有就绪");
            if (_startError != null) throw _startError;
        }

        /// <summary>STA 线程主体：建隐藏 marshal 控件 → 建菜单/图标 → 跑消息泵。</summary>
        void PumpThread()
        {
            _pumpThreadId = Thread.CurrentThread.ManagedThreadId;
            try
            {
                // 隐藏控件只为拿一个 Invoke 目标（IsHandleCreated 但没有窗口显示）
                _marshal = new Control();
                IntPtr h = _marshal.Handle;
                if (h == IntPtr.Zero) throw new Exception("marshal 控件句柄创建失败");

                BuildMenu();
                BuildIcon();
                // 先把真实状态读一次再显示：否则第一眼是「未知」的空心环 + tooltip 省略号，
                // 用户会以为托盘坏了。读失败也没关系 —— ApplyVisual 会把菜单置灰并写原因。
                try { RefreshState(true); }
                catch (Exception e0) { Log.Warn("托盘：首次读状态异常（已忽略，图标留未知态）：" + e0.Message); }
                _icon.Visible = true;
                Log.Info("托盘：NotifyIcon 已显示（thread=" + _pumpThreadId + "）");
                _ready.Set();
                Application.Run(new ApplicationContext());
                Log.Info("托盘：消息泵已退出（thread=" + _pumpThreadId + "）");
            }
            catch (Exception e)
            {
                _startError = e;
                Log.Warn("托盘：线程内异常（已吞掉，注入主链路不受影响）：" + e.GetType().Name + ": " + e.Message);
                try { _ready.Set(); } catch { }
            }
        }

        public void Dispose()
        {
            if (_disposed) return;
            _disposed = true;
            try
            {
                if (Thread.CurrentThread.ManagedThreadId == _pumpThreadId)
                {
                    TearDownOnPump();     // 已经在泵线程上，直接做，别 Invoke 自己（会死锁）
                }
                else if (_marshal != null && _marshal.IsHandleCreated)
                {
                    try { _marshal.Invoke((MethodInvoker)delegate() { TearDownOnPump(); }); }
                    catch (Exception e) { Log.Warn("托盘：Invoke 销毁失败（改在本线程直接销毁）：" + e.Message); TearDownOnPump(); }
                }
                else
                {
                    TearDownOnPump();     // 泵根本没跑起来
                }
            }
            catch (Exception e) { Log.Warn("托盘：销毁时异常（已忽略）：" + e.Message); }

            try { if (_thread != null && _thread.IsAlive) _thread.Join(3000); } catch { }
        }

        void TearDownOnPump()
        {
            try { if (_icon != null) { _icon.Visible = false; _icon.Dispose(); _icon = null; } } catch { }
            try { if (_menu != null) { _menu.Dispose(); _menu = null; } } catch { }
            try { Application.ExitThread(); } catch { }
        }

        /// <summary>外部（--tray-probe）主动刷一次菜单/图标，走泵线程，不等返回值。</summary>
        public void RefreshNow()
        {
            try
            {
                if (_disposed) return;
                if (_marshal != null && _marshal.IsHandleCreated)
                    _marshal.Invoke((MethodInvoker)delegate() { RefreshState(true); });
            }
            catch (Exception e) { Log.Warn("托盘：RefreshNow 异常（已忽略）：" + e.Message); }
        }

        // ------------------------------------------------------------------ 菜单

        void BuildMenu()
        {
            _menu = new ContextMenuStrip();
            // v1.2.0：菜单里不再有勾选项（模式选择搬进了应用的「设置 → 外观」），
            // 所以不留图标槽 —— 留着就是一条空白的竖带。
            _menu.ShowImageMargin = false;

            // 1) 只读标题行：当前模式只在这里和图标上「看」
            _miHeader = new ToolStripMenuItem("暗色模式：…");
            _miHeader.Enabled = false;
            _menu.Items.Add(_miHeader);

            // 2) 外观设置 —— 模式选择的唯一入口（应用的「设置 → 外观 → 视频暗色」）
            _miAppearance = new ToolStripMenuItem("外观设置…");
            _miAppearance.Click += delegate(object s, EventArgs e) { OnOpenAppearance(); };
            _menu.Items.Add(_miAppearance);

            _menu.Items.Add(new ToolStripSeparator());

            // 3) 刷新页面
            _miReload = new ToolStripMenuItem("刷新页面");
            _miReload.Click += delegate(object s, EventArgs e) { OnReload(); };
            _menu.Items.Add(_miReload);

            // 4) 打开 course-ai
            _miOpen = new ToolStripMenuItem("打开 course-ai");
            _miOpen.Click += delegate(object s, EventArgs e) { OnOpenApp(); };
            _menu.Items.Add(_miOpen);

            // 5) 打开日志
            _miLog = new ToolStripMenuItem("打开日志");
            _miLog.Click += delegate(object s, EventArgs e) { OnOpenLog(); };
            _menu.Items.Add(_miLog);

            _menu.Items.Add(new ToolStripSeparator());

            // 6) 完全退出
            _miQuit = new ToolStripMenuItem("完全退出（卸载暗色）");
            _miQuit.Click += delegate(object s, EventArgs e) { OnQuit(); };
            _menu.Items.Add(_miQuit);

            _menu.Opening += delegate(object s, System.ComponentModel.CancelEventArgs e) { OnOpening(); };

            _icon = new NotifyIcon();
            _icon.ContextMenuStrip = _menu;
            _icon.Text = "course-ai 暗色 · …";
            _icon.DoubleClick += delegate(object s, EventArgs e) { OnDoubleClick(); };
        }

        void BuildIcon() { _icon.Icon = IconFor(_st.Mode); }

        // ------------------------------------------------------------------ 状态

        /// <summary>读一次状态；菜单 Opening 时用缓存（1500ms 内不重复起进程）。</summary>
        void RefreshState(bool force)
        {
            long now = DateTime.Now.Ticks;
            if (!force && _st.Reachable && (now - _lastReadTicks) < 1500L * 10000L) return;

            DarkState st;
            try { st = TrayApi.Read(_L); }
            catch (Exception e)
            {
                st = new DarkState();
                st.Note = "读取状态异常：" + e.Message;
            }
            ApplyState(st);
            _lastReadTicks = DateTime.Now.Ticks;
        }

        void ApplyState(DarkState st)
        {
            try
            {
                _st.Mode = st.Mode;
                _st.AppTheme = st.AppTheme;
                _st.AppearanceMounted = st.AppearanceMounted;
                _st.OpenOk = st.OpenOk;
                _st.OpenPending = st.OpenPending;
                _st.OpenNote = st.OpenNote;
                _st.Reachable = st.Reachable;
                _st.Note = st.Note;
                ApplyVisual();
            }
            catch (Exception e) { Log.Warn("托盘：ApplyState 异常（已忽略）：" + e.Message); }
        }

        /// <summary>把状态投影到菜单/图标/tooltip。全部在泵线程上跑。</summary>
        void ApplyVisual()
        {
            if (_disposed || _icon == null) return;

            string cur = _st.Mode;
            if (_st.Reachable)
            {
                _miHeader.Text = "暗色模式：" + Mark("纸感", cur == "paper") + " / " +
                                 Mark("反色", cur == "invert") + " / " + Mark("关闭", cur == "off");
                SetEnabled(_miAppearance, true); SetEnabled(_miReload, true);
                _icon.Text = Clip("course-ai 暗色 · " + _st.ModeText());
            }
            else
            {
                _miHeader.Text = "暗色模式：不可用（" + Short(_st.Note) + "）";
                SetEnabled(_miAppearance, false); SetEnabled(_miReload, false);
                _icon.Text = Clip("course-ai 暗色 · 不可用：" + Short(_st.Note));
            }
            SetEnabled(_miQuit, true);
            SetEnabled(_miOpen, true);
            SetEnabled(_miLog, true);

            // 图标按模式静态缓存（最多 4 个），不每次重画、也不 Dispose：
            // NotifyIcon 还引用着的 Icon 被释放会让托盘图标消失。
            _icon.Icon = IconFor(cur);
        }

        static void SetEnabled(ToolStripMenuItem mi, bool on) { if (mi != null) mi.Enabled = on; }

        static string Mark(string text, bool on) { return on ? ("● " + text) : text; }

        /// <summary>NotifyIcon.Text 上限 63 字符（.NET 抛异常），超了会直接炸托盘。</summary>
        static string Clip(string s)
        {
            if (s == null) return "";
            return s.Length <= 62 ? s : s.Substring(0, 61) + "…";
        }

        static string Short(string s)
        {
            s = (s ?? "").Trim().Replace("\r", " ").Replace("\n", " ");
            if (s.Length == 0) return "未知原因";
            return s.Length <= 28 ? s : s.Substring(0, 28) + "…";
        }

        /// <summary>openAppearance() 的失败原因翻成人话（气泡用）。</summary>
        static string OpenNoteText(string note)
        {
            if (note == "timeout") return "等了 3 秒外观面板还没出来。试试「刷新页面」后再点一次。";
            if (note == "no-settings-entry") return "找不到侧栏的「设置」入口（当前视图可能没有）。请手动打开：设置 → 外观。";
            if (note == "group-not-mounted") return "外观面板已打开，但「视频暗色」分组没挂上。试试「刷新页面」。";
            if (note == "pending") return "页面还没处理完，稍等再看「设置 → 外观」。";
            if (note == "not-installed") return "页面里的暗色脚本已经卸载。重启 course-ai 可恢复。";
            return "页面没有响应（注入脚本版本过旧？重启 course-ai 后再试）。";
        }

        // ------------------------------------------------------------------ 动作

        void OnOpening()
        {
            try { RefreshState(false); }
            catch (Exception e) { Log.Warn("托盘：Opening 刷新异常（已忽略）：" + e.Message); }
        }

        void OnDoubleClick()
        {
            try
            {
                RefreshState(true);   // 双击时刷一次（captain 指定的三个刷新时机之一）
                Win.TryForeground(AppProcess.MainWindowHandle(_L.AppProcName));
            }
            catch (Exception e) { Log.Warn("托盘：双击处理异常（已忽略）：" + e.Message); }
        }

        void OnOpenAppearance()
        {
            DoAction("外观设置", delegate()
            {
                DarkState st = TrayApi.OpenAppearance(_L);
                // 入口生效 ⇒ 把窗口提到前台（用户是从托盘点进来的，窗口可能被挡住）
                if (st.OpenOk)
                {
                    try { Win.TryForeground(AppProcess.MainWindowHandle(_L.AppProcName)); }
                    catch (Exception e) { Log.Warn("托盘：提前台异常（已忽略）：" + e.Message); }
                }
                return st;
            }, true);
        }

        void OnReload()
        {
            DoAction("刷新页面", delegate()
            {
                string why;
                if (!TrayApi.ReloadPage(_L, out why))
                {
                    DarkState bad = new DarkState();
                    bad.Reachable = false;
                    bad.Note = why;
                    return bad;
                }
                return new DarkState();   // 空 = 成功，稍后再读一次真状态
            });
        }

        void OnOpenApp()
        {
            try
            {
                IntPtr h = AppProcess.MainWindowHandle(_L.AppProcName);
                if (h == IntPtr.Zero)
                {
                    Log.Warn("托盘：没找到 course-ai 主窗口（应用没在跑？）");
                    Balloon("找不到 course-ai 窗口", "应用可能已经退出。重新双击桌面图标启动。");
                    return;
                }
                Win.TryForeground(h);
                Log.Info("托盘：已把 course-ai 窗口提到前台");
            }
            catch (Exception e) { Log.Warn("托盘：打开应用异常（已忽略）：" + e.Message); }
        }

        void OnOpenLog()
        {
            try
            {
                // 用 Win.OpenTextFile 而不是 Win.OpenFile：这台机器上 .log 关联到 AppX，
                // ShellExecute 会弹「你要如何打开这个文件？」而不是打开日志（实测）。
                if (!Win.OpenTextFile(_L.LauncherLog))
                {
                    Log.Warn("托盘：打开日志失败（文件不存在？）：" + _L.LauncherLog);
                    Balloon("打不开日志", "日志文件还没生成：" + _L.LauncherLog);
                }
                else Log.Info("托盘：已用记事本打开日志：" + _L.LauncherLog);
            }
            catch (Exception e) { Log.Warn("托盘：打开日志异常（已忽略）：" + e.Message); }
        }

        void OnQuit()
        {
            if (_busy) { Log.Warn("托盘：还有动作在路上，忽略退出请求"); return; }
            _busy = true;
            try
            {
                Log.Info("托盘：完全退出（卸载暗色）—— 先停常驻注入器，再派发 --teardown");
                // 先置退出标志，再 Stop()：否则监督循环把 Stop() 当成「意外退出」重启一个，
                // 启动器退出后那个重启出来的注入器就成了孤儿（实测过 pid=24332）。
                try { if (_wi != null) _wi.RequestQuit(); }
                catch (Exception e) { Log.Warn("托盘：置退出标志异常（继续）：" + e.Message); }
                try { if (_wi != null) _wi.Stop(); }
                catch (Exception e) { Log.Warn("托盘：停止常驻注入器异常（继续）：" + e.Message); }

                // 顺序硬要求：--watch 持锁时 --teardown 会 exit=7，所以上面先 Stop。
                // 这里必须**异步派发**，不能同步等：主线程的监督循环会在这一秒里
                // 把刚停掉的注入器重启起来，那就变成「卸载了但暗色还在」+ 孤儿进程。
                bool dispatched = false;
                try
                {
                    InjectorRunner.Options io = new InjectorRunner.Options();
                    io.Teardown = true;
                    io.WaitMs = 12000;
                    io.Quiet = true;
                    string[] args = InjectorRunner.BuildArgs(_L, io);
                    ProcessStartInfo psi = new ProcessStartInfo(_L.InjectorExe, InjectorRunner.JoinArgs(args));
                    psi.WorkingDirectory = _L.ExeDir;
                    psi.UseShellExecute = false;
                    psi.CreateNoWindow = true;
                    Process p = Process.Start(psi);
                    dispatched = true;
                    Log.Info("托盘：--teardown 已异步派发（pid=" + (p == null ? -1 : p.Id) +
                             "），启动器立即退出；撤销由该进程完成");
                }
                catch (Exception e)
                {
                    Log.Warn("托盘：--teardown 派发失败：" + e.Message +
                             "（暗色只活在 course-ai 进程内存里，重启应用即恢复亮色）");
                }

                Dispose();
                Log.Info("托盘：启动器退出 0" + (dispatched ? "（teardown 进程继续跑完）" : ""));
            }
            catch (Exception e) { Log.Error("托盘：退出流程异常：" + e); }
            try { Environment.Exit(0); } catch { }
        }

        /// <summary>
        /// 统一的动作执行器：工作丢到线程池（绝不阻塞消息泵），
        /// 完成后回泵线程刷新菜单；失败按 captain 的口径置灰 + tooltip，不弹模态框。
        /// </summary>
        void DoAction(string label, Func<DarkState> work)
        {
            DoAction(label, work, false);
        }

        /// <param name="openCheck">true = 「外观设置」动作：受理之后还要回读 openAppearance() 在页面里的结果。</param>
        void DoAction(string label, Func<DarkState> work, bool openCheck)
        {
            if (_disposed) return;
            if (_busy) { Log.Warn("托盘：" + label + " 上一个动作还没完成，忽略本次"); return; }
            _busy = true;
            ThreadPool.QueueUserWorkItem(delegate(object s)
            {
                DarkState st = null;
                string err = null;
                try { st = work(); }
                catch (Exception e) { err = e.GetType().Name + ": " + e.Message; }
                finally { _busy = false; }

                try
                {
                    if (st == null) st = new DarkState();
                    if (err != null) { st.Reachable = false; st.Note = err; }
                    bool ok = (st.Reachable || (st.Note == null && st.Mode == null && err == null));
                    Log.Info("托盘：" + label + " → " + (ok ? "OK" : "失败（" + Short(st.Note) + "）"));

                    if (_marshal == null || !_marshal.IsHandleCreated || _disposed) return;
                    _marshal.BeginInvoke((MethodInvoker)delegate()
                    {
                        try
                        {
                            if (!st.Reachable && st.Note != null)
                            {
                                ApplyState(st);              // 置灰 + tooltip 写明原因
                            }
                            else
                            {
                                RefreshState(true);         // 动作后回读一次真状态
                                if (!_st.Reachable)
                                    Balloon("暗色指令没生效", _st.Note ?? "未知原因");
                                else if (openCheck && !_st.OpenOk)
                                    Balloon("没能打开「设置 → 外观」", OpenNoteText(_st.OpenNote));
                            }
                        }
                        catch (Exception e2) { Log.Warn("托盘：刷新界面异常（已忽略）：" + e2.Message); }
                    });
                }
                catch (Exception e3) { Log.Warn("托盘：动作收尾异常（已忽略）：" + e3.Message); }
            });
        }

        void Balloon(string title, string text)
        {
            try
            {
                if (_icon == null) return;
                _icon.BalloonTipTitle = Clip(title);
                _icon.BalloonTipText = Clip(text);
                _icon.BalloonTipIcon = ToolTipIcon.Warning;
                _icon.ShowBalloonTip(4000);
            }
            catch { }
        }

        // ------------------------------------------------------------------ 图标绘制

        /// <summary>按模式取图标；同一模式只画一次，之后复用（句柄随进程存活，不 DestroyIcon）。</summary>
        public static Icon IconFor(string mode)
        {
            string key = mode ?? "";
            Icon cached;
            if (_iconCache.TryGetValue(key, out cached)) return cached;
            Icon made = DrawIcon(mode);
            _iconCache[key] = made;
            return made;
        }

        static readonly Dictionary<string, Icon> _iconCache = new Dictionary<string, Icon>();

        /// <summary>
        /// 运行时画 16×16 图标：paper/invert = 实心月牙，off = 空心环，未知 = 空心环（灰）。
        /// 不新增 .ico 资源，启动器才能整目录搬迁。
        /// </summary>
        static Icon DrawIcon(string mode)
        {
            int s = 16;
            Bitmap bmp = new Bitmap(s, s);
            try
            {
                using (Graphics g = Graphics.FromImage(bmp))
                {
                    g.SmoothingMode = SmoothingMode.AntiAlias;
                    g.Clear(Color.Transparent);

                    Color c = (mode == "paper") ? ColPaper : (mode == "invert" ? ColInvert : ColOff);

                    if (mode == "paper" || mode == "invert")
                    {
                        using (Brush b = new SolidBrush(c))
                            g.FillEllipse(b, 1.0f, 1.0f, 13.4f, 13.4f);
                        // 挖出月牙：SourceCopy + 全透明画刷，把右上角那块抹掉
                        g.CompositingMode = CompositingMode.SourceCopy;
                        using (Brush hole = new SolidBrush(Color.FromArgb(0, 0, 0, 0)))
                            g.FillEllipse(hole, 6.4f, -1.4f, 13.0f, 13.0f);
                        g.CompositingMode = CompositingMode.SourceOver;
                    }
                    else
                    {
                        using (Pen p = new Pen(c, 2.0f))
                            g.DrawEllipse(p, 2.0f, 2.0f, 11.8f, 11.8f);
                        if (mode == "off")
                        {
                            // 关闭滤镜：环里加一道斜杠，和「未知（纯空心环）」区分开
                            using (Pen p2 = new Pen(c, 1.6f))
                                g.DrawLine(p2, 4.6f, 11.4f, 11.4f, 4.6f);
                        }
                    }
                }
                IntPtr h = bmp.GetHicon();
                // 句柄随进程存活（最多 3 个），不做 DestroyIcon：图标被 NotifyIcon 引用期间不能销毁
                return Icon.FromHandle(h);
            }
            finally
            {
                try { bmp.Dispose(); } catch { }
            }
        }

        // ------------------------------------------------------------------ 截图

        // 截图与矩形定位统一放在 TrayEvidence.cs：那里处理 DPI 感知 + 溢出面板。
        // 这里只留一个转发，避免两处各写一份坐标逻辑。
        public static string CaptureTrayStrip(string dir)
        {
            string note;
            System.Collections.Generic.List<string> pngs =
                TrayEvidence.CaptureIconEvidence(dir, "course-ai 暗色", out note);
            if (note != null) Log.Info("托盘：证据 " + note);
            return pngs.Count > 0 ? pngs[pngs.Count - 1] : null;
        }
    }
}
