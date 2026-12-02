#!/usr/bin/env bash
# 把 plugin 安裝到只有自己能寫入的目錄（OpenClaw 不會從 world-writable 路徑載入 plugin，
# 而且任何人都能改的檔案也不該當安全關卡）。改完原始碼後重跑本腳本並重啟 Gateway。
set -euo pipefail
SRC="$(cd "$(dirname "$0")" && pwd)/deviceon-confirm-gate"
DST="$HOME/.openclaw/plugins-local/deviceon-confirm-gate"
install -d -m 700 "$HOME/.openclaw/plugins-local" "$DST"
install -m 600 "$SRC"/index.ts "$SRC"/openclaw.plugin.json "$SRC"/package.json "$DST"/
echo "installed to $DST"
echo "next: openclaw daemon restart"
