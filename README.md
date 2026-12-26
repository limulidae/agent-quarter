# Agent Quarter

[![CI](https://github.com/limulidae/agent-quarter/actions/workflows/ci.yml/badge.svg)](https://github.com/limulidae/agent-quarter/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D20-339933.svg)](https://nodejs.org)

A pretty virtual office for your AI company — departments, a full org chart, and agents on any model, including your own.

**For personal use, on your own computer.** Agent Quarter is a
single-user local app: you run it for yourself, your AI subscriptions
and keys stay on your machine, and there are no accounts, no team
workspaces, and no cloud sync. It binds to `127.0.0.1` only — do not
expose the port to your LAN or the public internet (see
[SECURITY.md](SECURITY.md)).

[Website](https://limulidae.github.io/agent-quarter/) · [繁體中文](README.zh-TW.md) · [Changelog](CHANGELOG.md) · [Contributing](CONTRIBUTING.md) · [Security](SECURITY.md)

## Get started (no coding needed)

Nothing to install first — no Node, no npm, no terminal, no Docker.
The download bundles everything it needs.

1. **Download Agent Quarter for your computer** from the
   [latest release](https://github.com/limulidae/agent-quarter/releases/latest)
   **Assets**, and unzip it somewhere you will find again (for
   example your Desktop):
   - Windows: `AgentQuarter-<version>-win-x64.zip`
   - Mac (Apple Silicon M1/M2/M3/M4): `AgentQuarter-<version>-darwin-arm64.zip`
   - Mac (Intel): `AgentQuarter-<version>-darwin-x64.zip`
   - Linux: `AgentQuarter-<version>-linux-x64.tar.gz`
2. **Double-click the one file inside:**
   - Windows: `Agent Quarter.bat`
   - Mac: `Agent Quarter.app`
   - Linux: `Agent Quarter`

   Your browser opens with your office, already signed in. A window
   stays open while Agent Quarter runs — that is normal; close it
   (or press Ctrl+C) to stop. First-time setup happens on this
   computer, because your AI subscriptions sign in here; after
   setup, phones and other devices can sign in by pairing.

3. **Connect your AI subscriptions — as many as you have.** The wizard
   shows every service as a checklist: Claude Code, Cursor, Antigravity,
   Gemini CLI, OpenCode, API keys (OpenAI, Anthropic, Gemini, OpenRouter),
   your own company's AI server, or **demo mode** to look around first.
   Search or tick everything you already pay for; subscriptions connect with one
   press (no key to paste), API services ask for a pasted key. Then pick
   the **default brain** new employees start with. Later, the **AI
   service** tab shows only the services you joined — press
   **+ Add AI service** to search the full catalog by name or category
   (built to stay findable at 100+ connectors) — with honest status (verified
   working / added but not verified yet / test failed / installed but not
   added / program not found — nothing calls itself connected without
   proof), a Test button, and which employees use each service — add or
   remove any time,
   and give different employees different brains in Organization.
   Subscription model lineups change constantly, so model lists are
   probed live from your account (Cursor/Antigravity/OpenCode CLIs, or
   `GET /models` for API services), cached for five minutes, and can be
   refreshed any time with **Refresh models** on the service card or in
   the employee model picker; the picker also re-checks automatically
   when it opens on a stale list. If a model an employee uses disappears
   from the lineup, you get a warning with the closest alternatives —
   the setting is never swapped behind your back.
4. **Build your company.** Pick a starter team (solo, small business,
   newsroom, software team, or blank), name your company, and you land in
   your 3D office. Rename people, add departments and floors, and dispatch
   your first task.

**First setup is local; remote sign-in comes after.** Your office
lives on your own computer, not in the cloud, so the first setup
must happen there: your AI subscriptions sign in on that computer,
and your office key is created there automatically. The key exists
so only you can approve work your AI employees draft (sending email,
changing code) — not another program on the computer, and not a
stranger who finds the address. The start file signs you in with it
automatically; you normally never type it. If you open the office
address before setup, you will see a "First-time setup" page saying
exactly this, with the steps above.

**Use it from your phone.** After setup, open the office on your
computer and tap **Connect phone**. Scan the QR code with your phone
camera (or open the address on the phone and type the six digits).
The code works once and expires in five minutes; the phone then
stays signed in with its own session, which you can remove any time
in the same **Connect phone** panel. Your master key never leaves
the computer, and a paired phone is not the master: it can view the
office, dispatch and approve work, run routines, and edit the org,
but it cannot start pairing for another device, remove other
devices, open setup, export/import the company, or connect,
disconnect, or test AI services — those need the master key on the
computer.

Pairing alone does not put your office on the internet, and it does
not make the office reachable from anywhere. The phone must be able
to reach the office address — the same network, a VPN/Tailscale, or
your own reverse proxy/domain. If you already have such an address,
paste it once under **Connect phone → My office web address** and
tap **Save address**: the office then lets exactly that address in
(no config editing; subdomains and lookalikes stay refused), the QR
code uses it, and **Test my address** checks it answers. Removing
the address cuts that route off immediately, including live phone
connections. For access away from home, a VPN or Tailscale is the
safest route; if you expose the office through a public domain
instead, the key and pairing are what keep everyone else out —
never share them.

**Your key stays on your computer.** It is saved only in a local file
(`config.local.json`) that is never uploaded or shared, and it is only ever
sent to the AI provider you chose. You can remove it any time in setup;
disconnecting a service removes its key from that file, and any older
settings backup kept for a format update has its keys stripped out on
the next start, so a removed key does not linger in a copy.
Demo mode needs no key at all — every employee answers with clearly labeled fake replies and nothing is ever sent out, so you
can explore safely before spending anything. Demo is a separate on/off
switch: turning it on or off never touches your real services, keys, default
brain, or any employee's brain. Adding your first real AI service turns demo
off automatically; turning demo on deliberately afterwards survives editing a
service, and the banner then offers **Turn demo off** directly.

> **Windows / Mac warning on first launch?** These builds are not yet
> signed with paid Microsoft/Apple certificates, so Windows SmartScreen
> may say "Windows protected your PC" (click **More info → Run anyway**)
> macOS may refuse the first open: on macOS 15 and newer open
> **System Settings → Privacy & Security**, scroll down and click
> **Open Anyway**, then confirm (right-click → Open no longer works
> there); on older macOS, right-click `Agent Quarter.app` → **Open**
> → **Open**. That is expected for unsigned
> open-source builds, and only needed once.

### Where your company lives, and how upgrading works

Your company, settings, and keys are **not** in the app folder. They
live in your user data folder — Windows `%APPDATA%\AgentQuarter`,
Mac `~/Library/Application Support/AgentQuarter`, Linux
`~/.local/share/agent-quarter` — with logs in its `logs` folder and
backups in its `backups` folder. **Upgrading is just replacing the
app folder** with the newer download and double-clicking again:
people, departments, routines, connected services, and keys carry
over automatically. If a data format ever changes, the first launch
updates it step by step, saves a backup of the old format first,
and shows a plain notice that everything carried over; if anything
goes wrong it stops with your original data untouched. Opening
newer data with an older app is refused with an explanation instead
of mangling it.

**Coming from 0.1.0?** That version kept the company in `data/` and
the settings in `config.local.json`, both _inside its own folder_ —
so do **not** delete that folder before the first start of the new
version. Keep the old folder next to the new download and start the
new one once: the old company beside it is found and copied into
the user data folder (the old folder is left untouched), and the
start window says so. If several old folders sit beside it, it
names them instead of guessing; then copy the one you want —
its `data` folder contents and `config.local.json` — into the user
data folder yourself. Only delete the old folder once the office
opens with your company in it.

## Screenshot

![Agent Quarter 3D office](docs/screenshot.png)

_The real app, captured from a local run — no mockups. Your whole
company in one dollhouse building: departments, employees, live status.
Press **Share snapshot** in the office to download a PNG of your own
building and post it anywhere. Dark/light toggle and Cmd/Ctrl+K jump
palette included._

## For developers

Agent Quarter turns a group of AI agents into a company: a polished 3D office (multiple floors, department pods, live employee status), a complete org chart (you → chief of staff → department leads → staff), and per-employee model assignment — commercial CLIs (Claude Code, Cursor, Antigravity, Gemini CLI), OpenCode, or your company's internal OpenAI-compatible endpoint. Employees proactively patrol (email, GitHub issues, bug systems, code review, news), and outward actions (sending mail, commenting, merging, printing) wait in an approval queue.

Design premise: **runs locally, no Docker / VM required** — just Node ≥ 20 and the agent CLIs you want to use. The server binds to `127.0.0.1` only.

### Quick start (terminal)

```bash
npm install
npm run build
npm start
# open http://127.0.0.1:4600
```

The `start.bat` / `start.command` / `start.sh` scripts do exactly this
(check Node ≥ 20, install when dependencies changed since the last
install, build when the source changed since the last build) and open the
browser once the server answers. Set `AQ_NO_OPEN=1` to skip opening the
browser (and the press-Enter pause on failure) — that is how CI smoke-tests
`start.bat` on Windows and `start.command` on macOS.

Development mode (frontend hot reload, API + WebSocket proxied to port 4600; `npm run dev` sets `AQ_DEV=1` via cross-env so the Origin guard allows the Vite origin — production `npm start` does not):

```bash
npm run dev        # terminal 1: backend
npm run dev:web    # terminal 2: frontend at http://127.0.0.1:5173
```

On first start, a seed company is created: 3 floors, 9 departments, 20 employees. The UI is English by default with a Traditional Chinese switcher in the header (persisted locally). The seed company is English too; set `AQ_LOCALE=zh-TW` before first start for a Traditional Chinese seed. Existing data is never rewritten by locale changes. Several seed employees use the mock adapter, so you can dispatch tasks and see the whole flow with no API keys. Switch an employee's model to a real runtime to start real work.

### First-run setup API

The setup wizard is backed by local API endpoints (same Origin/Host guard and access token as every `/api/*` route):

| Endpoint                         | What it does                                                                                                                                                                                                                                                                                                                             |
| -------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /api/setup/status`          | `{ configured, demo, hasRealService, provider?, model?, keyMasked?, companyName? }` — the key is only ever shown as its last 4 characters                                                                                                                                                                                                |
| `POST /api/setup/save`           | Save provider (`openai` / `anthropic` / `gemini` / `openrouter` / `custom` / `cli` / `demo`), key, base URL, and model. The key is written only to `config.local.json` (mode `0600` where supported), never to `data/state.json` or the export. Creates/updates the `setup-model` catalog entry and moves mock-default employees onto it |
| `POST /api/setup/test`           | Tiny chat-completion probe (works with an unsaved key); returns `{ ok }` or a plain-language error                                                                                                                                                                                                                                       |
| `POST /api/setup/apply-template` | Replace the org with a starter template (`solo` / `small-business` / `newsroom` / `software` / `blank`) and set the company name; model catalog is kept, active tasks block the replace                                                                                                                                                  |
| `DELETE /api/setup/key`          | Remove the stored key; setup becomes unconfigured and setup-model employees return to mock                                                                                                                                                                                                                                               |

Anthropic and Gemini are reached through their OpenAI-compatible endpoints
(`https://api.anthropic.com/v1`, `https://generativelanguage.googleapis.com/v1beta/openai`);
OpenAI uses `https://api.openai.com/v1` and OpenRouter `https://openrouter.ai/api/v1`.
A custom base URL can override any of them (e.g. a company-internal endpoint).

## Organization setup: floors, departments, people

Everything is configured in the web UI's **Organization** tab — no JSON editing:

- **Floors** are derived from each department's floor field. Set a department to a new floor number (e.g. 4) and you have opened a new floor; the 3D office floor switcher gains a 4F automatically. Moving a department moves its employees with it.
- **Departments**: add / edit / delete, with name, floor, description, and a "confidential department (internal models only)" flag. Deleting a department deletes its employees too, after a confirmation naming everyone affected; it is blocked while a member task is running.
- **Employees**: add / edit / delete, with name, title, department, **manager (reporting line)**, default model, allowed models, fallback models, and workspace directory. Deleting a manager reassigns their reports to the manager's own manager.
- The org chart, 3D office, and department cards reflect every change immediately. State is stored locally in `data/state.json` (gitignored). Finished tasks beyond the newest 500 are archived to `data/task-archive.jsonl` in the same folder — nothing is deleted, and task search still finds them — so the office stays fast however long routines have been running.
- **Import / export**: export the organization (departments / employees / model catalog / routines, without endpoints or keys) as JSON for backup or moving to another machine, and import it back. Locally configured endpoints are preserved on import. Routines whose employee is not in the import are dropped and named in the result (deleting an employee/department disables their routines, so your own export always re-imports), and old exports naming the legacy `setup-model` brain remap those employees to your connected service brain (or the default/demo brain), also named in the result. Imports that would orphan active (queued/running/awaiting-approval) tasks are refused; deleting an employee or department with active tasks is likewise blocked.

## Models and adapters

An adapter is a connector: **one adapter per runtime kind**, not one per model. An employee is bound to a model-catalog entry (adapter + model name) and can be switched at any time:

| Adapter             | How it runs                                | Notes                                         |
| ------------------- | ------------------------------------------ | --------------------------------------------- |
| `mock`              | Built-in fake reports                      | Works out of the box, for validating the flow |
| `claude-code`       | `claude -p {prompt} --model {model}`       | Requires Claude Code installed and signed in  |
| `cursor`            | `cursor-agent -p {prompt} --model {model}` | Command configurable in local config          |
| `antigravity`       | `agy -p {prompt} --model {model}`          | Command configurable in local config          |
| `gemini`            | `gemini -p {prompt} --model {model}`       | Requires Gemini CLI installed and signed in   |
| `opencode`          | `opencode run {prompt} --model {model}`    | Main path to a company-internal model         |
| `openai-compatible` | `POST {endpoint}/chat/completions`         | Endpoint and key stay on your machine         |

**Model routing** (enforced server-side): dispatch can specify a model, otherwise the employee's default is used; if the primary fails, the fallback list is tried automatically. Employee allowlists, department runtime restrictions, and "confidential tasks use internal models only" are all checked on the server — a violating assignment errors out instead of being silently swapped.

**No fake completion**: mock is never an implicit fallback. If a real model fails and no real fallback succeeds, the task ends as `failed` with the real error visible. Mock only runs when you explicitly configure it (default, override, or fallback list), and mock output is always labeled — including a warning when it follows a real failure.

**CLI execution**: adapters spawn through `cross-spawn`, so npm-installed CLIs (`gemini.cmd` etc.) work on Windows. Stdin is closed (interactive CLIs fail fast instead of hanging), each adapter has a configurable `timeoutMs` (default 5 minutes), and timeouts kill the whole process tree. On server startup, tasks left running by a previous process are marked `interrupted` instead of stuck forever.

**Local config**: copy `config.example.json` to `config.local.json` (gitignored) to change CLI commands and the workspace allowlist (`workspaces`; employee workspace directories must be inside it). The setup-wizard API key lives only in this file (`setup` section, never committed); other keys live in environment variables and the model catalog stores just the variable name. See `.env.example`. **Never commit keys or company endpoints to the repo.**

**CLI sign-in variables (`passEnv`)**: AI programs do not inherit secret-looking environment variables (so a prompt-injected employee cannot harvest keys with `env`). If a CLI signs in through one — e.g. Claude Code via `ANTHROPIC_API_KEY`, or `gh` via `GH_TOKEN` — list the variable **names** under that adapter in `config.local.json`: `"adapters": { "claude-code": { "passEnv": ["ANTHROPIC_API_KEY"] } }`. Only those named variables are copied from the server's environment, only into that adapter's program; the secret value itself is never written to config. `AQ_*` names are always refused (the approval token must never reach an agent), as are code-loader variables (`NODE_OPTIONS`, `LD_*`, `DYLD_*`). `adapters.<kind>.env` can still set a value outright. Draft templates inherit their adapter's `passEnv` unless they list their own.

Local access token (always on): the API requires a token so other programs on this computer — including an agent employee that was prompt-injected — cannot read pending drafts or approve outward work in your name. You normally never see it: if you do not set `AQ_TOKEN` (shell or `.env` next to the start files), one is generated into `data/.session-token`, the start files open the browser signed in once, and a session cookie keeps bookmarks working. Scripts can send `Authorization: Bearer <token>`. Opening the page signed-out asks you to reopen via the start file or paste the token. `AQ_NO_TOKEN=1` in the shell (never `.env`) disables it for trusted local scripts, accepting the self-approval risk. Honest limit: an agent running as your OS user can read the token file — this is defense in depth, not a sandbox; keep untrusted work in a sandboxed CLI/workspace. A specific model name typed for an employee belongs to that employee's brain service: switching brains clears it, and services with no model list (Claude Code, Gemini CLI) accept a typed name.

**Cross-site protection**: every `/api/*` route (including the WebSocket upgrade) validates `Host` and `Origin`. Host must be `localhost`/`127.0.0.1`/`[::1]`; a browser `Origin`, when present, must be the same local origin on the server's port (the Vite dev origin on 5173 is allowed only with `AQ_DEV=1`). A malicious webpage therefore cannot read state or approve tasks through your browser, even without a token. Extra hosts/origins can be allowlisted via `allowedHosts`/`allowedOrigins` in `config.local.json`.

**"My own AI service" / OpenCode are not internal by default**: an address or
OpenCode setup may point at an outside provider, so confidential work only
uses them after you tick **"This runs on my own machines; confidential work
may use it"** and enter the exact model name. OpenCode without a model name
still works for ordinary tasks.

**Internal models must be configured**: seed internal entries start unconfigured (empty model name) and dispatch through them is refused with a clear error — an empty name would fall back to the CLI's own default, which may be an external model. Set the exact internal model name (and endpoint for OpenAI-compatible) in the Models tab first. The API also refuses to clear an internal model's name back to empty.

## Proactive routines and approvals

- **Routines**: scheduled automatic dispatch (email digest, GitHub issues, code review, and news patrol are built in, disabled by default). The Routines tab shows human schedules ("Weekdays 9:00") with a visual picker — frequency, time, weekday chips; raw cron lives only under Advanced. Times are in the **server's time zone** (labelled on the page; "next run" is computed by the server), because that is when routines fire. Schedules that never run (reversed ranges, 30 February) are refused at save time; day-of-week 7 means Sunday. Enable with the switch or run now from the card. What an employee can actually do depends on their runtime's tools (e.g. Claude Code MCP connectors).
- **Approval queue (two-phase)**: outward actions (sending mail, commenting, merging, printing) first run in **draft phase** — the agent produces the exact draft/plan; the queue shows it verbatim; approving runs the **execute phase** with the approved draft, rejecting ends the task. You never approve blind. Every phase is written to the audit log.
- **Draft-phase tool restriction** (enforced by the runtime, not just the prompt): mock and OpenAI-compatible calls have no tools at all. Claude Code drafts run read-only with `--tools Read,Grep,Glob,Bash`, an `--allowedTools` list of the read tools plus read-only `gh` commands (`gh pr view/diff/list/checks`, `gh issue view/list`) so a code-review draft can see the PR, `--disallowedTools Edit Write NotebookEdit WebFetch WebSearch`, `--strict-mcp-config`, `--setting-sources ''` (no user/project/local settings are loaded, so allow rules, hooks, and plugins cannot widen the draft) and `--permission-mode dontAsk` (anything outside the allowlist is denied; plan mode is not read-only for Bash, since Claude Code's classifier can approve commands there) — allowlist overridable via `draftReadOnlyTools` in local config. Side effects: Claude drafts no longer auto-load `CLAUDE.md`, and an API key that exists only in Claude's `settings.json` is not seen by drafts (put it in `adapters.claude-code.env`; a normal `claude` login is still read). Cursor drafts use `--mode ask --sandbox enabled`. For Antigravity, Gemini and OpenCode, tool restriction cannot be guaranteed (Antigravity allow rules take precedence in every mode, plan included, with no verified way to ignore user settings; Gemini plan mode is preview; OpenCode permission precedence and MCP coverage are not documented as enforceable), so their draft phase is **blocked by default** — configure a read-only `draftAdapters.<kind>` command in `config.local.json`, or explicitly list the kind in `acknowledgeDraftRisk` there to accept the risk. Creating an outward task for an employee with only such runtimes warns immediately, and the setup wizard notes beside Antigravity, Gemini CLI and OpenCode that outward tasks need these extra settings (Claude Code and Cursor work out of the box). Drafts run in the employee workspace (allowlist-checked) so read-only tools have repo context; set `draftUseEmployeeWorkspace: false` to isolate drafts in `data/draft-workspaces/` instead.
- **Execute phase must prove it**: exit code 0 is not proof an outward action happened. The execute prompt requires a final `AQ_RESULT: {"performed": true, "evidence": "<link/id>"}` line; without `performed: true` the task ends as `needs_verification` (never `done`, and never auto-retried on a fallback model, which could act twice). This is the agent's self-report, not independent proof — check the evidence, then in the Approvals tab choose **It already happened — mark as done**, **Close without doing it**, or **Approve again** (only if it did not happen) to re-approve the same preserved draft. A pretend demo draft is never executed as written: approving it after connecting a real service writes a real draft first for your approval. A server restart during the execute phase also ends as `needs_verification` (check first); an approved task that was only queued returns to awaiting approval, since nothing had started. If no runtime can execute at all (chat-only API or demo mode), nothing is attempted: tool-less candidates are skipped in favor of a CLI fallback, and otherwise the task returns to awaiting approval with a fresh approval so you can fix the setup and approve again. To let an employee actually perform actions, allow the specific tools in local config, e.g. Claude Code: `"args": ["-p", "{prompt}", "--model", "{model}", "--allowedTools", "Bash(gh pr comment *)"]`.
- **One task per employee**: dispatches to the same employee (manual, routine, or approval execute phase) queue FIFO with visible `queued` status instead of running concurrently in one workspace. Different employees run in parallel.
- **Live updates**: state changes are pushed over WebSocket (`/api/ws`, respecting `AQ_TOKEN`). The client reconnects with backoff and falls back to 15-second polling only while disconnected. Updates never reset the 3D camera or wipe form drafts.

## Employees pass work to each other

Work does not have to stop with one person. When you give a task, open
**More options → Then pass to** and pick the order — Cody fixes the
login bug, then Rhea reviews it, then Chad writes the release note.
Each colleague gets the work when the previous one finishes, with the
whole conversation so far (your request, handoff notes, result
summaries) in their prompt, and every hop is a real run on that
employee's own brain — outward hops still draft first and wait for
your approval, so a handoff never bypasses the gate. Employees can
also pass work on themselves: the prompt tells them they may end with
an `AQ_HANDOFF:` line naming a colleague and what to check next, and
the office validates it before dispatching. You can pass any task by
hand from its detail view (**Pass to a colleague**, with a note), and
the AI architect can set up a flow too ("Cody fixes it, then Rhea
reviews"). The full conversation — who passed what to whom, when, and
the note they left — is in the task detail, on each employee's card,
and in the task-history export. Chains stop visibly instead of
looping: at most 8 employees, no ping-pong, confidential work only
passes to colleagues who can run it on an internal model (refused in
plain words otherwise), and cancelling a step stops the chain.

## Walk inside your office

Tap **Walk inside** on the Office tab and you are on the floor at eye
height: **WASD / arrow keys** to walk, **drag** to look around,
**Shift** to hurry, **Esc** to leave; on a phone, a joystick walks
and dragging looks. Switch floors with the 1F/2F/3F pills while
inside. Every desk monitor is live — idle desktop when free, the
current task, its phase (drafting / executing / queued) and the brain
on it while working, amber **waiting for boss** when a draft needs
your approval. Confidential work shows only "Confidential work" on
screen, never the title or prompt. Walk up to someone and press
**E** (or tap them) to see their status, task, brain, start time,
latest draft/result and routines. The monitor shows the real
task/phase/brain; CLI output is not streamed token-by-token, so it
is not a live terminal.

## Run the company by chatting (AI architect)

Tap **Ask AI to redesign** (or press Cmd/Ctrl+J) and just say what you want:

- "Build a news department: a lead on Claude, two reporters on Cursor, weekday 9am news patrol"
- "Make the office night-neon and put my name on the roof sign"
- "Turn the office into a planet" / "Make it a castle" / "Pirate ship office, please"
- "Move Kevin to Engineering and switch his brain to Cursor"
- "Who is in Engineering right now?"

The AI proposes a structured plan and shows a preview diff in the chat — new
departments, hires, reporting lines, brains/models, routines, office design,
even dispatching or cancelling tasks. Nothing changes until you approve;
you can untick individual changes, keep chatting to revise the plan, and undo
the last applied plan. A backup is saved before every apply. The AI can never
connect services, touch API keys, mark anything internal/confidential-trusted,
or approve outward drafts — those stay manual, and every manual editing page
still works exactly as before for anything the AI cannot express. Demo mode
cannot make real plans; connect a real AI service first. Planning uses one
call to the brain you pick, with the same tool restrictions as an outward
draft, so the architect can only propose.

## Design your office

Click **🎨 Design my office** on the Office tab to open the scenery studio:
six presets (Warm Wood, Minimal White, Night Neon, Sakura, Ocean,
Industrial Loft) and custom controls — frame color, floor material/color,
glass tint, department palette, furniture style, plant density, time of
day (day/sunset/night), roof sign text/color, ground and tree colors —
all previewed live in 3D. The theme is saved locally, included in
config export/import, and can be copied as JSON to share. It contains no
secrets; invalid themes are rejected.

The building itself is parametric **blocks** you (or the AI architect)
compose, not a fixed preset list: what it stands on (garden plinth,
planet surface, floating island, ship hull, station deck), the roof
(pergola, glass dome, castle parapet, grand spire, sails, antenna +
dish, open), corner towers (0–4, adjustable height), a Saturn ring
(tilt/size/color), roofline spires, pillar material, and shell colors.
So "make it a planet" is planet surface + tilted ring + glass dome +
night; a castle is parapet + four stone towers; a pirate ship is hull

- sails. The floors, seats and nameplates never move, so every form
  stays fully usable. Compose one you love and save it under **My saved
  designs** (the architect can save its own creations too); saved designs
  travel with config export/import. Shapes beyond the blocks — a real
  animal, a moving machine — cannot be built, and the architect says so
  instead of pretending.

The org chart is a focused view (boss or anyone you click, two levels
below, breadcrumb + up-one-level) so it stays readable at any company
size; the Tasks tab is a status board, Approvals a grouped queue, and
the model catalog a searchable grid under AI service → Advanced.

## Architecture

```
shared/types.ts     Types shared by frontend and backend
server/
  index.ts          Fastify API (127.0.0.1 only) + static frontend
  dispatch.ts       Dispatch, approvals, fallback, status updates
  routing.ts        Model routing and policy (allowlists / confidential / department rules)
  adapters.ts       Runtime adapters (CLI spawn / OpenAI-compatible fetch / mock)
  scheduler.ts      Cron routines
  store.ts          JSON file store (data/state.json)
  seed.ts           Seed company (3 floors, 9 departments, 20 employees)
  config.ts         Local config and workspace allowlist
  security.ts       Origin/Host guard for the API and WebSocket
  setup.ts          First-run wizard: key storage, connection test, starter templates
src/
  App.tsx           Office / org chart / tasks / routines / approvals / models / organization
  Office3D.tsx      Three.js 3D office (floor switcher, department pods, employee status)
tests/              Unit tests for routing, cron, and adapter command building
```

The frontend receives live state over WebSocket and only polls (15s) while disconnected.

## Tests

```bash
npm test           # unit tests
npm run typecheck
npm run build
```

## MVP limitations (honest version)

- Storage is a JSON file — fine for one person on one machine. Concurrent multi-user editing and large task history need SQLite (the `store.ts` interface is isolated; roadmap uses `node:sqlite`, no native dependencies).
- CLI adapters are "dispatch once, wait for the result", not resident sessions. Employee status is idle / working / waiting / error, with no token-by-token streaming view.
- No login system — security relies on localhost binding, the Origin/Host guard, and the optional token. Do not expose the port to your LAN or the public internet. See [SECURITY.md](SECURITY.md) for supported versions and how to report a vulnerability privately.
- Each floor renders at most 8 department pods in 3D; additional departments appear in the cards below and in the org chart.
- Routines are scheduled patrols, not webhook-triggered.
- Download packages bundle the Node runtime and are smoke-tested in CI on Windows/macOS/Linux, but they are not code-signed yet (first launch shows the SmartScreen/Gatekeeper steps in Get started) and have not been tested on physical Windows/Mac machines.

## Roadmap

- SQLite storage, streaming CLI output
- Resident employee sessions and cross-department handoffs (automatic task reassignment)
- Budget / quota tracking, department policy editing UI (runtime allowlists)
- Signed installers (Microsoft/Apple code signing + notarization) so first launch has no SmartScreen/Gatekeeper warning
- Cloud office borrowing your local subscriptions via **quarterd**, the gatekeeper deciding who may use this computer's AI: local-only by default (dials nothing), or registered by pairing code to one named remote server it dials out to like cloudflared — disconnect revokes instantly (foundation shipped and tested locally; cloud not online yet — see [docs/cloud-quarterd.md](docs/cloud-quarterd.md))

## License

MIT
