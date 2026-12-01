# T01-train-001 批次摘要

| 项 | 值 |
|---|---|
| 包号 | T01（音色、情绪与声音比喻） |
| 分区 | train |
| 数量 | 25 条（试标批，任务书默认每批 25 条） |
| 语义种子 | 22 个（`T01-dark-goal`、`T01-warm-thick`、`T01-ambiguous-thin-muddy` 各展开 2 行） |
| 来源分布 | 合成 25 / 授权原话 0 / ASR 转写 0 / 旧回放 0 |
| 起点状态 | 出厂 21、偏暗 2、偏亮 1、自定义动态 1（均取自 `data/relative-tuning.sqlite` 的 `states.name`） |
| 文件 | `T01-train-001.jsonl`，25 行，23,969 字节，SHA-256 `bddafa0f93b8165c533e99932639a53b5c5973acfb07fa29e516927e317d641c` |

## 本批测什么

暗色专题的第一块：把「阴沉 / 暗 / 厚 / 磁性 / 靠后 / 糊」拆成可执行动作，同时把「听不出方向」「根本不归调参管」的两类分开。

| 能力族 | 行数 | 说明 |
|---|---:|---|
| 暗色目标 | 7 | brightness.less，覆盖 slight / medium / strong、保留低频、保留响度、改过频点的自定义曲线、否定说法 |
| 暖厚目标 | 3 | warmth.more（含「磁性」按产品先验取轻暖）、「太单薄 / 干瘪」 |
| 清晰度 / 浑浊 | 2 | clarity.more（人声靠后）、muddiness.less（箱音） |
| 听感歧义追问 | 4 | clarify，零写入 |
| 能力外 | 5 | unsupported，零写入（移调、音高/厚度咨询、房间回音、喷麦、纯咨询暂不执行） |
| 保留项 / 否定 | 4 | 保留低频、保留高频、排除音色预设、双重否定 |

受测方向：`brightness.less` 8、`warmth.more` 5、`clarity.more` 1、`muddiness.less` 1、`lowEnd.more` 1。
涉及参数（变更侧）：`eq.band7.gain` 14、`eq.band6.gain` 9、`eq.band3.gain` 6、`eq.band4.gain` 1、`eq.band5.gain` 1。
保护项（`expect.unchanged`）：`eq.band4.gain` 11、`eq.band3.gain` 7、`comp.MakeUpGain` 4、`eq.band5.gain` 4、`eq.band6.gain` 3、`eq.band7.gain` 2、`comp.Threshold` 1、`comp.Rate` 1。

## 新增的决策差异

1. **同一个「沉」不默认走暗色。** 23 号把「沉」的解释权交给用户（「我想让低频多一点」），标 `lowEnd.more`、把第 6/7 段写成保护项。这是与 01–07 号暗色先验的直接对照，也是本批最容易被规则抢走的一条。
2. **「闷」在本批只作抱怨处理。** 12 号「糊在箱子里，把闷的那股化开」= `muddiness.less`；「再闷一点」这类反向说法留给 T02，避免同批里同一个字给两个方向。
3. **「厚」和「磁性」按同一侧走，但保护项不同。** 8/9/10 号都落 `warmth.more`，规则会同时轻收 12.5 kHz；10 号因为用户说「别弄糊」，额外把第 4/5 段写成保护项，而不是把亮度写进动作。
4. **能力外一律零写入，且各给替代建议。** 17–21 号的 `say` 分别指向变声工具、概念解释、吸音、防喷罩、暂不执行，不复述原话，也不许用 EQ 近似。
5. **追问要二选一。** 13–16 号的 `question` 都是方向选择题（「更闷还是更薄？」），不是「您能再说一遍吗」这类空追问；16 号的起点是偏暗，仍不许顺手再压高频。
6. **起点不改变规则量，但改变要复核的对象。** 6 号把第 6/7 段改到 5 kHz / 14 kHz，规则仍按段号给 −1/−1.5 dB；`rationale` 明写要审校者按实际频点复核，而不是把「暗」当成默认 4 k/12.5 k。

## 计数

| 项 | 条数 |
|---|---:|
| 本批草稿 | 25 |
| 已复核合格 | 0（等审校者签字） |
| 判退 | 0 |
| 待裁决 | 0 |
| 旧样本回放 | 0 |
| 状态展开行 | 25（每行 1 个显式起点，无隐式默认） |

## 记录版本

参数表 V0.4（`Document/Update/Alpha/v1.4.0/M001参数表V0.4.xlsx`）、系统提示 `prompts/system.zh.txt`、规则 `contract/kb.ts` + `gen/rules.json`、目标表 `schema/targets.json`、快照 `data/relative-tuning.sqlite` 的 6 个 `states.name`，记录日期 2026-12-02。

差分不是手算的：每行都用 `contract/canonicalize.ts#planToCommand` 在指定快照上展开，`expect.delta / only_changed / unchanged / outcome` 直接取执行结果，复核方式见同目录 `README.md`。
