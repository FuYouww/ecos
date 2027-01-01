// fingerprint.mjs —— 召回臂可复算指纹（确定性、不放模型；old/new 两臂同口径）
//
// 口径（改动必须在审计报告里登记）：
//   输入 rows：[{ id, hits: [{ seq, src, rel }] }]，hits 顺序为题内召回原始顺序。
//   · keys.union          ：跨题并集，元素为 `${src}:${seq}`，字典序排序后 JSON.stringify → sha256。
//   · keys.ordered_per_q ：逐题有序，每题 { id, hits: [`${src}:${seq}`, ...] }，按题目 bank 顺序 → sha256。
//   · keys.rels           ：逐题 rel 有序序列 { id, rels: [...] } → sha256（数值不四舍五入，保留原值）。
//   · by_src              ：各 src 命中块计数（诊断用，不参与指纹）。
//   · hit_chunks          ：本次评测命中块总数（诊断用）。
// 说明：指纹只锁定「题内召回键 + 顺序 + 相关度」，不含块正文文本；正文锚点在 new 臂由索引
// 文件 sha256 提供，old 臂由生产库快照/行数另行登记（本模块不读库，避免引入非确定性）。
import crypto from 'node:crypto';

export function sha256Json(obj) {
  return crypto.createHash('sha256').update(JSON.stringify(obj)).digest('hex');
}

export function computeArmFingerprint(rows) {
  const perQ = rows.map((r) => ({
    id: r.id,
    hits: (r.hits || []).map((h) => ({ src: h.src, seq: h.seq, rel: h.rel })),
  }));
  const unionPairs = [
    ...new Set(rows.flatMap((r) => (r.hits || []).map((h) => `${h.src}:${h.seq}`))),
  ].sort();
  const orderedPerQ = perQ.map((r) => ({
    id: r.id,
    hits: r.hits.map((h) => `${h.src}:${h.seq}`),
  }));
  const relsPerQ = perQ.map((r) => ({ id: r.id, rels: r.hits.map((h) => h.rel) }));
  const bySrc = {};
  for (const r of rows) for (const h of (r.hits || [])) bySrc[h.src] = (bySrc[h.src] || 0) + 1;
  return {
    hit_chunks: rows.reduce((a, r) => a + (r.hits || []).length, 0),
    by_src: bySrc,
    keys: {
      union: sha256Json(unionPairs),
      ordered_per_q: sha256Json(orderedPerQ),
      rels: sha256Json(relsPerQ),
    },
  };
}
