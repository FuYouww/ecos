#!/usr/bin/env node
// ledger-tz-normalize.mjs —— 台账时间戳存量规范化（一次性可复跑；只换表示，不改时刻）
//
// 口径：
//   · 仅把 UTC `Z` 行的 `ts` 改写为同一瞬时的 `+08:00` 表达；`+08:00` 行原样保留；
//   · 只替换行内 `"ts":"..."` 子串，其余字段一字不动；行数、行序不变；
//   · 逐行校验 Date.parse(改前) === Date.parse(改后)；并与备份逐行比对非 ts 部分。
//
// 用法（在 C:/ecos 下）：
//   node tools/loops/extbrain/ledger-tz-normalize.mjs            # 规范化 + 出校验报告
//   node tools/loops/extbrain/ledger-tz-normalize.mjs --check  # 只校验，不写
import fs from 'node:fs';
import path from 'node:path';
import { ROOT, STATE_WS } from './recall-corpus-build.mjs';
import { isoLocal } from './loop-ledger.mjs';

const LEDGER = process.env.DSH_LOOP_LEDGER
  || path.join(STATE_WS, 'extbrain', 'loop-ledger.jsonl');
const BACKUP = LEDGER + '.bak-tz-20261225';
const CHECK = process.argv.includes('--check');

const TS_RE = /"ts"\s*:\s*"([^"]+)"/;

function readLines(p) {
  const raw = fs.readFileSync(p, 'utf8');
  const eol = raw.includes('\r\n') ? '\r\n' : '\n';
  return { lines: raw.split(eol), eol };
}

function main() {
  const { lines, eol } = readLines(LEDGER);
  const backupLines = fs.existsSync(BACKUP) ? readLines(BACKUP).lines : null;

  let zBefore = 0;
  let converted = 0;
  const out = [];
  const instantChecks = [];

  for (const line of lines) {
    if (!line.trim()) { out.push(line); continue; }
    const m = line.match(TS_RE);
    if (!m) { out.push(line); continue; }
    const oldTs = m[1];
    if (oldTs.endsWith('Z')) zBefore++;
    const oldMs = Date.parse(oldTs);
    let newLine = line;
    let newTs = oldTs;
    if (oldTs.endsWith('Z')) {
      newTs = isoLocal(oldMs);
      newLine = line.replace(TS_RE, `"ts": ${JSON.stringify(newTs)}`);
      converted++;
    }
    const newMs = Date.parse(newTs);
    instantChecks.push({ ok: oldMs === newMs, oldMs, newMs });
    out.push(newLine);
  }

  const badInstants = instantChecks.filter((c) => !c.ok);

  // 与备份逐行比对：行数、顺序、非 ts 子串一致、瞬时相等。
  let backupReport = { compared: false, rowCountSame: null, orderSame: null, otherFieldsSame: null, instantSame: null };
  if (backupLines) {
    const bTrim = backupLines.filter((l) => l.trim());
    const nTrim = out.filter((l) => l.trim());
    backupReport.rowCountSame = bTrim.length === nTrim.length;
    backupReport.appended_rows = Math.max(0, nTrim.length - bTrim.length);
    const common = Math.min(bTrim.length, nTrim.length);
    backupReport.orderSame = bTrim.slice(0, common).map((l) => l.replace(TS_RE, '')).join('\u0001')
      === nTrim.slice(0, common).map((l) => l.replace(TS_RE, '')).join('\u0001');
    let otherFieldsSame = true;
    let instantSame = true;
    for (let i = 0; i < common; i++) {
      const b = bTrim[i];
      const n = nTrim[i];
      const bm = b.match(TS_RE);
      const nm = n.match(TS_RE);
      if (!bm || !nm) { otherFieldsSame = false; continue; }
      const bRest = b.replace(TS_RE, '');
      const nRest = n.replace(TS_RE, '');
      if (bRest !== nRest) otherFieldsSame = false;
      if (Date.parse(bm[1]) !== Date.parse(nm[1])) instantSame = false;
    }
    backupReport.otherFieldsSame = otherFieldsSame;
    backupReport.instantSame = instantSame;
    backupReport.compared = true;
  }

  const zAfter = out.filter((l) => TS_RE.test(l) && /"ts"\s*:\s*"[^"]*Z"/.test(l)).length;

  const report = {
    ledger: LEDGER.replace(/\\/g, '/'),
    backup: BACKUP.replace(/\\/g, '/'),
    mode: CHECK ? 'check-only' : 'normalize',
    row_count: out.filter((l) => l.trim()).length,
    z_rows_before: zBefore,
    z_rows_after: zAfter,
    converted,
    instant_mismatch_rows: badInstants.length,
    backup_compared: backupReport,
  };

  if (!CHECK) fs.writeFileSync(LEDGER, out.join(eol), 'utf8');
  console.log(JSON.stringify(report, null, 2));

  const pass = zAfter === 0 && badInstants.length === 0
    && (!backupReport.compared || (backupReport.orderSame && backupReport.otherFieldsSame && backupReport.instantSame));
  if (!pass) { console.error('[tz-check] 未通过：见上报告'); process.exit(1); }
}

if (process.argv[1] && process.argv[1].endsWith('ledger-tz-normalize.mjs')) main();
