// clients/edge.client.mjs —— Edge 浏览器（CDP 通道，签到 / 网页版 AI 兜底）
// 为什么是 Edge：本机只装了 Edge（没装 Chrome），且各站登录态都在 Edge 的 profile 里。
// 注意：把浏览器重启成「带调试端口」会关掉当前所有标签页（Edge 会提示恢复）。
import fs from 'node:fs';
import { isAlive } from '../lib/cdp.mjs';
import { readPage } from '../lib/webchat.mjs';
import { relaunchWithCdp, findProcs } from '../lib/launch.mjs';

const EXE = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const USER_DATA = '__HOME__\\AppData\\Local\\Microsoft\\Edge\\User Data';
// 端口随环境：抖音插件已把 Edge 起在 9334，web-* 通道复用它（环境变量 AIB_BROWSER_PORT 可覆盖）
const DEFAULT_PORT = Number(process.env.AIB_BROWSER_PORT || 9335);

export default {
  id: 'edge-browser',
  label: 'Edge 浏览器（CDP）',
  order: 80,
  transport: 'cdp',
  notes: '签到通道。复用默认 profile，登录态在。重启会关掉现有标签页。',
  defaults: {
    proc: 'msedge',
    exe: EXE,
    port: DEFAULT_PORT,
    userDataDir: USER_DATA,
    urlIncludes: '',
  },

  capabilities: {
    review: false, // 想用网页版 AI 当评审员：用 web-* 通道，别用 edge 本身
    checkin: true,
    readReply: true,
    newChat: false,
    metered: false,
    note: 'CDP 驱动浏览器；签到默认只探不点，--do 才动手',
  },

  async status(cfg) {
    const p = Number(cfg.port || DEFAULT_PORT);
    if (await isAlive(p)) return { ready: true, detail: `CDP ${p} 在线`, transport: 'cdp', port: p };
    const exe = cfg.exe || EXE;
    if (!fs.existsSync(exe)) return { ready: false, detail: '找不到 msedge.exe', hint: '改 state/registry.json 的 edge.exe' };
    const procs = await findProcs(exe).catch(() => []);
    return {
      ready: false,
      detail: procs.length ? `Edge 在跑（${procs.length} 进程）但没有调试端口` : 'Edge 没在运行',
      hint: 'node C:/ecos\\plugins\\ai-bridge\\cli.mjs activate --app edge  （会关掉现有标签页）',
      transport: 'cdp',
      port: p,
    };
  },

  async activate(cfg, { dry = false } = {}) {
    const exe = cfg.exe || EXE;
    const udd = cfg.userDataDir || USER_DATA;
    const extra = [];
    if (udd && fs.existsSync(udd)) extra.push(`--user-data-dir=${udd}`);
    extra.push('--no-first-run', '--no-default-browser-check');
    return relaunchWithCdp({
      exe, port: Number(cfg.port || DEFAULT_PORT), label: 'Edge', dry, extraArgs: extra,
      method: 'start-process', // 浏览器用 Start-Process 就行（explorer 只是为了绕过 Electron 的启动拦截）
    });
  },

  async ask(cfg, prompt, opts = {}) {
    // 只有显式配了 urlIncludes 才允许往网页版 AI 里打字，避免打到用户随便一个标签页上
    const inc = cfg.urlIncludes || '';
    if (!inc) {
      return { ok: false, text: '', error: 'edge 通道没有配置 urlIncludes（安全限制：不能往未知标签页打字）', meta: { transport: 'cdp', usd: 0 } };
    }
    const { askInWebChat } = await import('../lib/webchat.mjs');
    const r = await askInWebChat(Number(cfg.port || DEFAULT_PORT), prompt, {
      urlIncludes: inc,
      newChat: !!opts.newChat,
      waitReply: opts.waitReply || opts.timeoutSec || 240,
      stableSec: opts.stableSec || 3,
    });
    return { ok: r.ok, text: r.text || '', error: r.error, meta: { transport: 'cdp', usd: 0, ...(r.meta || {}) } };
  },

  async read(cfg) {
    return readPage(Number(cfg.port || DEFAULT_PORT), { urlIncludes: cfg.urlIncludes || '' });
  },

  async checkin(cfg) {
    return { ok: false, detail: '签到的判定逻辑在 checkin/checkin.mjs，不走 adapter.checkin' };
  },
};
