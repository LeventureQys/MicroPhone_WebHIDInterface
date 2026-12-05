# 三期 · 等 M3 训练完，自动接着把量化 / 启动服务 / 五句演示 / 240 开发集 / 打分跑完。
#
# 为什么单独一个脚本：M3 实测 10.3 s/步 × 908 步 ≈ 2.6 小时，中间不该有人盯着。
# 每一步都写日志到 `runs/`，收尾写 `runs/m3-finish.json` 作为断点标记。
#
# 用法（仓库根）：
#   powershell -NoProfile -ExecutionPolicy Bypass -File "tools\voice\语料补充计划\三期交付\tools\wait_and_finish.ps1" [-MaxWaitMinutes 300]
[CmdletBinding()]
param(
  [int]$MaxWaitMinutes = 300,
  [int]$PollSeconds = 60
)

$ErrorActionPreference = 'Stop'
$repo = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..\..\..\..\..')).Path
Set-Location $repo
$base = 'tools/voice/语料补充计划/三期交付'
$runs = "$base/runs"
$log = "$runs/m3-formal.log"
$marker = "$runs/m3-finish.json"
$driver = "$base/tools/finish_m3.ps1"

function Write-Marker([hashtable]$data) {
  $data['checkedAt'] = (Get-Date).ToString('s')
  ($data | ConvertTo-Json -Depth 4) | Set-Content -LiteralPath $marker -Encoding utf8
}

if (-not (Test-Path $log)) { throw "找不到训练日志：$log" }

$deadline = (Get-Date).AddMinutes($MaxWaitMinutes)
Write-Host "[wait] 等 M3 训练写完适配器（最多 $MaxWaitMinutes 分钟）"
while ((Get-Date) -lt $deadline) {
  if (Select-String -Path $log -SimpleMatch '适配器已写入' -Quiet) { break }
  $last = (Get-Content $log -Encoding utf8 | Select-String -Pattern "loss'" | Select-Object -Last 1)
  Write-Host "[wait] $(Get-Date -Format 'HH:mm:ss') $($last.Line)"
  Start-Sleep -Seconds $PollSeconds
}

if (-not (Select-String -Path $log -SimpleMatch '适配器已写入' -Quiet)) {
  Write-Marker @{ stage = 'train-timeout'; maxWaitMinutes = $MaxWaitMinutes }
  throw '等待超时：M3 仍未训练完'
}

Write-Host '[wait] 训练完成，开始收尾'
$steps = @('quantize', 'serve', 'demos', 'dev', 'score')
$done = @()
foreach ($step in $steps) {
  Write-Host "=== [finish] $step $(Get-Date -Format 'HH:mm:ss') ==="
  $stepLog = "$runs/m3-finish-$step.log"
  & powershell -NoProfile -ExecutionPolicy Bypass -File $driver -Step $step *> $stepLog
  if ($LASTEXITCODE -ne 0) {
    Write-Marker @{ stage = "fail:$step"; done = $done; exit = $LASTEXITCODE }
    Get-Content $stepLog -Encoding utf8 | Select-Object -Last 20
    throw "步骤 $step 失败"
  }
  $done += $step
}
Write-Marker @{ stage = 'done'; done = $done }
Write-Host '[wait] 全部完成'
