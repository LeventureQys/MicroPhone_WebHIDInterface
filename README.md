# MIC STUDIO / 小唐

MIC STUDIO 是 M001 麦克风的 Electron + WebHID 调音工作台。小唐是离线语音调音助手。本仓库也提供从 Qwen3-1.7B 的 M4 父适配器继续训练的四期 LoRA 流程。

## 下一位 LLM 从这里接手：小唐四期方向语料返修

**截至 2026-12-05，任务暂停在 r4 首轮探针之后。下一次用户要求继续时，第一件事是用最后保存的源码重跑探针。** 完整冻结版为 r3，独立验收已将它退回。r4 有三份源码和 900 条旧探针，尚无完整训练集。当前委托到语料返修、验收和冻结为止，LoRA 另行启动。

**可以直接交给下一位 LLM 的指令**

> 请接续小唐四期 r4 语料返修。读取本节和暂停交接，先复现探针，再修 G1–G6、评分器与开发集，保留 r3 中通过验收的 A–F。在新目录生成、验证并冻结完整语料，交付文件路径、哈希、实际通过数、剩余缺口以及能否开训的判断。保留旧版和已暂停的训练现场。遇到错标请修生成来源并回扫同族，一直做到有可复验的交付。

**先读三份材料。** [暂停交接](tools/voice/语料补充计划/四期方向修复/返修暂停交接.md)记录进程、已做实验和恢复顺序；[r3 独立验收](artifacts/voice/r3-acceptance-20261205/验收报告.md)给出必须能拦住的错误和样本 ID；[原任务书](tools/voice/语料补充计划/小唐四期指令方向修复任务书.md)规定配额、评测分区和交付格式。仓库工具链见 [AGENTS.md](AGENTS.md)。

### 第一步：用当前源码复现探针

从仓库根目录运行以下 PowerShell。探针需要 Python 3.12 和 Node.js 24，可以使用普通 Python，无需 GPU 或模型权重。脚本优先寻找本机 DSH 的 Node，其他机器须让 `node` 在 PATH 中可用。已有克隆先确认位于最新的 `origin/main`。

```powershell
$env:PYTHONUTF8 = '1'
$area = 'tools/voice/语料补充计划/四期方向修复'
$py = if (Test-Path '.\tools\voice\.venv-train\Scripts\python.exe') { '.\tools\voice\.venv-train\Scripts\python.exe' } else { 'python' }
& $py --version
& $py "$area/返修工具/交付.py" probe --samples "$area/临时/r4-resume-probe.jsonl"
$probeExit = $LASTEXITCODE
Write-Output "probe exit = $probeExit"
```

`probe` 按 train、dev、test 的配额检查 G 包，在标准输出列出各类失败及示例。退出码 1 时先处理列出的失败；异常退出则先检查 Python、Node 和堆栈。传入的样本文件只保存选定主格的预览。上次保存的 [900 条探针](tools/voice/语料补充计划/四期方向修复/临时/r4-probe.jsonl) 中有 **36 条低音频响未通过**。该文件早于最后一次源码调整；应以新生成的结果接着做。若新探针已通过，直接进入第二步。

### 第二步：完成全量导出和独立复验

1. **修源并补覆盖。** 在[返修工具](tools/voice/语料补充计划/四期方向修复/返修工具)改生成器、评分器与导出入口。低音按低频和 1 kHz 对照的实际曲线验收；强档 +6 dB 写成 +1 dB 必须判错。给 G1 的正反例稳定配对 ID；G3 的开关对只改变被测开关；G4–G6 在开发和预留中覆盖保护项、真四字段变化、确认、禁改和幂等。确认要验证**原话指向的开关、确认前零写、确认后的终值**。去掉场景和试读编号再统计真实说法。
2. **完成导出。** 暂停时 `交付.py` 只有 `probe` 子命令。接手者需实现全量导出和从磁盘复验的入口。新克隆先运行下面两条命令展开 r3 和核对训练文件；其 SHA-256 应为 `1b572aa3f7bc0925e5f32b55dbf2959672e0efbe4b727b95ab023cfc58965e75`。从这个版本继承 A–F，将新候选写入单独目录。

```powershell
& $py "$area/工具/打包.py" --unpack "$area/版本/phase4-r3"
Get-FileHash -Algorithm SHA256 -LiteralPath "$area/版本/phase4-r3/sft/train.jsonl"
```

3. **独立复验。** 全量跑 schema、执行器、真实频响、保护项、数据泄漏、错误答案注入，以及生产提示词下的长度。候选目录具备原任务书约定的 `manifest.json`、`sft/`、`review/`、`dev/`、`sealed/` 后，可运行下面的独立检查。代码会定位版本目录下唯一的新候选；若版本多于一个或仍在临时目录，接手者用刚才导出的实际路径给 `$candidate` 赋值。检查 `delivery.json` 的 `errors` 与 `effects.json` 中的失败计数；脚本执行结束本身不代表通过。

```powershell
$versions = @(Get-ChildItem "$area/版本" -Directory | Where-Object { $_.Name -ne 'phase4-r3' -and (Test-Path (Join-Path $_.FullName 'manifest.json')) })
if ($versions.Count -ne 1) { throw '请使用本次导出的候选目录给 $candidate 赋值，再执行下面的独立检查。' }
$candidate = $versions[0].FullName
$audit = 'artifacts/voice/phase4-direction-repair-acceptance'
$result = "$audit/candidate-$(Split-Path -Leaf $candidate)"
& $py "$audit/check_delivery.py" $candidate $result --questions
$node = Join-Path $env:USERPROFILE '.dsh/dsh-runtimes/dsh-primary-runtime/dependencies/node/bin/node.exe'
if (-not (Test-Path $node)) { $node = 'node' }
& $node --no-warnings --import ./tools/voice/register-loader.mjs "$audit/effects.mjs" $candidate "$result/effects.json"
```

4. **交付判定。** 训练 144,000 条（A–F 120,000、G 24,000），开发 3,600 条，同作者预留 1,800 条；三者用途分别登记。G1 训练 3,600 对，18 个“对象 × 方向 × 力度”格各 400 条。全部标签与冻结文件复验通过、已知高风险错标已处置，才可交接候选 LoRA。发布还需要独立语义审校、独立盲测与产品入口回归。分别报告真实进度。

## 历史 r2：从全新克隆复现 LoRA

已在 Windows x64、Python 3.12、RTX 4070 SUPER（12 GB 显存）上启动过四期训练。需要支持 CUDA 和 BF16 的 NVIDIA GPU。建议给克隆、Python 依赖、约 4 GB 基座权重和续训检查点预留 **20 GB 可用磁盘空间**。训练只用文本语料，无需连接麦克风或启动工作台。

先安装 [Git for Windows](https://gitforwindows.org/)、[Python 3.12 x64](https://www.python.org/downloads/windows/) 和 [NVIDIA 驱动](https://www.nvidia.com/en-us/drivers/)。在 PowerShell 中确认 `git --version`、`python --version` 和 `nvidia-smi` 可用。

### 1. 克隆并取回语料

```powershell
git clone --recurse-submodules https://github.com/LeventureQys/MicroPhone_WebHIDInterface.git
cd MicroPhone_WebHIDInterface
```

已有工作区执行 `git pull --ff-only` 和 `git submodule update --init --recursive`。四期 r2 的语料分片随普通 Git 一起拉取。

### 2. 安装训练环境并准备输入

下面的命令均在仓库根目录执行。若 PATH 中有多个 Python，可先设置 `$env:MICSTUDIO_PYTHON` 为 Python 3.12 的 `python.exe` 绝对路径。

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/voice.ps1 trainenv
$python = '.\tools\voice\.venv-train\Scripts\python.exe'
$env:PYTHONUTF8 = '1'
& $python -c "import torch; assert torch.cuda.is_available() and torch.cuda.is_bf16_supported(); print(torch.__version__, torch.cuda.get_device_name(0))"
& $python tools/voice/train/prepare_phase4.py
```

安装脚本创建 `tools/voice/.venv-train`，安装 PyTorch 2.6.0 + CUDA 12.4 和[锁定的训练依赖](tools/voice/train/requirements-train.txt)。`prepare_phase4.py` 会合并训练与审校分片，从[固定的 Qwen3-1.7B 官方快照](https://huggingface.co/Qwen/Qwen3-1.7B/tree/70d244cc86ccca08cf5af4e1e306ecf908b1ad5e)下载基座，再通过 HTTPS 下载约 67 MiB 的 M4 父适配器。脚本会校验 SHA-256 并复用已校验的本地输入。基座和父适配器都已下载时，可加 `--offline`。普通 Git 和 HTTPS 即可准备训练输入。

若默认 pip 镜像不可达，可改用官方索引安装同一套依赖：

```powershell
python -m venv tools/voice/.venv-train
$python = '.\tools\voice\.venv-train\Scripts\python.exe'
& $python -m pip install 'torch==2.6.0+cu124' --index-url https://download.pytorch.org/whl/cu124
& $python -m pip install -r tools/voice/train/requirements-train.txt --index-url https://pypi.org/simple
```

### 3. 启动与续训

```powershell
$python = '.\tools\voice\.venv-train\Scripts\python.exe'
$env:PYTHONUTF8 = '1'
& $python -u tools/voice/train/train_phase4.py
```

当前配置从 M4 续训，基座精度 BF16、LoRA 秩 16、学习率 `4e-5`、最大序列长度 3,072、单步 batch 1、梯度累积 4。120,000 条训练样本跑 1 个 epoch，共 30,000 个优化步。训练用 2,400 条开发集算验证损失，3,600 条预留集单独保存。运行配置和输入哈希会写入 `config.json` 和 `lineage.json`。

进度和输出位于 `tools/voice/train/out/m001-phase4-c5cae8dc7bfa901a/`。可另开终端查看：

```powershell
Get-Content tools/voice/train/out/m001-phase4-c5cae8dc7bfa901a/progress.jsonl -Tail 10 -Wait
```

日志中 `started` 表示训练已开始，`weight_update` 表示适配器权重已更新，`checkpoint` 表示恢复点已写入。中断后执行同一条启动命令，脚本从最新的完整检查点继续。训练和开发评估完成后，结果在 `adapter/adapter_model.safetensors` 和 `adapter/train_metrics.json`。

| 现象 | 处理 |
|---|---|
| M4 父适配器下载失败 | 重新运行准备脚本，或将[固定版本的适配器](https://media.githubusercontent.com/media/LeventureQys/MicroPhone_WebHIDInterface/72c89c4da7bce80bbe4d0de760ac5dd13e060ed8/tools/voice/train/phase4-parent/adapter/adapter_model.safetensors)下载到 `tools/voice/train/phase4-parent/adapter/adapter_model.safetensors`，再运行脚本校验。 |
| 官方基座下载失败 | 重新运行准备脚本，或从上述固定快照下载到指定基座目录，再用 `--offline` 校验。 |
| CUDA 或 BF16 自检失败 | 核对 NVIDIA 驱动、GPU 型号和虚拟环境内的 CUDA 版 PyTorch。 |
| CUDA 显存不足 | 关闭占用 GPU 的程序后再启动，或改用显存更大的 GPU。 |

四期 r2 已做文本规范化、哈希校验和执行器重放，目前仍待独立语义审校和独立命题。已知升降方向问题记录在[四期方向修复任务书](tools/voice/语料补充计划/小唐四期指令方向修复任务书.md)。这里的训练入口用于复现 r2 候选。

## 语料分片格式

| 四期 r2 数据 | 行数 | 仓库中的路径 |
|---|---:|---|
| 训练 | 120,000 | `sft/train.parts/` 的 12 片 |
| 训练审校记录 | 120,000 | `review/train.parts/` 的 12 片，与训练集逐 ID 对应 |
| 开发 | 2,400 | `sft/holdout.jsonl` |
| 预留评测 | 3,600 | `sealed/test.jsonl` |

路径相对于[冻结版本目录](tools/voice/语料补充计划/四期修订/版本/c5cae8dc7bfa901a)。两份大文件展开合计约 472 MiB，24 片压缩后约 25 MiB，最大一片约 1.3 MB。

[分片脚本](tools/voice/train/phase4_corpus.py)保留原始 JSONL 字节、行顺序和换行。沿原顺序每 10,000 行生成一个 gzip，按 `part-001.jsonl.gz` 至 `part-012.jsonl.gz` 编号。恢复时按编号解压拼接，并用[冻结清单](tools/voice/语料补充计划/四期修订/版本/c5cae8dc7bfa901a/manifest.json)的 SHA-256 校验还原文件。审校记录与训练行共享 ID，因此样本数按训练、开发和预留评测合计为 126,000。

```powershell
python tools/voice/train/phase4_corpus.py restore  # 单独恢复语料
python tools/voice/train/phase4_corpus.py split    # 从已恢复的 JSONL 重建同一批分片
```

## 启动工作台

工作台另需 Node.js 24 和 pnpm 11。子模块初始化后，在仓库根目录运行：

```powershell
pnpm install --frozen-lockfile
.\start.cmd
```

使用语音助手、下载推理模型或打包 Windows 离线版，见[小唐使用说明](tools/voice/README.md)。已完成的适配器如需转换为推理用 GGUF，可以使用[合并与量化脚本](tools/voice/train/merge_and_quantize.ps1)并指定本轮的 `-Config`、`-Lora` 和 `-OutGguf`。语料审校文件和复验入口见[四期修订说明](tools/voice/语料补充计划/四期修订/README.md)。
