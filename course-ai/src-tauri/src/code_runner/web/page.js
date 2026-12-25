// 跑代码的隐藏窗口里唯一的页面。它自己不跑用户的代码：每次起一个 Worker 去跑，
// 到点、输出太多、用户点停就把 Worker 掐掉。Worker 里没有 DOM，也没有 Tauri 注入的任何东西；
// 联网由 CSP 挡住（见 code_runner/mod.rs）。
//
// 后端用 eval 调 __code.run / __code.stop，结果经 POST /report 一条条报回去。
(() => {
  "use strict";
  const WORKERS = { js: "/js-worker.js", python: "/py-worker.js", sql: "/sql-worker.js" };
  let current = null;
  /** 提前起好的 Python（加载要一两秒，带上几个包要好几秒）：跑完一次就备一个，下次点了就能跑。 */
  let spare = null;
  let queue = Promise.resolve();

  function report(id, event) {
    const body = JSON.stringify({ id, ...event });
    queue = queue.then(() => fetch("/report", { method: "POST", body })).catch(() => {});
  }

  /** 起一个 Worker，和它之间另开一条专用通道：用户的代码自己调 postMessage 到不了这里。 */
  function spawn(lang) {
    const worker = new Worker(WORKERS[lang]);
    const { port1, port2 } = new MessageChannel();
    const made = { lang, worker, port: port1, ready: false, failed: null, onevent: null, packages: new Set(), loading: 0 };
    port1.onmessage = ({ data }) => {
      if (data?.t === "ready") made.ready = true;
      if (data?.t === "prepared") made.loading -= 1;
      made.onevent?.(data);
    };
    worker.onerror = (event) => {
      event.preventDefault();
      made.failed = {
        t: "end",
        error: String(event.message || "Worker 出错了"),
        line: Number(event.lineno) || 0,
        file: String(event.filename || ""),
      };
      made.onevent?.(made.failed);
    };
    worker.postMessage({ t: "init" }, [port2]);
    return made;
  }

  /** 让 Python 先载入这几个包；载入过的不再说。 */
  function prepare(made, packages) {
    const lacking = packages.filter((name) => !made.packages.has(name));
    if (lacking.length === 0) return;
    for (const name of lacking) made.packages.add(name);
    made.loading += 1;
    made.port.postMessage({ t: "prepare", packages: lacking });
  }

  function discard(made) {
    if (!made) return;
    made.onevent = null;
    made.port.close();
    made.worker.terminate();
  }

  /** Worker 一写就发过来，这里攒一小会儿再报，省得一行一个请求。 */
  function flush(run) {
    clearTimeout(run.flushing);
    run.flushing = 0;
    if (run.pending.length === 0) return;
    report(run.id, { t: "out", items: run.pending });
    run.pending = [];
  }

  function finish(run, end) {
    if (current !== run) return;
    current = null;
    clearTimeout(run.timer);
    flush(run);
    discard(run.made);
    report(run.id, { t: "end", ms: run.startedAt ? Math.round(performance.now() - run.startedAt) : 0, ...end });
    // 停掉的、超时的都换新的；Worker 每次用完就丢，两次运行之间不共用变量。
    if (run.lang === "python" && !spare) {
      spare = spawn("python");
      // 多半还是改两笔再跑同一段：用到的包也先载好。
      prepare(spare, run.packages);
    }
  }

  /** Worker 给的表收拾成规矩的样子，不信它给的形状。 */
  function tableOf({ columns, rows, more }) {
    const row = (cells) => Array.from(cells ?? [], (cell) => (cell == null ? null : String(cell)));
    return { columns: row(columns).map((name) => name ?? ""), rows: Array.from(rows ?? [], row), more: more === true };
  }

  function run({ id, lang, code, stdin, before, check, packages, limitMs, maxChars, maxLines, maxImages }) {
    if (current) finish(current, { status: "stopped" });
    let made = null;
    if (lang === "python" && spare) {
      if (spare.failed) discard(spare);
      else made = spare;
      spare = null;
    }
    made ??= spawn(lang);
    prepare(made, packages);
    const one = { id, lang, made, packages, timer: 0, startedAt: 0, pending: [], flushing: 0 };
    current = one;
    // Worker 自己会在够数时停下；这里再数一遍，不靠它自觉。
    let messages = 0;
    let chars = 0;
    let images = 0;

    /** 环境和包都载入了才开始算时间。 */
    const begin = () => {
      if (one.startedAt || !made.ready || made.loading > 0) return;
      one.startedAt = performance.now();
      report(id, { t: "start" });
      one.timer = setTimeout(() => finish(one, { status: "timeout" }), limitMs);
      made.port.postMessage({ t: "run", code, stdin, before, check, maxChars, maxLines, maxImages });
    };

    made.onevent = (data) => {
      if (current !== one || !data) return;
      messages += 1;
      if (messages > 20000) {
        finish(one, { status: "full" });
        return;
      }
      switch (data.t) {
        case "ready":
        case "prepared":
          begin();
          break;
        case "out": {
          const items = Array.isArray(data.items) ? data.items : [];
          for (const [name, text] of items) {
            const stream = name === "err" ? "err" : "out";
            const part = String(text);
            chars += part.length;
            const tail = one.pending[one.pending.length - 1];
            if (tail && tail[0] === stream) tail[1] += part;
            else one.pending.push([stream, part]);
          }
          if (chars > maxChars * 2) finish(one, { status: "full" });
          else if (!one.flushing) one.flushing = setTimeout(() => flush(one), 40);
          break;
        }
        case "table": {
          const table = tableOf(data);
          for (const cells of [table.columns, ...table.rows]) for (const cell of cells) chars += cell?.length ?? 0;
          if (chars > maxChars * 2) {
            finish(one, { status: "full" });
            break;
          }
          flush(one);
          report(id, { t: "table", ...table });
          break;
        }
        case "image":
          images += 1;
          if (images > maxImages) {
            finish(one, { status: "full" });
            break;
          }
          flush(one);
          report(id, { t: "image", png: String(data.png) });
          break;
        case "check": {
          const short = (text) => (text == null ? null : String(text).slice(0, 2000));
          flush(one);
          report(id, {
            t: "check",
            ok: data.ok === true,
            got: short(data.got),
            error: short(data.error),
            line: Number(data.line) || null,
            want: data.want ? tableOf(data.want) : null,
          });
          break;
        }
        case "full":
          finish(one, { status: "full" });
          break;
        case "end":
          finish(one, {
            status: data.error ? "error" : "ok",
            error: data.error ? String(data.error).slice(0, 20000) : null,
            line: Number(data.line) || 0,
            missing: data.missing ? String(data.missing).slice(0, 200) : null,
            prepared: Array.from(data.prepared ?? [], String).slice(0, 50),
          });
          break;
        default:
      }
    };
    if (made.failed) made.onevent(made.failed);
    else begin();
  }

  window.__code = {
    run,
    stop(id) {
      if (current && current.id === id) finish(current, { status: "stopped" });
    },
  };
  report(0, { t: "hello" });
})();
