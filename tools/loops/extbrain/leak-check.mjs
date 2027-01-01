#!/usr/bin/env node
// leak-check.mjs —— 对照题面泄漏检测纯模块（无循环 import，供 build 前置闸与 leak-scan 共用）
//
// 只做「题库取对照题 → 真源文件归一化子串比对」，不读索引、不写盘、不抢锁。
// 匹配口径与 leak-scan 一致：去空白/标点/符号、小写，连续子串包含即命中。
import fs from 'node:fs';

// 归一化：去空白 / 标点 / 符号，小写；用于连续子串比对。
export const normText = (s) => String(s || '').toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '');

// 从题库 jsonl 读取 X01–X05 对照题题面；题面过短（<6 归一化字符）不参与比对。
export function loadNeedles(bankPath) {
  let rows = [];
  try {
    rows = fs.readFileSync(bankPath, 'utf8').replace(/^\uFEFF/, '').split(/\r?\n/).filter(Boolean).map(JSON.parse);
  } catch (e) {
    throw new Error(`读不到题库 ${bankPath}: ${e.message}`);
  }
  return rows
    .filter((r) => /^X\d/.test(String(r.id || '')))
    .map((r) => ({ id: r.id, raw: String(r.q || ''), norm: normText(r.q) }))
    .filter((x) => x.norm.length >= 6);
}

// 在给定真源文件清单里扫对照题面原文；返回命中列表（文件正斜杠路径、1 基行号）。
export function scanLeak(sourceFiles, needles) {
  const hits = [];
  for (const file of sourceFiles) {
    let raw = '';
    try { raw = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''); } catch { continue; }
    const lines = raw.split('\n');
    const whole = normText(raw);
    for (const n of needles) {
      if (!whole.includes(n.norm)) continue; // 全文归一化后都不含，跳过
      // 定位行号：逐行归一化找首个包含行；跨行引用回退记 1。
      let line = 1;
      for (let i = 0; i < lines.length; i++) {
        if (normText(lines[i]).includes(n.norm)) { line = i + 1; break; }
        line = i + 1;
      }
      hits.push({ id: n.id, question: n.raw, file: file.replace(/\\/g, '/'), line });
    }
  }
  return hits;
}
