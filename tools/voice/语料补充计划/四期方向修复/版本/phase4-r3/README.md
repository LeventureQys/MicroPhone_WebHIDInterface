# 小唐四期 r3：指令方向修复版

从 `phase4-r2/c5cae8dc7bfa901a` 派生。训练 144,000 条、开发 3,600 条、
独立盲测 1,800 条。旧 120,000 条逐行审计，去向见 `audit/migration.jsonl`。

## 新克隆先还原大文件

sft/train.jsonl、
eview/train.jsonl、udit/expected.jsonl 三份超过 100 MB，仓库按本仓约定只存 gzip 分片
（*.parts/part-NNN.jsonl.gz + parts.json 逐片清单）。重跑验证前先还原：

`
& .\tools\voice\.venv-train\Scripts\python.exe 
  .\tools\voice\语料补充计划\四期方向修复\工具\打包.py --unpack 
  .\tools\voice\语料补充计划\四期方向修复\版本\phase4-r3
`

还原会逐片校验 sha256，并核对整文件哈希与 parts.json 一致。

## 一条命令重跑验证

从仓库根目录运行（退出码 0 通过，1 有未通过项，2 输入哈希不符）：

```
& .\tools\voice\.venv-train\Scripts\python.exe .\tools\voice\语料补充计划\四期方向修复\工具\复验.py .\tools\voice\语料补充计划\四期方向修复\版本\phase4-r3
```

生成（会先写同卷临时目录，全部校验通过才按 manifest 哈希发布）：

```
& .\tools\voice\.venv-train\Scripts\python.exe `
  .\tools\voice\语料补充计划\四期方向修复\工具\生成.py
```

长度复核（Qwen3 分词器、3,072 上限、EOS）：

```
& .\tools\voice\.venv-train\Scripts\python.exe `
  .\tools\voice\语料补充计划\四期方向修复\工具\长度复核.py `
  .\tools\voice\语料补充计划\四期方向修复\版本\phase4-r3
```

## 文件

| 文件 | 用途 |
|---|---|
| `sft/train.jsonl` / `sft/holdout.jsonl` | 训练器用的五字段投影 |
| `dev/cases.jsonl` | 开发审校记录（原话、预期、实测差分） |
| `sealed/test.jsonl` / `sealed/review.jsonl` | 独立盲测输入与审校记录（作者非独立，见清单 knownGaps） |
| `regression/known.jsonl` | 已知回归题：51 条主评测 + 10 条强档 + 现场原话 |
| `audit/migration.jsonl` | 旧行逐行去向 |
| `audit/coverage.json` | 分区 × 家族的交叉表（含零格） |
| `audit/expected.jsonl` / `audit/replay.jsonl` | 独立预期与执行器实测写请求 |
| `audit/leakage.json` / `audit/mutations.json` / `audit/review.json` | 跨区泄漏、评分器反例、抽审名单 |
| `audit/route-defects.jsonl` | 交给产品侧的规则/执行器缺陷 |

训练就绪与发布就绪分两个字段：`trainingReady=True`、`publishReady=False`。
未通过项写在 `manifest.json` 的 `automatedFailures`。
