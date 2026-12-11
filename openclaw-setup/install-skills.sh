#!/usr/bin/env bash
# 把 openclaw-setup/skills/ 底下的 skill 安裝到 pet-deviceon 的 workspace（只有 pet-deviceon 看得到）。
# 改完 SKILL.md 後重跑本腳本；OpenClaw 會自動偵測 SKILL.md 變更（新對話生效）。
set -euo pipefail
SRC="$(cd "$(dirname "$0")" && pwd)/skills"
WS="${PET_DEVICEON_WORKSPACE:-$HOME/.openclaw/workspace-pet-deviceon}"
install -d -m 700 "$WS/skills"
for dir in "$SRC"/*/; do
  name="$(basename "$dir")"
  install -d -m 700 "$WS/skills/$name"
  install -m 600 "$dir"SKILL.md "$WS/skills/$name/SKILL.md"
  echo "installed $name -> $WS/skills/$name"
done
echo "check: openclaw skills list --agent pet-deviceon | grep deviceon"
