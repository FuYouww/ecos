#!/usr/bin/env node
// writer-lock.mjs —— 单一写者自证锁（CAS 修复演练副本 / 未上线）
//
// 本次修复（ECOS 2026-11-19 方案 A）：把心跳从主锁拆到独立 <lock>.hb 文件。
// 主锁 acquire 写入后不再被 heartbeat 改写；迟到的旧 nonce 心跳碰不到主锁，
// 因此无法在接管后制造"两个实例都自以为持有"。
//
// 主锁 <lock>   : {owner,pid,host,nonce,acquiredAt,ttlMs}  —— 写死，心跳不碰
// 心跳 <lock>.hb: {nonce,pid,ts}                          —— temp+rename 原子替换
// 有效判定: pid 活 && hb.nonce === 主锁.nonce && hb.pid === 主锁.pid && (now-hb.ts) <= ttl
//
// 边界：本文件在 workspace/tmp 演练，未替换 tools/loops 真源码，未改在跑实例。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { pathToFileURL } from 'node:url'

const DEFAULT_TTL_MS = 180_000
const hbPathOf = (lockPath) => lockPath + '.hb'

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try { process.kill(pid, 0); return true } catch (e) { return e.code === 'EPERM' }
}
function readLock(lockPath) {
  try { return JSON.parse(fs.readFileSync(lockPath, 'utf8')) } catch { return null }
}
function readHb(lockPath) {
  try { return JSON.parse(fs.readFileSync(hbPathOf(lockPath), 'utf8')) } catch { return null }
}
function createExclusive(lockPath, rec) {
  let fd
  try { fd = fs.openSync(lockPath, 'wx') } catch (e) {
    if (e.code === 'EEXIST') return false
    throw e
  }
  try { fs.writeSync(fd, JSON.stringify(rec)) } finally { fs.closeSync(fd) }
  return true
}
function writeHb(lockPath, nonce, pid) {
  const hb = { nonce, pid, ts: Date.now() }
  const tmp = `${hbPathOf(lockPath)}.tmp-${pid}-${crypto.randomBytes(4).toString('hex')}`
  fs.writeFileSync(tmp, JSON.stringify(hb))
  fs.renameSync(tmp, hbPathOf(lockPath))
  return hb
}
function newRecord(owner, ttlMs) {
  const now = Date.now()
  return {
    owner: String(owner || 'unknown'),
    pid: process.pid,
    host: os.hostname(),
    nonce: crypto.randomBytes(4).toString('hex'),
    acquiredAt: now,
    ttlMs,
  }
}

/** 读状态，不写任何东西 */
export function inspect(lockPath) {
  const rec = readLock(lockPath)
  if (!rec) return { held: false, exists: fs.existsSync(lockPath) }
  const hb = readHb(lockPath)
  const hbMatch = !!(hb && hb.nonce === rec.nonce && hb.pid === rec.pid)
  const tsRef = hbMatch ? Number(hb.ts) : Number(rec.acquiredAt || 0)
  const ageMs = Date.now() - tsRef
  const ttl = Number(rec.ttlMs || DEFAULT_TTL_MS)
  const alive = pidAlive(Number(rec.pid))
  return {
    held: true, exists: true, record: rec, hb,
    ageMs, alive, expired: ageMs > ttl,
    staleHb: !hbMatch,
    healthy: alive && ageMs <= ttl && hbMatch,
  }
}

/**
 * 抢锁。成功即写主锁 + 初始心跳。
 * @returns {{ok:boolean, lockPath:string, record?:object, holder?:object, tookOver?:boolean, reason?:string}}
 */
export function acquire(lockPath, opts = {}) {
  const owner = opts.owner || 'writer'
  const ttlMs = Number(opts.ttlMs || DEFAULT_TTL_MS)
  const rec = newRecord(owner, ttlMs)
  fs.mkdirSync(path.dirname(lockPath), { recursive: true })

  if (createExclusive(lockPath, rec)) {
    writeHb(lockPath, rec.nonce, rec.pid)
    return { ok: true, lockPath, record: rec }
  }

  const cur = readLock(lockPath)
  const hb = readHb(lockPath)
  const hbMatch = !!(hb && hb.nonce === (cur && cur.nonce) && hb.pid === (cur && cur.pid))
  const tsRef = hbMatch ? Number(hb.ts) : Number((cur && cur.acquiredAt) || 0)
  const age = Date.now() - tsRef
  const dead = cur ? !pidAlive(Number(cur.pid)) : false
  const stale = cur ? age > Number(cur.ttlMs || DEFAULT_TTL_MS) : true

  if (!dead && !stale) return { ok: false, lockPath, holder: cur, reason: 'held-by-live-writer' }

  const tomb = `${lockPath}.stale-${Date.now()}-${process.pid}`
  try { fs.renameSync(lockPath, tomb) } catch { /* 别人先接管了 */ }
  if (createExclusive(lockPath, rec)) {
    writeHb(lockPath, rec.nonce, rec.pid)
    try { fs.unlinkSync(tomb) } catch {}
    try { fs.unlinkSync(hbPathOf(tomb)) } catch {}
    return { ok: true, lockPath, record: rec, tookOver: true, reason: dead ? 'pid-dead' : 'ttl-expired' }
  }
  return { ok: false, lockPath, holder: readLock(lockPath), reason: 'lost-takeover-race' }
}

/**
 * 刷新心跳——只写 <lock>.hb，绝不碰主锁。
 * 传入 nonce 时严格校验：接管后的旧 nonce 直接 not-owner（不会误续新锁）。
 * 不传 nonce 时只按 pid 校验（兼容 statefile.js 现有调用；它当前不调 heartbeat）。
 */
export function heartbeat(lockPath, nonce) {
  const cur = readLock(lockPath)
  if (!cur) return { ok: false, reason: 'no-lock' }
  if (cur.pid !== process.pid || cur.owner == null) return { ok: false, reason: 'not-owner', holder: cur }
  if (nonce != null && nonce !== cur.nonce) return { ok: false, reason: 'stale-nonce', holder: cur }
  const hb = writeHb(lockPath, cur.nonce, cur.pid)
  return { ok: true, record: cur, hb }
}

/** 释放；pid 必须匹配。同时清理心跳文件。 */
export function release(lockPath) {
  const cur = readLock(lockPath)
  if (!cur) {
    try { fs.unlinkSync(hbPathOf(lockPath)) } catch {}
    return { ok: true, alreadyGone: true }
  }
  if (cur.pid !== process.pid) return { ok: false, reason: 'not-owner', holder: cur }
  try { fs.unlinkSync(lockPath) } catch (e) { return { ok: false, reason: String(e.code || e) } }
  try { fs.unlinkSync(hbPathOf(lockPath)) } catch {}
  return { ok: true, released: true }
}

/**
 * 回收陈旧写锁归档（2026-12-12，D.11 配套）。
 *
 * 背景：acquire() 接管时会把旧主锁改名成 `<lock>.stale-<ts>-<pid>` 墓碑（见上），
 * 接管成功后本应顺手删掉；历次崩溃 / 接管竞态留下了一批无人认领的 stale 墓碑，
 * 既不占锁（活动锁是无 `.stale-` 后缀的 writer.lock），又堆积在 state 目录里干扰排查。
 *
 * 规则（只移不删，可逆）：
 *   - 扫描 `<root>/workspace/state/` 下活动锁名加 `.stale-` 前缀的文件；
 *   - PID 已死（process.kill(pid, 0) 判不到）且锁龄 ≥ minAgeMs → 移动到归档目录；
 *   - PID 仍存活 → 保留（可能是别的活实例刚留的墓碑）；
 *   - 锁龄不足 minAgeMs → 保留（同进程接管的中间态，留给 acquire 自己收尾）。
 * 活动 writer.lock 文件名不带 `.stale-` 后缀，永不匹配、绝不触碰。
 *
 * @param {string} root 工程根目录
 * @param {{archiveDir?:string, minAgeMs?:number, lockPath?:string, now?:number}} [opts]
 * @returns {{scanned:number, archived:string[], skippedAlive:string[], skippedFresh:string[], archiveDir:string}}
 */
export function recycleStaleLocks(root, opts = {}) {
  const stateDir = path.join(root, 'workspace', 'state')
  const activeLock = opts.lockPath || process.env.DSH_WRITER_LOCK || path.join(stateDir, 'writer.lock')
  const archiveDir = opts.archiveDir || process.env.DSH_STALE_LOCK_ARCHIVE || 'C:/ecos\\backups\\stale-locks-20261212'
  const minAgeMs = Number(opts.minAgeMs || 30 * 60_000)
  const now = Number(opts.now || Date.now())
  const prefix = path.basename(activeLock) + '.stale-'
  const report = { scanned: 0, archived: [], skippedAlive: [], skippedFresh: [], archiveDir }

  let entries = []
  try { entries = fs.readdirSync(stateDir, { withFileTypes: true }) } catch { return report }

  for (const ent of entries) {
    if (!ent.isFile() || !ent.name.startsWith(prefix)) continue
    const stalePath = path.join(stateDir, ent.name)
    report.scanned++
    const rec = readLock(stalePath)
    const pid = rec ? Number(rec.pid) : NaN
    const acquiredAt = rec && Number.isFinite(Number(rec.acquiredAt)) ? Number(rec.acquiredAt) : 0
    let ageMs
    try {
      ageMs = acquiredAt ? now - acquiredAt : now - fs.statSync(stalePath).mtimeMs
    } catch { ageMs = Infinity }

    // 存活 PID 的墓碑一律保留，不动别人的活证据
    if (Number.isInteger(pid) && pid > 0 && pidAlive(pid)) {
      report.skippedAlive.push(ent.name); continue
    }
    // 太新的留给同进程 acquire 自己收尾，避免抢中间态
    if (ageMs < minAgeMs) { report.skippedFresh.push(ent.name); continue }

    try {
      fs.mkdirSync(archiveDir, { recursive: true })
      const dest = path.join(archiveDir, ent.name)
      fs.renameSync(stalePath, dest)
      // 同墓碑若有遗留 .hb（tomb.hb），一并归档；没有就跳过
      const staleHb = stalePath + '.hb'
      if (fs.existsSync(staleHb)) {
        try { fs.renameSync(staleHb, dest + '.hb') } catch {}
      }
      report.archived.push(ent.name)
    } catch { /* 别人先动了：跳过，不删 */ }
  }
  return report
}


// ---------------- selftest（同进程单测；跨进程红测在 redtest.mjs） ----------------
function selftest() {
  let pass = 0, fail = 0
  const ck = (n, c, x = '') => { c ? (pass++, console.log('PASS ' + n + (x ? ' · ' + x : ''))) : (fail++, console.log('FAIL ' + n + (x ? ' · ' + x : ''))) }
  const dir = path.join('C:/ecos/workspace/tmp/writer-lock-cas-rehearsal/selftest', String(Date.now()))
  fs.mkdirSync(dir, { recursive: true })
  const lp = path.join(dir, 'a.lock')

  const a = acquire(lp, { owner: 'self-state', ttlMs: 60_000 })
  ck('acquire-fresh-creates-lock-and-hb', a.ok === true && fs.existsSync(lp) && fs.existsSync(hbPathOf(lp)), 'nonce=' + (a.record && a.record.nonce))
  ck('master-lock-has-no-heartbeatAt', a.record && !('heartbeatAt' in a.record))

  const b = acquire(lp, { owner: 'self-state', ttlMs: 60_000 })
  ck('second-acquire-blocked', b.ok === false && b.reason === 'held-by-live-writer', b.reason)

  const masterBefore = fs.readFileSync(lp, 'utf8')
  const hbBefore = readHb(lp).ts
  const hb1 = heartbeat(lp, a.record.nonce)
  ck('heartbeat-advances-hb', hb1.ok === true && readHb(lp).ts >= hbBefore)
  ck('heartbeat-does-not-touch-master', fs.readFileSync(lp, 'utf8') === masterBefore)

  const hbStale = heartbeat(lp, 'deadbeef')
  ck('heartbeat-stale-nonce-rejected', hbStale.ok === false && hbStale.reason === 'stale-nonce', hbStale.reason)

  const expiredHb = { nonce: a.record.nonce, pid: a.record.pid, ts: Date.now() - 10 * 60_000 }
  fs.writeFileSync(hbPathOf(lp), JSON.stringify(expiredHb))
  const c = acquire(lp, { owner: 'self-state', ttlMs: 1_000 })
  ck('takeover-on-stale-hb', c.ok === true && c.tookOver === true && c.reason === 'ttl-expired', c.reason)

  const dead = JSON.parse(JSON.stringify(readLock(lp)))
  dead.pid = 999999
  fs.writeFileSync(lp, JSON.stringify(dead))
  writeHb(lp, dead.nonce, dead.pid)
  const d = acquire(lp, { owner: 'self-state', ttlMs: 60_000 })
  ck('takeover-on-dead-pid', d.ok === true && d.tookOver === true && d.reason === 'pid-dead', d.reason)

  const notMine = JSON.parse(JSON.stringify(readLock(lp)))
  notMine.pid = 424242
  fs.writeFileSync(lp, JSON.stringify(notMine))
  const r = release(lp)
  ck('release-refused-for-others', r.ok === false && r.reason === 'not-owner', r.reason)

  fs.writeFileSync(lp, JSON.stringify(d.record))
  writeHb(lp, d.record.nonce, d.record.pid)
  const rel = release(lp)
  ck('release-cleans-hb', rel.ok === true && !fs.existsSync(hbPathOf(lp)))
  const e = acquire(lp, { owner: 'self-state', ttlMs: 60_000 })
  ck('release-then-reacquire', e.ok === true && fs.existsSync(hbPathOf(lp)))

  release(lp) // 第 8 项前置：先释放刚抢到的锁
  const g = inspect(lp)
  ck('inspect-after-release', g.held === false && g.exists === false)

  console.log('SELFTEST ' + (fail ? 'FAIL' : 'OK') + ' (' + pass + ' pass / ' + fail + ' fail)')
  process.exit(fail ? 1 : 0)
}

const isMain = (() => {
  try { return process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href }
  catch { return false }
})()
if (isMain) {
  if (process.argv.includes('--selftest')) selftest()
  else if (process.argv.includes('--inspect')) {
    const p = process.argv[process.argv.indexOf('--inspect') + 1]
    console.log(JSON.stringify(inspect(p), null, 1))
  } else console.log('用法: --selftest | --inspect <lockPath>')
}
