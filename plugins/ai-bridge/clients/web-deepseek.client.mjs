// clients/web-deepseek.client.mjs —— DeepSeek 网页版｜网页版通道（Edge CDP）
// 加新 AI = 复制这个文件改四行。引擎不用动。
import { makeWebAi } from './_webai.mjs';

export default makeWebAi({
  id: 'deepseek-web',
  label: 'DeepSeek 网页版',
  order: 43,
  url: 'https://chat.deepseek.com/',
  notes: '同门站点，用来做对照评审。2026-11-04 实测：浏览器里打开会跳到 /sign_in（未登录），页面无输入框 → 必须先登录。',
  profile: {
    // 登录后 inputSel 大概仍是 textarea#chat-input，先用 probe 确认真实路径再填
  },
});
