// 跑 JavaScript：用户的代码当成一个普通脚本载进来（不是模块，和课上写的一样，报错带行号）。
importScripts("/io.js");
(() => {
  "use strict";
  const io = self.__io;
  delete self.__io;
  const native = {
    setTimeout: self.setTimeout.bind(self),
    clearTimeout: self.clearTimeout.bind(self),
    setInterval: self.setInterval.bind(self),
    clearInterval: self.clearInterval.bind(self),
  };

  // ---- 打印 ----
  const isPlain = (value) => {
    const proto = Object.getPrototypeOf(value);
    return proto === null || proto === Object.prototype;
  };
  const quote = (text) => {
    const mark = !text.includes("'") ? "'" : !text.includes('"') ? '"' : "'";
    const body = text.replace(/\\/g, "\\\\").replace(/\n/g, "\\n");
    return mark + (mark === "'" ? body.replace(/'/g, "\\'") : body) + mark;
  };
  const key = (name) => (/^[A-Za-z_$][\w$]*$/.test(name) ? name : quote(name));

  function show(value, depth, seen) {
    switch (typeof value) {
      case "string":
        return depth < 0 ? value : quote(value);
      case "bigint":
        return `${value}n`;
      case "symbol":
        return value.toString();
      case "function": {
        const kind = /^class\b/.test(Function.prototype.toString.call(value)) ? "class" : "Function:";
        return value.name ? `[${kind} ${value.name}]` : kind === "class" ? "[class]" : "[Function (anonymous)]";
      }
      case "object":
        break;
      default:
        return Object.is(value, -0) ? "-0" : String(value);
    }
    if (value === null) return "null";
    if (seen.includes(value)) return "[Circular]";
    if (value instanceof Error) return errorText(value);
    if (value instanceof Date) return Number.isNaN(value.getTime()) ? "Invalid Date" : value.toISOString();
    if (value instanceof RegExp) return String(value);
    const array = Array.isArray(value) || (ArrayBuffer.isView(value) && !(value instanceof DataView));
    const name = value.constructor?.name;
    if (depth >= 3) return array ? "[Array]" : `[${name || "Object"}]`;
    const inner = [...seen, value];
    const next = depth < 0 ? 1 : depth + 1;
    const parts = [];
    let head = "";
    let open = "{";
    let close = "}";
    if (array) {
      open = "[";
      close = "]";
      if (!Array.isArray(value)) head = `${name}(${value.length}) `;
      let holes = 0;
      const closeHoles = () => {
        if (holes) parts.push(`<${holes} empty item${holes > 1 ? "s" : ""}>`);
        holes = 0;
      };
      const count = Math.min(value.length, 100);
      for (let i = 0; i < count; i += 1) {
        if (i in value) {
          closeHoles();
          parts.push(show(value[i], next, inner));
        } else holes += 1;
      }
      closeHoles();
      if (value.length > count) parts.push(`... ${value.length - count} more items`);
    } else if (value instanceof Map) {
      head = `Map(${value.size}) `;
      for (const [k, v] of [...value].slice(0, 100)) parts.push(`${show(k, next, inner)} => ${show(v, next, inner)}`);
    } else if (value instanceof Set) {
      head = `Set(${value.size}) `;
      for (const v of [...value].slice(0, 100)) parts.push(show(v, next, inner));
    } else if (value instanceof Promise) head = "Promise ";
    else if (!isPlain(value) && name) head = `${name} `;
    else if (Object.getPrototypeOf(value) === null) head = "[Object: null prototype] ";
    if (!array) {
      for (const k of Object.keys(value).slice(0, 100)) {
        const field = Object.getOwnPropertyDescriptor(value, k);
        parts.push(`${key(k)}: ${field?.get ? "[Getter]" : show(field?.value, next, inner)}`);
      }
    }
    if (parts.length === 0) return `${head}${open}${close}`;
    const line = `${head}${open} ${parts.join(", ")} ${close}`;
    if (line.length <= 76 && !line.includes("\n")) return line;
    // 一长串短的（数字、短字）几个一行排，别一个数占一行。
    const more = array && parts[parts.length - 1].startsWith("... ") ? parts.pop() : null;
    if (array && parts.every((part) => part.length <= 8)) {
      const width = Math.max(...parts.map((part) => part.length));
      const per = Math.max(1, Math.floor(72 / (width + 2)));
      const rows = [];
      for (let i = 0; i < parts.length; i += per)
        rows.push(`  ${parts.slice(i, i + per).map((part) => part.padStart(width)).join(", ")}`);
      if (more) rows.push(`  ${more}`);
      return `${head}${open}\n${rows.join(",\n")}\n${close}`;
    }
    if (more) parts.push(more);
    return `${head}${open}\n${parts.map((part) => `  ${part.replace(/\n/g, "\n  ")}`).join(",\n")}\n${close}`;
  }

  const errorText = (error) => `${error.name || "Error"}${error.message ? `: ${error.message}` : ""}`;

  /** 和 Node 一样：第一个参数里的 %s %d %i %f %j %o %O 用后面的填。 */
  function format(args) {
    const rest = [...args];
    const out = [];
    if (typeof rest[0] === "string" && rest.length > 1 && /%[sdifjoOc%]/.test(rest[0])) {
      const template = rest.shift();
      out.push(
        template.replace(/%([sdifjoOc%])/g, (whole, type) => {
          if (type === "%") return "%";
          if (rest.length === 0) return whole;
          const value = rest.shift();
          if (type === "c") return "";
          if (type === "s") return typeof value === "string" ? value : show(value, 0, []);
          if (type === "d") return typeof value === "bigint" ? `${value}n` : String(Number(value));
          if (type === "i") return String(Number.parseInt(value, 10));
          if (type === "f") return String(Number.parseFloat(value));
          if (type === "j") return JSON.stringify(value);
          return show(value, 0, []);
        }),
      );
    }
    for (const value of rest) out.push(show(value, -1, []));
    return out.join(" ");
  }

  let indent = "";
  const print = (stream, args) => io.write(stream, `${indent}${format(args).replace(/\n/g, `\n${indent}`)}\n`);
  const counts = new Map();
  const clocks = new Map();

  function table(data) {
    if (typeof data !== "object" || data === null) return print("out", [data]);
    const rows = Object.entries(data);
    const columns = [];
    let values = false;
    for (const [, row] of rows) {
      if (typeof row === "object" && row !== null) {
        for (const name of Object.keys(row)) if (!columns.includes(name)) columns.push(name);
      } else values = true;
    }
    const head = ["(index)", ...columns, ...(values ? ["Values"] : [])];
    const body = rows.map(([index, row]) => {
      const nested = typeof row === "object" && row !== null;
      return [
        index,
        ...columns.map((name) => (nested && name in row ? show(row[name], 1, []) : "")),
        ...(values ? [nested ? "" : show(row, 1, [])] : []),
      ];
    });
    // 中日韩字占两格，列才对得齐。
    const width = (text) => [...text].reduce((sum, ch) => sum + (/[\u1100-\u115f\u2e80-\uffdc]/.test(ch) ? 2 : 1), 0);
    const sizes = head.map((name, i) => Math.max(width(name), ...body.map((row) => width(row[i]))));
    const line = (cells) => cells.map((cell, i) => cell + " ".repeat(sizes[i] - width(cell))).join("  ").trimEnd();
    io.write("out", `${[line(head), sizes.map((n) => "-".repeat(n)).join("  "), ...body.map(line)].join("\n")}\n`);
  }

  self.console = {
    log: (...args) => print("out", args),
    info: (...args) => print("out", args),
    debug: (...args) => print("out", args),
    dir: (value) => print("out", [value]),
    warn: (...args) => print("err", args),
    error: (...args) => print("err", args),
    trace: (...args) => print("err", ["Trace:", ...args]),
    assert: (ok, ...args) => {
      if (!ok) print("err", args.length ? ["Assertion failed:", ...args] : ["Assertion failed"]);
    },
    table,
    group: (...args) => {
      if (args.length) print("out", args);
      indent += "  ";
    },
    groupCollapsed: (...args) => self.console.group(...args),
    groupEnd: () => {
      indent = indent.slice(2);
    },
    count: (label = "default") => {
      counts.set(label, (counts.get(label) ?? 0) + 1);
      print("out", [`${label}: ${counts.get(label)}`]);
    },
    countReset: (label = "default") => counts.delete(label),
    time: (label = "default") => clocks.set(label, performance.now()),
    timeLog: (label = "default") => print("out", [`${label}: ${(performance.now() - (clocks.get(label) ?? 0)).toFixed(3)}ms`]),
    timeEnd: (label = "default") => {
      self.console.timeLog(label);
      clocks.delete(label);
    },
    clear: () => {},
  };

  // ---- 联网：真正挡住它的是 CSP，这里只是让报错说人话 ----
  const offline = () => new Error("这里的代码不能联网");
  self.fetch = () => Promise.reject(offline());
  for (const name of ["XMLHttpRequest", "WebSocket", "EventSource", "WebTransport"]) {
    self[name] = class {
      constructor() {
        throw offline();
      }
    };
  }

  // ---- 什么时候算跑完：脚本走到底，而且没有还没到点的定时器 ----
  const live = new Set();
  let started = false;
  let ended = false;
  const end = (detail) => {
    if (ended) return;
    ended = true;
    io.end(detail);
  };
  const idle = () => started && live.size === 0;
  const reject = Promise.reject.bind(Promise);
  const SENTINEL = {};
  /** `threw`：刚报过错。错误由外面的 onerror 收尾，等它一会儿；用户自己接住了的才轮到这里。 */
  const settle = (threw = false) => {
    // 隔一轮再看：刚排进来的 Promise 回调可能又设了定时器。
    native.setTimeout(
      () => {
        if (ended || !idle()) return;
        // 没接住的 Promise 几时报，各家不一样（Chromium 比这个定时器还晚）。它们按先后报，
        // 所以自己也扔一个排在后面：轮到它了，前面的就都报过了。
        void reject(SENTINEL);
        native.setTimeout(() => idle() && end(), 1000);
      },
      threw ? 300 : 0,
    );
  };
  const call = (task, args) => {
    if (typeof task === "function") task(...args);
    else (0, eval)(String(task));
  };
  self.setTimeout = (task, ms, ...args) => {
    const id = native.setTimeout(() => {
      let threw = true;
      try {
        call(task, args);
        threw = false;
      } finally {
        // 回调里报错的话，还攒着的那点输出先发出去。
        io.flush();
        live.delete(id);
        settle(threw);
      }
    }, ms);
    live.add(id);
    return id;
  };
  self.setInterval = (task, ms, ...args) => {
    const id = native.setInterval(() => {
      try {
        call(task, args);
      } finally {
        io.flush();
      }
    }, ms);
    live.add(id);
    return id;
  };
  self.clearTimeout = self.clearInterval = (id) => {
    native.clearTimeout(id);
    native.clearInterval(id);
    if (live.delete(id)) settle();
  };

  self.addEventListener("unhandledrejection", (event) => {
    event.preventDefault();
    if (event.reason === SENTINEL) {
      event.stopImmediatePropagation();
      if (idle()) end();
      return;
    }
    const reason = event.reason;
    end({ error: reason instanceof Error ? `Uncaught (in promise) ${errorText(reason)}` : `Uncaught (in promise) ${show(reason, 0, [])}` });
  });

  // ---- 编程题：跑完再一条条对 ----
  const evaluate = self.eval;

  function same(got, want) {
    if (Object.is(got, want) || got === want) return true;
    if (typeof got === "number" && typeof want === "number") {
      return Math.abs(got - want) <= 1e-9 + 1e-6 * Math.max(Math.abs(got), Math.abs(want));
    }
    if (typeof got !== "object" || typeof want !== "object" || !got || !want) return false;
    if (Object.getPrototypeOf(got) !== Object.getPrototypeOf(want)) return false;
    if (got instanceof Date) return got.getTime() === want.getTime();
    if (got instanceof Map || got instanceof Set) return got.size === want.size && same([...got], [...want]);
    const keys = Object.keys(want);
    return Object.keys(got).length === keys.length && keys.every((k) => Object.hasOwn(got, k) && same(got[k], want[k]));
  }

  async function judge(tests) {
    for (const { call, expect } of tests) {
      try {
        const want = await evaluate(`(${expect}\n)`);
        const got = await evaluate(`(${call}\n)`);
        io.check({ ok: same(got, want), got: show(got, 0, []) });
      } catch (error) {
        io.check({ ok: false, error: error instanceof Error ? errorText(error) : show(error, 0, []) });
      }
    }
  }

  io.onRun(({ code, stdin, check }) => {
    const input = stdin ? stdin.replace(/\r\n?/g, "\n").replace(/\n$/, "").split("\n") : [];
    self.prompt = (question = "") => {
      const answer = input.length ? input.shift() : null;
      io.write("out", `${question}${answer ?? ""}\n`);
      return answer;
    };
    self.alert = (text = "") => io.write("out", `${text}\n`);
    const url = URL.createObjectURL(new Blob([code], { type: "text/javascript" }));
    try {
      // 出错不接：让它冒出去，外面的 onerror 才拿得到行号。
      importScripts(url);
    } finally {
      URL.revokeObjectURL(url);
      io.flush();
    }
    const finish = () => {
      started = true;
      settle();
    };
    if (check) void judge(check.tests).then(finish);
    else finish();
  });
  io.ready();
})();
