# MIC STUDIO / 小唐

MIC STUDIO 是 M001 麦克风的 Electron + WebHID 调音工作台。小唐是离线语音调音助手。本仓库也提供从 Qwen3-1.7B 的 M4 父适配器继续训练的四期 LoRA 流程。

## 四期 r4 路由修复归档

2026-12-06 · 归档标签 `phase4-r4-route-fix-20261206`。包含 r4 冻结语料分片、训练来源和参数、工作台路由与执行器修复，以及修复前后的 200 条逐题证据。r4 权重保存在训练环境，归档用 [训练指标里的 SHA-256](artifacts/voice/r4-archive-20261206/training/train_metrics.json) 标识适配器。 [训练配置](artifacts/voice/r4-archive-20261206/training/config.json) · [训练来源](artifacts/voice/r4-archive-20261206/training/lineage.json)

| 同一批指令的 dry 回放 | 修复前 | 修复后 |
| --- | ---: | ---: |
| 交给 Agent 的计划正确 | 79/200 | 183/200 |
| 模拟设备回读符合预期 | 80/200 | 183/200 |
| 反向执行 | 43 | 5 |
| 应零写却写入 | 9 | 0 |

这轮复用同一份 r4 原始输出，修改了规则分流、执行前校验和长追问的处理。模型参与从 48 条增至 145 条。91.5% 是用于排查的同题回归成绩，独立新题、实际延迟和真机语音待验证。 [修复前逐题](artifacts/voice/r4-natural-200-20261206/200题逐条核验.csv) · [修复后逐题](artifacts/voice/r4-natural-200-20261206-route-fix/200题逐条核验.csv) · [M4 同题对照](artifacts/voice/r4-natural-200-20261206/M4-r4同题对照.json)

从归档标签检出后，可用已保存的模型输出回放。先按下节解包 r4 语料，以便评分器核对已知同句。Python 3.12 环境需安装 `tools/voice/requirements.txt`，Node.js 24 需在 PATH 中，运行系统需提供 PortAudio。

```powershell
$archive = 'artifacts/voice/r4-natural-200-20261206-route-fix'
$replay = 'artifacts/voice/r4-archive-replay'
New-Item -ItemType Directory -Force $replay | Out-Null
$files = 'cases.json', 'case-manifest.json', 'rubric.json', 'predictions.json', 'replay.py', 'executor.mjs', 'expand-plans.mjs', 'score.py'
foreach ($file in $files) { Copy-Item "$archive/$file" "$replay/$file" }
python "$replay/replay.py"
node --no-warnings --import ./tools/voice/register-loader.mjs "$replay/expand-plans.mjs"
python "$replay/score.py"
```

## 四期 r4 方向语料

已冻结 `phase4-r4-0f3e9134b904`。训练 **144,000 条**（继承 A–F 120,000 条，返修 G1–G6 24,000 条），开发 **3,600 条**，同作者回归预留 **1,800 条**。全量机器复验通过，可交给本地 LoRA 候选训练。正式独立盲测、独立语义审校与产品回归待完成。 [验收交付](tools/voice/语料补充计划/四期方向修复/r4验收交付.md) · [冻结清单](tools/voice/语料补充计划/四期方向修复/版本/phase4-r4-0f3e9134b904/manifest.json)

从仓库根目录运行下列 PowerShell。需要 Python 3.12，并让 Node.js 24 在 PATH 中可用。已有 DSH Node 的 Windows 工作区也可沿用仓库的自动定位。前两条命令可在归档标签运行。若要按原始执行契约复验冻结清单，先用 `git worktree add --detach ../micstudio-r4-corpus 330125f10c7f766593c9e60858cff14bac83e04e` 检出冻结提交，再在该工作区运行三条命令。

```powershell
$area = 'tools/voice/语料补充计划/四期方向修复'
$version = 'phase4-r4-0f3e9134b904'
python "$area/工具/打包.py" --unpack "$area/版本/phase4-r3"
python "$area/工具/打包.py" --unpack "$area/版本/$version"
python "$area/返修工具/交付.py" verify "$area/版本/$version" "$area/临时/$version-recheck"
```

新候选训练应从 M4 新开输出目录并显式读取 r4 清单。下文训练命令用于复现历史 r2。语料生成可通过 `返修工具/交付.py probe` 和 `build <新目录>` 重跑。 [任务书](tools/voice/语料补充计划/小唐四期指令方向修复任务书.md) · [r3 暂停交接](tools/voice/语料补充计划/四期方向修复/返修暂停交接.md)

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
