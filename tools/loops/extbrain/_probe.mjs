// 临时探查脚本（S4 前），跑完即删，不进生产。
import fs from 'node:fs';
import path from 'node:path';
import { ROOT } from '../_root.mjs';

const rows = fs.readFileSync(path.join(ROOT, 'workspace/state/edge-table.jsonl'), 'utf8')
  .split('\n').filter(Boolean).map(l => JSON.parse(l));
const all = new Set();
for (const r of rows) { all.add(r.from); all.add(r.to); }

const readJsonish = p => JSON.parse(fs.readFileSync(p, 'utf8').replace(/^\uFEFF/, ''));
const zhRuns = s => String(s || '').match(/[\u4e00-\u9fa5]{2,}/g) || [];
const alias = new Map();
try {
  const bodyP = path.join(ROOT, 'workspace/state/body.json');
  if (fs.existsSync(bodyP)) {
    const reg = readJsonish(bodyP).registry || {};
    for (const [k, v] of Object.entries(reg)) {
      const hit = [...all].find(n => path.basename(n) === k);
      if (!hit) continue;
      for (const w of zhRuns(v)) alias.set(w, hit);
    }
  }
} catch (e) { console.error('registry', e.message); }
try {
  const pdir = path.join(ROOT, 'plugins');
  if (fs.existsSync(pdir)) {
    for (const d of fs.readdirSync(pdir)) {
      const pj = path.join(pdir, d, 'package.json');
      if (!fs.existsSync(pj)) continue;
      const meta = readJsonish(pj);
      const pref = 'plugins/' + d + '/';
      const hit = [...all].find(n => n.startsWith(pref) || n === pref.slice(0, -1));
      if (!hit) continue;
      for (const w of zhRuns(meta.description)) alias.set(w, hit);
    }
  }
} catch (e) { console.error('plugins', e.message); }

const ZH = /[\u4e00-\u9fa5]/;
const zhNamed = new Set([...all].filter(n => ZH.test(path.basename(n))));
const covered = new Set(alias.values());
const reachable = new Set([...zhNamed, ...covered]);
const dead = [...all].filter(n => !reachable.has(n));

const byTop = {};
for (const n of dead) {
  const top = n.split('/').slice(0, 2).join('/') || '(root)';
  byTop[top] = (byTop[top] || 0) + 1;
}
console.log('dead total', dead.length);
console.log(JSON.stringify(byTop, null, 2));

// 文件存在性 / 扩展名抽样
let missing = 0; const ext = {};
for (const n of dead) {
  const p = path.join(ROOT, n);
  if (!fs.existsSync(p)) missing++;
  const e = path.extname(n).toLowerCase() || '(none)';
  ext[e] = (ext[e] || 0) + 1;
}
console.log('missing on disk:', missing, '/', dead.length);
console.log('exts:', JSON.stringify(ext, null, 2));

// 每组抽 5 个看看
for (const top of Object.keys(byTop).slice(0, 8)) {
  const sample = dead.filter(n => n.startsWith(top)).slice(0, 5);
  console.log('\n=== ' + top + ' ===');
  for (const n of sample) {
    const p = path.join(ROOT, n);
    const ex = fs.existsSync(p);
    let size = ex ? fs.statSync(p).size : -1;
    console.log(`  ${ex ? 'OK ' : 'MISS'} ${size}  ${n}`);
  }
}
