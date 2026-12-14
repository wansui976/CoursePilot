// cai-dark-inject - CdpConnection.cs
// 极简 CDP 客户端：一条 WebSocket + 一个专用读线程 + id 匹配的同步请求/响应。
// 目标框架 .NET Framework 4.x / C# 5（csc 4.8 实测可用）。

using System;
using System.Collections.Generic;
using System.IO;
using System.Net.WebSockets;
using System.Text;
using System.Threading;
using System.Threading.Tasks;

namespace CaiDark
{
    /// <summary>一个等待中的 CDP 请求。</summary>
    internal class CdpPending
    {
        public readonly ManualResetEventSlim Done = new ManualResetEventSlim(false);
        public Dictionary<string, object> Message;
    }

    public class CdpProtocolException : Exception
    {
        public readonly int Code;
        public CdpProtocolException(string method, int code, string message)
            : base("CDP " + method + " 失败 code=" + code + " message=" + message)
        {
            Code = code;
        }
    }

    /// <summary>
    /// 一条到某个 page/browser target 的 CDP 连接。
    /// 读线程独占 ReceiveAsync，发送用锁串行化（ClientWebSocket 不允许并发发送）。
    /// </summary>
    public class CdpConnection : IDisposable
    {
        readonly ClientWebSocket _ws = new ClientWebSocket();
        readonly object _sendGate = new object();
        readonly object _mapGate = new object();
        readonly Dictionary<int, CdpPending> _pending = new Dictionary<int, CdpPending>();
        readonly Dictionary<string, List<Action<Dictionary<string, object>>>> _handlers =
            new Dictionary<string, List<Action<Dictionary<string, object>>>>();

        Thread _reader;
        int _nextId;
        volatile bool _closed;
        readonly string _url;

        public string Url { get { return _url; } }
        public bool IsClosed { get { return _closed || _ws.State != WebSocketState.Open; } }

        public CdpConnection(string wsUrl, int openTimeoutMs)
        {
            _url = wsUrl;
            try { _ws.Options.KeepAliveInterval = TimeSpan.FromSeconds(15); } catch { }

            Task t = _ws.ConnectAsync(new Uri(wsUrl), CancellationToken.None);
            if (!t.Wait(openTimeoutMs))
                throw new TimeoutException("连接 CDP WebSocket 超时 " + openTimeoutMs + "ms: " + wsUrl);
            if (_ws.State != WebSocketState.Open)
                throw new IOException("CDP WebSocket 未进入 Open 状态: " + _ws.State + " " + wsUrl);

            _reader = new Thread(ReaderLoop);
            _reader.IsBackground = true;
            _reader.Name = "cdp-reader";
            _reader.Start();
        }

        // ---------------- 事件 ----------------

        public void On(string method, Action<Dictionary<string, object>> handler)
        {
            lock (_handlers)
            {
                List<Action<Dictionary<string, object>>> l;
                if (!_handlers.TryGetValue(method, out l))
                {
                    l = new List<Action<Dictionary<string, object>>>();
                    _handlers[method] = l;
                }
                l.Add(handler);
            }
        }

        // ---------------- 发送 ----------------

        /// <summary>发一条 CDP 命令并等响应。响应里的 "error" 会转成 CdpProtocolException。</summary>
        public Dictionary<string, object> Send(string method, Dictionary<string, object> prms, int timeoutMs)
        {
            if (IsClosed) throw new IOException("CDP 连接已关闭，无法发送 " + method);

            int id;
            CdpPending pending = new CdpPending();
            lock (_mapGate)
            {
                id = ++_nextId;
                _pending[id] = pending;
            }

            Dictionary<string, object> msg = new Dictionary<string, object>();
            msg["id"] = id;
            msg["method"] = method;
            if (prms != null) msg["params"] = prms;

            string json = Json.Str(msg);
            try
            {
                byte[] bytes = Encoding.UTF8.GetBytes(json); // 必须 UTF8，脚本正文可能有中文注释
                lock (_sendGate)
                {
                    Task t = _ws.SendAsync(new ArraySegment<byte>(bytes),
                                           WebSocketMessageType.Text, true, CancellationToken.None);
                    if (!t.Wait(timeoutMs))
                    {
                        _closed = true;
                        throw new TimeoutException("发送 " + method + " 超时 " + timeoutMs + "ms（" + bytes.Length + "B）");
                    }
                }
            }
            catch
            {
                lock (_mapGate) { _pending.Remove(id); }
                throw;
            }

            bool ok = pending.Done.Wait(timeoutMs);
            lock (_mapGate) { _pending.Remove(id); }
            if (!ok)
                throw new TimeoutException("等待 " + method + " 响应超时 " + timeoutMs + "ms");

            Dictionary<string, object> resp = pending.Message;
            if (resp == null) throw new IOException(method + " 收到空响应");

            Dictionary<string, object> err = Json.Sub(resp, "error");
            if (err != null)
            {
                int code = Json.GetI(err, "code", -1);
                string m = Json.GetS(err, "message") ?? "";
                string data = Json.GetS(err, "data");
                if (!string.IsNullOrEmpty(data)) m = m + " | " + data;
                throw new CdpProtocolException(method, code, m);
            }
            return resp;
        }

        // ---------------- 便捷封装 ----------------

        public Dictionary<string, object> Send(string method) { return Send(method, null, 10000); }
        public Dictionary<string, object> Send(string method, Dictionary<string, object> prms)
        {
            return Send(method, prms, 10000);
        }

        /// <summary>Runtime.evaluate，强制 returnByValue=true（否则拿到 {type:"object"} 拿不到值）。</summary>
        public object Evaluate(string expression, int timeoutMs, out string exceptionText)
        {
            Dictionary<string, object> p = new Dictionary<string, object>();
            p["expression"] = expression;
            p["returnByValue"] = true;
            p["awaitPromise"] = false;
            p["userGesture"] = false;
            p["allowUnsafeEvalBlockedByCSP"] = true;   // 见 docs/02 §CSP：CDP 求值不受页面 CSP 约束，显式声明意图

            exceptionText = null;
            Dictionary<string, object> resp = Send("Runtime.evaluate", p, timeoutMs);

            Dictionary<string, object> result = Json.Sub(resp, "result");
            if (result == null) return null;

            Dictionary<string, object> exc = Json.Sub(result, "exceptionDetails");
            if (exc != null)
            {
                Dictionary<string, object> eo = Json.Sub(exc, "exception");
                string desc = eo != null ? Json.GetS(eo, "description") : null;
                exceptionText = Json.GetS(exc, "text");
                if (!string.IsNullOrEmpty(desc)) exceptionText = exceptionText + " :: " + desc;
                return null;
            }

            Dictionary<string, object> inner = Json.Sub(result, "result");
            if (inner == null) return null;
            object v;
            if (!inner.TryGetValue("value", out v)) return null;
            return v;
        }

        public object Evaluate(string expression, int timeoutMs)
        {
            string ignored;
            return Evaluate(expression, timeoutMs, out ignored);
        }

        // ---------------- 读线程 ----------------

        void ReaderLoop()
        {
            byte[] buf = new byte[64 * 1024];
            MemoryStream acc = new MemoryStream();
            try
            {
                while (true)
                {
                    Task<WebSocketReceiveResult> t =
                        _ws.ReceiveAsync(new ArraySegment<byte>(buf), CancellationToken.None);
                    if (!t.Wait(60000))
                    {
                        Log.Warn("CDP 读线程 60s 无数据（" + _url + "），继续等待");
                        continue;
                    }
                    WebSocketReceiveResult r = t.Result;

                    if (r.MessageType == WebSocketMessageType.Close)
                    {
                        _closed = true;
                        break;
                    }
                    acc.Write(buf, 0, r.Count);
                    if (!r.EndOfMessage) continue;

                    string text = Encoding.UTF8.GetString(acc.ToArray());
                    acc.SetLength(0);
                    if (text.Length == 0) continue;
                    SafeDispatch(text);
                }
            }
            catch (Exception e)
            {
                if (!_closed) Log.Warn("CDP 读线程异常（" + _url + "）：" + Flatten(e));
            }
            finally
            {
                _closed = true;
                FailAllPending("CDP 连接已关闭：" + _url);
            }
        }

        void SafeDispatch(string text)
        {
            try { Dispatch(text); }
            catch (Exception e) { Log.Warn("CDP 消息解析失败：" + Flatten(e) + " 原文前 200 字符：" + Head(text, 200)); }
        }

        void Dispatch(string text)
        {
            Dictionary<string, object> msg = Json.Obj(text);
            if (msg == null) return;

            object idObj;
            if (msg.TryGetValue("id", out idObj) && idObj != null)
            {
                int id;
                try { id = Convert.ToInt32(idObj); }
                catch { return; }

                CdpPending p = null;
                lock (_mapGate)
                {
                    if (_pending.TryGetValue(id, out p)) _pending.Remove(id);
                }
                if (p != null)
                {
                    p.Message = msg;
                    try { p.Done.Set(); } catch { }
                }
                return;
            }

            string method = Json.GetS(msg, "method");
            if (string.IsNullOrEmpty(method)) return;

            Action<Dictionary<string, object>>[] handlers = null;
            lock (_handlers)
            {
                List<Action<Dictionary<string, object>>> l;
                if (_handlers.TryGetValue(method, out l)) handlers = l.ToArray();
            }
            if (handlers == null) return;

            Dictionary<string, object> prms = Json.Sub(msg, "params");

            // 必须在别的线程上跑回调：读线程是唯一能 Receive 的线程。
            // 若回调里发 CDP 请求（如 Runtime.evaluate）并等响应，在读线程上执行会自锁死
            // —— 响应永远读不到，请求超时。实测踩过（Runtime.enable 触发的
            // executionContextCreated 回调里补注入，导致 Runtime.enable 本身超时 10s）。
            foreach (Action<Dictionary<string, object>> h in handlers)
            {
                Action<Dictionary<string, object>> Handler = h;
                object[] bag = new object[] { Handler, prms, method };
                ThreadPool.QueueUserWorkItem(delegate(object state)
                {
                    object[] b = (object[])state;
                    try { ((Action<Dictionary<string, object>>)b[0])((Dictionary<string, object>)b[1]); }
                    catch (Exception e) { Log.Warn("CDP 事件处理 " + b[2] + " 抛异常：" + Flatten(e)); }
                }, bag);
            }
        }

        void FailAllPending(string why)
        {
            KeyValuePair<int, CdpPending>[] snapshot;
            lock (_mapGate)
            {
                snapshot = new KeyValuePair<int, CdpPending>[_pending.Count];
                int i = 0;
                foreach (KeyValuePair<int, CdpPending> kv in _pending) snapshot[i++] = kv;
            }
            foreach (KeyValuePair<int, CdpPending> kv in snapshot)
            {
                if (kv.Value.Message == null)
                {
                    Dictionary<string, object> fake = new Dictionary<string, object>();
                    fake["id"] = kv.Key;
                    Dictionary<string, object> err = new Dictionary<string, object>();
                    err["code"] = -32000;
                    err["message"] = why;
                    fake["error"] = err;
                    kv.Value.Message = fake;
                }
                try { kv.Value.Done.Set(); } catch { }
            }
        }

        // ---------------- 工具 ----------------

        public static string Flatten(Exception e)
        {
            StringBuilder sb = new StringBuilder();
            Exception cur = e;
            int depth = 0;
            while (cur != null && depth < 5)
            {
                if (depth > 0) sb.Append(" <- ");
                sb.Append(cur.GetType().Name).Append(": ").Append(cur.Message);
                cur = cur.InnerException;
                depth++;
            }
            return sb.ToString();
        }

        public static string Head(string s, int n)
        {
            if (s == null) return "";
            if (s.Length <= n) return s;
            return s.Substring(0, n) + "…";
        }

        public void Dispose()
        {
            _closed = true;
            try
            {
                if (_ws.State == WebSocketState.Open)
                {
                    Task t = _ws.CloseAsync(WebSocketCloseStatus.NormalClosure, "bye", CancellationToken.None);
                    t.Wait(1500);
                }
            }
            catch { }
            try { _ws.Dispose(); } catch { }
        }
    }
}
