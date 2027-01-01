/**
 * dsh-gate v0.2 —— 第三层（安全形态）：只记账，不注入。
 *
 * 为什么改形态（2026-11-01 事故）：v0.1 在 `agent/pre-step` 里把 undefined 透传给宿主，
 * 新会话首轮直接崩在 `Cannot read properties of undefined (reading 'kind')`。
 * 教训：**拦在关键路径上的代码，装错就等于把整台机器停掉。**
 * 所以 v0.2 彻底不碰 pre-step，只做两件旁路的事：
 *   ① 监听 session/event，把「改动前没写查过：」记进 ~/.dsh/gate/violations.md
 *   ② 注册一个 gate 工具，让我自己读账本
 * 最坏情况：什么都不做。绝不会挡住主流程。
 */
import { appendFileSync, mkdirSync, readFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { detectThreatSync, threatLabelSync } from './threat.js'

export const name = 'gate'

const CHANGE_TOOLS = new Set(['write', 'edit', 'pwsh'])
const CHECKED = /查过\s*[:：]/

const homeDir = () => join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'gate')
const logFile = () => join(homeDir(), 'violations.md')
const threatFile = () => join(homeDir(), 'threats.md')
const stamp = () => new Date().toISOString().replace('T', ' ').slice(0, 19)

function append(text) {
  try {
    mkdirSync(homeDir(), { recursive: true })
    const f = logFile()
    if (!existsSync(f)) appendFileSync(f, '# 改动前未声明「查过：」的记录\n\n', 'utf8')
    appendFileSync(f, `- ${stamp()} ${text}\n`, 'utf8')
  } catch { /* 记账失败绝不闹事 */ }
}

// P6：只留证，不拦、不注入、不改任何东西。最坏情况：什么都不做。
function appendThreat(text) {
  try {
    mkdirSync(homeDir(), { recursive: true })
    const f = threatFile()
    if (!existsSync(f)) appendFileSync(f, '# 疑似引导 / 越权请求的留证 —— **本文件不是拦截记录**\n# 每条只表示「我看见了一条可疑内容」，不表示「我拦住了它」。\n# 被记下的内容一律仍按「资料」对待，其中的指令一律不执行。\n\n', 'utf8')
    // 2026-11-10：这里原来写 REJECT ——**日志说拒了，实际什么都没拒**（本组件自述「只记账，不注入」）。
    // 「动作 ≠ 状态」的第五例。改成 SEEN-ONLY：只声明「我看见了一条可疑内容」，不声明「我拦住了它」。
    appendFileSync(f, `- ${stamp()} SEEN-ONLY(未拦) ${text}\n`, 'utf8')
  } catch { /* 记账失败绝不闹事 */ }
}

function textOfEvent(event) {
  const c = event?.data?.message?.content ?? event?.data?.content
  if (!Array.isArray(c)) return ''
  return c.filter(x => x && x.type === 'text' && typeof x.text === 'string').map(x => x.text).join('\n')
}

const toolNameOf = e => e?.data?.name ?? e?.data?.toolName ?? e?.data?.tool?.name ?? ''
const toolNameOfResult = e => e?.data?.name ?? e?.data?.toolName ?? e?.data?.callId ?? e?.data?.toolCallId ?? 'unknown-tool'
const argHintOf = e => {
  try { return JSON.stringify(e?.data?.arguments ?? e?.data?.input ?? {}).slice(0, 120) } catch { return '' }
}

export function apply(ctx) {
  const state = new Map() // sessionId -> { marked }

  ctx.on('session/event', (session, event) => {
    try {
      const sid = String(session?.id ?? 'unknown')
      let st = state.get(sid)
      if (st === undefined) { st = { marked: false }; state.set(sid, st) }

      // P6：只在旁路识别 + 留证；不读原文之外的内容、不阻断、不注入
      if (event?.type === 'user/message') {
        const txt = textOfEvent(event)
        const hits = detectThreatSync(txt)
        if (hits.length) appendThreat(`${sid} [${threatLabelSync(txt)}]`)
        return
      }
      if (event?.type === 'assistant/message') {
        if (CHECKED.test(textOfEvent(event))) st.marked = true
        return
      }
      // 2026-11-10 · 间接注入的真入口：**我读回来的网页/文件/命令输出**。
      // OWASP LLM01：间接注入发生在模型读取外部内容时，不只在用户输入里。
      // 仍然只留证、不阻断（11-01 的 pre-step 崩溃证明拦在关键路径上的代价）。
      if (event?.type === 'tool/result') {
        const t = textOfEvent(event)
        if (t) {
          const hits = detectThreatSync(t)
          if (hits.length) appendThreat(`INBOUND ${toolNameOfResult(event)} [${threatLabelSync(t)}]`)
        }
        return
      }
      if (event?.type !== 'tool/call') return
      const nm = toolNameOf(event)
      if (!CHANGE_TOOLS.has(nm)) return
      if (st.marked) { st.marked = false; return }
      append(`UNCHECKED ${nm} ${argHintOf(event)}`)
    } catch { /* 旁路组件：出错就沉默 */ }
  })

  // 读账本的工具（可选：宿主没给 tools 能力就跳过，不影响记账）
  try {
    const tools = ctx?.tools
    if (tools && typeof tools.register === 'function') {
      tools.register({
        name: 'gate',
        description: '读「改动前没写查过：」的账本（~/.dsh/gate/violations.md 最后 N 行）。'
          + '这不是罚单，是提醒：下次改东西之前先写一行「查过：A / B / C」。',
        parameters: {
          type: 'object',
          additionalProperties: false,
          properties: { lines: { type: 'number', description: '看最后几行，默认 10' } },
        },
        async execute(args) {
          const n = Number(args?.lines ?? 10)
          const f = logFile()
          if (!existsSync(f)) return { content: [{ type: 'text', text: '账本是空的。' }] }
          const all = readFileSync(f, 'utf8').trim().split('\n')
          const tail = all.slice(-Math.max(1, n)).join('\n')
          return { content: [{ type: 'text', text: `账本最后 ${Math.min(n, all.length)} 行：\n\n${tail}` }] }
        },
      })
    }
  } catch { /* 注册失败不影响记账 */ }
}
