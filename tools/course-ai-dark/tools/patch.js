#!/usr/bin/env node
/*
 * patch.js — 对文本文件做「精确锚定」的批量替换（改大型源文件时代替一连串手工 edit）。
 *
 * 用法: node patch.js <target-file> <patch-file>
 *   patch-file 是一个 Node 模块，module.exports = [op, ...]，按顺序应用到把换行
 *   规范成 "\n" 的全文上；任何一步锚点不唯一 / 找不到 ⇒ 整个文件不写、exit 1。
 *
 * op 有两种：
 *   { label, old, new }        old 在全文中必须恰好出现 1 次
 *   { label, from, to, new }   from 必须恰好出现 1 次；to = from 之后第一处（整段连同 to 一起替换）
 * 写回时恢复原换行风格（CRLF / LF）与 BOM。
 */
"use strict";

const fs = require("fs");
const path = require("path");

function fail(msg) {
  console.error("[patch] FAIL " + msg);
  process.exit(1);
}

const targetArg = process.argv[2];
const patchArg = process.argv[3];
if (!targetArg || !patchArg) {
  console.error("usage: node patch.js <target-file> <patch-file>");
  process.exit(2);
}
const target = path.resolve(targetArg);
const patchPath = path.resolve(patchArg);
if (!fs.existsSync(target)) fail("target not found: " + target);
if (!fs.existsSync(patchPath)) fail("patch not found: " + patchPath);

let ops;
try {
  ops = require(patchPath);
} catch (e) {
  fail("patch 模块加载失败：" + e.message);
}
if (!Array.isArray(ops)) fail("patch 模块必须导出数组");

const raw = fs.readFileSync(target, "utf8");
const bom = raw.charCodeAt(0) === 0xfeff;
const body = bom ? raw.slice(1) : raw;
const crlf = body.indexOf("\r\n") >= 0;
let text = crlf ? body.replace(/\r\n/g, "\n") : body;

const count = (hay, needle) => hay.split(needle).length - 1;
const lineAt = (i) => text.slice(0, i).split("\n").length;
const lines = (s) => String(s).split("\n").length;

try {
  ops.forEach((op, n) => {
    const label = "op#" + (n + 1) + (op.label ? " [" + op.label + "]" : "");
    if (op.old !== undefined) {
      const hits = count(text, op.old);
      if (hits !== 1) fail(label + " old 出现 " + hits + " 次（要求恰好 1 次）：" + op.old.slice(0, 70));
      const at = text.indexOf(op.old);
      console.log(label + " L" + lineAt(at) + "：" + lines(op.old) + " 行 → " + lines(op.new) + " 行");
      text = text.slice(0, at) + op.new + text.slice(at + op.old.length);
      return;
    }
    const fromHits = count(text, op.from);
    if (fromHits !== 1) fail(label + " from 出现 " + fromHits + " 次（要求恰好 1 次）：" + op.from.slice(0, 70));
    const start = text.indexOf(op.from);
    const endAt = text.indexOf(op.to, start);
    if (endAt < 0) fail(label + " 在 from 之后找不到 to：" + op.to.slice(0, 70));
    const end = endAt + op.to.length;
    console.log(label + " L" + lineAt(start) + "–L" + lineAt(endAt) + "：" +
      (lineAt(endAt) - lineAt(start) + 1) + " 行 → " + lines(op.new) + " 行");
    text = text.slice(0, start) + op.new + text.slice(end);
  });
} catch (e) {
  fail(e.message);
}

let out = crlf ? text.replace(/\n/g, "\r\n") : text;
if (bom) out = "\ufeff" + out;
fs.writeFileSync(target, out, "utf8");
console.log("[OK] " + target + "  ops=" + ops.length + "  eol=" + (crlf ? "CRLF" : "LF") +
  (bom ? "  bom" : "") + "  bytes=" + Buffer.byteLength(out, "utf8"));
