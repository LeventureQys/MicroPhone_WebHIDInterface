# 三期 · M3 收尾驱动（量化 → 起服务 → 五句 → 240 开发集 → 打分 → 打包 → 包内冒烟）
#
# 为什么写成脚本：M3 要跑约 3 小时，收尾有 7 步、每步都可能失败。
# 拆成 -Step 可单步执行，便于失败后从断点接着跑；-All 一次跑完。
#
# 用法（仓库根）：
#   powershell -NoProfile -ExecutionPolicy Bypass -File "tools\voice\语料补充计划\三期交付\tools\finish_m3.ps1" -Step status
#   ... -Step quantize | serve | demos | dev | score | package | smoke | all
[CmdletBinding()]
param(
  [ValidateSet('status', 'quantize', 'serve', 'demos', 'dev', 'score', 'package', 'smoke', 'all')]
  [string]$Step = 'all',
  [switch]$SkipQuantizeIfExists,
  [int]$SmokeLimit = 0
)

$ErrorActionPreference = 'Stop'
$env:PYTHONIOENCODING = 'utf-8'
$env:PYTHONUTF8 = '1'
$env:HF_HUB_OFFLINE = '1'
$env:LLAMA_ARG_CHAT_TEMPLATE_KWARGS = '{"enable_thinking":false}'
Remove-Item Env:ELECTRON_RUN_AS_NODE -ErrorAction SilentlyContinue

$repo = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..\..\..\..\..')).Path
Set-Location $repo
$node = Join-Path $env:USERPROFILE '.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe'
$env:NODE_EXE = $node
$env:PATH = "$(Split-Path -Parent $node);$env:PATH"
$py = (Get-Command python.exe -ErrorAction SilentlyContinue).Source
if (-not $py) { $py = 'C:\Users\a5935\AppData\Local\Programs\Python\Python312\python.exe' }
$trainPy = '.\tools\voice\.venv-train\Scripts\python.exe'
$base = 'tools\voice\语料补充计划\三期交付'
$tools = "$base\tools"
$runs = "$base\runs"
$runDir = 'tools/voice/train/out/m001-semantic-tuning-v3/formal'
$cfg = "$runDir/config.json"
$gguf = "$runDir/Qwen3-1.7B-m001-semantic-v3-formal-Q4_K_M.gguf"
$modelName = 'Qwen3-1.7B-m001-semantic-v3-Q4_K_M.gguf'

function Invoke-Step([string]$name, [scriptblock]$body) {
  Write-Host "=== [$name] $(Get-Date -Format 'HH:mm:ss') ==="
  & $body
  if ($LASTEXITCODE -ne 0 -and $null -ne $LASTEXITCODE) { throw "步骤 $name 失败（exit=$LASTEXITCODE）" }
}

function Get-Status {
  $log = "$runs/m3-formal.log"
  if (-not (Test-Path $log)) { Write-Host '还没有 M3 日志'; return 'missing' }
  $tail = Get-Content $log -Encoding utf8 | Select-String -Pattern "loss'|适配器已写入|train_loss" | Select-Object -Last 3
  $tail | ForEach-Object { Write-Host $_.Line }
  if (Select-String -Path $log -SimpleMatch '适配器已写入') { return 'done' }
  return 'running'
}

function Start-Server([string]$ggufPath) {
  Get-Process llama-server -ErrorAction SilentlyContinue | Stop-Process -Force
  Start-Sleep -Seconds 3
  $exe = (Resolve-Path 'tools\voice\models\llama\llama-server.exe').Path
  $args = @('-m', "`"$ggufPath`"", '--host', '127.0.0.1', '--port', '8768', '-t', '14',
            '-c', '4096', '-np', '1', '--jinja', '--reasoning-budget', '0')
  Start-Process -FilePath $exe -ArgumentList $args -WorkingDirectory (Split-Path $exe -Parent) `
    -WindowStyle Hidden -RedirectStandardOutput "$runs/m3-server.log" -RedirectStandardError "$runs/m3-server.err.log"
  for ($i = 0; $i -lt 120; $i++) {
    Start-Sleep -Milliseconds 1000
    try { if ((Invoke-RestMethod -Uri 'http://127.0.0.1:8768/health' -TimeoutSec 2).status -eq 'ok') {
      Write-Host "服务就绪（${i}s）"; return } } catch { }
  }
  throw '模型服务 120 s 内未就绪'
}

switch ($Step) {
  'status' { Get-Status }

  'quantize' {
    Invoke-Step 'quantize' {
      if ($SkipQuantizeIfExists -and (Test-Path $gguf)) { Write-Host "已存在：$gguf"; return }
      if (-not (Select-String -Path "$runs/m3-formal.log" -SimpleMatch '适配器已写入' -Quiet)) {
        throw 'M3 还没训练完（日志里没有"适配器已写入"）'
      }
      & powershell -NoProfile -ExecutionPolicy Bypass -File tools/voice/train/merge_and_quantize.ps1 `
        -Config $cfg -Lora "$runDir/adapter" -Merged "$runDir/merged" -OutGguf $gguf -SkipManifest `
        *> "$runs/m3-quantize.log"
      Get-Content "$runs/m3-quantize.log" -Encoding utf8 | Select-String -Pattern 'sha256' | Select-Object -Last 1 |
        ForEach-Object { Write-Host $_.Line }
    }
  }

  'serve' { Invoke-Step 'serve' { Start-Server (Resolve-Path $gguf).Path } }

  'demos' {
    Invoke-Step 'demos' {
      & $py "$tools/harness.py" --demo5 --max-tokens 128 *> $null
      Copy-Item "$base/audit/demo5-runs.json" "$base/audit/demo5-runs-m3.json" -Force
      & $py "$tools/report_demo5.py"
      & $py -c @"
import json
rows=[json.loads(l) for l in open(r'$base/audit/demo5-runs.json',encoding='utf-8') if l.strip()]
for r in rows:
    p=(r.get('model') or {}).get('plan')
    brief=[{k:o.get(k) for k in ('kind','target','direction','strength','field','band','centerHz','on') if o.get(k) is not None} for o in ((p or {}).get('ops') or [])]
    print(r['id'], (p or {}).get('status'), json.dumps(brief, ensure_ascii=False) if brief else ((p or {}).get('question') or (p or {}).get('say')))
"@
    }
  }

  'dev' {
    Invoke-Step 'dev' {
      & $py "$tools/harness.py" --cases "$base/config/dev-cases.jsonl" `
        --out "$base/audit/dev-runs-m3.jsonl" --max-tokens 128 *> $null
      Write-Host "写出 $base/audit/dev-runs-m3.jsonl"
    }
  }

  'score' { Invoke-Step 'score' { & $py "$tools/score.py" | Select-Object -Last 24 } }

  'package' {
    Invoke-Step 'package' {
      $work = 'D:\Temp\pc-m3'
      Remove-Item $work -Recurse -Force -ErrorAction SilentlyContinue
      New-Item -ItemType Directory -Path $work -Force | Out-Null
      & $py "$tools/point_manifest.py" --apply --gguf $gguf --name $modelName
      try {
        $env:ELECTRON_MIRROR = 'https://npmmirror.com/mirrors/electron/'
        $env:ELECTRON_BUILDER_BINARIES_MIRROR = 'https://npmmirror.com/mirrors/electron-builder-binaries/'
        & $py scripts/publish-voice.py --output $work --version '1.1.0' *> "$work/publish.log"
        Get-Content "$work/publish.log" -Encoding utf8 | Select-Object -Last 4
      } finally {
        & $py "$tools/point_manifest.py" --restore
      }
      $zip = Get-ChildItem $work -Filter '*.zip' -Recurse | Sort-Object LastWriteTime -Descending | Select-Object -First 1
      Write-Host "候选包：$($zip.FullName)  $($zip.Length) B"
      $dest = "$base/release-candidate-m3"
      Remove-Item $dest -Recurse -Force -ErrorAction SilentlyContinue
      New-Item -ItemType Directory -Path $dest -Force | Out-Null
      Copy-Item (Join-Path $zip.DirectoryName '*.sha256') $dest -Force -ErrorAction SilentlyContinue
      Copy-Item $zip.FullName $dest -Force
      Get-ChildItem $dest | Select-Object Name, Length
      Write-Host "解压到 $work 供冒烟使用"
      Expand-Archive -LiteralPath $zip.FullName -DestinationPath $work -Force
    }
  }

  'smoke' {
    Invoke-Step 'smoke' {
      $app = Get-ChildItem 'D:\Temp\pc-m3' -Directory | Where-Object { $_.Name -like 'Xiaotang-MicStudio-*' } |
        Select-Object -First 1
      if (-not $app) { throw '找不到解压后的包目录' }
      $inner = Get-ChildItem $app.FullName -Directory | Select-Object -First 1
      $target = if ($inner) { $inner.FullName } else { $app.FullName }
      $limitArg = if ($SmokeLimit -gt 0) { @('--limit', "$SmokeLimit") } else { @() }
      & $node --disable-warning=ExperimentalWarning --disable-warning=MODULE_TYPELESS_PACKAGE_JSON `
        --import ./tools/voice/register-loader.mjs "$tools/package-smoke.mjs" --app $target @limitArg
    }
  }

  'all' {
    $state = Get-Status
    if ($state -ne 'done') { Write-Host 'M3 还没训练完，先跑 status 等它'; break }
    & $PSCommandPath -Step quantize -SkipQuantizeIfExists
    & $PSCommandPath -Step serve
    & $PSCommandPath -Step demos
    & $PSCommandPath -Step dev
    & $PSCommandPath -Step score
    & $PSCommandPath -Step package
    & $PSCommandPath -Step smoke
  }
}
