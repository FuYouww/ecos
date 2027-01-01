// 每个用例用 query 串拿一份全新的模块实例（模块里有冷却缓存，否则 A 的结果会把 B–E 全盖掉）
let n = 0
async function run(label, ctx) {
  const mod = await import(`./index.js?v=${++n}`)
  let handler = null
  mod.apply({ ...ctx, webServer: { register: (r) => { handler = r.handler; return () => {} } } })
  if (!handler) return console.log(`${label}: 没注册路由`)
  const res = { statusCode: 200, body: '', headers: {}, setHeader(k, v) { this.headers[k] = v }, end(b) { this.body = b } }
  await handler({ method: 'GET', headers: { host: '127.0.0.1:3080' } }, res)
  console.log(`${label}: ${res.body}`)
}

await run('A 无账号服务 ', { get: () => null })
await run('B 调用抛错   ', { get: () => ({ getBalance: async () => { throw new Error('boom') } }) })
await run('C 未登录     ', { get: () => ({ getBalance: async () => null }) })
await run('D 未就绪     ', { get: () => ({ getBalance: async () => ({ status: 'pending' }) }) })
await run('E 正常(两钱包)', { get: () => ({ getBalance: async () => ({ status: 'ready', value: [{ balance: '10.5', currency: 'CNY' }], bonusWallets: [{ balance: '0.25', currency: 'CNY' }] }) }) })
await run('F 超时       ', { get: () => ({ getBalance: () => new Promise(() => {}) }) })
await run('G 非GET      ', { get: () => null })
