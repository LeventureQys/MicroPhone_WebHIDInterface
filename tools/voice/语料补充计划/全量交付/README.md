# 全量交付目录

按[一次性全量执行任务书](../一次性全量执行任务书.md)交付。所有数值与动作由代码从 V0.4 参数表、`registers.ts` 与动作契约生成，语言由分批写手按「单元」撰写；每一行的差分都用项目执行器 `contract/canonicalize.ts#planToCommand` 现算。

## 成品

| 路径 | 内容 | 行数 |
|---|---|---:|
| `knowledge/registers.jsonl` | 194 个地址逐项索引（区段/类型/权限/范围/步进/单位/默认/标定/工作表行/关联卡） | 194 |
| `knowledge/cards.jsonl` | 72 张参数卡 + 68 张地址/共享卡 + 44 张能力卡 | 184 |
| `knowledge/capabilities.jsonl` | 13 听感目标 / 9 开关 / 5 场景 / 5 音色 / 12 配方 | 44 |
| `sft/train.jsonl` | 训练集，`{id,text,state,plan,family}` | 120,000 |
| `sft/holdout.jsonl` | 开发验证 | 2,400 |
| `sealed/test.jsonl` | 封存测试 | 3,600 |
| `review/train/`、`review/dev/` | 训练与开发的审校分片（含 expect/forbid/evidence/rationale/seed_id） | 按 ID 回查 |
| `sealed/review/` | 封存测试的审校分片 | 3,600 |
| `manifest.json` | 行数、SHA-256、版本、30 格缺口、覆盖率、重复与泄漏 | — |
| `验收报告.md` | 人读版验收结论与取证 | — |

## 中间件（可复现）

| 目录 | 作用 |
|---|---|
| `cells/<包>-<分区>/<分片>.jsonl` | 单元：一条明确意图 + 起点 + 保护项 + 场景 + 限制条件（代码生成） |
| `seeds/<包>-<分区>/<分片>.jsonl` | 写手产物：每单元 4 条口令 + 播报 + 标注理由 |
| `shards/<包>-<分区>/<分片>.jsonl` | 展开后的完整标注行 |
| `清单/工单.json` | 分片状态、行数、问题记录（断点续跑用） |
| `清单/校验记录/` | 结构校验、展开复核、规则对照的实跑日志 |

## 复核命令

在仓库根目录执行：

```powershell
$node = '<DSH 运行时 node.exe>'

# 1) 结构与白名单：126,000 行逐行过 schema + validate_plan，并核对 ID/分区/泄漏/清单
python "tools/voice/语料补充计划/全量交付/工具/校验.py"

# 2) 物理效果：每个分片行重新用执行器展开，逐条比对 expect
& $node --disable-warning=ExperimentalWarning --disable-warning=MODULE_TYPELESS_PACKAGE_JSON `
    --import ./tools/voice/register-loader.mjs "tools/voice/语料补充计划/全量交付/工具/复核全量.mjs"

# 3) 规则层对照（写问题清单用）
python "tools/voice/语料补充计划/全量交付/工具/规则对照.py" --limit 5000
```

## 断点续跑

`清单/工单.json` 记录每个分片是否已完成。缺量时：

```powershell
# 生成补量单元（自动用 9xx 分片号与独立 ID 前缀，不会撞已写分片）
& $node … "…/工具/plan.mjs" --topup=T01:541,T09:357
# 让写手补写 seeds/ 下新出现分片，然后
& $node … "…/工具/expand.mjs"
& $node … "…/工具/导出.mjs"
```

## 已知口径问题

见 [`清单/问题清单-规则反向.md`](清单/问题清单-规则反向.md)：规则层与金标在 5,000 条抽样上只有 47.8% 同向，其中 1,086 条是同目标反方向（抱怨词被当成方向词、保护短语被当成动作）。这批语料正是补这些反向，不能反过来当规则层回归集用。
