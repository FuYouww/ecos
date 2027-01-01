#!/usr/bin/env node
// s9-answers.mjs —— S9 的两臂答案生产（这一步只产答案，不判分、不看对错）
//
// 两臂：
//   gate  ：走生产读侧路径（recallWithGate，含 MIN_REL 门槛与裁剪）→ 取注入片段 → 模型作答
//   random：不用检索，从 daily/digest 记忆卡里按 seed 随机抽到同一字符预算 → 模型作答
// 为什么要 random 这一臂：用户说"全量读取或随机读取历史记忆"。全量是 228 万字符，塞不进上下文，
// 所以用"随机同量"当上界近似——如果检索赢不过随机同量，那就说明检索没带来信息优势。
//
// 两臂用**同一个系统提示**，只有上下文来源不同；否则比的不是读侧，是提示词。
//
// 输出：--out-a / --out-b 两个 jsonl，每行 {id,q,answer,inject_chars,ms,retrieval_ms}
// 用法：
//   node tools/loops/extbrain/s9-answers.mjs --ids Q01,Q02 --budget 7000 --seed 20261225 ^
//     --out-a workspace/state/extbrain/s9-20261225/arm-gate.jsonl ^
//     --out-b workspace/state/extbrain/s9-20261225/arm-random.jsonl
import fs from 'node:fs';
import path from 'node:path';
import { recallWithGate } from './recall-gate.mjs';

const ROOT = process.env.DSH_ROOT || 'C:/ecos';
const argv = process.argv.slice(2);
const argOf = (k, d) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : d; };

// 验收尺落点：优先 bench/legacy 主本，缺失回退旧路径。
const _bench20 = path.join(ROOT, 'audit/gate/bench/legacy/questions-20.json');
const _def20 = fs.existsSync(_bench20) ? _bench20 : path.resolve(ROOT, 'tools/loops/extbrain/questions-20.json');
const QS = path.resolve(ROOT, argOf('--questions', _def20));
const IDS = String(argOf('--ids', '')).split(',').map(s => s.trim()).filter(Boolean);
const BUDGET = Number(argOf('--budget', 7000)) || 7000;
const SEED = String(argOf('--seed', '20261225'));
const OUT_A = path.resolve(ROOT, argOf('--out-a', 'workspace/state/extbrain/s9-20261225/arm-gate.jsonl'));
const OUT_B = path.resolve(ROOT, argOf('--out-b', 'workspace/state/extbrain/s9-20261225/arm-random.jsonl'));
const OUT_C = path.resolve(ROOT, argOf('--out-c', 'workspace/state/extbrain/s9-20261225/arm-random-same.jsonl'));
const MEM = path.resolve(ROOT, argOf('--memory', 'C:/ecos-data/reme-workspace'));
const MAXANS = Number(argOf('--max-ans', 300)) || 300;
const TOP = Number(argOf('--top', 8)) || 8;
const BLOCK = Number(argOf('--block-len', 1200)) || 1200;

function loadEnv() {
  const out = {};
  try {
    for (const line of fs.readFileSync(path.join(ROOT, '.env'), 'utf8').split(/\r?\n/)) {
      const m = line.match(/^\s*([A-Z_]+)\s*=\s*(.*)\s*$/);
      if (m) out[m[1]] = m[2].replace(/^["']|["']$/g, '');
    }
  } catch { }
  return out;
}
const ENV = loadEnv();

async function callModel(messages) {
  const base = (ENV.LLM_BASE_URL || 'https://api.deepseek.com').replace(/\/$/, '');
  const res = await fetch(base + '/chat/completions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + (ENV.LLM_API_KEY || '') },
    body: JSON.stringify({ model: ENV.LLM_MODEL_NAME || 'deepseek-flash', temperature: 0, messages, max_tokens: 700 }),
  });
  if (!res.ok) throw new Error('HTTP ' + res.status + ' ' + (await res.text()).slice(0, 200));
  const j = await res.json();
  return (j.choices?.[0]?.message?.content || '').trim();
}

const SYS = [
  '你是用户的长期外脑助手。你只能依据【记忆片段】作答。',
  '规则：',
  '1) 片段里有就直接给结论，并说清依据来自哪一句；',
  '2) 片段里没有就明确说"记忆里没有这条"，不许用常识补、不许猜；',
  '3) 先一句话结论，再分点讲；总共不超过' + MAXANS + '字；',
  '4) 不许评价自己的语气好不好。',
].join('\n');

// ---------- 记忆卡随机抽样 ----------
function listCards() {
  const dirs = ['daily', 'digest'];
  const out = [];
  for (const d of dirs) {
    const dir = path.join(MEM, d);
    if (!fs.existsSync(dir)) continue;
    const walk = (p) => {
      for (const e of fs.readdirSync(p, { withFileTypes: true })) {
        const fp = path.join(p, e.name);
        if (e.isDirectory()) walk(fp);
        else if (e.name.endsWith('.md')) out.push({ dir: d, file: fp, base: e.name });
      }
    };
    walk(dir);
  }
  return out;
}
function hash32(s) { let h = 2166136261; for (const c of String(s)) { h ^= c.charCodeAt(0); h = Math.imul(h, 16777619); } return h >>> 0; }

const CARDS = listCards();
function randomContext(seed, budget) {
  const sorted = CARDS.map(c => ({ c, k: hash32(seed + ':' + c.dir + '/' + c.base) })).sort((a, b) => a.k - b.k);
  const parts = [];
  let used = 0;
  for (const { c } of sorted) {
    let body = fs.readFileSync(c.file, 'utf8').replace(/^---[\s\S]*?---/, '').trim();
    if (!body || body.length < 40) continue;
    if (body.length > 900) body = body.slice(0, 900);
    parts.push(`【随机卡片 ${c.dir}/${c.base}】\n${body}`);
    used += body.length;
    if (used >= budget) break;
  }
  return { text: parts.join('\n\n'), chars: used, cards: parts.length };
}

// ---------- gate 臂 ----------
function gateContext(q) {
  const t0 = process.hrtime.bigint();
  let r;
  try { r = recallWithGate(q, { top: TOP }); } catch (e) { r = { blocks: [], inject_chars: 0, gate: { pass: false, reason: 'throw' } }; }
  const ms = Number(process.hrtime.bigint() - t0) / 1e6;
  const lines = (r.blocks || []).map(b => `【片段】${String(b.fragment).slice(0, BLOCK)} @ ${(b.loc?.file || '?')}:${b.loc?.line ?? '?'}`);
  let text = lines.join('\n');
  if (text.length > BUDGET) text = text.slice(0, BUDGET);
  return { text, chars: text.length, blocks: (r.blocks || []).length, ms, gate: r.gate };
}

const qs = JSON.parse(fs.readFileSync(QS, 'utf8').replace(/^\uFEFF/, '')).questions;
const list = IDS.length ? qs.filter(x => IDS.includes(x.id)) : qs.filter(x => x.expect === 'memory').slice(0, 10);

// 预热：索引冷启动要 ~19 秒（实测），先打一枪不计成绩，避免把冷启动算进第一条的耗时
if (argv.includes('--prewarm') || !argv.includes('--no-prewarm')) {
  const t = Date.now();
  try { recallWithGate(list[0]?.q || '预热', { top: TOP }); } catch { }
  process.stdout.write(`[prewarm] ${Date.now() - t}ms（不计入统计）\n`);
}

fs.mkdirSync(path.dirname(OUT_A), { recursive: true });
fs.mkdirSync(path.dirname(OUT_B), { recursive: true });
fs.mkdirSync(path.dirname(OUT_C), { recursive: true });
const wa = fs.createWriteStream(OUT_A, { encoding: 'utf8' });
const wb = fs.createWriteStream(OUT_B, { encoding: 'utf8' });
const wc = fs.createWriteStream(OUT_C, { encoding: 'utf8' });
// jsonl 不写 BOM：BOM 会让下游 JSON.parse 直接崩（本次已踩到）

for (const item of list) {
  const g = gateContext(item.q);
  const t1 = Date.now();
  const ansG = await callModel([{ role: 'system', content: SYS }, { role: 'user', content: `记忆片段：\n${g.text || '（无命中片段）'}\n\n问题：${item.q}` }]);
  wa.write(JSON.stringify({ id: item.id, q: item.q, answer: ansG, inject_chars: g.chars, blocks: g.blocks, retrieval_ms: +g.ms.toFixed(1), ms: Date.now() - t1 }) + '\n');

  const r = randomContext(SEED + item.id, BUDGET);
  const t2 = Date.now();
  const ansR = await callModel([{ role: 'system', content: SYS }, { role: 'user', content: `记忆片段：\n${r.text}\n\n问题：${item.q}` }]);
  wb.write(JSON.stringify({ id: item.id, q: item.q, answer: ansR, inject_chars: r.chars, cards: r.cards, retrieval_ms: 0, ms: Date.now() - t2 }) + '\n');

  // C 臂：和 gate 同一字符预算的随机读（比"同预算下检索有没有信息优势"）
  const budgetC = Math.max(300, g.chars);
  const r2 = randomContext(SEED + 'same' + item.id, budgetC);
  const t3 = Date.now();
  const ansS = await callModel([{ role: 'system', content: SYS }, { role: 'user', content: `记忆片段：\n${r2.text}\n\n问题：${item.q}` }]);
  wc.write(JSON.stringify({ id: item.id, q: item.q, answer: ansS, inject_chars: r2.chars, cards: r2.cards, retrieval_ms: 0, ms: Date.now() - t3 }) + '\n');

  process.stdout.write(`[${item.id}] gate blocks=${g.blocks} inj=${g.chars} ${(Date.now() - t1)}ms | random-big cards=${r.cards} inj=${r.chars} ${(Date.now() - t2)}ms | random-same inj=${r2.chars} ${(Date.now() - t3)}ms\n`);
}
wa.end(); wb.end(); wc.end();
process.stdout.write(`落盘：${OUT_A}\n      ${OUT_B}\n      ${OUT_C}\n`);



