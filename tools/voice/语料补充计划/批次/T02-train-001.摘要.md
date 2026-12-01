# T02-train-001 批次摘要

| 项 | 值 |
|---|---|
| 包号 | T02（目标方向与保留项的最小对照） |
| 分区 | train |
| 数量 | 25 条（试标批） |
| 语义种子 | 16 个（9 组最小对各展开 2 行，其余 7 个种子各 1 行） |
| 来源分布 | 合成 25 / 授权原话 0 / ASR 转写 0 / 旧回放 0 |
| 起点状态 | 出厂 20、偏亮 2、偏暗 1、高频近上限 1、低频近下限 1 |
| 文件 | `T02-train-001.jsonl`，25 行，24,075 字节，SHA-256 `da09b500a109742ac2e07b2eb9667b471a36b52e3b35aedeca1b72c52d70238e` |

## 本批测什么

同一个词在两个方向上的最小对照，加上「只动一处、其余按住」的保护项写法。方向性反调是上一轮最贵的错误，所以这批全部成对出题。

| 组 | 种子 | 行 | 对照点 |
|---|---|---:|---|
| P1 | `T02-dir-dark` | 01–02 | `brightness.less` ↔ `.more`；抱怨里出现「暗」不许继续压 |
| P2 | `T02-dir-muddy` | 03–04 | `muddiness.less` ↔ `.more`；「闷」默认当抱怨，靠「再闷一点」翻向 |
| P3 | `T02-dir-low` | 05–06 | `lowEnd.less` ↔ `.more` |
| P4 | `T02-keep-low` | 07–08 | 两个方向都要求低频不动 |
| P5 | `T02-negation` | 09–10 | 「不是……而是……」，以及两个否定把亮度和浑浊都排除 |
| P6 | `T02-previous-state` | 11–12 | 起点已是偏暗/偏亮，过去时从句不许当成本轮目标 |
| P7 | `T02-keep-loud` / `T02-protect-sibilance` | 13–14 | 亮度与响度、亮度与齿音的保护项 |
| P8 | `T02-conflict-hold` / `T02-conflict-clarify` | 15–16 | 同一句里的两个方向：叫停 → unsupported；没叫停 → clarify |
| P9 | `T02-dir-warm` | 17–18 | `warmth.more` ↔ `.less` |
| P10 | `T02-dir-clarity` | 19–20 | `clarity.more` ↔ `.less` |
| P11 | `T02-sibilance` | 21–22 | 齿音专项目标；与亮度共用第 6/7 段，只能靠意图区分 |
| P12 | `T02-boundary-high` / `T02-boundary-low` | 23–24 | 设备上/下限：+1.5 被夹成 +0.4；−2 被夹成 0 |
| P13 | `T02-legacy-alias` | 25 | 旧词条与语义相反的争议行 |

受测方向：`brightness.more` 5、`brightness.less` 4、`muddiness.more` 2、`muddiness.less` 1、`lowEnd.more` 2、`lowEnd.less` 2、`warmth.more` 2、`warmth.less` 1、`clarity.more` 1、`clarity.less` 1、`sibilance.less` 2。
涉及参数（变更侧）：`eq.band7.gain` 16、`eq.band6.gain` 13、`eq.band3.gain` 6、`eq.band4.gain` 3、`eq.band5.gain` 2。
保护项（`expect.unchanged`）：`eq.band4.gain` 14、`eq.band3.gain` 12、`eq.band7.gain` 6、`eq.band6.gain` 5、`comp.MakeUpGain` 3、`eq.band5.gain` 3、`comp.Threshold` 1、`comp.Rate` 1。

## 新增的决策差异

1. **方向由「抱怨 / 愿望」决定，不由词表里的默认侧决定。** 01/02 与 03/04 是同一目标词的正反两面：`direction` 描述用户希望接下来变强还是变弱，不是当前状态。
2. **过去时只作背景。** 11/12 号的「刚才调暗了」「之前提亮过头了」都不产生动作，动作来自「亮回来 / 往回压」；起点只是把这两条放到偏暗 / 偏亮快照上。
3. **保护项做成可核算断言，而不是只写在 forbid 里。** 13 号把 `comp.MakeUpGain / Threshold / Rate` 三个当前值写进 `expect.unchanged`；亮度动作本来就不碰它们，这条用来抓「暗一点 → 顺手加补偿」这类顺手动作。
4. **上限处允许零增量，下限处允许零写入。** 23 号第 7 段已在 12 dB，`+1.5` 夹紧为 0，只有第 6 段真的动 0.4 dB；24 号第 3 段已在 −32 dB，整轮 `outcome=unchanged`，`say` 直接说明没有可收的余量。这两条是「动作合法 ≠ 一定有写入」的样本。
5. **同名不同因：齿音与亮度写入完全相同。** 21/22 号与 01/02 号的 `delta` 一模一样（`eq.band6.gain −1`、`eq.band7.gain −1.5`），差别只在 target 与保护项；用来训练「按意图选目标」，不是按写入反推标签。
6. **一句里的两个方向分两种处置。** 15 号用户已叫停 → `unsupported`；16 号只是拿不准 → `clarify`，且问句是「先收亮度还是先提清晰？」。这一对故意留成最小对照，便于审校者裁决处分界。

## 争议（待裁决）

| ID | 问题 | 双方口径 |
|---|---|---|
| `T02-train-001-25` | 「低音还是不够低，量感再加一点」 | 语义：量感不足 → `lowEnd.more`（本行标为期望）；规则：`contract/kb.ts#lowEnd` 的 `directionWord.less` 含「不够低」，会命中相反方向。按 README「用阴沉一点校准标注」的要求记争议，不自行贴标签，交规则维护者裁决。 |

## 计数

| 项 | 条数 |
|---|---:|
| 本批草稿 | 24 |
| 争议待裁决 | 1 |
| 已复核合格 | 0 |
| 判退 | 0 |
| 旧样本回放 | 0 |
| 状态展开行 | 25（1 个显式起点 / 行） |

## 记录版本

参数表 V0.4、系统提示 `prompts/system.zh.txt`、规则 `contract/kb.ts` + `gen/rules.json`、目标表 `schema/targets.json`、快照 `data/relative-tuning.sqlite` 的 6 个 `states.name`，记录日期 2026-12-02。

差分由 `contract/canonicalize.ts#planToCommand` 在快照上展开得到，`outcome` 取执行器口径（`applied / unchanged / no-write`）。
