# 一期统计复现（二期 audit/baseline.json 的人读版）

本文件由 `tools/audit_baseline.py` 生成，数字全部从 `review/train/` 的 `expect.delta` 现算。

## 行数与哈希

| 对象 | 值 |
|---|---|
| sft/train.jsonl | 120000 |
| sft/holdout.jsonl | 2400 |
| sealed/test.jsonl | 3600 |
| review/train 唯一 ID 数 | 120672 |
| review/train 有而 sft/train 没有的 ID | 672 |
| review/train ID 重复 | 0 |
| 已按 sft/train ID 过滤 | True |
| 过滤后纳入统计的行数 | 120000 |
| 与 sft/train 行数一致 | True |
| `sft/train.jsonl` | 204846418 B · sha256 `761cc00ab33afbda…` |
| `sft/holdout.jsonl` | 4093501 B · sha256 `602178f5073ffcbf…` |
| `sealed/test.jsonl` | 6148195 B · sha256 `5988963e31d1db70…` |
| `review/train/（清单哈希）` | 328119681 B · sha256 `f8bdaba55535e015…` |
| `review/dev/（清单哈希）` | 6504477 B · sha256 `9882b63092c77eea…` |
| `sealed/review/（清单哈希）` | 9786887 B · sha256 `9624849029af1363…` |
| `shards/（清单哈希）` | 329243879 B · sha256 `61c7eb93942eb730…` |
| `cells/（清单哈希）` | 14637343 B · sha256 `22dc124549113540…` |
| `seeds/（清单哈希）` | 14392562 B · sha256 `50401636c37b8a96…` |
| `工具/（清单哈希）` | 137419 B · sha256 `4ed4d4df039554f3…` |
| `清单/（清单哈希）` | 303175 B · sha256 `d4880335907f8a21…` |
| `knowledge/（清单哈希）` | 316536 B · sha256 `713ddefa50194098…` |

## 与任务书 §1 的逐项对照

| 任务书条目 | 实测 | 任务书记载 | 是否一致 |
|---|---|---|---|
| 12 万条成品的 L1 动作数 | 114,000 / 6,000 / 0 | 114,000 单动作 / 6,000 零动作 / 2–4 动作 0 条 | 是 |
| T07 全部是单个 recipe | 7,200 | 7,200 条 | 是 |
| T01 预期只改 EQ / 无差分 | 29,642 / 358 | 29,642 / 358 | 是 |
| 全训练集 ≥2 个字段组 | 2,209 | 2,209 | 是 |
| T04 只动 Q / gain / freq / type / ≥2类 / 无差分 | 3,395 / 3,348 / 2,829 / 0 / 0 / 28 | 3,395 / 3,348 / 2,829 / 0 / 0 / 28 | 是 |
| 直接点名 EQ 类型 | 1,596 | 1,596（全在 T03；0/1/2 = 529/531/536） | 是 |
| 训练文本逐字检索 | 0/0/0/0/0/0/21/284 | 御姐/萝莉/正太/青叔/亲书/低层 0；低沉 21；磁性 284 | 是 |

## 各包概览

| 包 | 行数 | 动作数分布 | status | 顶层组数 | 来源 |
|---|---:|---|---|---|---|
| T01 | 30,000 | {"1": 30000} | {"ok": 30000} | {"1": 29642, "0": 358} | {"合成": 30000} |
| T02 | 18,000 | {"1": 18000} | {"ok": 18000} | {"1": 17788, "0": 212} | {"合成": 18000} |
| T03 | 16,800 | {"1": 16800} | {"ok": 16800} | {"1": 13336, "0": 3464} | {"合成": 16800} |
| T04 | 9,600 | {"1": 9600} | {"ok": 9600} | {"1": 9572, "0": 28} | {"合成": 9600} |
| T05 | 12,000 | {"1": 12000} | {"ok": 12000} | {"1": 10341, "0": 1659} | {"合成": 12000} |
| T06 | 9,600 | {"1": 9600} | {"ok": 9600} | {"1": 8775, "0": 825} | {"合成": 9600} |
| T07 | 7,200 | {"1": 7200} | {"ok": 7200} | {"1": 6021, "2": 1154, "0": 25} | {"合成": 7200} |
| T08 | 6,000 | {"1": 6000} | {"ok": 6000} | {"0": 2851, "1": 2094, "5": 702, "3": 221, "4": 132} | {"合成": 6000} |
| T09 | 6,000 | {"0": 6000} | {"unsupported": 4016, "clarify": 1984} | {"0": 6000} | {"合成": 6000} |
| T10 | 4,800 | {"1": 4800} | {"ok": 4800} | {"1": 4800} | {"合成": 4800} |

## 种子与重复

- 定义：seed_id 在 review/train 中出现的行数分布
- 独立 seed_id 数：30614
- 每个 seed 的行数分布：{'4': 28591, '3': 1652, '2': 309, '1': 62}
- 跨包 seed（同 seed_id 出现在多个包）：0
- 重复文本（同 text 出现 >1 次）：0
- 重复文本行占比：0.0

## 旧训练入口

- `tools/voice/data/train.jsonl`：4,549 行，动作数分布 {"1": 3659, "0": 708, "2": 120, "3": 62}
- `tools/voice/train/out/relative-data/holdout.jsonl`：36 行
- `tools/voice/train/out/relative-data/train.jsonl`：266 行
- `tools/voice/train/out/relative-v1-data/effects.jsonl`：48 行
- `tools/voice/train/out/relative-v1-data/holdout.jsonl`：42 行
- `tools/voice/train/out/relative-v1-data/test.jsonl`：22 行
- `tools/voice/train/out/relative-v1-data/train.jsonl`：337 行
- `tools/voice/train/out/tuning-data/holdout.jsonl`：521 行
- `tools/voice/train/out/tuning-data/train.jsonl`：686 行

## 口径

- 本表全部由 review/train 的 expect.delta 现算；与 sft/train.jsonl 的 ID 集合已对齐（行数一致即为通过）。
- 「顶层字段组」= paramId 第一个点之前的段名；eq.band1..7 共用一个组。
- 零差分指 expect.delta 为空对象；它不等于「计划非法」，需结合 plan.status 与 expect.outcome 一起看。
