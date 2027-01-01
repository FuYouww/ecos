// 验收反例：证明这个插件真的把人格送进提示，且改文件会跟着变。
import { digest } from './index.js'
import { readFileSync, writeFileSync, mkdtempSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

let bad = 0
const ok = (cond, msg) => { console.log(`${cond ? '✅' : '❌'}  ${msg}`); if (!cond) bad++ }

const real = JSON.parse(readFileSync('C:/ecos/workspace/persona/persona.json', 'utf8'))
const d1 = digest(real)
ok(d1.includes(real.name), `真实 persona 里出现名字（${real.name}）`)
ok(d1.includes('边界'), '出现「边界」一段')
ok(d1.includes('（女性）'), '身份带性别（女性）')
ok(d1.includes('性格——'), '出现行为化的「性格」一段')
ok(d1.length <= 1600 + 1, `长度在 1600 内（${d1.length}）`)
ok(d1.includes('示例（语气基准'), '带 3 组示例对话')

// 反例：改字段必须能看到
const dir = mkdtempSync(join(tmpdir(), 'persona-'))
const p2 = { ...real, name: '测试名-XYZ' }
const f2 = join(dir, 'p.json')
writeFileSync(f2, JSON.stringify(p2), 'utf8')
const d2 = digest(JSON.parse(readFileSync(f2, 'utf8')))
ok(d2.includes('测试名-XYZ') && d2 !== d1, '改名字后提示内容跟着变（反例成立）')

// 反例：坏输入不许抛
ok(digest(null) === '' && digest({}) === '', '空/坏输入返回空串，不抛异常')

console.log(bad ? `\n${bad} 项失败` : '\n全部通过')
process.exit(bad ? 1 : 0)
