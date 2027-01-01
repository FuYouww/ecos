// lib/util.mjs —— ai-bridge 通用工具（零依赖）
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';

export const ROOT = path.resolve(new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
export const STATE_DIR = path.join(ROOT, 'state');

export function ensureDir(p) { fs.mkdirSync(p, { recursive: true }); return p; }

export function readJson(p, fallback = null) {
  try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return fallback; }
}

export function writeJson(p, obj) {
  ensureDir(path.dirname(p));
  fs.writeFileSync(p, JSON.stringify(obj, null, 2) + '\n', 'utf8');
  return p;
}

export function writeText(p, s) {
  ensureDir(path.dirname(p));
  fs.writeFileSync(p, s, 'utf8');
  return p;
}

export function readText(p, fallback = '') {
  try { return fs.readFileSync(p, 'utf8'); } catch { return fallback; }
}

/** 文件名安全的本地时间戳：20261104-064501 */
export function stamp(d = new Date()) {
  const p = (n, w = 2) => String(n).padStart(w, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

export function nowISO() { return new Date().toISOString(); }

/** 中文/英文混排的粗估 token：中文≈1字1.6token，英文≈4字符1token */
export function estTokens(s = '') {
  const cjk = (s.match(/[\u3400-\u9fff\u3000-\u303f\uff00-\uffef]/g) || []).length;
  const rest = s.length - cjk;
  return Math.ceil(cjk * 1.6 + rest / 4);
}

export function sha1(s) { return crypto.createHash('sha1').update(s, 'utf8').digest('hex'); }
export function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

export function log(scope, ...args) {
  const t = new Date().toTimeString().slice(0, 8);
  console.log(`[${t}] [${scope}]`, ...args);
}

export function warn(scope, ...args) {
  const t = new Date().toTimeString().slice(0, 8);
  console.error(`[${t}] [${scope}]`, ...args);
}

/** 跑子进程，返回 { code, stdout, stderr, timedOut } */
export function run(cmd, args, { timeoutMs = 60000, cwd = ROOT, env = null, encoding = 'utf8', maxBuffer = 64 * 1024 * 1024 } = {}) {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, {
      cwd,
      windowsHide: true,
      env: env ? { ...process.env, ...env } : process.env,
    });
    const out = [];
    const err = [];
    let outLen = 0;
    let killed = false;
    const timer = setTimeout(() => {
      killed = true;
      try { child.kill(); } catch { }
    }, timeoutMs);
    child.stdout?.on('data', (b) => { outLen += b.length; if (outLen < maxBuffer) out.push(b); });
    child.stderr?.on('data', (b) => { err.push(b); });
    child.on('error', (e) => {
      clearTimeout(timer);
      resolve({ code: -1, stdout: '', stderr: String(e && e.message || e), timedOut: killed });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({
        code: code == null ? -1 : code,
        stdout: Buffer.concat(out).toString(encoding),
        stderr: Buffer.concat(err).toString(encoding),
        timedOut: killed,
      });
    });
  });
}

/** 简易命令行参数解析：--key value / --flag / --key=value */
export function parseArgs(argv = process.argv.slice(2)) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) { out._.push(a); continue; }
    const eq = a.indexOf('=');
    if (eq > 0) { out[a.slice(2, eq)] = a.slice(eq + 1); continue; }
    const key = a.slice(2);
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) { out[key] = true; }
    else { out[key] = next; i++; }
  }
  return out;
}

/**
 * UI 垃圾行 —— 从无障碍树 / DOM 里读回来的界面文字，不是回答。
 *
 * 实测样本（豆包 2026-11-04，reply-1793748353554.txt）：
 *   AI 生成可能有误 请核实 / 规则： / 展开全部
 * 这几行在每份回复开头反复出现，占位不承载任何答案。
 * 只删**整行匹配**的，避免伤害正常句子里出现的「规则」二字。
 */
const UI_NOISE_LINES = [
  /^AI\s*生成[，,]?\s*可能有误[，,]?\s*请核实[。.]?$/,
  /^内容由\s*AI\s*生成[，,]?\s*(请核实|仅供参考)[。.]?$/,
  /^以上内容由\s*AI\s*生成[。.]?$/,
  /^(规则|参考|来源|引用|引用来源)[：:]$/,
  /^展开全部$/,
  /^收起$/,
  /^展开$/,
  /^(复制|重试|重新生成|分享|点赞|点踩|编辑|赞|踩)$/,
  /^(深度思考|联网搜索|思考中|正在思考|已深度思考.*)$/,
  /^(你可能想问|猜你想问|相关推荐|以下问题你可能也关心)[：:]?$/,
];

export function isUiNoiseLine(line = '') {
  const t = String(line).replace(/[\u200B-\u200D\uFEFF]/g, '').trim();
  if (!t) return false;
  return UI_NOISE_LINES.some(re => re.test(t));
}

/** 删掉整行界面垃圾；返回 { text, removed } */
export function stripUiNoise(text = '') {
  const lines = String(text || '').split(/\r?\n/);
  const kept = lines.filter(l => !isUiNoiseLine(l));
  const out = kept.join('\n').replace(/\n{3,}/g, '\n\n').trim();
  return { text: out, removed: String(text || '').length - out.length };
}

/**
 * 末尾「猜你想问」气泡 —— 客户端把推荐追问渲染在答案下方，读增量时会一起读回来。
 *
 * 判据要保守（宁可留、不可错删答案）：末尾**连续 ≥2 行**、每行 ≤30 字、
 * 全是「如何/怎样/怎么…」开头的问句，才整块切掉。单条不动。
 */
const SUGGEST_RE = /^(如何|怎样|怎么|能否|是否|为什么|还有|哪些|可以|能不能|除了|有没有|要不要|需要我).{0,34}(?:[？?]|吗)\s*$/;
// 改写建议气泡（豆包）：把结论换成「……」—— 不带问号，但同样不是答案
const REWRITE_RE = /^把\s*(结论|这段|上面|以上|这段文字|内容|材料|它|这句).{0,26}(换成|改写成|改成)/;

function isSuggestLine(t) {
  const s = String(t || '').replace(/[\u200B-\u200D\uFEFF]/g, '').trim();
  if (!s || s.length > 40) return false;
  return SUGGEST_RE.test(s) || REWRITE_RE.test(s);
}

export function stripSuggestionTail(text = '') {
  const lines = String(text || '').split(/\r?\n/);
  let end = lines.length - 1;
  while (end >= 0 && !lines[end].trim()) end--;
  let start = end;
  while (start >= 0) {
    const t = lines[start].trim();
    if (!t || !isSuggestLine(t)) break;
    start--;
  }
  const count = end - start;
  // 连续 ≥2 行气泡 → 整块切。
  // 只有 1 行时，仅当它前面那行以冒号收尾（答案停在「问题：」而气泡冒充内容）才切。
  let cut = count >= 2;
  if (!cut && count === 1) {
    const prev = String(lines[start] || '').replace(/[\u200B-\u200D\uFEFF]/g, '').trim();
    if (/[:：]$/.test(prev)) cut = true;
  }
  if (!cut) return { text: String(text || ''), removed: 0 };
  const out = lines.slice(0, start + 1).join('\n').replace(/\n{3,}/g, '\n\n').trim();
  return { text: out, removed: String(text || '').length - out.length };
}

/** 从文本里截一段做摘要 */
export function clip(s = '', n = 400) {
  const t = String(s).replace(/\s+/g, ' ').trim();
  return t.length <= n ? t : t.slice(0, n) + '…';
}

/** 统计每次运行的花费（claude 之类的计费客户端用） */
export function costAdd(entry) {
  const p = path.join(STATE_DIR, 'cost-ledger.json');
  const led = readJson(p, { totalUsd: 0, entries: [] });
  led.totalUsd = Number((led.totalUsd + (entry.usd || 0)).toFixed(6));
  led.entries.push({ at: nowISO(), ...entry });
  if (led.entries.length > 500) led.entries = led.entries.slice(-500);
  writeJson(p, led);
  return led;
}
