# MIC STUDIO / 小唐

MIC STUDIO 是 M001 麦克风的 Electron + WebHID 调音工作台。小唐是离线语音调音助手。本仓库也提供从 Qwen3-1.7B 的 M4 父适配器继续训练的四期 LoRA 流程。

## 从全新克隆开始训练

已在 Windows x64、Python 3.12、RTX 4070 SUPER（12 GB 显存）上启动过四期训练。需要支持 CUDA 和 BF16 的 NVIDIA GPU。建议给克隆、Python 依赖、约 4 GB 基座权重和续训检查点预留 **20 GB 可用磁盘空间**。训练只用文本语料，无需连接麦克风或启动工作台。

先安装 [Git for Windows](https://gitforwindows.org/)、[Git LFS](https://git-lfs.com/)、[Python 3.12 x64](https://www.python.org/downloads/windows/) 和 [NVIDIA 驱动](https://www.nvidia.com/en-us/drivers/)。在 PowerShell 中确认 `git lfs version`、`python --version` 和 `nvidia-smi` 可用。

### 1. 克隆并取回语料和父适配器

```powershell
git lfs install
git clone --recurse-submodules https://github.com/LeventureQys/MicroPhone_WebHIDInterface.git
cd MicroPhone_WebHIDInterface
git lfs pull
```

已有工作区执行 `git pull --ff-only`、`git submodule update --init --recursive` 和 `git lfs pull`。四期 r2 的大语料以 gzip 文件随 Git 分发，M4 父适配器权重通过 Git LFS 分发。完整的文件 SHA-256 和配额见[冻结清单](tools/voice/语料补充计划/四期修订/版本/c5cae8dc7bfa901a/manifest.json)。

### 2. 安装训练环境和下载基座

下面的命令均在仓库根目录执行。若 PATH 中有多个 Python，可先设置 `$env:MICSTUDIO_PYTHON` 为 Python 3.12 的 `python.exe` 绝对路径。

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/voice.ps1 trainenv
$python = '.\tools\voice\.venv-train\Scripts\python.exe'
$env:PYTHONUTF8 = '1'
& $python -c "import torch; assert torch.cuda.is_available() and torch.cuda.is_bf16_supported(); print(torch.__version__, torch.cuda.get_device_name(0))"
& $python tools/voice/train/prepare_phase4.py
```

安装脚本创建 `tools/voice/.venv-train`，安装 PyTorch 2.6.0 + CUDA 12.4 和[锁定的训练依赖](tools/voice/train/requirements-train.txt)。`prepare_phase4.py` 会先解压训练与审校 JSONL，再校验语料、提示词和父适配器，从[指定的 Qwen3-1.7B 官方快照](https://huggingface.co/Qwen/Qwen3-1.7B/tree/70d244cc86ccca08cf5af4e1e306ecf908b1ad5e)下载基座到 `tools/voice/models/base-hf/Qwen3-1.7B`，校验 SHA-256，并准备训练目录。已有完整基座文件时可加 `--offline`。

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
| 父适配器只有几行文字、校验失败 | 在仓库根目录执行 `git lfs pull`，再运行准备脚本。 |
| 官方基座下载失败 | 重新运行准备脚本，或从上述固定快照下载到指定基座目录，再用 `--offline` 校验。 |
| CUDA 或 BF16 自检失败 | 核对 NVIDIA 驱动、GPU 型号和虚拟环境内的 CUDA 版 PyTorch。 |
| CUDA 显存不足 | 关闭占用 GPU 的程序后再启动，或改用显存更大的 GPU。 |

四期 r2 已做文本规范化、哈希校验和执行器重放，目前仍待独立语义审校和独立命题。已知升降方向问题记录在[四期方向修复任务书](tools/voice/语料补充计划/小唐四期指令方向修复任务书.md)。这里的训练入口用于复现 r2 候选。

## 启动工作台

工作台另需 Node.js 24 和 pnpm 11。子模块初始化后，在仓库根目录运行：

```powershell
pnpm install --frozen-lockfile
.\start.cmd
```

使用语音助手、下载推理模型或打包 Windows 离线版，见[小唐使用说明](tools/voice/README.md)。已完成的适配器如需转换为推理用 GGUF，可以使用[合并与量化脚本](tools/voice/train/merge_and_quantize.ps1)并指定本轮的 `-Config`、`-Lora` 和 `-OutGguf`。语料审校文件和复验入口见[四期修订说明](tools/voice/语料补充计划/四期修订/README.md)。
