[CmdletBinding()]
param(
  [string]$OutputDirectory,
  [string]$Node = $env:MICSTUDIO_NODE,
  [string]$VcRuntimeDirectory,
  [string]$StudentRun,
  [ValidatePattern('^[0-9]+\.[0-9]+\.[0-9]+$')]
  [string]$Version = '1.0.3'
)

$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $false
$repo = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..')).Path
if (-not $OutputDirectory) { $OutputDirectory = Join-Path $repo 'release' }
if (-not $Node) {
  $bundled = Join-Path $env:USERPROFILE '.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe'
  if (Test-Path -LiteralPath $bundled) { $Node = $bundled }
  else { $Node = (Get-Command node.exe -ErrorAction Stop).Source }
}
$Node = (Resolve-Path -LiteralPath $Node).Path
$nodeMajor = & $Node -p 'process.versions.node.match(/^\d+/)[0]'
if ($LASTEXITCODE -ne 0 -or [int]$nodeMajor -lt 24) { throw '需要 Node.js 24 或更新版本' }

$venv = Join-Path $repo 'tools\voice\.venv'
$voicePython = Join-Path $venv 'Scripts\python.exe'
$pythonBase = & $voicePython -E -c 'import sys; print(sys.base_prefix)'
if ($LASTEXITCODE -ne 0 -or -not $pythonBase) { throw '找不到语音 Python 环境，请先运行 voice.cmd venv' }

$crtFiles = @('msvcp140.dll', 'vcruntime140.dll', 'vcruntime140_1.dll')
if (-not $VcRuntimeDirectory) {
  $redistPatterns = @(Join-Path $env:ProgramFiles 'Microsoft Visual Studio\*\*\VC\Redist\MSVC\*\x64\Microsoft.VC*.CRT')
  if ($env:VCToolsRedistDir) {
    $redistPatterns += Join-Path $env:VCToolsRedistDir 'x64\Microsoft.VC*.CRT'
  }
  $VcRuntimeDirectory = Get-ChildItem -Path $redistPatterns -Directory -ErrorAction SilentlyContinue |
    Sort-Object { [version]$_.Parent.Parent.Name } -Descending | Select-Object -First 1 -ExpandProperty FullName
}
if (-not $VcRuntimeDirectory) { throw '缺少 llama.cpp 的 x64 VC++ 运行库，请用 -VcRuntimeDirectory 指定 Visual Studio 的可再分发 CRT 目录。' }
foreach ($file in $crtFiles) {
  if (-not (Test-Path -LiteralPath (Join-Path $VcRuntimeDirectory $file) -PathType Leaf)) {
    throw "VC++ 运行库缺少 $file"
  }
}

$csc = Get-ChildItem -Path (Join-Path $env:ProgramFiles 'Microsoft Visual Studio\*\*\MSBuild\Current\Bin\Roslyn\csc.exe') -File -ErrorAction SilentlyContinue |
  Sort-Object FullName -Descending | Select-Object -First 1 -ExpandProperty FullName
if (-not $csc) { $csc = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe' }
if (-not (Test-Path -LiteralPath $csc -PathType Leaf)) { throw '缺少用于编译 Windows 启动器的 .NET Framework C# 编译器。' }

if ($StudentRun) {
  $runDir = (Resolve-Path -LiteralPath $StudentRun).Path
  $trainConfig = Join-Path $runDir 'config.json'
  $train = Get-Content -LiteralPath $trainConfig -Raw -Encoding UTF8 | ConvertFrom-Json
  $metrics = (Resolve-Path -LiteralPath (Join-Path (Join-Path $repo $train.out) 'train_metrics.json')).Path
  $models = @(Get-ChildItem -LiteralPath $runDir -File -Filter "*-$($train.quant.type).gguf")
  if ($models.Count -ne 1) { throw "训练目录中需要有一个已量化的 $($train.quant.type) GGUF" }
  $student = $models[0].Name
  $modelSource = $models[0].FullName
} else {
  $student = (Get-Content -LiteralPath (Join-Path $repo 'tools/voice/data/manifest.json') -Raw -Encoding UTF8 | ConvertFrom-Json).student.file
  $modelSource = Join-Path $repo "tools/voice/models/student/$student"
}
if (-not $student -or [IO.Path]::GetFileName($student) -cne $student -or $student -notlike '*.gguf') {
  throw '模型清单中的 student.file 必须是 GGUF 文件名'
}
$name = "Xiaotang-MicStudio-v$version-win-x64"
$stage = Join-Path $OutputDirectory $name
$zip = "$stage.zip"
if ((Test-Path -LiteralPath $stage) -or (Test-Path -LiteralPath $zip)) {
  throw "已存在 $name 的产物。可用 -OutputDirectory 指定另一个目录。"
}
New-Item -ItemType Directory -Path $stage | Out-Null

function Copy-Asset([string]$Source, [string]$Destination = $Source) {
  $target = Join-Path $stage $Destination
  New-Item -ItemType Directory -Path (Split-Path -Parent $target) -Force | Out-Null
  Copy-Item -LiteralPath (Join-Path $repo $Source) -Destination $target
}

function Copy-Tree([string]$Source, [string]$Destination, [string[]]$Exclude = @()) {
  $argsList = @($Source, $Destination, '/E', '/R:1', '/W:1', '/NP', '/NFL', '/NDL', '/NJH', '/NJS')
  if ($Exclude.Count) { $argsList += @('/XD') + $Exclude }
  & robocopy.exe @argsList | Out-Null
  if ($LASTEXITCODE -ge 8) { throw "复制失败（robocopy $LASTEXITCODE） $Source" }
}

Write-Host '[1/4] 构建 MIC STUDIO'
Push-Location -LiteralPath $repo
try {
  & $Node (Join-Path $repo 'node_modules\electron-vite\bin\electron-vite.js') build
  if ($LASTEXITCODE -ne 0) { throw 'MIC STUDIO 构建失败' }
} finally { Pop-Location }

Write-Host '[2/4] 复制运行环境'
$nodeDir = Join-Path $stage 'runtime\node'
$pythonDir = Join-Path $stage 'runtime\python'
New-Item -ItemType Directory -Path $nodeDir,$pythonDir | Out-Null
Copy-Item -LiteralPath $Node -Destination (Join-Path $nodeDir 'node.exe')
$nodeBin = Split-Path -Parent $Node
foreach ($license in @((Join-Path $nodeBin 'LICENSE'), (Join-Path (Split-Path -Parent $nodeBin) 'LICENSE'))) {
  if (Test-Path -LiteralPath $license -PathType Leaf) {
    Copy-Item -LiteralPath $license -Destination $nodeDir
    break
  }
}
foreach ($file in @('python.exe', 'python3.dll', 'python312.dll', 'vcruntime140.dll', 'vcruntime140_1.dll', 'LICENSE.txt')) {
  Copy-Item -LiteralPath (Join-Path $pythonBase $file) -Destination $pythonDir
}
Copy-Tree (Join-Path $pythonBase 'DLLs') (Join-Path $pythonDir 'DLLs')
Copy-Tree (Join-Path $pythonBase 'Lib') (Join-Path $pythonDir 'Lib') @('site-packages','__pycache__','ensurepip','test','idlelib','tkinter')
$sitePackages = Join-Path $venv 'Lib\site-packages'
$pipInfo = @(Get-ChildItem -LiteralPath $sitePackages -Directory -Filter 'pip-*.dist-info' | Select-Object -ExpandProperty Name)
Copy-Tree $sitePackages (Join-Path $pythonDir 'Lib\site-packages') (@('pip','__pycache__','tests') + $pipInfo)
Copy-Tree (Join-Path $repo 'node_modules\electron\dist') (Join-Path $stage 'runtime\electron')
Copy-Tree (Join-Path $repo 'out') (Join-Path $stage 'out')
Copy-Asset 'package.json'
Copy-Asset 'tools/voice/调音先验.md'
Copy-Asset 'tools/voice/data/relative-tuning.sqlite'
Copy-Asset 'Start-Voice.cmd'
Copy-Asset 'Start-Voice-Debug.cmd'

Write-Host '[3/4] 复制语音链路、虚拟设备和模型'
foreach ($asset in @(
  'scripts/voice-mvp.mjs',
  'tools/voice/asr.py','tools/voice/audio_io.py','tools/voice/config.json','tools/voice/executor.mjs',
  'tools/voice/kws.py','tools/voice/listen.py','tools/voice/llm.py','tools/voice/normalize.py','tools/voice/parser.py',
  'tools/voice/pipeline.py','tools/voice/register-loader.mjs','tools/voice/tsloader.mjs','tools/voice/tts.py',
  'tools/voice/turnlog.mjs','tools/voice/vad.py','tools/voice/studio-worker.mjs','tools/voice/eval/holdout.mjs','tools/voice/eval/server.mjs',
  'src/renderer/src/device/registers.ts','src/renderer/src/domain/params.ts','src/renderer/src/domain/defaults.ts',
  'src/renderer/src/domain/quick-controls.ts','src/renderer/src/domain/scenes.ts','src/renderer/src/eq/types.ts',
  'tools/vdevice/device-stack.mjs','tools/vdevice/dfu-stack.mjs','tools/vdevice/faults.mjs',
  'tools/vdevice/level.mjs','tools/vdevice/run.mjs','tools/vdevice/sidecar.mjs','tools/vdevice/profiles/mic-m001.json',
  'tools/voice/data/manifest.json','tools/voice/models/sense-voice/model.int8.onnx',
  'tools/voice/models/sense-voice/tokens.txt','tools/voice/models/vad/silero_vad.onnx',
  'tools/voice/models/kws/encoder-epoch-12-avg-2-chunk-16-left-64.int8.onnx',
  'tools/voice/models/kws/decoder-epoch-12-avg-2-chunk-16-left-64.int8.onnx',
  'tools/voice/models/kws/joiner-epoch-12-avg-2-chunk-16-left-64.int8.onnx','tools/voice/models/kws/tokens.txt'
)) { Copy-Asset $asset }
$studentDir = New-Item -ItemType Directory -Path (Join-Path $stage 'tools/voice/models/student') -Force
$packagedModel = Join-Path $studentDir.FullName $student
Copy-Item -LiteralPath $modelSource -Destination $packagedModel
if ($StudentRun) {
  & $voicePython -E -s -B -X utf8 (Join-Path $repo 'tools/voice/train/record_student.py') --gguf $packagedModel --config $trainConfig --metrics $metrics --manifest (Join-Path $stage 'tools/voice/data/manifest.json') --runtime-config (Join-Path $stage 'tools/voice/config.json')
  if ($LASTEXITCODE -ne 0) { throw '写入离线包的模型清单和启动配置失败' }
}
foreach ($directory in @('contract','gen','keywords','lexicons','prompts','schema','sinks')) {
  $relative = "tools/voice/$directory"
  Copy-Tree (Join-Path $repo $relative) (Join-Path $stage $relative)
}
$bridge = 'third_party/web_hid_utils/packages/virtual-hid/virtual_hid'
Copy-Tree (Join-Path $repo $bridge) (Join-Path $stage $bridge) @('__pycache__')
$llama = 'tools/voice/models/llama'
Get-ChildItem -LiteralPath (Join-Path $repo $llama) -File | Where-Object {
  $_.Name -match '^llama-server(?:-impl)?\.(exe|dll)$|^(?:ggml.*|libomp|llama|llama-common|mtmd)\.dll$|^LICENSE'
} | ForEach-Object { Copy-Asset "$llama/$($_.Name)" }
foreach ($file in $crtFiles) {
  Copy-Item -LiteralPath (Join-Path $VcRuntimeDirectory $file) -Destination (Join-Path $stage $llama)
}
Copy-Asset 'tools/voice/test/data/wake-sentence.wav' 'demo/sample.wav'
Copy-Asset 'tools/voice/models/base-hf/Qwen3-1.7B/LICENSE' 'demo/licenses/Qwen3-LICENSE'

$launcherSource = Join-Path $repo 'scripts\launcher\XiaotangLauncher.cs'
$launcherIcon = Join-Path $repo 'build\icon.ico'
foreach ($launcher in @(@{ Name = '小唐.exe'; Flags = @() }, @{ Name = '小唐-调试台.exe'; Flags = @('/define:VOICE_DEBUG') })) {
  $target = Join-Path $stage $launcher.Name
  $compilerArgs = @('/nologo','/target:winexe','/platform:x64','/codepage:65001','/r:System.Windows.Forms.dll',
    "/win32icon:$launcherIcon", "/out:$target") + $launcher.Flags + @($launcherSource)
  & $csc @compilerArgs
  if ($LASTEXITCODE -ne 0) { throw "启动器编译失败（$($launcher.Name)）" }
}

$launch = @'
@echo off
setlocal EnableExtensions
chcp 65001 >nul
title MIC STUDIO Voice MVP
cd /d "%~dp0"
"%~dp0runtime\node\node.exe" --disable-warning=MODULE_TYPELESS_PACKAGE_JSON --import ./tools/voice/register-loader.mjs ./scripts/voice-mvp.mjs %*
set "MVP_EXIT=%ERRORLEVEL%"
if "%~1"=="" pause
exit /b %MVP_EXIT%
'@
[System.IO.File]::WriteAllText((Join-Path $stage 'Start-MVP.cmd'), $launch.Replace("`r`n", "`n").Replace("`n", "`r`n") + "`r`n", [System.Text.Encoding]::ASCII)

$readme = @"
小唐语音助手 · MIC STUDIO v$version

在 Windows x64 上把整个 ZIP 解压到普通目录。
双击「小唐.exe」打开语音助手。
看到「等待唤醒」后说「小唐小唐」，听到提示音或看到「正在听」后，说「把声音调明亮一点」。
助手用文字结果卡显示实际修改的参数和前后值。看到「等待确认」时，说「确认」或「取消」。
双击「小唐-调试台.exe」可同时查看语音识别、指令解析和参数变化。
助手窗口显示当前录音输入。连接可识别的 M001 时优先使用它；只打开助手时，隐藏的工作台会暂停电平采集。输入中断后，助手会重新连接。
点击「打开 MIC STUDIO」查看并手动调参。显示「设备已同步」后，助手操作会通过 MIC STUDIO 下发并回读。
显示「演示模式」时，助手调整的是 MIC STUDIO 界面中的演示参数。
此包自带 MIC STUDIO、运行库和离线模型，无需安装开发环境。使用真机前请退出其他版本的 MIC STUDIO，由此包连接设备。
内置模型为 $student。可试说「把我的声音调的阴沉一点」。在出厂曲线上，第 6、7 段会分别降低 1 dB 和 1.5 dB。

Start-MVP.cmd 提供原有的终端试用菜单，参数写入和回读使用虚拟 M001。
随包调音案例库位于 tools\voice\data\relative-tuning.sqlite。用 SQLite 打开 cases 视图可以查看口令、起始参数与预期结果。

1 文字试用
  可输入「应用口播稳音配方」「压缩器启动时间设为十二毫秒」「三分频低区预增益设为一点一」「撤销」。随包 tools\voice\调音先验.md 列有十二套配方。
  每条输出包括用户文本、VoicePlan、实际写入和 readback_ok。输入空行退出。
2 麦克风试用
  LISTEN 出现后说「小唐小唐」，听到提示音后说「声音调明亮一点」。
  使用 Windows 默认输入。按 Ctrl+C 结束会话。
3 样例回放
  用内置 WAV 跑一轮唤醒、转写、意图和执行回读，可用于检查语音链路。

也可使用 Start-Voice.cmd 或 Start-Voice-Debug.cmd。若 Windows 的应用控制拦截启动器，可在已解压的目录打开 PowerShell，运行对应的内置 Electron 入口。
  .\runtime\electron\electron.exe . --no-sandbox --voice-assistant
将 --voice-assistant 改为 --voice-debug 可打开语音调试台。会话日志在 artifacts\voice，其中包含识别文字和调参记录。
"@
[System.IO.File]::WriteAllText((Join-Path $stage '试用说明.txt'), $readme + "`r`n", [System.Text.UTF8Encoding]::new($true))

Write-Host '[4/4] 生成 ZIP'
$archive = Join-Path (Resolve-Path -LiteralPath $OutputDirectory).Path "$name.zip"
# zipfile 为中文路径设置 UTF-8 标记，使 Windows 解压时能保留启动器的文件名。
Push-Location -LiteralPath (Split-Path -Parent $archive)
try {
  & $voicePython -E -s -B -m zipfile -c $archive $name
  if ($LASTEXITCODE -ne 0) { throw 'ZIP 打包失败' }
} finally { Pop-Location }
$stream = [System.IO.File]::OpenRead($archive)
$hasher = [System.Security.Cryptography.SHA256]::Create()
try {
  $sha = [BitConverter]::ToString($hasher.ComputeHash($stream)).Replace('-', '').ToLowerInvariant()
} finally {
  $hasher.Dispose()
  $stream.Dispose()
}
[System.IO.File]::WriteAllText("$archive.sha256", "$sha  $name.zip`r`n", [System.Text.Encoding]::ASCII)
Get-Item -LiteralPath $archive | Select-Object FullName,Length
