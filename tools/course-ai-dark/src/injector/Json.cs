// cai-dark-inject - Json.cs
// 用 System.Web.Extensions 的 JavaScriptSerializer 做 JSON 读写：
// 对象 -> Dictionary<string,object>，数组 -> object[]，数字 -> int/decimal，布尔 -> bool。
// 目标框架 .NET Framework 4.x / C# 5。

using System;
using System.Collections.Generic;
using System.Web.Script.Serialization;

namespace CaiDark
{
    public static class Json
    {
        static readonly JavaScriptSerializer Ser = new JavaScriptSerializer();

        static Json()
        {
            Ser.MaxJsonLength = int.MaxValue;
            Ser.RecursionLimit = 200;
        }

        public static string Str(object o)
        {
            if (o == null) return "null";
            return Ser.Serialize(o);
        }

        public static object Parse(string s)
        {
            if (string.IsNullOrEmpty(s)) return null;
            return Ser.DeserializeObject(s);
        }

        public static Dictionary<string, object> Obj(string s)
        {
            return Parse(s) as Dictionary<string, object>;
        }

        public static Dictionary<string, object> Sub(Dictionary<string, object> d, string key)
        {
            if (d == null) return null;
            object v;
            if (!d.TryGetValue(key, out v)) return null;
            return v as Dictionary<string, object>;
        }

        public static string GetS(Dictionary<string, object> d, string key)
        {
            if (d == null) return null;
            object v;
            if (!d.TryGetValue(key, out v) || v == null) return null;
            string s = v as string;
            return s ?? v.ToString();
        }

        public static int GetI(Dictionary<string, object> d, string key, int fallback)
        {
            if (d == null) return fallback;
            object v;
            if (!d.TryGetValue(key, out v) || v == null) return fallback;
            try { return Convert.ToInt32(v); } catch { return fallback; }
        }

        public static bool Bool(object o)
        {
            if (o == null) return false;
            if (o is bool) return (bool)o;
            if (o is string) return string.Equals((string)o, "true", StringComparison.OrdinalIgnoreCase);
            return false;
        }

        /// <summary>安全取 r["result"]["value"]，失败返回 null。</summary>
        public static object DeepValue(Dictionary<string, object> r, string a, string b)
        {
            Dictionary<string, object> x = Sub(r, a);
            if (x == null) return null;
            object v;
            if (!x.TryGetValue(b, out v)) return null;
            return v;
        }
    }
}
