// cai-dark-launch - Win.cs
// 无控制台窗口时按需接管控制台；失败弹窗（不引 System.Windows.Forms）。

using System;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;

namespace CaiDark.Launcher
{
    internal static class Win
    {
        const int ATTACH_PARENT_PROCESS = -1;
        const uint MB_OK = 0x0;
        const uint MB_ICONERROR = 0x10;
        const uint MB_ICONWARNING = 0x30;
        const uint MB_SETFOREGROUND = 0x10000;
        const uint MB_TOPMOST = 0x40000;

        [DllImport("kernel32.dll", SetLastError = true)]
        static extern bool AttachConsole(int dwProcessId);

        [DllImport("kernel32.dll", SetLastError = true)]
        static extern bool AllocConsole();

        [DllImport("kernel32.dll", SetLastError = true)]
        static extern IntPtr GetStdHandle(int nStdHandle);

        [DllImport("user32.dll", CharSet = CharSet.Unicode)]
        static extern int MessageBoxW(IntPtr hWnd, string text, string caption, uint type);

        [DllImport("user32.dll")]
        static extern bool SetForegroundWindow(IntPtr hWnd);

        /// <summary>把 stdout/stderr 接到一个控制台（优先父进程的，否则新建）。</summary>
        public static bool AttachOrAllocConsole()
        {
            try
            {
                if (!AttachConsole(ATTACH_PARENT_PROCESS))
                {
                    if (!AllocConsole()) return false;
                }
                // 重新绑定三个标准句柄到新的控制台
                var stdout = new StreamWriter(Console.OpenStandardOutput(), new UTF8Encoding(false));
                stdout.AutoFlush = true;
                Console.SetOut(stdout);
                var stderr = new StreamWriter(Console.OpenStandardError(), new UTF8Encoding(false));
                stderr.AutoFlush = true;
                Console.SetError(stderr);
                try { Console.SetIn(new StreamReader(Console.OpenStandardInput())); } catch { }
                return true;
            }
            catch { return false; }
        }

        public static void ErrorBox(string caption, string text)
        {
            try { MessageBoxW(IntPtr.Zero, text, caption, MB_OK | MB_ICONERROR | MB_SETFOREGROUND | MB_TOPMOST); }
            catch { }
        }

        public static void WarnBox(string caption, string text)
        {
            try { MessageBoxW(IntPtr.Zero, text, caption, MB_OK | MB_ICONWARNING | MB_SETFOREGROUND | MB_TOPMOST); }
            catch { }
        }

        /// <summary>
        /// 「未确认」提示（exit=8 专用）：黄色警告图标，问「要不要打开日志」。
        ///   · 绝不能用 MB_ICONERROR —— 探针故障不是注入失败，红色图标会让用户以为坏了。
        ///   · 返回值 true = 用户点了「是」，调用方负责打开日志文件。
        /// </summary>
        public static bool UnconfirmedBox(string caption, string text)
        {
            const uint MB_YESNO = 0x4;
            const int IDYES = 6;
            try
            {
                int r = MessageBoxW(IntPtr.Zero, text, caption,
                                    MB_YESNO | MB_ICONWARNING | MB_SETFOREGROUND | MB_TOPMOST);
                return r == IDYES;
            }
            catch { return false; }
        }

        /// <summary>用系统默认程序打开一个文件（日志/README 之类）。失败无害。</summary>
        public static bool OpenFile(string path)
        {
            try
            {
                if (string.IsNullOrEmpty(path) || !File.Exists(path)) return false;
                System.Diagnostics.Process.Start(new System.Diagnostics.ProcessStartInfo(path)
                {
                    UseShellExecute = true
                });
                return true;
            }
            catch { return false; }
        }

        /// <summary>
        /// 打开文本日志：先走 notepad.exe，再退回 ShellExecute。
        /// 为什么不能只用 ShellExecute：这台机器上 .log 的关联是 AppX（ZCode Text），
        /// 双击会弹出「你要如何打开这个文件？」对话框而不是打开日志 —— 用户看到的就是
        /// 「点『打开日志』什么都不发生」（实测：桌面冒出 OpenWith 进程，日志里一行没有）。
        /// notepad.exe 在 Windows 上恒定存在，拿它当保底，打开行为就可预测。
        /// </summary>
        public static bool OpenTextFile(string path)
        {
            if (string.IsNullOrEmpty(path) || !File.Exists(path)) return false;
            try
            {
                string notepad = System.IO.Path.Combine(
                    System.Environment.GetFolderPath(System.Environment.SpecialFolder.System), "notepad.exe");
                if (File.Exists(notepad))
                {
                    System.Diagnostics.ProcessStartInfo psi =
                        new System.Diagnostics.ProcessStartInfo(notepad, "\"" + path + "\"");
                    psi.UseShellExecute = false;
                    psi.WindowStyle = System.Diagnostics.ProcessWindowStyle.Normal;
                    System.Diagnostics.Process.Start(psi);
                    return true;
                }
            }
            catch { }
            return OpenFile(path);
        }

        /// <summary>把已在运行的窗口提到前台（可选，失败无害）。</summary>
        public static void TryForeground(IntPtr hwnd)
        {
            try { if (hwnd != IntPtr.Zero) SetForegroundWindow(hwnd); } catch { }
        }
    }
}
