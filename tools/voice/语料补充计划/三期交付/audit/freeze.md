# 三期基线冻结

生成时间：2026-12-03T00:00:48+08:00

## 工作区

- 提交：`1c5f09d5cf90dadfd7d8bda71bdd3d3a936b3639`（main，2026-12-02T03:05:17+08:00）
- 未提交改动：93 个文件

## 发布包 v1.0.5

- 路径：`release/Xiaotang-MicStudio-v1.0.5-win-x64-20261202-222219-709321/Xiaotang-MicStudio-v1.0.5-win-x64`
- package.json：`micstudio` v`1.1.4`
- 包内 config.json：model=`Qwen3-1.7B-m001-tone-repair-Q4_K_M.gguf`，source=`tools\voice\train\out\m001-tone-repair-v1\config.json`
- manifest → student.file：`Qwen3-1.7B-m001-tone-repair-Q4_K_M.gguf`（声明 sha256 `e2cd46797e43957d…`）

| 包内 GGUF | 字节 | 实际 sha256 | 与声明一致 |
|---|---:|---|---|
| `Qwen3-1.7B-m001-tone-repair-Q4_K_M.gguf` | 1,107,408,608 | `e2cd46797e43957d3740f7c2650a0592feb35186a0a4c11fcaeb3a83cdfe5b4b` | True |

### 包内 vs 工作区

| 文件 | 差异 |
|---|---|
| `tools/voice/prompts/system.zh.txt` | 一致 |
| `tools/voice/prompts/fewshot.zh.jsonl` | 一致 |
| `tools/voice/schema/voice-plan.schema.json` | 一致 |
| `tools/voice/schema/targets.json` | 一致 |
| `tools/voice/gen/rules.json` | 一致 |
| `tools/voice/contract/canonicalize.ts` | 一致 |
| `tools/voice/contract/kb.ts` | 一致 |
| `tools/voice/contract/rules.ts` | 一致 |
| `tools/voice/contract/targets.ts` | 一致 |
| `tools/voice/contract/tuning-recipes.json` | 一致 |
| `tools/voice/contract/eq-preservation.json` | 一致 |
| `tools/voice/lexicons/zh.json` | 一致 |
| `tools/voice/lexicons/parameter-examples.zh.json` | 一致 |
| `tools/voice/normalize.py` | 一致 |
| `tools/voice/parser.py` | 一致 |
| `tools/voice/pipeline.py` | 一致 |
| `tools/voice/llm.py` | 一致 |
| `tools/voice/config.json` | 不同 |
| `tools/voice/data/manifest.json` | 不同 |

## 父适配器

| 适配器 | 文件数 | 字节 | 目录摘要 |
|---|---:|---:|---|
| `tools/voice/train/out/m001-tone-repair-v1/adapter` | 13 | 175,471,626 | `e7813dfa54faffd47b1d5707a7d1d363…` |
| `tools/voice/train/out/m001-corpus-20261202/adapter` | 21 | 281,182,144 | `edf69dc900ac6865406bfd77ccc2f620…` |
| `tools/voice/train/out/qwen3-1.7b-lora-relative-v1` | 13 | 175,472,403 | `47a39fff78116bb2760d39f9eaf366f7…` |
