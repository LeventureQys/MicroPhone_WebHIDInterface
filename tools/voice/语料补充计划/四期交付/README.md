# 四期交付目录

**2026-12-04 修订**　下一轮 LoRA 的候选数据、执行复验和开训条件见[四期修订说明](../四期修订/README.md)。本目录下的清单及复跑命令对应原始交付 v1，供逐 ID 追溯。

按[《小唐四期数据补充执行任务书》](../小唐四期数据补充执行任务书.md)交付。**语言由词库与组句器生成，数值与动作由项目执行器现算**——每一行的差分都来自 `tools/voice/contract/canonicalize.ts#planToCommand`，没有任何手写数值进入答案。

## 成品

| 路径 | 内容 | 行数 |
|---|---|---:|
| `sft/train.jsonl` | 训练集，`{id,text,state,plan,family}`；96,000 新写 + 24,000 旧库复核复用 | 120,000 |
| `sft/holdout.jsonl` | 开发投影（与现有训练器兼容，与 `dev/cases.jsonl` 同 ID） | 2,400 |
| `dev/cases.jsonl` | 开发审校行（含 `expect`/`forbid`/`evidence`/`rationale`/`pair_id`） | 2,400 |
| `sealed/test.jsonl` | 封存盲测投影 | 3,600 |
| `manifest.json` | 行数、SHA-256、逐包数量、种子、初态分布、复跑命令 | — |
| `audit/data-gate.json` | 30 格配额、子配额、反事实对、泄漏、多样性闸门 | — |
| `验收报告.md` | 人读版结论与取证 | — |

## 中间件（可复现、可断点续跑）

| 目录 | 作用 |
|---|---|
| `工具/词库/<包>.json` | 语言零件：场景、时机、原因、症状、保护、播报、追问、理由（A–F 各一份） |
| `cells/<包>-<分区>/<分片>.jsonl` | 单元：一条明确意图 + 初态 + 保护项 + 场景 + 子配额桶（代码生成） |
| `seeds/<包>-<分区>/<分片>.jsonl` | 组句产物：每单元 4 条口令 + 播报 + 追问 + 理由 |
| `shards/<包>-<分区>/<分片>.jsonl` | 展开后的完整标注行（含 `expect`/`delta`/`symptom_only`/`preserve_detected`） |
| `shards/reuse/<包>.jsonl` | 旧库复用行（带 `old_id` 与原 family） |
| `review/train`、`review/dev`、`sealed/review` | 按 ID 可回查的审校分片 |
| `review/抽检.jsonl`、`review/抽检报告.json` | 每分片 50 行的机器复核记录（13,050 行） |
| `review/人工抽检-样本.jsonl` | 独立审校用的分层样本（162 行，按「包×桶×分区」抽样） |
| `review/人工审校-ABC.*`、`review/人工审校-DEF.*` | 两轮独立审校的逐行结论与汇总 |
| `review/修正复核.*` | 对首轮 7 类系统性问题的再版回归复核 |
| `清单/工单.json` | 分片状态（断点续跑用） |
| `清单/种子记录.json` | 组句统计：单元数、口令数、不同文本数、拒收 |
| `audit/migration.jsonl` | 旧 12 万训练库逐行处置（保留/复用/去重/隔离 + 理由 + 新 ID） |
| `audit/quarantine.jsonl` | 隔离行 + 已知 232 条（M3）与 M4 的 13 条的逐 ID 裁定 |
| `research/style-cards.jsonl` | 音色词卡：来源、证据等级、可能意图、追问、能做/做不到 |

## 复跑

在仓库根目录执行（Windows，DSH 运行时 node 绝对路径见 AGENTS.md）：

```powershell
$node = 'C:\Users\a5935\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe'
$R = '--disable-warning=ExperimentalWarning --disable-warning=MODULE_TYPELESS_PACKAGE_JSON --import ./tools/voice/register-loader.mjs'
$T = 'tools/voice/语料补充计划/四期交付/工具'

# 1) 校验词库（写作口径与条数）
& $node --disable-warning=ExperimentalWarning "$T/校验词库.mjs"

# 2) 单元 → 种子 → 标注行 → 迁移 → 导出（全流程，约 12 分钟）
& $node $R.Split(' ') "$T/规划.mjs"
& $node $R.Split(' ') "$T/生成种子.mjs"
& $node $R.Split(' ') "$T/展开.mjs"
& $node $R.Split(' ') "$T/迁移.mjs"
& $node $R.Split(' ') "$T/导出.mjs"

# 3) 三道独立复核
& $node $R.Split(' ') "$T/抽检.mjs"            # 每分片 50 行，13,050 行重算比对
& $node $R.Split(' ') "$T/统计.mjs" --samples=20
python "$T/校验.py"                            # schema + validate_plan + 配额/去重/泄漏
```

只用重跑某一段时加 `--packages=A,B --split=train`；`规划.mjs` 会合并工单，不会把已完成进度冲掉。

## 三个口径要知道

1. **同分区允许同文多行**：任务书 §六 要求反事实对留在同一分区，所以「同句换初态」的两行文本完全相同、只有 `state` 不同。`校验.py` 对同文同状态判错、同文不同状态计入合法对（本期 5,012 行）。
2. **`symptom_only` 是从文本算的**：不含模块名、字段名、方向指令、阿拉伯数字才算「只描述症状」，不采信单元上的标记。
3. **复用行的 `family` 加 `复用-` 前缀**：原 family 保留在 `shards/reuse/<包>.jsonl` 的 `old_family` 字段，便于回溯。
