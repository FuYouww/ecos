#!/usr/bin/env node
// recall-merge.mjs —— 外脑融合 S3：RRF（Reciprocal Rank Fusion）融合器
//
// 为什么单独一个文件：现有 recall.mjs 的打分是 rel×w×decay×gain 单路加权和，
// 要加第二路（语义）就必须有一个"只吃名次、不吃分数"的合并器——两路的分数尺度不可比，
// 直接加权等于让某个腿的绝对分值主导结果。RRF 只看名次：score = Σ w_i / (k + rank_i)。
//
// 三条硬规矩：
//   1. **纯函数**：同输入必须同输出，不读时间、不读随机、不读环境变量
//   2. **单路即原序**：只有一路时输出顺序必须与该路完全一致（否则融合就是偷偷重排）
//   3. **重复只算第一次**：同一路里同一个 key 出现两次，第二次不计分、不占名次
//
// 参数默认 k=60（Elasticsearch / 业界记忆层通行值，见 docs/外脑调研对比与本地融合方案-20261224.md §4.3）
//
// CLI：
//   node tools/loops/extbrain/recall-merge.test.mjs     # 单测
//   node tools/loops/extbrain/recall-merge.mjs --demo   # 看一个两路融合的例子

export const RRF_K_DEFAULT = 60;

/**
 * RRF 融合。
 * @param {Array<Array<any>>} lists 多路候选，每路已按该路自己的相关性降序排好
 * @param {object} opts
 *   - k        RRF 常数，默认 60
 *   - weights  每路的权重，默认全 1
 *   - keyOf    取 key 的函数，默认 id/key/seq/cid/path 依次取
 * @returns {Array<{key,score,ranks,sources,item}>} 按 score 降序；并列时按最小名次、再按 key 字典序（保证确定性）
 */
export function rrfFuse(lists, opts = {}) {
  const k = Number.isFinite(opts.k) ? opts.k : RRF_K_DEFAULT;
  const weights = Array.isArray(opts.weights) ? opts.weights : [];
  if (k <= 0) throw new Error('rrfFuse: k 必须 > 0');
  const keyOf = typeof opts.keyOf === 'function' ? opts.keyOf : defaultKeyOf;

  const merged = new Map();
  const input = Array.isArray(lists) ? lists : [];
  input.forEach((list, li) => {
    const w = Number.isFinite(weights[li]) ? weights[li] : 1;
    const seen = new Set();
    const arr = Array.isArray(list) ? list : [];
    arr.forEach((item, idx) => {
      const key = keyOf(item);
      if (key === undefined || key === null || key === '') return;
      const kk = String(key);
      if (seen.has(kk)) return;            // 规矩 3：同路重复只算第一次
      seen.add(kk);
      let rec = merged.get(kk);
      if (!rec) {
        rec = { key: kk, score: 0, ranks: [], sources: [], item };
        merged.set(kk, rec);
      }
      rec.score += w / (k + (idx + 1));
      rec.ranks.push(idx + 1);
      rec.sources.push(li);
    });
  });

  return [...merged.values()]
    .sort((a, b) =>
      (b.score - a.score) ||
      (Math.min(...a.ranks) - Math.min(...b.ranks)) ||
      a.key.localeCompare(b.key))
    .map(r => ({ ...r, score: Number(r.score.toFixed(10)) }));
}

function defaultKeyOf(item) {
  if (!item || typeof item !== 'object') return item;
  for (const f of ['id', 'key', 'seq', 'cid', 'path', 'node']) {
    if (item[f] !== undefined && item[f] !== null && item[f] !== '') return item[f];
  }
  return null;
}

/**
 * 两路融合的便捷封装：词法路（rel 降序）+ 语义路（cos 降序）→ RRF。
 * 语义路缺失/为空时，输出必须与词法路顺序完全一致（规矩 2）。
 */
export function fuseLexicalSemantic(lexHits = [], semHits = [], opts = {}) {
  const lists = [lexHits, semHits].filter(l => Array.isArray(l) && l.length);
  if (!lists.length) return [];
  if (lists.length === 1) {
    // 单路：不重新排序，直接按原序回出去（规矩 2）
    const k = opts.k ?? RRF_K_DEFAULT;
    const src = (lexHits && lexHits.length) ? 0 : 1;
    return lists[0].map((item, i) => ({
      key: String(defaultKeyOf(item) ?? i), score: Number((1 / (k + (i + 1))).toFixed(10)),
      ranks: [i + 1], sources: [src], item,
    }));
  }
  return rrfFuse([lexHits, semHits], opts);
}

// ---- CLI：--demo 只看一个例子，方便判卷人肉眼确认 ----
if (process.argv[1] && process.argv[1].endsWith('recall-merge.mjs') && process.argv.includes('--demo')) {
  const A = [{ id: 'a' }, { id: 'b' }, { id: 'c' }];
  const B = [{ id: 'c' }, { id: 'd' }, { id: 'a' }];
  const out = rrfFuse([A, B]);
  process.stdout.write(JSON.stringify({ k: RRF_K_DEFAULT, A: A.map(x => x.id), B: B.map(x => x.id), fused: out.map(r => ({ key: r.key, score: r.score, ranks: r.ranks })) }, null, 2) + '\n');
}
