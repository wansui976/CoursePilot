// cai-dark-inject - Injector.cs
// 注入核心：attach 到 page target、注册 new-document 脚本、对现存 document 补一次 evaluate、
// 幂等（window.__CAI_DARK__）、target 生命期跟踪（新 target / 导航 / 断开重建）。
//
// CDP 事实（均实测，见 docs/02-runtime-findings.md）：
//   - ClientWebSocket 不能设 Origin 头
//   - Runtime.evaluate 必须 returnByValue:true
//   - /json/* 必须手动 UTF-8 解码
// 目标框架 .NET Framework 4.x / C# 5。

using System;
using System.Collections.Generic;
using System.Threading;

namespace CaiDark
{
    public enum InjectOutcome
    {
        Ok = 0,
        ConnectFailed = 1,
        BadArgs = 2,
        NoTarget = 3,
        ScriptMissing = 4,
        NotInjected = 5,   // --status 专用：连上了但没有 __CAI_DARK__
        InjectFailed = 6,
        Locked = 7,        // 另一实例已持有同一端点的独占权（单实例锁）
        StatusTimeout = 8  // --status 专用：预算内没拿到结论（≠ 未注入，端点卡住/无响应）
    }

    /// <summary>一条已 attach 的 page 会话。</summary>
    internal class LiveTarget
    {
        public string TargetId;
        public string WsUrl;
        public CdpConnection Conn;
        public string ScriptIdentifier;   // addScriptToEvaluateOnNewDocument 的返回 identifier
        public bool DocumentInjected;
        public int InjectCount;
        public volatile bool Dead;
        /// <summary>context-created 回调与主流程注入互斥，避免并发 evaluate 同一脚本。</summary>
        public readonly object InjectGate = new object();

        public void Kill(string why)
        {
            if (Dead) return;
            Dead = true;
            Log.Info("断开 target " + TargetId + "：" + why);
            try { Conn.Dispose(); } catch { }
        }
    }

    public class Injector
    {
        public const string IdempotencyProbe = "typeof window.__CAI_DARK__";

        readonly string _script;
        readonly string _scriptPath;
        readonly object _gate = new object();
        readonly Dictionary<string, LiveTarget> _live = new Dictionary<string, LiveTarget>();
        bool _stop;

        public bool ReloadAfterRegister;   // --reload
        public bool AttachOnly;            // --attach-only：不注册 new-document 脚本
        public int AttachTimeoutMs = 10000;
        public int EvalTimeoutMs = 20000;
        /// <summary>
        /// 端点端口自愈回调。应用重启后 WebView2 用户数据目录里的 DevToolsActivePort 会换端口
        /// （--remote-debugging-port=0 每进程随机），watch 若死守初次解析的端口就会永久失联。
        /// 返回 0 或抛异常表示暂时解析不到。
        /// </summary>
        public Func<int> PortRefresher;

        public Injector(string scriptPath, string scriptBody)
        {
            _scriptPath = scriptPath;
            _script = scriptBody;
        }

        public string ScriptPath { get { return _scriptPath; } }

        // ---------------- 脚本读取 ----------------

        /// <summary>读脚本文件（UTF-8，去 BOM）。缺失返回 null。</summary>
        public static string LoadScript(string path, out string error)
        {
            error = null;
            try
            {
                if (!System.IO.File.Exists(path))
                {
                    error = "脚本文件不存在：" + path;
                    return null;
                }
                byte[] raw = System.IO.File.ReadAllBytes(path);
                int off = 0;
                if (raw.Length >= 3 && raw[0] == 0xEF && raw[1] == 0xBB && raw[2] == 0xBF) off = 3;
                string s = new System.Text.UTF8Encoding(false).GetString(raw, off, raw.Length - off);
                if (s.Trim().Length == 0)
                {
                    error = "脚本文件为空：" + path;
                    return null;
                }
                return s;
            }
            catch (Exception e)
            {
                error = "读脚本失败：" + CdpConnection.Flatten(e);
                return null;
            }
        }

        // ---------------- 单 target 注入 ----------------

        /// <summary>
        /// 对一条连接做完整注入流程。返回值：null = 成功，非 null = 失败原因。
        /// </summary>
        string InjectInto(CdpConnection conn, string tag, LiveTarget lt)
        {
            // 1) Page / Runtime 域必须先 enable，否则 addScriptToEvaluateOnNewDocument 报错
            try { conn.Send("Page.enable", null, AttachTimeoutMs); }
            catch (Exception e) { return "Page.enable 失败：" + CdpConnection.Flatten(e); }

            try { conn.Send("Runtime.enable", null, AttachTimeoutMs); }
            catch (Exception e) { return "Runtime.enable 失败：" + CdpConnection.Flatten(e); }

            // 2) 注册 new-document 脚本（--attach-only 时跳过）
            string identifier = null;
            if (!AttachOnly)
            {
                Dictionary<string, object> p = new Dictionary<string, object>();
                p["source"] = _script;
                p["runImmediately"] = false;  // 现存文档我们单独 evaluate，避免和下一步重复执行
                try
                {
                    Dictionary<string, object> r = conn.Send("Page.addScriptToEvaluateOnNewDocument", p, AttachTimeoutMs);
                    identifier = Json.DeepValue(r, "result", "identifier") as string;
                    if (identifier == null)
                    {
                        Dictionary<string, object> res = Json.Sub(r, "result");
                        identifier = Json.GetS(res, "identifier");
                    }
                    Log.Info(tag + " addScriptToEvaluateOnNewDocument 成功，identifier=" + (identifier ?? "(空)") +
                             "，脚本 " + _script.Length + " 字符");
                }
                catch (CdpProtocolException e)
                {
                    // 老版本协议名不同，退一步试别名
                    if (e.Code == -32601)
                    {
                        Log.Warn(tag + " addScriptToEvaluateOnNewDocument 不被识别，尝试旧名 addScriptToExecuteOnDocumentCreated");
                        Dictionary<string, object> p2 = new Dictionary<string, object>();
                        p2["source"] = _script;
                        try
                        {
                            Dictionary<string, object> r2 = conn.Send("Page.addScriptToExecuteOnDocumentCreated", p2, AttachTimeoutMs);
                            identifier = Json.DeepValue(r2, "result", "identifier") as string;
                            Log.Info(tag + " 旧名注册成功，identifier=" + (identifier ?? "(空)"));
                        }
                        catch (Exception e2)
                        {
                            return "注册文档启动脚本失败（新旧协议名均不可用）：" + CdpConnection.Flatten(e2);
                        }
                    }
                    else
                    {
                        return "注册文档启动脚本失败：" + e.Message;
                    }
                }
                catch (Exception e)
                {
                    return "注册文档启动脚本失败：" + CdpConnection.Flatten(e);
                }
            }

            // 3) 对现存 document 补一次
            string why;
            if (!InjectExisting(conn, tag, lt, out why)) return why;

            // 4) 可选 reload：让脚本在 document 起点执行，彻底消 FOUC
            if (ReloadAfterRegister && !AttachOnly)
            {
                Log.Info(tag + " --reload：重新加载以让脚本在文档起点执行");
                try
                {
                    Dictionary<string, object> p = new Dictionary<string, object>();
                    p["ignoreCache"] = true;
                    conn.Send("Page.reload", p, AttachTimeoutMs);
                }
                catch (Exception e)
                {
                    Log.Warn(tag + " Page.reload 失败（不影响已注入的现存文档）：" + CdpConnection.Flatten(e));
                }
            }

            // 记住 identifier 以便退出时卸掉
            if (lt != null) lt.ScriptIdentifier = identifier;
            return null;
        }

        /// <summary>对现存 document 注入并校验。成功 true。</summary>
        bool InjectExisting(CdpConnection conn, string tag, LiveTarget lt, out string why)
        {
            why = null;
            // context-created 回调（线程池）与本流程可能同时注入同一页面，互斥避免重复执行脚本。
            if (lt != null) Monitor.Enter(lt.InjectGate);
            try { return InjectExistingCore(conn, tag, lt, out why); }
            finally { if (lt != null) Monitor.Exit(lt.InjectGate); }
        }

        bool InjectExistingCore(CdpConnection conn, string tag, LiveTarget lt, out string why)
        {
            why = null;

            // 幂等检查
            object preObj;
            try { preObj = conn.Evaluate(IdempotencyProbe, EvalTimeoutMs); }
            catch (Exception e)
            {
                why = "幂等检查 evaluate 失败：" + CdpConnection.Flatten(e);
                return false;
            }

            string pre = Convert.ToString(preObj);
            bool present = preObj != null && pre != "undefined" && pre != "null";
            if (present)
            {
                Log.Info(tag + " 页面已存在 window.__CAI_DARK__（" + pre + "），跳过重复注入");
                // 仍然调一次 status 记录现状
                string status = SafeStatus(conn);
                if (status != null) Log.Info(tag + " status = " + CdpConnection.Head(status, 400));
                return true;
            }

            Log.Info(tag + " 现存 document 无 __CAI_DARK__，执行 evaluate 注入（" + _script.Length + " 字符）");
            string ex;
            object r;
            try { r = conn.Evaluate(_script, EvalTimeoutMs, out ex); }
            catch (Exception e)
            {
                why = "注入 evaluate 失败：" + CdpConnection.Flatten(e);
                return false;
            }

            if (ex != null)
            {
                why = "注入脚本抛异常：" + CdpConnection.Head(ex, 600);
                return false;
            }

            object afterObj;
            try { afterObj = conn.Evaluate(IdempotencyProbe, EvalTimeoutMs); }
            catch (Exception e)
            {
                why = "注入后校验 evaluate 失败：" + CdpConnection.Flatten(e);
                return false;
            }

            string after = Convert.ToString(afterObj);
            bool ok = afterObj != null && after != "undefined" && after != "null";
            if (!ok)
            {
                why = "注入后 window.__CAI_DARK__ 仍为 " + (after ?? "null") +
                      "（脚本执行完但没挂标记，检查 cai-dark.js 结尾是否设置 window.__CAI_DARK__）";
                return false;
            }

            if (lt != null)
            {
                lt.DocumentInjected = true;
                lt.InjectCount++;
            }
            Log.Info(tag + " 注入成功，__CAI_DARK__ = " + after);
            string st = SafeStatus(conn);
            if (st != null) Log.Info(tag + " status = " + CdpConnection.Head(st, 400));
            return true;
        }

        static string SafeStatus(CdpConnection conn)
        {
            try
            {
                string expr = "(function(){try{var d=window.__CAI_DARK__;" +
                              "if(!d)return null;" +
                              "if(typeof d.status==='function')return JSON.stringify(d.status());" +
                              "return 'obj keys='+Object.keys(d).join(',');" +
                              "}catch(e){return 'ERR '+e.message}})()";
                string ex;
                object v = conn.Evaluate(expr, 8000, out ex);
                if (ex != null) return "ERR " + CdpConnection.Head(ex, 200);
                return v != null ? Convert.ToString(v) : "null";
            }
            catch (Exception e) { return "ERR " + CdpConnection.Flatten(e); }
        }

        // ---------------- target 发现与 attach ----------------

        /// <summary>
        /// 在端点上等到至少一个可注入 page，attach 并注入。
        /// 返回 null 表示成功。
        /// </summary>
        public string AttachAndInject(int port, int waitMs, out int attachedCount)
        {
            attachedCount = 0;
            DateTime deadline = DateTime.UtcNow.AddMilliseconds(waitMs);
            string lastErr = null;
            bool loggedWait = false;

            while (!_stop)
            {
                List<TargetInfo> targets = null;
                try { targets = DevToolsPort.List(port, 4000); }
                catch (Exception e)
                {
                    lastErr = "读 /json/list 失败：" + CdpConnection.Flatten(e);
                    Log.Debug(lastErr);
                }

                if (targets != null)
                {
                    foreach (TargetInfo t in targets)
                    {
                        if (!t.IsInjectablePage) continue;

                        bool already;
                        lock (_gate) { already = _live.ContainsKey(t.Id); }
                        if (already) { attachedCount++; continue; }

                        string why = AttachOne(port, t, waitMs);
                        if (why == null) attachedCount++;
                        else lastErr = why;
                    }

                    if (attachedCount > 0) return null;
                }

                if (DateTime.UtcNow >= deadline) break;

                if (!loggedWait && targets != null && targets.Count > 0)
                {
                    Log.Info("已发现 " + targets.Count + " 个 target，但无可注入 page，继续等待 new-page…");
                    loggedWait = true;
                }
                Thread.Sleep(120);
            }

            if (attachedCount > 0) return null;
            return "找不到可注入的 page target（" + waitMs + "ms 内）。" +
                   (lastErr != null ? "最后错误：" + lastErr : "端点正常但 /json/list 里没有 page。") +
                   "\n  判定条件：type=page 且带 webSocketDebuggerUrl。";
        }

        /// <summary>attach 一个 target。返回 null 成功。</summary>
        string AttachOne(int port, TargetInfo t, int waitMs)
        {
            string tag = "[" + t.Id.Substring(0, Math.Min(8, t.Id.Length)) + "]";

            // 不写死 id：每次都现查 ws 地址（/json/list 已给出；万一没给就自己拼）
            string ws = t.WsUrl;
            if (string.IsNullOrEmpty(ws))
                ws = "ws://127.0.0.1:" + port + "/devtools/page/" + t.Id;

            Log.Info(tag + " attach → " + ws + "  url=" + t.Url);

            CdpConnection conn;
            try
            {
                conn = new CdpConnection(ws, AttachTimeoutMs);
            }
            catch (Exception e)
            {
                return tag + " WebSocket 连接失败：" + CdpConnection.Flatten(e) +
                       "（若报『无法连接到远程服务器』，检查是否误设了 Origin 头 —— 见 docs/02 §1）";
            }

            LiveTarget lt = new LiveTarget();
            lt.TargetId = t.Id;
            lt.WsUrl = ws;
            lt.Conn = conn;

            lock (_gate) { _live[t.Id] = lt; }

            // 新执行上下文（导航、iframe 重建）时补注入
            conn.On("Runtime.executionContextCreated", delegate(Dictionary<string, object> prms)
            {
                Dictionary<string, object> ctx = Json.Sub(prms, "context");
                string name = Json.GetS(ctx, "name");
                string origin = Json.GetS(ctx, "origin");

                // 只对主框架默认上下文补：auxData.isDefault == true
                Dictionary<string, object> aux = Json.Sub(ctx, "auxData");
                bool def = aux != null && aux.ContainsKey("isDefault") && Json.Bool(aux["isDefault"]);
                Log.Debug(tag + " executionContextCreated name=" + (name ?? "") +
                          " origin=" + (origin ?? "") + " auxDefault=" + def);
                if (!def) return;
                if (lt.Dead) return;

                string why2;
                Log.Info(tag + " 新执行上下文（默认），补一次注入");
                InjectExisting(conn, tag, lt, out why2);
                if (why2 != null) Log.Warn(tag + " 上下文补注入失败：" + why2);
            });

            string why = InjectInto(conn, tag, lt);
            if (why != null)
            {
                lock (_gate) { _live.Remove(t.Id); }
                try { conn.Dispose(); } catch { }
                return tag + " " + why;
            }

            // 后台盯着连接，死了就从 live 表摘掉，让下一轮 /json/list 重新 attach
            Thread t2 = new Thread(delegate()
            {
                while (!lt.Dead)
                {
                    Thread.Sleep(700);
                    if (conn.IsClosed)
                    {
                        lock (_gate) { _live.Remove(t.Id); }
                        lt.Dead = true;
                        Log.Info(tag + " 连接已关闭，从 live 表移除，等待下一轮重新 attach");
                        break;
                    }
                }
            });
            t2.IsBackground = true;
            t2.Name = "watch-" + tag;
            t2.Start();

            return null;
        }

        // ---------------- 常驻 ----------------

        /// <summary>常驻：循环 /json/list，自动 attach 新 target、重建断开的。</summary>
        public void Watch(int port, int pollMs)
        {
            Log.Info("进入 watch 模式，poll=" + pollMs + "ms（Ctrl+C 退出）");
            int round = 0;
            int curPort = port;
            int staleRounds = 0;
            while (!_stop)
            {
                round++;
                try
                {
                    List<TargetInfo> targets = DevToolsPort.List(curPort, 3000);
                    if (targets != null)
                    {
                        foreach (TargetInfo t in targets)
                        {
                            if (!t.IsInjectablePage) continue;
                            bool already;
                            lock (_gate) { already = _live.ContainsKey(t.Id); }
                            if (already) continue;
                            Log.Info("watch 发现新 target " + t);
                            string why = AttachOne(curPort, t, 8000);
                            if (why != null) Log.Warn("watch attach 失败：" + why);
                        }
                        if (targets.Count > 0) staleRounds = 0;
                    }
                }
                catch (Exception e)
                {
                    // ★ 端口自愈：应用重启后 DevToolsActivePort 会换成新端口（=0 每进程随机），
                    //   死守旧端口会永久失联。连续 2 轮失败就重新解析一次。
                    staleRounds++;
                    string msg = CdpConnection.Flatten(e);
                    if (staleRounds == 2 && PortRefresher != null)
                    {
                        try
                        {
                            int np = PortRefresher();
                            if (np > 0 && np != curPort)
                            {
                                Log.Info("watch 端点失效（" + msg + "），端口自愈 " + curPort + " → " + np);
                                curPort = np;
                                staleRounds = 0;
                            }
                            else if (np > 0)
                            {
                                Log.Debug("watch 端口仍为 " + np + "，继续等待（" + msg + "）");
                            }
                        }
                        catch (Exception re)
                        {
                            Log.Debug("watch 端口重解析未就绪：" + CdpConnection.Flatten(re));
                        }
                    }
                    else
                    {
                        Log.Warn("watch 第 " + round + " 轮失败（port=" + curPort + "）：" + msg);
                    }
                }

                // 分片 sleep，保证能及时响应 _stop
                for (int i = 0; i < pollMs / 100 && !_stop; i++) Thread.Sleep(100);
            }
            Log.Info("watch 退出");
        }

        public void Stop() { _stop = true; }

        /// <summary>
        /// 反向操作：卸掉注册的 new-document 脚本再断开。
        /// 这样常驻进程退出后页面 reload 不会再被注入（便于干净回退对比）。
        /// </summary>
        public void DetachAll()
        {
            LiveTarget[] arr;
            lock (_gate)
            {
                arr = new LiveTarget[_live.Count];
                _live.Values.CopyTo(arr, 0);
                _live.Clear();
            }
            foreach (LiveTarget lt in arr)
            {
                lt.Dead = true;
                if (!string.IsNullOrEmpty(lt.ScriptIdentifier))
                {
                    try
                    {
                        Dictionary<string, object> p = new Dictionary<string, object>();
                        p["identifier"] = lt.ScriptIdentifier;
                        lt.Conn.Send("Page.removeScriptToEvaluateOnNewDocument", p, 3000);
                        Log.Info("已卸掉 new-document 脚本 identifier=" + lt.ScriptIdentifier);
                    }
                    catch (Exception e)
                    {
                        Log.Debug("卸脚本失败（连接可能已断）：" + CdpConnection.Flatten(e));
                    }
                }
                try { lt.Conn.Dispose(); } catch { }
            }
        }

        /// <summary>
        /// --status：读页面里的 __CAI_DARK__ 状态。
        ///
        /// waitMs 是**整体墙钟预算**，不是「每步各给一份」（2026-12-13 实测缺陷）：
        /// 旧实现只在循环顶部看 deadline，单轮里 /json/list 最多 3s + 连接 6s + evaluate 8s
        /// = 17s，两轮就 21s，远超调用方给的 6s，最后被外部硬超时杀掉，
        /// 报出来的却是「页面里没有 __CAI_DARK__」——把超时说成了未注入。
        /// 现在每步的超时都夹到剩余预算内，到点必定返回。
        ///
        /// 结论三分，调用方据此给不同退出码和文案：
        ///   · advertised=true  → 页面里确实有 __CAI_DARK__
        ///   · advertised=false 且 !timedOut → 连上了，页面里确实没有（真的未注入）
        ///   · timedOut=true     → 预算内没拿到结论（端点卡住 / 连接不响应），不等于未注入
        /// </summary>
        public static string ReadStatus(int port, int waitMs, out bool injected, out bool timedOut)
        {
            injected = false;
            timedOut = false;
            DateTime deadline = DateTime.UtcNow.AddMilliseconds(Math.Max(300, waitMs));
            string lastErr = null;

            while (true)
            {
                int remain = (int)(deadline - DateTime.UtcNow).TotalMilliseconds;
                if (remain <= 50) { timedOut = true; break; }

                List<TargetInfo> targets;
                try { targets = DevToolsPort.List(port, Math.Min(3000, remain)); }
                catch (Exception e)
                {
                    lastErr = "读 /json/list 失败：" + CdpConnection.Flatten(e);
                    int nap = Math.Min(150, Math.Max(0, (int)(deadline - DateTime.UtcNow).TotalMilliseconds));
                    if (nap > 0) Thread.Sleep(nap);
                    continue;
                }

                bool triedAny = false;
                foreach (TargetInfo t in targets)
                {
                    if (!t.IsInjectablePage) continue;
                    remain = (int)(deadline - DateTime.UtcNow).TotalMilliseconds;
                    if (remain <= 50) { timedOut = true; break; }

                    triedAny = true;
                    CdpConnection conn = null;
                    try
                    {
                        conn = new CdpConnection(t.WsUrl, Math.Min(6000, remain));
                        remain = (int)(deadline - DateTime.UtcNow).TotalMilliseconds;
                        if (remain <= 50) { timedOut = true; break; }

                        object probeObj = conn.Evaluate(IdempotencyProbe, Math.Min(8000, remain));
                        string probe = Convert.ToString(probeObj);
                        bool present = probeObj != null && probe != "undefined" && probe != "null";

                        // 探针已经给出确定答案，status 只是附加信息；它再慢也不该推翻结论，
                        // 所以给它的预算再压一半，且失败就当没有。
                        string st = null;
                        int stBudget = Math.Min(2000, Math.Max(0, (int)(deadline - DateTime.UtcNow).TotalMilliseconds));
                        if (stBudget > 100) { try { st = SafeStatus(conn); } catch { } }

                        injected = present;
                        return (present ? "INJECTED " : "NOT_INJECTED ") + "target=" + t.Id +
                               " url=" + t.Url + " status=" + (st ?? "null");
                    }
                    catch (Exception e) { lastErr = CdpConnection.Flatten(e); }
                    finally { if (conn != null) try { conn.Dispose(); } catch { } }
                }

                if (!triedAny && targets.Count > 0)
                    lastErr = "有 " + targets.Count + " 个 target 但都不是可注入 page";

                int nap2 = Math.Min(150, Math.Max(0, (int)(deadline - DateTime.UtcNow).TotalMilliseconds));
                if (nap2 <= 0) { timedOut = true; break; }
                Thread.Sleep(nap2);
            }

            if (timedOut)
                return "读状态超时（" + waitMs + "ms 预算内未拿到结论）：" + (lastErr ?? "端点无响应");
            return "读状态失败：" + (lastErr ?? "无 page target");
        }
    }
}
