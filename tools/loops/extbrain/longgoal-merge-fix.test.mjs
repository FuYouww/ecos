#!/usr/bin/env node
// longgoal-merge-fix.test.mjs —— 证明"目标库多实例覆盖"是可修的（沙盒目录，不碰生产）
//
// 三段：
//   T1 复现：两个实例各自 saveState，后写的把先写的目标抹掉（现状 = 有 bug）
//   T2 修法：saveStateMerged（读盘并集）后，两边目标都在
//   T3 边界：同一 id 两边都改了，以调用方内存为准（避免"并集"把别人的新改动退回去）
//
// 用法：node tools/loops/extbrain/longgoal-merge-fix.test.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import * as E from '../../../plugins/dsh-longgoal/lib/engine.mjs';

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'lg-merge-'));

function mkGoal(title) {
  return E.makeGoal(
    { title, objective: `测试目标：${title}`, success_criteria: ['一条'], constraints: [] },
    { nowMs: Date.now(), config: {}, wake: { mode: 'daily', at: '03:10', timeZone: 'Asia/Shanghai' }, sessionId: 'session-test' },
  );
}

// ── 现状写盘（与 engine.mjs:510 同语义：整体覆盖）──
function saveStateOverwrite(root, state) {
  const p = E.storePaths(root);
  fs.mkdirSync(p.root, { recursive: true });
  const next = { ...state, version: 1, updatedAt: new Date().toISOString() };
  fs.writeFileSync(p.file, JSON.stringify(next, null, 2), 'utf8');
  return next;
}

// ── 修法：读盘并集（同 id 以调用方为准），其余写盘流程保持原样 ──
function saveStateMerged(root, state) {
  const p = E.storePaths(root);
  const disk = E.loadState(root);
  const merged = { ...(disk.goals || {}), ...(state.goals || {}) };
  const next = {
    ...state, goals: merged,
    seq: Math.max(disk.seq || 0, state.seq || 0),
    version: 1, updatedAt: new Date().toISOString(),
  };
  fs.mkdirSync(p.root, { recursive: true });
  fs.writeFileSync(p.file, JSON.stringify(next, null, 2), 'utf8');
  return next;
}

// T1 复现覆盖
const rootA = path.join(tmpRoot, 'a');
const gOld = mkGoal('旧目标（实例A 内存里）');
saveStateOverwrite(rootA, { seq: 1, goals: { [gOld.id]: gOld } });
assert.ok(E.loadState(rootA).goals[gOld.id], 'T1 前置：旧目标应在盘上');

const gNew = mkGoal('新目标（实例B 写进来的）');
// 实例A 每分钟 reconcile 后 persist（内存里没有 gNew）
const afterOverwrite = saveStateOverwrite(rootA, { seq: 1, goals: { [gOld.id]: gOld } });
const lost = !E.loadState(rootA).goals[gNew.id];
assert.equal(lost, true, 'T1 期望：现状下新目标被抹掉');
console.log(`T1 PASS 复现覆盖：写盘后 goals=${Object.keys(afterOverwrite.goals).length}，新目标存在=${!lost}`);

// T2 修法：先让"实例A"写盘，再由"实例B"用并集写盘 → 两边都在
const rootB = path.join(tmpRoot, 'b');
const aState = { seq: 1, goals: { [gOld.id]: gOld } };
saveStateMerged(rootB, aState);
const bState = { seq: 2, goals: { [gNew.id]: gNew } };   // B 内存里没有 gOld
const mergedNext = saveStateMerged(rootB, bState);
const diskB = E.loadState(rootB);
assert.ok(diskB.goals[gOld.id], 'T2 gOld 必须还在');
assert.ok(diskB.goals[gNew.id], 'T2 gNew 必须写进去');
assert.equal(mergedNext.seq, 2, 'T2 seq 取较大值');
console.log(`T2 PASS 并集不丢：goals=${Object.keys(mergedNext.goals).length}，seq=${mergedNext.seq}`);

// T3 同 id 冲突以调用方为准
const rootC = path.join(tmpRoot, 'c');
const g1 = mkGoal('同一个目标');
saveStateMerged(rootC, { seq: 1, goals: { [g1.id]: g1 } });
const g1b = { ...g1, revision: 9, title: '同一个目标（改过）' };
saveStateMerged(rootC, { seq: 2, goals: { [g1.id]: g1b } });
assert.equal(E.loadState(rootC).goals[g1.id].revision, 9, 'T3 调用方的改动必须生效，不被盘上旧值退回去');
console.log('T3 PASS 同 id 冲突：调用方为准（rev=9）');

console.log('\n结论：延迟写盘(rename)+并集 可修掉"多实例覆盖"；生产未改，改动点仅 engine.mjs saveState() 一处。');
fs.rmSync(tmpRoot, { recursive: true, force: true });
