// clients/web-chatglm.client.mjs —— 智谱清言网页版｜网页版通道（Edge CDP）
// 加新 AI = 复制这个文件改四行。引擎不用动。
import { makeWebAi } from './_webai.mjs';

export default makeWebAi({
  id: 'chatglm-web',
  label: '智谱清言网页版',
  order: 44,
  url: 'https://chatglm.cn/',
  notes: '✅ 2026-11-04 16s 真发实测通过（免登录即可对话，返回 36 字正文、0 token）。这是网页族里唯一验收通过的通道。',
  profile: {
    // 输入框：div.input-box 里的 textarea（实测路径 div.input-box.noTopBorder > div.input-wrap > div.input-box-inner > textarea）
    inputSel: 'div.input-box textarea, textarea.scroll-display-none',
    // AI 回复正文：只读最后一条，避免混进 followup-container（「能否详细解释一下？」这类推荐追问）
    // 与「ChatGLM 思考结束」这类状态行（整容器 innerText 会带上它们）
    replySel: 'div.markdown-body.md-body, div.answer-content-wrap',
    messageSel: 'div.detail.chatScrollContainer.conversation-list',
    junkRe: '思考结束|^ChatGLM$|内容由AI生成|^引用$|^复制$|^重新生成$|^分享$',
    sendStrategy: 'auto',
  },
});
