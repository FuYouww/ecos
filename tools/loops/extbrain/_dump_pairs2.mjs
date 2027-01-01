import fs from "node:fs";
const dir = "workspace/state/extbrain/s9-20261225b";
const sm = JSON.parse(fs.readFileSync(dir + "/sealed-map.json", "utf8").replace(/\uFEFF/, ""));
const sc = fs.readFileSync(dir + "/judge-1-scores.jsonl", "utf8").replace(/\uFEFF/, "").split(/\r?\n/).filter(Boolean).map(l => JSON.parse(l.replace(/\uFEFF/, "")));
const fusedAt = new Map(sm.map.map(m => [Number(m.no), m.fused_is]));
let w = { memory: [0,0,0], structure: [0,0,0], function: [0,0,0] };
for (const r of sc) {
  const f = fusedAt.get(Number(r.no));
  const line = [String(r.no).padStart(2), r.q.slice(0, 12).padEnd(13)];
  for (const k of ["memory", "structure", "function"]) {
    const d = r.dims[k];
    const fs_ = f === 1 ? d["1"] : d["2"]; const os = f === 1 ? d["2"] : d["1"];
    let res = "平";
    if (d.winner !== "tie") res = d.winner === String(f) ? "赢" : "输";
    if (res === "赢") w[k][0]++; else if (res === "输") w[k][1]++; else w[k][2]++;
    line.push(`${k.slice(0,2)}:${fs_}/${os}(${res})`);
  }
  console.log(line.join(" "));
}
console.log("融合版 赢/输/平:", JSON.stringify(w));

