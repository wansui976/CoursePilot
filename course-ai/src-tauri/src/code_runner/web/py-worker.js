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

async def __coursepilot_run(source, scope, echo=True):
    # 一行一行地给：死循环停掉时，前面打印的都还在。
    for stream in (sys.stdout, sys.stderr):
        if hasattr(stream, "reconfigure"):
            stream.reconfigure(line_buffering=True)
    if any(name in source for name in ("socket", "http", "urllib", "requests", "ssl", "asyncio")):
        __block_network()
    runner = CodeRunner(source, filename=${JSON.stringify(FILE)}, flags=ast.PyCF_ALLOW_TOP_LEVEL_AWAIT)
    runner.ast = ast.fix_missing_locations(__Await().visit(runner.ast))
    value = await runner.compile().run_async(scope)
    # 只排上队、没人等的任务，等它们做完再算跑完。
    me = asyncio.current_task()
    while True:
        rest = [task for task in asyncio.all_tasks() if task is not me and not task.done()]
        if not rest:
            break
        await asyncio.wait(rest)
    if echo and value is not None:
        print(repr(value))

# ---- 编程题：跑完再一条条对 ----

def __same(got, want):
    import math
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
        compile(source, ${JSON.stringify(FILE)}, "exec", ast.PyCF_ALLOW_TOP_LEVEL_AWAIT)
    else:
        try:
            await __coursepilot_run(source, scope, False)
        except SystemExit:
            pass
    for test in tests:
        result = {"ok": False}
        try:
            if test.get("input") is not None:
                got = await __program(source, test["input"])
                tidy = lambda text: [line.rstrip() for line in text.rstrip().splitlines()]
                result = {"ok": tidy(got) == tidy(test["expect"]), "got": got}
            else:
                want = eval(test["expect"], dict(scope))
                got = eval(test["call"], scope)
                if inspect.isawaitable(got):
                    got = await got
                result = {"ok": __same(got, want), "got": repr(got)}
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
    const py = await loadPyodide({ indexURL, env: { HOME: "/home/pyodide", MPLBACKEND: "AGG" } });
    py.runPython(SETUP);
    // 用户的代码用它自己的一份全局变量，看不到上面这些准备。
    const run = py.globals.get("__coursepilot_run");
    const judge = py.globals.get("__coursepilot_judge");
    const scope = py.runPython("{'__name__': '__main__', '__builtins__': __builtins__}");
    self.fetch = () => Promise.reject(new Error(OFFLINE));
    return { py, run, judge, scope };
  })();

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
