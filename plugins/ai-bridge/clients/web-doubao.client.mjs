// clients/web-doubao.client.mjs —— 豆包网页版（doubao.com）｜网页版通道（Edge CDP）
// 加新 AI = 复制这个文件改四行。引擎不用动。
import { makeWebAi } from './_webai.mjs';

export default makeWebAi({
  id: 'doubao-web',
  label: '豆包网页版（doubao.com）',
  order: 11,
  url: 'https://www.doubao.com/chat/',
  notes: '豆包桌面版走 UIA（已验证可用）；网页版走 CDP，需要先在浏览器登录一次才发得出去（未登录时底部只有「登录」按钮，Enter 无效）。',
  profile: {
    inputSel: 'div.tiptap.ProseMirror',
    // 登录后跑 node probe/web-selectors.mjs 定 replySel，再取消注释（beta 通道，别硬猜选择器）
    // replySel: '',
  },
});
