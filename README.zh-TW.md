# Agent Quarter

一間漂亮的 AI 公司虛擬辦公室——部門、完整組織圖，員工可以用任何 model，包括你自己的。

**個人使用，跑在你自己的電腦上。** Agent Quarter 是單人本機
app：你自己用，你的 AI 訂閱和金鑰只留在你的機器上，沒有帳號
系統、沒有團隊工作區、沒有雲端同步。它只綁 `127.0.0.1`——不要把
port 暴露到區網或公開網路（見 [SECURITY.md](SECURITY.md)）。

[專案首頁](https://limulidae.github.io/agent-quarter/) · [English](README.md) · [Changelog](CHANGELOG.md) · [Contributing](CONTRIBUTING.md) · [Security](SECURITY.md)

## 開始使用（不用寫程式）

不用先裝任何東西——不用 Node、不用 npm、不用終端機、不用
Docker，下載的包裹裡什麼都有了。

1. **下載你電腦的版本**：到
   [最新 release](https://github.com/limulidae/agent-quarter/releases/latest)
   的 **Assets** 選檔案，解壓縮到你找得到的地方（例如桌面）：
   - Windows：`AgentQuarter-<版本>-win-x64.zip`
   - Mac（Apple Silicon M1/M2/M3/M4）：`AgentQuarter-<版本>-darwin-arm64.zip`
   - Mac（Intel）：`AgentQuarter-<版本>-darwin-x64.zip`
   - Linux：`AgentQuarter-<版本>-linux-x64.tar.gz`
2. **點兩下裡面那一個檔案**：
   - Windows：`Agent Quarter.bat`
   - Mac：`Agent Quarter.app`
   - Linux：`Agent Quarter`

   瀏覽器會自動打開你的辦公室，而且已經登入。執行期間會留一個
   視窗開著，這是正常的；關掉它（或按 Ctrl+C）就停止。第一次
   設定要在這台電腦上做，因為你的 AI 訂閱是在這台登入的；設定
   好之後，手機或其他裝置可以用配對登入。

3. **把你的 AI 訂閱全部接上來——有幾個接幾個。** 精靈把所有服務列成
   勾選清單：Claude Code、Cursor、Antigravity、Gemini CLI、OpenCode、
   API 金鑰（OpenAI、Anthropic、Gemini、OpenRouter）、公司自己的 AI
   server，或先選 **示範模式** 逛逛。把你已經付費的全部勾起來；訂閱制
   按一下就連接（不用貼金鑰），API 服務才需要貼金鑰。接著選新員工的
   **預設大腦**。之後「AI 服務」分頁有同一組卡片，誠實顯示狀態
   （已驗證可用／已加入但未驗證／測試失敗／已安裝尚未加入／找不到
   程式——沒有證明就不會寫已連接）、測試按鈕、哪些員工在用，隨時可
   加入或移除，也能在組織設定幫不同員工選不同的大腦。訂閱的 model
   名單隨時在變，所以清單是即時向你的帳號查的（Cursor／
   Antigravity／OpenCode CLI，API 服務用 `GET /models`），快取五分鐘，
   隨時可按服務卡片或員工 model 選擇器裡的「更新 model 清單」重新查；
   選擇器開啟時若清單過期也會自動重查。員工選的 model 若從名單消失，
   會跳警告並給最接近的替代選項——設定絕不會被偷偷換掉。
4. **建立你的公司。** 選一個起步團隊（個人、小公司、新聞部、軟體團隊
   或空白），取好公司名字，就進到你的 3D 辦公室了。改名字、加部門、
   開樓層，然後派第一件工作。

**第一次設定在本機，遠端登入在之後。** 你的辦公室住在自己的
電腦裡，不在雲端，所以第一次設定必須在那台電腦完成：AI 訂閱
在那台登入，辦公室的鑰匙也在那裡自動產生。鑰匙的作用是確保
只有你能核准 AI 員工的工作（寄信、改程式）——不是電腦上的
其他程式，也不是找到網址的陌生人。啟動檔會用它自動幫你登入，
平常你不用打它。如果你在設定完成前打開辦公室網址，會看到
「第一次設定」頁面，把上面這些步驟講清楚。

**用手機進辦公室。** 設定完成後，在電腦打開辦公室，點
**連接手機**，用手機相機掃 QR code（或在手機打開網址、輸入
六位數字）。代碼只能用一次、五分鐘失效；手機之後用自己的
session 保持登入，隨時可以在同一個**連接手機**面板移除。
你的主鑰匙永遠不離開電腦，而且已配對的手機不是主鑰匙：它
可以看辦公室、派任務、核准工作、跑主動巡邏、改組織圖，但
不能幫另一台裝置配對、移除其他裝置、打開設定、匯出／匯入
整間公司，或連接／斷開／測試 AI 服務——那些需要電腦上的
主鑰匙。

光配對不會把辦公室放到網路上，也不會讓辦公室變成隨時隨地
都連得到。手機必須連得到辦公室的網址——同一個網路、
VPN/Tailscale，或你自己的 reverse proxy／網域。如果你已經有
這種網址，在**連接手機 → 我的辦公室網址**貼一次、按
**儲存網址**就好：辦公室只放行那個確切網址（不用改 config；
子網域和仿冒網址照樣拒絕），QR code 也會用它，
**測試我的網址**可以確認它有回應。移除網址會立刻切斷那條
路，包含已連接手機的即時連線。在外面連回來最安全的方式是
VPN 或 Tailscale；如果你用公開網域掛出去，鑰匙和配對就是
擋住其他人的門鎖，千萬不要分享。

**你的 key 只留在你的電腦上。** 它只存在本機檔案（`config.local.json`），
不會上傳或分享，只會送到你選的那家 AI 服務商。隨時可以在設定裡移除；
中斷連接服務會把 key 從該檔案刪掉，格式更新留下的舊設定備份也會在
下次啟動時把 key 拿掉，移除的 key 不會留在複本裡。
示範模式完全不用 key——所有員工都只會給清楚標示的假回覆，也不會真的寄出任何東西，可以先安心探索再花錢。示範是獨立的開／關開關：開或關都不會動到你的真服務、金鑰、預設大腦或任何員工的大腦。加入第一個真的 AI 服務時，示範模式會自動關閉；之後刻意再打開示範模式，編輯服務也不會把它偷偷關掉，橫幅會直接提供「關掉示範模式」。

> **Windows / Mac 第一次跳警告？** 目前版本還沒有付費的
> Microsoft/Apple 簽章，所以 Windows SmartScreen 可能顯示
> 「Windows 已保護您的電腦」（按**其他資訊 → 仍要執行**），
> macOS 可能拒絕第一次開啟：macOS 15 以上到**系統設定 →
> 隱私權與安全性**往下捲，按**仍要打開**再確認（那裡按右鍵→
> 打開已經沒用了）；舊版 macOS 在 `Agent Quarter.app` 上按右鍵
> → **打開** → **打開**。這是未簽章開源軟體的正常一次性確認。

### 你的公司存在哪裡、升級怎麼運作

你的公司、設定和鑰匙**不在**程式資料夾裡，而在使用者資料
資料夾——Windows `%APPDATA%\AgentQuarter`、Mac
`~/Library/Application Support/AgentQuarter`、Linux
`~/.local/share/agent-quarter`——log 在裡面的 `logs`，備份在
`backups`。**升級只要把程式資料夾換成新版下載、再點兩下**：
員工、部門、巡邏、已連接服務和鑰匙全部自動保留。資料格式若
有更動，第一次啟動會逐步自動更新、先備份舊格式，並顯示白話
提示；出任何問題都會停下來，你的原始資料原封不動。用舊版
程式開新版資料會被拒絕並說明原因，不會把資料弄壞。

**從 0.1.0 來的話**：那一版把公司放在 `data/`、設定放在
`config.local.json`，兩個都在*它自己的資料夾裡*——所以新版
第一次啟動前**不要**刪掉舊資料夾。把舊資料夾放在新下載旁邊，
啟動新版一次：旁邊的舊公司會被找到並複製到使用者資料資料夾
（舊資料夾原封不動），啟動視窗也會說明。如果旁邊有好幾個舊
資料夾，它會列出來而不是亂猜；那就自己把要的那個的 `data`
內容和 `config.local.json` 複製到使用者資料資料夾。等辦公室
打開、公司都在，再刪舊資料夾。

## 截圖

![Agent Quarter 3D 辦公室](docs/screenshot.png)

_正式版實機截圖，非示意圖。整間公司在一棟娃娃屋大樓裡：部門、員工、
即時狀態。辦公室裡按「分享快照」就能下載自己大樓的 PNG 貼到任何
地方。含深淺色切換與 Cmd/Ctrl+K 快速跳轉。AI 服務頁只顯示已加入的
服務，按「＋ 加入 AI 服務」搜尋完整目錄（100+ connector 也找得到）。_

## 給工程師

Agent Quarter 把一群 AI agent 組成一間公司：漂亮的 3D 辦公室（多樓層、部門隔間、員工狀態）、完整組織圖（老闆 → 幕僚長 → 部門主管 → 員工），每個員工可以接不同 model——商用 CLI（Claude Code、Cursor、Antigravity、Gemini CLI）、OpenCode，或公司內部的 OpenAI 相容 endpoint。員工會主動巡邏（收信、GitHub issues、bug system、code review、新聞），對外動作（寄信、留言、合併、列印）先進批准佇列。

設計前提：**在本機跑，不需要 Docker / VM**，只要 Node ≥ 20 和你想用的 agent CLI。Server 只綁 `127.0.0.1`。

### 快速開始（終端機）

```bash
npm install
npm run build
npm start
# 打開 http://127.0.0.1:4600
```

`start.bat`／`start.command`／`start.sh` 做的就是這件事（檢查 Node ≥ 20、
相依套件自上次安裝後有變更就重新安裝、原始碼自上次建置後有變更就重新建置），
並在 server 回應後自動打開瀏覽器。設定 `AQ_NO_OPEN=1` 可跳過打開瀏覽器
（以及失敗時的按 Enter 暫停）——CI 就是這樣在 Windows 上 smoke test
`start.bat`、在 macOS 上 smoke test `start.command`。

開發模式（前端熱更新，API 與 WebSocket 代理到 4600；`npm run dev` 會用 cross-env 設定 `AQ_DEV=1`，讓 Origin 檢查放行 Vite 來源——正式 `npm start` 不會）：

```bash
npm run dev        # 終端機 1：後端
npm run dev:web    # 終端機 2：前端 http://127.0.0.1:5173
```

第一次啟動會用種子資料建立公司：3 層樓、9 個部門、20 位員工。UI 預設英文，右上角可切繁體中文（本機保存）。種子公司預設英文；第一次啟動前設 `AQ_LOCALE=zh-TW` 可用繁中種子，舊資料不受 locale 影響。部分種子員工用 Mock adapter，不用金鑰就能派工看流程；把員工 model 換成真 runtime 就開始真派工。

### 首次設定 API

設定精靈由本機 API 支撐（與所有 `/api/*` 路由相同的 Origin/Host 檢查與存取 token）：

| Endpoint                         | 功能                                                                                                                                                                                                                                                                     |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `GET /api/setup/status`          | `{ configured, demo, hasRealService, provider?, model?, keyMasked?, companyName? }`——key 永遠只顯示最後 4 碼                                                                                                                                                             |
| `POST /api/setup/save`           | 儲存 provider（`openai`／`anthropic`／`gemini`／`openrouter`／`custom`／`cli`／`demo`）、key、base URL 與 model。key 只寫入 `config.local.json`（支援時 mode `0600`），永不進 `data/state.json` 或匯出檔。建立/更新 `setup-model` 目錄條目，並把 mock 預設員工移到它上面 |
| `POST /api/setup/test`           | 微型 chat completion 探測（可用未儲存的 key）；回 `{ ok }` 或白話錯誤訊息                                                                                                                                                                                                |
| `POST /api/setup/apply-template` | 用起步模板（`solo`／`small-business`／`newsroom`／`software`／`blank`）取代組織並設定公司名；model 目錄保留，進行中任務會擋下取代                                                                                                                                        |
| `DELETE /api/setup/key`          | 移除已存的 key；設定回到未設定，setup-model 員工回到 mock                                                                                                                                                                                                                |

Anthropic 與 Gemini 走它們的 OpenAI 相容 endpoint
（`https://api.anthropic.com/v1`、`https://generativelanguage.googleapis.com/v1beta/openai`）；
OpenAI 用 `https://api.openai.com/v1`，OpenRouter 用 `https://openrouter.ai/api/v1`。
任何一家都可以用自訂 base URL 覆寫（例如公司內部 endpoint）。

## 組織設定：幾層樓、幾個部門、誰在哪個部門

全部在 Web UI 的「**組織設定**」分頁，不用改 JSON：

- **樓層**：由部門的「樓層」欄位決定。把部門設到一個新的樓層數字（例如 4），就等於開了新樓層；3D 辦公室的樓層切換器會自動出現 4F。把部門搬樓層，部門裡的員工一起搬。
- **部門**：新增／編輯／刪除部門，設定名稱、樓層、說明，以及「機密部門（只准內部 model）」。刪除部門會連同裡面的員工一起刪，刪之前會跳確認並列出所有人；有員工任務執行中時會擋下。
- **員工**：新增／編輯／刪除員工，設定姓名、職稱、部門、**主管（匯報線）**、預設 model、允許使用的 model、備援 model、工作目錄。刪除主管時，下屬自動改向其主管匯報。
- 組織圖、3D 辦公室、部門卡片即時反映所有變更，設定存在本機 `data/state.json`（已 gitignore）。完成任務超過最新 500 筆會封存到同資料夾的 `data/task-archive.jsonl`——不會刪除任何東西，任務搜尋仍找得到——巡邏跑再久辦公室也不會變慢。
- **匯入／匯出**：組織設定分頁可以匯出 JSON（部門／員工／model 目錄／routines，不含 endpoint 與金鑰）備份或搬到另一台電腦，再匯入還原。匯入時本機已設定的 endpoint 會保留。員工不在匯入內容中的巡邏會被略過並在結果中列名（刪除員工／部門時會停用其巡邏，所以自己的匯出檔一定能再匯入）；舊匯出檔裡的 `setup-model` 大腦會改派到已連線的服務大腦（或預設／示範大腦），同樣會在結果中說明。會讓進行中任務（排隊/執行/待批准）失去員工或部門的匯入會被拒絕；刪除有執行中任務的員工或部門也會被擋。

## Model 與 Adapter

Adapter 是轉接頭：**一種 runtime 一個 adapter**，不是一個 model 一個。員工綁的是 model 目錄裡的一筆設定（adapter + model 名稱），可以隨時換：

| Adapter             | 怎麼跑                                     | 備註                        |
| ------------------- | ------------------------------------------ | --------------------------- |
| `mock`              | 內建假回報                                 | 開箱即用，驗證流程          |
| `claude-code`       | `claude -p {prompt} --model {model}`       | 需安裝並登入 Claude Code    |
| `cursor`            | `cursor-agent -p {prompt} --model {model}` | 指令可在本機設定改          |
| `antigravity`       | `agy -p {prompt} --model {model}`          | 指令可在本機設定改          |
| `gemini`            | `gemini -p {prompt} --model {model}`       | 需安裝並登入 Gemini CLI     |
| `opencode`          | `opencode run {prompt} --model {model}`    | 接公司內部 model 的主要路徑 |
| `openai-compatible` | `POST {endpoint}/chat/completions`         | endpoint 與金鑰只存本機     |

**Model 路由**（server 端強制）：派工可指定 model，不指定用員工預設；主力失敗自動切備援清單。員工的允許清單、部門的 runtime 限制、機密任務只准內部 model，都在 server 端檢查，違規的指定會直接報錯，不會偷偷換掉。

**不假完成**：Mock 永遠不是隱含備援。真 model 失敗且無真備援成功時，任務以 `failed` 結束並顯示真錯誤。Mock 只在你明確設定（預設/指定/備援清單）時才跑，產出永遠標示 Mock，包含接在真失敗之後的警告。

**CLI 執行**：adapter 經 `cross-spawn` 啟動，Windows 上 npm 安裝的 CLI（如 `gemini.cmd`）可正常叫起。Stdin 關閉（互動式 CLI 快速失敗不卡住），每個 adapter 有可設定 `timeoutMs`（預設 5 分鐘），逾時殺整個 process tree。Server 啟動時，前次程序遺留的執行中任務標記 `interrupted`，不會永遠卡住。

**本機設定**：複製 `config.example.json` 為 `config.local.json`（已 gitignore）改 CLI 指令、工作目錄允許清單（`workspaces`，員工工作目錄必須在清單內）。設定精靈的 API key 只存在這個檔案的 `setup` 區段（永不 commit）；其他金鑰放環境變數，model 目錄只記環境變數名稱。`.env.example` 有範例。**不要把金鑰、公司 endpoint commit 進 repo。**

**CLI 登入變數（`passEnv`）**：AI 程式不會繼承看起來像金鑰的環境變數（避免被 prompt injection 的員工用 `env` 撈金鑰）。如果某個 CLI 是靠環境變數登入——例如 Claude Code 用 `ANTHROPIC_API_KEY`、`gh` 用 `GH_TOKEN`——在 `config.local.json` 該 adapter 底下列出變數**名稱**：`"adapters": { "claude-code": { "passEnv": ["ANTHROPIC_API_KEY"] } }`。只有被點名的變數會從 server 的環境複製過去，而且只給那一個 adapter 的程式；金鑰本身永遠不寫進設定檔。`AQ_*` 名稱一律拒絕（核准 token 絕不能落到 agent 手上），code loader 變數（`NODE_OPTIONS`、`LD_*`、`DYLD_*`）也一樣。`adapters.<kind>.env` 仍可直接設定值。草稿範本會繼承該 adapter 的 `passEnv`，除非自己另外列。

本機存取 token（永遠啟用）：API 需要 token，避免這台電腦上的其他程式——包括被 prompt injection 的 agent 員工——讀待核准草稿或冒用你的名義核准 outward 工作。你平常不會看到它：沒設定 `AQ_TOKEN`（shell 或 start 檔案旁的 `.env`）時，會自動產生一組存進 `data/.session-token`，start 檔案會帶著它開瀏覽器登入一次，之後 session cookie 讓書籤照常能開。腳本可用 `Authorization: Bearer <token>`。未登入打開頁面時，會請你用啟動檔重開或貼上 token。在 shell 設定 `AQ_NO_TOKEN=1`（`.env` 不行）可為受信任的本機腳本關閉它，但要接受自我核准的風險。誠實限制：以你的 OS 使用者身分跑的 agent 讀得到 token 檔——這是縱深防禦，不是沙箱；不信任的工作請放在有沙箱的 CLI/工作區。幫員工填的指定 model 名稱屬於該員工大腦的服務：換大腦會清空它；沒有 model 清單的服務（Claude Code、Gemini CLI）可以直接手打名稱。

**跨站保護**：所有 `/api/*` 路由（含 WebSocket 升級）都檢查 `Host` 與 `Origin`。Host 必須是 `localhost`／`127.0.0.1`／`[::1]`；瀏覽器送來的 `Origin` 必須是 server port 上的本機來源（Vite dev 的 5173 僅在 `AQ_DEV=1` 時允許）。就算沒設 token，惡意網頁也無法透過你的瀏覽器讀任務或替你批准。額外 host／origin 可在 `config.local.json` 的 `allowedHosts`／`allowedOrigins` 放行。

**內部 model 必須先設定**：種子的內部 model 條目未設定（model 名稱空白），透過它們派工會被明確擋下——空名稱會落到 CLI 自己的預設，可能是外部 model。先在 Model 分頁填確切的內部 model 名稱（OpenAI 相容還要 endpoint）。API 也拒絕把內部 model 名稱清回空白。

**「我自己的 AI 服務」／OpenCode 預設不是內部 AI**：網址或 OpenCode 設定可能指向外部供應商，所以機密工作只有在你勾選**「這跑在我自己的機器上，機密工作可以用它」**並填確切 model 名稱後才會用它們。OpenCode 沒填 model 名稱時，一般任務還是能用。

## 主動巡邏與批准

- **Routines**：排程自動派工（收信摘要、GitHub issues、code review、新聞巡邏已內建，預設停用）。「主動巡邏」分頁用看得懂的時間（「平日 9:00」）和視覺選擇器（頻率、時間、星期），原始 cron 只放在進階。時間以**伺服器時區**為準（頁面上會標示；「下次執行」由伺服器計算），因為巡邏就是在那個時間跑。永遠不會跑的排程（反向範圍、2 月 30 日）存檔時就會被拒絕；星期欄位 7 代表星期日。用開關啟用，或在卡片上立刻跑。員工實際能做什麼，取決於他的 runtime 工具（例如 Claude Code 的 MCP 連接器）。
- **批准佇列（兩階段）**：對外動作（寄信、留言、合併、列印）先跑**草稿階段**，員工寫出確切草稿；佇列完整顯示草稿，你批准後才跑**執行階段**，拒絕則結束任務。絕不盲批。每階段都寫 audit log。
- **草稿階段工具限制**（由 runtime 強制，不只靠提示詞）：mock 與 OpenAI 相容呼叫本身沒有工具。Claude Code 草稿唯讀執行：`--tools Read,Grep,Glob,Bash`、`--allowedTools` 只放唯讀工具與唯讀 `gh` 指令（`gh pr view/diff/list/checks`、`gh issue view/list`），讓 code review 草稿看得到 PR，另加 `--disallowedTools Edit Write NotebookEdit WebFetch WebSearch`、`--strict-mcp-config`、`--setting-sources ''`（不載入 user/project/local settings，allow 規則、hooks、plugins 無法放寬草稿）與 `--permission-mode dontAsk`（allowlist 以外一律拒絕；plan mode 對 Bash 不是唯讀，Claude Code 的 classifier 可能放行指令）——allowlist 可用本機設定 `draftReadOnlyTools` 覆寫。副作用：Claude 草稿不再自動載入 `CLAUDE.md`，只存在 Claude `settings.json` 的 API key 草稿也看不到（請改放 `adapters.claude-code.env`；一般的 `claude` 登入仍會讀）。Cursor 草稿用 `--mode ask --sandbox enabled`。Antigravity、Gemini 與 OpenCode 無法保證工具限制（Antigravity 的 allow 規則在每個模式都優先，plan 也不例外，且沒有已驗證可忽略使用者 settings 的方式；Gemini plan mode 是 preview；OpenCode 權限優先序與 MCP 覆蓋未文件化保證），所以它們的草稿階段**預設擋下**——在 `config.local.json` 設定唯讀的 `draftAdapters.<kind>` 指令，或明確把該 kind 列入 `acknowledgeDraftRisk` 接受風險。幫只有這類 runtime 的員工建立對外任務時會立刻警告，設定精靈也在 Antigravity、Gemini CLI 與 OpenCode 旁註明對外任務需這些額外設定（Claude Code 與 Cursor 可直接用）。草稿預設在員工工作目錄跑（有 allowlist 檢查），唯讀工具才有 repo context；設 `draftUseEmployeeWorkspace: false` 可改到 `data/draft-workspaces/` 隔離目錄。
- **執行階段必須證明**：exit code 0 不是對外動作已發生的證據。執行提示詞要求最後一行 `AQ_RESULT: {"performed": true, "evidence": "<連結/id>"}`；沒有 `performed: true`，任務以 `needs_verification` 結束（永遠不標 `done`，也不自動換備援 model 重試，避免動作做兩次）。這是 agent 自報，不是獨立證明——請檢查 evidence，再到批准分頁選「已經發生了 — 標記完成」、「不做了 — 直接關閉」，或（只有確定沒發生時）「重新批准」同一份保留的草稿。示範模式的假草稿永遠不會被照樣執行：接上真的 AI 後批准它，會先寫一份真草稿讓你批准。執行階段中伺服器重啟也會以 `needs_verification` 結束（先確認）；已批准但還在排隊的任務則回到等待批准，因為什麼都還沒開始。如果根本沒有 runtime 能執行（純聊天 API 或示範模式），什麼都不會被嘗試：無工具的候選會被跳過、改用 CLI 備援；否則任務會回到等待批准並產生新的批准，讓你修好設定後重新批准。要讓員工真的能執行，在本機設定放行特定工具，例如 Claude Code：`"args": ["-p", "{prompt}", "--model", "{model}", "--allowedTools", "Bash(gh pr comment *)"]`。
- **同一員工一次一件**：派給同一員工的任務（手動、routine、批准執行階段）以 FIFO 排隊，狀態顯示 `queued`，不會同時共用一個資料夾跑兩件。不同員工仍平行。
- **即時更新**：狀態變化經 WebSocket（`/api/ws`，遵守 `AQ_TOKEN`）推送；斷線自動重連，僅在斷線時以 15 秒輪詢備援。更新不會重置 3D 視角或洗掉表單草稿。

## 員工互相 pass 工作

工作不用停在一個人手上。交辦任務時打開**更多選項 → 做完再 pass
給**，選好順序——Cody 修 login bug、Rhea review、Chad 寫 release
note。每位同事在上一位做完後接手，prompt 裡帶著之前的完整對話
（你的交辦、交接筆記、結果摘要），每一跳都是用他自己的大腦真的跑
一次；對外動作的那一跳照樣先寫草稿等你核准，pass 永遠不會繞過
核准關卡。員工自己也能 pass：prompt 會告訴他們可以在結尾用
`AQ_HANDOFF:` 指定同事和要對方檢查什麼，辦公室驗證後才派工。你也
可以在任務詳情裡手動 **Pass 給同事**並留話，AI 建築師也能排流程
（「Cody 修好後給 Rhea review」）。完整對話紀錄——誰 pass 給誰、
什麼時候、留了什麼話——在任務詳情、員工卡片和任務歷史匯出裡都看
得到。鏈會明講停下、不會無限迴圈：最多經過 8 位員工、不准乒乓
來回、機密工作只能 pass 給能用內部模型跑的同事（不行會用白話
拒絕）、取消任何一步就停掉整條鏈。

## 走進你的辦公室

在辦公室分頁點 **走進辦公室**，你就站在樓層裡，用眼睛的高度看：
**WASD / 方向鍵**走動、**拖曳**看四周、**Shift** 加快、**Esc**
離開；手機用搖桿走、拖曳看。在裡面也能用 1F/2F/3F 切換樓層。
每張桌子的螢幕都是活的——沒事時是待機桌面，工作中顯示目前任務、
階段（寫草稿 / 執行中 / 排隊中）和用的大腦，草稿等你核准時變成
琥珀色**等老闆核准**。機密工作螢幕只顯示「機密工作中」，不顯示
標題、更不顯示指令內容。走到員工旁邊按 **E**（或點他），看他的
狀態、任務、大腦、開始時間、最新草稿/結果和例行工作。螢幕顯示
的是真實任務/階段/大腦；CLI 輸出沒有逐字串流，所以它不是即時
終端機。

## 用聊天管公司（AI 建築師）

點 **用 AI 改公司**（或按 Cmd/Ctrl+J），直接講你想改什麼：

- 「建一個新聞部：主管用 Claude、兩個記者用 Cursor，平日早上 9 點巡邏新聞」
- 「辦公室改成霓虹夜城，屋頂招牌換我的名字」
- 「改成星球的樣子」/「變成城堡」/「我要海盜船辦公室」
- 「把 Kevin 移到工程部，大腦換成 Cursor」
- 「現在工程部有誰？」

AI 會先提案，在聊天裡顯示預覽差異——新部門、新增員工、主管關係、大腦/model、
巡邏、辦公室設計，甚至派任務/取消任務。你核准之前什麼都不會改；可以取消勾選
個別變更、繼續聊天叫它修計畫，也可以復原上次套用的計畫。每次套用前都會先備份。
AI 永遠不能連接服務、碰 API key、把任何東西標成 internal/機密信任、或核准對外
草稿——那些都還是手動，而且所有手動編輯頁面都照常保留，AI 改不好的就用手改。
示範模式不能做真的計畫，先接上真的 AI 服務。規劃只花一次你選的大腦呼叫，
而且用跟對外草稿一樣的工具限制，所以建築師只能提案。

## 設計你的辦公室

在辦公室分頁按 **🎨 設計我的辦公室** 開啟佈景工作室：六種預設
（暖木小屋、極簡白、霓虹夜城、櫻花季、海洋藍、工業風）加自訂控制
——建築框色、地板材質/顏色、玻璃色調、部門配色、家具風格、植物
多寡、時間氛圍（白天/黃昏/夜晚）、屋頂招牌文字/顏色、地面與樹木
顏色——全部即時 3D 預覽。主題存在本機、包含在設定匯出/匯入裡、
可複製成 JSON 分享；不含任何秘密，無效主題會被拒絕。

建築本身是參數化**積木**，由你（或 AI 建築師）自己組，不是固定
preset 清單：站在什麼上面（花園底座、星球表面、漂浮島、船身、
太空站平台）、屋頂（棚架、玻璃穹頂、城堡雉堞、大尖塔、船帆、
天線與碟盤、開放）、角塔（0–4 座，高度可調）、星環（傾斜/大小/
顏色）、屋頂小尖塔、柱子材質與外殼顏色。所以「改成星球」是星球
表面＋傾斜星環＋玻璃穹頂＋夜晚；城堡是雉堞＋四座石塔；海盜船是
船身＋船帆。樓層、座位、名牌永遠不動，每種造型都照常能用。組好
喜歡的存進**我儲存的設計**（AI 建築師也能存它自己的作品），儲存的
設計會跟著設定匯出/匯入走。積木之外的形狀——真的動物、會動的
機器——做不出來，建築師會老實說，不假裝。

組織圖是聚焦檢視（老闆或你點的人，往下兩層，麵包屑＋上一層），
公司再大也看得清；任務分頁是狀態看板，審核是分組佇列，模型目錄
是 AI 服務 → 進階裡的可搜尋卡片格。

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
  security.ts       API 與 WebSocket 的 Origin/Host 檢查
  setup.ts          首次設定精靈：key 儲存、連線測試、起步模板
src/
  App.tsx           辦公室/組織圖/任務/巡邏/批准/Model/組織設定
  Office3D.tsx      Three.js 3D 辦公室（樓層切換、部門 pod、員工狀態）
tests/              路由、cron、adapter 指令組裝的單元測試
```

前端經 WebSocket 接收即時狀態，僅斷線時 15 秒輪詢。

## 測試

```bash
npm test           # 單元測試
npm run typecheck
npm run build
```

## MVP 限制（誠實版）

- 儲存是 JSON 檔案，單機單人夠用；多人同時編輯、大量歷史任務需要換 SQLite（`store.ts` 介面已隔離，roadmap 用 `node:sqlite`，不加原生依賴）。
- CLI adapter 是「一次派工、等結果」，不是常駐 session；員工狀態是 idle/working/waiting/error，沒有逐字串流畫面。
- 沒有登入系統，靠 localhost 綁定、Origin/Host 檢查與可選 token；不要把 port 暴露到區網或公開網路。支援版本與私下回報漏洞的方式見 [SECURITY.md](SECURITY.md)。
- 每層 3D 最多畫 8 個部門 pod，更多部門在下方卡片與組織圖看。
- Routines 是定時巡邏，不是 webhook 即時觸發。

## Roadmap

- SQLite 儲存、CLI 串流輸出
- 員工常駐 session 與跨部門交接（任務自動轉派）
- 預算/額度追蹤、部門政策編輯 UI（runtime 允許清單）
- 桌面 App 打包（免裝 Node）
- 雲端辦公室借用本機訂閱：**quarterd** 把關誰能用這台電腦的 AI——預設本機專用（不對外連線），或貼配對碼註冊到一台具名遠端 server、像 cloudflared 主動往外連，斷開立即失效（基礎已完成、本機測試通過；雲端尚未上線，見 [docs/cloud-quarterd.md](docs/cloud-quarterd.md)）

## License

MIT
