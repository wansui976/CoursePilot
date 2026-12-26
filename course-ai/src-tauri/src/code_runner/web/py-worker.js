// 跑 Python：Pyodide（CPython 编成 WebAssembly）。文件都在本机，由应用自己的协议给。
importScripts("/io.js", "/pyodide/pyodide.js");
(() => {
  "use strict";
  const io = self.__io;
  delete self.__io;
  const later = self.setTimeout.bind(self);

  const OFFLINE = "这里的代码不能联网";
  // 用户那段代码在哪个文件：报错里只留它自己的几层。
  const FILE = "main.py";
  const FONT = "/chinese-font";
  const SETUP = `
import ast, asyncio, sys
import js
from pyodide.code import CodeRunner

class __Await(ast.NodeTransformer):
    """顶层的 asyncio.run(x) 换成 await x：有的 WebView 里 Python 没法停下来等协程。"""
    def visit_FunctionDef(self, node):
        return node
    visit_AsyncFunctionDef = visit_ClassDef = visit_Lambda = visit_FunctionDef
    visit_ListComp = visit_SetComp = visit_DictComp = visit_GeneratorExp = visit_FunctionDef
    def visit_Call(self, node):
        self.generic_visit(node)
        run = node.func
        if (isinstance(run, ast.Attribute) and run.attr == "run" and isinstance(run.value, ast.Name)
                and run.value.id == "asyncio" and len(node.args) == 1 and not node.keywords
                and not isinstance(node.args[0], ast.Starred)):
            return ast.copy_location(ast.Await(node.args[0]), node)
        return node

def __offline(*args, **kwargs):
    raise OSError(${JSON.stringify(OFFLINE)})

def __block_network():
    # 真正挡住联网的是 CSP；不换掉的话，socket 会一直等到超时。
    import socket
    socket.getaddrinfo = socket.create_connection = socket.gethostbyname = __offline
    socket.socket.connect = socket.socket.connect_ex = socket.socket.sendto = __offline

def __notebook(source):
    # 从 Jupyter 里抄来的「%matplotlib inline」：这里用不上，换掉，行号不变。
    import re
    return re.sub(r"(?m)^([ \\t]*)%(matplotlib|config)\\b.*$", r"\\1pass", source)

async def __coursepilot_run(source, scope, echo=True):
    source = __notebook(source)
    # 一行一行地给：死循环停掉时，前面打印的都还在。
    for stream in (sys.stdout, sys.stderr):
        if hasattr(stream, "reconfigure"):
            stream.reconfigure(line_buffering=True)
    if any(name in source for name in ("socket", "http", "urllib", "requests", "ssl", "asyncio")):
        __block_network()
    runner = CodeRunner(source, filename=${JSON.stringify(FILE)}, flags=ast.PyCF_ALLOW_TOP_LEVEL_AWAIT)
    runner.ast = ast.fix_missing_locations(__Await().visit(runner.ast))
    packages = sys.modules.get("coursepilot_packages")
    try:
        value = await runner.compile().run_async(scope)
        # 只排上队、没人等的任务，等它们做完再算跑完。
        me = asyncio.current_task()
        while True:
            rest = [task for task in asyncio.all_tasks() if task is not me and not task.done()]
            if not rest:
                break
            await asyncio.wait(rest)
        if echo and value is not None and not (packages and packages.show(value)):
            print(repr(value))
    finally:
        # 没写 plt.show() 的、画到一半出错的，图也给看。
        if packages:
            packages.show_figures()

# ---- 编程题：跑完再一条条对 ----

def __same(got, want):
    import math
    packages = sys.modules.get("coursepilot_packages")
    verdict = packages.same(got, want) if packages else None
    if verdict is not None:
        return verdict
    if isinstance(got, float) or isinstance(want, float):
        try:
            return bool(got == want) or math.isclose(got, want, rel_tol=1e-6, abs_tol=1e-9)
        except TypeError:
            return False
    if isinstance(want, (list, tuple)) and type(got) is type(want):
        return len(got) == len(want) and all(map(__same, got, want))
    if isinstance(want, dict) and isinstance(got, dict):
        return got.keys() == want.keys() and all(__same(got[key], want[key]) for key in want)
    return bool(got == want)

async def __program(source, text):
    """读输入、打印结果的程序：从头跑一遍，返回打印的全部内容。"""
    import contextlib, io
    class Printed(io.StringIO):
        def write(self, text):
            if self.tell() > 100_000:
                raise RuntimeError("打印得太多了")
            return super().write(text)
    stdin, printed, real = io.StringIO(text), Printed(), sys.stdin
    def ask(prompt=""):
        # 提示语不算打印的内容：题目没说提示语怎么写。
        line = stdin.readline()
        if not line:
            raise EOFError("EOF when reading a line")
        return line.removesuffix("\\n")
    sys.stdin = stdin
    try:
        with contextlib.redirect_stdout(printed):
            await __coursepilot_run(source, {"__name__": "__main__", "__builtins__": __builtins__, "input": ask}, False)
    except SystemExit:
        pass
    finally:
        sys.stdin = real
    return printed.getvalue()

async def __coursepilot_judge(source, scope, tests, report):
    import inspect, json, traceback
    tests = json.loads(tests)
    if any(test.get("input") is not None for test in tests):
        # 写错了语法就别一条条报了。
        compile(__notebook(source), ${JSON.stringify(FILE)}, "exec", ast.PyCF_ALLOW_TOP_LEVEL_AWAIT)
    else:
        try:
            await __coursepilot_run(source, scope, False)
        except SystemExit:
            pass
    # 应该等于的那一半是出题时写的，认得 np、pd；学生的代码里没导入也算得出来。
    known = {short: sys.modules[name] for short, name in (("np", "numpy"), ("pd", "pandas")) if name in sys.modules}
    for test in tests:
        result = {"ok": False}
        try:
            if test.get("input") is not None:
                got = await __program(source, test["input"])
                tidy = lambda text: [line.rstrip() for line in text.rstrip().splitlines()]
                result = {"ok": tidy(got) == tidy(test["expect"]), "got": got}
            else:
                want = eval(test["expect"], {**known, **scope})
                got = eval(test["call"], scope)
                if inspect.isawaitable(got):
                    got = await got
                packages = sys.modules.get("coursepilot_packages")
                result = {"ok": __same(got, want), "got": packages.written(got) if packages else repr(got)}
        except (Exception, SystemExit) as error:
            lines = [at.lineno for at in traceback.extract_tb(error.__traceback__) if at.filename == ${JSON.stringify(FILE)}]
            result["error"] = traceback.format_exception_only(error)[-1].strip()
            result["line"] = lines[-1] if lines else 0
        report(json.dumps(result))
`;

  /** 只留用户代码那几层和最后的报错，Pyodide 自己的调用栈不给看。 */
  function tidy(message) {
    const lines = message.trimEnd().split("\n");
    const first = lines.findIndex((line) => line.startsWith(`  File "${FILE}"`));
    if (first <= 0) {
      const last = lines.findLastIndex((line) => /^\S/.test(line) && !line.startsWith("Traceback"));
      return lines.slice(Math.max(0, last)).join("\n");
    }
    return ["Traceback (most recent call last):", ...lines.slice(first)].join("\n");
  }

  const boot = (async () => {
    const indexURL = new URL("/pyodide/", self.location.href).href;
    const py = await loadPyodide({ indexURL, env: { HOME: "/home/pyodide", MPLBACKEND: "module://coursepilot_mpl" } });
    py.runPython(SETUP);
    // 用户的代码用它自己的一份全局变量，看不到上面这些准备。
    const run = py.globals.get("__coursepilot_run");
    const judge = py.globals.get("__coursepilot_judge");
    const scope = py.runPython("{'__name__': '__main__', '__builtins__': __builtins__}");
    const online = self.fetch.bind(self);
    self.fetch = () => Promise.reject(new Error(OFFLINE));
    return { py, run, judge, scope, online };
  })();

  /** 载入几个包（文件都在本机，见 packages.rs），连同我们自己那点接头（packages.py）。这时用户的代码还没开始。 */
  async function load(names) {
    const { py, scope, online } = await boot;
    const offline = self.fetch;
    self.fetch = online;
    try {
      const loaded = await py.loadPackage(names, { messageCallback() {}, checkIntegrity: false });
      if (names.some((name) => !(name in py.loadedPackages))) throw new Error(`只载入了 ${loaded.map((one) => one.name).join("、")}`);
      if (!py.runPython("'coursepilot_packages' in sys.modules")) {
        const source = await (await online("/packages.py")).text();
        const font = await online("/chinese-font").catch(() => null);
        if (font?.ok) py.FS.writeFile(FONT, new Uint8Array(await font.arrayBuffer()));
        const setUp = py.runPython(`
def __set_up(source, image, table):
    import base64, types
    packages = types.ModuleType("coursepilot_packages")
    exec(compile(source, "packages.py", "exec"), packages.__dict__)
    sys.modules[packages.__name__] = packages
    packages.connect(
        lambda png: image(base64.b64encode(png).decode()),
        lambda columns, rows, more: table(pyodide.ffi.to_js(columns), pyodide.ffi.to_js(rows), more),
    )
    return packages.display
import pyodide.ffi
__set_up`);
        scope.set("display", setUp(source, io.image, io.table));
      }
      py.globals.get("sys").modules.get("coursepilot_packages").load(py.toPy(names), py.FS.analyzePath(FONT).exists ? FONT : null);
    } finally {
      self.fetch = offline;
    }
  }
  let failed = null;
  io.onPrepare(({ packages }) =>
    load(packages).catch((error) => {
      failed = `${packages.join("、")} 没能载入：${error?.message ?? error}`;
    }),
  );

  boot.then(
    () => io.ready(),
    (error) => {
      // 冒到外面的 onerror：这时可能还没人在等它。
      later(() => {
        throw new Error(`Python 没能启动：${error?.message ?? error}`);
      }, 0);
    },
  );

  io.onRun(async ({ code, stdin, check }) => {
    const { py, run, judge, scope } = await boot;
    if (failed) {
      io.end({ error: failed });
      return;
    }
    const input = stdin ? stdin.replace(/\r\n?/g, "\n").replace(/\n$/, "").split("\n") : [];
    const text = { out: new TextDecoder(), err: new TextDecoder() };
    const sink = (stream) => ({
      isatty: true,
      write(bytes) {
        io.write(stream, text[stream].decode(bytes, { stream: true }));
        return bytes.length;
      },
    });
    py.setStdout(sink("out"));
    py.setStderr(sink("err"));
    py.setStdin({
      isatty: false,
      stdin() {
        if (input.length === 0) return undefined;
        const line = input.shift();
        // 和终端里一样看得见自己输的字。
        io.write("out", `${line}\n`);
        return `${line}\n`;
      },
    });
    let detail = {};
    try {
      if (check) await judge(code, scope, JSON.stringify(check.tests), (result) => io.check(JSON.parse(result)));
      else await run(code, scope);
    } catch (error) {
      const message = String(error?.message ?? error);
      if (error?.type === "SystemExit") {
        const status = message.trimEnd().split("\n").pop().replace(/^SystemExit:?\s*/, "");
        if (status && status !== "0" && status !== "None") detail = { error: `SystemExit: ${status}` };
      } else {
        const lines = [...message.matchAll(new RegExp(`File "${FILE}", line (\\d+)`, "g"))];
        const missing = error?.type === "ModuleNotFoundError" ? /No module named '([^'.]+)/.exec(message)?.[1] : null;
        detail = { error: tidy(message), line: lines.length ? Number(lines[lines.length - 1][1]) : 0, missing };
      }
    }
    try {
      py.runPython("sys.stdout.flush(); sys.stderr.flush()");
    } catch {
      // 用户把 sys.stdout 换掉了又没换回来：没什么可补的。
    }
    io.end(detail);
  });
})();
