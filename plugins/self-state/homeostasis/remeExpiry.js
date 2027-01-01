// ReMe 记忆有效期 / 新鲜度审计（共识 §7 待定项之一：记忆加有效期）
//
// 设计目的：把"旧事实不删、只标失效"（Zep/Graphiti 时间轴知识图谱思想，见 getzep.com/graphiti）
// 落到本地 ReMe 仓库，并为每条卡补充 provenance / expiresAt 元数据。
//
// 安全约束（记忆投毒文献 dev.to/rxkov「AI Agent Long-Term Memory Is an Unguarded Database」；
//           腾讯云《Agent Memory 不只是存下来》）：
//   1. 默认只读审计（audit）——绝不静默改写用户记忆卡正文。
//   2. 写入只在显式 --apply 时发生，且只写"副作用边车"（<card>.ttl.json），不动原文。
//   3. 边车记录 provenance：category / ttlDays / expiresAt / computedAt / source。
//   4. 档案/人格权威卡（profile / personal / role-card / companion-policy）标记为 sticky，永不过期。

import { existsSync, writeFileSync, statSync, readdirSync } from 'node:fs'
import { join, relative } from 'node:path'

const DAY = 86_400_000
export const DEFAULT_ROOT = 'C:/ecos-data/reme-workspace'

// 按一级目录分类的默认有效期（天）
export const TTL_BY_CATEGORY = {
  daily: 7,
  digest: 180,
  archive: 365,
  reports: 365,
  resource: 365,
  metadata: 365,
  session: 30,
  mem_session: 30,
  'role-runtime': 365,
}

// sticky：人格 / 事实权威卡永不过期
export function isSticky(relPath) {
  return /personal[\\/]|dafeiyu-profile|role-card|companion-policy|AGENTS\.md|writing-style|memory-policy/i.test(
    relPath,
  )
}

export function classify(relPath) {
  const top = relPath.split(/[\\/]/)[0]
  return TTL_BY_CATEGORY[top] !== undefined ? top : 'unknown'
}

export function listCards(root = DEFAULT_ROOT) {
  const out = []
  const walk = (dir) => {
    if (!existsSync(dir)) return
    let entries = []
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const e of entries) {
      if (e.name.startsWith('.')) continue
      const full = join(dir, e.name)
      if (e.isDirectory()) walk(full)
      else if (
        /\.(md|json|jsonl)$/i.test(e.name) &&
        !e.name.endsWith('.ttl.json') && // 排除本工具生成的边车，避免自指
        e.name !== 'ttl-manifest.json' && // 排除本工具生成的清单，避免自指
        !/^integrity(-log)?\.(json|jsonl)$/i.test(e.name) // 排除系统完整性元数据（非记忆卡）
      ) {
        try {
          const st = statSync(full)
          const rel = relative(root, full)
          out.push({ path: full, rel, category: classify(rel), mtime: st.mtimeMs, bytes: st.size })
        } catch {
          /* 跳过无权限文件 */
        }
      }
    }
  }
  walk(root)
  return out
}

// 只读审计：返回各类别计数与过期清单（不写盘）
export function audit(root = DEFAULT_ROOT, now = Date.now()) {
  const cards = listCards(root)
  const byCategory = {}
  const stale = []
  let sticky = 0
  for (const c of cards) {
    const ttl = isSticky(c.rel) ? Infinity : TTL_BY_CATEGORY[c.category] ?? 180
    const expiresAt = ttl === Infinity ? null : c.mtime + ttl * DAY
    const isStale = expiresAt !== null && now > expiresAt
    const ageDays = Math.round((now - c.mtime) / DAY)
    byCategory[c.category] = (byCategory[c.category] || 0) + 1
    if (isSticky(c.rel)) sticky++
    if (isStale)
      stale.push({
        rel: c.rel,
        category: c.category,
        ageDays,
        ttlDays: ttl,
        expiresAt: new Date(expiresAt).toISOString(),
      })
  }
  return {
    root,
    total: cards.length,
    sticky,
    byCategory,
    staleCount: stale.length,
    stale: stale.sort((a, b) => b.ageDays - a.ageDays).slice(0, 50),
    generatedAt: new Date(now).toISOString(),
    note: '审计默认只读；边车写入需显式 --apply。sticky 卡（profile/personal/role）永不过期。',
  }
}

// 写边车：为每张卡生成 <card>.ttl.json（不碰原文），并落一份 ttl-manifest.json
// dryRun=true 时只统计、不落盘。
export function applyTtl(root = DEFAULT_ROOT, { now = Date.now(), dryRun = false } = {}) {
  const cards = listCards(root)
  const manifest = { root, generatedAt: new Date(now).toISOString(), dryRun, items: [] }
  const written = []
  for (const c of cards) {
    const ttl = isSticky(c.rel) ? Infinity : TTL_BY_CATEGORY[c.category] ?? 180
    const expiresAt = ttl === Infinity ? null : c.mtime + ttl * DAY
    const entry = {
      path: c.rel,
      category: c.category,
      mtime: new Date(c.mtime).toISOString(),
      ttlDays: ttl === Infinity ? null : ttl,
      expiresAt: expiresAt === null ? null : new Date(expiresAt).toISOString(),
      sticky: ttl === Infinity,
      source: 'reme-expiry@1',
      computedAt: new Date(now).toISOString(),
    }
    manifest.items.push(entry)
    if (!dryRun) {
      const sidecar = c.path + '.ttl.json'
      writeFileSync(sidecar, JSON.stringify(entry, null, 2), 'utf8')
      written.push(sidecar)
    }
  }
  if (!dryRun) {
    const manPath = join(root, 'ttl-manifest.json')
    writeFileSync(manPath, JSON.stringify(manifest, null, 2), 'utf8')
  }
  return {
    dryRun,
    total: cards.length,
    writtenSidecars: written.length,
    manifestPath: dryRun ? null : join(root, 'ttl-manifest.json'),
  }
}
