// OPT-12：Cordis waterfall 的「忘 next() = 静默否决」守卫
// 真值源：@deepseek-ai/cordis/lib/index.js:310-325
//   next = () => (cbs.shift() ?? inner)(...args)
//   钩子不调 next() 就吞掉整条下游链，包括宿主内置行为——这是 fail-silent，不是「拦截成功」。
//
// 纪律：
//   · 只包调用侧，不改 vendor（vendor 是启动期依赖，爆炸半径 high）。
//   · 正常放行必须调 next()；有意否决必须返回显式形状 {content:[...], isError:true}。
//   · 忘了 next() 又没有显式否决 → 留痕 + 自动续链（照项目既有「闸坏了就放行」纪律）。
//   · 不碰原有返回值语义；显式否决原样返回。
import { appendFileSync, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const _ROOT = process.env.DSH_ROOT ? join(process.env.DSH_ROOT) : join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..')
const DEFAULT_LOG = join(_ROOT, 'workspace', 'state', 'waterfall-guard.log')
let violationStreak = 0
let violations = 0
let recoveries = 0

export function waterfallGuardStats() {
  return { streak: violationStreak, violations, recoveries }
}

export function isExplicitVeto(value) {
  if (!(value && typeof value === 'object' && value.isError === true && Array.isArray(value.content))) return false
  // 2026-11-29 修：宿主 normalizeDispatchResult 会无条件注入 error: result.error（pipeline.js:742-750），
  // 没有 error 键就写成 undefined → snapshotJsonValue 判死。所以「显式否决」必须带 error 且自身能序列化，
  // 否则这个守卫会替一条宿主不接受的坏结果背书，把 autoNext 挡掉、原样交回去炸掉。
  if (value.error === undefined) return false
  try { return JSON.stringify(value.error) !== undefined } catch { return false }
}

export function wrapObserver(name, handler, { logPath = DEFAULT_LOG, autoNext = true } = {}) {
  return async function guarded(...args) {
    const self = this
    const originalNext = args[args.length - 1]
    // 不是 waterfall 语境（没有 next 参数）就不插手，避免误伤其他事件。
    if (typeof originalNext !== 'function') return handler.apply(self, args)

    let called = false
    const guardedNext = (...nextArgs) => {
      called = true
      return originalNext.apply(self, nextArgs)
    }
    const result = await handler.apply(self, [...args.slice(0, -1), guardedNext])

    if (!called && !isExplicitVeto(result)) {
      violationStreak++
      violations++
      const line = `${new Date().toISOString()}  ⚠️ [${name}] 钩子返回但没有调用 next()，也没有显式否决；已${autoNext ? '自动续链' : '停在原地'}（连续 ${violationStreak} 次）\n`
      try { mkdirSync(dirname(logPath), { recursive: true }); appendFileSync(logPath, line, 'utf8') } catch (_) {}
      try { console.error('[waterfall-guard] ' + line.trim()) } catch (_) {}
      if (autoNext) return originalNext.apply(self, args.slice(0, -1))
      return result
    }

    if (called && violationStreak) {
      recoveries++
      try { appendFileSync(logPath, `${new Date().toISOString()}  [${name}] next 调用恢复（之前连续 ${violationStreak} 次漏调）\n`, 'utf8') } catch (_) {}
      violationStreak = 0
    }
    return result
  }
}
