import fs from "node:fs";
const p = "tools/loops/extbrain/s9-report.mjs";
let t = fs.readFileSync(p, "utf8");
const rep = (a, b) => { if (!t.includes(a)) throw new Error("未找到：" + a.slice(0, 40)); t = t.replace(a, b); };

rep("const DIM_CN_EFF = '效率（硬指标）';", "const DIM_CN_EFF = '效率（硬指标）';\nconst DIM_CN_ST = '结构（硬指标）';");

rep("const rate = (l) => (l.win + l.lose) ? +(l.win / (l.win + l.lose)).toFixed(3) : null;",
`let st = null;
try { st = JSON.parse(fs.readFileSync(path.join(DIR, '结构.json'), 'utf8').replace(/^\\uFEFF/, '')); } catch { st = null; }
const stRate = st ? +((st.aWin + st.bWin) ? st.aWin / (st.aWin + st.bWin) : 0).toFixed(3) : null;

const rate = (l) => (l.win + l.lose) ? +(l.win / (l.win + l.lose)).toFixed(3) : null;`);

rep("const strong = rates.memory >= 0.7 && ['structure', 'function'].every(k => rates[k] >= 0.6) && eff?.pass === true && perRate >= 0.6;",
    "const strong = rates.memory >= 0.7 && (stRate === null || stRate >= 0.6) && rates.function >= 0.6 && eff?.pass === true && perRate >= 0.6;");
rep("const weak = rates.memory <= 0.3 && ['structure', 'function'].every(k => rates[k] <= 0.4) && eff?.pass === false && perRate <= 0.4;",
    "const weak = rates.memory <= 0.3 && (stRate === null || stRate <= 0.4) && rates.function <= 0.4 && eff?.pass === false && perRate <= 0.4;");

rep("  why.push(eff ? ", "  why.push(st ? `结构（硬指标）融合版胜 ${st.aWin} / 负 ${st.bWin} / 平 ${st.tie}，结论先行 ${st.summary.a.conclusion_first}、出处占比 ${st.summary.a.grounded}、无关句占比 ${st.summary.a.irrelevant}` : '结构缺 结构.json，按未判定处理');\n  why.push(eff ? ");

rep("  lanes, rates, eff, persona_lane: perLane, persona_rate: perRate,",
    "  lanes, rates, eff, struct: st, struct_rate: stRate, persona_lane: perLane, persona_rate: perRate,");

rep("  eff ? `| ${DIM_CN_EFF} | 脚本硬判 |", "  st ? `| ${DIM_CN_ST} | 脚本硬判 | ${st.pairs} | ${st.aWin} | ${st.bWin} | ${st.tie} | ${stRate} |` : '| 结构（硬指标） | 脚本硬判 | 0 | — | — | — | 缺 结构.json |',\n  eff ? `| ${DIM_CN_EFF} | 脚本硬判 |");

fs.writeFileSync(p, t, "utf8");
console.log("报告已接入结构硬指标");
