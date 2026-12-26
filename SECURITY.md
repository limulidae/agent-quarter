# Security Policy

## Supported versions

| Version | Supported |
| ------- | --------- |
| 0.1.x   | Yes       |
| < 0.1   | No        |

Agent Quarter is a young, single-maintainer project. Security fixes land on
the latest 0.1.x release; please update to the
[latest release](https://github.com/limulidae/agent-quarter/releases/latest)
before reporting.

## Reporting a vulnerability

Please report vulnerabilities **privately** — do not open a public issue for
a security problem.

Use GitHub's private vulnerability reporting: go to the repository's
**Security** tab →
[**Report a vulnerability**](https://github.com/limulidae/agent-quarter/security/advisories/new),
and describe the problem there. Only you and the maintainer can see the
report until a fix is published.

A helpful report includes:

- The Agent Quarter version (release tag or commit) and your operating
  system.
- What an attacker can do, and what access they need first (for example: a
  malicious web page open in the same browser, another user on the same
  machine, or physical access).
- Steps to reproduce, ideally with a minimal proof of concept.
- Whether you have seen the problem exploited anywhere.

Please do not include real API keys, tokens, or private company data in a
report. There is no bug bounty; credit in the release notes is offered if
you want it.

## How Agent Quarter is meant to run

Agent Quarter is a **localhost-only** app for one person on their own
computer:

- The server binds to `127.0.0.1` only. **Do not expose the port to your
  LAN or the public internet** (no port forwarding, no reverse proxy, no
  tunnel) — there is no multi-user login system, so anyone who can reach
  the port and obtain the access token can read your company state and
  approve outward actions. The access token (your `AQ_TOKEN`, or one
  generated into `data/.session-token`) and the Host/Origin guard are
  defense in depth for a local app, not a substitute for keeping it off
  the network. The token's main job is local: a prompt-injected agent
  employee must not be able to curl the API and approve its own outward
  draft. An agent running as your OS user can still read the token
  file, so treat this as a speed bump, not a sandbox.
- Phone pairing does not expose the office by itself. A paired phone
  must still reach the office address (same network, VPN/Tailscale, or
  your own reverse proxy/domain). The owner can save that one exact
  address under **Connect phone → My office web address** (stored as
  `officeAddress` in `config.local.json`, local only, never in company
  backups); the Host/Origin guard then allows exactly that host and
  origin — no wildcards, subdomains, lookalikes, or other ports.
  Saving/removing/testing the address is master-key only, changes are
  audit-logged, and removing it immediately refuses that host and ends
  live device connections. The address test fetches only
  `/api/welcome` on the saved origin, follows no redirects, and sends
  no credentials. Hand-edited `allowedHosts`/`allowedOrigins` still
  work for advanced setups. A paired
  device session is also not the master key: it can view state,
  dispatch and approve work, run routines, and edit the org, but it
  cannot start pairing, revoke other devices, use setup routes,
  export/import the company, or connect/disconnect/test AI services.
  Device sessions expire after 180 days idle and revoking a device
  ends its live connection immediately.
- Your API key is stored only in `config.local.json` on your computer
  (gitignored, never uploaded) and is sent only to the AI provider you
  chose. Never commit that file, and never paste your key into an issue,
  a screenshot, or a config export.
- Outward actions (sending mail, commenting, merging, …) wait in an
  approval queue, and execute-phase results that cannot be proven end as
  `needs_verification` instead of being retried automatically. Treat agent
  output as untrusted until you have checked the evidence.
