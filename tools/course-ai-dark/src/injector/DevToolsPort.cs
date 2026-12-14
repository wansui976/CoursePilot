// cai-dark-inject - DevToolsPort.cs
// CDP 端口发现：优先 --port 显式，其次 DevToolsActivePort 文件，最后有限端口扫描（最多 ScanMax=20 个）。
//
// 关键事实（见 docs/02-runtime-findings.md §2）：
//   WebView2/Chromium 只在 --remote-debugging-port=0 时才把实际端口写进
//   %LOCALAPPDATA%\<app>\EBWebView\DevToolsActivePort（两行：端口 / /devtools/browser/<uuid>）。
//   固定端口启动时该文件不存在。
//
// 坑（docs/02 §1.5）：读 /json/* 的响应必须手动 UTF-8 解码。
//   WebClient.DownloadString 走系统 ANSI(GBK)，会把 "CoursePilot · 学习工作台" 解成乱码并吃掉引号，
//   直接导致 JSON 解析崩在 "传入的对象无效，应为“:”或“}”"。
// 目标框架 .NET Framework 4.x / C# 5。

using System;
using System.Collections.Generic;
using System.IO;
using System.Net;
using System.Text;
using System.Text.RegularExpressions;

namespace CaiDark
{
    public class EndpointInfo
    {
        public int Port;
        public string BrowserVersion;   // 例如 Edg/158.0.4370.61
        public string ProtocolVersion;  // 例如 1.3
        public string BrowserWsPath;    // 例如 /devtools/browser/<uuid>，仅从文件读到时可用
        public string Source;           // "argument" / "DevToolsActivePort" / "scan"
    }

    public static class DevToolsPort
    {
        public const int DefaultPort = 9333;

        /// <summary>
        /// 兜底扫描的端口数上界（默认端口起算，含）。
        /// 猜端口只在 DevToolsActivePort 缺失/损坏时才有意义，而且只该猜有限几个 ——
        /// WebView2 的实际端口写在 DevToolsActivePort 里，正常路径根本不用猜。
        /// 旧版扫到 9400（68 个），配上每口 ~2s 的拒连延迟 = 136 秒挂死。
        /// </summary>
        /// <summary>兜底扫描的硬上界：永远不碰 9333+ScanMax 之后的端口号。</summary>
        public const int ScanMax = 20;

        /// <summary>连续多少个端口无响应就放弃扫描（应用压根没开调试端口时，重试 20 遍只是刷日志）。</summary>
        public const int FailFast = 6;

        /// <summary>DevToolsActivePort 文件路径（基于 %LOCALAPPDATA%）。</summary>
        public static string ActivePortFile
        {
            get
            {
                string lad = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
                return Path.Combine(Path.Combine(Path.Combine(lad, "dev.courseai.app"), "EBWebView"),
                                    "DevToolsActivePort");
            }
        }

        /// <summary>EBWebView 的 lockfile —— 应用在跑时存在，退干净后消失（实测）。</summary>
        public static string LockFile
        {
            get
            {
                string lad = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
                return Path.Combine(Path.Combine(Path.Combine(lad, "dev.courseai.app"), "EBWebView"), "lockfile");
            }
        }

        // ---------------- HTTP 基础 ----------------

        /// <summary>
        /// GET 一个 /json/* 端点并返回 UTF-8 解码后的正文。
        /// 必须手动 UTF-8 解码，不能用 DownloadString（GBK 会破坏中文 JSON）。
        /// </summary>
        public static string HttpGet(string url, int timeoutMs)
        {
            // ★ 不用 WebClient：它没有超时参数。实测（2026-12-13）对一个**已关闭**的端口，
            //   一次 DownloadData 固定要等 ~2.0s（本机 TcpClient.Connect 被拒同样 2.1s，
            //   是 OS/安全软件层面的拒连延迟，不是本程序的错）。
            //   扫描 9333..9400 共 68 个候选 = 固定 ~136s，而 --wait 管不到这一段，
            //   这就是 --status 挂死 108s 的真凶。
            //   HttpWebRequest.Timeout 至少能把「连上了但不回话」钉死在给定毫秒内。
            int t = timeoutMs < 200 ? 200 : timeoutMs;
            HttpWebRequest req = (HttpWebRequest)WebRequest.Create(url);
            req.Proxy = null;                  // CDP 只在本机 loopback，绕开 WinINET 代理
            req.Timeout = t;                   // 建连 + 等首字节
            req.ReadWriteTimeout = t;
            req.KeepAlive = false;             // 短命探针，别复用连接池（对端可能已消失）
            req.AllowAutoRedirect = false;
            req.UserAgent = "cai-dark-inject";
            req.Accept = "application/json";
            using (WebResponse resp = req.GetResponse())
            using (Stream s = resp.GetResponseStream())
            using (MemoryStream ms = new MemoryStream())
            {
                byte[] buf = new byte[8192];
                int n;
                while ((n = s.Read(buf, 0, buf.Length)) > 0) ms.Write(buf, 0, n);
                return new UTF8Encoding(false).GetString(ms.ToArray());
            }
        }

        /// <summary>探测某端口是否是活的 CDP 端点。成功时填充 EndpointInfo。</summary>
        public static bool Probe(int port, int timeoutMs, out EndpointInfo info)
        {
            return Probe(port, timeoutMs, out info, false);
        }

        /// <summary>
        /// 同上。warn=true 时失败记 WARN —— 半盲探测阶段的失败用户必须看得见，
        /// 旧版全记 DEBUG，日志一片「正常」而进程已经挂死。
        /// </summary>
        public static bool Probe(int port, int timeoutMs, out EndpointInfo info, bool warn)
        {
            return Probe(port, timeoutMs, out info, warn, false);
        }

        /// <summary>
        /// quiet=true 时**不**为这个端口单独记失败行 —— 由调用方记一条带上下文的汇总行。
        /// 用途：DevToolsActivePort 文件给的端口，失败时下面紧跟一条含文件路径的 WARN，
        /// 再单记一行 DEBUG 会让「失败必须可见」的口径变含糊（同一事件两行、一行还是 DEBUG）。
        /// </summary>
        public static bool Probe(int port, int timeoutMs, out EndpointInfo info, bool warn, bool quiet)
        {
            info = null;
            string raw;
            try { raw = HttpGet("http://127.0.0.1:" + port + "/json/version", timeoutMs); }
            catch (Exception e)
            {
                if (!quiet)
                {
                    string msg = "端口 " + port + " /json/version 失败：" + CdpConnection.Flatten(e);
                    if (warn) Log.Warn(msg); else Log.Debug(msg);
                }
                return false;
            }

            Dictionary<string, object> v = Json.Obj(raw);
            if (v == null)
            {
                Log.Warn("端口 " + port + " /json/version 返回非 JSON，前 160 字符：" + CdpConnection.Head(raw, 160));
                return false;
            }

            info = new EndpointInfo();
            info.Port = port;
            info.BrowserVersion = Json.GetS(v, "Browser");
            info.ProtocolVersion = Json.GetS(v, "Protocol-Version");
            info.Source = "probe";
            return true;
        }

        // ---------------- 端口解析 ----------------

        /// <summary>
        /// 解析出可用的 CDP 端口。
        /// explicitPort &gt; 0 时只认它；否则 文件 → 有限扫描 9333..9352（ScanMax 个）。
        /// 全部失败时抛 IOException，消息里带上完整诊断（不静默超时）。
        /// </summary>
        public static EndpointInfo Resolve(int explicitPort, int timeoutMs)
        {
            return Resolve(explicitPort, timeoutMs, null);
        }

        /// <summary>
        /// 从绝对截止时间扣出这一步能用多少毫秒，至少 floor。
        /// 用静态方法而不是本地函数：csc.exe 的 C# 5 编译器不认本地函数。
        /// </summary>
        static int LeftMs(DateTime deadline, int floor)
        {
            int ms = (int)(deadline - DateTime.UtcNow).TotalMilliseconds;
            return ms < floor ? floor : ms;
        }

        /// <summary>同上，可指定 DevToolsActivePort 路径（null = 默认推导）。</summary>
        public static EndpointInfo Resolve(int explicitPort, int timeoutMs, string portFileOverride)
        {
            // ★ 全流程共用**一份**预算（2026-12-13 第二次回归实测）。
            //   上一版把预算开了两份：残留端口探测拿全额（实测 2070ms 的 OS 拒连），
            //   扫描循环又从零开始重算 Math.Max(600, timeoutMs) ⇒ --wait 6000 实际跑 8195ms。
            //   现在入口取一次 deadline，文件探测 / 扫描 / 显式端口都从它扣，
            //   超预算的唯一来源只剩 OS 层不可中断的拒连延迟，且被下面的 clamp 压到 900ms 内。
            DateTime budget = DateTime.UtcNow.AddMilliseconds(Math.Max(700, timeoutMs));

            // --- 1) 显式端口 ---
            if (explicitPort > 0)
            {
                EndpointInfo e;
                if (Probe(explicitPort, Math.Min(2000, LeftMs(budget, 300)), out e))
                {
                    e.Source = "argument";
                    Log.Info("端口来源：--port 显式指定 " + explicitPort);
                    return e;
                }
                throw new IOException(
                    "无法连接 CDP：--port " + explicitPort + " 无响应（/json/version 请求失败或超时 " +
                    timeoutMs + "ms）。\n" +
                    "  请确认应用是以 WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=\"--remote-debugging-port=" +
                    explicitPort + "\" 启动的，且该端口未被别的进程占用。" +
                    RunningHint());
            }

            // --- 2) DevToolsActivePort ---
            string file = string.IsNullOrEmpty(portFileOverride) ? ActivePortFile : portFileOverride;
            int filePort = 0;
            string browserPath = null;
            bool fileExists = File.Exists(file);

            if (fileExists)
            {
                string[] lines = ReadPortFile(file);
                if (lines != null && lines.Length > 0)
                {
                    int parsed;
                    if (int.TryParse(lines[0].Trim(), out parsed) && parsed > 0 && parsed <= 65535)
                    {
                        filePort = parsed;
                        if (lines.Length > 1) browserPath = lines[1].Trim();
                    }
                    else
                    {
                        Log.Warn("DevToolsActivePort 首行不是端口号：" + CdpConnection.Head(lines[0], 80));
                    }
                }
            }

            if (filePort > 0)
            {
                EndpointInfo e;
                // 文件给的端口是**最可信**的候选，给它本步可用预算的一半（上限 2000ms）。
                // warn=false：失败立刻由下面那行带文件路径的 WARN 统一报出，
                // 两行报同一件事会让「扫描日志行数」的验收口径含混。
                if (Probe(filePort, Math.Min(2000, LeftMs(budget, 300) / 2), out e, false, true))
                {
                    e.Source = "DevToolsActivePort";
                    e.BrowserWsPath = browserPath;
                    Log.Info("端口来源：DevToolsActivePort 文件 → " + filePort +
                             (browserPath != null ? "（browser " + browserPath + "）" : "") +
                             "  版本 " + e.BrowserVersion);
                    return e;
                }
                Log.Warn("DevToolsActivePort 残留 port=" + filePort + " 不可达（探测失败），继续探测。" +
                         "（文件 " + file + "）");
                // 不 return，继续扫描；最终若全败，错误信息里会带上这句。
            }
            else if (fileExists)
            {
                Log.Warn("DevToolsActivePort 存在但读不出有效端口（可能写了一半）：" + file);
            }

            // --- 3) 扫描兜底（**端口数上界 + 整体预算 + WARN 可观测**）---
            //
            // 2026-12-13 captain 实测的挂死根因（两处叠加）：
            //   a) 旧版用 WebClient，没有超时参数，对**已关闭**的端口一次探测固定 ~2.0s
            //      （OS 层拒连延迟），600ms 的"超时"根本没生效；
            //   b) 扫描区间 9333..9400 共 68 个候选，且 timeoutMs 只被当作「每口 600ms」的死上限，
            //      没有作为整体预算 ⇒ 68 × 2s ≈ 136s，日志每秒涨 1 看着像死循环。
            //      --wait 完全无效，因为它是「等 target」的预算，不是「找端口」的预算。
            //
            // 现在的规则（三条硬约束，缺一不可）：
            //   1. 最多扫 ScanMax 个端口（20），不碰 9333+20 之后的号；
            //   2. 整个扫描受**入口那一份 budget** 约束（不再自己开新预算 —— 上一版就是这里
            //      又 Math.Max(600, timeoutMs) 开了一份，导致 --wait 6000 跑出 8195ms）；
            //   3. 每个失败记 WARN 并汇总一行 —— 用户/启动器必须看得见"没连上"，
            //      旧版全记 DEBUG，日志一片正常而进程已经挂死。
            int scanned = 0;
            int lastScanned = 0;
            int consecutiveFail = 0;
            for (int p = DefaultPort; p < DefaultPort + ScanMax; p++)
            {
                int remain = LeftMs(budget, 0);
                if (remain <= 60) break;
                scanned++;
                lastScanned = p;
                EndpointInfo e;
                // 每口最多 300ms：给 HttpWebRequest 一个真能被遵守的值。
                if (Probe(p, Math.Min(300, remain), out e, true))
                {
                    e.Source = "scan";
                    if (p != DefaultPort) Log.Warn("默认端口 " + DefaultPort + " 不通，扫描命中 " + p);
                    Log.Info("端口来源：端口扫描 → " + p + "  版本 " + e.BrowserVersion);
                    return e;
                }
                // 4. 连续失败提前止损：真实可用的调试端点必然在默认端口或
                //    DevToolsActivePort 文件里，连扫 FailFast 次都空 ⇒ 应用根本没以
                //    --remote-debugging-port 启动。继续扫只是把同一条错误重复 20 遍，
                //    日志噪音大、结论还更晚拿到。
                if (++consecutiveFail >= FailFast)
                {
                    Log.Warn("端口扫描提前止损：连续 " + consecutiveFail + " 个端口无响应，判定本机无 CDP 端点" +
                             "（扫到 " + lastScanned + " / 上界 " + (DefaultPort + ScanMax - 1) + "）。");
                    break;
                }
            }
            if (scanned > 0)
                Log.Warn("端口扫描放弃：已试 " + scanned + " 个（" + DefaultPort + ".." + lastScanned +
                         "），上界 " + ScanMax + " 个 / 与文件探测共用预算 " + Math.Max(700, timeoutMs) + "ms。" +
                         "不再无界扫描。");

            // --- 4) 明确失败 ---
            StringBuilder sb = new StringBuilder();
            sb.Append("无法连接 CDP：");
            if (fileExists)
            {
                if (filePort > 0)
                    sb.Append("DevToolsActivePort(" + file + ") 残留 port=" + filePort + " 不可达；");
                else
                    sb.Append("DevToolsActivePort(" + file + ") 内容无效；");
            }
            else
            {
                sb.Append("DevToolsActivePort(" + file + ") 不存在；");
            }
            sb.Append(DefaultPort + ".." + (DefaultPort + ScanMax - 1) + " 扫描无响应（端口上界 " +
                      ScanMax + " 个，受预算限制）；");
            sb.Append(RunningHint());
            sb.Append("\n→ 请确认应用由启动器以 WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=--remote-debugging-port=0 启动。");
            throw new IOException(sb.ToString());
        }

        static string[] ReadPortFile(string file)
        {
            try
            {
                // 文件是内核刚写的，可能被短暂独占；重试几次。
                for (int i = 0; i < 8; i++)
                {
                    try
                    {
                        return File.ReadAllLines(file);
                    }
                    catch (IOException)
                    {
                        System.Threading.Thread.Sleep(60);
                    }
                }
            }
            catch (Exception e)
            {
                Log.Warn("读 DevToolsActivePort 失败：" + CdpConnection.Flatten(e));
            }
            return null;
        }

        static string RunningHint()
        {
            int n = Processes.CountCourseAi();
            return "course-ai.exe 进程：" + (n > 0 ? "运行中 " + n + " 个" : "未运行");
        }

        /// <summary>删掉残留的 DevToolsActivePort（供启动器在拉起应用前调用）。</summary>
        public static bool CleanActivePortFile()
        {
            string file = ActivePortFile;
            if (!File.Exists(file))
            {
                Log.Info("DevToolsActivePort 不存在，无需清理（" + file + "）");
                return true;
            }
            try
            {
                File.Delete(file);
                Log.Info("已删除残留 DevToolsActivePort：" + file);
                return true;
            }
            catch (Exception e)
            {
                Log.Error("删除 DevToolsActivePort 失败：" + CdpConnection.Flatten(e));
                return false;
            }
        }

        // ---------------- /json/list ----------------

        /// <summary>列出所有 target。返回失败时抛 IOException。</summary>
        public static List<TargetInfo> List(int port, int timeoutMs)
        {
            string raw = HttpGet("http://127.0.0.1:" + port + "/json/list", timeoutMs);
            object parsed = Json.Parse(raw);
            object[] arr = parsed as object[];
            List<TargetInfo> outList = new List<TargetInfo>();
            if (arr == null)
            {
                Log.Warn("/json/list 返回的不是数组，前 160 字符：" + CdpConnection.Head(raw, 160));
                return outList;
            }
            foreach (object o in arr)
            {
                Dictionary<string, object> d = o as Dictionary<string, object>;
                if (d == null) continue;
                TargetInfo t = new TargetInfo();
                t.Id = Json.GetS(d, "id");
                t.Type = Json.GetS(d, "type");
                t.Title = Json.GetS(d, "title");
                t.Url = Json.GetS(d, "url");
                t.WsUrl = Json.GetS(d, "webSocketDebuggerUrl");
                if (t.Id == null) continue;
                outList.Add(t);
            }
            return outList;
        }
    }

    public class TargetInfo
    {
        public string Id;
        public string Type;
        public string Title;
        public string Url;
        public string WsUrl;

        /// <summary>我们要注入的 target：有 ws 地址的页面。</summary>
        public bool IsInjectablePage
        {
            get
            {
                if (string.IsNullOrEmpty(Id) || string.IsNullOrEmpty(WsUrl)) return false;
                if (Type != "page" && Type != "webview" && Type != "other") return false;
                return true;
            }
        }

        public override string ToString()
        {
            return "[" + Type + "] " + Id + " url=" + Url;
        }
    }
}
