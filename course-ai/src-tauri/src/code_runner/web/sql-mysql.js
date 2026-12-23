// 课上的 SQL 多半按 MySQL 写，这里只有 SQLite。这个文件把一整段切成一句句，再把建表时最常见的几样
// MySQL 写法换成 SQLite 认的；改过的地方用空格补齐、换行一个不少，报错的行号照旧对得上。
// 不认识的一概不动，让 SQLite 自己报错。
self.__sql = (() => {
  "use strict";
  // 依次：空白和注释（# 是 MySQL 的）、字符串和带引号的名字、名字、数、别的单个符号。
  const TOKEN =
    /(\s+|--[^\n]*|#[^\n]*|\/\*[\s\S]*?(?:\*\/|$))|('(?:[^']|'')*'|"(?:[^"]|"")*"|`(?:[^`]|``)*`)|([\p{L}_][\p{L}\p{N}_$]*)|(\d+(?:\.\d+)?)|([\s\S])/uy;

  function lex(code) {
    const tokens = [];
    TOKEN.lastIndex = 0;
    for (let found = TOKEN.exec(code); found; found = TOKEN.exec(code)) {
      const [text, space, quoted, word] = found;
      tokens.push({
        text,
        at: found.index,
        space: space !== undefined,
        quoted: quoted !== undefined,
        /** 大写的关键词；带引号的名字不是关键词。 */
        word: word?.toUpperCase() ?? null,
      });
    }
    return tokens;
  }

  const blank = (token) => {
    token.text = token.text.replace(/[^\n]/g, " ");
    token.word = null;
    token.quoted = false;
    token.space = true;
  };
  const solid = (tokens) => tokens.filter((token) => !token.space);
  /** `Student`、"student"、student 是同一个名字。 */
  const nameOf = (token) => (token.quoted ? token.text.slice(1, -1) : token.text).toLowerCase();

  /** 按分号切；触发器身子里的分号不算，到 END 为止。只有空白注释的不算一句。 */
  function split(code) {
    const statements = [];
    let current = [];
    const close = () => {
      const words = solid(current);
      if (words.length > 0) statements.push({ at: words[0].at, tokens: current.slice(current.indexOf(words[0])) });
      current = [];
    };
    for (const token of lex(code)) {
      if (token.text !== ";" || token.quoted) {
        current.push(token);
        continue;
      }
      const words = solid(current);
      const trigger = words[0]?.word === "CREATE" && words.slice(1, 3).some((next) => next.word === "TRIGGER");
      if (trigger && words[words.length - 1].word !== "END") current.push(token);
      else close();
    }
    close();
    return statements;
  }

  /** `CREATE TABLE IF NOT EXISTS x`、`CREATE VIEW x` 的那个名字；不是建表建视图就没有。 */
  function created(statement) {
    const words = solid(statement.tokens);
    if (words[0].word !== "CREATE") return null;
    let at = 1;
    while (["TEMP", "TEMPORARY", "OR", "REPLACE"].includes(words[at]?.word)) at += 1;
    if (words[at]?.word !== "TABLE" && words[at]?.word !== "VIEW") return null;
    const kind = words[at].word;
    at += 1;
    if (words[at]?.word === "IF") at += 3;
    // `库名.表名` 取后一半。
    if (words[at + 1]?.text === ".") at += 2;
    return words[at] ? { kind, name: nameOf(words[at]), token: words[at] } : null;
  }

  const CONSTRAINTS = new Set(
    "NOT NULL PRIMARY KEY DEFAULT UNIQUE CHECK REFERENCES CONSTRAINT COLLATE GENERATED AS ON COMMENT AUTO_INCREMENT".split(" "),
  );

  /** 从第 `open` 个（左括号）找到配对的右括号。 */
  function closing(words, open) {
    let depth = 0;
    for (let i = open; i < words.length; i += 1) {
      if (words[i].text === "(") depth += 1;
      else if (words[i].text === ")") {
        depth -= 1;
        if (depth === 0) return i;
      }
    }
    return -1;
  }

  function adaptTable(tokens, table) {
    const words = solid(tokens);
    const open = words.indexOf(table) + 1;
    if (words[open]?.text !== "(") return;
    const end = closing(words, open);
    if (end < 0) return;
    // `) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='学生'`
    if (!["AS", "SELECT", "WITH", "WITHOUT", "STRICT"].includes(words[end + 1]?.word)) words.slice(end + 1).forEach(blank);

    /** 一列（或一条表级约束）一份，带着它前面的逗号。 */
    const items = [];
    let depth = 0;
    let item = { comma: null, words: [] };
    for (const token of words.slice(open + 1, end)) {
      if (token.text === "(") depth += 1;
      if (token.text === ")") depth -= 1;
      if (depth === 0 && token.text === ",") {
        items.push(item);
        item = { comma: token, words: [] };
      } else item.words.push(token);
    }
    items.push(item);

    let auto = null;
    for (const one of items) {
      const own = one.words;
      if (own.length === 0) continue;
      // `KEY idx_name (name)`：只是索引，去掉；`UNIQUE KEY uk (no)` 留下唯一。
      const unique = own[0].word === "UNIQUE" ? 1 : 0;
      const plain = !unique && ["FULLTEXT", "SPATIAL"].includes(own[0].word) ? 1 : 0;
      const at = unique || plain;
      if (["KEY", "INDEX"].includes(own[at]?.word)) {
        const bracket = own.findIndex((token) => token.text === "(");
        // `key varchar(20)` 是一列叫 key 的，不是索引。
        const column = bracket >= 0 && /^\d/.test(own[bracket + 1]?.text ?? "");
        if (bracket >= 0 && bracket <= at + 2 && !column) {
          if (unique) own.slice(1, bracket).forEach(blank);
          else {
            own.forEach(blank);
            if (one.comma) blank(one.comma);
          }
          continue;
        }
      }
      if (["PRIMARY", "FOREIGN", "CONSTRAINT", "UNIQUE", "CHECK"].includes(own[0].word)) continue;

      for (let i = 1; i < own.length; i += 1) {
        const { word } = own[i];
        if (word === "COMMENT" && own[i + 1]?.quoted) own.slice(i, i + 2).forEach(blank);
        else if (word === "CHARSET") own.slice(i, i + 2).forEach(blank);
        else if (word === "CHARACTER" && own[i + 1]?.word === "SET") own.slice(i, i + 3).forEach(blank);
        else if (word === "COLLATE" && /_(ci|cs|bin)$/i.test(own[i + 1]?.text ?? "")) own.slice(i, i + 2).forEach(blank);
        else if (word === "DEFAULT" && own[i + 1]?.word === "NOW" && own[i + 2]?.text === "(") {
          own[i + 1].text = "CURRENT_TIMESTAMP";
          own.slice(i + 2, closing(own, i + 2) + 1).forEach(blank);
        } else if (word === "ON" && own[i + 1]?.word === "UPDATE" && /^(CURRENT_TIMESTAMP|NOW)$/.test(own[i + 2]?.word ?? ""))
          own.slice(i, own[i + 3]?.text === "(" ? closing(own, i + 3) + 1 : i + 3).forEach(blank);
      }
      // `ENUM('男','女')`
      if (["ENUM", "SET"].includes(own[1]?.word) && own[2]?.text === "(") {
        own.slice(2, closing(own, 2) + 1).forEach(blank);
        own[1].text = "TEXT";
      }
      const increments = own.find((token) => token.word === "AUTO_INCREMENT");
      if (increments) {
        blank(increments);
        auto = own;
      }
    }

    if (!auto) return;
    // SQLite 里只有 `INTEGER PRIMARY KEY` 会自己往上数。
    let primary = auto.some((token) => token.word === "PRIMARY");
    let append = "";
    if (!primary) {
      const key = items.find(({ words: own }) => {
        const start = own[0]?.word === "CONSTRAINT" ? 2 : 0;
        return (
          own[start]?.word === "PRIMARY" &&
          own[start + 2]?.text === "(" &&
          own[start + 4]?.text === ")" &&
          nameOf(own[start + 3]) === nameOf(auto[0])
        );
      });
      if (!key) return;
      key.words.forEach(blank);
      if (key.comma) blank(key.comma);
      primary = true;
      append = " PRIMARY KEY";
    }
    const from = 1;
    let to = from;
    while (to < auto.length && !CONSTRAINTS.has(auto[to].word)) to += 1;
    if (to === from) return;
    auto.slice(from, to).forEach(blank);
    auto[from].text = `INTEGER${append}`;
  }

  /** 几个最常用的日期函数，换成 SQLite 自己的：`YEAR(born)`、`NOW()`。 */
  function adaptFunctions(words) {
    const parts = { YEAR: "%Y", MONTH: "%m", DAY: "%d" };
    const nows = { NOW: "datetime", CURDATE: "date" };
    words.forEach((token, i) => {
      if (words[i + 1]?.text !== "(" || [".", "INTO", "TABLE"].includes(words[i - 1]?.word ?? words[i - 1]?.text)) return;
      const end = closing(words, i + 1);
      if (end < 0) return;
      if (nows[token.word] && end === i + 2) {
        token.text = `${nows[token.word]}/*<${token.text}>*/`;
        words[i + 1].text = "('now', 'localtime'";
      } else if (parts[token.word] && end > i + 2) {
        token.text = `CAST(strftime/*<${token.text}>*/`;
        words[i + 1].text = `('${parts[token.word]}', `;
        words[end].text = "/*<>*/) AS INTEGER)";
      }
    });
  }
  /** 结果的列名是照抄的那段表达式：上面改写过的（带着 `/*<…>*\/` 记号）写回原样。 */
  const original = (name) =>
    name
      .replace(/(?:CAST\(strftime|datetime|date)\/\*<(\w+)>\*\/\s*\((?:'%\w', |'now', 'localtime')/g, "$1(")
      .replace(/\/\*<>\*\/\) AS INTEGER\)/g, ")");

  const quote = (name) => `"${name.replace(/"/g, '""')}"`;

  /** 这一句交给 SQLite 的写法；`null` 是跳过（换库、设字符集，这里没有这回事）。 */
  function adapt(statement) {
    const words = solid(statement.tokens);
    const [first, second, third] = words.map((token) => token.word);
    if (first === "USE") return null;
    if (first === "SET" && (second === "NAMES" || second === "FOREIGN_KEY_CHECKS")) return null;
    if ((first === "CREATE" || first === "DROP") && (second === "DATABASE" || second === "SCHEMA")) return null;
    if (first === "SHOW" && second === "TABLES" && words.length === 2) {
      return `SELECT name AS "Tables" FROM sqlite_schema WHERE type IN ('table', 'view') AND name NOT LIKE 'sqlite~_%' ESCAPE '~' ORDER BY name`;
    }
    if ((first === "DESC" || first === "DESCRIBE") && words.length === 2) {
      const name = nameOf(words[1]);
      return (
        `SELECT name AS "Field", type AS "Type", iif("notnull" OR pk, 'NO', 'YES') AS "Null", iif(pk, 'PRI', '') AS "Key", ` +
        // 没有这张表时要报错，不是给一张空表。
        `dflt_value AS "Default" FROM pragma_table_info('${name.replace(/'/g, "''")}') WHERE (SELECT count(*) FROM ${quote(name)}) >= 0`
      );
    }
    if (first === "TRUNCATE") {
      words[0].text = "DELETE FROM";
      if (second === "TABLE") blank(words[1]);
    }
    if (first === "INSERT" && second === "IGNORE") words[1].text = "OR IGNORE";
    if (first === "CREATE" && [second, third].includes("TABLE")) {
      const table = created(statement);
      if (table) adaptTable(statement.tokens, table.token);
    }
    adaptFunctions(solid(statement.tokens));
    for (const token of statement.tokens) if (token.space && token.text[0] === "#") blank(token);
    return statement.tokens.map((token) => token.text).join("");
  }

  return { split, created, adapt, original, nameOf, solid, quote };
})();
