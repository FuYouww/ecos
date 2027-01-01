// 初始化真实稳态状态文件：C:/ecos/workspace/state/homeostasis.md
import { createHomeostaticState, saveState, loadState } from './index.js';

const s = createHomeostaticState();
const social = s.drives.find((d) => d.name === 'social');
console.log('created schema =', s.schema, '| social setpoint =', social && social.setpoint);
const p = await saveState(s, 'C:/ecos');
console.log('init ->', p);
const back = await loadState('C:/ecos');
console.log('roundtrip schema =', back && back.schema, '| drives =', back.drives.map((d) => d.name).join(','));
