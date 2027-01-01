// 自检用：按 sealed-map 人为给融合版全赢/全输的四维分，验证结项能判正也能判负
// 用法：node tools/loops/extbrain/_rig.mjs <dir> pos|neg
import fs from 'node:fs';
import path from 'node:path';
const dir = process.argv[2];
const mode = process.argv[3] || 'pos';
const sealed = JSON.parse(fs.readFileSync(path.join(dir, 'sealed-map.json'), 'utf8'));
const DIMS = ['memory', 'structure', 'function', 'efficiency'];
const lines = sealed.map.map(m => {
  const fusedIs = m.fused_is;
  const winCol = mode === 'pos' ? fusedIs : (fusedIs === 1 ? 2 : 1);
  const dims = {};
  for (const k of DIMS) {
    const s1 = (winCol === 1 ? 5 : 2);
    const s2 = (winCol === 2 ? 5 : 2);
    dims[k] = { '1': s1, '2': s2, winner: String(winCol) };
  }
  return JSON.stringify({ no: m.no, q: 'rigged', dims, winner: String(winCol), why: { memory: 'rigged', structure: 'rigged', function: 'rigged', efficiency: 'rigged' }, confidence: 4, winner_overall: String(winCol), ans_chars: [10, 10] });
});
fs.writeFileSync(path.join(dir, 'judge-1-scores.jsonl'), '\ufeff' + lines.join('\n') + '\n', 'utf8');

const personaRows = ['\ufeffno,like_1(1-5),like_2(1-5),winner(1/2/tie),note'];
for (const m of sealed.map) {
  const winCol = mode === 'pos' ? m.fused_is : (m.fused_is === 1 ? 2 : 1);
  const like1 = winCol === 1 ? 5 : 2, like2 = winCol === 2 ? 5 : 2;
  personaRows.push(`${m.no},${like1},${like2},${winCol},rigged`);
}
fs.writeFileSync(path.join(dir, '拟人性-打分.csv'), personaRows.join('\r\n'), 'utf8');
console.log(`[rig] ${dir} ${mode} 已写入 judge + persona`);
