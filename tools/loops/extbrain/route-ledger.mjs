#!/usr/bin/env node
// route-ledger.mjs —— 工具选择 / 路由记账账本（只追加 JSONL，不重写、不回填）
//
// 定位（2026-12-25 主线4 靶子3）：只建「记录层」，不接智能路由。
//   · 不改任何路由算法 / 矩阵 / 权重 / 阈值 / top / min-rel；
//   · 只把一次真实工具选择的：候选集 → 选中 → 为什么 → 参数 → 结果，落成机器可读一行；
//   · 与既有台账区分：loop-ledger.jsonl 是闭环台账（produce/ingest/recall/answer），
//     gate-ledger.jsonl 是闸门拦截账本（tool/arg_fp/missing/nth），本账本是路由/工具选择账本，
//     三者字段不同、互不冒充。
//
// 一条记录固定字段（可增不可缺）：
//   {
//     ts,                 // +08:00 ISO 时间戳（缺省自动生成）
//     run_id,             // 本次决策所属运行 id（必填，字符串非空）
//     task_id,            // 业务任务 id（可空）
//     question,           // 真实问题文本（必填，非空字符串）
//     candidates: [       // 候选集（必填，长度 ≥ 2）
//       { id, source, score?, reason? }
//     ],
//     chosen: { id, source },   // 选中项（必填；id 必须出现在 candidates 内）
//     why: { rule|evidence, text },  // 选择依据（必填；text 非空；rule/evidence 可选）
//     params: { ... },    // 实际调用参数（必填，非空对象）
//     result: {           // 执行结果（必填；ok 必须是布尔值）
//       ok: true|false,   //   是否成功执行（布尔，必填）
//       outcome,          //   结果简述（成功/失败现象）
//       fallback,         //   是否回退（布尔；缺省 false）
//       note,             //   结果备注 / 欠账说明
//       elapsed_ms        //   耗时（毫秒，可选数值）
//     },
//     note,               // 自由文本（分支判别、欠账、补登说明等，可空）
//     kind                // 'decision'（默认，完整决策记录）| 'observation'（旁路观察，未执行）
//                         // | 'correction'（更正注解，只追加指向被更正 run_id，不改写历史行）
//   }
//
// 用法（在 C:/ecos 下）：
//   node tools/loops/extbrain/route-ledger.mjs --row '<json>'
//   node tools/loops/extbrain/route-ledger.mjs --from-file <row.json>
//   node tools/loops/extbrain/route-ledger.mjs --ledger <path> --row '<json>'
//   node tools/loops/extbrain/route-ledger.mjs --selftest
//
// 纪律：写前必填校验；缺项 / 半条记录一律拒绝写盘，进程非零退出。

import fs from 'node:fs';
import path from 'node:path';
import { ROOT, STATE_WS } from './recall-corpus-build.mjs';

export const LEDGER_PATH = process.env.DSH_ROUTE_LEDGER
  || path.join(STATE_WS, 'extbrain', 'route-ledger.jsonl');

// ---- 时间戳：本地时区 ISO（带 +08:00 偏移），与 loop-ledger 口径一致 ----
export function isoTs(d = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  const offMin = -d.getTimezoneOffset();
  const sign = offMin >= 0 ? '+' : '-';
  const ao = Math.abs(offMin);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T` +
    `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}` +
    `${sign}${pad(Math.floor(ao / 60))}:${pad(ao % 60)}`;
}

function isNonEmptyString(v) {
  return typeof v === 'string' && v.trim().length > 0;
}

// 归一化：补默认值，不补语义；缺失的必填字段留给 validateRow 报错。
// kind 三态：decision（完整决策）/ observation（旁路未执行）/ correction（更正注解，不改写历史行）。
export function normalizeRow(input = {}) {
  const r = input || {};
  const kind = ['observation', 'correction'].includes(r.kind) ? r.kind : 'decision';
  return {
    kind,
    ts: isNonEmptyString(r.ts) ? r.ts : isoTs(),
    run_id: r.run_id ?? null,
    task_id: r.task_id ?? null,
    target_run_id: r.target_run_id ?? null,
    question: r.question ?? null,
    candidates: Array.isArray(r.candidates) ? r.candidates : null,
    chosen: r.chosen ?? null,
    why: r.why ?? null,
    params: r.params ?? null,
    result: r.result ?? null,
    correction: r.correction ?? null,
    note: r.note ?? null,
  };
}

// 校验：返回错误字符串数组；空数组 = 通过。
// decision：严格（question/candidates≥2/chosen/why/params/result.ok 齐全）；
// observation：放宽 result.ok（允许 null，未执行）；
// correction：只校注解指向与更正字段，不要求候选/选中/依据/参数/结果。
export function validateRow(row, opts = {}) {
  const errs = [];

  // ---- 更正注解：独立口径 ----
  if (row.kind === 'correction') {
    if (!isNonEmptyString(row.run_id)) errs.push('correction.run_id 必填（指向被更正记录）');
    if (row.target_run_id != null && !isNonEmptyString(row.target_run_id)) errs.push('correction.target_run_id 若填写必须非空');
    if (!row.correction || typeof row.correction !== 'object') {
      errs.push('correction 必填（{field, original?, corrected?, note, by?}）');
    } else {
      if (!isNonEmptyString(row.correction.field)) errs.push('correction.field 必填（被更正字段名）');
      if (!isNonEmptyString(row.correction.note)) errs.push('correction.note 必填（更正说明）');
    }
    return errs;
  }

  const strict = row.kind !== 'observation';

  if (!isNonEmptyString(row.run_id)) errs.push('run_id 必填（非空字符串）');
  if (!isNonEmptyString(row.question)) errs.push('question 必填（非空字符串）');

  // ---- 候选集 ----
  if (!Array.isArray(row.candidates)) {
    errs.push('candidates 必填且为数组');
  } else {
    if (row.candidates.length < 2) errs.push('candidates 至少 2 个（候选集非空且 ≥2）');
    const ids = [];
    row.candidates.forEach((c, i) => {
      if (!c || typeof c !== 'object') { errs.push(`candidates[${i}] 必须是对象`); return; }
      if (!isNonEmptyString(c.id)) errs.push(`candidates[${i}].id 必填（非空字符串）`);
      if (!isNonEmptyString(c.source)) errs.push(`candidates[${i}].source 必填（非空字符串）`);
      if (c.score != null && typeof c.score !== 'number') errs.push(`candidates[${i}].score 必须是数值或省略`);
      if (c.id != null) ids.push(String(c.id));
    });
    // ---- 选中项必须在候选集内 ----
    if (row.chosen && typeof row.chosen === 'object') {
      if (!isNonEmptyString(row.chosen.id)) errs.push('chosen.id 必填（非空字符串）');
      if (!isNonEmptyString(row.chosen.source)) errs.push('chosen.source 必填（非空字符串）');
      if (isNonEmptyString(row.chosen.id) && !ids.includes(String(row.chosen.id))) {
        errs.push(`chosen.id="${row.chosen.id}" 不在 candidates 内（候选：${ids.join(',')}）`);
      }
    } else {
      errs.push('chosen 必填（{id, source}）');
    }
  }

  // ---- 选择依据 ----
  if (!row.why || typeof row.why !== 'object') {
    errs.push('why 必填（{rule|evidence, text}）');
  } else if (!isNonEmptyString(row.why.text)) {
    errs.push('why.text 必填（非空字符串）');
  }

  // ---- 参数 ----
  if (!row.params || typeof row.params !== 'object' || Array.isArray(row.params)) {
    errs.push('params 必填（非空对象）');
  }

  // ---- 结果 ----
  if (!row.result || typeof row.result !== 'object') {
    errs.push('result 必填（{ok, outcome, fallback, note, elapsed_ms?}）');
  } else {
    if (strict) {
      if (typeof row.result.ok !== 'boolean') errs.push('result.ok 必须是布尔值（true/false）');
    } else if (row.result.ok != null && typeof row.result.ok !== 'boolean') {
      errs.push('observation 记录的 result.ok 若填写必须是布尔值');
    }
    if (row.result.fallback != null && typeof row.result.fallback !== 'boolean') {
      errs.push('result.fallback 必须是布尔值');
    }
    if (row.result.elapsed_ms != null && typeof row.result.elapsed_ms !== 'number') {
      errs.push('result.elapsed_ms 必须是数值');
    }
  }

  return errs;
}

// 追加一行或多行；校验不过一律不写盘、抛错。不重写既有内容。
export function appendLedger(rows, opts = {}) {
  const target = opts.ledger || LEDGER_PATH;
  const list = Array.isArray(rows) ? rows : [rows];
  const norm = list.map(normalizeRow);
  for (const row of norm) {
    const errs = validateRow(row, opts);
    if (errs.length) throw new Error('route-ledger 行校验失败: ' + errs.join('；'));
  }
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const body = norm.map((r) => JSON.stringify(r)).join('\n') + (norm.length ? '\n' : '');
  fs.appendFileSync(target, body, 'utf8');
  return { ledger: target, appended: norm.length };
}

// 由路由/预筛结果组装一条完整决策记录（不在此处执行工具；结果由执行环节回填）。
export function buildPacket(fields) {
  return normalizeRow(fields);
}

// 旁路观察记录：选择发生处只落候选集/分数/规则依据/选中/参数，工具未执行、结果未回填。
// kind 固定 'observation'；validateRow 对其放宽 result.ok（允许 null），其余必填项照查。
export function recordObservation(fields, opts = {}) {
  const packet = normalizeRow({ ...fields, kind: 'observation' });
  const errs = validateRow(packet, { strict: false });
  if (errs.length) throw new Error('route-ledger 观察记录校验失败: ' + errs.join('；'));
  const target = opts.ledger || LEDGER_PATH;
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.appendFileSync(target, JSON.stringify(packet) + '\n', 'utf8');
  return { ledger: target, appended: 1, kind: 'observation' };
}

// 更正注解：只追加一条 correction 记录指向被更正 run_id，不改写历史行任何字段。
// correction 字段：{ field, original?, corrected?, note, by? }；target_run_id 与 run_id 同为被更正记录。
export function recordCorrection(fields, opts = {}) {
  const packet = normalizeRow({ ...fields, kind: 'correction' });
  if (!isNonEmptyString(packet.target_run_id)) packet.target_run_id = packet.run_id;
  const errs = validateRow(packet);
  if (errs.length) throw new Error('route-ledger 更正记录校验失败: ' + errs.join('；'));
  const target = opts.ledger || LEDGER_PATH;
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.appendFileSync(target, JSON.stringify(packet) + '\n', 'utf8');
  return { ledger: target, appended: 1, kind: 'correction' };
}

// ---- CLI ----
function main() {
  const argv = process.argv.slice(2);
  const argOf = (k, d) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : d; };
  const ledger = argOf('--ledger', LEDGER_PATH);

  if (argv.includes('--selftest')) {
    let pass = 0, fail = 0;
    const ok = (c, l) => { if (c) { pass++; console.log('  ✓', l); } else { fail++; console.log('  ✗', l); } };

    const valid = {
      run_id: 'selftest_001', task_id: 't-001', question: '统计样例 jsonl 行数',
      candidates: [
        { id: 'pwsh', source: 'sift', score: 6, reason: '关键词命中：命令/脚本/统计' },
        { id: 'grep', source: 'router', score: null, reason: '未被矩阵否决，进入候选' },
      ],
      chosen: { id: 'pwsh', source: 'sift' },
      why: { rule: 'sift 关键词加权排序 top1', text: 'pwsh 命中关键词数最多' },
      params: { argv: ['node', 'probe.mjs'] },
      result: { ok: true, outcome: 'exit 0', fallback: false, note: 'selftest 样本', elapsed_ms: 12 },
    };
    ok(validateRow(normalizeRow(valid)).length === 0, '完整合法记录通过校验');

    const bad = (label, row) => {
      const errs = validateRow(normalizeRow(row));
      ok(errs.length > 0, label + '（拒绝并报错：' + errs[0].slice(0, 40) + '）');
    };
    bad('缺 question', { ...valid, question: '' });
    bad('候选仅 1 个', { ...valid, candidates: valid.candidates.slice(0, 1) });
    bad('chosen 不在候选内', { ...valid, chosen: { id: 'read', source: 'sift' } });
    bad('缺 why.text', { ...valid, why: { rule: 'x' } });
    bad('缺 params', { ...valid, params: null });
    bad('result.ok 非布尔', { ...valid, result: { ok: 1 } });

    // correction 注解：合法通过；缺 field/note 被拒；不要求候选/选中/结果
    const corr = {
      kind: 'correction', run_id: 'selftest_001', target_run_id: 'selftest_001',
      correction: { field: 'why.text', note: '措辞更正说明', by: 'selftest' },
    };
    ok(validateRow(normalizeRow(corr)).length === 0, 'correction 注解通过校验（不要求候选/选中/结果）');
    bad('correction 缺 field', { ...corr, correction: { note: 'x' } });
    bad('correction 缺 note', { ...corr, correction: { field: 'why.text' } });

    // 写盘往返：合法行能落临时账本，非法行被拒（不写半条）
    const tmp = path.join(ROOT, 'tmp', 'route-ledger-selftest.jsonl');
    const out = appendLedger(valid, { ledger: tmp });
    ok(out.appended === 1, '合法行追加写盘（临时账本 tmp/）');
    const lines = fs.readFileSync(tmp, 'utf8').trim().split('\n');
    ok(lines.length === 1 && JSON.parse(lines[0]).run_id === 'selftest_001', '往返读回字段一致');
    try { appendLedger({ ...valid, question: '' }, { ledger: tmp }); ok(false, '非法行被拒绝写盘'); }
    catch { ok(true, '非法行被拒绝写盘（未产生半条）'); }
    fs.rmSync(tmp, { force: true });

    console.log('\n  route-ledger selftest: ' + pass + '/' + (pass + fail));
    process.exit(fail ? 1 : 0);
  }

  if (argv.includes('--row')) {
    const row = JSON.parse(argOf('--row', '{}'));
    const out = appendLedger(row, { ledger });
    console.log(JSON.stringify(out, null, 2));
    return;
  }

  if (argv.includes('--from-file')) {
    const file = path.resolve(ROOT, argOf('--from-file', ''));
    const rows = JSON.parse(fs.readFileSync(file, 'utf8'));
    const out = appendLedger(rows, { ledger });
    console.log(JSON.stringify(out, null, 2));
    return;
  }

  console.log(JSON.stringify({
    ledger: LEDGER_PATH,
    usage: 'node route-ledger.mjs --row \'<json>\' | --from-file <row.json> | --selftest',
  }, null, 2));
}

if (process.argv[1] && process.argv[1].endsWith('route-ledger.mjs')) main();
