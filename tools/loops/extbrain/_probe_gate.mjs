import { recallWithGate } from "./recall-gate.mjs";
import fs from "node:fs";
const qs = JSON.parse(fs.readFileSync("tools/loops/extbrain/questions-20.json","utf8").replace(/^\uFEFF/,"")).questions.filter(x=>x.expect==="memory");
for (const it of qs) {
  const r = recallWithGate(it.q);
  console.log(it.id, "pass="+r.pass, "r="+(r.gate&&r.gate.reason), "blocks="+r.blocks.length, "inj="+r.inject_chars, "err="+(r.error||""));
}
