import fs from "node:fs";
const p = "tools/loops/extbrain/s9-report.mjs";
let t = fs.readFileSync(p, "utf8");
const rep = (a, b) => { if (!t.includes(a)) throw new Error("未找到片段：" + a.slice(0, 50)); t = t.replace(a, b); };

// 1) 三维 + 效率硬指标
rep("const DIM_KEYS = ['memory', 'structure', 'function', 'efficiency'];",
    "const DIM_KEYS = ['memory', 'structure', 'function']; // 效率不交模型，见下方 eff\nconst DIM_CN_EFF = '效率（硬指标）';");

// 2) 读效率.json 并硬判
rep("const rate = (l) => (l.win + l.lose) ? +(l.win / (l.win + l.lose)).toFixed(3) : null;",
`let met = null;
try { met = JSON.parse(fs.readFileSync(path.join(DIR, '效率.json'), 'utf8').replace(/^\\uFEFF/, '')); } catch { met = null; }
// 效率硬判：不比印象，只比可复算的数——注入字符 b/a ≥2（省一半以上上下文）且 答案长度不缩水（≥0.9）算通过
const eff = met?.deltas ? {
  inject_ratio: met.deltas.inject_chars_sum_ratio,
  answer_ratio: met.deltas.answer_chars_mean_ratio,
  p95_ratio: met.deltas.ms_p95_ratio,
  pass: (met.deltas.inject_chars_sum_ratio >= 2) && (met.deltas.answer_chars_mean_ratio >= 0.9),
} : null;

const rate = (l) => (l.win + l.lose) ? +(l.win / (l.win + l.lose)).toFixed(3) : null;`);

// 3) 结论口径：效率用 eff.pass
rep("const strong = rates.memory >= 0.7 && ['structure', 'function', 'efficiency'].every(k => rates[k] >= 0.6) && perRate >= 0.6;",
    "const strong = rates.memory >= 0.7 && ['structure', 'function'].every(k => rates[k] >= 0.6) && eff?.pass === true && perRate >= 0.6;");
rep("const weak = rates.memory <= 0.3 && ['structure', 'function', 'efficiency'].every(k => rates[k] <= 0.4) && perRate <= 0.4;",
    "const weak = rates.memory <= 0.3 && ['structure', 'function'].every(k => rates[k] <= 0.4) && eff?.pass === false && perRate <= 0.4;");

// 4) 报告正文 + 表格
rep("  for (const k of DIM_KEYS) why.push(`${DIM_CN[k]}（模型判）融合版胜率 ${rates[k]}（${lanes[k].win}胜/${lanes[k].lose}负/${lanes[k].tie}平）`);",
`  for (const k of DIM_KEYS) why.push(\`\${DIM_CN[k]}（模型判）融合版胜率 \${rates[k]}（\${lanes[k].win}胜/\${lanes[k].lose}负/\${lanes[k].tie}平）\`);
  why.push(eff ? \`效率（硬指标）注入字符比 \${eff.inject_ratio}（≥2 才算通过）、答案长度比 \${eff.answer_ratio}（≥0.9 才算不缩水）、p95 耗时比 \${eff.p95_ratio} → \${eff.pass ? '通过' : '未通过'}\` : '效率缺 效率.json，按未通过处理');`);

rep("  lanes, rates, persona_lane: perLane, persona_rate: perRate,",
    "  lanes, rates, eff, persona_lane: perLane, persona_rate: perRate,");

rep("  note: '结论口径：模型判记忆/结构/功能/效率四维，用户判拟人性；四维中有弱项只算\"不确定\"，两路都弱才判负；负也结项。',",
    "  note: '结论口径：模型判记忆/结构/功能三维，效率由 效率.json 硬指标判（不交模型），拟人性由用户判；任一项不达标只算\"不确定\"，两路都弱才判负；负也结项。',");

rep("  ...DIM_KEYS.map(k => `| ${DIM_CN[k]} | 模型盲判 | ${lanes[k].valid} | ${lanes[k].win} | ${lanes[k].lose} | ${lanes[k].tie} | ${rates[k]} |`),",
`  ...DIM_KEYS.map(k => \`| \${DIM_CN[k]} | 模型盲判 | \${lanes[k].valid} | \${lanes[k].win} | \${lanes[k].lose} | \${lanes[k].tie} | \${rates[k]} |\`),
  eff ? \`| \${DIM_CN_EFF} | 脚本硬判 | \${met.pairs} | — | — | — | \${eff.pass ? '通过' : '未通过'}（注入 \${eff.inject_ratio}× / 答案 \${eff.answer_ratio}×） |\` : '| 效率（硬指标） | 脚本硬判 | 0 | — | — | — | 缺 效率.json |',`);

fs.writeFileSync(p, t, "utf8");
console.log("报告脚本已改为 三维+硬效率");
