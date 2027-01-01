/**
 * dsh-ecos-bridge —— 生产宿主 ↔ ECOS 经验管理层 的运行时桥。
 *
 * 做三件事，全部静默降级，绝不卡住会话：
 *   ① 注入：把 ECOS 生成的建议文件（workspace/state/ecos-advice.json）作为动态上下文
 *      `ecos:advice` 放进系统提示（order 530，interpolate:false）。文件缺失/损坏 → 空串。
 *   ② 暴露记录：每轮真实用户消息到达时，若建议非空，追加一行 `advice_served`
 *      到 workspace/state/ecos-events.jsonl，供 ECOS 统计注入次数。
 *   ③ 自动刷新：每轮结束（assistant/message / turn/end）或启动时，去抖 120s
 *      后台拉起 `python -B -m ecos_adapter bridge-sync --compact`（cwd=ECOS 工作区），
 *      由它快照账本、写 PRODUCTION 记录并原子更新建议文件。
 *
 * 开关：环境变量 DSH_ECOS_BRIDGE=off 或 config.enabled === false → 整个插件不注册。
 * 配置：config.spawn === false → 不拉起同步进程（离线测试用）；
 *       config.spawnEveryMs 覆盖去抖窗口（默认 120000）。
 * 路径：DSH_ECOS_STATE_DIR（默认 C:/ecos/workspace/state）、
 *       DSH_ECOS_ROOT（默认 ECOS 工作区）、DSH_ECOS_PYTHON（默认自动探测）。
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'

export const name = 'ecos-bridge'
export const inject = ['systemPrompt']
export const VERSION = 'bridge-20270102'

// 2027-01-02 可移植：ROOT 从本文件位置推导（plugins/dsh-ecos-bridge/index.js → 上两级 = 仓库根）；DSH_ROOT 可覆盖。
const ROOT = process.env.DSH_ROOT ? path.resolve(process.env.DSH_ROOT) : path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
export const STATE_DIR = process.env.DSH_ECOS_STATE_DIR || path.join(ROOT, 'workspace', 'state')
export const ADVICE_FILE = path.join(STATE_DIR, 'ecos-advice.json')
export const EVENTS_FILE = path.join(STATE_DIR, 'ecos-events.jsonl')
export const LOG_FILE = path.join(STATE_DIR, 'ecos-bridge.log')
export const ECOS_ROOT = process.env.DSH_ECOS_ROOT || path.join(ROOT, 'workspace', 'ecos')

const MAX_ADVICE_CHARS = 1800
const INJECTED = new Set([
  'runtime-context', 'skill-catalog', 'agent-instructions',
  'repeat-tool-reminder', 'time-context', 'reme-memory',
])

let cache = { file: '', mtimeMs: -1, size: -1, value: { text: '', adviceId: '' } }

export function clearAdviceCache() {
  cache = { file: '', mtimeMs: -1, size: -1, value: { text: '', adviceId: '' } }
}

function debug(line) {
  try {
    fs.appendFileSync(LOG_FILE, `${new Date().toISOString()}  ${line}\n`, 'utf8')
  } catch { /* 日志写不了不影响主流程 */ }
}

function hashId(value) {
  try {
    return createHash('sha1').update(String(value ?? '')).digest('hex').slice(0, 12)
  } catch { return 'x' }
}

/** 读取 ECOS 建议；文件不存在/损坏/为空 → {text:''}，永不抛错。 */
export function readAdvice(file = ADVICE_FILE, maxChars = MAX_ADVICE_CHARS) {
  try {
    const st = fs.statSync(file)
    if (cache.file === file && cache.mtimeMs === st.mtimeMs && cache.size === st.size) return cache.value
    let obj = null
    try { obj = JSON.parse(fs.readFileSync(file, 'utf8')) } catch { obj = null }
    let text = obj && typeof obj.text === 'string' ? obj.text.trim() : ''
    if (text.length > maxChars) text = text.slice(0, maxChars - 1) + '…'
    const value = { text, adviceId: obj && obj.adviceId ? String(obj.adviceId) : '' }
    cache = { file, mtimeMs: st.mtimeMs, size: st.size, value }
    return value
  } catch {
    if (cache.file !== file) cache = { file, mtimeMs: -1, size: -1, value: { text: '', adviceId: '' } }
    return { text: '', adviceId: '' }
  }
}

/** 找一个能跑 ECOS 的 python：显式 env → WorkBuddy 自带（按版本降序）→ PATH 里的 python。 */
export function resolvePython(env = process.env) {
  if (env.DSH_ECOS_PYTHON) return env.DSH_ECOS_PYTHON
  const home = env.HOME || env.USERPROFILE || ''
  const base = path.join(home, '.workbuddy', 'binaries', 'python', 'versions')
  try {
    const versions = fs.readdirSync(base)
      .filter((n) => /^\d/.test(n))
      .sort((a, b) => {
        const pa = a.split('.').map(Number), pb = b.split('.').map(Number)
        for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
          const d = (pb[i] || 0) - (pa[i] || 0)
          if (d) return d
        }
        return 0
      })
    for (const v of versions) {
      const exe = path.join(base, v, 'python.exe')
      if (fs.existsSync(exe)) return exe
    }
  } catch { /* 目录不存在就走 PATH */ }
  return 'python'
}

export function buildNodeSyncArgs(stateDir = STATE_DIR) {
  return [path.join(ROOT, 'tools', 'ecos-lessons.mjs'), 'sync', '--state-dir', String(stateDir), '--compact']
}

export function buildSyncArgs(stateDir = STATE_DIR) {
  // -E：忽略 PYTHONPATH/python* 环境变量与 sitecustomize —— 宿主槽里的 Python 会带
  // WorkBuddy 的 shim（safe-bin / sitecustomize），子进程隔离后再跑 bridge-sync。
  return ['-E', '-B', '-m', 'ecos_adapter', 'bridge-sync', '--state-dir', String(stateDir), '--compact']
}

export function apply(ctx, config) {
  const off = String(process.env.DSH_ECOS_BRIDGE || '').toLowerCase() === 'off' || config?.enabled === false
  debug(`apply() v=${VERSION} off=${off} state=${STATE_DIR}`)
  if (off) return

  const spawnEnabled = config?.spawn !== false
  const envWindowRaw = process.env.DSH_ECOS_SPAWN_EVERY_MS
  const envWindow = envWindowRaw === undefined || envWindowRaw === '' ? NaN : Number(envWindowRaw)
  const spawnEvery = Number.isFinite(envWindow) && envWindow >= 0 ? envWindow
    : (Number(config?.spawnEveryMs) > 0 ? Number(config.spawnEveryMs) : 120000)
  let lastSpawn = 0

  function scheduleSync(reason) {
    if (!spawnEnabled) return false
    const now = Date.now()
    if (now - lastSpawn < spawnEvery) return false
    lastSpawn = now
    try {
      // 2027-01-02：公开仓库不随附 Python 模块 ecos_adapter；默认改用内置 Node 经验库工具同步
      // （tools/ecos-lessons.mjs sync → 写 ecos-advice.json）。要回到旧 Python 路径设 DSH_ECOS_SYNC_MODE=python。
      const useNode = String(process.env.DSH_ECOS_SYNC_MODE || config?.syncMode || 'node').toLowerCase() !== 'python'
        && fs.existsSync(path.join(ROOT, 'tools', 'ecos-lessons.mjs'))
      const syncExe = useNode ? process.execPath : resolvePython()
      const syncArgs = useNode ? buildNodeSyncArgs() : buildSyncArgs()
      const syncCwd = useNode ? ROOT : ECOS_ROOT
      const child = spawn(syncExe, syncArgs, {
        cwd: syncCwd,
        detached: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        env: { ...process.env, PYTHONIOENCODING: 'utf-8' },
      })
      let out = '', err = ''
      child.stdout.on('data', (chunk) => { if (out.length < 1200) out += String(chunk) })
      child.stderr.on('data', (chunk) => { if (err.length < 1200) err += String(chunk) })
      child.on('error', (e) => debug(`sync spawn error pid=${child.pid ?? '?'} reason=${reason} exe=${syncExe} code=${e?.code || ''} err=${e?.message || e}`))
      child.on('close', (code, signal) => {
        if (code === 0) {
          debug(`sync done pid=${child.pid ?? '?'} reason=${reason} out=${out.trim().slice(0, 300)}`)
        } else {
          debug(`sync FAILED pid=${child.pid ?? '?'} reason=${reason} code=${code} signal=${signal} exe=${syncExe} args=${syncArgs.join(' ')} cwd=${syncCwd} err=${err.trim().slice(0, 500)} out=${out.trim().slice(0, 500)}`)
        }
      })
      child.unref()
      debug(`sync spawn pid=${child.pid ?? '?'} reason=${reason} exe=${syncExe}`)
      return true
    } catch (e) {
      debug(`sync spawn throw: ${e?.message || e}`)
      return false
    }
  }

  // ① 动态上下文：每轮重新取值，按 mtime/size 缓存；空串等于不注入。
  try {
    if (typeof ctx.systemPrompt?.context === 'function') {
      const register = () => ctx.systemPrompt.context({
        name: 'ecos:advice',
        text: () => readAdvice().text,
        interpolate: false,
        order: 530,
      })
      if (typeof ctx.effect === 'function') ctx.effect(register)
      else register()
    }
  } catch (e) {
    debug(`context register failed: ${e?.message || e}`)
  }

  // ②③ 事件：真实用户消息→记录注入；轮次结束→触发后台同步。
  try {
    ctx.on('session/event', (session, event) => {
      try {
        const type = event?.type || event?.kind || ''
        if (!type) return
        if (type === 'user/message') {
          const kind = String(event?.data?.source?.kind ?? event?.source?.kind ?? '')
          if (INJECTED.has(kind)) return
          const advice = readAdvice()
          if (advice.text) {
            try {
              fs.appendFileSync(EVENTS_FILE, JSON.stringify({
                at: new Date().toISOString(),
                type: 'advice_served',
                adviceId: advice.adviceId,
                chars: advice.text.length,
                session: hashId(session?.id ?? session),
              }) + '\n', 'utf8')
            } catch (e) { debug(`event write failed: ${e?.message || e}`) }
          }
          scheduleSync('user-message')
          return
        }
        if (type === 'assistant/message' || type === 'turn/end') {
          scheduleSync('turn-end')
        }
      } catch (e) {
        debug(`event handler failed: ${e?.message || e}`)
      }
    })
  } catch (e) {
    debug(`ctx.on failed: ${e?.message || e}`)
  }

  scheduleSync('apply')
}
