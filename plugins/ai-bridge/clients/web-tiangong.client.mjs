// clients/web-tiangong.client.mjs —— 天工 AI 网页版｜网页版通道（Edge CDP）
// 加新 AI = 复制这个文件改四行。引擎不用动。
import { makeWebAi } from './_webai.mjs';

export default makeWebAi({
  id: 'tiangong-web',
  label: '天工 AI 网页版',
  order: 45,
  url: 'https://www.tiangong.cn/',
  notes: '首页有「定时任务」「技能」等入口，签到候选之一；2026-11-04 实测首页弹「微信扫码登录」，未登录不能对话。',
  profile: {
    inputSel: 'div.tiptap.ProseMirror',
  },
});
