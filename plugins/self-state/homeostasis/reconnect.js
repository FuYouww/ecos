// R2 重连补锁（共识 §3.1.2）：根治 dsh-im QQ "掉一次一直掉"
// 当前掉线根因：.credentials.yaml 使用 client-connection/browser-session（OAuth 浏览器会话会过期），
// 且原系统无自动重连 → 断一次后连接状态卡死。
//
// 本模块提供：
//   1) 并发重连协程锁（与 self/state 读写锁共用 selfStateMutex）
//   2) 指数退避（避免雪崩）
//   3) 凭据过期检测 → 提示 owner 重扫（不无限重试）
//   4) 重连成功时保留 self 状态（不丢自我）
//
// 集成位置：包裹 dsh-im 的 connect()（见文件底部示例）。

import { selfStateMutex } from './lock.js'

export class ReconnectGuard {
  constructor(opts = {}) {
    this.baseMs = opts.baseMs ?? 1000
    this.maxMs = opts.maxMs ?? 60_000
    this.factor = opts.factor ?? 2
    this.attempt = 0
    this._reconnecting = false
  }

  backoffMs() {
    const ms = Math.min(this.maxMs, this.baseMs * this.factor ** this.attempt)
    this.attempt += 1
    return ms
  }

  reset() {
    this.attempt = 0
  }

  // 凭据是否过期（OAuth browser-session 典型有 expiresAt）
  isExpired(credMeta) {
    if (!credMeta) return false
    const exp = credMeta?.payload?.expiresAt || credMeta?.expiresAt
    if (!exp) return false
    const t = Date.parse(exp)
    return Number.isFinite(t) && Date.now() > t
  }

  // 包裹连接函数：锁 + 退避 + 过期提示 + 自我保留
  // connectFn(): () => Promise<{ expired?: boolean, ... }>
  // onExpired(): () => 生成"请 owner 重扫"提示
  // preserveState(): () => Promise<void> 重连成功后恢复 self 状态
  async safeReconnect(connectFn, { onExpired, preserveState } = {}) {
    if (this._reconnecting) return { ok: false, reason: 'already-reconnecting' }
    const release = await selfStateMutex.acquire() // 与 self/state 读写锁互斥
    this._reconnecting = true
    try {
      const res = await connectFn()
      if (res && res.expired) {
        this.reset()
        const prompt = onExpired ? onExpired() : null
        return { ok: false, reason: 'credential-expired', prompt }
      }
      this.reset()
      if (preserveState) await preserveState() // 重连期间自我不丢
      return { ok: true, res }
    } catch (e) {
      const retryAfterMs = this.backoffMs()
      return { ok: false, reason: 'error', error: String(e?.message || e), retryAfterMs }
    } finally {
      this._reconnecting = false
      release()
    }
  }
}

/*
 * 集成示例（落在 dsh-im 生命周期层，不修改 dsh-im 第三方包）：
 *
 *   import { ReconnectGuard } from '@dafeiyu/self-state/homeostasis'
 *   import { loadState, saveState } from '@dafeiyu/self-state/homeostasis'
 *
 *   const guard = new ReconnectGuard()
 *   let engineState = null   // 由 AffectEngine 维护
 *
 *   async function connectQQ() {
 *     const r = await guard.safeReconnect(
 *       () => dshIm.connect(),                 // 第三方 connect
 *       {
 *         onExpired: () => ({
 *           level: 'owner-action',
 *           message: 'QQ 会话凭据已过期，请在 DSH 中重新扫码绑定 QQ 官方机器人。',
 *           action: 'rescan-qq',
 *         }),
 *         preserveState: async () => {
 *           if (engineState) await saveState(engineState)  // 重连期间自我不丢
 *         },
 *       },
 *     )
 *     if (!r.ok && r.reason === 'credential-expired') notifyOwner(r.prompt)
 *     return r
 *   }
 *
 *   // 断线事件钩子：dshIm.on('disconnect', connectQQ)
 *   // 定时保活：setInterval(() => guard.isExpired(credMeta) && connectQQ(), 5 * 60_000)
 */
