import { buildRecallSync } from './recall.mjs';
const out = buildRecallSync('hand 判据口径 分支对话 知识点 多副本');
import fs from 'node:fs';
fs.writeFileSync('_out.txt', out);
