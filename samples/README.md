# samples/ — 纯合成样例数据（可一键 demo）

这里的全部语料、题目、金标与裁判产物都是**为开源演示人工合成的虚构内容**，不含任何个人记忆、个人对话、真实审计记录或私有题库；仅用于证明评测/召回管线可以在全新 clone 上运行。

## 目录

| 路径 | 说明 |
|---|---|
| `corpus/*.md` | 4 篇合成语料（岚星观测站 / 松果号补给艇 / 钴蓝档案室 / 苔藓钟楼），含唯一事实句 |
| `questions/extbrain-sample.jsonl` | 5 道合成样本题：4 道 `in_db` + 1 道 `not_in_db` 负例；字段同 `extbrain-eval.mjs`（`id/type/q/in_db/expect_any/note`） |
| `gold/sample-gold.jsonl` | 对应金标答案与证据串（合成示例） |
| `judge/judge-example.jsonl` | 裁判产物格式示例（`verdict/rationale`，明确标注非真实模型判分） |
| `persona/persona.example.json` | 合成示例人格（供 `dsh-persona` 注入演示；`onboard` 会种子到 `workspace/persona/persona.json`，可自由替换） |
| `skills/aster-sample-check.md` | 合成示例技能（供 `tools/loops/skill-recall.mjs` 在唤醒池第 3 次同类时召回） |
| `lessons/lessons.example.jsonl` | 合成示例经验 lesson（供 `tools/ecos-lessons.mjs` 生成 `ecos-advice.json`） |

## 运行

```powershell
# 推荐：一条命令（自动把隔离环境指向 samples/，不读本机个人数据）
npm run demo

# 等价手动（PowerShell）：
node scripts/demo.mjs
```

`scripts/demo.mjs` 会把 `DSH_DOCS_WS` 指向 `samples/corpus/`、把 `DSH_HOME / DSH_SOUL_DB / DSH_MEM_WS / DSH_KNOWLEDGE_WS / DSH_TOOLS_WS / DSH_STATE_WS` 指到临时目录（技能目录指向 `samples/skills`），然后跑：

1. `recallHits` 记忆命中（合成语料，`chunks=4`、`hits>=1`）；
2. `tools/loops/extbrain/eval/extbrain-eval.mjs --source old --bank samples/questions/extbrain-sample.jsonl --top 10`；
3. 唤醒池多轮：同一问题第 1/2/3 次同类（tier 1→2→3，第 2 次异步 `recall` 升级、第 3 次异步 `skill` 升级均 `done`），不同问题回到 `seen1/tier1`；
4. `tools/ecos-lessons.mjs add/sync` → `dsh-ecos-bridge.readAdvice()` 读到 `【ECOS 经验提示】`；
5. `dsh-persona.digest` 与 `dsh-circulation.apply` 的 mock 注入检查（`【刚才】`/`【唤醒池】`/`【状态条】`）。

输出中的 `hit@10`、`fp_eval`、`loc` 是**检索级样例读数**，只说明管线在新 clone 上可跑通；**不代表也不能复现** README §4 的开发者本地数据读数（如 77.8% / 0.98）。完整 onboarding 与自检见 [../docs/ONBOARDING.md](../docs/ONBOARDING.md)。
