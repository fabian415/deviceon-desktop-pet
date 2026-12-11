# 把 openclaw-setup\skills\ 底下的 skill 安裝到 pet-deviceon 的 workspace（Windows）。
$ErrorActionPreference = 'Stop'
$src = Join-Path $PSScriptRoot 'skills'
$ws = if ($env:PET_DEVICEON_WORKSPACE) { $env:PET_DEVICEON_WORKSPACE } else { Join-Path $env:USERPROFILE '.openclaw\workspace-pet-deviceon' }
Get-ChildItem $src -Directory | ForEach-Object {
  $dst = Join-Path $ws "skills\$($_.Name)"
  New-Item -ItemType Directory -Force -Path $dst | Out-Null
  Copy-Item (Join-Path $_.FullName 'SKILL.md') (Join-Path $dst 'SKILL.md') -Force
  Write-Host "installed $($_.Name) -> $dst"
}
Write-Host 'check: openclaw skills list --agent pet-deviceon'
