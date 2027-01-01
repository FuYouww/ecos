/**
 * dsh-jot —— 留一句。
 *
 * 一个工具，不做别的。
 * 目的：给"当时凭什么这么判断"留痕（验证过 / 推的 / 猜的 / 待证），
 *       不是错误登记簿，也不在轮次结束时提醒自检。
 * 形态：只有"手"，没有"鞭子"——写不写、什么时候写，由模型当场判断。
 *
 * 落在：$DSH_HOME/jot/<YYYY-MM-DD>.md（默认 ~/.dsh/jot），只追加，不改写。
 * 命令行等价物：C:/ecos\tools\jot\jot.mjs（先有它，才有的这个插件）
 */
import { loadHostDeps } from './lib/hostdeps.mjs'
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'

const hostDeps = await loadHostDeps()
const defineTool = hostDeps.defineTool

export const name = 'jot'
export const inject = ['tools']

const KINDS = ['验证过', '推的', '猜的', '待证']

const homeDir = () => (process.env.DSH_JOT_HOME
  || join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'jot'))

const pad = (n) => String(n).padStart(2, '0')
const dayKey = (d = new Date()) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
const hhmm = (d = new Date()) => `${pad(d.getHours())}:${pad(d.getMinutes())}`

function append(text, kind) {
  const dir = homeDir()
  mkdirSync(dir, { recursive: true })
  const file = join(dir, `${dayKey()}.md`)
  if (!existsSync(file)) appendFileSync(file, `# ${dayKey()}\n\n`, 'utf8')
  const line = `- ${hhmm()} ${kind ? `[${kind}] ` : ''}${text}\n`
  appendFileSync(file, line, 'utf8')
  return { file, line: line.trim() }
}

function list(days) {
  const dir = homeDir()
  if (!existsSync(dir)) return []
  const files = readdirSync(dir).filter((f) => f.endsWith('.md')).sort().slice(-Math.max(1, days))
  return files.map((f) => ({ day: f.replace(/\.md$/, ''), text: readFileSync(join(dir, f), 'utf8').trim() }))
}

export function apply(ctx) {
  ctx.tools.register(defineTool({
    name: 'jot',
    description: '留一句：把「这条判断凭什么」记下来。留的是依据，不是悔过——'
      + '标签只有验证过 / 推的 / 猜的 / 待证。想写才写，没有义务。'
      + '也可以用它翻看之前留过什么。',
    // ⚠️ 2026-11-04 rc.3 变更：parameters 从「一整块 JSON Schema」改成「字段名 → 值 schema」的映射。
    //    仍写成 { type:'object', properties:{...} } 会抛
    //    JsonSchemaError: unsupported JSON schema: parameters.type must be a value schema object，
    //    整条插件不激活。参考宿主内置 dsh-tool-todo 的写法。
    parameters: {
      text: { type: 'string', description: '一句话，写清这条判断凭什么。不写就是查看模式' },
      kind: {
        type: 'string',
        enum: KINDS,
        description: '依据类型：验证过（实测过）/ 推的（从别的结论推出来）/ 猜的（没依据）/ 待证（打算验但还没验）',
      },
      days: { type: 'number', description: '查看模式看最近几天，默认 1' },
    },
    output: {
      // ⚠️ 2026-10-30 实机教训：只写 schema 不够 —— 宿主校验要求 output 必须同时有
      //    { schema, render }，否则注册时抛 "must declare output { schema, render, presentationMeta? }"，
      //    整条插件 "1 entry did not activate"。照抄别人的写法不等于验证过。
      schema: { type: 'object', additionalProperties: true, properties: {} },
      render: (_args, value) => [{
        type: 'text',
        text: typeof value === 'string' ? value : JSON.stringify(value, null, 2),
      }],
    },
    async execute(args) {
      const text = typeof args?.text === 'string' ? args.text.trim() : ''
      const kind = KINDS.includes(args?.kind) ? args.kind : ''
      if (!text) {
        const entries = list(Number(args?.days) || 1)
        return { ok: true, entries, empty: entries.length === 0 }
      }
      try {
        const r = append(text, kind)
        return { ok: true, file: r.file, line: r.line }
      } catch (e) {
        return { ok: false, error: String(e?.message || e) }
      }
    },
  }))
}
