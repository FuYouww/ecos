// L0 与 harness 的集成胶水（执行项：把内核真正接到对话回路）
//
// 解决"只写不读"漏洞（评价报告第 1 项）的最后一环：
//   之前 contextInjector 能渲染自我上下文，但没有调用点；
//   这里给出 harness 应在何时调用的标准钩子。
//
// 钩子契约：
//   beforeGeneration(root) → 在 LLM 调用前注入 L0 自我上下文（fenced，标记非用户输入）。
//   afterInteraction(root, opts) → 一段交互结束后跑反思，消费事件摘要、更新趋势。
//   onIdle(root) → 睡前固化，压缩脉冲、重算趋势。
//   createTickLoop({...}) → 低频 tick + 主动决策；harness 通过 onProactive 决定"是否真发"。
//   wrapDshImConnect(...) → 用 ReconnectGuard 包裹 dsh-im 连接（R2 重连补锁）。

import { AffectEngine } from './engine.js'
import { createHomeostaticState } from './state.js'
import { loadState, saveState } from './statefile.js'
import { renderSelfContext, SELF_CONTEXT_FENCE } from './contextInjector.js'
import { runReflection, idleConsolidate } from './reflection.js'
import { ReconnectGuard } from './reconnect.js'

export async function beforeGeneration(root = process.cwd()) {
  return renderSelfContext(root)
}

export async function afterInteraction(root = process.cwd(), opts = {}) {
  return runReflection(root, opts)
}

export async function onIdle(root = process.cwd()) {
  return idleConsolidate(root)
}

// 低频主动循环。
//   onProactive(decision, engine)：harness 回调。返回 false 表示"本次未真正发送"
//     （如用户离线），则不计入当日主动配额；其它情况会计数（由引擎硬限频兜底）。
export async function createTickLoop({
  root = process.cwd(),
  tickMs = 60_000,
  onProactive,
  persist = true,
} = {}) {
  const engine = new AffectEngine((await loadState(root)) || createHomeostaticState())
  let timer = null
  let stopped = false

  async function stepOnce() {
    if (stopped) return
    // 每步重读磁盘：反思管线会改 attachment / drives / echoes，若直接用引擎旧快照整体
    // 覆盖会丢它的更新。R7 修复：R6 只并回 attachment + updatedAt，导致 runReflection 写的
    // social 回升被下一个 tick 用旧 drives 覆盖——回声刚登记就被抹掉。现在磁盘优先并回
    // drives 与 echoes，dt 仍由磁盘 updatedAt 计算（tick 自己算衰减，语义不变）。
    // mood / pulses 仍由引擎自己维护（反思管线不碰它们）。
    try {
      const disk = await loadState(root)
      if (disk) {
        const merged = {
          ...engine.state,
          drives: Array.isArray(disk.drives) ? disk.drives : engine.state.drives,
          attachment: disk.attachment ?? engine.state.attachment,
          updatedAt: disk.updatedAt ?? engine.state.updatedAt,
        }
        if (Array.isArray(disk.echoes)) merged.echoes = disk.echoes
        else delete merged.echoes // 磁盘上余韵已散尽 → 引擎侧一并清掉，避免复活
        engine.loadState(merged)
      }
    } catch { /* 读失败就用引擎自己的状态继续 */ }
    const decision = engine.decideProactive() // 内部已 tick
    if (persist) {
      try {
        await saveState(engine.state, root, { gitSnapshot: false }) // 低频 tick 不产生 git 快照
      } catch {
        /* 持久化失败不应中断循环 */
      }
    }
    if (decision.speak && typeof onProactive === 'function') {
      let sent = true
      try {
        sent = await onProactive(decision, engine)
      } catch {
        sent = false
      }
      if (sent !== false) engine.markSent()
    }
    return decision // 供 CLI / 宿主观测本步需求事件（不改变既有调用方）
  }

  if (tickMs > 0) timer = setInterval(stepOnce, tickMs)
  return {
    engine,
    stop() {
      stopped = true
      if (timer) clearInterval(timer)
    },
    stepOnce,
  }
}

// 用 ReconnectGuard 包裹 dsh-im 的 connect（根治 QQ "掉一次一直掉"）
export function wrapDshImConnect(connectFn, opts = {}) {
  const guard = opts.guard || new ReconnectGuard()
  const onExpired = opts.onExpired
  const preserveState = opts.preserveState
  return async function safeConnect(...args) {
    return guard.safeReconnect(() => connectFn(...args), { onExpired, preserveState })
  }
}

export { SELF_CONTEXT_FENCE }
