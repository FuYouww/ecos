#!/usr/bin/env node
// recall-semantic-align.mjs —— S2 键空间对齐（只读侧）
//
// 做两件事（不动 plugins/宿主、不重启、不跑模型、不写生产状态）：
//   1. 枚举「生产 seq 命名空间」的唯一键（镜像 plugins/self-state/homeostasis/recall.mjs L352-651 的 seq 派生口径）；
//   2. 把现有语义侧车 recall-index.json 的 id 重映射到生产 seq，并求重叠（可对齐 vs orphan）。
//
// 输出：workspace/state/extbrain/keyspace-align-20261228.json（派生报告，非真源）
//
// 用法（在 C:/ecos 下）：
//   node tools/loops/extbrain/recall-semantic-align.mjs
//
// 诚实边界：events(源4) 的 seq 拼接格式未读全（recall.mjs L512-560），本脚本不臆造其键，仅计存在条数并标 unverified。
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const ROOT = process.env.DSH_ROOT || 'C:/ecos';
const MEM_WS = process.env.DSH_MEM_WS || 'C:/ecos-data/reme-workspace';
const STATE_WS = path.join(ROOT, 'workspace', 'state');
const SKILL_WS = path.join(ROOT, 'workspace', 'skills', 'learned');
const DB = process.env.DSH_SOUL_DB || '__HOME__\\.dsh\\dsh-soul\\shared\\evolve.sqlite';
const SEM_SIDECAR = path.join(STATE_WS, 'extbrain', 'recall-index.json');
const OUT = path.join(STATE_WS, 'extbrain', 'keyspace-align-20261228.json');

// ---- 生产 seq 命名空间枚举（唯一键；src -> Set<seq>）----
const seqBySrc = new Map();
function add(src, seq) { if (!seqBySrc.has(src)) seqBySrc.set(src, new Set()); seqBySrc.get(src).add(seq); }

// 源1 span：只读 sqlite，取 distinct seq（kind='user/message'）
try {
  const db = new DatabaseSync(DB, { readOnly: true });
  try {
    const rows = db.prepare("select distinct seq from span where kind = 'user/message'").all();
    for (const r of rows) add('span', String(r.seq));
  } finally { try { db.close(); } catch { /* 忽略 */ } }
} catch (e) {
  seqBySrc.set('span-error', new Set([String((e && e.message) || e)]));
}

// 源2 ReMe 卡：MEM_WS daily/digest 的 .md → seq='card:'+title
const walkMd = (dir, out = []) => {
  let ents = []; try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of ents) { const p = path.join(dir, e.name); if (e.isDirectory()) walkMd(p, out); else if (e.name.endsWith('.md')) out.push(p); }
  return out;
};
for (const sub of ['daily', 'digest']) {
  for (const f of walkMd(path.join(MEM_WS, sub))) {
    let raw = ''; try { raw = fs.readFileSync(f, 'utf8'); } catch { continue; }
    const title = (raw.match(/^name:\s*(.+)$/m) || [])[1] || path.basename(f, '.md');
    add('card', 'card:' + title);
  }
}

// 源3 jsonl：经历/事实/案例 → seq='jsonl:'+label+':'+(id||file:ln)
for (const [file, label, requireWhat] of [
  ['experiences.jsonl', '经历', true],
  ['verified-facts.jsonl', '事实', true],
  ['cases.jsonl', '案例', false],
]) {
  let raw = ''; try { raw = fs.readFileSync(path.join(STATE_WS, file), 'utf8'); } catch { continue; }
  let ln = 0; const seen = new Set();
  for (const line of raw.split('\n')) {
    ln++; const s = line.trim(); if (!s) continue;
    let d; try { d = JSON.parse(s); } catch { continue; }
    if (!d || typeof d !== 'object' || Array.isArray(d)) continue;
    if (requireWhat && !String(d.what || '').trim()) continue;
    if (d.id != null && String(d.id).trim()) { const k = label + ':' + String(d.id); if (seen.has(k)) continue; seen.add(k); }
    add('jsonl-' + label, 'jsonl:' + label + ':' + (d.id || (file + ':' + ln)));
  }
}

// 源4 events：expression.turn/express —— seq 格式未读全，仅计存在条数（unverified）
{
  let raw = ''; try { raw = fs.readFileSync(path.join(STATE_WS, 'events.jsonl'), 'utf8'); } catch { raw = ''; }
  let n = 0;
  for (const line of raw.split('\n')) { const s = line.trim(); if (!s) continue; let d; try { d = JSON.parse(s); } catch { continue; } if (d.type === 'expression.turn' && d.payload?.kind === 'express') n++; }
  seqBySrc.set('events(unverified,未展开seq)', new Set([String(n)]));
}

// 源5 neural：dont_eat_me 且未失效 → seq='neural:'+id（同 recall.mjs 源5 过滤）
{
  let raw = ''; try { raw = fs.readFileSync(path.join(STATE_WS, 'neural-graph.json'), 'utf8'); } catch { raw = ''; }
  if (raw) {
    let ng = { nodes: [] }; try { ng = JSON.parse(raw); } catch { ng = { nodes: [] }; }
    const now = Date.now();
    const past = (x) => { if (!x) return false; const m = String(x).match(/^(\d{4})-(\d{2})-(\d{2})/); if (!m) return false; return new Date(m[1] + '-' + m[2] + '-' + m[3] + 'T00:00:00').getTime() <= now; };
    for (const nd of ng.nodes || []) {
      if (nd.tag !== 'dont_eat_me') continue;
      if (past(nd.invalid_at) || past(nd.expired_at)) continue;
      add('neural-痛觉', 'neural:' + nd.id);
    }
  }
}

// 源6 learned：skills/learned/*.json → seq='skill:'+id
{
  let ents = []; try { ents = fs.readdirSync(SKILL_WS); } catch { ents = []; }
  for (const name of ents.slice().sort()) {
    if (!name.endsWith('.json')) continue;
    let d; try { d = JSON.parse(fs.readFileSync(path.join(SKILL_WS, name), 'utf8')); } catch { continue; }
    if (!d || typeof d !== 'object' || Array.isArray(d)) continue;
    const id = String(d.id || name.replace(/\.json$/, ''));
    add('learned-skill', 'skill:' + id);
  }
}

// ---- 语义侧重映射 ----
let sem = null; try { sem = JSON.parse(fs.readFileSync(SEM_SIDECAR, 'utf8')); } catch { sem = null; }
const remap = { alignable: [], orphan: [] };
if (sem && Array.isArray(sem.records)) {
  for (const r of sem.records) {
    if (r.src === 'neural-graph') {
      // 生产 recall.mjs L595: seq = 'neural:' + nd.id；neural-graph.json 节点 id 已带 'n-' 前缀（如 n-df096212）。
      // 故语义 id 直接拼 'neural:' 前缀即为生产 seq，不能再去 'n-'。
      const nid = String(r.id || '');
      remap.alignable.push({ old_id: r.id, new_seq: 'neural:' + nid, src: 'neural-痛觉', title: String(r.title || '').slice(0, 60) });
    } else {
      remap.orphan.push({ old_id: r.id, src: r.src, title: String(r.title || '').slice(0, 60), reason: 'knowledge-card 不在生产 recall 语料，无生产 seq' });
    }
  }
}

// ---- 重叠统计（仅对可枚举键的源求交；排除 error/unverified 桶）----
const prodKeys = new Set();
for (const [src, set] of seqBySrc) {
  if (String(src).includes('error') || String(src).includes('unverified')) continue;
  for (const k of set) prodKeys.add(k);
}
const overlap = remap.alignable.filter((x) => prodKeys.has(x.new_seq));

const report = {
  at: new Date().toISOString().replace('T', ' ').slice(0, 19),
  node: process.version,
  prod_key_space_by_src: Object.fromEntries([...seqBySrc].map(([s, set]) => [s, set.size])),
  prod_total_unique_seq: prodKeys.size,
  semantic_sidecar_counts: sem?.header?.counts ?? null,
  remap: { alignable_n: remap.alignable.length, orphan_n: remap.orphan.length, orphans: remap.orphan },
  overlap_n: overlap.length,
  note: 'events(源4) seq 格式未读全，本轮未展开其键（unverified）；对齐只需 neural 可映射项与生产键求交。span 若 evolve.sqlite 不可读会记为 span-error。',
};

fs.mkdirSync(path.dirname(OUT), { recursive: true });
fs.writeFileSync(OUT, JSON.stringify(report, null, 2), 'utf8');
process.stdout.write(JSON.stringify({
  prod_total_unique_seq: report.prod_total_unique_seq,
  by_src: report.prod_key_space_by_src,
  remap: { alignable_n: remap.alignable.length, orphan_n: remap.orphan.length },
  overlap_n: overlap.length,
  out: OUT.replace(/\\/g, '/'),
}, null, 2) + '\n');
