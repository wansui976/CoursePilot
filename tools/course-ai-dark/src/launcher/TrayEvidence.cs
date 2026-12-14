// cai-dark-launch - TrayEvidence.cs
// 托盘图标的**证据采集**（只给 --tray-probe 用，运行期不碰）。
//
// 为什么需要这一层：
//   Windows 11 把新注册的通知区图标默认收进「显示隐藏的图标」溢出面板，
//   直接截屏幕右下角只会拍到时钟和电池 —— 图标明明注册成功了却看不见。
//   所以先用 UI Automation 找到我们那个按钮的真实矩形：
//     · 在任务栏上 → 直接裁它周围；
//     · 在溢出面板里 → 先把面板唤出来，再裁面板里那一格，然后关掉面板。
//
// 全部 try/catch 包住：UI Automation 失败只意味着「拿不到精确矩形」，
// 退化成整屏截图 + 右下角条，绝不让 --tray-probe 因为找不到图标而崩。
//
// 目标框架 .NET Framework 4.x / C# 5。

using System;
using System.Collections.Generic;
using System.Drawing;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Windows.Automation;

namespace CaiDark.Launcher
{
    internal static class TrayEvidence
    {
        public const string TrayWndClass = "Shell_TrayWnd";
        public const string OverflowClass = "TopLevelWindowForOverflowXamlIsland";
        public const string OverflowButtonName = "显示隐藏的图标";

        // csc 产出的 exe 没有 manifest ⇒ 进程默认 DPI-unaware，坐标会被虚拟化缩放。
        // 截图/取矩形之前统一提到 PerMonitorV2，拿到的才是物理像素。
        static readonly IntPtr DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2 = new IntPtr(-4);
        const int SM_CXSCREEN = 0;
        const int SM_CYSCREEN = 1;

        [DllImport("user32.dll")] static extern IntPtr SetThreadDpiAwarenessContext(IntPtr ctx);
        [DllImport("user32.dll")] static extern int GetSystemMetrics(int index);
        [DllImport("user32.dll")] static extern void keybd_event(byte vk, byte scan, uint flags, UIntPtr extra);
        [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
        [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr h);
        [DllImport("user32.dll")] static extern bool SetCursorPos(int x, int y);
        [DllImport("user32.dll")] static extern void mouse_event(uint f, uint dx, uint dy, uint data, UIntPtr extra);

        const byte VK_ESCAPE = 0x1B;
        const uint KEYEVENTF_KEYUP = 0x0002;
        const uint MOUSEEVENTF_LEFTDOWN = 0x0002;
        const uint MOUSEEVENTF_LEFTUP = 0x0004;

        /// <summary>切到 PerMonitorV2 并返回物理屏幕尺寸。</summary>
        public static Size PhysicalScreen()
        {
            try { SetThreadDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2); }
            catch { }
            int w = GetSystemMetrics(SM_CXSCREEN);
            int h = GetSystemMetrics(SM_CYSCREEN);
            if (w <= 0 || h <= 0)
            {
                Rectangle b = System.Windows.Forms.Screen.PrimaryScreen.Bounds;
                w = b.Width; h = b.Height;
            }
            return new Size(w, h);
        }

        /// <summary>在给定容器里按名字子串找托盘按钮。</summary>
        static AutomationElement FindByName(AutomationElement scope, string needle)
        {
            return FindByName(scope, needle, false);
        }

        /// <summary>
        /// trayOnly=true 时只认 ClassName 含 "SystemTray" 的元素。
        /// 为什么：任务栏根节点下有同名按钮（比如"显示隐藏的图标"自身），
        /// 只按名字搜会先命中任务栏级的那个，把图标矩形算错。
        /// </summary>
        static AutomationElement FindByName(AutomationElement scope, string needle, bool trayOnly)
        {
            if (scope == null) return null;
            try
            {
                AutomationElementCollection all = scope.FindAll(
                    TreeScope.Descendants, Condition.TrueCondition);
                for (int i = 0; i < all.Count; i++)
                {
                    AutomationElement e = all[i];
                    string n, c;
                    try { n = e.Current.Name; c = e.Current.ClassName; } catch { continue; }
                    if (string.IsNullOrEmpty(n)) continue;
                    if (trayOnly && (c == null || c.IndexOf("SystemTray", StringComparison.Ordinal) < 0)) continue;
                    if (n.IndexOf(needle, StringComparison.Ordinal) >= 0) return e;
                }
            }
            catch { }
            return null;
        }

        /// <summary>
        /// 用真鼠标左键点一下矩形中心。Win11 的溢出面板按钮有时不给 InvokePattern
        /// （或 Invoke 之后面板不展开），真点击最稳。
        /// </summary>
        static bool ClickCenter(Rectangle r)
        {
            if (r.IsEmpty) return false;
            try
            {
                SetCursorPos(r.Left + r.Width / 2, r.Top + r.Height / 2);
                System.Threading.Thread.Sleep(60);
                mouse_event(MOUSEEVENTF_LEFTDOWN, 0, 0, 0, UIntPtr.Zero);
                System.Threading.Thread.Sleep(70);
                mouse_event(MOUSEEVENTF_LEFTUP, 0, 0, 0, UIntPtr.Zero);
                return true;
            }
            catch { return false; }
        }

        static Rectangle RectOf(AutomationElement e)
        {
            try
            {
                System.Windows.Rect r = e.Current.BoundingRectangle;
                if (r.IsEmpty || r.Width <= 0 || r.Height <= 0) return Rectangle.Empty;
                return new Rectangle((int)r.X, (int)r.Y, (int)r.Width, (int)r.Height);
            }
            catch { return Rectangle.Empty; }
        }

        static AutomationElement FindTopLevelByClass(string cls)
        {
            try
            {
                AutomationElement root = AutomationElement.RootElement;
                Condition c = new PropertyCondition(AutomationElement.ClassNameProperty, cls);
                return root.FindFirst(TreeScope.Children, c);
            }
            catch { return null; }
        }

        static bool Invoke(AutomationElement e)
        {
            if (e == null) return false;
            try
            {
                object p;
                if (!e.TryGetCurrentPattern(InvokePattern.Pattern, out p)) return false;
                ((InvokePattern)p).Invoke();
                return true;
            }
            catch { return false; }
        }

        /// <summary>按 ESC 关掉可能被我们唤出来的溢出面板（不改任何系统设置）。</summary>
        static void SendEscape()
        {
            try
            {
                keybd_event(VK_ESCAPE, 0, 0, UIntPtr.Zero);
                keybd_event(VK_ESCAPE, 0, KEYEVENTF_KEYUP, UIntPtr.Zero);
            }
            catch { }
        }

        /// <summary>
        /// 定位托盘图标并产出证据图。返回写入的 PNG 路径列表（可能多张）。
        /// 判定优先级：任务栏上 → 溢出面板里 → 都找不到（只截右下角，并说明原因）。
        /// </summary>
        public static List<string> CaptureIconEvidence(string dir, string tooltipNeedle, out string note)
        {
            return CaptureIconEvidence(dir, tooltipNeedle, null, true, out note);
        }

        /// <summary>
        /// label 非空时文件名追加 "-&lt;label&gt;"，方便一次验收里把 paper/invert/off 三张图标并排比对。
        /// wide=false 时只存图标近景（逐轮取色差用），不存右下角条与整屏（避免几十张 800KB 大图）。
        /// </summary>
        public static List<string> CaptureIconEvidence(string dir, string tooltipNeedle, string label,
                                                       bool wide, out string note)
        {
            note = null;
            List<string> saved = new List<string>();
            if (!Directory.Exists(dir)) Directory.CreateDirectory(dir);
            string stamp = DateTime.Now.ToString("yyyyMMdd-HHmmss");
            string suffix = string.IsNullOrEmpty(label) ? "" : "-" + label;

            Size screen = PhysicalScreen();
            bool openedOverflow = false;
            try
            {
                AutomationElement tray = FindTopLevelByClass(TrayWndClass);
                AutomationElement icon = FindByName(tray, tooltipNeedle, true);
                Rectangle r = Rectangle.Empty;
                string where = null;

                if (icon != null)
                {
                    r = RectOf(icon);
                    where = "taskbar";
                }

                if (r.IsEmpty)
                {
                    // 不在任务栏上 ⇒ 大概率被收进溢出面板，唤出来找。
                    // ★ 必须 trayOnly=true：任务栏里还有一个同名 ToolTip（类 ToolTip、位于屏幕中部），
                    //   按名字先命中它就会把点击坐标算到任务栏外面去，面板永远打不开。
                    AutomationElement more = FindByName(tray, OverflowButtonName, true);
                    if (more == null) more = FindByName(tray, OverflowButtonName, false);
                    if (more != null)
                    {
                        // 先试 InvokePattern，不灵就真点一下（Win11 上 Invoke 时灵时不灵）
                        bool opened = Invoke(more);
                        System.Threading.Thread.Sleep(400);
                        if (FindTopLevelByClass(OverflowClass) == null)
                        {
                            ClickCenter(RectOf(more));
                            System.Threading.Thread.Sleep(500);
                        }
                        if (opened || FindTopLevelByClass(OverflowClass) != null) openedOverflow = true;
                        System.Threading.Thread.Sleep(300);
                        AutomationElement fly = FindTopLevelByClass(OverflowClass);
                        if (fly != null)
                        {
                            AutomationElement fi = FindByName(fly, tooltipNeedle, true);
                            if (fi == null) fi = FindByName(fly, tooltipNeedle, false);
                            if (fi != null) { r = RectOf(fi); where = "overflow"; }
                        }
                    }
                }

                if (!r.IsEmpty)
                {
                    // 1) 图标所在区域的近景（带一圈上下文，人工判读用）
                    Rectangle near = Inflate(r, 60, 34, screen);
                    string p1 = Path.Combine(dir, stamp + suffix + "-icon-" + where + ".png");
                    SaveCrop(p1, near);
                    saved.Add(p1);
                    note = "托盘图标已定位：surface=" + where + " rect=" + r.Left + "," + r.Top +
                           "," + r.Width + "×" + r.Height + " 近景=" + p1;

                    // 1b) 只裁那一格（逐轮取色差用，尺寸稳定、无上下文干扰）
                    if (!string.IsNullOrEmpty(label))
                    {
                        string p0 = Path.Combine(dir, stamp + suffix + "-cell.png");
                        SaveCrop(p0, r);
                        saved.Add(p0);
                    }
                }
                else
                {
                    note = "UI Automation 没定位到托盘按钮（tooltip 关键字「" + tooltipNeedle +
                           "」）；只截了右下角条，人工判读时请先点开「显示隐藏的图标」。";
                    DumpUia(dir, stamp, suffix, screen);
                }

                if (wide)
                {
                    // 2) 右下角 300×120（含通知区域）—— 固定证据，不论上面成没成
                    int w = Math.Min(300, screen.Width);
                    int h = Math.Min(120, screen.Height);
                    string p2 = Path.Combine(dir, stamp + suffix + "-tray.png");
                    SaveCrop(p2, new Rectangle(screen.Width - w, screen.Height - h, w, h));
                    saved.Add(p2);

                    // 3) 整屏一张（兜底：人工总能从整屏里找到图标或确认它不在）
                    string p3 = Path.Combine(dir, stamp + suffix + "-screen.png");
                    SaveCrop(p3, new Rectangle(0, 0, screen.Width, screen.Height));
                    saved.Add(p3);
                }
            }
            catch (Exception e)
            {
                note = "证据采集异常（已忽略）：" + e.GetType().Name + ": " + e.Message;
            }
            finally
            {
                if (openedOverflow)
                {
                    try { SendEscape(); System.Threading.Thread.Sleep(250); } catch { }
                }
            }
            return saved;
        }

        /// <summary>
        /// 定位失败时把 UIA 树 dump 到文本，便于判断「图标到底叫什么、在哪一层」。
        /// 只写文件，不影响退出码。
        /// </summary>
        static void DumpUia(string dir, string stamp, string suffix, Size screen)
        {
            try
            {
                StringBuilder sb = new StringBuilder();
                sb.AppendLine("# TrayEvidence UIA dump  " + DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss"));
                sb.AppendLine("# screen=" + screen.Width + "x" + screen.Height);
                AutomationElement root = AutomationElement.RootElement;
                AutomationElementCollection tops = root.FindAll(TreeScope.Children, Condition.TrueCondition);
                sb.AppendLine("# top-level windows: " + tops.Count);
                for (int i = 0; i < tops.Count; i++)
                {
                    AutomationElement t = tops[i];
                    string cls, nm;
                    try { cls = t.Current.ClassName; nm = t.Current.Name; } catch { continue; }
                    sb.AppendLine("TOP class='" + cls + "' name='" + nm + "' rect=" + RectOf(t));
                }
                string[] want = new string[] { TrayWndClass, OverflowClass };
                for (int w = 0; w < want.Length; w++)
                {
                    AutomationElement scope = FindTopLevelByClass(want[w]);
                    sb.AppendLine();
                    sb.AppendLine("== " + want[w] + " => " + (scope == null ? "(not found)" : "found"));
                    if (scope == null) continue;
                    AutomationElementCollection all = scope.FindAll(TreeScope.Descendants, Condition.TrueCondition);
                    sb.AppendLine("-- descendants: " + all.Count);
                    int shown = 0;
                    for (int i = 0; i < all.Count && shown < 400; i++)
                    {
                        AutomationElement e = all[i];
                        string n, c, ct;
                        try { n = e.Current.Name; c = e.Current.ClassName; ct = e.Current.ControlType.ProgrammaticName; }
                        catch { continue; }
                        if (string.IsNullOrEmpty(n) && string.IsNullOrEmpty(c)) continue;
                        Rectangle r = RectOf(e);
                        sb.AppendLine("  [btn?] ct=" + ct + " class='" + c + "' name='" + n + "' rect=" + r);
                        shown++;
                    }
                }
                string p = Path.Combine(dir, stamp + suffix + "-uia.txt");
                File.WriteAllText(p, sb.ToString(), new UTF8Encoding(false));
            }
            catch { }
        }

        static Rectangle Inflate(Rectangle r, int dx, int dy, Size screen)
        {
            int l = Math.Max(0, r.Left - dx);
            int t = Math.Max(0, r.Top - dy);
            int rr = Math.Min(screen.Width, r.Right + dx);
            int bb = Math.Min(screen.Height, r.Bottom + dy);
            if (rr <= l || bb <= t) return new Rectangle(0, 0, screen.Width, screen.Height);
            return new Rectangle(l, t, rr - l, bb - t);
        }

        static void SaveCrop(string path, Rectangle area)
        {
            if (area.Width <= 0 || area.Height <= 0) return;
            using (Bitmap bmp = new Bitmap(area.Width, area.Height))
            {
                using (Graphics g = Graphics.FromImage(bmp))
                    g.CopyFromScreen(area.Left, area.Top, 0, 0, new Size(area.Width, area.Height));
                bmp.Save(path, System.Drawing.Imaging.ImageFormat.Png);
            }
        }
    }
}
