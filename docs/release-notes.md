<!-- Release notes template: edit the "What's new" section per
release; keep the download/upgrade instructions plain. The release
workflow uses this file as the GitHub Release body. -->

## Download (no coding needed)

Pick the file for your computer, unzip it, and double-click:

- **Windows:** `AgentQuarter-<version>-win-x64.zip` → double-click `Agent Quarter.bat`
- **Mac (Apple Silicon M1/M2/M3/M4):** `AgentQuarter-<version>-darwin-arm64.zip` → double-click `Agent Quarter.app`
- **Mac (Intel):** `AgentQuarter-<version>-darwin-x64.zip` → double-click `Agent Quarter.app`
- **Linux:** `AgentQuarter-<version>-linux-x64.tar.gz` → double-click `Agent Quarter`

Nothing to install first — no Node, no npm, no terminal. Your
browser opens with your office, already signed in. First-time setup
happens on that computer (name your company, connect the AI
subscriptions you already pay for); after that, phones and other
devices can sign in by pairing.

First-open warnings (honest version): these builds are not yet
signed with paid Microsoft/Apple certificates, so Windows
SmartScreen may say "Windows protected your PC" (**More info → Run
anyway**) and macOS may refuse the first open (right-click the app →
**Open** → **Open**). That is expected for unsigned open-source
builds. Each package is smoke-tested in CI on its OS; physical
Windows/Mac machines are not yet part of the test loop.

## Upgrading

Your company and settings do **not** live in the app folder — they
live in your user data folder (Windows `%APPDATA%\AgentQuarter`,
Mac `~/Library/Application Support/AgentQuarter`, Linux
`~/.local/share/agent-quarter`). To upgrade: download the new
version, replace the old app folder, double-click. Your company,
people, routines, connected services, and keys carry over
automatically. If a data format ever changes, Agent Quarter updates
it step by step on first launch, saves a backup of the old format
first (in the `backups` folder inside your data folder), and shows
a plain notice that everything carried over. Opening newer data
with an older app is refused with an explanation instead of
mangling it.

## What's new

<!-- Per-release notes go here, plain language first. List any data
format migrations in this release explicitly, e.g.:
- Data format 1 → 2: settings and company data are updated
  automatically on first launch; backup saved first. -->

## 下載（不用寫程式）

選你電腦的檔案，解壓縮，點兩下就好：Windows 點
`Agent Quarter.bat`，Mac 點 `Agent Quarter.app`，Linux 點
`Agent Quarter`。不用先裝任何東西，瀏覽器會自動打開辦公室
而且已經登入。第一次設定在這台電腦上做（取公司名字、連接你
已經付費的 AI 訂閱）；設定好之後手機可以用配對登入。

第一次開啟的警告（老實說）：目前版本還沒有付費的
Microsoft/Apple 簽章，Windows SmartScreen 可能跳「Windows 已
保護您的電腦」（按「其他資訊」→「仍要執行」），Mac 可能拒絕
第一次開啟（在 app 上按右鍵→「開啟」→再按「開啟」）。這是
未簽章開源軟體的正常一次性確認。

## 升級

你的公司和設定**不在**程式資料夾裡，而在使用者資料資料夾
（Windows `%APPDATA%\AgentQuarter`、Mac
`~/Library/Application Support/AgentQuarter`、Linux
`~/.local/share/agent-quarter`）。升級 = 下載新版、換掉舊程式
資料夾、點兩下，公司、員工、巡邏、已連接服務和鑰匙全部自動
保留。格式若有更動，第一次啟動會逐步自動更新，先備份舊格式
（在資料資料夾的 `backups` 裡），並顯示白話提示。用舊版程式
開新版資料會被拒絕並說明，不會把資料弄壞。
