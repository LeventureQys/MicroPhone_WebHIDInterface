# 三期交付目录

按[《小唐三期执行任务书》](../小唐三期任务书-从自然口令到多模块调音与LoRA.md)交付。
一期、二期产物只读；三期只新增文件。

先看 [`验收报告.md`](验收报告.md)。本文件只是导航 + 一条恢复命令。

## 目录

| 目录 | 内容 |
|---|---|
| `audit/` | 基线冻结、五句演示四层取证、词表方向核验、两份数据审计（C 咨询 126 条 / B5 方向 400 条）、二期 6,000 条逐 ID 处置、开发集三层运行结果 |
| `sft/` | `train.jsonl` 3,600 / `holdout.jsonl` 240 |
| `sealed/` | `test.jsonl` 229（D-exact 缺 11） |
| `review/`、`sealed/review/` | 按 ID 旁存的审校记录（含三期重算的 `actual_diff` / `after`） |
| `quarantine/` | 78 条隔离（B5 方向错标 76、数值不接地 2） |
| `config/` | 采样索引、240 开发题面 |
| `runs/` | 模型服务日志、M2 试训日志（含阻塞诊断） |
| `data-gate.json`、`manifest.json` | 开训门槛与总账 |
| `tools/` | 全部脚本（见下） |

## 脚本一览

| 脚本 | 作用 |
|---|---|
| `freeze3.py` | 冻结工作区 + v1.0.5 发布包 + 父适配器哈希 |
| `patch_lexicon.py` | **核验**词表方向语义（修正已进 `contract/kb.ts`，不手改生成物） |
| `harness.py` | 四层评测夹具（模型直测 / 规则 / 产品路由 / 执行） |
| `eval-plan.mjs` | 执行层批量求值，给出写入集与 72 项写前写后 |
| `curve-check.mjs` | 用仓库 `eq/curve.ts` 算目标点与保护点的频响差 |
| `report_demo5.py` | 五句演示报告 |
| `build3.mjs` | 清洗二期 → 重建三期入训文件 |
| `migration3.py` | 二期 6,000 条逐 ID 处置（与 build3 独立实现，互相核对） |
| `data_gate.py` | 开训门槛校验 |
| `prepare_runs.py` | 写 pilot/formal 的配置与数据 |
| `lib3.mjs` | 三期路径与工具 |`r`n| `score.py` | 开发集打分（严格一致 / 满足约束，模型与整链路分开） |`r`n| `ten_failures.py` | 十个失败例分析 |`r`n| `point_manifest.py` | 把候选权重接到发布清单（可逆，`--apply` / `--restore`） |
| `package-smoke.mjs` | 包内 48 条冒烟 + 72 项写入白名单/回读校验 |
| `make_package_smoke.py` | 生成那 48 条（五句演示 + 规则路径题，期望值取工作区同契约实测） |
| `finish_m3.ps1` | M3 收尾驱动：`-Step status/quantize/serve/demos/dev/score/package/smoke/all` |
| `gen/sealed-extra.mjs` | 封存集补足的 11 条精确编辑题 |
| `data_audit.py` | 逐条实测 §五 的分布要求（原来是估计值） |
| `annotate_pairs.py` | 给开发／封存集补成对反事实标注（`counterpart_id` / `counterfactual`） |
| `gen/b-symptom.mjs` + `build-b-symptom.mjs` | B 包症状驱动样本 480 条（已生成、**未并入 M3** 语料） |
| `prompts/candidate/system.zh.v3cand.txt` | 候选提示词（四处判据 + say 压字数），生产文件零改动；用 `MICSTUDIO_SYSTEM_PROMPT` 切换 |`r`n| `gen/contrast.mjs` | 定点边界对比样本（v2：角色词可调/不可调、盖字方向；只追加不挤占配额） |

## 一条恢复命令（训练被显存卡住时）

诊断结论：本机 12,282 MiB 显存，训练进程占到 11,7xx–11,9xx MiB，GPU 功耗只有 **56 W**
（满血 220 W）却显示 100% 利用率——典型的 WDDM 向共享系统内存溢出。上一轮 tone-repair
同配置只用到 9,026.9 MiB、5.75 s/步；本轮 bf16 与 4bit 两种基座加载都是 >50 s/步。

```powershell
# 1) 确认显存真的空出来（应 < 1 GB）
nvidia-smi --query-gpu=memory.used,power.draw --format=csv

# 2) 重跑试训（480 条，120 步；maxLen 3072 已按实测 2,812 定，0 截断）
$env:PYTHONUTF8='1'; $env:HF_HUB_OFFLINE='1'
$env:NODE_EXE = '<DSH 运行时 node.exe>'
$env:PATH = "$(Split-Path -Parent $env:NODE_EXE);$env:PATH"
.\tools\voice\.venv-train\Scripts\python.exe -u tools/voice/train/qlora.py `
  --config tools/voice/train/out/m001-semantic-tuning-v3/pilot/config.json
```

若仍然 >50 s/步，按顺序试：①先跑 `--max-steps 20` 确认单位步时；②把 `runtime.dtype`
设成 `4bit`（`pilot-4bit/config.json` 已备好，显存省 2.3 GB）；③换显存更大的机器。
**不要**为了省显存把 `state` 截短——训练与推理必须给模型同一份状态表示。

训练完成后：

```powershell
.\tools\voice\venv 无关，用系统 powershell：
powershell -NoProfile -ExecutionPolicy Bypass -File tools/voice/train/merge_and_quantize.ps1 `
  -Config tools/voice/train/out/m001-semantic-tuning-v3/formal/config.json `
  -Lora tools/voice/train/out/m001-semantic-tuning-v3/formal/adapter `
  -Merged tools/voice/train/out/m001-semantic-tuning-v3/formal/merged `
  -OutGguf tools/voice/train/out/m001-semantic-tuning-v3/formal/Qwen3-1.7B-m001-semantic-v3-Q4_K_M.gguf `
  -SkipManifest
```

## 当前状态（2026-12-03）

| 项 | 状态 |
|---|---|
| 基线冻结 | ✅ 工作区提交 + v1.0.5 包 + 父适配器，逐个 SHA-256 |
| 五句演示 | ✅ 规则+路由+执行 **5/5**；模型层 M1 1/5 → M2 2/5 → **M3 3/5** |
| 契约 | ✅ `tsc` 干净、voice 单测 **258** 条、`test_parser.py` 56 条、`emit --check` 4 个生成物一致 |
| 数据 | ✅ 3,632 入训 / 240 开发 / 240 封存；`data-gate.json` = **open**、0 失败；§五 分布 **6/7** 达标 |
| M2 试训 | ✅ 480 条 / 120 步 / train_loss 0.3287 / eval_loss 0.1417 / GGUF `9d59cf45…` |
| M3 正式 | ✅ 3,632 条 / 908 步 / 9,656 s / train_loss 0.1216 / eval_loss 0.0155 / GGUF **`2d8065e7…`** |
| 效果 | ✅ 开发集模型直测满足率 70.8% → **87.1%**、严格一致 53.8% → **74.6%**；**封存集 90.4%** |
| 候选包 | ✅ `release-candidate-m3/…zip`（1,456,467,788 B，`d91ef5b0…`），包内 48 条冒烟 **48/48** |

**明确没做**：候选提示词没有跑对照（无指标）；B 包症状型补足批次 480 条已生成但**未并入**训练；
开发/封存是"二期同族不同文本"，不是独立命题；没有真实听感 A/B。详见 `验收报告.md` §6.14。
## 三条最容易踩的口径

1. **词表不能手改**。`lexicons/zh.json` 是 `contract/kb.ts` 的生成物；手改后 `emit --check` 立刻报 diff，
   下次 emit 还会覆盖。方向修正一律改 `kb.ts` 再 emit。
2. **`initialAdapter` 必须是本轮起点**。v1.0.5 包内 manifest 记的是 `m001-corpus-20261202/adapter`，
   照抄会从 tone-repair 的上一级重训。本轮指向 `m001-tone-repair-v1/adapter`。
3. **四动作答案需要 94–96 token，而推理默认预算是 96**。实测 p50=94、max=96，余量为零。
   推理预算必须上调（96→128），否则长答案会被截断。
