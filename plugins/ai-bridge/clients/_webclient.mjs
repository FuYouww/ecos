// clients/_webclient.mjs —— 桌面 Web 壳客户端的适配器工厂（CDP 通道）
// 加新客户端：新建 xxx.client.mjs，调 makeWebClient 传 id/exe/port（+ profile）即可。
import { isAlive } from '../lib/cdp.mjs';
import { askInWebChat, readPage } from '../lib/webchat.mjs';
import { relaunchWithCdp, findProcs } from '../lib/launch.mjs';

export function makeWebClient({
  id, label, order = 50, proc, exe, port, urlIncludes = '',
  capabilities = {}, notes = '', profile = {}, launchMethod = 'explorer', remoteLaunchable = true,
}) {
  return {
    id,
    label,
    order,
    transport: 'cdp',
    notes,
    defaults: { proc, exe, port, urlIncludes },
    profile,

    capabilities: {
      review: true,
      checkin: false,
      readReply: true,
      newChat: true,
      metered: false,
      remoteLaunchable,
      note: 'CDP 读 DOM，操控 0 token',
      ...capabilities,
    },

    async status(cfg) {
      const p = Number(cfg.port || port);
      if (await isAlive(p)) return { ready: true, detail: `CDP ${p} 在线`, transport: 'cdp', port: p };
      const procs = await findProcs(cfg.exe || exe).catch(() => []);
      if (procs.length) {
        return {
          ready: false,
          detail: `进程在跑（${procs.length}）但没有 CDP 端口`,
          hint: remoteLaunchable
            ? `node C:/ecos\\plugins\\ai-bridge\\cli.mjs activate --app ${id}`
            : `${label} 拒绝未知启动开关，CDP 打不开 → 用网页版通道（web-${id}）或直接问它`,
          transport: 'cdp',
          port: p,
        };
      }
      return { ready: false, detail: '客户端没在运行', hint: `先启动 ${label}，或跑 node C:/ecos\\plugins\\ai-bridge\\cli.mjs activate --app ${id}`, transport: 'cdp', port: p };
    },

    async activate(cfg, { dry = false } = {}) {
      if (!remoteLaunchable) {
        return {
          ok: false, port: Number(cfg.port || port),
          detail: `${label} 不接受 --remote-debugging-port（启动即退），这条路走不通`,
          steps: ['结论：改用网页版通道，或让它在无参启动下被人工操作'],
        };
      }
      return relaunchWithCdp({ exe: cfg.exe || exe, port: Number(cfg.port || port), label, dry, method: launchMethod });
    },

    async ask(cfg, prompt, { waitReply = 240, newChat = false, stableSec = 3 } = {}) {
      const p = Number(cfg.port || port);
      const r = await askInWebChat(p, prompt, {
        urlIncludes: cfg.urlIncludes || urlIncludes,
        newChat,
        waitReply,
        stableSec,
        profile: profile,
      });
      return {
        ok: r.ok,
        text: r.text || '',
        error: r.error,
        meta: { transport: 'cdp', port: p, usd: 0, ...(r.meta || {}) },
      };
    },

    async read(cfg) {
      return readPage(Number(cfg.port || port), { urlIncludes: cfg.urlIncludes || urlIncludes, sel: profile.messageSel || '' });
    },

    async checkin() {
      return { ok: false, detail: '桌面客户端没有独立签到入口，走浏览器 plan' };
    },
  };
}
