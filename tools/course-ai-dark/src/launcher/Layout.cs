// cai-dark-launch - Layout.cs
// 所有路径与外部依赖的解析。启动器是**可搬迁**的：一律相对 exe 位置推导。
//
//   <root>\bin\cai-dark-launch.exe      ← 本程序
//   <root>\bin\cai-dark-inject.exe      ← t3 产出
//   <root>\src\cai-dark.js              ← t2 产出
//   <root>\logs\launcher.log
//   <root>\backup\                      ← 安装前备份
//
// 应用侧固定路径从「注册表/环境变量」不取，直接常量 + 允许 --app 覆盖。

using System;
using System.IO;

namespace CaiDark.Launcher
{
    internal sealed class Layout
    {
        public string ExeDir;        // <root>\bin
        public string Root;          // <root>
        public string AppExe;        // D:\apps\course-ai\course-ai.exe
        public string AppDir;
        public string AppProcName;   // course-ai
        public string WorkDir;
        public string WebViewDirOverride;   // --portfile / --webview-dir 时改这里
        public string PortFileOverride;

        public string InjectorExe { get { return Path.Combine(ExeDir, "cai-dark-inject.exe"); } }
        public string ScriptJs    { get { return Path.Combine(Path.Combine(Root, "src"), "cai-dark.js"); } }
        public string LogDir      { get { return Path.Combine(Root, "logs"); } }
        public string LauncherLog { get { return Path.Combine(LogDir, "launcher.log"); } }
        public string InjectorLog { get { return Path.Combine(LogDir, "injector.log"); } }
        public string BackupDir   { get { return Path.Combine(Root, "backup"); } }

        /// <summary>WebView2 用户数据目录：%LOCALAPPDATA%\dev.courseai.app\EBWebView</summary>
        public string WebViewDir
        {
            get
            {
                if (!string.IsNullOrEmpty(WebViewDirOverride)) return WebViewDirOverride;
                string lad = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
                return Path.Combine(Path.Combine(lad, "dev.courseai.app"), "EBWebView");
            }
        }

        /// <summary>--remote-debugging-port=0 时内核写的端口文件（首行端口、次行 browser ws）。</summary>
        public string ActivePortFile
        {
            get
            {
                if (!string.IsNullOrEmpty(PortFileOverride)) return PortFileOverride;
                return Path.Combine(WebViewDir, "DevToolsActivePort");
            }
        }

        /// <summary>应用在跑时存在，退干净后消失（02-runtime-findings.md §3 实测）。</summary>
        public string LockFile { get { return Path.Combine(WebViewDir, "lockfile"); } }

        public static Layout Resolve(string appOverride, string rootOverride)
        {
            Layout l = new Layout();
            l.ExeDir = AppDomain.CurrentDomain.BaseDirectory.TrimEnd('\\');
            l.Root = string.IsNullOrEmpty(rootOverride)
                ? Path.GetFullPath(Path.Combine(l.ExeDir, ".."))
                : Path.GetFullPath(rootOverride);
            l.AppExe = string.IsNullOrEmpty(appOverride)
                ? @"D:\apps\course-ai\course-ai.exe"
                : appOverride;
            l.AppDir = Path.GetDirectoryName(l.AppExe);
            l.AppProcName = Path.GetFileNameWithoutExtension(l.AppExe);
            l.WorkDir = l.AppDir;
            return l;
        }

        /// <summary>
        /// 测试夹具用：把端点发现指向一个**不属于本机应用**的端口文件。
        /// 存在的理由（2026-12-13）：多个 agent 会同时在本目录跑验证，谁都能拉起/关掉 course-ai，
        /// 共享的 DevToolsActivePort 因此会在两次调用之间被别人改掉，导致「我刚写的 9411 怎么变成了
        /// 51166 还报 INJECTED」这种误判。夹具隔离后，探针验证不依赖共享状态。
        /// </summary>
        public void PointPortFileAt(string portFile)
        {
            PortFileOverride = portFile;
            string dir = Path.GetDirectoryName(portFile);
            if (!string.IsNullOrEmpty(dir)) WebViewDirOverride = dir;
        }

        public string Describe()
        {
            return "root=" + Root + "\n" +
                   "  exeDir=" + ExeDir + "\n" +
                   "  app=" + AppExe + "  (proc=" + AppProcName + ")\n" +
                   "  injector=" + InjectorExe + "\n" +
                   "  script=" + ScriptJs + "\n" +
                   "  portFile=" + ActivePortFile + "\n" +
                   "  lockFile=" + LockFile + "\n" +
                   "  log=" + LauncherLog;
        }
    }
}
