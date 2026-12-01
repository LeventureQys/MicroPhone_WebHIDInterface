# 批次交付目录

按[批次任务书](../批次任务书.md)与[语料补充计划](../README.md)交付的独立批次。每个批次一个 `.jsonl` 加一段摘要；作者只交草稿，合并者只导出复核合格行。

## 当前批次

| 包号 | 分区 | 批号 | 条数 | 种子 | 状态 | 文件 |
|---|---|---|---:|---:|---|---|
| T01 音色、情绪与声音比喻 | train | 001 | 25 | 22 | 草稿 25 | [T01-train-001.jsonl](T01-train-001.jsonl) · [摘要](T01-train-001.摘要.md) |
| T02 目标方向与保留项 | train | 001 | 25 | 16 | 草稿 24 / 争议 1 | [T02-train-001.jsonl](T02-train-001.jsonl) · [摘要](T02-train-001.摘要.md) |

两批都是**试标**：按计划先用 25 条把口径跑通，由审校者裁决后再放量到每批 100 条。首轮配额 T01 500 / T02 300（见工作表「分工配额」），本目录已用 25 / 25。

## 每行是什么

一行是作者与审者交换的完整对象，**不是**直接拿去训练的 assistant 答案。导出时只取 `{id, text, state, plan, family}`，其中 `state` 由 `state_ref` + `state_patch` − `missing` 还原成 72 项工程量字典；`expect / forbid / evidence / rationale / review` 留在标注侧。

| 字段 | 本目录的写法 |
|---|---|
| `id` | `包号-分区-批号-序号`，如 `T01-train-001-01` |
| `batch` / `split` | `T01-train-001` / `train`（本目录只放训练分区；dev、test 另起作者与种子） |
| `seed_id` | `包号-主题-序号`。最小对共用同一个种子，例如 `T02-dir-dark` 的 01/02 两行 |
| `family` | 能力族；本批用「暗色目标 / 暖厚目标 / 听感歧义追问 / 能力外 / 保留低频 …」 |
| `source_type` | 本批全为「合成」；真实原话须标「授权去标识原话」 |
| `state_ref` | 只取 `data/relative-tuning.sqlite` 的 `states.name`：出厂 / 偏暗 / 偏亮 / 高频近上限 / 低频近下限 / 自定义动态 |
| `state_patch` | 工程量覆盖项，如把第 6 段挪到 5 kHz |
| `missing` | 模型不可见的键；本批为空 |
| `plan` | 项目 L1 JSON，逐条通过 `llm.validate_plan` |
| `expect` | `outcome`（applied / unchanged / no-write）、`delta`、`only_changed`、`unchanged` |
| `forbid` | 禁止出现的效果，用录音者听得懂的话写，不写成 L1 |
| `evidence` | 仓库根相对路径加 `#` 锚点；`#` 前的路径由校验脚本检查是否存在 |
| `review` | 草稿 / 待复核 / 合格 / 退回 / 争议；作者只写「草稿」，争议行写「争议」 |

`expect` 不是手算的：每行都用 `contract/canonicalize.ts#planToCommand` 在指定快照上展开，因而已经包含单轮上限（EQ 6 dB）、寄存器夹紧量化、条件动作与 tier 分层。举例：`T02-train-001-23` 起点第 6/7 段为 11.6 / 12 dB，`brightness.more/slight` 的 +1 / +1.5 被夹成 **+0.4 / 0**；`T02-train-001-24` 起点第 3 段已是 −32 dB，整轮 `outcome=unchanged`。

## 如何复核

在仓库根目录执行。两条命令分别覆盖「结构」与「物理效果」：

```powershell
# 1) 结构：JSON Schema 子集 + validate_plan 白名单 + 字段/ID/查重
python "tools/voice/语料补充计划/批次/校验.py"

# 2) 物理效果：用执行器重算差分，逐条比对 expect
$node = '<DSH 运行时的 node.exe>'
& $node --disable-warning=ExperimentalWarning --disable-warning=MODULE_TYPELESS_PACKAGE_JSON `
    --import ./tools/voice/register-loader.mjs "tools/voice/语料补充计划/批次/复核-展开.mjs"
```

2026-12-02 实跑：两条命令均以退出码 0 结束，50 行、50 个唯一 ID、50 条唯一原话；与既有 `train.jsonl`、`holdout.jsonl`、`eval/challenge.zh.jsonl`、`prompts/fewshot.zh.jsonl`、`style-priors.zh.jsonl` 及 `relative-tuning.sqlite` 的原话无重复，批内也无互为子串的行。

`校验.py` 只证明 JSON 合法与字段齐备，**不证明方向对**；方向、保护项与力度由审校者按任务书「给独立审校者」逐条裁决，盲测题不得发给训练侧。

## 本批留下的口径问题

1. **`T02-train-001-25` 争议。** 「低音还是不够低，量感再加一点」语义上要 `lowEnd.more`，但 `contract/kb.ts#lowEnd` 的 `directionWord.less` 里含「不够低」，会命中相反方向。按计划要求记争议、不自行贴标签，交规则维护者裁决；裁决前该行不得导出。
2. **「有点」算不算 slight。** 本目录按 `parser.py#_strength` 与任务书样例（「声音有点闷」→ slight）统一取 slight；旧 `relative-tuning.sqlite` 里有「亮意有点晃眼 → medium」这类不一致行，建议规则维护者一并归口。
3. **「太 X 了」不算 strong。** `parser.py` 的 `_strength` 把「太」当 strong 词，但本目录与旧语料都按「幅度词决定力度」处理（「太暗了，提亮一点」→ slight）。这类行若要进规则层回归，需要先改规则，否则规则与标签会分叉。

## 下一批建议

- **T01**：补「鼻音 / 刺 / 毛刺」与「闷 vs 薄 vs 轰」三方区分，再加 8 条 ASR 近音误写（如「齿因」「低濒」），把本包 72 个可调字段里与音色相关的 target 覆盖齐。
- **T02**：补 `自定义动态` 起点、上限处的反向对照（已在 12 dB 还要求更亮）、以及「一句两个独立目的」的四动作上限样本；每条新种子先登记再写正文。
- 两包都要等审校者对本批 25 条出结论后再放量，避免把口径问题复制 4 倍。
