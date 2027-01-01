import { apply } from './index.js'
const got = []
const ctx = { tools: { register: (t) => { got.push(t); return () => {} } } }
apply(ctx)
console.log('registered=', got.length, 'name=', got[0]?.name, 'params=', Object.keys(got[0]?.parameters?.properties || {}))
const r1 = await got[0].execute({ text: '插件自检：jot 在假 ctx 里跑通了', kind: '待证' })
console.log('write=', JSON.stringify(r1).slice(0, 160))
const r2 = await got[0].execute({ days: 1 })
console.log('entries=', r2.entries?.length, 'last=', String(r2.entries?.[0]?.text || '').split('\n').pop())
