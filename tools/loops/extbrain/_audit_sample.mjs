// 临时：抽 30 条分层样本，落盘 s4-audit-30.json 供人工核验；跑完即删。
import fs from 'node:fs';
import path from 'node:path';
import { ROOT } from '../_root.mjs';

const j = JSON.parse(fs.readFileSync(path.join(ROOT, 'workspace/state/extbrain/aliases-backfill.json'), 'utf8'));
const ents = Object.entries(j.nodes).filter(([, e]) => e.aliases.length);

function rng(seed) { let s = seed >>> 0; return () => { s |= 0; s = s + 0x6D2B79F5 | 0; let t = Math.imul(s ^ s >>> 15, 1 | s); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; }; }
const rand = rng(20261224);
const pick = (arr, n) => { const a = [...arr]; for (let i = a.length - 1; i > 0; i--) { const k = Math.floor(rand() * (i + 1)); [a[i], a[k]] = [a[k], a[i]]; } return a.slice(0, n); };

const byMethod = {};
for (const [n, e] of ents) for (const a of e.aliases) (byMethod[a.method] ||= []).push([n, a]);
const plan = { 'md:h1': 10, 'code:comment': 10, 'py:docstring': 3, 'md:frontmatter:description': 2, 'json:summary': 1, 'md:para': 1 };
const sample = [];
for (const [m, n] of Object.entries(plan)) sample.push(...pick(byMethod[m] || [], n));
const rest = ents.filter(([n]) => !sample.some(([x]) => x === n)).map(([n, e]) => [n, e.aliases[0]]);
sample.push(...pick(rest, Math.max(0, 30 - sample.length)));
const seen = new Set();
const dedup = sample.filter(([n]) => !seen.has(n) && seen.add(n)).slice(0, 30);

const rows = dedup.map(([n, a]) => {
  const lines = fs.readFileSync(path.join(ROOT, n), 'utf8').split(/\r?\n/);
  return { node: n, alias: a.alias, method: a.method, line: a.line, source_file: n, source_line: (lines[a.line - 1] || '').trim(), verdict: '' };
});

const OUT = path.join(ROOT, 'workspace/state/extbrain/s4-audit-30.json');
fs.writeFileSync(OUT, JSON.stringify({ meta: { at: new Date().toISOString(), seed: 20261224, sample_size: rows.length }, rows }, null, 2), 'utf8');
for (const r of rows) console.log(`${r.node}\t${r.alias}\t${r.method}\tL${r.line}\t${r.source_line.slice(0, 80)}`);
console.error('样本数=' + rows.length + ' 落盘=' + OUT);
