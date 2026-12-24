# Agent Quarter

A pretty virtual office for your AI company — departments, a full org chart, and agents on any model, including your own.

Agent Quarter turns a group of AI agents into a company: a polished 3D office (multiple floors, department pods, live employee status), a complete org chart (you → chief of staff → department leads → staff), and per-employee model assignment — commercial CLIs (Claude Code, Cursor, Antigravity, Gemini CLI), OpenCode, or your company's internal OpenAI-compatible endpoint. Employees proactively patrol (email, GitHub issues, bug systems, code review, news), and outward actions (sending mail, commenting, merging, printing) wait in an approval queue.

Design premise: **runs locally, no Docker / VM required** — just Node ≥ 20 and the agent CLIs you want to use. The server binds to `127.0.0.1` only.

[繁體中文](README.zh-TW.md)

## Quick start

```bash
npm install
npm run build
npm start
# open http://127.0.0.1:4600
```

Development mode (frontend hot reload, API proxied to port 4600):

```bash
npm run dev        # terminal 1: backend
npm run dev:web    # terminal 2: frontend at http://127.0.0.1:5173
```

On first start, a seed company is created: 3 floors, 9 departments, 20 employees. Most seed employees use the mock adapter, so you can dispatch tasks and see the whole flow with no API keys. Switch an employee's model to a real runtime to start real work.

## Organization setup: floors, departments, people

Everything is configured in the web UI's **Organization** tab — no JSON editing:

- **Floors** are derived from each department's floor field. Set a department to a new floor number (e.g. 4) and you have opened a new floor; the 3D office floor switcher gains a 4F automatically. Moving a department moves its employees with it.
- **Departments**: add / edit / delete, with name, floor, description, and a "confidential department (internal models only)" flag. A department with employees cannot be deleted until they are moved out.
- **Employees**: add / edit / delete, with name, title, department, **manager (reporting line)**, default model, allowed models, fallback models, and workspace directory. Deleting a manager reassigns their reports to the manager's own manager.
- The org chart, 3D office, and department cards reflect every change immediately. State is stored locally in `data/state.json` (gitignored).
- **Import / export**: export the organization (departments / employees / model catalog / routines, without endpoints or keys) as JSON for backup or moving to another machine, and import it back. Locally configured endpoints are preserved on import.

## Models and adapters

An adapter is a connector: **one adapter per runtime kind**, not one per model. An employee is bound to a model-catalog entry (adapter + model name) and can be switched at any time:

| Adapter | How it runs | Notes |
| --- | --- | --- |
| `mock` | Built-in fake reports | Works out of the box, for validating the flow |
| `claude-code` | `claude -p {prompt} --model {model}` | Requires Claude Code installed and signed in |
| `cursor` | `cursor-agent -p {prompt}` | Command configurable in local config |
| `antigravity` | `agy -p {prompt}` | Command configurable in local config |
| `gemini` | `gemini -p {prompt} --model {model}` | Requires Gemini CLI installed and signed in |
| `opencode` | `opencode run {prompt} --model {model}` | Main path to a company-internal model |
| `openai-compatible` | `POST {endpoint}/chat/completions` | Endpoint and key stay on your machine |

**Model routing** (enforced server-side): dispatch can specify a model, otherwise the employee's default is used; if the primary fails, the fallback list is tried automatically. Employee allowlists, department runtime restrictions, and "confidential tasks use internal models only" are all checked on the server — a violating assignment errors out instead of being silently swapped.

**Local config**: copy `config.example.json` to `config.local.json` (gitignored) to change CLI commands and the workspace allowlist (`workspaces`; employee workspace directories must be inside it). Keys live only in environment variables; the model catalog stores just the variable name. See `.env.example`. **Never commit keys or company endpoints to the repo.**

Optional local access token: set the `AQ_TOKEN` environment variable; the API then requires `Authorization: Bearer <token>`, and the browser opens with `http://127.0.0.1:4600/?token=<token>`.

## Proactive routines and approvals

- **Routines**: cron-scheduled automatic dispatch (email digest, GitHub issues, code review, and news patrol are built in, disabled by default). Enable or run them now from the Routines tab. What an employee can actually do depends on their runtime's tools (e.g. Claude Code MCP connectors).
- **Approval queue**: tasks marked as outward actions (sending mail, commenting, merging, printing) wait for your approval before running. Every dispatch, approval, and failure is written to the audit log.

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
src/
  App.tsx           Office / org chart / tasks / routines / approvals / models / organization
  Office3D.tsx      Three.js 3D office (floor switcher, department pods, employee status)
tests/              Unit tests for routing, cron, and adapter command building
```

The frontend polls status every 2.5 seconds; WebSocket push is on the roadmap.

## Tests

```bash
npm test           # unit tests
npm run typecheck
npm run build
```

## MVP limitations (honest version)

- Storage is a JSON file — fine for one person on one machine. Concurrent multi-user editing and large task history need SQLite (the `store.ts` interface is isolated; roadmap uses `node:sqlite`, no native dependencies).
- CLI adapters are "dispatch once, wait for the result", not resident sessions. Employee status is idle / working / waiting / error, with no token-by-token streaming view.
- No login system — security relies on localhost binding plus the optional token. Do not expose the port to your LAN or the public internet.
- Each floor renders at most 8 department pods in 3D; additional departments appear in the cards below and in the org chart.
- Routines are scheduled patrols, not webhook-triggered.

## Roadmap

- SQLite storage, WebSocket live status, streaming CLI output
- Resident employee sessions and cross-department handoffs (automatic task reassignment)
- Budget / quota tracking, department policy editing UI (runtime allowlists)
- Desktop app packaging (no Node install required)

## License

MIT
