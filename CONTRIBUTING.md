# Contributing to Agent Quarter

Thanks for helping build the agent office. Agent Quarter is a local-first
TypeScript app: a Fastify server that dispatches work to agent CLIs, and a
React + Three.js office that shows your AI company at work.

## Development setup

Requirements: Node.js ≥ 20. No Docker, no database server.

```bash
npm install
npm run dev        # terminal 1: backend on http://127.0.0.1:4600
npm run dev:web    # terminal 2: frontend with hot reload
```

Production build: `npm run build && npm start`.

## Before you open a pull request

```bash
npm run typecheck
npm run lint
npm run format:check   # npm run format to fix
npm test
npm run build
```

CI runs the same checks on Node 20 and 22.

## Ground rules

- **Never commit secrets.** API keys, company endpoints, and local config
  belong in environment variables, `config.local.json`, or `data/` — all
  gitignored. Examples use placeholders only.
- **Honesty in the UI.** Mock output must always be labeled as mock. A failed
  real run must fail visibly, never silently degrade to fake output.
- **Outward actions need approval.** Anything that sends, comments, merges,
  or prints goes through the draft → approval → execute flow.
- **Localhost only.** The server binds `127.0.0.1`. Do not add features that
  expose it to a LAN or the internet without an explicit security design.
- **English first.** UI strings go through `src/i18n.ts` with both `en` and
  `zh-TW` entries. Server messages and audit entries are English.
- Keep adapters thin: one adapter per runtime kind, command templates in
  local config, stdin closed, timeouts and process-tree kill intact.

## Adding an adapter

1. Add the kind to `AdapterKind` in `shared/types.ts`.
2. Add a default command template in `server/config.ts` (or handle it in
   `server/adapters.ts` for non-CLI runtimes).
3. Add a seed model entry in `server/seed.ts` (both locales).
4. Add tests in `tests/` for command building and routing policy.

## Reporting bugs

Include your OS, Node version, the adapter involved, and the audit-log entry
for the failed task. Redact endpoints and keys.
