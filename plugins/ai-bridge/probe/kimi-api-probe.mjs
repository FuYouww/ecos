// 探测 Kimi 桌面版自带凭据能否直接走 API（零 GUI 依赖）
import { readFileSync } from 'node:fs';

const CFG = '__HOME__\\AppData\\Roaming\\kimi-desktop\\daimon-share\\daimon\\config.json';
const cfg = JSON.parse(readFileSync(CFG, 'utf8'));
const cred = cfg?.credentials?.kimiCode;
if (!cred?.apiKey) { console.log('NO_CRED'); process.exit(1); }
const base = (cred.baseUrl || 'https://agent-gw.kimi.com/coding/v1').replace(/\/$/, '');
const key = cred.apiKey;

async function tryReq(label, url, body, extraHeaders = {}) {
  const t0 = Date.now();
  try {
    const r = await fetch(url, {
      method: body ? 'POST' : 'GET',
      headers: {
        'Authorization': `Bearer ${key}`,
        'Content-Type': 'application/json',
        'User-Agent': 'Desktop Kimi Work',
        'R-Timezone': 'Asia/Shanghai',
        'X-Msh-Version': '3.2.21',
        ...extraHeaders,
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(60000),
    });
    const text = await r.text();
    console.log(`[${label}] ${r.status} ${Date.now() - t0}ms len=${text.length}`);
    console.log('  ' + text.slice(0, 600).replace(/\s+/g, ' '));
    return { ok: r.ok, status: r.status, text };
  } catch (e) {
    console.log(`[${label}] ERR ${e.name}: ${e.message}`);
    return { ok: false, err: e.message };
  }
}

console.log('base=' + base);
await tryReq('models', `${base}/models`, null);
await tryReq('chat', `${base}/chat/completions`, {
  model: 'k3-agent',
  messages: [{ role: 'user', content: '只回两个字：在的' }],
  max_tokens: 32,
  stream: false,
});
