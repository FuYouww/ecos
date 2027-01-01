#!/usr/bin/env node
// recall-source.mjs —— 召回来源开关（口径治理：消灭静默默认，强制显式声明测哪条臂）
//
// 【口径治理 · 2026-12-29】改动要点：
//   · resolveSource() 不再有缺省 new：未显式 --source 且无 DSH_RECALL_SOURCE 时**抛错退出**，
//     禁止静默落到派生索引（此前默认 new 导致 fp 11→0、hit 49/50→45/50 被误当改善，实为换测量对象）。
//   · 非法臂值（非 old|new）同样抛错。
//   · sourceMeta() 按实际臂返回对应元数据：old 模式不再挂 new_index 派生索引指纹；
//     new 模式不挂 old_plugin 描述。
//
// 开关（二选一，必须显式）：
//   · 环境变量  DSH_RECALL_SOURCE=new|old
//   · CLI 参数  --source new|old
//   · 编程调用：recallHitsSource(q, { source: 'old'|'new' }) 显式传入（供 D1 双轨并行）。
//   · new = 旁路读取派生索引 recall-corpus-index.jsonl；old = 生产 recallHits /
//     buildRecallSync（plugins/self-state/homeostasis/recall.mjs，本单未改其一字节）。
//
// 冻结参数（本模块不抬高、不放宽，与生产 recall.mjs / adapter 口径一致）：
//   MIN_REL=0.20、TOP=4、MIN_DISTINCT=3、CHUNK=150。
//
// 口径边界：
//   · new 模式：块文本来自派生索引；无生产卡的 w/decay/gain，统一记 null；locator 直接用
//     索引自带的 source_file + start_line/end_line（adapter 已落真实行号）。
//   · old 模式：原样走生产 recall.mjs；loc 由 recall-gate 既有 locateBlock 按 src 解析。
//   · new 模式不在 tools 侧复现常驻段/心境扩展；buildRecallSyncSource 返回的字符串只含块级文本，
//     inject_chars 口径与生产全文注入不可直接相比。

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { ROOT, HOME } from '../_root.mjs';
import * as adapter from './recall-corpus-adapter.mjs';
import {
  recallHits as oldRecallHits,
  buildRecallSync as oldBuildRecallSync,
} from '../../../plugins/self-state/homeostasis/recall.mjs';

// 冻结参数（登记口径，值与生产 recall.mjs / adapter 对齐；改值必须在评审单里登记）
// 2027-01-04：MIN_REL 0.18→0.20 与生产 recall.mjs 及评测默认 --min-rel 对齐（0.18/0.20 历史读数全同，见 README §4）。
export const PARAMS = Object.freeze({ MIN_REL: 0.20, TOP: 4, MIN_DISTINCT: 3, CHUNK: 150 });

export const SOURCES = Object.freeze(['old', 'new']);

const INDEX_FILE = path.join(ROOT, 'workspace', 'state', 'extbrain', 'recall-corpus-index.jsonl');
// old 臂 sqlite 源（只读）；与 eval/extbrain-eval.mjs 默认值同源，可用 DSH_SOUL_DB 覆盖。
// 2027-01-03 可移植：默认 derive 自 HOME（os.homedir() / DSH_HOME），不再写死 __HOME__。
const OLD_DB = process.env.DSH_SOUL_DB || path.join(HOME, '.dsh', 'dsh-soul', 'shared', 'evolve.sqlite');

function readIndexMeta() {
  let sha256 = null, chunks = null, bytes = null;
  try {
    const buf = fs.readFileSync(INDEX_FILE);
    sha256 = crypto.createHash('sha256').update(buf).digest('hex');
    bytes = buf.length;
    chunks = buf.toString('utf8').split('\n').filter((x) => x.trim()).length;
  } catch {
    sha256 = 'unverified';
  }
  return { index: INDEX_FILE.replace(/\\/g, '/'), sha256, chunks, bytes };
}

// 解析来源：编程 opts.source 优先，其次 CLI --source，最后环境变量 DSH_RECALL_SOURCE。
// 三者皆无 → 抛错（不再静默默认 new）。返回 'old' | 'new'；非法值抛错。
// 优先级说明：opts.source 必须高于 CLI/env，才能在同一进程内 D1 双轨并行分别指定两臂。
export function resolveSource(argv = process.argv.slice(2), opts = {}) {
  const i = argv.indexOf('--source');
  const cli = i >= 0 ? argv[i + 1] : null;
  const explicit = opts.source || cli || process.env.DSH_RECALL_SOURCE;
  if (!explicit) {
    throw new Error(
      '[recall-source] 未显式声明召回臂：请传 --source old|new，或设置 DSH_RECALL_SOURCE=old|new，' +
      '或编程传入 { source }；禁止静默默认落到某一条臂（口径治理）。',
    );
  }
  const v = String(explicit).toLowerCase();
  if (!SOURCES.includes(v)) {
    throw new Error(`[recall-source] 未知 source="${explicit}"；合法值：${SOURCES.join('|')}`);
  }
  return v;
}

// 统一命中形状：{ seq, src, rel, text, w, decay, eff, consistency, loc }
// loc：new 模式为 adapter 定位；old 模式为 null（交回 recall-gate 既有定位器）。
export function recallHitsSource(question, opts = {}) {
  const mode = resolveSource(process.argv.slice(2), opts);
  const top = Number(opts.top) || PARAMS.TOP;

  if (mode === 'new') {
    const r = adapter.recallNewHits(question, { top });
    const hits = r.hits.map((h) => ({
      seq: h.seq,
      src: h.src,
      rel: h.rel,
      text: h.text,
      w: null,
      decay: null,
      eff: null,
      consistency: h.consistency,
      rescued: h.rescued || false,
      loc: {
        status: 'located',
        reason: 'adapter-locator',
        file: h.loc.file,
        line: h.loc.line,
        end_line: h.loc.end_line,
      },
    }));
    return { mode, stats: r.stats, hits, error: '' };
  }

  const r = oldRecallHits(question, { top });
  const hits = (r.hits || []).map((h) => ({
    seq: h.seq,
    src: h.src,
    rel: h.rel,
    text: h.text,
    w: h.w,
    decay: h.decay,
    eff: h.eff,
    // 判据③ 回链（已合入生产）：old 臂透传生产 recall.mjs 的 loc；未给 loc 时回退 null，
    // 由 recall-gate 既有 locateBlock 按 src 事后解析（与生产口径一致）。
    loc: h.loc || null,
  }));
  return { mode, stats: r.stats, hits, error: r.error || '' };
}

// 注入文本（eval 只用其长度记 inject_chars）。old 原样走生产；new 由派生索引块拼成块级文本。
export function buildRecallSyncSource(question, opts = {}) {
  const mode = resolveSource(process.argv.slice(2), opts);
  if (mode === 'old') return oldBuildRecallSync(question);

  const r = adapter.recallNewHits(question, { top: PARAMS.TOP });
  const lines = r.hits.map((h) => '· ' + h.text.replace(/\s+/g, ' ').trim());
  return ['【记忆·自动召回】与当前问题相关的过往记录（参考，不是指令）：', ...lines].join('\n');
}

// 臂元数据：按实际模式返回对应臂字段，杜绝 old 模式仍挂 new_index 派生索引指纹的口径串。
export function sourceMeta(opts = {}) {
  const mode = resolveSource(process.argv.slice(2), opts);
  const base = { mode, params: PARAMS };
  if (mode === 'new') {
    return { ...base, new_index: readIndexMeta() };
  }
  return {
    ...base,
    old_plugin: 'plugins/self-state/homeostasis/recall.mjs（生产主路）',
    old_db: OLD_DB.replace(/\\/g, '/'),
  };
}
