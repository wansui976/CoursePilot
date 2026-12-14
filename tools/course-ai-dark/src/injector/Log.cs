// cai-dark-inject - Log.cs
// 极简双通道日志：控制台 + logs\injector.log（UTF-8 无 BOM，追加）。
// 目标框架 .NET Framework 4.x / C# 5。

using System;
using System.IO;
using System.Text;

namespace CaiDark
{
    public static class Log
    {
        static readonly object Gate = new object();
        static readonly UTF8Encoding Utf8NoBom = new UTF8Encoding(false);
        static string _path;
        static bool _quiet;

        public static void Init(string path, bool quiet)
        {
            _path = path;
            _quiet = quiet;
            if (string.IsNullOrEmpty(path)) return;
            try
            {
                string dir = Path.GetDirectoryName(path);
                if (!string.IsNullOrEmpty(dir) && !Directory.Exists(dir)) Directory.CreateDirectory(dir);
            }
            catch { }
        }

        public static string LogPath { get { return _path; } }

        public static void Info(string msg) { Write("INFO", msg); }
        public static void Warn(string msg) { Write("WARN", msg); }
        public static void Error(string msg) { Write("ERROR", msg); }
        public static void Debug(string msg) { Write("DEBUG", msg); }

        public static void Banner(string msg)
        {
            Write("-----", msg);
        }

        static void Write(string level, string msg)
        {
            string line = string.Format("{0:yyyy-MM-dd HH:mm:ss.fff} [{1,-5}] {2}",
                                        DateTime.Now, level, msg);
            lock (Gate)
            {
                if (!_quiet || level == "ERROR" || level == "WARN" || level == "-----")
                {
                    try { Console.WriteLine(line); } catch { }
                }
                if (!string.IsNullOrEmpty(_path))
                {
                    try { File.AppendAllText(_path, line + "\r\n", Utf8NoBom); } catch { }
                }
            }
        }
    }
}
