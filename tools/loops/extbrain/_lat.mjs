import fs from "node:fs";
import { recallWithGate } from "./recall-gate.mjs";
const qs = JSON.parse(fs.readFileSync("tools/loops/extbrain/questions-20.json","utf8").replace(/\uFEFF/,"")).questions.filter(x=>x.expect==="memory");
const t0 = Date.now();
const r0 = recallWithGate(qs[0].q, { top: 8 });
console.log(`cold1 ${Date.now()-t0}ms blocks=${r0.blocks.length}`);
for (const pass of [1,2]) {
  const ms = [];
  for (const it of qs) { const t = Date.now(); const r = recallWithGate(it.q, { top: 8 }); ms.push({ id: it.id, ms: Date.now()-t, b: r.blocks.length }); }
  const sorted = [...ms].sort((a,b)=>a.ms-b.ms);
  const p50 = sorted[Math.floor(sorted.length*0.5)].ms, p95 = sorted[sorted.length-1].ms;
  console.log(`pass${pass}: p50=${p50}ms p95=${p95}ms 明细=${ms.map(x=>x.id+':'+x.ms).join(' ')}`);
}
