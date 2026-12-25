// @vitest-environment node
/**
 * 跑 SQL 的 Worker（`src-tauri/src/code_runner/web/sql-worker.js`）：拿应用带的那份 SQLite 真跑一遍。
 * 隔离、限时在真窗口里查（`examples/code_runner_check.rs`），这里查 SQL 的写法和结果。
 */
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { describe, expect, it } from "vitest";

const WEB = path.resolve(__dirname, "../../src-tauri/src/code_runner/web");
const text = (file: string) => fs.readFileSync(path.join(WEB, file), "utf8");
const wasm = fs.readFileSync(path.join(WEB, "sqlite/sql-wasm.wasm"));

interface Message {
  t: "table" | "end" | "ready" | "full" | "check";
  ok?: boolean;
  columns?: string[];
  rows?: (string | null)[][];
  more?: boolean;
  error?: string;
  line?: number;
  missing?: string;
  prepared?: string[];
}

/** 跑一段，返回一张张结果表（`列|行|行`，格子用逗号隔开）和收尾。 */
function run(
  code: string,
  before: string[] = [],
  check?: { setup: string; solution: string },
): Promise<{ tables: string[]; raw: Message[]; end: Message }> {
  return new Promise((resolve) => {
    const raw: Message[] = [];
    const listeners: ((event: unknown) => void)[] = [];
    const scope: Record<string, unknown> = {
      performance,
      setTimeout,
      clearTimeout,
      TextDecoder,
      TextEncoder,
      URL,
      console,
      location: { href: "http://coderun.localhost/" },
      addEventListener: (_type: string, listener: (event: unknown) => void) => listeners.push(listener),
      fetch: async () => new Response(wasm, { headers: { "content-type": "application/wasm" } }),
      importScripts: (...files: string[]) => files.forEach((file) => vm.runInContext(text(file), scope, { filename: file })),
    };
    scope.self = scope;
    vm.createContext(scope);
    vm.runInContext(text("sql-worker.js"), scope, { filename: "sql-worker.js" });
    const port = {
      onmessage: (_event: unknown) => {},
      postMessage(message: Message) {
        if (message.t === "ready") {
          port.onmessage({ data: { t: "run", code, stdin: "", before, check, maxChars: 200_000, maxLines: 2_000 } });
          return;
        }
        raw.push(message);
        if (message.t !== "end") return;
        const tables = raw.flatMap(({ columns, rows, more }) =>
          columns
            ? [[columns, ...rows!].map((row) => row.map((cell) => cell ?? "NULL").join(",")).join("|") + (more ? "|…" : "")]
            : [],
        );
        resolve({ tables, raw, end: message });
      },
    };
    listeners[0]({ data: { t: "init" }, ports: [port] });
  });
}

describe("跑 SQL", () => {
  it("一句查询一张表：空值留着，大整数不丢位，小数看得出是小数", async () => {
    const { tables, raw, end } = await run(
      "CREATE TABLE t(a INTEGER, b REAL, c TEXT);\nINSERT INTO t VALUES (1, 2, '甲;乙'), (9007199254740993, NULL, x'00ff');\n-- 注释; 不算\nSELECT * FROM t;;\nSELECT count(*) AS n FROM t WHERE a > 5;\nSELECT * FROM t WHERE a < 0",
    );
    expect(tables).toEqual(["a,b,c|1,2.0,甲;乙|9007199254740993,NULL,x'00ff'", "n|1", "a,b,c"]);
    expect(raw[0].rows![1][1]).toBeNull();
    expect(end.error).toBeUndefined();
    expect((await run(" -- 只有注释\n;")).raw).toHaveLength(1);
  });

  it("报错说得出在第几行，前面跑完的结果还在", async () => {
    const wrong = await run("SELECT 1;\nSELECT a,\n  t\nFORM t\nWHERE x;");
    expect(wrong.tables).toEqual(["1|1"]);
    expect(wrong.end).toMatchObject({ error: 'near "t": syntax error', line: 4 });
    const column = await run("CREATE TABLE t(a);\nSELECT a\nFROM t\nWHERE zz > 1;");
    expect(column.end).toMatchObject({ error: "no such column: zz", line: 4 });
    const table = await run("SELECT 1;\n\nSELECT * FROM student");
    expect(table.end).toMatchObject({ error: "no such table: student", line: 3, missing: "student" });
    expect((await run("SELECT * FROM (\n")).end).toMatchObject({ error: "incomplete input", line: 1 });
    // 外键管用，和课上讲的一样。
    const foreign = await run("CREATE TABLE p(id INTEGER PRIMARY KEY);\nCREATE TABLE c(pid REFERENCES p(id));\nINSERT INTO c VALUES (5);");
    expect(foreign.end).toMatchObject({ error: "FOREIGN KEY constraint failed", line: 3 });
  });

  it("没完没了的查询只列前两百行", async () => {
    const { raw } = await run("WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n) SELECT i FROM n;");
    expect(raw[0].rows).toHaveLength(200);
    expect(raw[0].more).toBe(true);
  });

  it("认 MySQL 的建表写法，行号照旧对得上", async () => {
    const { tables, end } = await run(
      [
        "CREATE DATABASE school DEFAULT CHARSET utf8;",
        "USE school;",
        "# 学生表",
        "CREATE TABLE `student` (",
        "  `id` int(11) unsigned NOT NULL AUTO_INCREMENT COMMENT '学号, 主键',",
        "  `name` varchar(20) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,",
        "  sex ENUM('男','女') DEFAULT '男',",
        "  born date,",
        "  changed datetime DEFAULT NOW() ON UPDATE CURRENT_TIMESTAMP,",
        "  PRIMARY KEY (`id`),",
        "  UNIQUE KEY `uk_name` (`name`),",
        "  KEY idx_sex (sex)",
        ") ENGINE=InnoDB AUTO_INCREMENT=1 DEFAULT CHARSET=utf8mb4 COMMENT='学生;表';",
        "INSERT INTO student(name, born) VALUES ('张三','2004-03-05'), ('李四', NULL);",
        "INSERT IGNORE INTO student(name) VALUES ('张三');",
        "SHOW TABLES;",
        "SELECT id, name, sex, YEAR(born), length(NOW()) FROM student;",
        "TRUNCATE TABLE student;",
        "SELECT COUNT(*) FROM student;",
        "DESC nothing;",
      ].join("\n"),
    );
    expect(tables).toEqual([
      "Tables|student",
      "id,name,sex,YEAR(born),length(NOW())|1,张三,男,2004,19|2,李四,男,NULL,19",
      "COUNT(*)|0",
    ]);
    expect(end).toMatchObject({ line: 20, missing: "nothing" });
  });

  it("只是像 MySQL 的不动：叫 key 的列、外键的 ON UPDATE、触发器里的分号", async () => {
    const { tables, end } = await run(`
      CREATE TABLE a (id INT PRIMARY KEY AUTO_INCREMENT, key varchar(20));
      INSERT INTO a(key) VALUES ('AUTO_INCREMENT; #1');
      CREATE TABLE b (aid INT, CONSTRAINT fk FOREIGN KEY (aid) REFERENCES a(id) ON DELETE CASCADE ON UPDATE CASCADE);
      INSERT INTO b VALUES (1);
      UPDATE a SET id = 7;
      SELECT * FROM a; SELECT * FROM b;
      CREATE TABLE t(x, y);
      CREATE TRIGGER tr AFTER INSERT ON t BEGIN UPDATE t SET y = 1; UPDATE t SET y = y + 1; END;
      INSERT INTO t(x) VALUES (5);
      SELECT * FROM t;
      DESC a;`);
    expect(end.error).toBeUndefined();
    expect(tables).toEqual([
      "id,key|7,AUTO_INCREMENT; #1",
      "aid|7",
      "x,y|5,2",
      "Field,Type,Null,Key,Default|id,INTEGER,NO,PRI,NULL|key,varchar(20),YES,,NULL",
    ]);
  });

  it("用到前面几段建的表就先照着建好，自己又建一遍的以自己为准", async () => {
    const student = "CREATE TABLE Student(id INT, name TEXT);\nINSERT INTO Student VALUES (1, '甲');\nSELECT * FROM Student;";
    // 一行行放出来的课件：第二页把第一页又抄了一遍，中间还有一句跑不通的。
    const more = `${student}\n乱写一句;\nCREATE TABLE sc(sid INT, score INT);\nINSERT INTO sc VALUES (1, 90);`;
    const joined = await run("SELECT s.name, score FROM student s JOIN sc ON sid = s.id", [student, more]);
    expect(joined.tables).toEqual(["name,score|甲,90"]);
    expect(joined.end.prepared).toEqual(["Student", "sc"]);

    const own = await run("CREATE TABLE student(x INT);\nSELECT * FROM student;\nSELECT * FROM sc;", [more]);
    expect(own.tables).toEqual(["x", "sid,score|1,90"]);
    expect(own.end.prepared).toEqual(["sc"]);
    // 一张都没用到：不动，也不提。
    expect((await run("SELECT 1", [more])).end.prepared).toEqual([]);
  });
});

describe("判 SQL 题", () => {
  const setup =
    "CREATE TABLE emp(name TEXT, dept TEXT, pay INT);\nINSERT INTO emp VALUES ('甲','技术',5), ('乙','技术',4), ('丙','技术',3), ('丁','销售',9), ('戊','销售',2), ('己','人事',7), ('庚','人事',6), ('辛','市场',1);";
  const judge = async (solution: string, code: string) => {
    const { raw, end } = await run(code, [], { setup, solution });
    return end.error ?? raw.find((one) => one.t === "check")?.ok;
  };
  const byCount = "SELECT dept, COUNT(*) AS n FROM emp GROUP BY dept ORDER BY n DESC;";

  it("没排序的不论先后，列名不管；少一行、多一列都不对", async () => {
    const solution = "SELECT name, pay FROM emp WHERE pay > 5";
    expect(await judge(solution, "SELECT name AS 姓名, pay FROM emp WHERE pay >= 6 ORDER BY pay")).toBe(true);
    expect(await judge(solution, "SELECT name, pay FROM emp WHERE pay > 6")).toBe(false);
    expect(await judge(solution, "SELECT name, pay, dept FROM emp WHERE pay > 5")).toBe(false);
  });

  it("排了序的讲究先后，并列的几行谁先谁后都行", async () => {
    expect(await judge(byCount, "SELECT dept, COUNT(*) FROM emp GROUP BY dept ORDER BY 2 DESC, dept")).toBe(true);
    expect(await judge(byCount, "SELECT dept, COUNT(*) FROM emp GROUP BY dept ORDER BY 2 DESC, dept DESC")).toBe(true);
    expect(await judge(byCount, "SELECT dept, COUNT(*) FROM emp GROUP BY dept ORDER BY 2")).toBe(false);
    expect(await judge(byCount, "SELECT dept, COUNT(*) FROM emp GROUP BY dept ORDER BY dept")).toBe(false);
    // 分得出先后的，一行都不能换。
    const strict = "SELECT dept, COUNT(*) AS n FROM emp GROUP BY dept ORDER BY n DESC, dept -- 按名字\n;";
    expect(await judge(strict, "SELECT dept, COUNT(*) FROM emp GROUP BY dept ORDER BY 2 DESC, dept DESC")).toBe(false);
    expect(await judge(strict, strict)).toBe(true);
    // 子查询、窗口里的排序不算。
    const inner = "SELECT dept, ROW_NUMBER() OVER (ORDER BY COUNT(*) DESC, dept) AS k FROM emp GROUP BY dept";
    expect(await judge(inner, `SELECT * FROM (${inner}) ORDER BY k DESC`)).toBe(true);
  });

  it("取前几名正好切在并列上，题目自己就说不准", async () => {
    const top = (limit: string) => byCount.replace(";", ` ${limit};`);
    expect(await judge(top("LIMIT 2"), byCount)).toMatch(/^题目自己带的 SQL 跑不通：LIMIT 正好切在并列/);
    expect(await judge(top("LIMIT 1"), "SELECT dept, COUNT(*) FROM emp GROUP BY dept HAVING COUNT(*) > 2")).toBe(true);
    expect(await judge(top("LIMIT 3"), "SELECT dept, COUNT(*) FROM emp GROUP BY dept HAVING COUNT(*) > 1 ORDER BY 2 DESC, 1")).toBe(true);
    // MySQL 写法的 LIMIT 起点, 条数。
    expect(await judge(top("LIMIT 1, 2"), "SELECT dept, 2 FROM emp WHERE dept IN ('销售','人事') GROUP BY dept")).toBe(true);
  });
});
