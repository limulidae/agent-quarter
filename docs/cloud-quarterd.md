# Cloud architecture: quarterd, the host agent

Status: **foundation shipped, cloud not online yet.** The tunnel client,
protocol, and security rules below exist and are tested end-to-end against a
local fake remote server (`tests/quarterd.test.ts`). There is no hosted
Agent Quarter server yet; going live needs a server/domain and token
provisioning (see "What remains").

## Deployment modes: who may use this computer's AI

quarterd is the policy gatekeeper for the host's AI agents. There are
several ways to deploy Agent Quarter, and quarterd decides who may use
the local agents in each of them. Exactly two modes:

| Mode                     | Who may use this computer's AI                   | Outbound connection                    |
| ------------------------ | ------------------------------------------------ | -------------------------------------- |
| **Local-only** (default) | Only the office on this same computer            | None — quarterd dials nothing          |
| **Remote server**        | The one named remote server the owner registered | quarterd dials out to that server only |

- **Local-only is the default.** A fresh install never connects out,
  and no remote server can register itself or dispatch work. The
  owner must explicitly switch mode.
- **Remote means the owner registered this host** to one named server
  by pasting the pairing code that server issued (server address +
  token inside the code — the owner never edits config or types an
  address). Only that authenticated server may dispatch, and only to
  brains allowlisted on this host.
- **Disconnect is instant revoke.** Switching back to local-only in
  the office ("Who can use this computer's AI?") kills the tunnel,
  erases the stored token, and quarterd refuses every further remote
  task — no cooperation from the server needed.
- **The gate is in quarterd itself**, not just the UI: a remote task
  arriving while local-only (or after disconnect) is refused by
  quarterd even if some other program crafted it. Mode changes and
  remote dispatches are written to the audit log (never the prompt).

## The idea in plain words

Your AI subscriptions (Claude Code, Cursor, Antigravity…) are signed in on
your own computer, and that login cannot move to a cloud server. So the
cloud office borrows them the cloudflared way:

```
┌─────────────────────────────┐         ┌──────────────────────────────┐
│ Your computer (host)        │  dials  │ Remote server (cloud office) │
│  quarterd ──────────────────┼── OUT ─►│  org chart, tasks, approvals │
│  Claude Code / Cursor / …   │◄─ tasks │  dispatches work down tunnel │
│  (signed in, stays here)    │ results►│                              │
└─────────────────────────────┘         └──────────────────────────────┘
```

- quarterd **dials out**; no inbound port opens on the host, no port
  forwarding, works behind NAT/home routers.
- The remote office sends a task down the tunnel; quarterd runs it with the
  locally signed-in CLI and returns the result.
- **Subscription logins never leave the host.** Only the prompt and the
  result cross the tunnel.
- Same repository, same release train: quarterd ships with the office
  package, the protocol is versioned (`QUARTERD_PROTOCOL_VERSION`), no
  separate repo to keep in sync.

## Protocol v1 (`quarterd/protocol.ts`)

One WebSocket, JSON messages:

| Direction     | Message     | Meaning                                                               |
| ------------- | ----------- | --------------------------------------------------------------------- |
| host → remote | `hello`     | protocol version, host id, pairing token, brain allowlist             |
| host → remote | `heartbeat` | liveness + how many tasks are running                                 |
| remote → host | `task`      | task id, brain id, prompt, optional model, outward flag + approval id |
| host → remote | `result`    | ok/output/error for that task id                                      |

The server must verify the hello token before dispatching anything and
close the socket on a bad token. Use `wss://` beyond localhost; quarterd
refuses plain `ws://` to non-local addresses so the token and task text
are never sent unencrypted.

## Security model

- **Token auth now, mTLS documented next.** Each host gets a pairing token
  issued by the office; quarterd presents it in `hello`. Tokens are
  per-host and revocable office-side. Mutual TLS (host client certificate)
  is the planned hardening for a public cloud offering; the protocol
  leaves room for it without a version break.
- **Brain allowlist is host-side.** quarterd only runs brains the host
  owner registered in the local quarterd config. A remote request for any
  other brain is refused, never executed.
- **Outward actions can never self-approve.** A task flagged `outward`
  (send/post/merge…) is refused unless the host policy explicitly allows
  outward work _and_ the task carries the boss-side approval id recorded
  when the boss approved the exact draft. A compromised remote server
  cannot send as the boss through quarterd.
- **Host offline is shown honestly.** Heartbeats stop → the office marks
  that host offline, subscription brains on it read unavailable, and work
  either queues or falls back to API-key brains (which run server-side and
  need no host). It must never pretend the subscriptions are reachable.
- **Personal use only.** quarterd lends _your_ subscriptions to _your_
  office. Lending subscription quota to other people breaks the providers'
  terms; a multi-user cloud means each user runs their own quarterd, or
  uses API keys. This matches the product positioning: one person, their
  computer, their subscriptions.

## Running quarterd

Most owners never run quarterd by hand: in the office, open
**Connect phone → Who can use this computer's AI?**, choose
"This computer only" (default) or paste a remote server's pairing
code to register. Disconnecting there switches back instantly.

Standalone, the same choice:

```sh
# Local-only (default): says so and exits, dials nothing
npm run quarterd

# Register to the remote server that issued this pairing code
AQ_QUARTERD_PAIRING=<pairing code> npm run quarterd

# Explicit form of the same registration
AQ_QUARTERD_URL=wss://office.example.com/quarterd \
AQ_QUARTERD_TOKEN=<token your office issued> \
npm run quarterd
```

Optional `AQ_QUARTERD_CONFIG` points at a local JSON file registering CLI
brains (never commit it — it names your local programs and folders):

```json
{ "brains": { "claude-code": { "command": "claude", "args": ["-p", "{prompt}"], "cwd": "/path/to/work" } } }
```

Without a config file only the clearly-labeled demo brain runs, which
spends no quota. CLI brains reuse the office's own runner: bounded
timeout, kill path, secret-stripped environment.

## What remains before a real cloud

1. A remote server + domain to host the office and terminate `wss://`.
2. The remote server side: issuing pairing codes, verifying hello
   tokens, dispatching down the tunnel, showing host online/offline
   honestly, API-key fallback routing. (The host side — mode choice,
   pairing-code registration, instant disconnect — is built.)
3. Packaging quarterd into the download bundle with a plain-language
   start file, like the office launcher.
4. mTLS for a public offering; per-host task audit on the office side.

Until then, the supported way to reach your office from a phone remains
your own domain/tunnel/VPN plus **Connect phone** pairing.

---

## 中文摘要

雲端版的作法：訂閱登入綁在你自己的電腦，搬不上雲端，所以在 host 電腦
跑一個小程式 **quarterd**，像 cloudflared 一樣主動往外連到遠端辦公室
（不用開 port、不用 port forwarding）。遠端派工下來，quarterd 用本機
已登入的 Claude Code / Cursor 等 CLI 執行，結果傳回去；登入資訊永遠
不離開你的電腦。同一個 repo、跟辦公室一起打包出貨，不另開 repo。

部署模式由 quarterd 把關，決定誰能用這台電腦的 AI：**本機專用**（預設，
不對外連線，只有這台電腦的辦公室能用）或**連到遠端 server**（主人貼
遠端給的配對碼明確註冊，只有那台具名 server 能派工作；隨時斷開切回
本機專用，隧道立刻斷、token 清除、後續遠端任務全拒絕）。把關在
quarterd 本身，不只是 UI。

安全規則：配對 token 認證（mTLS 是下一步）；只能跑 host 本機登記過的
腦；對外動作（寄信、發文…）預設拒絕，需要老闆核准紀錄加 host 政策
允許，遠端不能自己核准自己；host 離線就誠實顯示離線，改走 API key
或排隊，不假裝訂閱還連得上。個人使用定位不變：借自己的訂閱給自己的
辦公室可以，借給別人違反訂閱條款，多人雲端是每人自己的 quarterd
或 API key。

現況：quarterd 骨架、協定、部署模式（本機專用/註冊遠端/即時斷開）與
辦公室設定 UI 已完成，本機假遠端伺服器 e2e 測試通過；
**雲端還沒上線**，還缺遠端 server/網域（發配對碼、派工的那一側）、
打包進下載包。
