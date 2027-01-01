// clients/web-qianwen.client.mjs —— 千问网页版（qianwen.com）｜网页版通道（Edge CDP）
// 加新 AI = 复制这个文件改四行。引擎不用动。
import { makeWebAi } from './_webai.mjs';

export default makeWebAi({
  id: 'qianwen-web',
  label: '千问网页版（qianwen.com）',
  order: 41,
  url: 'https://www.qianwen.com/',
  notes: '原通义千问，已迁到 qianwen.com。',
  profile: {},
});
