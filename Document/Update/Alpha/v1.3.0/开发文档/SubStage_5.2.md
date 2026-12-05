# SubStage 5.2 — QLoRA 微调与量化

> **所属 Stage**：Stage 5（蒸馏与评测）
> **所属阶段**：阶段三（开发）
> **依赖前置**：SubStage 5.1（`data/train.jsonl` / `holdout.jsonl`）、1.1（资产清单与下载脚本）、4.3（`pipeline.py --no-llm` 用作快速回归）
> **并行状态**：串行（吃 GPU，且要等数据）；SubStage 5.3 依赖本 SubStage
> **任务书版本**：v2（2026-11-24）
> **契约来源**：设计文档 §2.4（训练环境隔离）、§4.2、R-13（微调进主线）、R-16（三档取优）、§6 风险（过拟合/超预算/合并失败）

---

## 1. 背景与目标

用 5 000 条由知识本体标注的语料，对 Qwen3-1.7B 做 **QLoRA** 微调，合并成 f16 后重新量化为 Q4_K_M，产出**学生模型 GGUF**，供推理侧（严格 CPU）使用。

**不在本 SubStage 决定"是否用它"**——三档对比在 5.3（R-16）。本 SubStage 的成败只看：能不能训出来、合得上、加载得了、指标不崩。

**硬件与预算**：RTX 4070 SUPER 12 GB。1.7B 的 QLoRA 显存约 4–6 GB，余量充足。单 epoch（4 500 条、max_len 512）预估 **15–40 分钟**；先跑 1 epoch 看曲线，再决定是否加到 3 epoch。

---

## 2. 当前代码状态

| 位置 | 现状 |
|---|---|
| `tools/voice/data/train.jsonl`、`holdout.jsonl`、`manifest.json` | 5.1 交付（入库） |
| `tools/voice/.venv` | 推理侧 venv（`sherpa-onnx`/`numpy`/`sounddevice`），**不得装入训练依赖** |
| `tools/voice/models/base-hf/` | **不存在**。QLoRA 需要 HF 格式权重（safetensors），GGUF 不能直接训 |
| `tools/voice/models/llama/llama-quantize.exe` | 1.1 解包自带（同 zip 内） |

**新增资产（本 SubStage 负责下载，仍走 `fetch-models.mjs` 的清单）**：
- `models/base-hf/Qwen3-1.7B/`（`config.json` / `tokenizer*` / `*.safetensors`，约 **3.4 GB**，来源 `hf-mirror.com/Qwen/Qwen3-1.7B`）；
- 训练依赖装进 **`tools/voice/.venv-train`**（独立 venv）。

---

## 3. 本 SubStage 产出文件

| 文件 | 责任 |
|---|---|
| `tools/voice/manifest.json`（追加） | 新增 `base-hf`（HF 权重）与 `llama-quantize` 条目 |
| `tools/voice/train/requirements-train.txt` | `torch`（cu121 或 cu124）、`transformers`、`peft`、`trl`、`datasets`、`accelerate`、`bitsandbytes` |
| `tools/voice/train/qlora.py` | 训练脚本（可 `--smoke` 只跑 20 步） |
| `tools/voice/train/merge_and_quantize.ps1` | 合并 + 转 GGUF + 量化三步（UTF-8 带 BOM） |
| `tools/voice/train/config.json` | LoRA 超参（r/alpha/lr/epochs/max_len） |
| `tools/voice/models/student/Qwen3-1.7B-ft-Q4_K_M.gguf` | 产物（**不入库**） |
| `tools/voice/data/manifest.json`（追加） | 学生模型文件名 + sha256 + 超参 |
| `tools/voice/test/test_student.mjs` | 加载与冒烟测试 |

---

## 4. 契约

### 4.1 训练配置（`train/config.json`，字段固定）

```json
{
  "v": 1,
  "base": "tools/voice/models/base-hf/Qwen3-1.7B",
  "data": "tools/voice/data/train.jsonl",
  "out": "tools/voice/train/out/qwen3-1.7b-lora",
  "lora": { "r": 16, "alpha": 32, "dropout": 0.05, "target_modules": ["q_proj","k_proj","v_proj","o_proj","gate_proj","up_proj","down_proj"] },
  "train": { "epochs": 3, "batchSize": 4, "gradAccum": 4, "lr": 0.0002, "maxLen": 512, "warmupRatio": 0.03, "seed": 20261124 },
  "quant": { "bits": 4, "type": "Q4_K_M" }
}
```

**对话格式（训练样本的构造，逐字固定）**：

- `messages[0]` = system：与推理侧 **完全同一份** `prompts/system.zh.txt`（保证训练与推理同分布）；
- `messages[1]` = user：`当前：…`（当前参数快照，训练时用 `holdout`/随机状态填）+ 换行 + 句子 `text`；
- `messages[2]` = assistant：`plan` 的**紧凑 JSON**（与推理侧输出格式一致，字段顺序固定为 `v,status,ops,say,confidence`）；
- **只对 assistant 段算 loss**（`labels` 里 prompt 段置 −100）。

### 4.2 `qlora.py` 命令行

```
python tools/voice/train/qlora.py [--config train/config.json] [--smoke] [--max-steps N] [--resume]
```

- `--smoke`：只跑 20 步，打印首个与末个 loss，用于验证环境（不落盘适配器）；
- 正式跑：落盘 `out/qwen3-1.7b-lora/`（`adapter_model.safetensors` + `adapter_config.json`）+ `trainer_state.json`（loss 曲线）；
- 必须 `gradient_checkpointing=True`、`bf16=True`（Ada 支持 bf16）、`optim="paged_adamw_8bit"`；
- 结束时打印：`train_loss=<x> eval_loss=<y>`（在 `holdout` 的前 100 条上算 eval）；
- 显存不足时**降 batchSize 到 2、gradAccum 到 8**（写在报告里，不要改 lr）。

### 4.3 `merge_and_quantize.ps1` 三步

```powershell
# 1) 合并 LoRA 到 f16 HF 权重
python tools/voice/train/merge.py --base models/base-hf/Qwen3-1.7B --lora train/out/qwen3-1.7b-lora --out train/out/merged
# 2) 转 GGUF（用 llama.cpp 官方 convert 脚本，需 Python + torch，装 .venv-train）
python <llama.cpp>/convert_hf_to_gguf.py train/out/merged --outfile train/out/merged-f16.gguf --outtype f16
# 3) 量化
models/llama/llama-quantize.exe train/out/merged-f16.gguf models/student/Qwen3-1.7B-ft-Q4_K_M.gguf Q4_K_M
```

- `convert_hf_to_gguf.py` 从 llama.cpp 仓库取（**只取这一个脚本**，放 `tools/voice/train/vendor/`，不改内容，附 commit 号）；
- 三步任一失败 → 脚本 `exit 1`，**不产出半成品**（先写临时文件再原子改名）；
- 完成后把 `sha256` 与文件名写进 `data/manifest.json` 的 `student` 字段。

### 4.4 `test_student.mjs`

```
node tools/voice/test/test_student.mjs [--gguf models/student/Qwen3-1.7B-ft-Q4_K_M.gguf]
```

必须做四件事：①起一次 `llama-server` 加载学生模型（独立端口 8769，避免与教师/基线争用）；②发 10 条 `holdout` 的 `text`，断言 **10/10 schema 合法**；③打印每条耗时；④关闭服务并释放端口。

---

## 5. 行为与错误处理

| 情况 | 行为 |
|---|---|
| `.venv-train` 缺失 | `qlora.py` 打中文提示"先跑 `voice trainenv`"并退出码 1 |
| 无 GPU / CUDA 不可用 | 退出码 6，提示"本 SubStage 需要 GPU"；**不**自动退回 CPU 训练（会跑 20+ 小时） |
| 显存 OOM | 打提示并自动重试一次（batch 2 / accum 8）；再失败退出码 7 |
| 训练 loss 为 NaN | 立即停止，退出码 8，打印前 20 步 loss（多半 lr 太大或数据里有空样本） |
| 合并后 GGUF 超过 4.5 GB | `warn`（说明量化失败或用了 f16 直接交付） |
| 学生模型加载失败 | `test_student.mjs` 退出码 9，打印 llama-server 的 stderr 前 30 行 |
| 学生模型 10 条里 < 10 条合法 | 退出码 10（视为 5.2 未完成，先查训练格式再重训） |

---

## 6. 测试要求

**单元测试**（`node --test tools/voice/test/test_student.mjs` 的离线部分 + `python -m unittest` 训练侧的小单测）：

1. 数据格式转换：给定一行 `train.jsonl`，构造出的 `messages` 三段内容与 §4.1 逐字一致；`labels` 的 prompt 段全为 −100；
2. `config.json` 校验：字段齐全、`r/alpha/lr/epochs` 在合理区间（r ≤ 64、lr ≤ 5e-4）；
3. `.venv-train` 存在性检查给出正确退出码；
4. `merge_and_quantize.ps1` 在缺少适配器目录时退出码 1 且不留半成品文件；
5. `test_student.mjs` 在 GGUF 路径不存在时退出码 9。

**启动测试**（真跑，必须留证据）：

```powershell
.\voice.cmd trainenv                                  # 建 .venv-train 并装依赖
python tools\voice\train\qlora.py --smoke             # 20 步，看 loss 下降
python tools\voice\train\qlora.py --max-steps 200     # 200 步消融，记录 tokens/s
python tools\voice\train\qlora.py                     # 正式 3 epoch（可后台）
powershell -NoProfile -ExecutionPolicy Bypass -File tools\voice\train\merge_and_quantize.ps1
node tools\voice\test\test_student.mjs
```

---

## 7. 可观察验收标准

| # | 步骤 | 期望 |
|---|---|---|
| 7.1 | `--smoke` | 末步 loss < 首步 loss；无 NaN |
| 7.2 | 正式训练 | 完成 3 epoch 不 OOM；`trainer_state.json` 有完整 loss 曲线 |
| 7.3 | 合并 + 量化 | 产出 `Qwen3-1.7B-ft-Q4_K_M.gguf`，体积在 1.0–1.4 GB |
| 7.4 | `test_student.mjs` | 10/10 schema 合法；单条 P50 延迟 ≤ 2.5 s |
| 7.5 | `manifest.json` | 有 `student` 字段（文件名 + sha256 + 超参） |
| 7.6 | 隔离性 | `tools/voice/.venv` 里 `pip list` **不含** torch/transformers（训练依赖只在 `.venv-train`） |

---

## 8. 禁止事项

- 不得把训练依赖装进 `tools/voice/.venv`；
- 不得修改 `prompts/system.zh.txt`（训练与推理必须同一份；要改就回 3.3 改完重跑本 SubStage）；
- 不得修改 `data/*.jsonl`（5.1 的产物）；
- 不得在推理侧使用 GPU（`test_student.mjs` 的 `llama-server` 不传 `-ngl`）；
- 不得跳过 `--smoke` 直接长跑；
- 不得提交 `.venv-train`、`train/out/`、`models/**` 到 git；
- 不得在代码或提交信息里使用 emoji。

---

## 9. 完成报告要求

给出：①`--smoke` 的首末 loss；②200 步消融的 tokens/s 与显存占用峰值；③正式训练的 epoch/loss 曲线数据（每 50 步一点）；④量化前后文件体积与 sha256；⑤`test_student.mjs` 的 10 条结果与延迟；⑥训练总耗时；⑦`pip list` 隔离性证据；⑧与本文不一致处（尤其 bitsandbytes 在 Windows 的版本敏感性）；⑨未解决问题。

## 10. 声音风格先验语料（2026-11-30）

`tools/voice/data/style-priors.zh.jsonl` 新增 **110 组、552 条**人工编写的中文口语。其中 457 条给出动作，35 条追问，60 条解释、拒绝或保留当前设置。每行包含语义组 ID、标注理由、共用的 VoicePlan 和一组口语说法。训练端复用侧车的文本规范化，展开为 `text + plan`。标注理由用于审阅，动作、追问和简短反馈进入 LoRA 的监督目标。

| 用户想听见的变化 | 训练标签如何处理 |
|---|---|
| 「声音调性感一点」 | 默认轻微增加暖度。补充「性感是要清亮的感觉」与「性感一点，耳语尾巴也别被切掉」，分别学习明确目标覆盖默认含义、以及独立的多意图 |
| 「调明亮一点」「字头不够清楚」 | 分别调明亮度与清晰度。说「切到明亮音色」时选择内置音色预设 |
| 「只有丝声很扎」「整句话有金属硬边」 | 分别调低齿音与整体毛刺。用户只提一个问题时给一个动作 |
| 「每句话都太响」「轻声和重读差太多」「只有大笑突然冲顶」 | 分别处理整体响度、压缩强度和峰值保护 |
| 「讲话时一直能听见风扇」「小声说话时尾字被切掉」 | 分别提高环境降噪和放松噪声门。保留已有的轻声细节 |
| 「第 5 段作用范围窄一点」「第 3 段频点往左挪」 | 分别提高该段 Q、降低该段中心频率。力度用词和频段归属由原话明确 |
| 「高级一点」「升一个八度」「还原已经削顶的录音」 | 分别追问具体听感，说明实时变调超出能力，或提示降低输入后重录 |

「性感」的默认轻暖是本产品的标注约定，具体听感和设备寄存器仍由现有规则表决定。通用录音原理用于区分宽频音色、动态、齿音和环境问题，例如房间反射和气流直吹各有相应的拾音处理办法。 [iZotope 人声处理链](https://izotope.com/community/blog/crafting-a-basic-vocal-chain) · [Shure 人声拾音指南](https://content-files.shure.com/Pubs/introduction-to-home-recording-and-podcasting/homerecording-podcasting.pdf)

从仓库根运行。训练数据预检可用普通 Python，试训使用训练环境。

```powershell
python tools\voice\train\qlora.py --style-priors --check-data
.\tools\voice\.venv-train\Scripts\python.exe tools\voice\train\qlora.py --style-priors --smoke
.\tools\voice\.venv-train\Scripts\python.exe tools\voice\train\qlora.py --style-priors
```

开启 `--style-priors` 后，4,549 条原训练样本与 552 条新增语料混合，合计 **5,101 条**。预检校验 VoicePlan、目标枚举及规范化后的句子重合，保护原 501 条留出样本与现有口语挑战集。该实验的 LoRA 适配器写到 `tools/voice/train/out/qwen3-1.7b-lora-style-priors`，训练指标记录语料条数与 SHA256。已有模型可用于比较风格理解、幅度和拒绝率。

用本机 Qwen3 分词器构造了全部 5,101 条混合训练样本，2,048 token 的训练窗口内截断 0 条。新增样本的最长答案为 88 token，含结束标记。用当前设备规则验证 91 组动作均可映射为有效写入，19 组追问或拒绝均无写入。本轮产物是通过预检的训练语料，权重学习效果留待后续训练及独立风格盲测。

## 11. 风格先验试训和输出盲测（2026-11-30）

在现有学生适配器上额外训练一轮。从 110 个新增语义组逐组抽取两条，共 220 条，再混入 80 条原语料。批量为 1，梯度累积为 4，共 75 步。基线与试训模型使用同一套 BF16 合并和 Q4_K_M 量化口径。模型、试训适配器、样本 ID 与验证脚本在 `artifacts/voice/style-output-20261130/`。

固定 36 条新口语作为盲测，含 24 条调参、6 条澄清、6 条范围外请求。逐条检查规范化后的句子与训练集及旧留出集的重合。另设 3 条已有说法作回归抽查，单独计分。两版都在本机 CPU 上使用纯 system 提示词、JSON Schema 约束解码和 96 token 上限。对每条分别记录模型原始输出、本地校验后的 VoicePlan、上位机规则路由及执行器的干跑结果。每条开始前恢复同一设备状态。

“完全匹配”要求状态、动作集合、方向和力度全对。澄清和拒绝的正确率独立统计，并记录实际发生的错误写入。动作 F1 按已有评测口径统计，力度另计。

| 盲测项目 | 原学生模型 | 风格试训模型 |
|---|---:|---:|
| 模型原始输出可解析为 JSON | 36/36 | 35/36 |
| 模型原始输出满足完整 VoicePlan 契约 | 35/36 | 31/36 |
| 模型直出动作 F1 | 0.6264 | 0.7444 |
| 模型直出完全匹配 | 15/36 | 17/36 |
| 上位机链路完全匹配 | 13/36 | 16/36 |
| 预期零写入的用例中，干跑执行器实际产生错误写入 | 4/12 | 3/12 |

- 「麦里能不能微微带点撩人的味道」由拒绝改善为轻微增加暖度，模型与链路通过。「声音调性感一点」的已知说法抽查仍失败，原模型调清晰度，试训模型调压缩，该语义预期为轻增暖度。「调明亮一点」两版都输出轻微增加明亮度。
- 「人声顶部给点晶亮的感觉，只推一小下」的候选模型直出正确，规则优先时按中档执行。「高处有一点闪光，底子照旧」的盲测中候选模型额外提高低频，约束保留项仍需验证。
- 原模型有 1 条因 `clarify` 缺少 `question` 被本地校验拒绝。候选模型有 4 条因同一原因被拒绝，另有 1 条列出过多动作，在 96 token 上限被截断。
- 候选链路的 3 条错误写入都来自规则层，包括尚未决定要调整什么的询问，以及「先不执行，我只想问人声为什么会有齿音」。这部分影响落地链路，模型直出的指标无法反映该问题。

短轮试训显示新增语料能改善一部分听感理解和力度判断。结构合规率下滑，动作 F1 仍低于 0.85，模型和规则层的错误写入边界也未达发布要求。候选权重保存在本地评测目录，供下一轮对照。

逐条原始输出、对照统计和训练参数分别见 `artifacts/voice/style-output-20261130/` 下的 `baseline-cases.json`、`candidate-cases.json`、`comparison.json`、`pilot-training-result.json`。语料预检、训练侧单测 20 例、LLM 单测 26 例与语音 Node 测试 56 例通过。

## 12. 结构化输出与误调回归（2026-11-30）

- 解码按 `ok`、`clarify`、`unsupported` 三个状态限制字段。可执行计划最多四个动作，澄清必须带 1–20 字的追问。澄清和范围外回复的动作数组为空。仍按每轮 96 token 的上限验证完整性。
- 侧车先识别暂缓、仅咨询、未确定意图和实时变调，再匹配可执行的调音词。灯光比喻留在听感语境，明确说关闭设备氛围灯时执行开关动作。
- 「性感一点」在没有补充听感时按轻增暖度处理。「一小下」「一丝」表示轻微变化。EQ 字段名与方向分开识别，`增益往下` 生成相对降低。音量忽大忽小增加压缩，动态被压平则减轻压缩。

沿用上轮 36 条用例和 3 条训练语料回查，再加入 16 条回归口语。其中 8 条要求调参，8 条应零写入。两份 GGUF 都在 CPU 上用相同的结构约束和提示词运行。每条模型原始输出经过校验，再接入实际侧车和独立重置的干跑执行器。该测试覆盖文本到执行计划，语音采集、转写和真机写入待另行验收。

| 原 36 条的复测项目 | 默认学生模型 | 风格试训模型 |
|---|---:|---:|
| 模型输出满足完整 VoicePlan 契约并通过本地校验 | 35/36 → 36/36 | 31/36 → 35/36 |
| 模型直出完全匹配 | 15/36 → 18/36 | 17/36 → 25/36 |
| 模型直出动作 F1 | 0.6264 → 0.5444 | 0.7444 → 0.7528 |
| 上位机链路完全匹配 | 13/36 → 25/36 | 16/36 → 26/36 |
| 上位机链路动作 F1 | 0.5625 → 0.6458 | 0.6528 → 0.6944 |
| 预期零写入时实际产生错误写入 | 4/12 → 0/12 | 3/12 → 0/12 |

新增 16 条中，两版链路都完全匹配 15 条，8 条预期零写入均通过。「第六段的增益往下轻轻退一丝」执行第六段相对降低 1 dB。「轻声和重读反差太大，帮我把两头音量拉齐」两版链路都调对压缩方向，规则使用 `strong`，标注为 `medium`。三条已有说法回查均通过两条，「声音调性感一点」和「调明亮一点」在两版模型直出与链路上都正确。将更新后的提示词和 5,101 条混合训练样本送入本机 Qwen3 分词器，最长 1,874 token，2,048 token 训练窗口内截断 0 条。

试训模型在直出测试中仍有 1 条在 96 token 上限被截断。它试图为还没确定的意图给出四个动作，实际链路在调用模型前追问。原 36 条中，「高处有一点闪光，底子照旧」仍会多调低频相关项。默认学生模型的直出动作 F1 回落，两版在这组样本上的动作 F1 均低于验收指标 0.85。本轮使用现有权重优化推理链路，产品仍采用默认学生模型。

原句、原始响应、校验、执行写入和提示词及两份模型的指纹保存在 `artifacts/voice/style-runtime-20261130/`。统计见 `comparison.json`，分词复检见 `training-data-stats.json`。

类型检查和生成物一致性检查通过。应用单测 1,027 条、语音推理侧单测 199 条、语音 Node 单测 56 条、训练侧单测 20 条通过。转写性能用例在与模型压测并行时有一次 535 ms，超过 400 ms 上限。模型压测结束后串行重跑整个推理侧套件通过，日志见 `inference-tests-serial.log`。
