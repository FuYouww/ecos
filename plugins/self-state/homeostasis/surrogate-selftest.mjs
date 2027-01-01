/**
 * surrogate-selftest.mjs —— 孤立代理（lone surrogate）回归自测
 *
 * 跑：node C:/ecos\plugins\self-state\homeostasis\surrogate-selftest.mjs
 *
 * 治的故障（2026-12-09 生产）：
 *   DSH 调模型时服务端报
 *     Failed to parse the request body as JSON: messages[380].content[1].text:
 *     lone leading surrogate in hex escape at line 1 column 2541469
 *   物证：会话里两条消息含孤立低位代理 U+DEC0 —— 正是 🫀(U+1FAC0 = D83E+DEC0) 的低位码元。
 *   根因：String.prototype.slice 按 UTF-16 码元切，切点落在代理对中间就把字符切成两半。
 *
 * 本自测只做**纯函数**断言：
 *   · 被测对象 = recall.mjs 导出的 chunkText（真实生产实现）+ surrogate-safe.js 的 safeSlice/safeTail；
 *   · 不读生产 DB / 快照 / 记忆卡，不写任何文件，不起服务；
 *   · 模块加载期会读 env 里的路径常量，所以 import 前把 5 个 env 全部指到不存在的临时目录
 *     （与 offline-test.mjs / recall-learned-route.test.mjs 同款隔离），保证零生产副作用。
 *
 * S1 是变异验证的核心：它在「改回 buf.slice(-keep)」的旧代码下**必须红**。
 * S2/S5 是「正常输入逐字不变」的证明（V1 文本基线依赖它）。
 */
import { mkdtempSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

// —— 必须在 import 之前设好（recall.mjs 的路径是模块加载期读 env）——
const TMP = mkdtempSync(join(tmpdir(), 'surrogate-selftest-'))
process.env.DSH_SOUL_DB = join(TMP, 'none-soul.sqlite')
process.env.DSH_MEM_WS = join(TMP, 'none-mem')
process.env.DSH_STATE_WS = join(TMP, 'none-state')
process.env.DSH_EVIDENCE_DB = join(TMP, 'none-evidence.db')
process.env.DSH_KB_DIR = join(TMP, 'none-kb')
process.env.DSH_SKILL_WS = join(TMP, 'none-skill')

const { chunkText } = await import('./recall.mjs')
const { safeSlice, safeTail, hasLoneSurrogate } = await import('./surrogate-safe.js')

let pass = 0, fail = 0
const ok = (cond, msg) => { console.log(`${cond ? '✅' : '❌'}  ${msg}`); if (cond) pass++; else fail++ }

// ── 旧实现（verbatim 取自 recall.mjs.bak-20261209-surrogate 的 chunkText）──
// 只用来**构造**能触发旧 bug 的输入，以及做「正常输入下新旧逐字相同」的对照。
// 它不是被测对象；被测对象永远是上面 import 的生产 chunkText。
const CHUNK = 150, MIN_CHUNK = 30
function oldChunkText(text) {
  const out = []
  let buf = ''
  const flush = () => {
    if (buf.trim().length >= MIN_CHUNK) {
      out.push(buf.trim())
      const keep = Math.floor(buf.length * 0.3)
      buf = keep > 0 ? buf.slice(-keep) : ''
    }
  }
  for (const p of String(text).split(/\n{2,}/)) {
    const s = p.trim()
    if (!s) continue
    if (s.length <= CHUNK) {
      if ((buf + '\n' + s).length > CHUNK) flush()
      buf += (buf ? '\n' : '') + s
    } else {
      for (const sent of s.split(/(?<=[。！？；.!?;\n])/)) {
        if (!sent.trim()) continue
        if ((buf + sent).length > CHUNK) flush()
        buf += sent
      }
    }
  }
  if (buf.trim().length >= MIN_CHUNK) out.push(buf.trim())
  return out
}

// ── 素材 ──
const HEART = '\u{1FAC0}'   // 🫀 = D83E + DEC0（生产物证里的那个孤立低位代理）
const MOON = '\u{1F319}'    // 🌙 = D83C + DF19
const GRIN = '\u{1F600}'    // 😀 = D83D + DE00
const ASTRAL = [HEART, MOON, GRIN]
const CN = '带病放下整体报告网页共享我已挂十二天打卡记录回看再说一遍结论'
const ASCII = 'the quick brown fox jumps over the lazy dog 0123456789 abcdefghijklmnopqrstuvwxyz'
// BMP 填充器：凑满 n 个码元（CN/ASCII 里没有代理对，slice 安全）
const filler = (n) => { let s = ''; while (s.length < n) s += CN; return s.slice(0, n) }

// ── S1 构造：让 30% 重叠的切点恰好落在代理对中间 ──
// 不靠运气，按旧实现的算术直接摆位：
//   旧 flush 在 buf 长 L1 时取 buf.slice(-floor(0.3*L1))，起点 = L1 - keep。
//   把 🫀 的**高位代理**放在 L1-keep-1、低位代理放在 L1-keep（= 切点），
//   切出来的下一块就以孤立低位代理 U+DEC0 开头 —— 正是生产物证的形态。
// 摆完仍用旧实现复算确认触发；找不到就说明本自测失去变异验证能力 → 直接判失败。
function buildS1Input() {
  for (let L1 = 40; L1 <= 150; L1++) {
    const keep = Math.floor(L1 * 0.3);
    const hi = L1 - keep - 1;            // 高位代理下标；低位代理下标 = L1-keep = 切点
    if (hi < 0) continue;
    const p1 = filler(hi) + HEART + filler(L1 - hi - 2);   // 段 1：长 L1（≤ CHUNK，走整段分支）
    const p2 = filler(200);                               // 段 2：> CHUNK，逼出 flush
    const text = p1 + '\n\n' + p2;
    const old = oldChunkText(text)
    if (old.some(hasLoneSurrogate)) return { text, old, L1, keep, hi }
  }
  return null
}

console.log('══ S1 · 核心回归：30% 重叠切点落在代理对中间 ══')
{
  const built = buildS1Input()
  ok(!!built, 'S1.0 构造出「旧实现会切出孤立代理」的输入（构造失败则本自测失去变异验证能力）')
  if (built) {
    const oldBad = built.old.filter(hasLoneSurrogate)
    ok(oldBad.length > 0, `S1.1 旧实现在该输入上确实切出孤立代理（${oldBad.length} 块）`)
    // 复现物证：期望能看到孤立低位代理（U+DEC0 一类）
    const lone = []
    for (const b of oldBad) for (let i = 0; i < b.length; i++) {
      const c = b.charCodeAt(i)
      if (c >= 0xDC00 && c <= 0xDFFF) lone.push('U+' + c.toString(16).toUpperCase())
    }
    ok(lone.length > 0, `S1.2 旧实现的孤立代理是低位代理（物证形态）：${[...new Set(lone)].join(',')}`)
    const now = chunkText(built.text)
    ok(now.length > 0, `S1.3 修复后仍正常切块（${now.length} 块，非空）`)
    const bad = now.filter(hasLoneSurrogate)
    ok(bad.length === 0, `S1.4 修复后**所有**输出块都不含孤立代理（违规 ${bad.length} 块）`)
    // 修复只能让块边界挪 1 个码元，不能丢内容
    const oldJoined = built.old.join('').replace(/\s/g, '').length
    const newJoined = now.join('').replace(/\s/g, '').length
    ok(Math.abs(newJoined - oldJoined) <= built.old.length + now.length,
      `S1.5 修复没有丢大段内容（旧 ${oldJoined} / 新 ${newJoined} 码元）`)
  }
}

console.log('\n══ S2 · 切点不在代理对中间时，与旧实现逐字相同 ══')
{
  let compared = 0, identical = 0, mismatch = []
  for (let pad = 0; pad < 200; pad++) {
    const text = [CN.repeat(3) + ASCII.slice(0, pad), CN.repeat(2) + ASCII.slice(0, pad % 37), CN.repeat(4)].join('\n\n')
    const o = oldChunkText(text), n = chunkText(text)
    compared++
    if (o.length === n.length && o.every((x, i) => x === n[i])) identical++
    else if (mismatch.length < 3) mismatch.push(pad)
  }
  ok(identical === compared, `S2.1 无 astral 的重叠切分：${identical}/${compared} 个输入与旧实现逐字相同`)
  ok(mismatch.length === 0, `S2.2 无差异样本（差异 padding：${mismatch.join(',') || '无'}）`)
  // 含 astral 但切点不落在中间：逐块比对，差异只允许出现在「旧块含孤立代理」的地方
  let sameCount = 0, total = 0
  for (let pad = 0; pad < 120; pad++) {
    const text = [CN.repeat(2) + HEART + CN.repeat(2), ASCII.slice(0, pad) + MOON, CN.repeat(3) + GRIN].join('\n\n')
    const o = oldChunkText(text), n = chunkText(text)
    if (o.some(hasLoneSurrogate)) continue   // 这种输入旧实现本就坏的，不参与「逐字相同」比较
    total++
    if (o.length === n.length && o.every((x, i) => x === n[i])) sameCount++
  }
  ok(sameCount === total && total > 0, `S2.3 含 astral 但切点不落中间：${sameCount}/${total} 个输入逐字相同`)
}

console.log('\n══ S3 · safeSlice(str, 0, 500) 头截断 ══')
{
  const long = (CN + HEART + MOON + GRIN + ASCII).repeat(40)
  ok(long.length > 500, `S3.0 素材长度 ${long.length} > 500`)
  const head = safeSlice(long, 0, 500)
  ok(!hasLoneSurrogate(head), 'S3.1 safeSlice(str,0,500) 无孤立代理')
  ok(head.length <= 500, `S3.2 长度 ${head.length} ≤ 500（不突破字节预算）`)
  // 穷举：把每个 astral 字符放在恰好越过 500 边界的位置
  let allClean = true, lenOk = true, tailOk = true
  for (const ch of ASTRAL) {
    for (let pad = 495; pad <= 502; pad++) {
      const s = CN.repeat(40).slice(0, pad) + ch + CN.repeat(40)
      const h = safeSlice(s, 0, 500)
      if (hasLoneSurrogate(h)) allClean = false
      if (h.length > 500) lenOk = false
      // 旧 slice 在同输入上确实会切半（证明这不是永真断言）
      if (!hasLoneSurrogate(s.slice(0, 500))) tailOk = false
    }
  }
  ok(allClean, 'S3.3 边界穷举（pad 495..502 × 3 个 astral）：全部无孤立代理')
  ok(lenOk, 'S3.4 边界穷举：长度全部 ≤ 500')
  ok(tailOk, 'S3.5 对照：原生 slice(0,500) 在同批输入上确实会切出孤立代理（断言非永真）')
}

console.log('\n══ S4 · safeTail(str, n) 尾切片 ══')
{
  let allClean = true, lenOk = true, oldBroken = true
  for (const ch of ASTRAL) {
    for (let n = 1; n <= 12; n++) {
      const s = CN.repeat(10) + ch + CN.repeat(10)
      const t = safeTail(s, n)
      if (hasLoneSurrogate(t)) allClean = false
      if (t.length > n) lenOk = false
      if (!hasLoneSurrogate(s.slice(-n))) oldBroken = false
    }
  }
  ok(allClean, 'S4.1 safeTail 在 n=1..12 × 3 个 astral 上全部无孤立代理')
  ok(lenOk, 'S4.2 safeTail 结果长度全部 ≤ n')
  ok(oldBroken, 'S4.3 对照：原生 slice(-n) 在同批输入上确实会切出孤立代理（断言非永真）')
  const s = CN + HEART + CN
  ok(safeTail(s, 0) === '' && safeTail(s, 3) === s.slice(-3) && safeTail(s, 999) === s,
    'S4.4 n=0 / n 落在非代理边界 / n 超长 → 与 slice(-n) 语义一致')
}

console.log('\n══ S5 · 纯 ASCII / 纯中文（BMP）输入与旧实现完全一致 ══')
{
  let same = 0, total = 0
  const samples = [
    ASCII.repeat(5),
    CN.repeat(12),
    CN.repeat(20) + '\n\n' + ASCII.repeat(3),
    '一。二。三！四？五；六\n七。八。九。' + ASCII,
    ASCII + '\n\n\n' + CN + '\n\n' + CN.repeat(6),
  ]
  for (const s of samples) {
    total++
    const o = oldChunkText(s), n = chunkText(s)
    if (o.length === n.length && o.every((x, i) => x === n[i])) same++
  }
  ok(same === total, `S5.1 chunkText：${same}/${total} 个 BMP 样本与旧实现逐字相同`)
  let okSlice = true
  for (const s of samples) {
    for (const n of [1, 2, 7, 40, 140, 180, 500, 240]) {
      if (safeSlice(s, 0, n) !== s.slice(0, n)) okSlice = false
      if (safeTail(s, n) !== (n === 0 ? '' : s.slice(-n))) okSlice = false
    }
  }
  ok(okSlice, 'S5.2 safeSlice/safeTail 在 BMP 样本上与原生 slice 逐字相同（含 n=0/超长）')
}

console.log('\n══ S6 · 边界：空串 / 单字符 / 长度不足 n ══')
{
  let threw = null
  try {
    const r = [
      safeSlice('', 0, 500), safeSlice('', -5, 5), safeSlice('a', 0, 500), safeSlice('a', 0, 0),
      safeSlice(HEART, 0, 1), safeSlice(HEART, 1, 2), safeSlice(HEART, 0, 2), safeSlice(HEART, -1),
      safeTail('', 5), safeTail('a', 5), safeTail('a', 1), safeTail('ab', 99), safeTail(HEART, 1),
      safeSlice(CN, 5, 2), safeSlice(CN, 999, 1000), safeSlice(null), safeSlice(undefined, 0, 3),
      safeTail(undefined, 3), safeTail(null, 0), safeSlice(HEART + HEART, 0, 3), safeTail(HEART + HEART, 3),
    ]
    ok(r.every(x => typeof x === 'string'), 'S6.1 空/单字符/短串/负数/越界/null/undefined 全部返回字符串不抛')
    ok(safeSlice(HEART, 0, 1) === '' && safeSlice(HEART, 1, 2) === '' && safeTail(HEART, 1) === '',
      'S6.2 只剩半个代理的切片必须返回空串（不留孤立代理）')
    ok(safeSlice(HEART, 0, 2) === HEART && safeTail(HEART + HEART, 3) === HEART + HEART.slice(0, 0) + '',
      'S6.3 整个代理对落在范围内时原样保留')
    ok(!hasLoneSurrogate(safeSlice(HEART + HEART, 0, 3)) && !hasLoneSurrogate(safeTail(HEART + HEART, 3)),
      'S6.4 跨代理对边界的切法结果无孤立代理')
    ok(chunkText('') .length === 0 && chunkText('短').length === 0 && chunkText('\n\n\n').length === 0,
      'S6.5 chunkText 对空/极短输入返回空数组不抛')
  } catch (e) { threw = e }
  ok(threw === null, `S6.0 边界用例不抛异常${threw ? '：' + threw.message : ''}`)
}

console.log(`\n${pass}/${pass + fail} 通过`)
if (fail) { console.log(`❌ ${fail} 项失败`); process.exit(1) }
