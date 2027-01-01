#!/usr/bin/env node
// recall-corpus-build.mjs —— 入库管线（S9R 修复单 #1）：真源 → 可重建派生索引
//
// 定位：本脚本只做「真源扫块 → 派生 jsonl 索引」。索引是派生物，不是真源：
//   · 删掉索引文件，本脚本可一键从真源重建；
//   · 索引里不写任何手工补丁、不写时间戳/主机名等非确定性字段（保证两次重建 sha256 一致）；
//   · 门槛/参数沿用生产口径，本脚本不新增、不抬高：MIN_REL=0.18、TOP=4、块长 CHUNK=150。
//
// 真源范围（绝对路径）：
//   1) C:/ecos/tools            （必须含 tools/draw/体块规则.md、课程表.md、lab/A-flow/说明.md）
//   2) C:/ecos/docs
//   3) C:/ecos/workspace/knowledge
//   4) C:/ecos-data/reme-workspace/daily
//   5) C:/ecos-data/reme-workspace/digest
//
// 用法（在 C:/ecos 下）：
//   node tools/loops/extbrain/recall-corpus-build.mjs --build          # 重建并落盘索引
//   node tools/loops/extbrain/recall-corpus-build.mjs --check         # 重建后与磁盘索引 sha256 比对
//   node tools/loops/extbrain/recall-corpus-build.mjs --build --json  # 额外打印机器可读统计
//
// 索引产物：workspace/state/extbrain/recall-corpus-index.jsonl
// 每行一个块：{ block_id, source_file, source_root, rel_path, start_line, end_line, ext, text, chars }
//   · source_file 绝对路径（正斜杠）；start_line/end_line 1 基；text 为原文（含换行）。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { loadNeedles, scanLeak } from './leak-check.mjs';

export const ROOT = process.env.DSH_ROOT || 'C:/ecos';
export const MEM_WS = process.env.DSH_MEM_WS || 'C:/ecos-data/reme-workspace';
export const STATE_WS = process.env.DSH_STATE_WS || path.join(ROOT, 'workspace', 'state');
export const SKILL_WS = process.env.DSH_SKILL_WS || path.join(ROOT, 'workspace', 'skills', 'learned');

const INDEX_OUT = path.resolve(ROOT, 'workspace/state/extbrain/recall-corpus-index.jsonl');
const LOCK_OUT = INDEX_OUT.replace(/\.jsonl$/, '') + '.lock';
// 前置闸对照题题库（可取 DSH_LEAK_BANK 覆盖；默认本轮卷）。
const LEAK_BANK = process.env.DSH_LEAK_BANK || 'workspace/state/extbrain/s9r-20261225/eval/卷-20261225.jsonl';

// ---- 沿用生产口径（只读，不改值）----
const CHUNK = 150;        // 生产 recall.mjs CHUNK
const MIN_CHUNK = 30;     // 生产 recall.mjs MIN_CHUNK
const MIN_REL = 0.18;     // 生产 recall.mjs MIN_REL（本脚本只登记，不在建索引时过滤）
const TOP = 4;            // 生产 recall.mjs TOP_K（本脚本只登记）

// ---- 真源登记 ----
export const SOURCES = [
  { root: 'tools', abs: path.join(ROOT, 'tools'), kind: 'tools' },
  { root: 'docs', abs: path.join(ROOT, 'docs'), kind: 'docs' },
  { root: 'knowledge', abs: path.join(ROOT, 'workspace', 'knowledge'), kind: 'knowledge' },
  { root: 'memory-daily', abs: path.join(MEM_WS, 'daily'), kind: 'memory' },
  { root: 'memory-digest', abs: path.join(MEM_WS, 'digest'), kind: 'memory' },
];

// ---- 排除规则 ----
// 目录名（路径段精确匹配）：依赖/产物/缓存/归档，不进 recall 语料。
export const EXCLUDE_DIR_NAMES = new Set([
  'node_modules', 'vendor', 'attic', '__pycache__', '.git', '.runtime',
  '_semenv', 'backups', 'dist', 'envs', 'models', 'logs', 'tmp', 'downloads',
  'images', '.ruff_cache', 'out', 'ref', 'scenes', 'templates',
]);
// 允许入库的可读知识类扩展名；源码/二进制/压缩包一律不进（检索价值低、噪声大）。
export const ALLOW_EXT = new Set(['.md', '.txt', '.jsonl', '.yaml', '.yml', '.json']);
// 备份副本文件名特征（.bak / .bak-2026... / *.bak-*）。
export const BACKUP_FILE_RE = /\.bak(-|\.)|~\.bak$|\.bak\d*$/i;
// 评测件/题库本身不进 recall 语料（避免题面与自家题库互相命中，污染召回对照）。
export const EVAL_BANK_RE = /(^|\/)eval\/|questions-.*\.json$|cases-supersede\.jsonl$|evidence-lock\.json$/;

// ---- 工具 ----
const sha12 = (s) => crypto.createHash('sha256').update(s).digest('hex').slice(0, 12);

function isUsefulChunk(t) {
  const s = String(t);
  const cn = (s.match(/[\u4e00-\u9fa5]/g) || []).length;
  if (s.trim().length < 12) return false;
  if (cn / s.length < 0.15) return false;
  if (/^(https?:\/\/|%[0-9A-F]{2}|[A-Za-z0-9+/=]{40,})/.test(s.trim())) return false;
  return true;
}

// ---- 结构修复（20261226）：父级标题链（只进打分上下文，不进块 text）----
// markdown 标题；非 .md 文件不附标题链。
const HEADING_RE = /^(#{1,6})\s+(.*?)\s*#*\s*$/;

// 解析 frontmatter 里的 name 作为文档标题（仅取标题，不把 frontmatter 正文塞进块 text）。
function parseFmTitle(lines) {
  if (!lines[0] || lines[0].trim() !== '---') return '';
  for (let i = 1; i < lines.length; i++) {
    if (lines[i].trim() === '---') return '';
    const m = lines[i].match(/^name:\s*(.+?)\s*$/);
    if (m) return m[1].replace(/^["']|["']$/g, '').trim();
  }
  return '';
}

// 由当前标题层级表拼标题链：文档标题 / H1 / H2 …（按层级升序；去重相邻相同项）。
function chainHeading(docTitle, levels) {
  const parts = [docTitle, ...Object.keys(levels).map(Number).sort((a, b) => a - b).map((l) => levels[l])].filter(Boolean);
  const dedup = [];
  for (const p of parts) if (dedup[dedup.length - 1] !== p) dedup.push(p);
  return dedup.join(' / ');
}

// (b) 记录级故事切分：按小节标题(## )/空行对齐段落，超长段再按句末标点切；
// 不再把一整段长叙事塞进单块。子块 < MIN_CHUNK 并入前一块；全段过短时保留单块。
function splitStory(story) {
  const paras = String(story).split(/\n{2,}|(?=^##\s)/m).map((s) => s.trim()).filter(Boolean);
  const pieces = [];
  for (const p of paras) {
    if (p.length <= CHUNK) { pieces.push(p); continue; }
    const sents = p.split(/(?<=[。！？；.!?;\n])/).map((s) => s.trim()).filter(Boolean);
    let buf = '';
    for (const sent of sents) {
      if ((buf + sent).length > CHUNK && buf.trim().length >= MIN_CHUNK) { pieces.push(buf.trim()); buf = sent; }
      else buf += sent;
    }
    if (buf.trim()) pieces.push(buf.trim());
  }
  const merged = [];
  for (const b of pieces) {
    if (b.length < MIN_CHUNK && merged.length) merged[merged.length - 1] += ' ' + b;
    else merged.push(b);
  }
  return merged.filter((b) => b.length >= MIN_CHUNK || merged.length === 1);
}

// 把一个文件切成带行号的块。段级切块：空行分段；超长段按句切分，子块共享同一行号区间。
// 结构修复①：正文切块逻辑保持旧版不变（标题行仍留在原块正文里）；另维护标题链作为块上
// 的 `heading` 侧car 字段，仅参与打分上下文，不改块 text、不改块区间。
export function chunkFile(file) {
  const blocks = [];
  let raw = '';
  try {
    raw = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
  } catch {
    return { blocks, readError: true };
  }
  const lines = raw.split('\n');
  const ext = path.extname(file).toLowerCase();
  const isMd = ext === '.md';
  const fmTitle = isMd ? parseFmTitle(lines) : '';
  const docTitle = fmTitle || (isMd ? path.basename(file).replace(/\.[^.]+$/, '') : '');
  const levels = {}; // level -> heading text（仅 .md）
  let para = [];
  const flush = (startLine) => {
    if (!para.length) return;
    const text = para.map((p) => p.text).join('\n').trim();
    const endLine = para[para.length - 1].line;
    para = [];
    if (!isUsefulChunk(text)) return;
    const heading = isMd ? chainHeading(docTitle, levels) : '';
    if (text.length <= CHUNK) {
      blocks.push({ start_line: startLine, end_line: endLine, text, heading });
      return;
    }
    // 超长段：按句末标点切；行号区间仍记整段范围（文档化口径）。
    const sents = text.split(/(?<=[。！？；.!?;\n])/).map((s) => s.trim()).filter(Boolean);
    let buf = ''; let bStart = startLine;
    const pushBuf = () => {
      if (buf.trim().length >= MIN_CHUNK) blocks.push({ start_line: bStart, end_line: endLine, text: buf.trim(), heading });
      buf = '';
    };
    for (const sent of sents) {
      if ((buf + sent).length > CHUNK) pushBuf();
      if (!buf) bStart = startLine;
      buf += sent;
    }
    if (buf.trim().length >= MIN_CHUNK) pushBuf();
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].replace(/\r$/, '');
    const hm = isMd ? line.match(HEADING_RE) : null;
    if (hm) {
      // 结构修复②：遇 markdown 标题强制开新块——先 flush 上一节，标题行作为新块首行，
      // 短小节不与上一节拼接（块边界对齐小标题，定义行保留在自己的小节内）。
      if (para.length) flush(para[0].line);
      const level = hm[1].length;
      for (const k of Object.keys(levels)) if (Number(k) >= level) delete levels[k];
      levels[level] = hm[2].replace(/`/g, '').trim();
      para = [{ line: i + 1, text: line }];
      continue;
    }
    if (line.trim()) {
      if (!para.length) para.push({ line: i + 1, text: line });
      else para.push({ line: i + 1, text: line });
    } else {
      if (para.length) flush(para[0].line);
    }
  }
  if (para.length) flush(para[0].line);
  return { blocks, readError: false };
}

export function walkSource(src) {
  const out = [];
  const exclDirs = [];
  const exclExt = [];
  const exclBackup = [];
  const exclEval = [];
  const walk = (dir) => {
    let ents = [];
    try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    ents.sort((a, b) => a.name.localeCompare(b.name, 'zh-Hans-CN'));
    for (const e of ents) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (EXCLUDE_DIR_NAMES.has(e.name)) { exclDirs.push(p); continue; }
        walk(p);
      } else if (e.isFile()) {
        const ext = path.extname(e.name).toLowerCase();
        if (BACKUP_FILE_RE.test(e.name)) { exclBackup.push(p); continue; }
        const rel = path.relative(src.abs, p).replace(/\\/g, '/');
        if (EVAL_BANK_RE.test(rel) || EVAL_BANK_RE.test(e.name)) { exclEval.push(p); continue; }
        if (!ALLOW_EXT.has(ext)) { exclExt.push(p); continue; }
        out.push(p);
      }
    }
  };
  walk(src.abs);
  return { files: out, exclDirs, exclExt, exclBackup, exclEval };
}

// ---- 生产既有源并入（union，非替换）----
// 抽取字段/诊断行过滤/去重口径对齐生产 recall.mjs（源3/4/5/6），不改门槛与权重分档。
const DIAG_KINDS = new Set(['fail', 'probe']);
const spec = (x) => {
  if (x === null || x === undefined) return '';
  if (typeof x === 'string') return x;
  if (Array.isArray(x)) return x.map(spec).join(' ');
  if (typeof x === 'object') { try { return JSON.stringify(x); } catch { return ''; } }
  return String(x);
};

const JSONL_DEFS = [
  { file: 'experiences.jsonl', label: '经历', requireWhat: true },
  { file: 'verified-facts.jsonl', label: '事实', requireWhat: true },
  { file: 'cases.jsonl', label: '案例', requireWhat: false },
];

// 既有源物理文件清单（供只读侧扫描复用；与 collectExistingSources 同源，不另立一份）。
export function existingSourceFiles() {
  const out = [];
  for (const def of JSONL_DEFS) out.push({ abs: path.join(STATE_WS, def.file), root: 'state-jsonl', label: def.file });
  out.push({ abs: path.join(STATE_WS, 'events.jsonl'), root: 'state-jsonl', label: 'events.jsonl' });
  out.push({ abs: path.join(STATE_WS, 'neural-graph.json'), root: 'state-neural', label: 'neural-graph.json' });
  let skillNames = [];
  try { skillNames = fs.readdirSync(SKILL_WS).filter((n) => n.endsWith('.json')).sort(); } catch { skillNames = []; }
  for (const name of skillNames) out.push({ abs: path.join(SKILL_WS, name), root: 'learned-skill', label: name });
  return out;
}
const JSONL_FIELDS = ['what', 'my_reaction', 'outcome', 'felt', 'got', 'how', 'situation', 'did', 'lesson', 'search_keys'];

function jsonlStory(d) {
  return JSONL_FIELDS.map((k) => spec(d[k])).filter(Boolean).join(' ').trim();
}

function locateLine(raw, needle) {
  if (!needle) return 1;
  const lines = raw.split('\n');
  for (let i = 0; i < lines.length; i++) if (lines[i].includes(needle)) return i + 1;
  return 1;
}

// 收集生产既有源；返回 { records, rows }。sqlite span 不纳入（见清单说明）。
function collectExistingSources() {
  const records = [];
  const rows = [];
  const mkRec = (abs, root, relPath, startLine, endLine, ext, text) => {
    if (!isUsefulChunk(text)) return null;
    const absF = abs.replace(/\\/g, '/');
    const block_id = sha12(`${absF}#${startLine}-${endLine}#${sha12(text)}`);
    return {
      block_id, source_file: absF, source_root: root, rel_path: relPath,
      start_line: startLine, end_line: endLine, ext, text, heading: '', chars: text.length,
    };
  };

  // 源 3：三份结构化 jsonl
  for (const def of JSONL_DEFS) {
    const abs = path.join(STATE_WS, def.file);
    let blocks = 0;
    let lines = [];
    try { lines = fs.readFileSync(abs, 'utf8').replace(/^\uFEFF/, '').split('\n'); }
    catch { rows.push({ root: `state-jsonl/${def.file}`, files: 0, blocks: 0, missing: true }); continue; }
    const seenIds = new Set();
    let fileLines = 0;
    for (let i = 0; i < lines.length; i++) {
      const s = lines[i].trim();
      if (!s) continue;
      fileLines++;
      let d; try { d = JSON.parse(s); } catch { continue; }
      if (!d || typeof d !== 'object' || Array.isArray(d)) continue;
      if (DIAG_KINDS.has(String(d.kind || ''))) continue;
      if (def.requireWhat && !String(spec(d.what) || '').trim()) continue;
      if (d.id != null && String(d.id).trim()) {
        const k = def.label + ':' + String(d.id);
        if (seenIds.has(k)) continue;
        seenIds.add(k);
      }
      const story = jsonlStory(d);
      if (story.length < 12) continue;
      for (const sub of splitStory(story)) {
        const rec = mkRec(abs, 'state-jsonl', `state-jsonl/${def.file}:${i + 1}`, i + 1, i + 1, '.jsonl', sub);
        if (rec) { records.push(rec); blocks++; }
      }
    }
    rows.push({ root: `state-jsonl/${def.file}`, files: 1, blocks, missing: false, physical_lines: fileLines });
  }

  // 源 4：events.jsonl 的 expression.turn / express
  {
    const abs = path.join(STATE_WS, 'events.jsonl');
    let blocks = 0; let lines = [];
    try { lines = fs.readFileSync(abs, 'utf8').replace(/^\uFEFF/, '').split('\n'); }
    catch { rows.push({ root: 'state-jsonl/events.jsonl', files: 0, blocks: 0, missing: true }); }
    if (lines.length) {
      for (let i = 0; i < lines.length; i++) {
        const s = lines[i].trim();
        if (!s) continue;
        let d; try { d = JSON.parse(s); } catch { continue; }
        if (d.type !== 'expression.turn' || d.payload?.kind !== 'express') continue;
        const p = d.payload || {};
        const story = [
          p.dimension ? '表达取舍·' + spec(p.dimension) : '',
          p.before ? '先前：' + spec(p.before) : '',
          p.after ? '改为：' + spec(p.after) : '',
          p.why_counts ? '为何：' + spec(p.why_counts) : '',
        ].filter(Boolean).join(' ').trim();
        if (story.length < 12) continue;
        const rec = mkRec(abs, 'state-jsonl', `state-jsonl/events.jsonl:${i + 1}`, i + 1, i + 1, '.jsonl', story);
        if (rec) { records.push(rec); blocks++; }
      }
      rows.push({ root: 'state-jsonl/events.jsonl', files: 1, blocks, missing: false });
    }
  }

  // 源 5：neural-graph.json 痛觉节点（dont_eat_me，双时态失效跳过）
  {
    const abs = path.join(STATE_WS, 'neural-graph.json');
    let blocks = 0; let raw = '';
    try { raw = fs.readFileSync(abs, 'utf8'); }
    catch { rows.push({ root: 'state-neural/neural-graph.json', files: 0, blocks: 0, missing: true }); raw = ''; }
    if (raw) {
      let ng = { nodes: [] };
      try { ng = JSON.parse(raw); } catch { ng = { nodes: [] }; }
      const now = Date.now();
      const past = (x) => {
        if (!x) return false;
        const m = String(x).match(/^(\d{4})-(\d{2})-(\d{2})/);
        if (!m) return false;
        return new Date(m[1] + '-' + m[2] + '-' + m[3] + 'T00:00:00').getTime() <= now;
      };
      for (const nd of ng.nodes || []) {
        if (nd.tag !== 'dont_eat_me') continue;
        if (past(nd.invalid_at) || past(nd.expired_at)) continue;
        const rep = Math.max(1, Number(nd.repeat) || 1);
        const story = ['[痛觉·重复' + rep + '次]', spec(nd.what), spec(nd.outcome)].filter(Boolean).join(' ').trim();
        if (story.length < 12) continue;
        const ln = locateLine(raw, String(nd.id || ''));
        const rec = mkRec(abs, 'state-neural', `state-neural/${nd.id || ln}`, ln, ln, '.json', story);
        if (rec) { records.push(rec); blocks++; }
      }
      rows.push({ root: 'state-neural/neural-graph.json', files: 1, blocks, missing: false });
    }
  }

  // 源 6：learned 技能卡目录
  {
    let names = [];
    try { names = fs.readdirSync(SKILL_WS).filter((n) => n.endsWith('.json')).sort(); }
    catch { names = []; }
    let blocks = 0;
    for (const name of names) {
      const abs = path.join(SKILL_WS, name);
      let d; try { d = JSON.parse(fs.readFileSync(abs, 'utf8')); } catch { continue; }
      if (!d || typeof d !== 'object' || Array.isArray(d)) continue;
      if (DIAG_KINDS.has(String(d.kind || ''))) continue;
      const id = String(d.id || name.replace(/\.json$/, ''));
      const story = [
        '【技能卡·' + spec(d.title || id) + '】',
        d.trigger ? '何时用：' + spec(d.trigger) : '',
        d.category ? '类别：' + spec(d.category) : '',
        spec(d.keywords) ? '关键词：' + spec(d.keywords) : '',
        spec(d.steps) ? '步骤：' + spec(d.steps) : '',
        spec(d.acceptance) ? '验收：' + spec(d.acceptance) : '',
        spec(d.fallback) ? '兜底：' + spec(d.fallback) : '',
      ].filter(Boolean).join(' ').trim();
      if (story.length < 12) continue;
      const rec = mkRec(abs, 'learned-skill', `learned-skill/${name}`, 1, 1, '.json', story);
      if (rec) { records.push(rec); blocks++; }
    }
    rows.push({ root: 'learned-skill', files: names.length, blocks, missing: false });
  }

  return { records, rows };
}

// ---- 建索引（确定性：无时间戳、无主机字段；路径/行号排序固定）----
function buildCorpus() {
  const records = [];
  const perSource = [];
  const excluded = [];
  let readErrors = 0;

  for (const src of SOURCES) {
    const walk = walkSource(src);
    let blocksInSource = 0;
    for (const file of walk.files) {
      const { blocks, readError } = chunkFile(file);
      if (readError) { readErrors++; excluded.push({ file, reason: 'read-error' }); continue; }
      const rel = path.relative(src.abs, file).replace(/\\/g, '/');
      for (const b of blocks) {
        const ext = path.extname(file).toLowerCase();
        const abs = file.replace(/\\/g, '/');
        const block_id = sha12(`${abs}#${b.start_line}-${b.end_line}#${sha12(b.text)}`);
        records.push({
          block_id,
          source_file: abs,
          source_root: src.root,
          rel_path: `${src.root}/${rel}`,
          start_line: b.start_line,
          end_line: b.end_line,
          ext,
          text: b.text,
          heading: b.heading || '',
          chars: b.text.length,
        });
        blocksInSource++;
      }
    }
    perSource.push({
      root: src.root, abs: src.abs.replace(/\\/g, '/'), kind: src.kind,
      files: walk.files.length, blocks: blocksInSource,
      excluded_dirs: walk.exclDirs.length,
      excluded_ext_files: walk.exclExt.length,
      excluded_backup_files: walk.exclBackup.length,
      excluded_eval_files: walk.exclEval.length,
    });
    excluded.push(...walk.exclDirs.map((p) => ({ file: p.replace(/\\/g, '/'), reason: 'exclude-dir' })));
    excluded.push(...walk.exclExt.map((p) => ({ file: p.replace(/\\/g, '/'), reason: 'exclude-ext' })));
    excluded.push(...walk.exclBackup.map((p) => ({ file: p.replace(/\\/g, '/'), reason: 'exclude-backup' })));
    excluded.push(...walk.exclEval.map((p) => ({ file: p.replace(/\\/g, '/'), reason: 'exclude-eval-bank' })));
  }

  // 生产既有源（union 并入，非替换）
  const existing = collectExistingSources();
  records.push(...existing.records);
  perSource.push(...existing.rows.map((r) => ({
    root: r.root, abs: r.root.replace(/\\/g, '/'), kind: 'existing',
    files: r.files, blocks: r.blocks, missing: !!r.missing,
    excluded_dirs: 0, excluded_ext_files: 0, excluded_backup_files: 0, excluded_eval_files: 0,
  })));

  // 确定性排序：按 source_file 升序，再按 start_line 升序。
  records.sort((a, b) =>
    a.source_file === b.source_file
      ? a.start_line - b.start_line
      : a.source_file < b.source_file ? -1 : 1);

  const body = records.map((r) => JSON.stringify(r)).join('\n') + (records.length ? '\n' : '');
  return { records, perSource, excluded, readErrors, body };
}

function sha256Text(s) {
  return crypto.createHash('sha256').update(s, 'utf8').digest('hex');
}

// ---- 互斥锁（wx 独占创建；忙则退出 3，不排队硬闯）----
function acquireLock() {
  let fd = null;
  try {
    fd = fs.openSync(LOCK_OUT, 'wx');
  } catch (e) {
    if (e.code === 'EEXIST') {
      let holder = '';
      try { holder = fs.readFileSync(LOCK_OUT, 'utf8'); } catch { /* 锁已被清 */ }
      console.error(`[build] lock busy: ${LOCK_OUT} holder=${holder}`);
      process.exit(3);
    }
    throw e;
  }
  const payload = JSON.stringify({ pid: process.pid, ts: new Date().toISOString(), run: 'corpus-build' });
  fs.writeSync(fd, payload);
  fs.fsyncSync(fd);
  return fd;
}

function releaseLock(fd) {
  try { if (fd != null) fs.closeSync(fd); } catch { /* 忽略 */ }
  try { fs.unlinkSync(LOCK_OUT); } catch { /* 忽略 */ }
}

const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));

// ---- 原子替换：先写临时文件 + fsync，再 renameSync 替换；撞共享冲突重试退避，5 次失败即抛 ----
async function atomicWriteIndex(body) {
  const tmp = `${INDEX_OUT}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, body, 'utf8');
  const fd = fs.openSync(tmp, 'r+');
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  let attempts = 0;
  for (;;) {
    try {
      fs.renameSync(tmp, INDEX_OUT);
      return;
    } catch (e) {
      attempts += 1;
      if (attempts >= 5) {
        try { fs.unlinkSync(tmp); } catch { /* 忽略 */ }
        throw e;
      }
      await sleepMs(100 * 2 ** (attempts - 1)); // 100/200/400/800ms
    }
  }
}

// ---- 前置闸：写索引之前扫对照题面泄漏；命中返回 hits（不写索引、不改 sha）----
function leakGate() {
  const bank = path.resolve(ROOT, LEAK_BANK);
  const needles = loadNeedles(bank); // 题库读不到直接抛，由 main catch 落退出码 1
  const files = [];
  for (const src of SOURCES) files.push(...walkSource(src).files);
  for (const f of existingSourceFiles()) files.push(f.abs);
  return scanLeak([...new Set(files)], needles);
}

async function main() {
  const argv = process.argv.slice(2);
  const has = (k) => argv.includes(k);
  const asJson = has('--json');
  const t0 = process.hrtime.bigint();

  const lockFd = acquireLock();
  let exitCode = 0;
  try {
    // 前置闸：先于 buildCorpus / atomicWriteIndex；命中即拒绝写索引，退出码 1（失败可见）。
    const gateHits = leakGate();
    if (gateHits.length) {
      console.error(`[build][leak-gate] 命中 ${gateHits.length} 处对照题面泄漏，拒绝写索引：`);
      for (const h of gateHits) console.error(`  · ${h.id} ${h.file}:${h.line} 「${h.question}」`);
      exitCode = 1;
    } else {
    const corpus = buildCorpus();
    const ms = +(Number(process.hrtime.bigint() - t0) / 1e6).toFixed(1);
    const diskSha = fs.existsSync(INDEX_OUT)
      ? crypto.createHash('sha256').update(fs.readFileSync(INDEX_OUT)).digest('hex')
      : null;
    const rebuildSha = sha256Text(corpus.body);

    if (has('--build')) {
      fs.mkdirSync(path.dirname(INDEX_OUT), { recursive: true });
      await atomicWriteIndex(corpus.body); // 临时文件 + fsync + 原子 rename 替换
    }

    const stats = {
      index: INDEX_OUT.replace(/\\/g, '/'),
      params: { MIN_REL, TOP, CHUNK, MIN_CHUNK, note: '沿用生产口径，本脚本未改值' },
      total_files: corpus.perSource.reduce((a, s) => a + s.files, 0),
      total_blocks: corpus.records.length,
      excluded_files: corpus.excluded.length,
      read_errors: corpus.readErrors,
      per_source: corpus.perSource,
      rebuild_ms: ms,
      disk_sha256: diskSha,
      rebuild_sha256: rebuildSha,
    };

    if (has('--check')) {
      const match = diskSha !== null && diskSha === rebuildSha;
      stats.check = { match, disk_exists: diskSha !== null };
      console.log(`[check] 磁盘索引 sha256=${diskSha || '(无文件)'}`);
      console.log(`[check] 重建索引 sha256=${rebuildSha}`);
      console.log(`[check] 一致=${match} 总块数=${corpus.records.length} 文件数=${stats.total_files} 重建耗时=${ms}ms`);
      for (const s of corpus.perSource) {
        console.log(`  · ${s.root}: 文件=${s.files} 块=${s.blocks} 排除目录=${s.excluded_dirs} 排除扩展名=${s.excluded_ext_files} 备份=${s.excluded_backup_files} 评测件=${s.excluded_eval_files}`);
      }
      if (asJson) console.log(JSON.stringify(stats, null, 2));
      exitCode = match ? 0 : 1;
    } else {
      console.log(`[build] 总块数=${corpus.records.length} 文件数=${stats.total_files} 排除=${corpus.excluded.length} 读错=${corpus.readErrors} 耗时=${ms}ms`);
      console.log(`[build] 重建 sha256=${rebuildSha}`);
      for (const s of corpus.perSource) {
        console.log(`  · ${s.root}: 文件=${s.files} 块=${s.blocks}`);
      }
      console.log(`[build] 落盘=${INDEX_OUT}`);
      if (asJson) console.log(JSON.stringify(stats, null, 2));
    }
    }
  } catch (e) {
    console.error('[build] ' + ((e && e.message) || e));
    exitCode = 1;
  } finally {
    releaseLock(lockFd);
  }
  process.exit(exitCode);
}

// 仅在被直接调用时执行入库；被只读侧（audit/ledger 等）import 时不跑 main、不抢锁、不退出。
if (process.argv[1] && process.argv[1].endsWith('recall-corpus-build.mjs')) {
  main().catch((e) => { console.error('[build] ' + (e && e.message || e)); process.exit(1); });
}
