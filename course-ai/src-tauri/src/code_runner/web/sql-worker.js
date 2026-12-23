// 跑 SQL：SQLite 编成 WebAssembly（sql.js），随应用带着。每次都是内存里一个新的空数据库，
// 建表、插数据、查询要么一起写在这段里，要么照同一处前面几段先建好（`before`）；一句查询一张结果表。
importScripts("/io.js", "/sql-mysql.js", "/sqlite/sql-wasm.js");
(() => {
  "use strict";
  const io = self.__io;
  const sql = self.__sql;

  /** 一张表最多列这么多行、这么多字；再多说一声还有。 */
  const MAX_ROWS = 200;
  const MAX_TABLE_CHARS = 50_000;
  const MAX_CELL_CHARS = 1_000;

  const boot = self.initSqlJs({
    locateFile: () => "/sqlite/sql-wasm.wasm",
    // 数学函数用 SQLite 自己的；sql.js 另塞的那套旧函数会往控制台写「要停用了」。
    useOldExtensionFunctions: false,
  });
  boot.then(
    () => io.ready(),
    (error) => {
      self.setTimeout(() => {
        throw new Error(`SQLite 没能启动：${error?.message ?? error}`);
      }, 0);
    },
  );

  /** 空值留着 null，界面自己写成 NULL。 */
  function cell(value) {
    if (value === null) return null;
    let text;
    if (value instanceof Uint8Array) {
      text = `x'${Array.from(value.subarray(0, MAX_CELL_CHARS / 2), (byte) => byte.toString(16).padStart(2, "0")).join("")}'`;
    } else if (typeof value === "number") {
      // 整数是 BigInt 给的；到这里的 1 是小数 1.0。
      text = Number.isInteger(value) && Math.abs(value) < 1e15 ? value.toFixed(1) : String(value);
    } else {
      text = String(value);
    }
    return text.length > MAX_CELL_CHARS ? `${text.slice(0, MAX_CELL_CHARS)}…` : text;
  }

  /** 跑一句，是查询就返回结果（`values` 是没写成字的原值），不是就没有。 */
  function step(statement) {
    const rows = [];
    const values = [];
    let columns = null;
    let chars = 0;
    let more = false;
    while (statement.step()) {
      columns ??= statement.getColumnNames();
      if (rows.length >= MAX_ROWS || chars > MAX_TABLE_CHARS) {
        more = true;
        break;
      }
      const value = statement.get(null, { useBigInt: true });
      const row = value.map(cell);
      for (const text of row) chars += text?.length ?? 0;
      rows.push(row);
      values.push(value);
    }
    columns ??= statement.getColumnNames();
    return columns.length > 0 ? { columns: columns.map(sql.original), rows, values, more } : null;
  }

  // ---- 编程题：和参考写法查出来的比 ----

  function sameCell(got, want) {
    const number = (value) => typeof value === "number" || typeof value === "bigint";
    if (number(got) && number(want)) {
      const [a, b] = [Number(got), Number(want)];
      return Math.abs(a - b) <= 1e-9 + 1e-6 * Math.max(Math.abs(a), Math.abs(b));
    }
    return got === want || (got != null && want != null && typeof got === typeof want && cell(got) === cell(want));
  }
  const sameRow = (got, want) => got.length === want.length && got.every((value, i) => sameCell(value, want[i]));

  /** 列名不管；参考写法排了序才讲究先后。 */
  function sameTable(got, want, ordered) {
    if (!got || got.columns.length !== want.columns.length) return false;
    if (got.values.length !== want.values.length || got.more !== want.more) return false;
    if (ordered) return got.values.every((row, i) => sameRow(row, want.values[i]));
    const left = [...want.values];
    return got.values.every((row) => {
      const at = left.findIndex((other) => sameRow(row, other));
      if (at >= 0) left.splice(at, 1);
      return at >= 0;
    });
  }

  /** 最外层有没有 ORDER BY：括号里（子查询、窗口）的不算。 */
  function ordered({ tokens }) {
    let depth = 0;
    return sql.solid(tokens).some((token) => {
      if (token.text === "(") depth += 1;
      else if (token.text === ")") depth -= 1;
      return depth === 0 && token.word === "ORDER";
    });
  }

  /** 题目给的表和数据、参考写法：一句句跑，返回最后一句查询的结果。 */
  function follow(db, code) {
    let last = null;
    for (const statement of sql.split(code)) {
      const adapted = sql.adapt(statement);
      if (adapted === null) continue;
      const made = db.prepare(adapted);
      try {
        const table = step(made);
        if (table) last = { ...table, ordered: ordered(statement) };
      } finally {
        made.free();
      }
    }
    return last;
  }

  const lineAt = (code, offset) => code.slice(0, offset).split("\n").length;

  /** 出错的那个词在这一句的哪儿；说不准就是这一句的开头。 */
  function culprit(db, statement, message) {
    if (/^incomplete input/.test(message)) return statement.trimEnd().length;
    const near = /^(?:near|unrecognized token:) "([\s\S]+)"/.exec(message)?.[1];
    if (near) {
      // 同一个词前面可能好好地出现过：截到哪一处开始报同样的错，就是哪一处。
      let tries = 0;
      for (let at = statement.indexOf(near); at >= 0 && tries < 40; at = statement.indexOf(near, at + 1), tries += 1) {
        try {
          db.prepare(statement.slice(0, at + near.length)).free();
        } catch (error) {
          if (error?.message === message) return at;
        }
      }
      return 0;
    }
    const name = /^no such (?:table|column|function): (\S+)/.exec(message)?.[1];
    return name ? Math.max(0, statement.toLowerCase().indexOf(name.toLowerCase())) : 0;
  }

  const CHANGES = new Set("CREATE INSERT REPLACE UPDATE DELETE ALTER DROP TRUNCATE".split(" "));

  /**
   * 同一处前面几段里的建表、插入：这段用到它们建的表，就先照着建好，返回用到的那几张。
   * 这段自己又建一遍的，以这段为准。前面的跑不通不吭声，缺了表这段自己会报。
   */
  function prepare(db, before, statements) {
    const earlier = before.flatMap((code) => sql.split(code)).filter(({ tokens }) => CHANGES.has(tokens[0].word));
    const made = new Map();
    for (const statement of earlier) {
      const one = sql.created(statement);
      if (one) made.set(one.name, one.token);
    }
    const own = new Set(statements.map((statement) => sql.created(statement)?.name));
    const words = statements.flatMap(({ tokens }) => sql.solid(tokens)).filter((token) => token.word || token.quoted);
    const mentioned = new Set(words.map(sql.nameOf));
    const names = [...made].filter(([name]) => mentioned.has(name) && !own.has(name));
    if (names.length === 0) return [];
    const seen = new Set();
    for (const statement of earlier) {
      const text = sql.solid(statement.tokens).map((token) => token.text).join(" ");
      // 一行行放出来的课件，同一句会出现好几遍。
      if (seen.has(text)) continue;
      seen.add(text);
      try {
        const adapted = sql.adapt(statement);
        if (adapted) db.run(adapted);
      } catch {
        // 见上。
      }
    }
    db.run("PRAGMA foreign_keys = OFF");
    for (const name of own) {
      if (!name || !made.has(name)) continue;
      for (const kind of ["TABLE", "VIEW"]) {
        try {
          db.run(`DROP ${kind} IF EXISTS ${sql.quote(name)}`);
        } catch {
          // 是表就不是视图，两样总有一样不对。
        }
      }
    }
    db.run("PRAGMA foreign_keys = ON");
    return names.map(([, token]) => (token.quoted ? token.text.slice(1, -1) : token.text));
  }

  io.onRun(async ({ code, before, check }) => {
    const SQL = await boot;
    const open = () => {
      const db = new SQL.Database();
      // 课上按 MySQL 讲，外键是管用的；SQLite 默认不管。
      db.run("PRAGMA foreign_keys = ON");
      if (check) follow(db, check.setup);
      return db;
    };
    let db;
    let want;
    try {
      db = open();
      if (check) want = follow(open(), check.solution);
    } catch (error) {
      io.end({ error: `题目自己带的 SQL 跑不通：${error?.message ?? error}` });
      return;
    }
    let got = null;
    const whole = code.replace(/\r\n?/g, "\n");
    const statements = sql.split(whole);
    const prepared = prepare(db, Array.isArray(before) ? before : [], statements);
    let detail = {};
    for (const statement of statements) {
      const adapted = sql.adapt(statement);
      if (adapted === null) continue;
      let made = null;
      try {
        made = db.prepare(adapted);
        const table = step(made);
        if (table) io.table(table.columns, table.rows, table.more);
        got = table ?? got;
      } catch (error) {
        const message = String(error?.message ?? error);
        detail = {
          error: message,
          line: lineAt(whole, statement.at + culprit(db, adapted, message)),
          missing: /^no such table: (\S+)/.exec(message)?.[1],
        };
        break;
      } finally {
        made?.free();
      }
    }
    if (check && !detail.error) {
      const ok = want != null && sameTable(got, want, want.ordered);
      io.check({ ok, want: ok || !want ? null : { columns: want.columns, rows: want.rows, more: want.more } });
    }
    io.end({ ...detail, prepared });
  });
})();
