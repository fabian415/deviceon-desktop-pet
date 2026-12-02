# 把 deviceon-confirm-gate 安裝到只有目前使用者能存取的目錄（Windows 版的 install.sh）。
# 改完原始碼後重跑本腳本，再執行 openclaw gateway restart。
# 用法（PowerShell）：powershell -ExecutionPolicy Bypass -File openclaw-plugins\install.ps1
$ErrorActionPreference = 'Stop'
$src  = Join-Path $PSScriptRoot 'deviceon-confirm-gate'
$root = Join-Path $env:USERPROFILE '.openclaw\plugins-local'
$dst  = Join-Path $root 'deviceon-confirm-gate'

New-Item -ItemType Directory -Force -Path $dst | Out-Null
foreach ($f in 'index.ts', 'openclaw.plugin.json', 'package.json') {
  Copy-Item -Force (Join-Path $src $f) $dst
}

# 安全關卡不該是別人改得到的檔案：移除繼承權限，只留目前使用者、SYSTEM、Administrators
$me = "$env:USERDOMAIN\$env:USERNAME"
& icacls $root /inheritance:r /grant:r "${me}:(OI)(CI)F" 'SYSTEM:(OI)(CI)F' 'Administrators:(OI)(CI)F' /T /Q | Out-Null
if ($LASTEXITCODE -ne 0) { throw "icacls 設定權限失敗（exit $LASTEXITCODE）" }

Write-Host "installed to $dst"
Write-Host "plugins.load.paths 要填：$($dst -replace '\\','/')"
Write-Host 'next: openclaw gateway restart'
