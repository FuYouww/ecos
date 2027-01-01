// 联合注意 / 共同约定登记（概念层：Tomasello「我知道你知道」）
// 为什么独立文件、不写进 homeostasis.md 的 ## Reflection 块：
//   1. 共同约定需双方参与确认，语义上不是「我的反思」；
//   2. statefile.render() 只保留 ## Reflection 块，混进去会在下次 saveState 重建时丢掉。
// 约束（共识 §3.1.1）：
//   - 只存结构化约定，不存对话原文；
//   - propose 出来的只是候选，必须经 confirm 才进入 agreed；
//   - 不编造约定：没有用户参与，就没有生效条目。

import { existsSync, readFileSync, writeFileSync, mkdirSync, renameSync } from 'node:fs'
import { join } from 'node:path'
import { selfStateMutex } from './lock.js'
// 2026-12-09：按长度截断改走代理对安全切法（孤立代理会让服务端 JSON 解析失败）。
// 2026-12-12：safeSlice 只防「切半」，源文本自带的孤立代理须先 scrub 清洗。
import { safeSlice, scrubIsolatedSurrogates } from './surrogate-safe.js'

export function jointAttentionPath(root = process.cwd()) {
  return join(root, 'workspace', 'state', 'joint-attention.json')
}

export function emptyJointAttention() {
  return {
    schema: 'joint-attention@1',
    note: '共同约定需双方参与；proposed 未经确认不得当作生效约定。本文件不存对话原文。',
    agreed: [],
    proposed: [],
  }
}

function parse(text) {
  try {
    const d = JSON.parse(text)
    if (d && d.schema === 'joint-attention@1' && Array.isArray(d.agreed) && Array.isArray(d.proposed)) return d
  } catch {
    /* 损坏则退回空结构，不猜测内容 */
  }
  return emptyJointAttention()
}

export function loadJointAttentionSync(root = process.cwd()) {
  const p = jointAttentionPath(root)
  if (!existsSync(p)) return emptyJointAttention()
  return parse(readFileSync(p, 'utf8'))
}

export async function loadJointAttention(root = process.cwd()) {
  return loadJointAttentionSync(root)
}

async function writeAll(data, root) {
  const release = await selfStateMutex.acquire()
  try {
    const p = jointAttentionPath(root)
    mkdirSync(join(root, 'workspace', 'state'), { recursive: true })
    const tmp = p + '.tmp'
    writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', 'utf8')
    renameSync(tmp, p) // 原子替换
    return p
  } finally {
    release()
  }
}

// 提出候选约定（不生效）。content 为结构化短句，不得含对话原文。
export async function proposeJointAttention(root, { topic, content, proposedBy = 'owner', source = null } = {}) {
  if (!topic || !content) throw new Error('proposeJointAttention 需要 topic 与 content')
  const data = loadJointAttentionSync(root)
  const id = `ja-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`
  const entry = {
    id,
    topic: safeSlice(scrubIsolatedSurrogates(String(topic)), 0, 120),
    content: safeSlice(scrubIsolatedSurrogates(String(content)), 0, 500),
    proposedBy,
    source: source ? safeSlice(scrubIsolatedSurrogates(String(source)), 0, 120) : null,
    proposedAt: new Date().toISOString(),
    status: 'proposed',
  }
  data.proposed.push(entry)
  await writeAll(data, root)
  return entry
}

// 用户确认后候选才成为生效约定；未确认前 loadAgreedSync 完全看不到它。
export async function confirmJointAttention(root, id, { by = 'owner', note = null } = {}) {
  const data = loadJointAttentionSync(root)
  const i = data.proposed.findIndex((e) => e.id === id)
  if (i < 0) return null
  const [entry] = data.proposed.splice(i, 1)
  const agreed = {
    ...entry,
    status: 'agreed',
    confirmedBy: by,
    confirmedAt: new Date().toISOString(),
    confirmNote: note ? safeSlice(scrubIsolatedSurrogates(String(note)), 0, 300) : null,
  }
  data.agreed.push(agreed)
  await writeAll(data, root)
  return agreed
}

export async function rejectJointAttention(root, id) {
  const data = loadJointAttentionSync(root)
  const i = data.proposed.findIndex((e) => e.id === id)
  if (i < 0) return false
  data.proposed.splice(i, 1)
  await writeAll(data, root)
  return true
}

// 只返回生效约定，供自述 / 注入读取；proposed 一律不进入生成回路。
export function loadAgreedSync(root = process.cwd()) {
  return loadJointAttentionSync(root).agreed
}
