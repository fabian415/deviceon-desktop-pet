# OpenClaw 小幫手 — Desktop Pet

一隻坐在伺服器上的紅色小龍蝦，常駐在桌面右下角。它幫你盯著 DeviceOn 上的設備：有告警或離線時主動提醒，
你可以直接用中文請它查狀況、診斷或處理。**只有在真的要改變設備（DeviceOn `confirm_action`）時，它才會請你按「允許」**；
查詢、診斷都不會打擾你。

- 安裝、更新 MCP server、解除安裝：[Ubuntu 版](docs/sop-ubuntu.md)／[Windows 版](docs/sop-windows.md)
- 設計背景、驗證紀錄、OpenClaw 升級：[docs/deviceon-openclaw-sop.md](docs/deviceon-openclaw-sop.md)

## 需要什麼

監控 DeviceOn 設備，對話與處理交給 OpenClaw 的 `pet-deviceon` agent。需要 OpenClaw Gateway、deviceon-mcp、`deviceon-confirm-gate` plugin（SOP Phase 0～4）。
（舊版的 `mock` 假資料模式已移除。）

## 快速開始

```bash
npm install
npm start        # 一般啟動
npm run dev      # 同時開 DevTools
```

從沒有圖形環境的終端機（例如 SSH）啟動時，要補上桌面環境變數：

```bash
DISPLAY=:0 XAUTHORITY=/run/user/1000/.mutter-Xwaylandauth.* \
DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/1000/bus npm start
```

### 停止小幫手

任選一種：

- 右鍵寵物／系統匣圖示 →「結束小幫手」
- 對話框「⚙ 設定」→「服務」→「結束小幫手」（按兩次確認）
- 命令列：開發版 `npm run stop`，安裝版 `openclaw-desktop-pet --quit`（通知執行中的那一個結束；沒有在執行就直接離開）

只結束 `scripts/dev.js` 不會關掉寵物。

- **左鍵點寵物**：打開／關閉小幫手（不會自動帶入指令；要帶入處理指令請點提示泡泡或系統通知）
- **拖曳寵物**：移動位置
- **右鍵寵物／系統匣圖示**：選單（連線狀態、核准端狀態、開始新對話、立即回報狀態、清除所有提醒、歷史紀錄、設定、隱藏、結束小幫手）
- **對話框右上角**：「🧩 技能」看技能、啟用定時巡檢；「🕘 歷史」看處理紀錄；「⚙ 設定」改設定；按「← 回到對話」或 Esc 回到對話

## 安裝版（打包）

```bash
npm run dist       # 產生 dist/openclaw-desktop-pet_<版本>_amd64.deb 和 dist/openclaw-desktop-pet-<版本>-x86_64.AppImage
npm run pack       # 只產生 dist/linux-unpacked/（不做安裝檔，測試用）
npm run dist:win   # Windows 安裝檔（需要在 Windows 上建置）
```

- **deb（建議）**：`sudo apt install ./dist/openclaw-desktop-pet_0.1.0_amd64.deb`，從應用程式選單開啟「OpenClaw 小幫手」。安裝時會設定 chrome-sandbox 權限並安裝 Ubuntu 24 的 AppArmor 設定檔。
- **AppImage**：不用安裝，但要加參數執行：`./openclaw-desktop-pet-0.1.0-x86_64.AppImage --no-sandbox`（Ubuntu 22.04 以後要先 `sudo apt install libfuse2`）。
- 安裝版仍然需要本機的 OpenClaw、系統的 Node ≥ 22.19（核准端用）和 `~/.openclaw/openclaw.json`；打包內容只有寵物本身，不含 OpenClaw plugin。
- 安裝版和 `npm start` 共用同一個資料夾 `~/.config/openclaw-desktop-pet/`（設定、歷史紀錄）。
- 預設設定來自打包時專案的 `config.json`。

## 歷史紀錄與設定

**歷史紀錄**：每次交給 agent 處理的對話完成後記一筆，存在 `~/.config/openclaw-desktop-pet/history.jsonl`（權限 600，最多 500 筆）。
- 每筆包含：時間、設備、你的要求、結果（已解決／未解決／已取消／查詢／錯誤）、完整回覆、耗時，以及當時的處理過程（每一步的結果只留前 1500 字）。
- 可以搜尋、依結果篩選；按「帶入再問一次」會把原本的要求填回輸入框。
- 數量、狀態這類寵物直接回答的快速查詢不會記錄。

**設定**分成四塊：

- **DeviceOn 連線**：server 網址、帳號、密碼、是否驗證 TLS 憑證。
  - 存在 `~/.openclaw/openclaw.json` 的 `mcp.servers.deviceon.env`（小幫手的監控和 OpenClaw agent 共用同一份），透過 `openclaw config patch --stdin` 寫入：帳密走 stdin、不出現在命令列，OpenClaw 會先驗證格式。
  - 密碼不會回傳到畫面上；留空 = 沿用目前的密碼。原本用 `DEVICEON_TOKEN` 的話，輸入新密碼後會改用帳號密碼登入（移除 token）。
  - 「測試連線」用畫面上的值啟動一個臨時的唯讀 deviceon-mcp 查設備清單，不會寫入任何設定。
  - 「儲存並重新啟動服務」：寫入 → `openclaw daemon restart` 重啟 Gateway → 小幫手自己重新啟動。
- **一般／對話框大小／OpenClaw／監控**：輪詢與回報間隔、系統通知、對話框大小、agent 名稱等。會檢查數值範圍，存到 `~/.config/openclaw-desktop-pet/config.json`（權限 600），按「立即重新啟動」後套用。
  - 「登入桌面時自動啟動小幫手」立即生效：Linux 會寫入 `~/.config/autostart/openclaw-desktop-pet.desktop`（延遲 15 秒啟動，讓 OpenClaw Gateway 先起來）；Windows／macOS 用系統的登入項目。
- **服務**：「重新啟動服務」（OpenClaw Gateway＋小幫手）、「結束小幫手」。
- OpenClaw Gateway token 不在設定頁裡，沿用 `~/.openclaw/openclaw.json`。

## DeviceOn 模式怎麼運作

```
DeviceOn 告警／離線 ──► 泡泡「⚠ DESKTOP-MT3CC6E 的記憶體現在 71，超出告警門檻（> 10）」＋ 系統通知 ＋ 紅點
        │
   點泡泡 → 對話框帶入「幫我處理 DESKTOP-MT3CC6E」→ 使用者按送出
        ▼
OpenClaw pet-deviceon 自動查詢、診斷（不問你）── 對話框的「處理過程」即時顯示每一步
        ▼ agent 呼叫 confirm_action（要改變設備）
核准卡片：動作、摘要、警示、倒數 ──► [允許執行] [拒絕]
        ▼
✅ 已解決：泡泡「… 👍」，該設備的提醒自動清除
❌ 未解決／需要人工：泡泡提醒，可以重新處理
⛔ 拒絕／逾時：動作沒有執行，設備不變
```

### 支援的問法

| 問法 | 誰回答 | 會不會請你確認 |
|---|---|---|
| 目前連接幾台設備？／哪台有問題？／設備狀態怎麼樣？ | 寵物用監控快取直接回答（秒回） | 不會 |
| `<設備>` 現在狀況如何？／幫我看一下 `<設備>` 最近是不是怪怪的 | agent（只用讀取、診斷工具） | 不會 |
| 幫我處理 `<設備>`／`<設備>` 的程式卡住了／`<設備>` 記憶體超過 85% 通知我 | agent | 只有真的要執行 `confirm_action` 時才會，每個動作確認一次 |

### 確認關卡

確認不靠模型自律，有兩道系統強制的關卡：

1. **OpenClaw plugin `deviceon-confirm-gate`**：攔下每一次 `confirm_action`，要求人工核准。寵物沒開、沒人按、逾時（240 秒）都一律擋下；對話中說「不用問我」也沒用。
2. **DeviceOn 一次性 token**：`confirm_action` 只收 `request_*` 發出的 token，5 分鐘失效。

寵物用一條對 Gateway 的 WebSocket 長連線當核准端（`src/main/openclaw/approver-bridge.mjs`，由系統的 node ≥ 22.19 執行，因為官方 client 不支援 Electron 內建的 Node 20）。OpenClaw 2026.11 起，沒有連線中的核准端時，核准請求會立刻被取消。細節見 SOP 6.3 和 Phase 8。

### 處理過程

agent 呼叫 DeviceOn 工具的每一步，都會出現在回覆上方的「處理過程」面板，預設收合：

- **收合**：只有一行摘要（幾個步驟、幾個未成功、用時）；處理中會顯示「正在：…」。
- **展開**：依類別分組（設備查詢、診斷分析、日誌與事件、告警規則、操作申請、核准與執行），每一步顯示狀態與耗時。
- **點開某一步**：工具名稱、參數、結果。

資料來自 plugin 寫的 `~/.openclaw/logs/deviceon-trace/*.jsonl`（token 已遮蔽、權限 600、保留 2 天）。

### 紅點

紅點 = 未處理的提醒 + 等待中的核准。每台設備、每個感測器最多一個提醒；告警恢復正常、規則被移除、設備重新上線時會自動消失。
只要告警條件仍然成立，提醒就會一直存在；要手動清掉可以用右鍵選單「清除所有提醒」。

## 技能與 CVE 巡檢

「🧩 技能」頁列出 pet-deviceon 可以用的 OpenClaw 技能（`openclaw skills list --agent pet-deviceon --json`）。
標示「🕐 定時偵測」的技能可以啟用定時巡檢，目前有 **`deviceon-cve-patrol`（應用程式 CVE 巡檢）**：

```
啟用 → 寵物每 60 分鐘直接呼叫唯讀的 scan_app_vulnerabilities（security toolset，不經過 LLM、不用 OpenClaw 排程）
     → CVSS ≥ 7 或已被實際攻擊利用（CISA KEV）的 app → 泡泡＋系統通知＋紅點，對話框出現「修補精靈」卡片
修補精靈（每一步都是交給 agent，依 SKILL.md 處理；動到 DeviceOn 前一樣跳出核准卡片）
  ① 上架修補版本：request_publish_version（App Store 已有修補版就自動跳過）
  ② 試裝（可略過）：request_trial_install，在一台測試機安裝、檢查、乾淨移除
  ③ 一台一台詢問「要更新 <設備> 嗎？」→ 更新（request_ota_install → wait_for_ota_completion）／略過
```

- 每次巡檢都會通知，不去重（同一個風險每小時會再提醒一次）；同一個 app 的修補卡片只留一張，修補中不會被新的掃描打斷。
- 啟用狀態與最後一次結果存在 `~/.config/openclaw-desktop-pet/skills.json`，重新啟動後會繼續排程。
- 第一次掃描要向 NVD 查資料，沒有 `NVD_API_KEY` 時可能要幾分鐘；之後有 24 小時快取（實測約 12 秒）。
- 只檢查 DeviceOn 裝的或追蹤的軟體，而且要在 MCP server 的 winget → CPE 對照表裡；其他 app 會列在「沒有檢查」。

**安裝**（第一次，或改完 SKILL.md 後）：

```bash
bash openclaw-setup/install-skills.sh            # 複製到 ~/.openclaw/workspace-pet-deviceon/skills/
openclaw config patch --file openclaw-setup/pet-deviceon.agent.json5   # 允許 skills_read
# deviceon MCP 的 DEVICEON_TOOLSETS 要加上 ota_control,ota_publish,security（見 deviceon-mcp.example.json5）
```

pet-deviceon 原本整組禁止 `group:agents`，但 `skills_read` 就在這一組裡，而且 deny 優先於 alsoAllow，
所以範本改成逐一禁止 group:agents 裡的其他工具、只留 `skills_read`。

## 架構

```
src/main/
  main.js              Electron 主程序：透明置頂視窗、點擊穿透、拖曳、托盤、系統通知、IPC
  preload.js           安全橋接（contextIsolation）
  config.js            設定載入（預設 < ./config.json < userData/config.json）、設定頁欄位與驗證
  monitor.js           定時輪詢提醒（emit task / cleared）與定時回報（emit report）
  assistant.js         對話：快速查詢直接回答，其他交給 pet-deviceon
  history.js           任務歷史紀錄（userData/history.jsonl）
  autostart.js         開機（登入）自動啟動
  skills.js            技能列表、定時巡檢（CVE：直接呼叫唯讀的 scan_app_vulnerabilities）
  deviceon/
    mcp-client.js      寵物自己的唯讀 deviceon-mcp（監控只開 common,logs；CVE 巡檢只開 security；都沒有 confirm_action）
    provider.js        DeviceOn 監控：設備清單、事件 → 提醒
    connection.js      DeviceOn 連線資訊：讀取／測試／寫入 openclaw.json、重啟 Gateway
  openclaw/
    gateway.js         /v1/chat/completions 呼叫、ApprovalWatcher（管理核准端子程序）
    approver-bridge.mjs  核准端：對 Gateway 的 WebSocket 長連線（系統 node 執行）
    trace.js           讀取 plugin 的處理過程追蹤檔
src/renderer/
  index.html           寵物 SVG（原創）、對話框、通知泡泡
  styles.css           樣式與表情動畫（idle / alert / working / happy / sad）
  renderer.js          UI 狀態機：對話、核准卡片、紅點、泡泡
  process.js           處理過程面板（分類、摺疊）
  cve.js               CVE 修補精靈卡片（上架 → 試裝 → 逐台詢問更新）
  views.js             技能頁、歷史紀錄、設定頁（含 DeviceOn 連線、重新啟動服務、結束小幫手）
openclaw-plugins/
  deviceon-confirm-gate/  OpenClaw plugin：confirm_action 核准關卡＋處理過程追蹤
  install.sh / install.ps1  安裝到 ~/.openclaw/plugins-local（只有自己能寫入的目錄；Ubuntu / Windows）
openclaw-setup/           OpenClaw 設定範本：Gateway、DeviceOn MCP、pet-deviceon agent 與 AGENTS.md
  skills/deviceon-cve-patrol/SKILL.md   CVE 巡檢與修補技能（install-skills.sh／.ps1 安裝）
docs/
  deviceon-openclaw-sop.md  安裝、驗證、上線檢查 SOP
build/
  icon.png             應用程式圖示（由寵物 SVG 產生）
```

修改 plugin 後要重新安裝並重啟 Gateway：

```bash
bash openclaw-plugins/install.sh
openclaw daemon restart
```

## 設定（config.json）

| 欄位 | 說明 | 預設 |
|---|---|---|
| `pollIntervalSec` | 監控輪詢間隔（秒） | 5 |
| `reportIntervalSec` | 定時回報間隔（秒） | 120 |
| `systemNotification` | 視窗不在前景時發系統通知 | `true` |
| `openclaw.agent` | 對話與處理任務用的 agent | `pet-deviceon` |
| `openclaw.timeoutSec` | 單次對話上限（核准最多 240 秒 + 診斷最長 600 秒） | 900 |
| `openclaw.sessionPrefix` | 對話 session 名稱前綴；「開始新對話」會換一個 session | `desktop-pet` |
| `ui.chatWidth` / `ui.chatHeight` | 對話框大小（px），自動限制在螢幕範圍內 | 720 / 920 |
| `deviceon.maxDevices` | 監控的設備數上限 | 200 |
| `deviceon.eventLookbackMin` | 每次查事件往回看幾分鐘 | 30 |
| `skills.cveIntervalMin` | 應用程式 CVE 巡檢間隔（分鐘） | 60 |
| `skills.cveMinCvss` | CVE 通知門檻（CVSS）；已被實際攻擊利用（KEV）的一律通知 | 7 |

目前專案的 `config.json` 是 `pollIntervalSec: 60`、`reportIntervalSec: 1800`。

以上大部分欄位也可以在對話框的「⚙ 設定」頁修改（寫入 userData/config.json）。

Gateway 位址與 token、DeviceOn 連線資訊都從 `~/.openclaw/openclaw.json` 讀取（Gateway token 也可以用環境變數 `OPENCLAW_GATEWAY_TOKEN`；DeviceOn 連線可以在設定頁改）。
**不要把 token 或帳密寫進專案的 `config.json`。**

## 規劃（Roadmap）

- [x] 寵物外觀與表情、透明置頂視窗、拖曳、點擊穿透、托盤
- [x] 定時回報、異常通知泡泡、系統通知、紅點
- [x] 接 DeviceOn MCP Server（OpenClaw `pet-deviceon` agent），只在 `confirm_action` 時請使用者核准
- [x] DeviceOn 監控：告警／離線提醒、自動解除
- [x] 處理過程面板：MCP 工具呼叫分類、摺疊顯示
- [x] 任務歷史紀錄、設定頁、開機自動啟動、electron-builder 打包安裝檔（Linux deb／AppImage）
- [x] 技能頁、應用程式 CVE 巡檢（每小時）與修補精靈（上架修補版本 → 試裝 → 逐台更新）
- [ ] Windows 安裝檔實機驗證（設定已寫好，尚未在 Windows 上建置測試）
