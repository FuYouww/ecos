#!/usr/bin/env node
// ingest-hourly.mjs —— 外脑端到端闭环第 2 步：按小时自走入库（runner）
//
// 定位：只调用既有的全量重建（recall-corpus-build.mjs --build，源清单/排除规则/
//       块切分规则/参数一律不改），然后做快照比对、留痕、追加 ledger。
//
// 口径（不可放宽）：
//   · 索引是唯一派生源，可一键从真源重建；本脚本不写手工补丁、不改门槛/top/min-rel。
//   · 状态快照：workspace/state/extbrain/ingest-state.json（上次 sha / 块数 / 文件清单 sha / 每文件块数）。
//   · ledger：loop-ledger.jsonl 只追加，不重写；字段名固定见 appendLedger。
//
// 退出码：0 成功且无变化（含首次基线）；2 成功有变化；1 失败（失败原因进 note 并追加失败行）。
//
// 用法：node tools/loops/extbrain/ingest-hourly.mjs

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';

const ROOT = process.env.DSH_ROOT || 'C:/ecos';
const STATE_DIR = path.resolve(ROOT, 'workspace/state/extbrain');
const INDEX = path.join(STATE_DIR, 'recall-corpus-index.jsonl');
const STATE_FILE = path.join(STATE_DIR, 'ingest-state.json');
const LEDGER = path.join(STATE_DIR, 'loop-ledger.jsonl');
const BUILD = process.env.DSH_BUILD_SCRIPT || path.join(ROOT, 'tools/loops/extbrain/recall-corpus-build.mjs');
const LOG = path.join(STATE_DIR, 'ingest-hourly.log');

const MAX_LIST = 50; // ledger/证据里逐条列出的新增文件上限

const sha256 = (s) => crypto.createHash('sha256').update(s, 'utf8').digest('hex');
const sha12 = (hex) => String(hex).slice(0, 12);

function pad(n) { return String(n).padStart(2, '0'); }

// 本地带时区 ISO（+08:00 形式），不用 UTC Z。
function localTs() {
  const d = new Date();
  const offMin = -d.getTimezoneOffset();
  const sign = offMin >= 0 ? '+' : '-';
  const ao = Math.abs(offMin);
  const oh = pad(Math.floor(ao / 60));
  const om = pad(ao % 60);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T` +
    `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}${sign}${oh}:${om}`;
}

function runId() {
  const d = new Date();
  return `ing_${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}` +
    `${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
}

function appendLog(line) {
  try {
    fs.mkdirSync(STATE_DIR, { recursive: true });
    fs.appendFileSync(LOG, line + '\n', 'utf8');
  } catch { /* 日志失败不阻断主流程 */ }
}

// 只追加；若文件不存在则创建。字段名与 subtask schema 完全一致。
function appendLedger(row) {
  fs.mkdirSync(path.dirname(LEDGER), { recursive: true });
  fs.appendFileSync(LEDGER, JSON.stringify(row) + '\n', 'utf8');
}

function failureRow(reason, runIdValue, detail) {
  return {
    ts: localTs(),
    run_id: runIdValue,
    stage: 'ingest',
    index_sha: null,
    question: null,
    block_id: null,
    rel: null,
    source_file: null,
    start_line: null,
    end_line: null,
    citation_ok: null,
    note: `failure: ${reason}` + (detail ? ` | ${detail}` : ''),
  };
}

// 读索引 → 按物理文件（source_file）聚合块数与块明细。
// 注：既有 jsonl 源一个物理文件对应多条行级 rel_path，文件身份以 source_file 为准。
function readIndex() {
  if (!fs.existsSync(INDEX)) throw new Error(`索引不存在: ${INDEX}`);
  const raw = fs.readFileSync(INDEX, 'utf8').replace(/^\uFEFF/, '');
  const lines = raw.split('\n').filter((s) => s.trim());
  const files = {};      // source_file -> { rel_path, blocks }
  const blocks = [];     // { block_id, rel_path, source_file, start_line, end_line }
  for (const line of lines) {
    let d;
    try { d = JSON.parse(line); } catch { continue; }
    if (!d || !d.source_file) continue;
    if (!files[d.source_file]) files[d.source_file] = { rel_path: d.rel_path, blocks: 0 };
    files[d.source_file].blocks += 1;
    blocks.push({
      block_id: d.block_id,
      rel_path: d.rel_path,
      source_file: d.source_file,
      start_line: d.start_line,
      end_line: d.end_line,
    });
  }
  const fileListSha = sha256(Object.keys(files).sort().join('\n'));
  return { files, blocks, totalBlocks: blocks.length, fileListSha };
}

function loadPrior() {
  if (!fs.existsSync(STATE_FILE)) return null;
  try { return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')); }
  catch { return null; }
}

function saveState(state) {
  const tmp = STATE_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2), 'utf8');
  fs.renameSync(tmp, STATE_FILE);
}

function main() {
  const rid = runId();
  const t0 = Date.now();

  // 1) 调用既有全量重建（不改源/规则/参数）。
  const built = spawnSync(process.execPath, [BUILD, '--build'], {
    cwd: ROOT,
    encoding: 'utf8',
    windowsHide: true,
  });
  if (built.error) {
    const reason = `spawn 失败: ${built.error.message}`;
    appendLedger(failureRow(reason, rid));
    appendLog(`[${localTs()}] ${rid} FAIL ${reason}`);
    console.error(`[ingest] ${reason}`);
    process.exit(1);
  }
  const buildOut = (built.stdout || '').trim();
  const buildErr = (built.stderr || '').trim();
  if (built.status !== 0) {
    const reason = built.status === 3 ? 'index lock busy (另一构建持有锁，未排队硬闯)' : `build 退出码 ${built.status}`;
    appendLedger(failureRow(reason, rid, `stderr: ${buildErr.slice(0, 300)}`));
    appendLog(`[${localTs()}] ${rid} FAIL ${reason}\n${buildErr}`);
    console.error(buildOut); console.error(buildErr);
    process.exit(built.status === 3 ? 3 : 1);
  }

  // 2) 读新索引并算指纹。
  let cur;
  try {
    cur = readIndex();
  } catch (e) {
    const reason = `读索引失败: ${e.message}`;
    appendLedger(failureRow(reason, rid));
    appendLog(`[${localTs()}] ${rid} FAIL ${reason}`);
    process.exit(1);
  }
  const indexBytes = fs.readFileSync(INDEX);
  const indexSha = crypto.createHash('sha256').update(indexBytes).digest('hex');
  const totalFiles = Object.keys(cur.files).length;

  // 3) 与上次快照比对。
  const prior = loadPrior();
  const oldFiles = prior?.files || {};
  const addedFiles = Object.keys(cur.files)
    .filter((sf) => !(sf in oldFiles))
    .sort()
    .map((sf) => ({ source_file: sf, rel_path: cur.files[sf].rel_path, blocks: cur.files[sf].blocks }));
  const droppedFiles = Object.keys(oldFiles)
    .filter((sf) => !(sf in cur.files))
    .sort()
    .map((sf) => ({ source_file: sf, rel_path: oldFiles[sf].rel_path, blocks: oldFiles[sf].blocks }));
  const blocksDelta = prior ? cur.totalBlocks - prior.total_blocks : null;

  let status;
  if (!prior) status = 'baseline';
  else if (prior.index_sha === indexSha) status = 'unchanged';
  else status = 'changed';

  const delta = {
    status,
    added_count: addedFiles.length,
    dropped_count: droppedFiles.length,
    blocks_delta: blocksDelta,
    added_files: addedFiles.slice(0, MAX_LIST),
    added_files_truncated: addedFiles.length > MAX_LIST,
    dropped_files: droppedFiles,
  };

  // 4) 追加 ledger（只追加）。
  let note;
  if (status === 'baseline') {
    note = `baseline: total ${cur.totalBlocks} blocks / ${totalFiles} files / sha12 ${sha12(indexSha)}`;
  } else if (status === 'unchanged') {
    note = `unchanged / total ${cur.totalBlocks} blocks / sha12 ${sha12(indexSha)}`;
  } else {
    const sign = blocksDelta >= 0 ? '+' : '';
    note = `added ${addedFiles.length} files / ${sign}${blocksDelta} blocks / total ${cur.totalBlocks} blocks` +
      (droppedFiles.length ? ` / dropped ${droppedFiles.length} files` : '');
  }

  appendLedger({
    ts: localTs(),
    run_id: rid,
    stage: 'ingest',
    index_sha: indexSha,
    question: null,
    block_id: null,
    rel: null,
    source_file: null,
    start_line: null,
    end_line: null,
    citation_ok: null,
    note,
  });

  // 5) 落新快照（成功才写）。
  saveState({
    index_sha: indexSha,
    total_blocks: cur.totalBlocks,
    total_files: totalFiles,
    file_list_sha: cur.fileListSha,
    files: Object.fromEntries(Object.entries(cur.files).map(([sf, v]) => [sf, { rel_path: v.rel_path, blocks: v.blocks }])),
    updated_at: localTs(),
    run_id: rid,
  });

  // 6) 控制台/日志留痕。
  const secs = ((Date.now() - t0) / 1000).toFixed(2);
  const summary = {
    run_id: rid, status, index_sha: indexSha, sha12: sha12(indexSha),
    total_files: totalFiles, total_blocks: cur.totalBlocks,
    blocks_delta: blocksDelta, added_count: addedFiles.length,
    dropped_count: droppedFiles.length, elapsed_s: Number(secs),
    added_files: addedFiles.slice(0, MAX_LIST),
    added_files_truncated: addedFiles.length > MAX_LIST,
  };
  appendLog(`[${localTs()}] ${rid} ${status} blocks=${cur.totalBlocks} files=${totalFiles} ` +
    `delta=${blocksDelta == null ? 'n/a' : (blocksDelta >= 0 ? '+' : '') + blocksDelta} ` +
    `added=${addedFiles.length} dropped=${droppedFiles.length} sha12=${sha12(indexSha)} (${secs}s)`);
  console.log('[ingest] ' + JSON.stringify(summary, null, 2));
  if (buildOut) console.log(buildOut);
  if (buildErr) console.error(buildErr);

  const exitCode = status === 'changed' ? 2 : 0;
  process.exit(exitCode);
}

main();
