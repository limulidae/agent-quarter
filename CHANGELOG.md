# Changelog

All notable changes to Agent Quarter are documented here.
The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Fixed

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

### Added

- **WebSocket live updates**: the server pushes state changes over
  `/api/ws` (respecting `AQ_TOKEN`); the client auto-reconnects with backoff
  and falls back to 15-second polling only while disconnected.
- **i18n**: English UI by default with a Traditional Chinese switcher
  (persisted in `localStorage`). New installs seed an English company;
  `AQ_LOCALE=zh-TW` seeds Traditional Chinese. Existing data is untouched.
- CI (GitHub Actions, Node 20/22), ESLint + Prettier, CONTRIBUTING guide.

## [0.1.0] - 2026-12-24

### Added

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
