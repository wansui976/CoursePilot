// 几种 Worker 共用：接上专用通道、攒着往外发输出、够数就停。
// 都关在闭包里；它们取走 `self.__io` 就删掉，用户的代码碰不到。
self.__io = (() => {
  "use strict";
  let port = null;
  let onrun = null;
  let onprepare = null;
  let ready = false;
  let items = [];
  let size = 0;
  let last = 0;
  let timer = 0;
  let chars = 0;
  let lines = 0;
  let maxChars = Infinity;
  let maxLines = Infinity;
  let images = 0;
  let maxImages = Infinity;
  let full = false;
  /** 已经发了几条：开头这么多条一写就发，后面死循环也丢不了；再多才攒着发。 */
  let sent = 0;
  const EAGER = 1000;
  const later = self.setTimeout.bind(self);
  const cancel = self.clearTimeout.bind(self);
  const now = () => performance.now();

  const send = (message) => port?.postMessage(message);

  function flush() {
    cancel(timer);
    timer = 0;
    last = now();
    if (items.length === 0) return;
    const batch = items;
    items = [];
    size = 0;
    sent += 1;
    send({ t: "out", items: batch });
  }

  /** 记一段输出。死循环里定时器轮不到，所以每次写都看要不要马上发。 */
  function write(stream, text) {
    if (full || !text) return;
    let part = String(text);
    let breaks = 0;
    for (let i = 0; i < part.length; i += 1) {
      if (part.charCodeAt(i) !== 10) continue;
      breaks += 1;
      if (lines + breaks >= maxLines) {
        part = part.slice(0, i + 1);
        full = true;
        break;
      }
    }
    if (chars + part.length >= maxChars) {
      part = part.slice(0, maxChars - chars);
      full = true;
    }
    lines += breaks;
    chars += part.length;
    const tail = items[items.length - 1];
    if (tail && tail[0] === stream) tail[1] += part;
    else items.push([stream, part]);
    size += part.length;
    if (full) {
      flush();
      send({ t: "full" });
    } else if (sent < EAGER || size > 8192 || now() - last > 60) flush();
    else if (!timer) timer = later(flush, 40);
  }

  /** 一张结果表（SQL、pandas）：行数、字数和打印的一起算。 */
  function table(columns, rows, more) {
    if (full) return;
    flush();
    lines += rows.length + 1;
    for (const row of [columns, ...rows]) for (const text of row) chars += text?.length ?? 0;
    send({ t: "table", columns, rows, more });
    if (lines >= maxLines || chars >= maxChars) {
      full = true;
      send({ t: "full" });
    }
  }

  /** 一张图：PNG 的 base64。 */
  function image(png) {
    if (full) return;
    flush();
    images += 1;
    send({ t: "image", png });
    if (images >= maxImages) {
      full = true;
      send({ t: "full" });
    }
  }

  /** 一条测试的结果（编程题）。 */
  function check({ ok, got = null, error = null, line = 0, want = null }) {
    flush();
    const short = (text) => (text != null && text.length > 1000 ? `${text.slice(0, 1000)}…` : text);
    send({ t: "check", ok: ok === true, got: short(got), error: short(error), line, want });
  }

  self.addEventListener("message", (event) => {
    if (event.data?.t !== "init" || port) return;
    port = event.ports[0];
    port.onmessage = ({ data }) => {
      if (data?.t === "prepare") {
        void Promise.resolve(onprepare?.(data)).then(() => send({ t: "prepared" }));
        return;
      }
      if (data?.t !== "run") return;
      maxChars = data.maxChars;
      maxLines = data.maxLines;
      maxImages = data.maxImages;
      last = now();
      onrun?.(data);
    };
    if (ready) send({ t: "ready" });
  });

  return {
    write,
    table,
    image,
    check,
    flush,
    onRun(handler) {
      onrun = handler;
    },
    /** 跑之前先载入几个包（Python）：它做完才开始算时间。 */
    onPrepare(handler) {
      onprepare = handler;
    },
    /** 环境装好了：从这时起才开始算时间。 */
    ready() {
      ready = true;
      send({ t: "ready" });
    },
    end(detail = {}) {
      flush();
      send({ t: "end", ...detail });
    },
  };
})();
