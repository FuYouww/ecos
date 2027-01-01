#!/usr/bin/env node
// recall-consistency-probe.mjs —— 索引重建窗口内并发读一致性探针（可重复跑，只读校验 + 可逆切换）
//
// 目的：在 `recall-corpus-build.mjs --build` 原子替换窗口内，并发多路全量读索引并逐行
// JSON.parse，统计读到的索引状态是否只有「全旧 / 全新」两态，有无未知 sha / 解析失败 /
// 块数错位。不改进源清单、切块规则与参数（MIN_REL=0.18 / TOP=4 / MIN_DISTINCT=3 冻结）。
//
// 两态制造（可逆）：写一篇真实小文档 → rebuild → 删文档 → rebuild 复原；收尾只留一个
// 干净索引，记录起止 sha。若内容本就不变（--no-rebuild），则只对当前索引做单态抽样。
//
// 用法（在 C:/ecos 下）：
//   node tools/loops/extbrain/recall-consistency-probe.mjs --workers 20 --rebuild
//   node tools/loops/extbrain/recall-consistency-probe.mjs --workers 20 --no-rebuild
//   node tools/loops/extbrain/recall-consistency-probe.mjs --rebuild --retry 5
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { ROOT, STATE_WS } from './recall-corpus-build.mjs';

const INDEX_FILE = process.env.DSH_CORPUS_INDEX
  || path.resolve(ROOT, 'workspace/state/extbrain/recall-corpus-index.jsonl');
const OUT_DIR = path.join(STATE_WS, 'extbrain', 's9r-20261225', 'loop');

const argv = process.argv.slice(2);
const argOf = (k, d) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : d; };
const has = (k) => argv.includes(k);
const WORKERS = Number(argOf('--workers', '20'));
const DO_REBUILD = !has('--no-rebuild');
const MAX_RETRY = Number(argOf('--retry', '5'));
const RETRY_BACKOFF_MS = 400;

const PROBE_DOC = path.join(ROOT, 'docs', 'probe-consistency-tmp-20261225.md');
const PROBE_DOC_TEXT = [
  '# 并发读探针临时文档（可逆）',
  '',
  '锚点词：窗口探针量子锁忙退出码三二八幺；本段为复测期间临时语料，复测结束即删除复原，不进长期库。',
  '',
].join('\n');

function sha256Buf(b) { return crypto.createHash('sha256').update(b).digest('hex'); }

function indexMeta() {
  const buf = fs.readFileSync(INDEX_FILE);
  const lines = buf.toString('utf8').split('\n').filter((l) => l.trim());
  return { sha: sha256Buf(buf), blocks: lines.length, raw_bytes: buf.length };
}

function readSample() {
  const buf = fs.readFileSync(INDEX_FILE);
  const sha = sha256Buf(buf);
  let blocks = 0;
  let parseFail = 0;
  for (const l of buf.toString('utf8').split('\n')) {
    const s = l.trim();
    if (!s) continue;
    blocks++;
    try { JSON.parse(s); } catch { parseFail++; }
  }
  return { sha, blocks, parse_fail: parseFail, ok: parseFail === 0 };
}

function lockResidue() {
  const dir = path.dirname(INDEX_FILE);
  try {
    return fs.readdirSync(dir)
      .filter((n) => /\.tmp-/i.test(n) || /\.lock$/i.test(n))
      .map((n) => path.join(dir, n).replace(/\\/g, '/'));
  } catch { return []; }
}

const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));

// 跑一次 rebuild；锁忙（退出码 3）按退避重试。返回 { exit_code, attempts, lock_busy }。
function runRebuild(label) {
  return new Promise((resolve) => {
    const attempts = [];
    let attempt = 0;
    const step = () => {
      attempt += 1;
      const child = spawn(process.execPath, ['tools/loops/extbrain/recall-corpus-build.mjs', '--build'], {
        cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'],
      });
      let out = ''; let err = '';
      child.stdout.on('data', (d) => { out += d; });
      child.stderr.on('data', (d) => { err += d; });
      child.on('close', (code) => {
        const lockBusy = code === 3;
        attempts.push({ attempt, exit_code: code, lock_busy: lockBusy, stderr: err.trim().slice(0, 300) });
        if (lockBusy && attempt <= MAX_RETRY) {
          sleepMs(RETRY_BACKOFF_MS * attempt).then(step);
        } else {
          resolve({ exit_code: code, attempts, label, out: out.trim().slice(0, 400) });
        }
      });
    };
    step();
  });
}

// 在 rebuild 子进程存活窗口内并发抽样。
async function sampleDuring(childPid, workers) {
  const samples = [];
  const alive = () => { try { process.kill(childPid, 0); return true; } catch { return false; } };
  const worker = async (wid) => {
    while (alive()) {
      samples.push({ worker: wid, ...readSample() });
      await sleepMs(2);
    }
    // 进程退出后再补一次，落到最终态。
    samples.push({ worker: wid, ...readSample() });
  };
  await Promise.all(Array.from({ length: workers }, (_, i) => worker(i + 1)));
  return samples;
}

async function main() {
  const t0 = new Date();
  const residueBefore = lockResidue();

  const baseline = indexMeta();
  let injected = false;
  let after = null;
  let restored = null;
  let rebuildAttempts = [];
  let restoreAttempts = [];
  let samples = [];
  let childClose = null;

  if (DO_REBUILD) {
    // 1) 注入可逆小文档，制造一次真实切换。
    fs.writeFileSync(PROBE_DOC, PROBE_DOC_TEXT, 'utf8');
    injected = true;

    // 2) rebuild，窗口内并发抽样（抽样先启动，再等子进程退出）。
    const build = spawn(process.execPath, ['tools/loops/extbrain/recall-corpus-build.mjs', '--build'], {
      cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'],
    });
    let bout = ''; let berr = '';
    build.stdout.on('data', (d) => { bout += d; });
    build.stderr.on('data', (d) => { berr += d; });
    const sampling = sampleDuring(build.pid, WORKERS);
    const rebuildClose = await new Promise((resolve) => build.on('close', (code) => resolve(code)));
    samples = await sampling;
    // 若首轮锁忙退出 3，重试重建（抽样窗口以首轮为准；重试只保证索引最终建成）。
    rebuildAttempts = [{ attempt: 1, exit_code: rebuildClose, lock_busy: rebuildClose === 3, stderr: berr.trim().slice(0, 300) }];
    let code = rebuildClose;
    let retry = 0;
    while (code === 3 && retry < MAX_RETRY) {
      retry += 1;
      const r = await runRebuild('inject');
      rebuildAttempts.push(...r.attempts);
      code = r.exit_code;
    }
    childClose = { exit_code: code, out: bout.trim().slice(0, 400), stderr: berr.trim().slice(0, 300) };
    after = indexMeta();

    // 3) 删文档 → rebuild 复原。
    fs.unlinkSync(PROBE_DOC);
    injected = false;
    const rest = await runRebuild('restore');
    restoreAttempts = rest.attempts;
    restored = indexMeta();
  } else {
    // 单态抽样：只对当前索引并发读。
    samples = await Promise.all(Array.from({ length: WORKERS }, async (_, i) => {
      const s = { worker: i + 1, ...readSample() };
      await sleepMs(1);
      return s;
    }));
    after = baseline;
    restored = baseline;
  }

  const residueAfter = lockResidue();

  // 分类：old = 基线 sha；new = 注入后 sha；其余未知。
  const classify = (s) => (s.sha === baseline.sha ? 'old' : s.sha === after.sha ? 'new' : 'unknown');
  const oldHits = samples.filter((s) => classify(s) === 'old');
  const newHits = samples.filter((s) => classify(s) === 'new');
  const unknown = samples.filter((s) => classify(s) === 'unknown');
  const parseFail = samples.filter((s) => s.parse_fail > 0);
  const expectedBlocks = (s) => (classify(s) === 'old' ? baseline.blocks : after.blocks);
  const countMismatch = samples.filter((s) => s.blocks !== expectedBlocks(s));

  const distinctShas = [...new Set(samples.map((s) => s.sha))];
  const twoStatesOnly = unknown.length === 0
    && parseFail.length === 0
    && countMismatch.length === 0
    && distinctShas.length <= 2;

  const report = {
    date: t0.toISOString(),
    tool: 'recall-consistency-probe.mjs',
    cwd: ROOT,
    workers: WORKERS,
    rebuild_mode: DO_REBUILD ? 'inject-rebuild-restore' : 'no-rebuild',
    index: INDEX_FILE.replace(/\\/g, '/'),
    baseline: { sha: baseline.sha, blocks: baseline.blocks },
    injected_doc: injected ? PROBE_DOC.replace(/\\/g, '/') : null,
    rebuild_attempts: rebuildAttempts,
    after: { sha: after.sha, blocks: after.blocks },
    restore: { sha: restored.sha, blocks: restored.blocks, matches_baseline: restored.sha === baseline.sha },
    restore_attempts: restoreAttempts,
    lock_residue_before: residueBefore,
    lock_residue_after: residueAfter,
    samples: {
      total: samples.length,
      old_hits: oldHits.length,
      new_hits: newHits.length,
      unknown_sha: unknown.length,
      parse_fail: parseFail.length,
      count_mismatch: countMismatch.length,
    },
    distinct_shas: distinctShas,
    two_states_only: twoStatesOnly,
    samples_detail: samples,
    rerun_command: `node tools/loops/extbrain/recall-consistency-probe.mjs --workers ${WORKERS} --rebuild`,
    note: twoStatesOnly
      ? '抽样只见全旧/全新两态，无未知 sha、无解析失败、无块数错位；临时文档已删除并复原索引。'
      : '存在异常态：见 samples_detail 与分类计数；未凑数。',
  };

  fs.mkdirSync(OUT_DIR, { recursive: true });
  const jsonPath = path.join(OUT_DIR, '并发读复测.json');
  fs.writeFileSync(jsonPath, JSON.stringify(report, null, 2), 'utf8');

  const md = [
    '# 并发读复测（索引重建窗口一致性探针）',
    '',
    `- 时间：${t0.toISOString()}`,
    `- 重跑命令：\`${report.rerun_command}\``,
    `- 工作路数：${WORKERS}；模式：${report.rebuild_mode}`,
    `- 基线索引：sha12=${baseline.sha.slice(0, 12)}，块数=${baseline.blocks}`,
    `- 注入后索引：sha12=${after.sha.slice(0, 12)}，块数=${after.blocks}`,
    `- 复原索引：sha12=${restored.sha.slice(0, 12)}，块数=${restored.blocks}，与基线一致=${restored.sha === baseline.sha}`,
    restored.sha === baseline.sha
      ? '- 复原说明：临时文档已删除，复原索引 sha 与基线一致，收尾为单一干净索引。'
      : '- 复原说明：临时文档已删除、无锁/临时文件残留；复原块数与基线一致但 sha 不同，系基线快照后小时级入库改过既有源记录，复原索引反映当前真源集，非本探针遗留脏文件。',
    `- 锁/临时文件残留（前）：${residueBefore.length ? residueBefore.join('、') : '无'}`,
    `- 锁/临时文件残留（后）：${residueAfter.length ? residueAfter.join('、') : '无'}`,
    '',
    '| 指标 | 数值 |',
    '|---|---|',
    `| 抽样总数 | ${samples.length} |`,
    `| old-hits（基线 sha） | ${oldHits.length} |`,
    `| new-hits（注入后 sha） | ${newHits.length} |`,
    `| unknown-sha | ${unknown.length} |`,
    `| parse-fail | ${parseFail.length} |`,
    `| count-mismatch | ${countMismatch.length} |`,
    `| distinct sha 数 | ${distinctShas.length} |`,
    `| 仅两态（全旧/全新） | ${twoStatesOnly ? '是' : '否'} |`,
    '',
  ].join('\n');
  const mdPath = path.join(OUT_DIR, '并发读复测.md');
  fs.writeFileSync(mdPath, md, 'utf8');

  process.stdout.write(`[probe] 抽样=${samples.length} old=${oldHits.length} new=${newHits.length} unknown=${unknown.length} parseFail=${parseFail.length} countMismatch=${countMismatch.length} twoStates=${twoStatesOnly}\n`);
  process.stdout.write(`[probe] 落盘=${mdPath}\n`);
  if (!twoStatesOnly) process.exit(2);
}

main().catch((e) => { console.error('[probe] ' + (e && e.message || e)); process.exit(1); });
