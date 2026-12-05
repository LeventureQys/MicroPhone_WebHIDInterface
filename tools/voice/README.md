# 小唐

小唐是 MIC STUDIO 的离线语音调音助手 MVP。说「小唐小唐」唤醒，再说「把声音调亮一点」即可试用。点击「打开 MIC STUDIO」可以查看和手动调整参数。两个窗口使用同一个 MIC STUDIO 实例和 HID 会话。

动画显示启动、收听、识别、解析、写入、等待确认和播报等状态。收听时，声波会随麦克风音量变化。

## Windows 离线包

在已配置好模型和开发环境的电脑上，双击本目录的 [一键打包.cmd](一键打包.cmd)，或在本目录的 PowerShell 中运行：

```powershell
.\一键打包.cmd
```

脚本构建工作台，将当前模型、调音案例库和运行库打进 ZIP，再从 ZIP 解压启动工作台，通过虚拟 M001 验证降噪写入与回读。验收通过后，终端会显示 ZIP 的完整路径。每次发布使用仓库根目录 `release` 下独立的时间戳目录，内含 ZIP 和对应的 `.sha256` 校验文件。可用 `.\一键打包.cmd --version 1.0.4 --output D:\MicReleases` 指定版本和输出目录。

完整解压后，双击「小唐.exe」或「小唐-调试台.exe」。包内自带 MIC STUDIO、语音模型和运行库，可在没有开发环境的 Windows x64 电脑上离线使用。

## Windows 一键启动

在本目录双击需要的脚本。

| 脚本 | 用途 |
| --- | --- |
| [Start-Voice.cmd](Start-Voice.cmd) | 打开小唐，显示收音反馈和语音状态。 |
| [Start-Voice-Debug.cmd](Start-Voice-Debug.cmd) | 同时打开实时调试台，查看识别原话、本地规则或 Qwen 的解析结果，以及实际改动参数的前后值和回读结果。 |

仓库版使用 Node.js 24、语音 Python 环境和本地模型。缺少 Python 环境时，从仓库根目录运行 `.\voice.cmd venv`。可以用 `.\voice.cmd fetch --check` 检查基础模型与推理程序。本地训练版模型放在 `models/student/`，启动器按 `data/manifest.json` 的 `student.file` 选择文件。

如果 Windows 拦截双击 `.cmd`，在本目录打开 PowerShell 运行以下命令。将 `assistant` 改为 `debug` 可打开调试台。

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File ..\..\scripts\start.ps1 app -Voice assistant
```

## M001 调音

[调音先验](调音先验.md)列出了 12 套起步配方、23 种听感的判断方法和单项口令。说「应用口播稳音配方」可以同时设置压缩器的阈值、压缩比、启动、释放和软膝。说「压缩器启动时间设为十二毫秒」可以只改一个字段。调试台显示执行路线、参数改动和回读。

本次续训使用 686 条样本和 171 个优化步。用完整设备快照直接对比续训前后两版量化学生 GGUF，20 条高级留出指令的动作完全匹配从 6 条升至 19 条，同批抽取的 24 条原任务从 17 条升至 24 条。模型直测仍有一次把「旁路三分频动态处理」判成开启，应用的旁路规则将这条口令解析为关闭。另一次包内文本测试把「保住句尾」误配到停顿收键盘，已补门控目标判别，两个要求并存时先追问。虚拟 M001 回读通过了全部 72 个可调字段和 12 套配方。本轮没有在实体麦克风上进行听感标定。

本轮在原有 Qwen3-1.7B 学生 LoRA 上继续训练。保留原适配器目录 `tools/voice/train/out/qwen3-1.7b-lora`。从仓库根目录复现：

```powershell
$python = '.\tools\voice\.venv-train\Scripts\python.exe'
& $python tools/voice/train/prepare_tuning.py
& $python tools/voice/train/qlora.py --config tools/voice/train/config-tuning.json
powershell -NoProfile -ExecutionPolicy Bypass -File tools/voice/train/merge_and_quantize.ps1 -Config tools/voice/train/config-tuning.json -Lora tools/voice/train/out/qwen3-1.7b-lora-tuning -Merged tools/voice/train/out/merged-tuning -OutGguf tools/voice/models/student/Qwen3-1.7B-m001-tuning-Q4_K_M.gguf -SkipManifest
& $python tools/voice/eval/tuning.py tools/voice/models/student/Qwen3-1.7B-m001-tuning-Q4_K_M.gguf artifacts/voice/tuning-after.json
```

评测使用与调试台相同的完整设备快照和 JSON 约束，直接调用量化模型，以动作和参数值完全一致计分。训练输入包括全部 72 项的点名口令、组合配方、原任务与听感样本；高级留出集使用独立编写的说法。

## 按当前状态调音

用 SQLite 打开 `data/relative-tuning.sqlite`。`cases` 视图按口令和起点展示完整的 72 项工程量、动作计划、执行状态和预期终态。`changes` 表只列发生变化的参数，单位在 `parameters` 表中。六套起点包含出厂、自定义动态与 EQ 接近上下限的情况。案例是根据寄存器范围和调音规则生成的预期结果，声音风格的用量尚待真机试听标定。

例如，在库中查看“调明亮一点”：

```sql
SELECT c.profile, d.parameter, d.before, d.delta, d.after, p.unit
FROM cases AS c
JOIN changes AS d ON d.example_id = c.id
JOIN parameters AS p ON p.id = d.parameter
WHERE c.utterance = '调明亮一点'
ORDER BY c.id, d.parameter;
```

在工作台里说“第六段增益再加 3 分贝”，会从该段当前增益累加并限制在可写范围。“第六段增益设为 3 分贝”则指定绝对值。“轻声的句尾被门吃掉”按现有门限与释放时间微调。点名“应用轻声留尾配方”会载入这套起步设置。对于“降噪关着就先打开，开着才稍微加强”，小唐读取当前开关并核对所选分支。执行器会重新读取起点，工作台写入前若检测到用户同时改动了参数，会请用户重说。

LoRA 学习从用户原话和完整快照选择动作、参数、方向、力度或精确增量。执行器按当前值做运算、限幅和量化，并检查回读。`cases.selected=1` 标记导出的训练、留出和独立验收样本，三组分别使用 `train`、`holdout` 和 `test`。

从仓库根目录复现，使用本机训练环境、Node 和已有的 M001 调音适配器：

```powershell
$python = '.\tools\voice\.venv-train\Scripts\python.exe'
$env:NODE_EXE = "$env:USERPROFILE\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe"
& $env:NODE_EXE --import ./tools/voice/register-loader.mjs tools/voice/datagen/relative.mjs
& $python tools/voice/train/qlora.py --config tools/voice/train/config-relative.json
$model = 'tools/voice/models/student/Qwen3-1.7B-m001-relative-Q4_K_M.gguf'
powershell -NoProfile -ExecutionPolicy Bypass -File tools/voice/train/merge_and_quantize.ps1 -Config tools/voice/train/config-relative.json -Lora tools/voice/train/out/qwen3-1.7b-lora-relative-v1 -Merged tools/voice/train/out/merged-relative-v1 -OutGguf $model -SkipManifest
$data = 'tools/voice/train/out/relative-v1-data'
& tools/voice/.venv/Scripts/python.exe tools/voice/eval/tuning.py $model artifacts/voice/relative-v1-after.json --relative "$data/holdout.jsonl" --acceptance "$data/test.jsonl" --pipeline
```

评测分别记录 GGUF 直接生成的动作，以及通过文本入口、规则、Qwen 和虚拟 M001 后的实际回读。后者逐项比较所有 72 个参数，也检查原本应该保留的值。

2026-12-01 的数据库包含 775 条口令、4,650 个案例。正式训练从 M001 调音适配器继续训练，使用 337 条带快照的代表样本、LoRA 秩 16、84 个优化步。42 个新留出案例的动作严格匹配由 14/42 升至 34/42，另 22 个验收案例为 17/22。原有高级指令维持 19/20，历史任务的裸模型指标从 23/24 降至 17/24。这批历史任务走规则优先入口时，24 条均命中预期动作。

完整链路首测为 60/64。两种起点下的“长混响”和“低音往回收”分别误触了动态参数与低频提升。修正能力判断与方向词后，同批 32 条口令各从两个起点执行，虚拟 M001 回读为 64/64。量化模型直测和首测明细保存在 `artifacts/voice/relative-v1-after.json`，复测明细在 `artifacts/voice/relative-v1-pipeline.json`。

环境降噪与动态处理的补充验收覆盖了六种起始状态。查询 `cases` 时使用 `split='effects'` 可查看新增的 8 条口令和 48 个案例；合计 783 条口令、4,698 个案例。口令“风扇的底噪再压一点”在当前 1 档时升至 2 档，已经开启且处于 3 档时保持上限。说“让人声清晰一点，顺便把底噪压一点”会一起微调 EQ 与降噪。“开会有空调声，我讲话也忽远忽近，两个一起配”会一起处理降噪和压缩。加上已有的停顿收键盘、会议稳声降噪、高频动态去齿音、喊声护峰四种请求，虚拟 M001 的 72 次专项回读均符合预期，明细在 `artifacts/voice/effects-pipeline.json`。
