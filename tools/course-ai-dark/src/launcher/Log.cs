// cai-dark-launch - Log.cs
// 极简滚动日志：<root>\logs\launcher.log，超过 1MB 滚成 .1（只留一代）。
// 同时写控制台（若 --console 或从 cmd 启动）。
//
// 绝不允许静默不写（captain 2026-12-13 要求）：
//   · Init 时做一次**写入自检**；主路径不可写 ⇒ 立刻退到 %TEMP%\cai-dark-launcher.log
//   · 运行中单次 Append 失败 ⇒ 切到 fallback 并在两处各记一行，之后继续写 fallback
//   · 连 fallback 都写不了 ⇒ 至少往 stderr 打一行（进程被 --console 起时能看见）
// 旧版本把所有异常都 catch{} 掉，用户那边出问题时日志可能根本不存在，无法排查。
//
// 目标框架 .NET Framework 4.x / C# 5 —— 不用 string interpolation、不用 ?. 。

using System;
using System.IO;
using System.Text;

namespace CaiDark.Launcher
{
    internal static class Log
    {
        static readonly object Gate = new object();
        static string _file;          // 当前实际写入的文件
        static string _primary;       // 期望的主路径
        static string _fallback;      // %TEMP% 兜底路径
        static bool _usingFallback;
        static bool _reportedSwitch;

        public static bool Echo = false;
        public static bool Quiet = false;

        /// <summary>主日志路径（可能已切到 fallback，用 FilePath 取实际值）。</summary>
        public static string PrimaryPath { get { return _primary; } }
        public static string FilePath { get { return _file; } }
        public static bool UsingFallback { get { return _usingFallback; } }

        public static void Init(string file)
        {
            _primary = file;
            _file = file;
            _usingFallback = false;
            _reportedSwitch = false;
            try
            {
                string temp = Path.GetTempPath();
                _fallback = Path.Combine(temp, "cai-dark-launcher.log");
            }
            catch { _fallback = null; }

            // 主路径：建目录 + 抽样写入自检
            string whyPrimary;
            if (EnsureWritable(_primary, out whyPrimary))
            {
                RotateIfNeeded(_primary);
                return;
            }

            // 主路径不可写 ⇒ 立刻切 fallback，并尽力留痕
            SwitchToFallback("主日志路径不可写：" + _primary + "（" + whyPrimary + "）");
        }

        /// <summary>判断某路径所在目录能不能建/写。顺带把目录建出来。</summary>
        static bool EnsureWritable(string path, out string why)
        {
            why = null;
            try
            {
                string dir = Path.GetDirectoryName(path);
                if (!string.IsNullOrEmpty(dir) && !Directory.Exists(dir)) Directory.CreateDirectory(dir);
                // 真写一次（追加空串等于打开+关闭，足以暴露权限/占用问题）
                using (FileStream fs = new FileStream(path, FileMode.Append, FileAccess.Write,
                                                      FileShare.ReadWrite | FileShare.Delete))
                {
                    fs.Flush();
                }
                return true;
            }
            catch (Exception e)
            {
                why = e.GetType().Name + ": " + e.Message;
                return false;
            }
        }

        static void RotateIfNeeded(string file)
        {
            try
            {
                if (File.Exists(file) && new FileInfo(file).Length > 1024 * 1024)
                {
                    string bak = file + ".1";
                    try { if (File.Exists(bak)) File.Delete(bak); } catch { }
                    try { File.Move(file, bak); } catch { }
                }
            }
            catch { }
        }

        /// <summary>切到 %TEMP% 兜底。切换本身的两行日志主/备各写一次。</summary>
        static void SwitchToFallback(string reason)
        {
            lock (Gate)
            {
                if (_usingFallback) return;
                _usingFallback = true;
                string old = _file;
                _file = _fallback;

                string note = DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss.fff") +
                              " [WARN ] 日志切到兜底路径：" + reason + " ⇒ " + (_fallback ?? "(无)");
                // 旧路径尽力写一次（也许只是单次失败）
                AppendRaw(old, note);
                // 新路径写两次：自己这条 + 原因
                AppendRaw(_file, note);
                AppendRaw(_file, note.Replace("日志切到兜底路径：", "上一个日志文件：") + " [原路径 " + old + "]");

                if (!_reportedSwitch)
                {
                    _reportedSwitch = true;
                    try { Console.Error.WriteLine(note); } catch { }
                    try
                    {
                        // 连兜底都写不进去时至少让用户看得见
                        if (!string.IsNullOrEmpty(_file) && !File.Exists(_file))
                            Win.WarnBox("cai-dark-launch", "日志无法写入：\n" + reason + "\n\n请把这条信息报给维护者。");
                    }
                    catch { }
                }
            }
        }

        public static void Info(string msg) { Write("INFO ", msg); }
        public static void Warn(string msg) { Write("WARN ", msg); }
        public static void Error(string msg) { Write("ERROR", msg); }

        public static void Debug(string msg)
        {
            if (Quiet) return;
            Write("DEBUG", msg);
        }

        static void Write(string level, string msg)
        {
            string line = DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss.fff") + " [" + level + "] " + msg;
            lock (Gate)
            {
                if (!string.IsNullOrEmpty(_file))
                {
                    if (!AppendRaw(_file, line))
                    {
                        if (!_usingFallback)
                        {
                            // 主路径写不进去了 ⇒ 立刻切兜底，别静默丢日志
                            SwitchToFallback("写入失败（磁盘满 / 文件被独占 / 权限变化）");
                        }
                        else
                        {
                            // 兜底也写不了 ⇒ 退到 stderr，至少进程被 --console 起时能看见
                            try { Console.Error.WriteLine(line); } catch { }
                        }
                    }
                }
                if (Echo && !(Quiet && (level == "DEBUG" || level == "INFO ")))
                {
                    try { Console.WriteLine(line); } catch { }
                }
            }
        }

        static bool AppendRaw(string path, string line)
        {
            if (string.IsNullOrEmpty(path)) return false;
            try
            {
                File.AppendAllText(path, line + Environment.NewLine, new UTF8Encoding(true));
                return true;
            }
            catch { return false; }
        }
    }
}
