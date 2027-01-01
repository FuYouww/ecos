// _root.mjs — 项目根自推导（2026-12-07）
//
// 为什么需要：调研发现 `C:/ecos` 硬编码散落 308+ 文件，项目不可迁移。
// 这里不用「再写一个 config 让人填」——那只是把硬编码挪个地方。改成从
// 模块自身位置推导：脚本搬到哪里，根就是哪里。这是零配置的。
//
// 覆盖顺序：DSH_ROOT 环境变量 > 模块位置推导。
// 沿用项目已有的 DSH_* 环境变量惯例，不引入新配置框架。
import path from 'node:path'
import os from 'node:os'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))

export const ROOT = (process.env.DSH_ROOT
  ? path.resolve(process.env.DSH_ROOT)
  : path.resolve(HERE, '..', '..')).replace(/\\/g, '/')

export const HOME = process.env.DSH_HOME || os.homedir()

export const PY = process.env.DSH_PYTHON || 'C:/Python313/python.exe'

export default ROOT
