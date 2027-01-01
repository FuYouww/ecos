// clients/web-yuanbao.client.mjs —— 腾讯元宝网页版｜网页版通道（Edge CDP）
// 加新 AI = 复制这个文件改四行。引擎不用动。
import { makeWebAi } from './_webai.mjs';

export default makeWebAi({
  id: 'yuanbao-web',
  label: '腾讯元宝网页版',
  order: 42,
  url: 'https://yuanbao.tencent.com/chat',
  notes: '需微信扫码登录（2026-11-04 实测：未登录时输入框能打字，回车不发送）。',
  profile: {
    inputSel: 'div.ql-editor',
  },
});
