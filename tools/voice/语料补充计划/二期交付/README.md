# 二期交付目录

按[《小唐二期数据补全执行任务书》](../小唐二期数据补全执行任务书.md)交付。
一期产物全部只读；本目录只新增文件，不改一期任何一行。

先看 [`验收报告.md`](验收报告.md)——所有数字与命令都在那里。本文件只是导航。

## 目录

| 目录 | 内容 | 谁该看 |
|---|---|---|
| `snapshot/` | 冻结快照：提交、未提交改动、契约与数据链路 37 个文件的 SHA-256、活动模型与适配器、旧三档哈希 | 复现前先核这一份 |
| `audit/` | 一期统计复现（`baseline.*`）、三条断点实测（`breakpoints.*`）、12 条契约缺口（`contract-gaps.md`）、7,200 行独立复核（`validation.json`）、12 万条旧 ID 的主处置（`migration.jsonl`）、试标索引摘要（`trial.json`） | 想知道"结论从哪来"的人 |
| `research/` | `sources.jsonl`（89 条来源，带逐字引文与 dedup_key）、`voice-styles.jsonl`（26 张词卡，含六类口令种子）、`summary.json`、`_raw/`（三路检索的原始记录与检索笔记） | 想知道"这个词凭什么这么标"的人 |
| `sft/` | `train.jsonl` 6,000 / `holdout.jsonl` 600 / `sealed/test.jsonl` 600，行格式 `{id,text,state,plan,family}` | 训练器 |
| `review/`、`sealed/review/` | 按 ID 旁存的审校记录，**不塞进模型答案** | 审校者 |
| `quarantine/` | 12 条有证据但**不该进训练集**的写法，逐条写明缺口编号 | 决定"要不要改契约"的人 |
| `config/` | 确定性采样索引（含旧库回放 12,000）、候选提示、四格对照设计、试标索引 | 训练与评测 |
| `manifest.json` | 行数、SHA-256、配额、分布、去重、缺口 | 机器可读的总账 |
| `tools/` | 全部脚本：`audit_baseline.py`、`repro_breakpoints.py`、`freeze_snapshot.py`、`build.mjs`、`validate.mjs`、`research.mjs`、`trial.mjs`、`gen/*`、`lib/*`、`fixtures/*` | 重跑的人 |

## 三条命令就能重跑

```powershell
$node = '<DSH 运行时 node.exe>'   # 见 AGENTS.md §Toolchain
$import = @('--disable-warning=ExperimentalWarning','--disable-warning=MODULE_TYPELESS_PACKAGE_JSON','--import','./tools/voice/register-loader.mjs')

# 出库（确定性：同种子同哈希）
& $node @import "tools/voice/语料补充计划/二期交付/tools/build.mjs"
# 独立复核（只读已写出的文件）
& $node @import "tools/voice/语料补充计划/二期交付/tools/validate.mjs"
# 一期统计 / 断点 / 快照
python "tools/voice/语料补充计划/二期交付/tools/audit_baseline.py"
python "tools/voice/语料补充计划/二期交付/tools/repro_breakpoints.py"
# 12 万条旧 ID 的主处置
python "tools/voice/语料补充计划/二期交付/tools/migration.py"
```

## 三条最容易踩的口径

1. **统计必须按 `sft/train.jsonl` 的最终 ID 过滤**。`review/train/` 多出 672 个 ID，不过滤每项都会算大。
2. **差分与写入值是两列**。`review.actual_diff` 是相对起点的变化量，`planToCommand.writes` 是绝对值；
   任务书 §1 写的"工程量依次为 2、3200、0.9、1.5"是绝对值，写成 `expect.delta` 就会得到 2/2950/0.2/1.5。
3. **跨分区只按原话判重，分区内按 (原话, 初态) 判重**。A8 故意让同一句配 4 种初态，
   这是有效样本；但同一句跨到测试集就是泄漏，生成期就会拒绝。

## 已知不做的三件事

模型直测、真机回读、听感 A/B —— 见 `验收报告.md` §9。这三项没有证据就写"待验证"，
不写通过率。
