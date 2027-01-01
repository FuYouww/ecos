#!/usr/bin/env node
// make-roll.mjs —— 确定性抽题卷（seed=20261225）：只出卷，不跑 gate、不生成答案。
//
// 选题规则（可复算，公式 + 中间值落 sidecar）：
//   1) 主卷池：题库中 in_db=true 的题（50 道）；对照组：in_db=false 的 X01–X05（固定顺序，不参与抽签）。
//   2) 对主卷池每道题计算抽签键：
//        s_i = sha256( `${seed}|${id}` )            // seed=20261225，UTF-8 字节
//        h_i = BigInt( s_i hex 前 16 位, 16 )        // 64 位哈希键，大端；用 BigInt 避免 Number 精度损失
//   3) 按 h_i 升序排序；h_i 相同（概率极低）时再按 id 升序兜底；取前 10 道进主卷。
//   4) 对照组原样附在卷尾，顺序 = 题库中出现顺序。
//
// 用法：node tools/loops/extbrain/make-roll.mjs
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const ROOT = process.env.DSH_ROOT || 'C:/ecos';
const SEED = '20261225';
const BANK = path.resolve(ROOT, 'tools/loops/extbrain/eval/extbrain-50q.jsonl');
const OUT_ROLL = path.resolve(ROOT, 'workspace/state/extbrain/s9r-20261225/eval/卷-20261225.jsonl');
const OUT_SIDECAR = path.resolve(ROOT, 'workspace/state/extbrain/s9r-20261225/eval/卷-20261225.选题sidecar.json');

const bank = fs.readFileSync(BANK, 'utf8').replace(/^\uFEFF/, '').trim().split('\n')
  .filter(Boolean).map((l) => JSON.parse(l));

const pool = bank.filter((x) => x.in_db);
const control = bank.filter((x) => !x.in_db);

const ranked = pool.map((item) => {
  const msg = `${SEED}|${item.id}`;
  const digest = crypto.createHash('sha256').update(msg, 'utf8').digest('hex');
  const h = BigInt('0x' + digest.slice(0, 16));
  return { item, msg, digest, h };
});
ranked.sort((a, b) => (a.h === b.h ? a.item.id.localeCompare(b.item.id) : a.h < b.h ? -1 : 1));
const main = ranked.slice(0, 10);

const roll = [...main.map((r) => r.item), ...control];
fs.mkdirSync(path.dirname(OUT_ROLL), { recursive: true });
fs.writeFileSync(OUT_ROLL, roll.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');

const sidecar = {
  seed: SEED,
  rule: {
    pool: 'in_db=true',
    control: 'in_db=false (X01-X05), fixed order',
    key: 'h_i = BigInt(sha256(`${seed}|${id}`).hex.slice(0,16), 16)',
    order: 'h_i asc, tie-break id asc',
    main_n: 10,
  },
  pool_n: pool.length,
  control_n: control.length,
  ranked: ranked.map((r, i) => ({
    id: r.item.id, msg: r.msg, sha256_hex: r.digest, h_hash: r.h.toString(), rank: i + 1, selected: i < 10,
  })),
  main_ids: main.map((r) => r.item.id),
  control_ids: control.map((r) => r.id),
  roll_file: OUT_ROLL.replace(/\\/g, '/'),
};
fs.writeFileSync(OUT_SIDECAR, JSON.stringify(sidecar, null, 2), 'utf8');

console.log(`[roll] 主卷=${main.map((r) => r.item.id).join(',')}`);
console.log(`[roll] 对照=${control.map((r) => r.id).join(',')}`);
console.log(`[roll] 落盘=${OUT_ROLL}`);
console.log(`[roll] sidecar=${OUT_SIDECAR}`);
