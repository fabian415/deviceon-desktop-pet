# Ubuntu 安裝、更新與解除安裝 SOP：DeviceOn 小幫手

這份文件說明怎麼在一台 **Ubuntu** 電腦上，從零安裝整套「DeviceOn 小幫手」（桌面寵物 × OpenClaw × DeviceOn MCP）、怎麼更新 DeviceOn MCP server，以及怎麼把它移除乾淨。

- 驗證狀態：✅ 已在 Ubuntu 24.04 實機完整驗證（2026-12-01，OpenClaw 2026.11.13）。
- Windows 版請看 [sop-windows.md](sop-windows.md)。
- 設計背景、驗證紀錄、OpenClaw 升級注意事項請看 [deviceon-openclaw-sop.md](deviceon-openclaw-sop.md)。寵物的功能說明請看 [README](../README.md)。

---

## 0. 安裝前準備

### 0.1 會安裝哪些東西

| 元件 | 作用 | 版本 |
|---|---|---|
| Node.js | 執行 OpenClaw，以及寵物的核准端子程序 | **≥ 24.16**（OpenClaw 2026.11.13 的要求） |
| OpenClaw | AI agent Gateway：對話、呼叫 MCP 工具、核准流程 | 2026.11.13（已驗證的版本，請固定這個版本） |
| Python + deviceon-mcp-server | 讓 agent 透過 DeviceOn Portal API 查詢、操作設備 | Python ≥ 3.10 |
| deviceon-confirm-gate（OpenClaw plugin） | 每次 `confirm_action`（真的要改變設備）都必須經過人工核准 | 本專案 `openclaw-plugins/` |
| pet-deviceon（OpenClaw agent） | 寵物專用的 agent，只能用 DeviceOn 工具 | 本專案 `openclaw-setup/` |
| 桌面寵物 | 監控提醒、對話、核准卡片 | 本專案 |

### 0.2 要先準備好的資料

- [ ] **DeviceOn 服務帳號**：建議只授予需要的權限。
  - 基本：`GetData`、`GetSensor`、`GetProcess`、`EditProcess`、`GetEvent`。
  - 要用告警規則：再加 `GetThreshold`、`AddThreshold`、`DeleteThreshold`。
  - 要設網路喚醒：再加 `EditDevice`。
  - 只綁定目標設備群組。最好取得 JWT（`DEVICEON_TOKEN`），沒有的話才用帳號密碼。
- [ ] **DeviceOn Portal 網址**，例如 `https://<主機>/rmm`。
- [ ] **LLM 模型來源**：OpenClaw 初始設定（onboard）時會問。設定好之後，記下 `openclaw models list` 裡要給小幫手用的模型 id，格式像 `<provider>/<model>`。
- [ ] **兩份原始碼**：本專案（desktop-pet），以及 deviceon-mcp-server。

### 0.3 安全原則

1. **先裝核准 plugin，再註冊 DeviceOn MCP server**。這樣 `confirm_action` 從第一刻起就受到管制。
2. **絕對不要設定 `DEVICEON_AUTO_CONFIRM`**。它會讓 `request_*` 直接執行，跳過核准關卡。
3. Gateway 只聽本機（`bind: loopback`）。`~/.openclaw/openclaw.json` 權限要是 600（裡面有 token 和 DeviceOn 帳密）。
4. 填了帳密的設定檔不要放進專案資料夾，也不要進版控；套用後刪掉。
5. **不要用 `sudo openclaw …`**。用 root 執行時，它會去讀寫 `/root/.openclaw`，不是你的 `~/.openclaw`。

---

## 1. 安裝

### 1.1 安裝 Node.js 24 與 Python

```bash
# Node.js 24（NodeSource）
curl -fsSL https://deb.nodesource.com/setup_24.x | sudo -E bash -
sudo apt install -y nodejs
node --version          # 要 >= v24.16.0

# Python venv
sudo apt install -y python3 python3-venv
python3 --version       # 要 >= 3.10
```

已經裝了 NodeSource 22.x 的機器：把 `/etc/apt/sources.list.d/nodesource.sources` 裡的 `node_22.x` 改成 `node_24.x`，再 `sudo apt update && sudo apt install nodejs`。

### 1.2 安裝 OpenClaw 與 Gateway 服務

```bash
sudo npm install -g openclaw@2026.11.13     # /usr/lib/node_modules 屬於 root，所以要 sudo
openclaw --version                          # OpenClaw 2026.11.13

openclaw onboard                            # 依提示設定模型來源、Gateway token（一般使用者執行，不要加 sudo）
openclaw gateway install                    # 安裝成 systemd 使用者服務並啟動
openclaw gateway status
```

套用寵物需要的 Gateway 設定（開啟 OpenAI 相容端點、只聽本機），並收緊設定檔權限：

```bash
cd /home/advantech/workspace/desktop-pet
openclaw config patch --file openclaw-setup/gateway.json5
chmod 600 ~/.openclaw/openclaw.json
openclaw gateway restart
```

### 1.3 安裝核准 plugin（在註冊 MCP 之前）

```bash
cd /home/advantech/workspace/desktop-pet/openclaw-plugins
./install.sh            # 複製到 ~/.openclaw/plugins-local/deviceon-confirm-gate（目錄 700、檔案 600）

openclaw config patch --stdin <<EOF
{ plugins: {
    load: { paths: ["$HOME/.openclaw/plugins-local/deviceon-confirm-gate"] },
    entries: { "deviceon-confirm-gate": { enabled: true } }
} }
EOF
openclaw gateway restart
openclaw plugins inspect deviceon-confirm-gate
```

**預期結果**：`Status: enabled`，`--json` 裡的 `status` 是 `loaded`。以下兩點是正常的，不用處理：
- 「can't verify where this plugin came from」警告：本機安裝的 plugin 都會有。**不要**為了消除它去設定 `plugins.allow`，那是白名單，設了之後名單外的 plugin 會全部停用。
- `hookCount = 0`：這是 CLI 端的誤報。hook 是否真的生效，在 1.8 用處理過程面板確認。

注意事項：
- `load.paths` 是陣列，patch 時會**整個取代**。原本已經有其他路徑的話，要一起寫進去（先用 `openclaw config get plugins.load.paths` 看）。
- **不能直接從專案資料夾載入**：專案資料夾如果是任何人可寫（world-writable），OpenClaw 會拒絕載入。所以一定要用 `install.sh` 複製到私人目錄。
- **不要停用後再重新啟用這個 plugin**。新版 OpenClaw 會要求重新同意權限（`openclaw plugins enable deviceon-confirm-gate --accept-capabilities`）。
- 修改 plugin 原始碼後：重跑 `./install.sh`，再 `openclaw gateway restart`。

### 1.4 安裝 deviceon-mcp-server

```bash
cd /home/advantech/workspace/deviceon-mcp-server
python3 -m venv .venv
.venv/bin/pip install -e ".[dev]"
.venv/bin/python -m pytest          # 不需要連 DeviceOn，預期全部通過
.venv/bin/python -m deviceon_mcp --help
```

### 1.5 把 DeviceOn MCP 註冊到 OpenClaw

```bash
cp /home/advantech/workspace/desktop-pet/openclaw-setup/deviceon-mcp.example.json5 ~/deviceon-mcp.json5
chmod 600 ~/deviceon-mcp.json5
nano ~/deviceon-mcp.json5        # 填入 <MCP> 的絕對路徑、Portal 網址、JWT（或帳號密碼）
ls -l /home/advantech/workspace/deviceon-mcp-server/.venv/bin/python     # 先確認 command 要填的檔案真的存在

openclaw config patch --file ~/deviceon-mcp.json5
rm ~/deviceon-mcp.json5          # 內容已經寫進 openclaw.json，這份不要留著
chmod 600 ~/.openclaw/openclaw.json

# mcp probe 只能在 Gateway 停止時執行，所以先停、probe 完再啟動
openclaw gateway stop
openclaw mcp probe deviceon      # 預期：deviceon: 27 tools
openclaw gateway start
openclaw gateway status          # 確認 Runtime: running
```

- `command` 要填 venv 裡 python 的**絕對路徑**，例如 `/home/<使用者>/deviceon-mcp-server/.venv/bin/python`。`~` 不會被展開。**範本註解裡的路徑只是範例**，一定要改成 1.4 實際建立 venv 的位置，`cwd` 也一樣。填錯的話 probe 會出現 `spawn … ENOENT`，這時用 `openclaw config set mcp.servers.deviceon.command <正確路徑>` 修正，再重新 probe。
- **`openclaw mcp probe` 只能離線執行**（OpenClaw 2026.11.13）。Gateway 還在跑時會出現 `Cannot admit mcp.probe … This command is offline-only`，這不是錯誤，也沒有改到任何東西，照上面先 `gateway stop` 再 probe 就好。probe 完一定要 `gateway start`，否則寵物連不到 OpenClaw。
- `requestTimeoutMs` 要保留 660000。OpenClaw 預設只有 60 秒，長時間的診斷（最長 600 秒）會被中斷。
- 自簽憑證要在 `env` 加 `DEVICEON_VERIFY_TLS: "false"`。
- 用 `config patch --file`，不要用 `openclaw mcp set '<JSON>'`。後者會讓密碼留在 shell history 和行程清單裡。

### 1.6 建立寵物專用 agent `pet-deviceon`

```bash
openclaw agents add pet-deviceon --non-interactive \
  --workspace ~/.openclaw/workspace-pet-deviceon \
  --model custom-172-22-12-186-8000/Qwen/Qwen3.8-27B-FP8               # 用 0.2 記下的模型 id
rm -f ~/.openclaw/workspace-pet-deviceon/BOOTSTRAP.md

cd /home/advantech/workspace/desktop-pet
cp openclaw-setup/pet-deviceon.AGENTS.md ~/.openclaw/workspace-pet-deviceon/AGENTS.md
openclaw config patch --file openclaw-setup/pet-deviceon.agent.json5
openclaw gateway restart
openclaw agents list
```

- `pet-deviceon.agent.json5`：只允許 `deviceon__*` 工具，拒絕 exec、檔案、網路等工具。
- `pet-deviceon.AGENTS.md`：要求 agent 直接呼叫 `confirm_action`，由寵物彈出卡片讓你確認，而不是先在對話裡問一次。另外也規定回覆的第一行要寫結論。
- 其他 agent（例如 `main`）如果不該操作設備，在它們的 `tools.deny` 加上 `deviceon__*`。就算沒加，它們呼叫 `confirm_action` 時一樣會被 plugin 攔下要求核准。

### 1.7 安裝桌面寵物

**方式 1：安裝 deb（建議）**

```bash
cd /home/advantech/workspace/desktop-pet
npm ci
npm run dist                               # 產生 dist/openclaw-desktop-pet_0.1.0_amd64.deb
sudo apt install ./dist/openclaw-desktop-pet_0.1.0_amd64.deb
```

已經有別人建好的 deb，就直接 `sudo apt install ./openclaw-desktop-pet_0.1.0_amd64.deb`。安裝時會一併設定 chrome-sandbox 權限和 Ubuntu 24 的 AppArmor 設定檔。之後從應用程式選單開啟「**OpenClaw 小幫手**」。

**方式 2：AppImage（免安裝）**

```bash
sudo apt install -y libfuse2
chmod +x openclaw-desktop-pet-0.1.0-x86_64.AppImage
./openclaw-desktop-pet-0.1.0-x86_64.AppImage --no-sandbox
```

**方式 3：從原始碼執行（開發用）**：`cd <PET> && npm ci && npm start`

寵物的需求：
- 桌面環境要是 X11 或 XWayland（Ubuntu 預設的 GNOME 可以）。
- 系統要有 `node` ≥ 22.19（1.1 已經裝了）。核准端子程序用的是系統的 node。
- 安裝版預設是 DeviceOn 模式。設定和歷史紀錄放在 `~/.config/openclaw-desktop-pet/`。

### 1.8 驗收

| # | 檢查 | 預期 |
|---|---|---|
| 1 | 右鍵點寵物 | 選單顯示「核准端：已連線 OpenClaw」 |
| 2 | 問「目前連接幾台設備？」 | 幾秒內回答（寵物直接回答，不經過 LLM） |
| 3 | 問「<設備> 現在狀況如何？」 | 回覆上方出現「處理過程」面板，展開可以看到每一步（這代表 plugin 的 hook 在 Gateway 裡有生效） |
| 4 | 要求「替 <測試設備> 建立一條不會觸發的測試告警規則」 | 跳出核准卡片。按「拒絕」後設備沒有變更；再做一次按「允許」，規則才會建立 |
| 5 | 測完請它刪除剛才的測試規則 | 跳出卡片，允許後規則移除 |
| 6 | 寵物「⚙ 設定」頁 → 勾選「登入桌面時自動啟動」（選用） | 產生 `~/.config/autostart/openclaw-desktop-pet.desktop` |

> 允許前一定要看卡片的摘要。設定告警規則時，agent 可能會**取代同一個感測器上原本的規則**（摘要裡有 `replaces`）。

### 1.9 故障排除

| 現象 | 原因與處理 |
|---|---|
| 選單顯示「⚠ 核准端：連不到 OpenClaw」 | Gateway 沒在跑（`openclaw gateway status`），或者系統沒有 node ≥ 22.19 |
| agent 回報「Plugin approval unavailable (no approval route)」 | 寵物沒開，或核准端沒連上。動作沒有執行，設備不變 |
| 沒有出現「處理過程」面板 | plugin 沒有在 Gateway 裡載入。重新做 1.3，再 `openclaw gateway restart` |
| probe 出現 `Cannot admit mcp.probe … offline-only` | Gateway 還在跑。先 `openclaw gateway stop`，probe 完再 `openclaw gateway start`（見 1.5） |
| probe 出現 `spawn … ENOENT` | `command` 指向不存在的 python，常見原因是照抄了範本的範例路徑。用 `openclaw config set mcp.servers.deviceon.command <MCP 絕對路徑>/.venv/bin/python` 修正 |
| `openclaw mcp probe deviceon` 其他失敗 | 檢查 `cwd`、Portal 網址與帳密；自簽憑證見 1.5 |

---

## 2. 更新 DeviceOn MCP server

deviceon-mcp-server 是 editable 安裝，所以更新原始碼後，只要讓用到它的程序重新啟動，新版就會生效。用到它的程序有兩個：
- **OpenClaw**：agent 對話時使用。
- **寵物自己的唯讀監控程序**：只在寵物啟動時載入。

### 2.1 更新前

- [ ] 寵物沒有正在處理的任務，也沒有待確認的核准卡片。重新載入會讓記憶體裡的 `confirm_token` 全部失效，正在跑的長時間診斷（最長 10 分鐘）也會中斷。
- [ ] 記下目前的版本，退回時要用：`git log --oneline -1`。
- [ ] 看新版的變更內容，對照 [2.3](#23-依改動內容要多做的事) 判斷要不要多做什麼。

### 2.2 更新步驟

```bash
cd /home/advantech/workspace/deviceon-mcp-server
git log --oneline -1                  # 記下目前版本
git pull                              # 或用其他方式覆蓋原始碼

.venv/bin/pip install -e ".[dev]"     # 只有 pyproject.toml 有變（相依套件、entry point）才需要
.venv/bin/python -m pytest

openclaw mcp reload                   # 丟掉快取中的 MCP 程序，下一個回合會用新版重新啟動
                                      # 沒生效的話改用 openclaw gateway restart

# probe 只能在 Gateway 停止時執行（見 1.5）
openclaw gateway stop
openclaw mcp probe deviceon           # 工具數量要符合新版
openclaw gateway start
```

最後重新啟動寵物：右鍵 →「結束」，再從應用程式選單開啟。

### 2.3 依改動內容要多做的事

| 新版改了什麼 | 要做什麼 |
|---|---|
| 只改工具內部邏輯 | 照 2.2 做就好 |
| 新增**唯讀**工具 | 不用改權限，pet-deviceon 的 `deviceon__*` 已經涵蓋。寵物的處理過程面板會先用原始名稱顯示在「其他」分類；要中文名稱的話，在 `src/renderer/process.js` 的 `TOOLS` 加一行 |
| 新增**會改變設備**的工具 | ⚠ **最重要**。一定要沿用「`request_*` 發 token → `confirm_action` 執行」的模式，核准 plugin 才攔得到。會直接改設備、不經過 `confirm_action` 的工具**完全不受核准管制**，上線前必須在 pet-deviceon 的 `tools.deny` 擋掉 |
| `confirm_action`、token 或 `request_*` 的回傳格式改變 | 核准 plugin 是從 `request_*` 的回傳結果取出 `confirm_token`、`action`、`summary`。格式變了可能抓不到，這時 plugin 會把 `confirm_action` 擋下（安全，但動作做不了）。一定要跑 2.4 的核准測試 |
| 新增 toolset | `openclaw config set mcp.servers.deviceon.env.DEVICEON_TOOLSETS "common,diagnose,control,logs,remote,rules,<新名稱>"`，再 `openclaw mcp reload` |
| 新增環境變數 | `openclaw config set mcp.servers.deviceon.env.<名稱> <值>`，再 `openclaw mcp reload`。**絕對不要加 `DEVICEON_AUTO_CONFIRM`** |
| 帳號、密碼、Portal 網址 | 同上，改完要再重新啟動寵物（寵物的監控程序沿用同一組設定） |
| `list_devices` / `list_device_events` 的輸出格式改變 | 寵物的監控與紅點依賴這兩個工具的格式（`src/main/deviceon/provider.js`），要一起調整 |
| 有工具會跑超過 10 分鐘 | 調高 `mcp.servers.deviceon.requestTimeoutMs`（目前 660000），以及寵物「⚙ 設定」頁的「單次處理上限」 |

### 2.4 更新後驗收

| # | 檢查 | 預期 |
|---|---|---|
| 1 | `openclaw mcp probe deviceon`（要先 `gateway stop`，完成後 `gateway start`，見 1.5） | 工具清單符合新版 |
| 2 | 在寵物上問「目前連接幾台設備？」 | 正常回答（代表寵物的監控程序已經載入新版） |
| 3 | 問「<設備> 現在狀況如何？」 | 處理過程面板正常顯示每一步 |
| 4 | 這次有改到 `request_*`、`confirm_action` 或 token 時：要求建立一條不會觸發的測試告警規則 | 跳出核准卡片。先按「拒絕」確認沒有執行；需要時再測「允許」，測完把規則刪掉 |

### 2.5 退回舊版

```bash
cd /home/advantech/workspace/deviceon-mcp-server
git checkout <2.1 記下的版本>
.venv/bin/pip install -e ".[dev]"     # 相依套件有變過才需要
openclaw mcp reload
# 重新啟動寵物
```

---

## 3. 解除安裝

依需要選擇層級。**每一層都包含前一層。**

| 層級 | 移除內容 | 什麼時候用 |
|---|---|---|
| 3.1 | 只移除桌面寵物 | 保留 OpenClaw 和 DeviceOn 整合給其他用途 |
| 3.2 | 再移除 DeviceOn 整合（agent、MCP、plugin、mcp-server） | 保留 OpenClaw 本身 |
| 3.3 | 再移除 OpenClaw（和 Node.js） | 整台機器不再使用 |

### 3.1 移除桌面寵物

```bash
# 1. 關閉自動啟動：在寵物「⚙ 設定」取消勾選，或直接刪除
rm -f ~/.config/autostart/openclaw-desktop-pet.desktop

# 2. 結束寵物：右鍵 →「結束」

# 3. 移除程式（deb 會一併移除指令連結與 AppArmor 設定檔）
sudo apt remove openclaw-desktop-pet
#    AppImage 版：直接刪除 .AppImage 檔

# 4. 刪除設定與歷史紀錄（不需要保留的話）
rm -rf ~/.config/openclaw-desktop-pet
```

### 3.2 移除 DeviceOn 整合（保留 OpenClaw）

```bash
# 0. 先備份
tar czf ~/openclaw-backup-$(date +%Y%m%d).tar.gz -C ~ --exclude=.openclaw/cache .openclaw

# 1. 刪除寵物專用 agent（會一併清掉它的 workspace 與 session 資料）
openclaw agents delete pet-deviceon

# 2. 移除 DeviceOn MCP server（DeviceOn 帳密會從 openclaw.json 移除）
openclaw mcp unset deviceon

# 3. 移除核准 plugin：先改設定，再刪檔案
#    （順序不能反過來：load.paths 指向不存在的目錄時，整份設定會被判定無效）
openclaw config get plugins.load.paths
openclaw config unset plugins.entries.deviceon-confirm-gate
openclaw config unset plugins.load.paths   # 只有這一個路徑時；有其他路徑的話，改用 config patch 寫入剩下的路徑
openclaw gateway restart
rm -rf ~/.openclaw/plugins-local/deviceon-confirm-gate

# 4. 刪除追蹤紀錄
rm -rf ~/.openclaw/logs/deviceon-trace ~/.openclaw/logs/deviceon-gate-debug.log

# 5.（選用）沒有其他程式使用的話，關閉 OpenAI 相容端點
openclaw config set gateway.http.endpoints.chatCompletions.enabled false
openclaw gateway restart

# 6. 刪除 deviceon-mcp-server（含 venv）
rm -rf /home/advantech/workspace/deviceon-mcp-server
```

確認：`openclaw agents list` 沒有 `pet-deviceon`；`openclaw mcp list` 沒有 `deviceon`；`openclaw plugins list` 沒有 `deviceon-confirm-gate`。

### 3.3 移除 OpenClaw（與 Node.js）

```bash
# 1. 先預覽會刪除什麼
openclaw uninstall --dry-run --all

# 2. 移除 Gateway 服務、狀態、設定與 workspace（要保留的 workspace 請先搬到 ~/.openclaw 以外）
openclaw uninstall --all

# 3. 移除 CLI
sudo npm uninstall -g openclaw

# 4. 確認服務已移除
systemctl --user status openclaw-gateway.service     # 應顯示找不到這個服務

# 5.（選用）移除 Node.js，以及 NodeSource 套件來源
sudo apt remove nodejs
sudo rm -f /etc/apt/sources.list.d/nodesource.sources
```

`openclaw uninstall` 失敗、但服務還在跑時：先 `openclaw gateway stop` 再 `openclaw gateway uninstall`，確認服務已停止後，才手動 `rm -rf ~/.openclaw`。

---

## 附錄 A：檔案位置

| 內容 | 位置 |
|---|---|
| OpenClaw 設定（含 token、DeviceOn 帳密） | `~/.openclaw/openclaw.json` |
| Gateway 服務 | systemd 使用者服務 `openclaw-gateway.service` |
| 核准 plugin | `~/.openclaw/plugins-local/deviceon-confirm-gate/` |
| pet-deviceon workspace（AGENTS.md） | `~/.openclaw/workspace-pet-deviceon/` |
| 處理過程追蹤（保留 2 天） | `~/.openclaw/logs/deviceon-trace/` |
| 寵物設定、歷史紀錄 | `~/.config/openclaw-desktop-pet/` |
| 寵物自動啟動 | `~/.config/autostart/openclaw-desktop-pet.desktop` |
| 寵物程式（deb） | `/opt/OpenClaw Desktop Pet/` |

## 附錄 B：專案裡的安裝用檔案

| 檔案 | 用途 |
|---|---|
| `openclaw-setup/gateway.json5` | Gateway 設定：開啟 OpenAI 相容端點、只聽本機 |
| `openclaw-setup/deviceon-mcp.example.json5` | DeviceOn MCP server 設定範本（複製到專案外再填帳密） |
| `openclaw-setup/pet-deviceon.agent.json5` | pet-deviceon 的身分與工具權限 |
| `openclaw-setup/pet-deviceon.AGENTS.md` | pet-deviceon 的行為規範（確認流程、回報格式） |
| `openclaw-plugins/install.sh` | 安裝核准 plugin 到私人目錄 |
