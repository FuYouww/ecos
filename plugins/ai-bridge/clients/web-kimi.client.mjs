// clients/web-kimi.client.mjs —— Kimi 网页版（kimi.com）｜网页版通道（Edge CDP）
// 加新 AI = 复制这个文件改四行。引擎不用动。
import { makeWebAi } from './_webai.mjs';

export default makeWebAi({
  id: 'kimi-web',
  label: 'Kimi 网页版（kimi.com）',
  order: 21,
  url: 'https://www.kimi.com/',
  notes: '桌面客户端 CDP 封死（带 --remote-debugging-port 启动直接进程 0），这是 Kimi 唯一可编程通道；2026-11-04 实测未登录能打字，发送后弹登录框（微信扫码 / 手机号验证码）。',
  profile: {
    inputSel: 'div.chat-input-editor',
    // 登录后定 replySel；未登录时发送必然被登录墙拦，引擎会返回 needsLogin
  },
});
