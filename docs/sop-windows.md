# Windows 安裝、更新與解除安裝 SOP：DeviceOn 小幫手

這份文件說明怎麼在一台 **Windows 10/11** 電腦上，從零安裝整套「DeviceOn 小幫手」（桌面寵物 × OpenClaw × DeviceOn MCP）、怎麼更新 DeviceOn MCP server，以及怎麼把它移除乾淨。

> ⚠ **尚未在 Windows 實機驗證。** 步驟是依 OpenClaw 官方文件與本專案程式碼整理的，指令和 Ubuntu 版（已實機驗證）對應。
> 第一次照做時，請把結果記在 [附錄 C：Windows 首次安裝回報](#附錄-cwindows-首次安裝回報)。

- Ubuntu 版請看 [sop-ubuntu.md](sop-ubuntu.md)。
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
3. Gateway 只聽本機（`bind: loopback`）。`%USERPROFILE%\.openclaw\openclaw.json` 只能讓自己的帳號讀（裡面有 token 和 DeviceOn 帳密）。
4. 填了帳密的設定檔不要放進專案資料夾，也不要進版控；套用後刪掉。

### 0.4 路徑代號與執行環境

以下用 **PowerShell**、一般使用者執行。需要系統管理員的步驟會特別標出。

| 代號 | 範例 |
|---|---|
| `<PET>` | `C:\work\desktop-pet`（本專案） |
| `<MCP>` | `C:\work\deviceon-mcp-server` |

PowerShell 如果顯示「已停用執行指令碼」，**不要改執行原則**，改用 npm 附的 `openclaw.cmd`：

```powershell
& "$env:APPDATA\npm\openclaw.cmd" --version
```

之後所有 `openclaw` 指令都可以用這個方式執行。

---

## 1. 安裝

### 1.1 安裝 Node.js 24 與 Python

```powershell
winget install OpenJS.NodeJS.LTS     # 或到 nodejs.org 下載 24.x 安裝程式
winget install Python.Python.3.12
# 重新開一個 PowerShell 視窗，讓 PATH 生效
node --version                       # 要 >= v24.16.0
py --version                         # 要 >= 3.10
```

LTS 版本如果低於 24.16，請到 nodejs.org 下載 24.x 的安裝程式。

### 1.2 安裝 OpenClaw 與 Gateway 服務

```powershell
npm install -g openclaw@2026.11.13
openclaw --version
openclaw onboard                     # 設定模型來源、Gateway token
openclaw gateway install             # 註冊成工作排程器的工作「OpenClaw Gateway」
openclaw gateway status --json
```

- 希望 Gateway 在登入 Windows 之前就啟動：用**系統管理員**身分開 PowerShell，以實際的使用者帳號執行 `openclaw gateway install`。
- 官方也提供安裝腳本 `iwr -useb https://openclaw.ai/install.ps1 | iex` 和 Windows Hub。但本 SOP 用 npm 固定版本，跟 Ubuntu 驗證過的版本一致。

套用寵物需要的 Gateway 設定（開啟 OpenAI 相容端點、只聽本機）：

```powershell
cd <PET>
openclaw config patch --file openclaw-setup\gateway.json5
openclaw gateway restart
```

### 1.3 安裝核准 plugin（在註冊 MCP 之前）

```powershell
cd <PET>
powershell -ExecutionPolicy Bypass -File openclaw-plugins\install.ps1
# 複製到 %USERPROFILE%\.openclaw\plugins-local\deviceon-confirm-gate，並把權限限縮為目前使用者、SYSTEM、Administrators

$p = "$env:USERPROFILE\.openclaw\plugins-local\deviceon-confirm-gate" -replace '\\','/'
@"
{ plugins: {
    load: { paths: ["$p"] },
    entries: { "deviceon-confirm-gate": { enabled: true } }
} }
"@ | openclaw config patch --stdin
openclaw gateway restart
openclaw plugins inspect deviceon-confirm-gate
```

路徑用正斜線，在 JSON 裡就不用跳脫反斜線。

**預期結果**：`Status: enabled`，`--json` 裡的 `status` 是 `loaded`。以下兩點是正常的，不用處理：
- 「can't verify where this plugin came from」警告：本機安裝的 plugin 都會有。**不要**為了消除它去設定 `plugins.allow`，那是白名單，設了之後名單外的 plugin 會全部停用。
- `hookCount = 0`：這是 CLI 端的誤報。hook 是否真的生效，在 1.8 用處理過程面板確認。

注意事項：
- `load.paths` 是陣列，patch 時會**整個取代**。原本已經有其他路徑的話，要一起寫進去（先用 `openclaw config get plugins.load.paths` 看）。
- **不能直接從專案資料夾載入**：任何人都能改的路徑，OpenClaw 會拒絕載入。所以一定要用 `install.ps1` 複製到私人目錄。
- **不要停用後再重新啟用這個 plugin**。新版 OpenClaw 會要求重新同意權限（`openclaw plugins enable deviceon-confirm-gate --accept-capabilities`）。
- 修改 plugin 原始碼後：重跑 `install.ps1`，再 `openclaw gateway restart`。

### 1.4 安裝 deviceon-mcp-server

```powershell
cd <MCP>
py -m venv .venv
.venv\Scripts\pip install -e ".[dev]"
.venv\Scripts\python -m pytest       # 不需要連 DeviceOn，預期全部通過
.venv\Scripts\python -m deviceon_mcp --help
```

### 1.5 把 DeviceOn MCP 註冊到 OpenClaw

```powershell
Copy-Item <PET>\openclaw-setup\deviceon-mcp.example.json5 $env:USERPROFILE\deviceon-mcp.json5
notepad $env:USERPROFILE\deviceon-mcp.json5
# command 填 "<MCP>/.venv/Scripts/python.exe"，例如 "C:/work/deviceon-mcp-server/.venv/Scripts/python.exe"
# cwd     填 "<MCP>"，例如 "C:/work/deviceon-mcp-server"（都用正斜線）
# 再填 Portal 網址、JWT（或帳號密碼）
Test-Path <MCP>\.venv\Scripts\python.exe   # 先確認 command 要填的檔案真的存在，要顯示 True

openclaw config patch --file $env:USERPROFILE\deviceon-mcp.json5
Remove-Item $env:USERPROFILE\deviceon-mcp.json5     # 內容已經寫進 openclaw.json，這份不要留著

# mcp probe 只能在 Gateway 停止時執行，所以先停、probe 完再啟動
openclaw gateway stop
openclaw mcp probe deviceon          # 預期：deviceon: 27 tools
openclaw gateway start
openclaw gateway status              # 確認 Gateway 又在跑了

icacls "$env:USERPROFILE\.openclaw\openclaw.json"   # 確認只有自己的帳號（與 SYSTEM、Administrators）能存取
```

- **範本註解裡的路徑只是範例**，`command` 和 `cwd` 一定要改成 1.4 實際建立 venv 的位置。填錯的話 probe 會出現 `spawn … ENOENT`，這時用 `openclaw config set mcp.servers.deviceon.command <正確路徑>` 修正，再重新 probe。
- **`openclaw mcp probe` 只能離線執行**（Ubuntu 上 OpenClaw 2026.11.13 實測）。Gateway 還在跑時會出現 `Cannot admit mcp.probe … This command is offline-only`，這不是錯誤，也沒有改到任何東西，照上面先 `gateway stop` 再 probe 就好。probe 完一定要 `gateway start`，否則寵物連不到 OpenClaw。
- 一定要用 `python.exe -m deviceon_mcp` 啟動，**不要**改用 `deviceon-mcp.exe`。執行中的 exe 會被鎖住，之後更新套件會失敗。
- `requestTimeoutMs` 要保留 660000。OpenClaw 預設只有 60 秒，長時間的診斷（最長 600 秒）會被中斷。
- 自簽憑證要在 `env` 加 `DEVICEON_VERIFY_TLS: "false"`。

### 1.6 建立寵物專用 agent `pet-deviceon`

```powershell
openclaw agents add pet-deviceon --non-interactive `
  --workspace "$env:USERPROFILE\.openclaw\workspace-pet-deviceon" `
  --model <provider>/<model>                       # 用 0.2 記下的模型 id
Remove-Item "$env:USERPROFILE\.openclaw\workspace-pet-deviceon\BOOTSTRAP.md" -ErrorAction SilentlyContinue

cd <PET>
Copy-Item openclaw-setup\pet-deviceon.AGENTS.md "$env:USERPROFILE\.openclaw\workspace-pet-deviceon\AGENTS.md"
openclaw config patch --file openclaw-setup\pet-deviceon.agent.json5
openclaw gateway restart
openclaw agents list
```

- `pet-deviceon.agent.json5`：只允許 `deviceon__*` 工具，拒絕 exec、檔案、網路等工具。
- `pet-deviceon.AGENTS.md`：要求 agent 直接呼叫 `confirm_action`，由寵物彈出卡片讓你確認，而不是先在對話裡問一次。另外也規定回覆的第一行要寫結論。
- 其他 agent（例如 `main`）如果不該操作設備，在它們的 `tools.deny` 加上 `deviceon__*`。就算沒加，它們呼叫 `confirm_action` 時一樣會被 plugin 攔下要求核准。

### 1.7 安裝桌面寵物

Windows 安裝檔要在 Windows 上建置：

```powershell
cd <PET>
npm ci
npm run dist:win                     # 產生 dist\openclaw-desktop-pet-0.1.0-x64.exe（NSIS 安裝精靈）
```

執行安裝檔，依精靈完成安裝（可以選安裝位置，不需要系統管理員）。之後從開始功能表開啟「OpenClaw Desktop Pet」。

寵物的需求：
- 系統要有 `node` ≥ 22.19，而且在 PATH 裡（1.1 已經裝了）。核准端子程序用的是系統的 node。
- 安裝版預設是 DeviceOn 模式。設定和歷史紀錄放在 `%APPDATA%\openclaw-desktop-pet\`。

### 1.8 驗收

| # | 檢查 | 預期 |
|---|---|---|
| 1 | 右鍵點寵物 | 選單顯示「核准端：已連線 OpenClaw」 |
| 2 | 問「目前連接幾台設備？」 | 幾秒內回答（寵物直接回答，不經過 LLM） |
| 3 | 問「<設備> 現在狀況如何？」 | 回覆上方出現「處理過程」面板，展開可以看到每一步（這代表 plugin 的 hook 在 Gateway 裡有生效） |
| 4 | 要求「替 <測試設備> 建立一條不會觸發的測試告警規則」 | 跳出核准卡片。按「拒絕」後設備沒有變更；再做一次按「允許」，規則才會建立 |
| 5 | 測完請它刪除剛才的測試規則 | 跳出卡片，允許後規則移除 |
| 6 | 寵物「⚙ 設定」頁 → 勾選「登入桌面時自動啟動」（選用） | 在「設定 → 應用程式 → 啟動」裡看得到這個程式 |

> 允許前一定要看卡片的摘要。設定告警規則時，agent 可能會**取代同一個感測器上原本的規則**（摘要裡有 `replaces`）。

### 1.9 故障排除與注意事項

| 現象 | 原因與處理 |
|---|---|
| 選單顯示「⚠ 核准端：連不到 OpenClaw」 | Gateway 沒在跑（`openclaw gateway status`），或者系統沒有 node ≥ 22.19（或不在 PATH 裡） |
| agent 回報「Plugin approval unavailable (no approval route)」 | 寵物沒開，或核准端沒連上。動作沒有執行，設備不變 |
| 沒有出現「處理過程」面板 | plugin 沒有在 Gateway 裡載入。重新做 1.3，再 `openclaw gateway restart` |
| probe 出現 `Cannot admit mcp.probe … offline-only` | Gateway 還在跑。先 `openclaw gateway stop`，probe 完再 `openclaw gateway start`（見 1.5） |
| probe 出現 `spawn … ENOENT` | `command` 指向不存在的 python.exe，常見原因是照抄了範本的範例路徑。用 `openclaw config set mcp.servers.deviceon.command "<MCP>/.venv/Scripts/python.exe"` 修正（正斜線） |
| `openclaw mcp probe deviceon` 其他失敗 | 檢查 `cwd`（正斜線）、Portal 網址與帳密；自簽憑證見 1.5 |
| 工作排程器的「OpenClaw Gateway」被停用 | `openclaw gateway status` 會提示，照提示處理 |
| 點擊穿透有問題（點不到寵物後面的視窗） | 請記錄 Windows 版本與顯示縮放比例，填到附錄 C |
| 防毒軟體攔截 Gateway 或 node 子程序 | 放行後，在附錄 C 記錄偵測名稱 |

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

**有改到 `pyproject.toml`（要重裝套件）時**，先停掉所有用到 deviceon-mcp 的程序，否則檔案可能被鎖住、安裝失敗：

```powershell
# 1. 寵物：右鍵 →「結束」
# 2. 停掉 Gateway（OpenClaw 啟動的 deviceon-mcp 程序會一起結束）
openclaw gateway stop

cd <MCP>
git log --oneline -1                 # 記下目前版本
git pull                             # 或用其他方式覆蓋原始碼
.venv\Scripts\pip install -e ".[dev]"
.venv\Scripts\python -m pytest

openclaw mcp probe deviceon          # Gateway 停止時才能 probe；工具數量要符合新版
openclaw gateway start
# 3. 從開始功能表重新開啟寵物
```

**只改了 `.py`、不用重裝套件時**，更新本身不用停 Gateway，只有 probe 時要短暫停一下：

```powershell
cd <MCP>
git log --oneline -1
git pull
.venv\Scripts\python -m pytest
openclaw mcp reload                  # 丟掉快取中的 MCP 程序，下一個回合會用新版重新啟動

# probe 只能在 Gateway 停止時執行（見 1.5）
openclaw gateway stop
openclaw mcp probe deviceon
openclaw gateway start
# 重新啟動寵物：右鍵 →「結束」，再從開始功能表開啟
```

安裝失敗，之後出現 `ModuleNotFoundError: No module named 'deviceon_mcp'`：確認寵物與 Gateway 都已結束，再執行一次 `.venv\Scripts\pip install -e ".[dev]"`。

### 2.3 依改動內容要多做的事

| 新版改了什麼 | 要做什麼 |
|---|---|
| 只改工具內部邏輯 | 照 2.2 做就好 |
| 新增**唯讀**工具 | 不用改權限，pet-deviceon 的 `deviceon__*` 已經涵蓋。寵物的處理過程面板會先用原始名稱顯示在「其他」分類；要中文名稱的話，在 `src\renderer\process.js` 的 `TOOLS` 加一行 |
| 新增**會改變設備**的工具 | ⚠ **最重要**。一定要沿用「`request_*` 發 token → `confirm_action` 執行」的模式，核准 plugin 才攔得到。會直接改設備、不經過 `confirm_action` 的工具**完全不受核准管制**，上線前必須在 pet-deviceon 的 `tools.deny` 擋掉 |
| `confirm_action`、token 或 `request_*` 的回傳格式改變 | 核准 plugin 是從 `request_*` 的回傳結果取出 `confirm_token`、`action`、`summary`。格式變了可能抓不到，這時 plugin 會把 `confirm_action` 擋下（安全，但動作做不了）。一定要跑 2.4 的核准測試 |
| 新增 toolset | `openclaw config set mcp.servers.deviceon.env.DEVICEON_TOOLSETS "common,diagnose,control,logs,remote,rules,<新名稱>"`，再 `openclaw mcp reload` |
| 新增環境變數 | `openclaw config set mcp.servers.deviceon.env.<名稱> <值>`，再 `openclaw mcp reload`。**絕對不要加 `DEVICEON_AUTO_CONFIRM`** |
| 帳號、密碼、Portal 網址 | 同上，改完要再重新啟動寵物（寵物的監控程序沿用同一組設定） |
| `list_devices` / `list_device_events` 的輸出格式改變 | 寵物的監控與紅點依賴這兩個工具的格式（`src\main\deviceon\provider.js`），要一起調整 |
| 有工具會跑超過 10 分鐘 | 調高 `mcp.servers.deviceon.requestTimeoutMs`（目前 660000），以及寵物「⚙ 設定」頁的「單次處理上限」 |

### 2.4 更新後驗收

| # | 檢查 | 預期 |
|---|---|---|
| 1 | `openclaw mcp probe deviceon`（要先 `gateway stop`，完成後 `gateway start`，見 1.5） | 工具清單符合新版 |
| 2 | 在寵物上問「目前連接幾台設備？」 | 正常回答（代表寵物的監控程序已經載入新版） |
| 3 | 問「<設備> 現在狀況如何？」 | 處理過程面板正常顯示每一步 |
| 4 | 這次有改到 `request_*`、`confirm_action` 或 token 時：要求建立一條不會觸發的測試告警規則 | 跳出核准卡片。先按「拒絕」確認沒有執行；需要時再測「允許」，測完把規則刪掉 |

### 2.5 退回舊版

```powershell
# 相依套件有變過時，先依 2.2 停掉寵物與 Gateway
cd <MCP>
git checkout <2.1 記下的版本>
.venv\Scripts\pip install -e ".[dev]"   # 相依套件有變過才需要
openclaw gateway start                 # 有停掉 Gateway 時；沒停的話改用 openclaw mcp reload
# 重新啟動寵物
```

---

## 3. 解除安裝

依需要選擇層級。**每一層都包含前一層。**

| 層級 | 移除內容 | 什麼時候用 |
|---|---|---|
| 3.1 | 只移除桌面寵物 | 保留 OpenClaw 和 DeviceOn 整合給其他用途 |
| 3.2 | 再移除 DeviceOn 整合（agent、MCP、plugin、mcp-server） | 保留 OpenClaw 本身 |
| 3.3 | 再移除 OpenClaw（和 Node.js、Python） | 整台機器不再使用 |

### 3.1 移除桌面寵物

1. 在寵物「⚙ 設定」**取消勾選**「登入桌面時自動啟動」。解除安裝程式不一定會清掉這個登入啟動項目，所以要先取消。
2. 右鍵點寵物 →「結束」。
3. 「設定 → 應用程式 → 已安裝的應用程式」→「OpenClaw Desktop Pet」→ 解除安裝。
4. 刪除設定與歷史紀錄（不需要保留的話）：
   ```powershell
   Remove-Item -Recurse -Force "$env:APPDATA\openclaw-desktop-pet"
   ```

### 3.2 移除 DeviceOn 整合（保留 OpenClaw）

```powershell
# 0. 先備份
Compress-Archive -Path "$env:USERPROFILE\.openclaw\*" -DestinationPath "$env:USERPROFILE\openclaw-backup-$(Get-Date -Format yyyyMMdd).zip"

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
Remove-Item -Recurse -Force "$env:USERPROFILE\.openclaw\plugins-local\deviceon-confirm-gate"

# 4. 刪除追蹤紀錄
Remove-Item -Recurse -Force "$env:USERPROFILE\.openclaw\logs\deviceon-trace" -ErrorAction SilentlyContinue
Remove-Item -Force "$env:USERPROFILE\.openclaw\logs\deviceon-gate-debug.log" -ErrorAction SilentlyContinue

# 5.（選用）沒有其他程式使用的話，關閉 OpenAI 相容端點
openclaw config set gateway.http.endpoints.chatCompletions.enabled false
openclaw gateway restart

# 6. 刪除 deviceon-mcp-server（含 venv）
Remove-Item -Recurse -Force <MCP>
```

確認：`openclaw agents list` 沒有 `pet-deviceon`；`openclaw mcp list` 沒有 `deviceon`；`openclaw plugins list` 沒有 `deviceon-confirm-gate`。

### 3.3 移除 OpenClaw（與 Node.js、Python）

```powershell
# 1. 先預覽會刪除什麼
openclaw uninstall --dry-run --all

# 2. 移除工作排程器的「OpenClaw Gateway」、狀態、設定與 workspace
#    （要保留的 workspace 請先搬到 %USERPROFILE%\.openclaw 以外）
openclaw uninstall --all

# 3. 移除 CLI
npm uninstall -g openclaw

# 4. 確認服務已移除
schtasks /Query /TN "OpenClaw Gateway"   # 應顯示找不到這個工作

# 5.（選用）
winget uninstall OpenJS.NodeJS.LTS
winget uninstall Python.Python.3.12
```

服務移除失敗時：先 `openclaw gateway stop` 再 `openclaw gateway uninstall`，確認服務已停止後，才手動刪除 `%USERPROFILE%\.openclaw`。

---

## 附錄 A：檔案位置

| 內容 | 位置 |
|---|---|
| OpenClaw 設定（含 token、DeviceOn 帳密） | `%USERPROFILE%\.openclaw\openclaw.json` |
| Gateway 服務 | 工作排程器「OpenClaw Gateway」 |
| 核准 plugin | `%USERPROFILE%\.openclaw\plugins-local\deviceon-confirm-gate\` |
| pet-deviceon workspace（AGENTS.md） | `%USERPROFILE%\.openclaw\workspace-pet-deviceon\` |
| 處理過程追蹤（保留 2 天） | `%USERPROFILE%\.openclaw\logs\deviceon-trace\` |
| 寵物設定、歷史紀錄 | `%APPDATA%\openclaw-desktop-pet\` |
| 寵物自動啟動 | 登入啟動項目（設定 → 應用程式 → 啟動） |
| 寵物程式 | 安裝時選的位置（預設在 `%LOCALAPPDATA%\Programs\`） |

## 附錄 B：專案裡的安裝用檔案

| 檔案 | 用途 |
|---|---|
| `openclaw-setup\gateway.json5` | Gateway 設定：開啟 OpenAI 相容端點、只聽本機 |
| `openclaw-setup\deviceon-mcp.example.json5` | DeviceOn MCP server 設定範本（複製到專案外再填帳密） |
| `openclaw-setup\pet-deviceon.agent.json5` | pet-deviceon 的身分與工具權限 |
| `openclaw-setup\pet-deviceon.AGENTS.md` | pet-deviceon 的行為規範（確認流程、回報格式） |
| `openclaw-plugins\install.ps1` | 安裝核准 plugin 到私人目錄，並限縮權限 |

## 附錄 C：Windows 首次安裝回報

第一次在 Windows 照這份文件安裝時，請填寫以下內容，並把需要修正的指令回饋到本文件。

| 項目 | 結果 |
|---|---|
| Windows 版本 / 日期 / 執行人 | |
| 1.1～1.6 是否需要調整指令 | |
| `install.ps1` 的權限設定是否成功、plugin 是否載入 | |
| 1.8 驗收 1～6 結果 | |
| 透明視窗、點擊穿透、系統匣、通知是否正常 | |
| 2.2 更新流程是否順利 | |
