# 复现性说明（REPRODUCIBILITY）

本文说明 README §4 关键数字的口径、模型/温度/种子约定、检验方法，以及**为什么这些数字不能只靠 clone 本仓库复现**。所有「开发者报告值」均标为 `unverified`，不是第三方复现结论。

## 1. 可以复现的部分（仓库自带）

全新 clone 后可跑通的是**合成样例冒烟**，不是 README §4 的个人数据读数：

```powershell
npm run demo
# 或：node scripts/demo.mjs
# 内部：node tools/loops/extbrain/eval/extbrain-eval.mjs --source old --bank samples/questions/extbrain-sample.jsonl --top 10 --out workspace/state/extbrain/s8-eval-demo.json
```

样例数据全部在 [`samples/`](../samples/)：4 篇合成语料、5 道样本题（4 in_db + 1 not_in_db）、合成金标与裁判格式示例。demo 会用临时目录隔离 `DSH_HOME/DSH_SOUL_DB/DSH_MEM_WS/DSH_SKILL_WS/DSH_KNOWLEDGE_WS/DSH_STATE_WS`，不读取本机个人数据。该样例输出（hit@10 / fp_eval / loc）只证明管线可运行，**不能拿来冒充 77.8% / 0.98**。

## 2. README §4 数字的来源与口径

| 指标 | 口径 / 定义 | 脚本/落点 |
|---|---|---|
| 主判据 P0 v2（n=36） | 端到端二值正确率：J1=对 计 1；部分对单列不计入主口径；挂 ECOS vs 不挂·开放域（同题/同模型）配对比较；Wilson 95% CI；差异用 McNemar 精确二项法（给 b=只挂对、c=只不挂对） | 本地审计题库与判分产物（**未入库**）；判分模型 `deepseek-flash` |
| 英文召回层（n=6） | 同主判据口径的 6 道英文题，修前/修后与不挂开放域对照；n=6 不做显著性宣称 | 本地审计题库（未入库）；结论见 README §4 |
| 中文 50 题回归 | 检索级 `hit@10`（top-10 可见文本包含任一 `expect_any` 证据串的题数/总题数）、`fp_eval`（not_in_db 题侧过门块计数）、`loc` 三态（`located/file-level/unlocatable`，另记 `missing`） | `tools/loops/extbrain/eval/extbrain-eval.mjs`（可跑任意自备题库；50 题库未入库） |
| 15 卷回归 | 同上检索级口径（10 in_db + 5 反例） | 同上（卷题库未入库） |
| 裁判一致性 | J1 与 J2 对同一批样本的判定一致率 `J1==J2`；同模型自查 | `tools/loops/extbrain/s9-judge.mjs`（双裁判参数：`--judge-id A|B`，默认 seed A=1101 / B=2202，temperature A=0 / B=0.3，可 `--swap` 对调、`--gold` 真值校准；默认判分模型按 `.env` 的 `LLM_MODEL_NAME`，项目约定统一 `deepseek-flash`） |
| 语义可救率 | 词面漏召题换嵌入向量检索后，gold 块是否进语义 top-10；strict / lenient / LoCoMo 三种口径，Wilson CI 下界与 30% 门槛比较 | `tools/loops/extbrain/recall-semantic.mjs`（可选 `@xenova/transformers` + `Xenova/bge-small-zh-v1.5`，缺省降级 `hash-384`；模型缓存未入库） |
| Faithfulness | 题库只有 `q/expect_any`、无 answer 文本，**无法计算，标 unverified，未编造 answer** | `extbrain-eval.mjs` 中 `FAITHFULNESS_UNVERIFIED` |
| 失败归因 | 漏召 / 召回错 / 事实错 / 推理错 / 外部题拒答 | README §4、docs/ARCHITECTURE.md、本地审计记录（未入库） |

### 检验公式（与仓库实现/报告一致）

- **Wilson 95% CI**：对二项比例 p̂ = k/n，中心项 `(p̂ + z²/(2n)) / (1 + z²/n)`，半宽 `z·sqrt(p̂(1-p̂)/n + z²/(4n²)) / (1 + z²/n)`，z=1.96。
- **McNemar 精确检验（双侧）**：只取不一致对 `b`（A 对/B 不对）、`c`（A 不对/B 对），在 b+c 下用二项分布 `Binom(b+c, 0.5)` 双侧尾概率（报告给出 `p=0.0007, b=17, c=2`）。
- **hit@10**：`in_db` 题中，top-10 命中的可见文本（`full` 或 `text`）包含任一 `expect_any` 子串（归一化去空白后比较）即算 hit，记 `hit_rank`（首次命中 rank）。
- **fp_eval**：`not_in_db` 题中，`rel >= --min-rel`（默认 0.20）的命中块计数之和；`fp_gate` 为块侧诊断轴，不与题侧轴合并。
- **loc 三态**：`located` = 文件+行号；`file-level` = 仅文件（如 docs 正文切块未做行级定位）；`unlocatable` = 无文件无行号（如 sqlite span）；`missing` = 无 loc 字段单列，不混入三态。

## 3. 模型与判分参数

- `.env` 模板见 [`.env.example`](../.env.example)：`LLM_BACKEND=openai`、`LLM_MODEL_NAME=deepseek-flash`、`LLM_BASE_URL=https://api.deepseek.com`、`LLM_API_KEY`（占位，不入库）。
- 判分/生成统一用 `deepseek-flash`（控制成本口径）；未写死温度/种子于 README 主结论的每一轮，但 `s9-judge.mjs` 默认支持 `--seed`（A=1101/B=2202）与 `--temperature`（A=0/B=0.3），盲评脚本包含双提示词变体与 `--swap` 对调开关；这些参数由本地调用记录决定，仓库未归档完整逐条调用轨迹。
- 同一模型 J1/J2 自查不等于人工/异模型独立复核；README §4 与 §9 均标注此边界为 `unverified`。

## 4. 为什么不能由本仓库直接复现 §4 读数

以下输入因含个人记忆引用、隐私或体积原因**未纳入公开仓库**：

1. `audit/` 与 `audit/gate/bench/` 下的 50 题/15 卷题库、金标、J1/J2 判分产物与 staging 报告；
2. 个人记忆语料（`workspace/` 运行态、`workspace/state/`、`workspace/knowledge/`、`workspace/skills/`）；
3. 召回索引快照 `recall-index.snapshot`（开发者本机 v5 读数：2027-01-01 12:02 重建时 193,494 块 / 575 卡 / fp `5cef682554475d5f`；截至 2027-01-03 已漂到 193,891 块，属持续入库的正常变化）；
4. 个人旧经验库 SQLite（`~/.dsh/dsh-soul/shared/evolve.sqlite`）、ReMe 记忆工作区、语义模型缓存（bge-small-zh-v1.5 ONNX）、真实 `.env`。

因此 `extbrain-eval.mjs` 在全新 clone 直接跑默认路径会因缺题库 ENOENT（正常；`docs/SETUP.md:176,222` 已说明）；要跑自己的数据，请用 `--bank <你的题库.jsonl>` 并按 SETUP §5.3 设置 `DSH_*` 指向你的语料目录，或直接运行 `npm run demo` 验证合成样例管线。

## 5. 边界声明

- README §4 的数字是**开发者本地完整数据环境的自报值**，可用于理解机制是否有效的方向性线索，不应引用为已验证/第三方复现结论。
- 采样量限制：主判据 n=36（Wilson CI 较宽）；英文 n=6；语义 strict 分母仅 3 题；裁判为同模型自查（`unverified`）。
- 若未来要将某条读数升级为「可复现」，需要随仓库（或独立数据仓）提供脱敏题集/金标/判分产物与运行记录，并补充人工或独立二审；当前**未做此升级**。
