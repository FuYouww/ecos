# ECOS — a local "external brain" add-on for AI agents

[中文 README](README.md) · [Onboarding](docs/ONBOARDING.md) · [Cost guide](docs/COST.md) · [License: MIT](LICENSE)

## What / Why

ECOS is a local-first companion layer for DeepSeek Harness (DSH) and similar agent hosts. It gives the model what a remote API alone cannot: **local memory, reusable experience, explicit acceptance gates, long-horizon goals, and a wake-pool that surfaces the right memory at the right turn** — without sending your notes to a third-party memory service.

It is not another chatbot UI and not a model. It is a set of small Node.js plugins/scripts around your existing host, with a zero-dependency synthetic demo you can run offline.

## Architecture (simplified)

```
                 ┌──────────── DeepSeek Harness host ────────────┐
                 │  system prompt / per-turn context / tool hook  │
                 └───┬──────────┬──────────┬──────────┬──────────┘
        dsh-circulation      dsh-persona   dsh-ecos-bridge   dsh-longgoal
        (wake-pool/          (emotion/     (experience/      (long-horizon
         attention log)       persona)      advice)           goals + DoD gate)
                 │              │            │                 │
                 └──────┬───────┴─────┬──────┴────────┬────────┘
                        ▼             ▼               ▼
                 local memory   persona/state     experience ledger
                 (Markdown +    files (synthetic   (lessons/advice,
                  local index)   samples in repo)   JSONL/SQLite)
```

| Capability | Component(s) | How to enable | How to verify |
|---|---|---|---|
| Local memory / recall | `plugins/self-state` (`homeostasis/recall.mjs`), `tools/loops/extbrain/*` | Corpus in `samples/corpus` or your own Markdown via `npm run onboard` | `npm run demo` / `npm run selfcheck` |
| Experience / rules | `plugins/dsh-ecos-bridge`, `tools/ecos-lessons.mjs`, lessons in `samples/` | `npm run onboard` writes an empty ledger + example lesson | `npm run demo` (经验注入 section) |
| Wake-pool (tier1→2→3 upgrades) | `plugins/dsh-circulation/wake-pool.mjs` + `tools/loops/{evoke,skill-recall,reme-semantic}.mjs` | Load plugin in host profile | `npm run demo`; in host check `workspace/state/wake-use.jsonl` |
| Long-horizon goals | `plugins/dsh-longgoal` | Host plugin link | `plugins/dsh-longgoal/offline-test.mjs` |
| Emotion / persona layer | `plugins/self-state/homeostasis/*`, `plugins/dsh-persona` | Optional; samples are synthetic | `npm run selftest:self-state` |
| Self-optimization / tool learning | `tools/loops/extbrain/*`, `scripts/preflight.mjs`, `scripts/selfcheck.mjs` | Onboarding flow | `npm run preflight` / `npm run selfcheck` |

> Scope honesty: the public repo ships generic plugins and synthetic samples. Emotion/persona works at the prompt/state layer (metaphorical drives, not sentience). Some host-side features require your own DSH instance and credentials; see [docs/ONBOARDING.md](docs/ONBOARDING.md) limitations.

## Key numbers (developer-reported)

These are numbers reported by the developer on their own private corpus/host; **they are not reproduced by the public synthetic demo**:

- 101 tools resident in the desktop profile ≈ 21,834 tokens; simple turn resident prompt dominates input cost.
- Wake-pool tiering: 1st similar query tier1 (evoke only), 2nd tier2 (+recall upgrade), 3rd tier3 (+skill upgrade); repeated low-score noise (0.02) is filtered.
- Retrieval smoke on the synthetic sample bank: 4/4 in-db questions hit@10, 0 false positives on the negative question (see below).

## Quickstart

Requires Node.js >= 22.5. No npm dependencies for the synthetic demo.

```bash
npm run onboard     # guided setup: dirs, samples import, example lesson, next steps
npm run demo        # offline end-to-end synthetic smoke: memory + wake-pool + lessons
npm run selfcheck   # read-only check of demo outputs / setup state
npm run bench       # standalone synthetic retrieval benchmark (smoke only)
```

### Bench output (real, synthetic smoke)

```text
> ecos@0.1.1 bench
> node scripts/bench.mjs
[bench] 合成样例冒烟（不是开发者报告值；不代表真实个人库表现）
[bench] bank=samples\questions\extbrain-sample.jsonl top=10 min-rel=默认 0.20（隔离 HOME/记忆/技能/状态，仅读 samples/）
[S8 old] 题数=5（in_db 4 + not_in_db 1）
索引块数=4 命中块=4
hit@10=1 (4/4)  miss=无
假阳数=0
loc located_ratio=0 file_or_line_ratio=1 states={"located":0,"file-level":4,"unlocatable":0,"missing":0}
RAGAS context_recall=1 context_precision=1
```

> **合成样例冒烟，不代表开发者报告值。** It uses 4 synthetic corpus docs and 5 questions (4 in-db + 1 negative) to prove the plumbing works. For a real public benchmark such as LoCoMo you must download its dataset yourself and pass it via `--bank`/custom corpus; results depend on your data.

## Onboarding

Start here: **[docs/ONBOARDING.md](docs/ONBOARDING.md)** — capability map, 10-minute path, self-check list, limitations. Setup details: [docs/SETUP.md](docs/SETUP.md). Plugin notes: [docs/PLUGINS.md](docs/PLUGINS.md). Cost levers: [docs/COST.md](docs/COST.md).

## License / third-party notice

MIT © FuYouww. No third-party runtime dependencies are vendored for the public demo; DSH plugins run against DeepSeek Harness host APIs and Node.js built-ins. See `LICENSE` for the full license text.
