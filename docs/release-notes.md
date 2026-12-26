<!-- Release notes template: edit the "What's new" section per
release; keep the download/upgrade instructions plain. The release
workflow uses this file as the GitHub Release body. -->

## Download (no coding needed)

Pick the file for your computer, unzip it, and double-click:

- **Windows:** `AgentQuarter-0.2.0-win-x64.zip` → double-click `Agent Quarter.bat`
- **Mac (Apple Silicon M1/M2/M3/M4):** `AgentQuarter-0.2.0-darwin-arm64.zip` → double-click `Agent Quarter.app`
- **Mac (Intel):** `AgentQuarter-0.2.0-darwin-x64.zip` → double-click `Agent Quarter.app`
- **Linux:** `AgentQuarter-0.2.0-linux-x64.tar.gz` → double-click `Agent Quarter`

Nothing to install first — no Node, no npm, no terminal. Your
browser opens with your office, already signed in. First-time setup
happens on that computer (name your company, connect the AI
subscriptions you already pay for); after that, phones and other
devices can sign in by pairing.

First-open warnings (honest version): these builds are not yet
signed with paid Microsoft/Apple certificates, so Windows
SmartScreen may say "Windows protected your PC" (**More info → Run
anyway**) and macOS may refuse the first open: on macOS 15 and
newer open **System Settings → Privacy & Security**, scroll down
and click **Open Anyway**, then confirm (right-click → Open no
longer works there); on older macOS, right-click the app →
**Open** → **Open**. That is expected for unsigned open-source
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

**Coming from 0.1.0?** That version kept everything inside its own
folder (`data/` + `config.local.json`), so do **not** delete that
folder before the first start of the new version. Keep the old
folder next to the new download and start the new one once — the
old company beside it is found and copied over, original
untouched, and the start window says so. Several old folders
beside it are named instead of guessed; copy the one you want
(its `data` contents + `config.local.json`) into the user data
folder yourself. Delete the old folder only once the office
opens with your company.

## What's new

- **Download and double-click**: one package per computer
  (Windows, Mac Apple Silicon, Mac Intel, Linux) with everything
  bundled — no Node, no npm, no terminal.
- **Talk to your office**: the AI architect chat changes your org
  chart, employees, brains, routines, tasks, and office design from
  plain sentences. It proposes, you approve, and every change can
  be undone. Manual editing is still all there.
- **Building shapes**: compose your office from blocks — planet
  with a ring, castle, space station, pirate ship, floating island —
  by hand in the design studio or by asking the AI. Save your own
  designs.
- **First setup in plain words + phone pairing**: the first page
  explains first-time setup on your own computer; after setup,
  connect a phone by scanning a QR code shown on the computer.
- **Safer approvals**: an always-on office key, confidential work
  pinned to internal models, full prompts shown before you approve,
  and outward actions that cannot run twice.
- Data stays in your user data folder across upgrades; format
  changes migrate automatically with a backup saved first.

## 這個版本的新東西

- **下載點兩下就好**：Windows、Mac（Apple Silicon / Intel）、
  Linux 各一包，全部打包好，不用裝 Node、不用打指令。
- **用講的改公司**：AI 建築師聊天室用白話改組織圖、員工、
  大腦、巡邏、任務和辦公室設計；它提案、你核准、可以 undo，
  手動編輯也全部保留。
- **建築造型積木**：星球加光環、城堡、太空站、海盜船、漂浮島，
  手動組或叫 AI 組，存成自己的設計。
- **第一次設定講人話＋手機配對**：第一頁先說明要在自己電腦做
  第一次設定；設定好後手機掃 QR code 就能登入。
- **核准更安全**：辦公室鑰匙永遠啟用、機密工作只走內部模型、
  核准前看得到完整指令、對外動作不會重複執行。
- 資料放在使用者資料資料夾，升級自動保留；格式更動會自動
  migration 並先備份。

## 下載（不用寫程式）

選你電腦的檔案，解壓縮，點兩下就好：Windows 點
`Agent Quarter.bat`，Mac 點 `Agent Quarter.app`，Linux 點
`Agent Quarter`。不用先裝任何東西，瀏覽器會自動打開辦公室
而且已經登入。第一次設定在這台電腦上做（取公司名字、連接你
已經付費的 AI 訂閱）；設定好之後手機可以用配對登入。

第一次開啟的警告（老實說）：目前版本還沒有付費的
Microsoft/Apple 簽章，Windows SmartScreen 可能跳「Windows 已
保護您的電腦」（按「其他資訊」→「仍要執行」），Mac 可能拒絕
第一次開啟：macOS 15 以上到「系統設定 → 隱私權與安全性」
往下捲，按「仍要打開」再確認（那裡按右鍵→開啟已經沒用了）；
舊版 macOS 在 app 上按右鍵→「開啟」→再按「開啟」。這是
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

**從 0.1.0 來的話**：那一版把所有東西放在自己的資料夾裡
（`data/` + `config.local.json`），新版第一次啟動前**不要**
刪掉舊資料夾。把舊資料夾放在新下載旁邊，啟動新版一次——
旁邊的舊公司會被找到並複製過來，舊資料夾原封不動，啟動
視窗也會說明。旁邊若有好幾個舊資料夾會列出來、不亂猜；
自己把要的那個的 `data` 內容和 `config.local.json` 複製到
使用者資料資料夾。等辦公室打開、公司都在，再刪舊資料夾。
