// 大脑三项：习惯 / 爱好 / 注意力（P4）
//
// 依据《计划书》第 3 段：大脑包含「记忆、人格、知识库、习惯、爱好、注意力」等精神概念功能。
// 前三项已有载体（ReMe / persona.json / know.mjs），本模块补齐后三项的**显式结构**。
//
// 刻意不放进 workspace/self-state.json：其 spec.rules 写明「字段增删属 schema 变更，
// version +1 并在此登记」，且 self-state.mjs check 会比对声明与实况。用独立文件零漂移接入。
//
// 边界：只记结构化事实与在场者给出的表态，不自动推断「我喜欢什么」，不写对话原文。

import { existsSync, readFileSync, writeFileSync, renameSync, mkdirSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { randomUUID } from 'node:crypto'
// 2026-12-09：按长度截断改走代理对安全切法（孤立代理会让服务端 JSON 解析失败）。
// 2026-12-12：safeSlice 只防「切半」，源文本自带的孤立代理须先 scrub 清洗。
import { safeSlice, scrubIsolatedSurrogates } from './surrogate-safe.js'

export const FACULTIES_FILE = ['workspace', 'state', 'faculties.json']
const MAX_ATTENTION_QUEUE = 8
const STANCES = ['讨厌', '想要', '有用', '待证']

export function facultiesPath(root = process.cwd()) {
  return join(root, ...FACULTIES_FILE)
}

export function defaultFaculties() {
  return {
    schema: 'faculties@1',
    updatedAt: null,
    habits: [],       // { id, name, cue, action, strength, lastAt, firstAt }
    preferences: [],  // { id, topic, stance, since }
    attention: { focus: null, since: null, queue: [] },
  }
}

export function loadFacultiesSync(root = process.cwd()) {
  const p = facultiesPath(root)
  if (!existsSync(p)) return defaultFaculties()
  try {
    const d = JSON.parse(readFileSync(p, 'utf8'))
    const base = defaultFaculties()
    return {
      ...base,
      ...d,
      habits: Array.isArray(d.habits) ? d.habits : [],
      preferences: Array.isArray(d.preferences) ? d.preferences : [],
      attention: { ...base.attention, ...(d.attention || {}) },
    }
  } catch {
    return defaultFaculties()
  }
}

export function saveFaculties(root, data) {
  const p = facultiesPath(root)
  mkdirSync(dirname(p), { recursive: true })
  const out = { ...data, updatedAt: new Date().toISOString() }
  const tmp = p + '.tmp'
  writeFileSync(tmp, JSON.stringify(out, null, 2) + '\n', 'utf8')
  renameSync(tmp, p)
  return out
}

// 记一次习惯（同 name 重复则 strength +1，不新增条目）
export function recordHabitSync(root, { name, cue = '', action = '' } = {}) {
  if (!name) throw new Error('习惯需要 name')
  const d = loadFacultiesSync(root)
  const key = safeSlice(scrubIsolatedSurrogates(String(name)), 0, 60)
  const now = new Date().toISOString()
  const found = d.habits.find((h) => h.name === key)
  if (found) {
    found.strength = (found.strength || 1) + 1
    found.lastAt = now
    if (cue) found.cue = safeSlice(scrubIsolatedSurrogates(String(cue)), 0, 80)
    if (action) found.action = safeSlice(scrubIsolatedSurrogates(String(action)), 0, 80)
  } else {
    d.habits.push({
      id: `HB-${randomUUID().slice(0, 8)}`,
      name: key,
      cue: safeSlice(scrubIsolatedSurrogates(String(cue)), 0, 80),
      action: safeSlice(scrubIsolatedSurrogates(String(action)), 0, 80),
      strength: 1,
      firstAt: now,
      lastAt: now,
    })
  }
  saveFaculties(root, d)
  return d.habits.find((h) => h.name === key)
}

// 记一条爱好 / 偏好（四档表态之一；同 topic 更新 stance，不追加重复）
export function setPreferenceSync(root, { topic, stance } = {}) {
  if (!topic) throw new Error('偏好需要 topic')
  if (!STANCES.includes(stance)) throw new Error(`表态必须是四档之一：${STANCES.join(' / ')}`)
  const d = loadFacultiesSync(root)
  const key = safeSlice(scrubIsolatedSurrogates(String(topic)), 0, 60)
  const found = d.preferences.find((p) => p.topic === key)
  if (found) {
    found.stance = stance
    found.since = new Date().toISOString()
  } else {
    d.preferences.push({
      id: `PF-${randomUUID().slice(0, 8)}`,
      topic: key,
      stance,
      since: new Date().toISOString(),
    })
  }
  saveFaculties(root, d)
  return d.preferences.find((p) => p.topic === key)
}

// 把注意力移到某个主题，旧 focus 进 queue（最近 N 条）
export function focusAttentionSync(root, { topic, source = 'self' } = {}) {
  const d = loadFacultiesSync(root)
  const now = new Date().toISOString()
  if (d.attention.focus && d.attention.focus !== topic) {
    d.attention.queue = [...(d.attention.queue || []), {
      topic: d.attention.focus, until: now, source: d.attention.source || 'self',
    }].slice(-MAX_ATTENTION_QUEUE)
  }
  d.attention = { focus: topic ? safeSlice(scrubIsolatedSurrogates(String(topic)), 0, 80) : null, since: now, source, queue: d.attention.queue }
  saveFaculties(root, d)
  return d.attention
}

// 每轮同步注入一行摘要；无内容返回空串。绝不返回 Promise。
export function renderFacultiesSync(root = process.cwd()) {
  const d = loadFacultiesSync(root)
  const parts = []
  if (d.habits.length) {
    const top = [...d.habits].sort((a, b) => (b.strength || 1) - (a.strength || 1)).slice(0, 2)
    parts.push(`习惯：${top.map((h) => `${h.name}${h.strength > 1 ? '×' + h.strength : ''}`).join('、')}`)
  }
  if (d.preferences.length) {
    parts.push(`爱好/表态：${d.preferences.slice(-2).map((p) => `${p.topic}(${p.stance})`).join('、')}`)
  }
  if (d.attention.focus) parts.push(`当前注意：${d.attention.focus}`)
  if (!parts.length) return ''
  // 兜底：即便旧台账残留孤立代理，组装出的注入行也先 scrub 再 safeSlice。
  return safeSlice(scrubIsolatedSurrogates(`- 我的${parts.join('；')}`), 0, 180)
}

export function facultiesStatsSync(root = process.cwd()) {
  const d = loadFacultiesSync(root)
  return {
    habits: d.habits.length,
    preferences: d.preferences.length,
    focus: d.attention.focus || null,
    attentionQueue: (d.attention.queue || []).length,
    updatedAt: d.updatedAt,
  }
}
