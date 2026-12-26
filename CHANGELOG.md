# Changelog

All notable changes to Agent Quarter are documented here.
The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- **quarterd host agent (cloud foundation)**: `quarterd/` in this repo
  is the gatekeeper deciding who may use this computer's AI agents.
  Two deployments: **local-only** (default — only this computer's
  office, quarterd dials nothing, remote tasks refused in quarterd
  itself) or **registered to one named remote server** by pasting its
  pairing code, dialing out like cloudflared — no inbound port,
  subscription logins never leave the host. Disconnecting in the
  office ("Who can use this computer's AI?") kills the tunnel, erases
  the stored token, and revokes instantly. Protocol v1 with pairing-
  token auth, heartbeat, host-side brain allowlist, outward actions
  refused without boss approval + host policy, reconnect with
  backoff, audit log for mode changes and remote dispatches. Tested
  end-to-end against a local fake remote; the cloud itself is not
  online yet. See docs/cloud-quarterd.md.

- **Employees pass work to each other**: give a task a passing order
  (Cody fixes → Rhea reviews → Chad writes the note) under More
  options, pass any task by hand with a note, let employees request a
  handoff themselves via a validated `AQ_HANDOFF:` marker, or ask the
  AI architect to set up the flow. Every hop is a real dispatch on
  the receiver's own brain with the conversation so far in their
  prompt; outward hops still draft and wait for approval. The full
  thread (who → whom, when, note, result summary) shows in task
  detail, on employee/walk cards, and in the task-history export
  (confidential message text redacted there). Guards: 8-hop cap,
  ping-pong stop, confidential work only to internal-model colleagues
  with a plain refusal otherwise, cancel stops the chain, every hop
  audit-logged.

- **One-click office web address**: owners who already reach the
  office through their own domain/tunnel/VPN no longer hand-edit
  `allowedHosts`/`allowedOrigins`. Paste the address once under
  **Connect phone → My office web address** and the Host/Origin guard
  allows exactly that host/origin (no wildcards, subdomains,
  lookalikes, or other ports), pairing QR codes use it, and
  **Test my address** probes only `/api/welcome` on the saved origin
  (no redirects followed, no credentials sent) with a plain-language
  verdict — including "sign-in protection in front is fine" for
  Cloudflare-Access-style setups. The address lives in local config
  only (never company backups), changing it is master-key only and
  audit-logged, and removing it immediately refuses that host and
  ends live device connections. Agent Quarter still never publishes
  itself: without the owner's tunnel/VPN/domain there is nothing for
  a phone to reach.

- **Standing instructions per employee**: tell each employee how to
  always work ("check email, GitHub issues and the bug system;
  summarize before acting") once, in the employee form or through the
  AI architect. The instructions are sent to that employee's brain
  before every task (draft and execute alike; they never override an
  approved draft), travel in config export/import, and a confidential
  department's instructions stay internal — the architect's planning
  summary redacts them like confidential routine prompts.
- **Precompressed frontend**: the build now emits gzip + brotli
  siblings for JS/CSS/HTML and the server serves them by
  Accept-Encoding (first paint ~488 KB raw -> ~148 KB gzip / ~134 KB
  brotli; the 3D chunk 568 KB -> 150 KB / 136 KB). The immutable
  cache header on hashed assets also actually applies now — it was
  being overridden by the static sender's own max-age=0.

- **Walk inside the office**: first-person mode on the Office tab
  (WASD/arrows + drag to look, touch joystick on phones, Esc to
  leave, floor switcher while inside). Desk monitors are live:
  idle desktop, current task title + phase + brain with typing
  animation while working, amber "waiting for boss" when a draft
  needs approval. Confidential work is masked on screen ("Confidential
  work", no title, never prompt text). Walk up to an employee (or
  click them) for a detail card with status, phase, brain, start
  time, latest draft/result preview and routines. Monitor refresh
  is throttled to twice a second and only for animated screens.
  Honest limit: CLI output is not streamed token-by-token, so the
  monitor shows the real task/phase/brain, not a live terminal.

### Fixed

- **Faster first load, honest labels**: the Traditional Chinese
  messages now ship as their own chunk (loaded only when zh-TW is
  chosen, preloaded before first paint when it is the saved
  language — no English flash), and React ships as a stable vendor
  chunk that stays cached across updates; the app chunk dropped from
  444 kB to 178 kB. Finished chain tasks no longer re-send their
  whole conversation in every live update (newest messages only;
  full thread still in task detail). The org-chart button that said
  "Fit" is now "Frame team" (a wide team still pans at readable
  size, by design), the office employee search placeholder fits its
  box, and service-picker descriptions and routine prompts wrap to
  three lines instead of cutting off mid-sentence.

- **Large task history no longer slows the office down**: the
  archive is summarized through a small sidecar index instead of
  being re-read on every update, finished-task retention is
  byte-aware (older finished tasks move to the archive sooner,
  still searchable and exportable — nothing is deleted), and
  history search returns previews instead of full texts. Restoring
  a company backup while work is in progress is now refused with a
  plain explanation instead of washing running employees back to
  idle or swapping the brain under an approved draft. The AI
  architect's refreshed preview keeps its missing-model warning.
  Demo-only AI services page, service picker scroll hint, and org
  chart height polished.

- **Issues #98–#108**: start files quote the token path so a folder
  name with a space no longer opens the page signed out (#98);
  "Show more" stays while loaded older tasks are still hidden
  (#99); an approved AI plan that would cancel/move work its
  preview did not name now applies nothing and returns the updated
  preview for a fresh approval, no new AI call (#100); CLI failures
  no longer blame SSH_AUTH_SOCK/GH_TOKEN unless the error itself
  mentions git/SSH/GitHub, and never after a time limit (#101);
  upgrading from 0.1.0 is documented everywhere (EN + zh) and the
  launcher finds a single old company folder beside the download
  and copies it over, original untouched (#102); the Mac payload
  (runtime, launcher, app) now lives inside the .app bundle under
  Contents/Resources so App Translocation from Downloads can start
  it, with a dialog if a part is missing, macOS 15 "Open Anyway"
  steps in all docs, and CI smoke-tests the bundle copied alone
  (#103 — not yet verified on a physical Mac); the launcher treats
  a port held by a silent/non-web service as busy and tries the
  next port (#104); walk-mode collision uses world-space desk
  positions with pod-scaled radius, precomputed per floor build
  (#105); leaving the Office tab exits walk mode and the Walk
  button waits for the office to load (#106); the sign-in page
  names both key locations (user data folder for the download
  package, data/.session-token for the start-file install) — the
  wrong-key message already existed (#107); new settings files
  carry schemaVersion so a fresh install is not mistaken for an
  old format, and pre-migration settings backups have their API
  keys stripped on start so a disconnected key does not linger in
  a copy (#108).

- **Vanished specific models warn everywhere**: when an employee's
  chosen model disappears from the account's refreshed list, the org
  chart, employee table, employee card and the task form now warn
  plainly (with the closest current alternatives) instead of only
  the AI-service card and employee drawer. Dispatch still sends the
  model exactly as chosen — never a silent swap — and the task says
  so up front. Warnings are derived from the last known catalog of
  the currently connected account only; no known list, no warning.
- **Approval decisions must name the draft**: approve/reject without
  an `approvalId` is refused (400) instead of deciding whatever draft
  is pending; a stale tab or script can no longer approve unseen.
- **Model refresh account race**: changing a key/endpoint or
  disconnecting mid-refresh no longer returns or caches the previous
  account's model list; in-flight probes are keyed by account and
  superseded results are dropped.
- **Lazy panels show they are opening**: "Design my office" (and the
  setup wizard buttons) disable with an "Opening…" label until the
  panel mounts, instead of looking like a dead click. Phone architect
  suggestion chips wrap instead of clipping at the panel edge, example
  prompts no longer name a seed employee who may not exist, and
  drawers/modals use a near-opaque surface so page text no longer
  ghosts through (both themes).
- **Confidential marks survive every relax path**: deleting an
  employee through the AI architect, or restoring a backup where a
  confidential department comes back open, now pins the internal-only
  mark on surviving routines and tasks (and names it), matching the
  manual paths. Finished legacy tasks keep their mark too, so history
  export cannot wave confidential work through. The architect's
  company summary no longer sends a confidential department's
  description to the planning brain.
- **Import id safety**: Windows reserved names (`CON`, `NUL`, `COM1`,
  `con.txt`), trailing-dot ids, the reserved `architect` id, and
  case-folded duplicates (`Emp-A` vs `emp-a`, one shared workspace
  folder on Windows/macOS) are refused with a named error. Imported
  employee workspaces kept from a backup are named in the adjustments
  instead of going live silently; adjustment lists and id lists are
  bounded.
- **Agent environment**: session/auth/private/cookie/bearer and
  credential-bearing `*_URI` variables are stripped from agent CLI
  children, and loader/`AQ_*` checks are case-insensitive for Windows.
- **Saved office designs**: a preset with no design in it is an error
  instead of a silent default; case-folded duplicate ids refused.
- **GUI**: office toolbar buttons no longer wrap to uneven heights
  (the hint gives way on narrower windows), the phone language picker
  shows the full label, and the AI-service page's setup button carries
  its explanation instead of sitting alone.

## [0.2.0] - 2026-12-26

### Added

- **First-setup front door + phone pairing**: an unauthenticated
  visitor no longer meets unexplained "access token" jargon. Before
  setup, the address shows a plain-language "First-time setup" page:
  the office lives on your own computer, first setup happens there
  (subscriptions sign in there, the key is created there), numbered
  steps, why a key exists, and that remote sign-in comes after.
  After setup, the sign-in page offers three human paths — start
  file on the computer (auto sign-in), connect this phone/tablet, or
  paste your key (advanced, collapsed, with where-to-find steps) —
  and honestly notes when the office is reachable over the internet.
  **Connect phone** in the header shows a QR code + six-digit code
  (single-use, five-minute expiry, rate-limited guessing); the phone
  gets its own revocable session cookie (HttpOnly, SameSite=Strict,
  Secure on HTTPS), listed with name/date and removable any time.
  Only session hashes are stored (`data/devices.json`, 0600, outside
  company backups); the master key never appears in pairing payloads.
  Pair/revoke are audit-logged. The setup wizard's opening screen now
  explains what setup does and why before asking anything.

- **Download-and-double-click packages**: releases now ship one zip per
  OS (Windows, macOS Apple Silicon, macOS Intel, Linux) with the
  official Node runtime bundled inside — no Node install, no npm, no
  terminal. Double-clicking opens the office in the browser already
  signed in; the launcher picks a free port, writes logs next to the
  data, and stops cleanly. Company data lives in the per-user data
  folder (not the app folder), so upgrading is replacing the folder;
  data from old in-folder installs is copied over on first run.
  Packages are built and smoke-tested per OS in CI on version tags.
  Honest limits: not code-signed yet (SmartScreen/Gatekeeper
  first-open steps are documented), not tested on physical
  Windows/Mac machines.
- **Versioned data formats with automatic migration**: state, settings
  (config.local.json), theme/saved designs, and the task archive each
  carry an explicit schema version. Older data migrates step by step
  on first launch after a pre-migration backup is saved; failure
  stops with the original untouched and a plain-language message,
  and the first launch shows an "updated, everything carried over"
  notice. Newer data opened by an older app is refused with an
  explanation instead of being mangled.

- **Parametric building shapes**: the office shell is now composable
  blocks — base (garden plinth / planet surface / floating island /
  ship hull / station deck), roof (pergola / glass dome / castle
  parapet / grand spire / sails / antenna + dish / open), 0–4 corner
  towers with adjustable height, a Saturn ring (tilt/size/color),
  roofline spires, pillar material, shell colors and proportions —
  validated server-side field by field, unknown/out-of-range refused.
  Floors, seats and nameplates never move, so every form stays usable.
  The AI architect composes novel buildings from the blocks ("make it
  a planet" = planet + tilted ring + dome + night; castle, space
  station, pirate ship, treehouse likewise), previews the shape in
  plain language, and can save its creation by name; the scenery
  studio gets the same controls plus **My saved designs** (save /
  apply / delete). Saved designs travel with config export/import;
  older themes load as the classic building. Also fixed: an architect
  `set_theme` op carrying only theme fields (no preset) was refused.

- **AI architect chat** ("Ask AI to redesign", Cmd/Ctrl+J, floating button):
  run the company by talking. The chosen brain proposes a structured plan
  (departments, employees, reporting lines, brains/models, routines, theme,
  company name, task dispatch/cancel), the preview diff renders in chat with
  per-change toggles and cascade consequences named, and nothing applies
  until the boss approves. Apply is transactional with a safety backup,
  audit entry, stale-plan refusal, and one-tap undo of the last plan.
  Plans are validated field-by-field server-side: no internal/confidential
  trust marks, keys, endpoints, service connect/disconnect, or approvals can
  be expressed; routine safety flags can be raised, never lowered. Planning
  runs with draft-phase tool restrictions; demo mode honestly refuses to
  plan. All manual editing pages remain fully functional, with
  "edit manually instead" links from the preview.

### Security

- **The approval gate now holds against local programs, not just web
  pages.** The API always requires an access token: set `AQ_TOKEN`, or
  one is generated into `data/.session-token` and the start files sign
  the browser in (session cookie afterwards). Before, a prompt-injected
  agent employee could curl the API and approve its own outward draft.
  `AQ_NO_TOKEN=1` (shell only) opts out for trusted scripts. CLI
  children no longer inherit ambient secret env vars, Claude drafts
  cannot read credential files into draft text, data files are
  owner-only (0600/0700), and Ctrl+C stops running agent CLIs instead
  of orphaning them.

### Added

- **Download your whole task history.** The Tasks page now offers
  **Download history (Excel)** and **Download history (JSON)** — every
  task ever given, including old archived ones, with prompt, draft and
  result in one file. The download sits behind the same access token
  as the rest of the app, contains no keys, and CSV cells are made
  safe to open in a spreadsheet.
- **Missed routine firings are reported, not silently dropped.** When
  Agent Quarter reopens, each enabled routine counts the firings that
  fell while the app was closed and shows them on its card (and in the
  log) until its next run. They are never auto-run on reopen — that
  could spend quota or act outward unasked; **Run now** is there when
  you still want it.
- **The command palette (⌘K) does things, not just jumps.** New task,
  new routine, add AI service, design my office, dark/light mode, and
  language switching are actions in the palette; task search covers
  the full history (including the archive) and opens the task itself;
  a department jumps to its floor.

### Fixed

- **Architect chat no longer loses plans or conversations (#83/#86).**
  Planning now runs as a server-side job: `POST /api/architect/chat`
  returns a job id promptly and the page polls
  `GET /api/architect/chat/:jobId` (same sign-in; jobs are bounded and
  expire, unknown ids are a plain 404), so proxies, closed tabs and
  reloads cannot lose a finished plan — the page remembers the job id
  and collects the result after a reload. Closing the chat deliberately
  (✕, Esc, clicking outside) keeps the conversation and any pending
  plan: the chat stays mounted, hidden, and reopening shows the same
  messages; an in-flight answer still lands.
- **CLI sign-in variables can be named per adapter (#80).**
  `adapters.<kind>.passEnv: ["ANTHROPIC_API_KEY", ...]` in
  `config.local.json` copies only those named variables from the
  server's environment into that adapter's program — names only, the
  secret is never written to config. `AQ_*` and code-loader variables
  are always refused; malformed lists are dropped, never a crash. The
  CLI failure hint now points at `passEnv`.
- **Replacing a saved office design must be explicit (#92).**
  `POST /api/theme/presets` with a same-name (case-insensitive) design
  now returns 409 and changes nothing unless the caller sends
  `confirmReplace: true` (a real boolean — `"false"` is refused); the
  scenery studio sends it only after its confirm dialog.
- **Confidential routines keep their mark on every manual path (#95).**
  Reassigning a routine out of a confidential department, moving its
  employee out, switching the department's confidential rule off, and
  deleting the department (or the employee) now pin
  `confidential: true` on the routine itself with an audit entry, so
  its next firing still runs internal-only and its prompt stays
  redacted in the architect summary.

- **Status honesty:** a CLI that is merely signed in no longer reads
  "Verified working" (quota/model can still fail) — verified needs a
  real task or test, and changing the CLI model clears it. A test
  request answered with an empty/non-AI 200 no longer verifies a key,
  and an empty answer from a CLI or API is a visible failure, never
  "done".
- **Restoring a backup is recoverable and honest:** the UI previews
  department/employee counts and asks first, the current company is
  backed up on disk before replacing it, and brains that cannot run
  on this machine (no key/address/connection) are named in the result.
- **A failed save no longer crashes or lies:** disk-full/read-only
  saves are recorded, shown as a warning banner, and retried in the
  background instead of throwing through the scheduler/dispatch or
  returning a misleading error for a change that already happened.
- **Removing a service asks first** (its key is deleted, employees
  move to Demo) and is refused while unfinished work would be
  silently re-brained. The default brain can no longer be a seed
  brain nobody connected, and a chosen backup brain is always allowed
  and never runs twice as its own backup.

- **A task that may already have acted (`needs_verification`) now
  counts as active everywhere:** its routine no longer refires over it
  (which could double-send), and deleting its employee/department,
  importing over it, or replacing the company is refused until it is
  resolved. Cancelling after an execute attempt no longer promises
  "nothing was sent".
- **An approved draft survives setup problems.** If executing cannot
  even start (model removed, routing tightened, workspace not
  allowed), the task returns to the approval queue with the draft
  preserved instead of failing and burning the approval.
- **Backup import trust is by identity, not id alone.** The
  confidential-routing `internal` mark (and this machine's endpoint /
  key reference) only carry over when the imported model has the same
  adapter and model name as the trusted local one, and imported
  routines always arrive switched off, named in the import notes.
- **Standard cron day rules:** when both day-of-month and day-of-week
  are restricted, either matching fires (as in cron), and `2/5`
  steps from 2 to the field maximum.
- Clicking an employee in the office now aims the dispatch form at
  them; the form reconciles stale employee/model choices and cannot
  double-fire. A re-drafted long draft must be read again before
  approval, instead of inheriting the previous draft's viewing.

### Changed

- **History no longer slows the office down as it grows.** The live
  state push now carries active work plus the newest 150 finished
  tasks (long text trimmed to a labeled preview; full text loads on
  demand in the detail view) with honest totals, instead of every
  task ever run. Finished tasks beyond the newest 500 move to
  `data/task-archive.jsonl` — nothing is deleted, and task search
  (now full-text over title, prompt, draft, and result) plus each
  column's **Show more** still reach them. Column counts are real
  totals, not the number of cards on screen. The 3D office also
  skips rebuilding its world when a state push changes nothing it
  can show, and label textures are cached across rebuilds.

### Added

- **Cancel and dispatch-again for tasks.** A queued or waiting task can
  be cancelled before it runs (a running task is refused plainly, since
  its action may already be happening), and a failed, interrupted,
  rejected, or cancelled task can be dispatched again with the same
  wording and settings — no retyping. A task whose execute attempt
  already ran can never be dispatched again this way.

### Fixed

- **Drawers were clipped to the panel behind them.** The glass panels
  use `backdrop-filter`, which confines fixed-position descendants to
  the panel's box, so task/employee drawers, the theme studio, and the
  service picker rendered only as tall as the panel and cut off their
  content. They now portal to the page body and cover the full window.
- **Changing an employee's department takes their active tasks along,**
  so the confidential (internal-only) and allowed-runtime policy
  follows the employee; leaving a confidential department pins the
  internal-only rule onto the task itself.
- **Approval decisions name the draft that was read.** A stale tab
  approving after a newer draft replaced the one on screen now gets a
  plain "the draft changed" refusal instead of executing an unread
  draft; approval buttons lock while deciding and show errors.
- **Routine toggle is idempotent** (the client sends the target state,
  so double-clicks and retries cannot flip twice), routines skip a
  firing while their previous task is still in progress instead of
  stacking quota-spending runs, and "last run" is only recorded after
  a task really exists.
- **Connection tests are burst-bounded** (each API test spends a real
  request), action routes refuse unknown fields, theme
  `floorOverrides` refuses arrays, and Enter during IME composition no
  longer triggers search/palette selection.

- **Setup and AI-service forms can no longer be inverted by wrong-typed
  JSON.** `internal:"false"` used to mark an outside endpoint as
  internal (confidential work could route there), `confirmReplace:
"false"` replaced the company, and `fromSkip:"false"` counted as
  skipping the wizard. Those routes now validate every field like the
  org routes: booleans are booleans, unknown fields are refused, keys
  and model names are length-capped, flag-shaped model names are
  rejected on every path, and server addresses are normalized (query,
  fragment, and dot segments refused/resolved). Workspace allowlist
  checks resolve symlinks, employee workspaces are validated when
  saved, catalog-model endpoints must be real URLs and cannot borrow
  Agent Quarter's own `AQ_*` variables as a key, endpoint replies are
  size-capped, and model-list force-refresh is burst-bounded.

- **A specific model name stays with its own service (#58/#59).**
  Switching an employee's brain (form, quick switch, disconnecting a
  service, picking a new default brain, legacy import remap) used to
  carry e.g. a Cursor model name onto Claude Code, and routing
  applied it to whatever candidate happened to be first. The name is
  now cleared on every brain move and applied only to the brain it
  was picked for. The employee form's specific-model field is always
  a text input — services with no model list (Claude Code, Gemini
  CLI) no longer show a dropdown containing only "Service default"
  while the hint says to type; a known list is offered as suggestions.
- **Opening the AI service page no longer runs programs you never
  added (#60).** Account/model/version probing now happens only for
  added services (or when you press Add/Test/Refresh), all services
  probe in parallel, and known account/model data answers immediately
  while stale data refreshes in the background. A detected-but-not-
  added program still shows as installed with its Add button.
- **The approval button stops promising a real draft it cannot write
  (#62).** In demo mode it now offers "Turn demo off" / "Add an AI
  service first", and when every brain the employee can use is mock
  or draft-blocked (Antigravity/Gemini/OpenCode without local draft
  config) it says so and leads to the AI service page. "Approve —
  write a real draft first" appears only when that will happen.
- **Per-floor theme colors can be cleared (#63).** A theme patch
  carrying `floorOverrides` replaces the whole map, so presets and
  the floor-color picker (which send `{}`) actually clear them.
- **Start files honour `.env` `PORT`/`AQ_TOKEN` (#64).**
  `start.sh`/`start.command`/`start.bat` read both from `.env` (shell
  wins), open the browser at that port with `?token=` attached, and
  an empty or invalid `PORT` falls back to 4600 instead of a random
  port. `.env` parsing treats empty values as unset and strips
  inline comments after unquoted values. Opening the page without
  the token now shows a paste-the-token gate instead of an empty
  office. Windows start file remains unverified on a real Windows
  machine.
- **The app can no longer save a company its own backup refuses
  (#65).** Department/employee/brain/routine counts are capped on
  create at the same limits restore enforces, the floor field is
  1–99 with empty no longer becoming floor 0, and restoring an older
  out-of-range backup clamps floors and truncates over-long fields,
  naming every adjustment in the result instead of refusing the
  whole file.
- **Tests no longer start a real Claude Code session (#61).** The
  missing-CLI test points at a nonexistent `claude` path and always
  asserts the full friendly message.

### Security

- **Org/task routes now check JSON types like imports do.** The live
  POST/PATCH routes trusted the body: the string `"false"` is truthy, so
  `{"enabled":"false"}` turned a routine on, `{"outward":"false"}` made
  a task outward, and `{"confidentialOnlyInternal":"false"}` flipped a
  department's confidential routing — the opposite of what was sent.
  Object names and text floors were persisted verbatim, a routine PATCH
  could forge `lastRunAt`, a model PATCH accepted unknown runtimes, and
  null or string bodies crashed with a 500. Every field is now validated
  against a spec (text/boolean/floor/runtime/list, import's length caps,
  unknown fields refused) and a refused request leaves state untouched.

- **Encoded URLs can no longer bypass the local guard.** The
  Host/Origin/token check judged the raw URL string, but the router
  decodes percent-encoding — so `/%61pi/state` (and the WebSocket and
  approve routes) skipped every check, letting a malicious webpage read
  state or approve tasks. The guard now judges the decoded path, covers
  the static UI as well as `/api/`, compares the token in constant time,
  accepts `?token=` only for the WebSocket upgrade, and the page scrubs
  the token from the address bar after reading it. Responses also carry
  `X-Frame-Options: DENY` / `frame-ancestors 'none'` (the office cannot
  be iframed for clickjacking), `nosniff`, and `Referrer-Policy:
no-referrer`.
- **A saved API key is never sent to a different server.** Changing a
  provider's base URL to another origin without re-pasting the key used
  to reuse the stored key against the new address (setup save, service
  connect, and the test probe). It now asks for the key again, and a
  connection-backed brain always uses the connection's own address, so
  editing a model row cannot redirect the saved key.
- **Agent CLIs no longer inherit Agent Quarter's environment.**
  `AQ_TOKEN`/`AQ_CONFIG_PATH`/`AQ_DATA_DIR` are stripped from CLI
  children (including account probes), so a prompt-injected agent cannot
  call the local API to approve its own outward task. CLI output
  accumulation is capped at 2M characters with a truncation note instead
  of growing without bound.

- **Company backups are treated as untrusted input.** Restoring a backup
  used to spread its objects straight into state: a crafted file could
  carry duplicate ids, string "booleans", extra fields (an `apiKey`
  smuggled onto an employee was stored and re-exported), a flag-shaped
  model name (`--dangerously-skip-permissions`), and — worst — an
  `internal: true` claim on an external CLI, which would have routed
  confidential work outside. Imports are now rebuilt field-by-field with
  type checks, duplicate-id refusal, and count caps; the internal mark
  survives only for models this machine already trusts as internal (or
  the demo brain), otherwise it is removed and named in the result so you
  can re-mark it yourself. Flag-shaped model names are also refused when
  adding or editing employees and models. `/api/health` no longer needs
  the access token (the start scripts poll it before opening the
  browser; it reveals only the app name, and the Host/Origin guard still
  applies), and `.env` next to the app is actually read now, as
  `.env.example` always promised — shell values win, and path-steering
  variables are never taken from the file.

### Changed

- **Quieter header, honester Demo card.** The pending-approvals pill no
  longer sits in the header as a bare unexplained "0" — it appears only
  when something actually waits. The Demo service card drops its
  meaningless **Test** button and its duplicated description line, and
  the org-chart Boss card now shows the company size instead of empty
  space.

- **Organization page in plain language.** "Export/Import organization
  JSON" is now "Download company backup" / "Restore company from
  backup", the hint no longer mentions `data/`, and the department /
  employee search placeholders fit their boxes. Org-chart cards reserve
  bottom room so the collapse and "+N below" pills no longer cover the
  department/model line. `PATCH /api/theme` now merges into the current
  theme and rejects unknown or empty patches instead of silently
  resetting the office scenery to defaults.

- **Faster first paint, calmer 3D office.** The 3D office (three.js) now
  loads as its own chunk behind a same-size loading placeholder, so the
  initial JavaScript drops from ~942 kB to ~399 kB and non-office tabs
  never wait on it; the snapshot button stays disabled until the office
  is ready instead of silently doing nothing. The render loop stops
  entirely while the canvas is off-screen or the tab is hidden, renders
  on demand only under `prefers-reduced-motion` (dragging, zooming,
  resizing and state changes still repaint), caps at 30 fps while
  nobody is working and the camera is still, and steps the pixel ratio
  down on GPUs that cannot keep up instead of staying pinned at 2x.
  Off routines no longer fade the whole card — a dashed top edge and a
  muted schedule line mark them off while text and buttons stay
  readable, and **Run now** on an off routine explains it runs once
  anyway. Service-picker descriptions wrap to two lines instead of
  ellipsising mid-sentence.

### Added

- **Live model catalog refresh.** Subscription model lineups change
  constantly, so model lists are now probed live from the account —
  `cursor-agent models`, `agy models`, `opencode models`, or
  `GET /models` for API services with the configured key — cached for
  five minutes, with a **Refresh models** button on the service card and
  in the employee model picker (which also re-checks automatically when
  it opens on a stale list, and refreshes in the background on connect).
  Cards and picker show model count and last-updated time; a failed
  refresh keeps the previous list labeled stale with the plain-language
  reason. If an employee's chosen model disappears from the lineup, the
  card and picker warn and suggest the closest alternatives — the
  setting is kept, never silently swapped. Positioning is now explicit
  in README (EN + zh-TW) and in-app copy: **personal use, single-user,
  local only** — no accounts, team workspaces, or cloud sync; do not
  expose the port.

- **CLI account detection + per-employee model choice.** Service cards now
  ask each CLI who is signed in — `claude auth status`, `cursor-agent
status/about`, `agy login --status` + `agy usage --json` (quota windows),
  `opencode auth list` — and show account email, plan tier, sign-in expiry
  and quota remaining, probed locally with no prompt sent and no quota
  spent. A probe proving sign-in marks a joined service verified; proving
  signed-out demotes it. Gemini CLI has no status command, so its account
  stays honestly unknown. Cursor/Antigravity model lists (`cursor-agent
models`, `agy models`) are discovered and cached; in Organization each
  employee can pick a specific model (searchable, e.g. Grok for one
  employee, Codex for another), passed via `--model` on dispatch. Account
  info is never stored in state, config or exports.

### Fixed

- **Approving a pretend draft no longer spends the approval.** When a
  demo draft could not be replaced by a real one yet, every Approve
  click recorded an "approved" decision plus a fresh pending approval —
  the history read as approved ×N with nothing sent. The same approval
  now stays pending (audit: `approval.waiting`) until a real draft can
  be written. Org-chart cards show department and model on separate
  lines so long model names are not ellipsised away, and the Boss /
  active floor-card sub-lines are near-white instead of faint pale green.

- **Can-it-be-better round 1 (2026-12-25 screenshot review, every tab at
  desktop/mobile × light/dark).** Dark mode: the demo banner's honest
  "answers are pretend" warning was white text on pale yellow — now
  readable, and the tab pill no longer keeps its light wash. At 1440px
  the last tab was clipped to "Organiz"; the brand subtitle and long
  pending label now yield before tabs scroll. On phones the topbar
  wrapped into three rows and the bottom-nav labels overlapped
  ("RoutineOrganization") — one slim top row, short tab labels
  (Office/Chart/Tasks/Approve/AI/Patrol/Company) with full names for
  screen readers. The AI-service picker modal was wider than a phone
  screen, clipping its Add button; rows wrap now, and service
  descriptions wrap to two lines instead of truncating mid-sentence.
  In the setup wizard, clicking "Save and continue" with nothing ticked
  failed silently below the fold — the message now appears inside the
  sticky footer, Esc closes like the ✕, and focus lands in the dialog.
  Org-chart cards are slightly narrower/shorter so a drilled-in team
  fits at a readable zoom without edge cards clipped, and the
  department/model line no longer collides with the "+N below" pill.
  The AI service tab said "Nothing added yet" above a visible Demo
  card — it now says "Demo only — no real AI added yet"; counts read
  "5 employees", not "5 employee(s)". Service icons are the same inline
  SVG set as the rest of the UI (Antigravity was an emoji satellite).
  The page itself now starts as English with a favicon and description,
  and the document language/title follow the UI language switch.
  Honesty catch from the test run: Antigravity counted as "verified"
  when its login probe merely exited 0 with unrelated output — sign-in
  now requires the signed-in evidence itself, otherwise it stays
  unknown.

- **Issues #52–#57 round.** Route tests now spawn the server on an
  OS-assigned port (never the app default 4600) with a random `AQ_TOKEN`
  on every request and abort if the child exits early, so a test can never
  mutate a real running company (#52). Deleting an employee disables their
  routines like department deletion does, and importing an export whose
  routines reference a deleted employee drops those routines by name
  (reported in the response and UI) instead of refusing — your own export
  always re-imports (#53). Adding your first real AI service turns demo
  mode off server-side, and if demo is on while a real service is already
  connected the banner says so and offers **Turn demo off** directly;
  deliberately turning demo on later still survives editing a service
  (#54). "My own AI service" / OpenCode joined before internal became an
  explicit choice no longer keep an assumed internal mark: a one-time
  startup migration records `internal: false` when no explicit value was
  ever chosen (explicit choices are never overridden), so confidential
  work cannot silently leave and empty-model OpenCode works for ordinary
  tasks (#55). Old exports naming the legacy `setup-model` brain import
  cleanly: references remap to the connected service brain (or the
  imported/current default, else demo), the dead entry is dropped, and
  the remap is named in the response and UI (#56). The wizard's
  company-name sign now renders the name on the sign pill (it was white
  text on the pale ground), truncating long names with an ellipsis and
  shrinking to fit CJK names (#57).

- **Issues #33–#51 hardening round.** Scenery colour drags preview locally,
  save after a pause, and coalesce into one audit entry instead of erasing
  history. Refused imports now validate everything (theme, default brain,
  routines) before touching the company, honour the exported default brain,
  and restore connected-service brains. Deleting a department moves waiting
  tasks with employees who moved away (keeping confidentiality). Routine
  "next run" is computed by the server with its time zone labelled; day-of-week
  7 means Sunday, reversed ranges and impossible dates are refused, and
  next-run results are cached. Choosing a catalog model as an employee's
  default also allows it. The sticky topbar/toolbar work again
  (`overflow-x: clip`, toolbar offset below the topbar) and tabs move to their
  own row below 1400px with the active tab scrolled into view. First-time
  users keep the company step after connecting a service (wizard mode frozen
  at open; service entries no longer count as company data). "My own AI
  service" and OpenCode are **not** internal by default — tick "This runs on
  my own machines; confidential work may use it" (exact model name required);
  OpenCode asks for its model name and works for ordinary tasks without one.
  A failed "verified" bookkeeping write no longer loses a finished task, and
  an outward execute that may have acted ends as needs-verification. Legacy
  single-setup installs migrate into services at startup, so Remove really
  deletes the key and Test/Edit/default-brain work. Editing a service or
  re-running the wizard no longer resets the chosen model/address, and
  unchanged joined services are not reconnected. Demo is a separate on/off
  switch (with confirmation when real services exist) that leaves setup,
  keys, default brain and employee brains untouched. Tests no longer depend
  on whether Cursor is installed. On Windows the version probe uses
  cross-spawn (paths with spaces) and `claude.cmd`-style commands are found
  as given. The default brain and connected-service brains cannot be deleted
  out from under new employees, and a new employee with a nonexistent brain
  is refused. The service picker no longer steals focus from a key being
  typed when live updates re-render the page (#51), and tabs move to their
  own row below 1400px so the last tab is never clipped.

### Added

- **Next-level GUI round.** The 3D office is alive: employees show their
  current task in a speech pill on the floor view, wave when they need
  your approval, stretch and sip coffee when idle, and stroll the plaza
  outside (paving rings, lamps, benches, a fountain); the elevator
  carries a passenger with a warm glow, the roof sign glows at night,
  and the meeting hub has laptops, papers, and a whiteboard easel.
  Floor view camera is closer with readable nameplates. First run:
  the wizard shows a live office preview that reacts to your template
  and company name, celebrates on completion, and offers a one-click
  free demo sample task so you see an employee work immediately.
  Micro-polish: page transitions, spring drawers, toast notifications,
  loading skeletons, illustrated empty states, a consistent inline SVG
  icon set (no emoji icons), and a mobile bottom navigation with
  touch-gesture hints. `prefers-reduced-motion` still respected.

- **Scalable AI service picker.** The AI service tab now shows only the
  services you joined, plus a "+ Add AI service" button. The picker is a
  searchable, category-filtered (Subscriptions / API keys / My own
  endpoint / Demo), paginated catalog designed for 100+ connectors —
  popular first, aliases searchable ("gpt", "ollama", zh nicknames),
  Esc to close. Empty state suggests three popular services instead of
  listing everything. The setup wizard reuses the same search/categories.
- **Wild GUI:** cinematic glassmorphism panels with gradient accents,
  dark/light toggle (follows your system first), Cmd/Ctrl+K command
  palette to jump to any employee/task/service/page, spring
  micro-interactions with `prefers-reduced-motion` respected, drifting
  golden dust and smooth cinematic camera dollies between floors in the
  3D office, and a one-click **Share snapshot** button that downloads a
  PNG of your building to post anywhere.
- Joining your first real AI service now makes it the default brain and
  moves demo-brain employees onto it automatically.

### Fixed

- **Service status never claims "connected" without proof.** Adding a
  service now reads "added — sign-in not verified yet" (CLI) or "added —
  key not tested yet" (API); "verified working" appears only after a
  successful API test request or a real task completing through the CLI,
  and a failed API test shows "test failed". Legacy single-setup and seed
  catalog entries no longer mark anything connected, the header counts
  verified and added separately, and testing before joining neither joins
  the service nor saves the key.

### Changed

- **Connect every AI subscription you have, side by side.** The AI service
  tab is now "Your AI subscriptions": one card per service (Claude Code,
  Cursor, Antigravity, Gemini CLI, OpenCode, OpenAI/Anthropic/Gemini/
  OpenRouter API keys, your own endpoint, demo) with plain-language
  descriptions, honest status (connected / installed but sign-in not
  verified / not found on this computer — CLI presence and version are
  probed on PATH without spending quota), one-press Connect for
  subscriptions, paste-a-key for API services, a Test button that says
  exactly what it proved, which employees use each service, and a clear
  "default brain for new employees" picker. The setup wizard is a
  multi-select checklist ("add as many as you like") with the default
  brain as its own step. The employee editor groups brains by connected
  services first and shows the fallback chain visually. Connections and
  keys live only in `config.local.json` (`services`); state holds brain
  entries with a sentinel, never a key.

## [0.1.0] - 2026-12-25

### Added

- **Start files are now CI-tested on Windows and macOS** (#30): GitHub
  Actions runs `start.bat` on `windows-latest` and `start.command` on
  `macos-latest` from a fresh checkout, waits for `/api/health`, then runs
  each a second time and fails if anything is installed or built again.
  The start scripts honor `AQ_NO_OPEN=1` (skip opening the browser and the
  press-Enter pause) for CI; double-click behavior is unchanged. A manual
  downloaded-ZIP test on real Windows/macOS machines is still pending.
- **SECURITY.md** (#31): supported version (0.1.x), private vulnerability
  reporting through GitHub, and the localhost-only warning repeated in one
  place. Linked from both READMEs.
- **v0.1.0 release** (#32): the changelog entries that had piled up under
  Unreleased now ship as 0.1.0 (2026-12-25), and the README download step
  points at the
  [latest GitHub release](https://github.com/limulidae/agent-quarter/releases/latest)
  Source code (zip) instead of the Code → Download ZIP button.

- **Scenery studio — design your own building.** Six one-click presets
  (Warm Wood, Minimal White, Night Neon, Sakura, Ocean, Industrial Loft)
  plus custom controls with live 3D preview: building frame color, floor
  material (wood/concrete/carpet) and color, glass tint, department
  color palette, furniture style (cozy/modern/minimal), plant density,
  time of day (day/sunset/night with matching sky and lamp glow), roof
  sign text and color, ground and tree colors. The theme is saved
  locally, survives restart, can be copied/pasted as JSON to share, and
  resets to Warm Wood in one click. No secrets in a theme; invalid
  themes are rejected safely.

### Changed

- **Slim sticky top bar.** Brand, tabs, pending approvals, live status
  and language now share one compact row that stays visible while
  scrolling, so the 3D office gets far more of the screen. Department /
  floor / employee / working counts live in the brand subtitle.
- **Org chart cards wrap instead of truncating.** Titles and
  department/model lines wrap to two lines, focused and direct-report
  cards are wider, every card carries a full-text tooltip, and the
  initial view fits the whole focused subtree with no clipped edge
  cards. Breadcrumb, search and zoom share one toolbar row.
- **Mobile office is compact.** Floor cards become swipeable chips,
  tabs scroll horizontally, the pending count shrinks to a badge, and
  panels/card grids use the full width on every tab instead of a
  narrow centered column.

- **Every tab redesigned as a designed surface, not a scroll list.**
  Tasks is a status board (queued / working / waiting for you / needs
  check / done / closed) with compact cards, search + employee filter,
  a "+ New task" composer drawer and a detail drawer. Routines are a
  card grid with human schedules ("Weekdays 9:00", never raw cron in
  the main UI), on/off switches, next/last run, and a visual schedule
  picker (frequency, time, weekday chips; cron stays in Advanced).
  Approvals are grouped queue cards with draft previews and a full-draft
  drawer. AI service keeps its summary card with the model catalog
  collapsed under Advanced as a searchable card grid + edit drawer.
  The office sidebar dispatch form collapses its extra options.
- **Org chart is a focused view**: the boss (or anyone you click) with
  two levels below, readable at any company size. Breadcrumb trail,
  "up one level", back to boss, hidden-report count badges, search
  jumps focus, and a seat button jumps to the 3D office.

- **Deleting a department now deletes its employees too**, after an
  explicit confirmation naming the department and everyone in it (plain
  language, EN/zh-TW). Queued and awaiting-approval tasks of deleted
  employees are cancelled visibly and their pending approvals closed;
  their routines are disabled; reports in other departments move up to
  the next surviving manager. Deletion is blocked while a member's task
  is actually running, because a running outward action cannot be
  recalled.

### Fixed

- **Issues #26\u2013#29 round**: a pretend demo (mock) draft is never
  executed by a real runtime \u2014 approving it after connecting a real
  service writes a real draft first and asks for approval of that
  draft (guarded in approval, approve-again, dispatch, and restart
  recovery paths), and the demo message now says so. A server restart
  during the execute phase ends as `needs_verification` (check first,
  never \u201cdispatch again\u201d), while an approved task that was only queued
  returns to awaiting approval with a fresh pending approval.
  `needs_verification` cards (Approvals tab and task detail) now offer
  \u201cIt already happened \u2014 mark as done\u201d and \u201cClose without doing it\u201d
  beside \u201cApprove again\u201d, each with its own audit entry, and rejecting
  after an execute attempt no longer logs the false \u201cno outward action
  taken\u201d. Creating an outward task for an employee whose only
  tool-capable runtimes have drafts blocked by default
  (Antigravity/Gemini/OpenCode) warns immediately; chat-only guidance
  now suggests Claude Code or Cursor (not Antigravity), and the setup
  wizard notes beside Antigravity, Gemini CLI and OpenCode that
  outward tasks need extra settings (EN/zh-TW).
- **Claude Code drafts can no longer act before approval** (#25): the
  draft template now passes `--setting-sources ''` (no user/project/local
  settings, so allow rules, hooks, and plugins cannot widen the draft)
  and `--permission-mode dontAsk` instead of `plan` — plan mode is not
  read-only for Bash, because on auto-mode models Claude Code's
  classifier can approve shell commands outside the allowlist. The draft
  `--allowedTools` list is now the actual limit. Side effects: drafts no
  longer auto-load `CLAUDE.md`, and an API key that exists only in
  Claude's `settings.json` is not seen by drafts (put it in
  `adapters.claude-code.env`; a normal `claude` login is still read).
  Antigravity drafts are now **blocked by default** like Gemini/OpenCode:
  its explicit allow rules take precedence in every mode, plan included,
  and there is no verified way to make a draft ignore user settings —
  configure a read-only `draftAdapters.antigravity` command or list
  `antigravity` in `acknowledgeDraftRisk` to opt back in.
- **Issues #20–#24 round**: an approved outward draft that cannot run
  (chat-only/mock runtime) is no longer a dead end — tool-less candidates
  are skipped before anything runs so a CLI fallback can execute, and if
  no runtime can execute, the task returns to awaiting approval with a
  fresh pending approval and the draft preserved; `needs_verification`
  tasks get an explicit "Approve again" action (Approvals tab and task
  list), and outward tasks warn at creation when the employee has no
  tool-capable runtime. Legacy reporting loops in saved data are repaired
  on load (one member moves to report to the boss, audit entry written)
  and the employee form guards its manager walk, so it can no longer
  freeze. On an existing install — including pre-wizard legacy data,
  detected from the data itself — closing/skipping the auto-opened setup
  wizard changes nothing instead of switching the company to demo mode
  (demo requires an explicit choice, enforced server-side), and template
  replacement over legacy data requires confirmation plus backup like any
  existing company. Start files hash `package.json`/`package-lock.json`
  separately and reinstall when dependencies change; `start.bat` uses
  delayed expansion (no rebuild on every launch), ships with CRLF line
  endings, and `.gitattributes` pins line endings for all start files.

- **Issues #7–#19 hardening round**: outward execute phase never falls
  back to another model (ambiguous failure → `needs_verification`, no
  double-send); tool-less runtimes (chat-only API, mock/demo) can no
  longer mark outward tasks done, and a real approved draft whose key was
  removed is preserved instead of becoming a fake mock "done"; demo mode
  (including wizard Skip) forces mock dispatch for every employee;
  changing AI service/key never flows into replacing the company, and
  template replacement over an existing company requires explicit
  confirmation with a backup export written to `data/backups/` first;
  keyless custom endpoints (Ollama) save in the wizard and a saved key is
  kept when only the model changes; reporting loops are rejected
  server-side and looped employees stay visible in the org chart; org
  chart card mouse clicks work again; settings drawer confirms before
  discarding unsaved edits (IME Esc and text-selection release no longer
  close it); dev mode resolves config/data inside the repo; Windows CLI
  prompts are delivered via stdin (multiline argv rejected by .cmd shims);
  start scripts are executable, rebuild when source changed since the
  last build, and repair half-finished installs.

### Added

- **Exquisite visual polish + plain language**: employees are now cute
  detailed characters (hair, shirts, typing/idle animation, working glow
  and speech bubble) in a warm dollhouse office — wood floors, rugs, glass
  partitions, bookshelves, whiteboards, pendant lights, daylight windows,
  soft shadows, no crude skyline. Primary UI speaks human language
  ("Give a task", "AI brain", "Private task"); technical model settings
  moved under Advanced. First-run setup wizard (welcome → choose AI and
  paste key with test-connection → name your company and pick a starter
  team → enter office), skippable/resumable, re-openable from the new
  "AI service" tab; demo mode is clearly labeled with a banner.
- **First-run setup for non-technical users**: double-click start scripts
  (`start.bat` for Windows, `start.command` for macOS, `start.sh` for
  Linux) check Node ≥ 20 with a friendly download prompt, install/build on
  first run, start the local server, and open the browser automatically.
  README top sections (English and Traditional Chinese) now walk through
  download ZIP → double-click → paste API key → build your company,
  including the SmartScreen/Gatekeeper unsigned-script note.
- **Setup wizard backend** (`server/setup.ts`, behind the existing
  Origin/Host guard and optional `AQ_TOKEN`): `GET /api/setup/status`
  (key shown only as its last 4 characters), `POST /api/setup/save`
  (OpenAI / Anthropic / Gemini / OpenRouter via their OpenAI-compatible
  endpoints, custom endpoint, local CLI, or demo mode),
  `POST /api/setup/test` (tiny chat-completion probe with plain-language
  errors, works before saving), `POST /api/setup/apply-template`
  (solo / small-business / newsroom / software / blank starter orgs with
  manager lines and floors; model catalog kept, active tasks block the
  replace), and `DELETE /api/setup/key`. The API key is stored only in
  `config.local.json` (gitignored, mode `0600` where supported) — never in
  `data/state.json`, the config export, the audit log, or any API response.
  Saving creates/updates the `setup-model` catalog entry and moves
  mock-default employees onto it; demo mode and key deletion move them back
  to mock. State gained an optional `companyName` (seeded, exported,
  imported; older state files load unchanged).

### Changed

- **3D office visual quality** (screenshot-verified): whole-building view is
  now an open dollhouse cutaway — no opaque roof hiding interiors, taller
  floor spacing, per-floor signs and pending-approval badges; single-floor
  camera is closer with larger pods/desks, readable department signs and
  name labels, softened skyline (whole-building only), hub table per floor.
- **Org chart initial zoom** never shrinks below a readable 72% — wide orgs
  start centered on the boss and pan; the Fit button still fits everything.
  Cards are larger (232×100).
- README now carries a real screenshot (`docs/screenshot.png`).

### Security

- **Cross-site approval theft / DNS rebinding**: every `/api/*` route,
  including the WebSocket upgrade, now validates `Host` and `Origin`.
  Host must be localhost/127.0.0.1/[::1] (extra hosts only via
  `allowedHosts` in local config); a browser Origin must be the same local
  origin on the server port (Vite dev origin 5173 only with `AQ_DEV=1`).
  A malicious webpage can no longer read state or approve tasks through
  the user's browser, even when no `AQ_TOKEN` is set.
- **Confidential leak via unconfigured internal model**: internal model
  entries with an empty model name (or missing endpoint for
  OpenAI-compatible) are refused at dispatch with a clear error, instead of
  falling back to the CLI's own default, which may be external. The API
  refuses to clear an internal model's name back to empty; the Models tab
  flags unconfigured internal entries.
- **Draft phase tool restriction**: draft runs are restricted by the
  runtime, not just the prompt — Claude Code read-only `--tools` /
  `--allowedTools` with `--strict-mcp-config --setting-sources ''
--permission-mode dontAsk` (see #25 above; plan mode was not read-only),
  Cursor `--mode ask --sandbox enabled`; mock/OpenAI-compatible have no
  tools. Antigravity/Gemini/OpenCode drafts are blocked by default because
  restriction cannot be guaranteed; configure `draftAdapters.<kind>` or
  explicitly `acknowledgeDraftRisk` in local config.

### Fixed

- **Claude Code drafts can read** (#1): draft template now allows read-only
  tools (`Read,Grep,Glob` plus read-only `gh pr/issue` commands) instead of
  no tools, so the Code review patrol can see the PR; write/outward tools
  stay denied. Drafts run in the employee workspace by default for repo
  context (`draftUseEmployeeWorkspace: false` isolates them).
- **Approved drafts are never corrupted** (#2): command-template
  substitution is single-pass with a function replacer, so `$`, `$&`, `$'`
  and literal `{model}` in a draft reach the CLI verbatim.
- **Execute phase must prove it** (#3): outward execute requires an
  `AQ_RESULT: {"performed": true, ...}` marker; missing/false ends as
  `needs_verification`, never `done`, with no fallback retry.
- **Development mode works** (#4): `npm run dev` sets `AQ_DEV=1` via
  cross-env (Windows-safe) and the Vite proxy forwards WebSocket.
- **No orphaned tasks** (#5): deleting an employee/department with
  queued/running/awaiting-approval tasks is blocked, imports that would
  orphan active tasks are refused, and approving/running a task whose
  employee or department is gone fails it visibly.
- **Cursor/Antigravity model honored** (#6): default commands now include
  `--model {model}` outside the draft phase too.
- **Token mode**: config export and department/employee delete now send
  `AQ_TOKEN` like every other request (all client requests go through the
  shared api helpers).
- **Import stale forms**: after config import, organization editors remount
  with the imported data, so saving can no longer overwrite the import with
  pre-import form values.
- **Same-employee concurrency**: tasks for one employee serialize FIFO with
  visible `queued` status (manual, routine, and approval execute phase);
  different employees still run in parallel.

- **No more fake completion**: the seed no longer sets mock as a fallback for
  real-model employees, and existing installs have the legacy seed mock
  fallback stripped once on startup. A failed real dispatch now ends as
  `failed` with the real error visible. Mock only runs when explicitly
  configured (default, override, or fallback list), and mock output is always
  labeled — including a warning when it follows a real failure.
- **UI no longer resets on refresh**: the 3D scene/camera are created once and
  state updates only rebuild the world contents, so orbiting survives every
  update. Settings/organization/model forms hold local drafts that live
  updates never overwrite.
- **Approvals show the actual draft**: outward tasks now run in two phases.
  The draft phase produces the exact draft/plan with no outward effect; the
  approval queue shows it verbatim; approving runs the execute phase with the
  approved draft; rejecting ends the task. Each phase is audit-logged.
- **No more hangs or stuck tasks**: CLI adapters close stdin (interactive
  CLIs get EOF and fail fast), run with non-interactive environment hints,
  have a configurable timeout (default 5 minutes), and kill the whole
  process tree on timeout. On startup, tasks left `running`/`queued` by a
  previous process are marked `interrupted` with an audit entry and
  employees are reset.
- **Windows CLI spawn**: adapters spawn through `cross-spawn`, so
  npm-installed CLIs (`gemini.cmd`, etc.) resolve and quote correctly on
  Windows; POSIX behavior is unchanged.

### Changed

- **Office page brought up to prototype polish**: header stat pills
  (floors/departments/employees/working/pending approvals, pending pill
  jumps to Approvals), polished tab bar, floor switcher cards
  (whole-building + per-floor with department color dots, working counts,
  and awaiting-approval badges), and employee search that jumps to their
  seat. The 3D building gained department-color signs, furniture in every
  pod (glass partitions, bookshelf, whiteboard, pendant lamps, sofa,
  plants), desk accessories, a glass elevator tower with moving cabin,
  corner pillars, window walls, skyline, ground with trees, roof sign,
  and a pulsing selected-employee ring. Camera preservation across live
  updates is unchanged.
- **Org chart is a real tree**: boss root card at top center with elbow
  connector lines down to chief of staff, department leads, and staff.
  Cards show avatar, name, title, department color + floor, model, and live
  status; leads are visually distinct. Drag to pan, wheel/button zoom,
  fit-to-view, collapse/expand subtrees, and search highlighting are built
  in; clicking a card still jumps to the employee's 3D seat. Fixed the
  duplicated boss label in Traditional Chinese.
- **Organization settings redesigned as a compact admin page**: sticky
  toolbar (add department/employee, export/import), department card grid
  with floor filter chips and search, and a paginated employee table
  grouped by department with department filter and search. Editing happens
  in a slide-in drawer instead of a long page of expanded forms, so the
  overview fits on screen without endless scrolling. All CRUD behavior,
  delete guards, import refresh, and draft preservation across live
  WebSocket updates are unchanged.

### Added

- **WebSocket live updates**: the server pushes state changes over
  `/api/ws` (respecting `AQ_TOKEN`); the client auto-reconnects with backoff
  and falls back to 15-second polling only while disconnected.
- **i18n**: English UI by default with a Traditional Chinese switcher
  (persisted in `localStorage`). New installs seed an English company;
  `AQ_LOCALE=zh-TW` seeds Traditional Chinese. Existing data is untouched.
- CI (GitHub Actions, Node 20/22), ESLint + Prettier, CONTRIBUTING guide.

### Added (initial build, 2026-12-24)

- Local HTTP server (127.0.0.1:4600, Node ≥ 20, no Docker) with a Three.js
  multi-floor 3D office, department pods, and live employee status.
- Complete org chart and organization configuration UI: floors, departments,
  and employees are fully editable; config import/export as JSON.
- Task dispatch with per-employee default/allowed/fallback models, per-task
  override, department policy, and confidential-tasks-use-internal-models
  enforcement.
- Adapters for mock, Claude Code, Cursor, Antigravity, Gemini CLI, OpenCode,
  and OpenAI-compatible endpoints (company-internal models).
- Cron routines for proactive patrols, an approval queue for outward
  actions, and an audit log.
