# Agent Quarter

A pretty virtual office for your AI company — departments, a full org chart, and agents on any model, including your own.

Agent Quarter 把一群 AI agent 組成一間公司：漂亮的 3D 辦公室（多樓層、部門隔間、員工狀態）、完整組織圖（老闆 → 幕僚長 → 部門主管 → 員工），每個員工可以接不同 model——商用 CLI（Claude Code、Cursor、Antigravity、Gemini CLI）、OpenCode，或公司內部的 OpenAI 相容 endpoint。員工會主動巡邏（收信、GitHub issues、bug system、code review、新聞），對外動作（寄信、留言、合併、列印）先進批准佇列。

設計前提：**在本機跑，不需要 Docker / VM**，只要 Node ≥ 20 和你想用的 agent CLI。Server 只綁 `127.0.0.1`。

## 快速開始

```bash
npm install
npm run build
npm start
# 打開 http://127.0.0.1:4600
```

開發模式（前端熱更新，API 代理到 4600）：

```bash
npm run dev        # 終端機 1：後端
npm run dev:web    # 終端機 2：前端 http://127.0.0.1:5173
```

第一次啟動會用種子資料建立公司：3 層樓、9 個部門、20 位員工。預設員工多數用 Mock adapter，不用任何金鑰就能派工看流程；把員工的 model 換成真的 runtime 就開始真派工。

## 組織設定：幾層樓、幾個部門、誰在哪個部門

全部在 Web UI 的「**組織設定**」分頁，不用改 JSON：

- **樓層**：由部門的「樓層」欄位決定。把部門設到一個新的樓層數字（例如 4），就等於開了新樓層；3D 辦公室的樓層切換器會自動出現 4F。把部門搬樓層，部門裡的員工一起搬。
- **部門**：新增／編輯／刪除部門，設定名稱、樓層、說明，以及「機密部門（只准內部 model）」。部門裡還有員工時不能刪除，先把員工搬走。
- **員工**：新增／編輯／刪除員工，設定姓名、職稱、部門、**主管（匯報線）**、預設 model、允許使用的 model、備援 model、工作目錄。刪除主管時，下屬自動改向其主管匯報。
- 組織圖、3D 辦公室、部門卡片即時反映所有變更，設定存在本機 `data/state.json`（已 gitignore）。
- **匯入／匯出**：組織設定分頁可以匯出 JSON（部門／員工／model 目錄／routines，不含 endpoint 與金鑰）備份或搬到另一台電腦，再匯入還原。匯入時本機已設定的 endpoint 會保留。

## Model 與 Adapter

Adapter 是轉接頭：**一種 runtime 一個 adapter**，不是一個 model 一個。員工綁的是 model 目錄裡的一筆設定（adapter + model 名稱），可以隨時換：

| Adapter | 怎麼跑 | 備註 |
| --- | --- | --- |
| `mock` | 內建假回報 | 開箱即用，驗證流程 |
| `claude-code` | `claude -p {prompt} --model {model}` | 需安裝並登入 Claude Code |
| `cursor` | `cursor-agent -p {prompt}` | 指令可在本機設定改 |
| `antigravity` | `agy -p {prompt}` | 指令可在本機設定改 |
| `gemini` | `gemini -p {prompt} --model {model}` | 需安裝並登入 Gemini CLI |
| `opencode` | `opencode run {prompt} --model {model}` | 接公司內部 model 的主要路徑 |
| `openai-compatible` | `POST {endpoint}/chat/completions` | endpoint 與金鑰只存本機 |

**Model 路由**（server 端強制）：派工可指定 model，不指定用員工預設；主力失敗自動切備援清單。員工的允許清單、部門的 runtime 限制、機密任務只准內部 model，都在 server 端檢查，違規的指定會直接報錯，不會偷偷換掉。

**本機設定**：複製 `config.example.json` 為 `config.local.json`（已 gitignore）改 CLI 指令、工作目錄允許清單（`workspaces`，員工工作目錄必須在清單內）。金鑰只放環境變數，model 目錄只記環境變數名稱。`.env.example` 有範例。**不要把金鑰、公司 endpoint commit 進 repo。**

可選的本機存取 token：設定環境變數 `AQ_TOKEN`，之後 API 需要 `Authorization: Bearer <token>`，瀏覽器用 `http://127.0.0.1:4600/?token=<token>` 開。

## 主動巡邏與批准

- **Routines**：cron 排程自動派工（收信摘要、GitHub issues、code review、新聞巡邏已內建，預設停用）。在「主動巡邏」分頁啟用或立刻跑。員工實際能做什麼，取決於他的 runtime 工具（例如 Claude Code 的 MCP 連接器）。
- **批准佇列**：標記為對外動作的任務（寄信、留言、合併、列印）先等你批准才執行；所有派工、批准、失敗都寫進 audit log。

## 架構

```
shared/types.ts     前後端共用型別
server/
  index.ts          Fastify API（只綁 127.0.0.1）+ 靜態前端
  dispatch.ts       派工、批准、fallback、狀態更新
  routing.ts        model 路由與政策（允許清單/機密/部門限制）
  adapters.ts       各 runtime adapter（CLI spawn / OpenAI 相容 fetch / mock）
  scheduler.ts      cron routines
  store.ts          JSON 檔案儲存（data/state.json）
  seed.ts           種子公司（3 層樓、9 部門、20 員工）
  config.ts         本機設定與工作目錄允許清單
src/
  App.tsx           辦公室/組織圖/任務/巡邏/批准/Model/組織設定
  Office3D.tsx      Three.js 3D 辦公室（樓層切換、部門 pod、員工狀態）
tests/              路由、cron、adapter 指令組裝的單元測試
```

前端每 2.5 秒輪詢狀態；WebSocket 即時推播在 roadmap。

## 測試

```bash
npm test           # 單元測試
npm run typecheck
npm run build
```

## MVP 限制（誠實版）

- 儲存是 JSON 檔案，單機單人夠用；多人同時編輯、大量歷史任務需要換 SQLite（`store.ts` 介面已隔離，roadmap 用 `node:sqlite`，不加原生依賴）。
- CLI adapter 是「一次派工、等結果」，不是常駐 session；員工狀態是 idle/working/waiting/error，沒有逐字串流畫面。
- 沒有登入系統，靠 localhost 綁定 + 可選 token；不要把 port 暴露到區網或公開網路。
- 每層 3D 最多畫 8 個部門 pod，更多部門在下方卡片與組織圖看。
- Routines 是定時巡邏，不是 webhook 即時觸發。

## Roadmap

- SQLite 儲存、WebSocket 即時狀態、CLI 串流輸出
- 員工常駐 session 與跨部門交接（任務自動轉派）
- 預算/額度追蹤、部門政策編輯 UI（runtime 允許清單）
- 桌面 App 打包（免裝 Node）

## License

MIT
