# Funishments

Self-hosted daily accountability, interactive Magic Markdown **Play** decks, and
per-member **Chat** coaching over Roblox OpenID Connect and
[Plurnk](https://github.com/plurnk/plurnk-service) ACP.

The product and architecture specification is [SPEC.md](./SPEC.md).

## Overview

Funishments serves three progressively enhanced views on a single shell:

- **Tasks (`/`)**: One ungrouped daily stack ordered by relationship status
  (`Assigned` vs `Assigner`, `Incomplete` → `Submitted` → `Verified` →
  `Inactive`), date-only RFC 5545 recurrence (`rrule`), optional sticky carryover
  for standing obligations, streaks, and SQLite-enforced reward caps.
- **Play (`/play`, `/play/:itemId`)**: Server-rendered interactive decks parsed
  from Magic Markdown (`---` card separators, collapsible open-book reference
  passages, single- and multi-select `- [x]` / `- [ ]` checks, forgiving exact
  inputs, free-text synthesis prompts, per-card dwell timing, and single-card
  coach reopening).
- **Chat (`/chat`)**: Continuous per-member transcript multiplexed over a single
  passive loopback Plurnk ACP v14 WebSocket (`replayFrom: null`) with on-demand
  per-actor HTTP `/messages` cursor pagination, GFM `<figure><table>` rendering,
  KaTeX MathML, inline Mermaid SVG, and sandboxed local/skill media mounts.

An administrative Streamable HTTP MCP endpoint (`/mcp`) built on
`@modelcontextprotocol/server` exports the board tool surface, the
`mcp:///tasks` snapshot resource, and SEP-2640 Agent Skills (`skill://play/SKILL.md`
plus any skills mounted in `FUNISHMENTS_SKILLS_DIR`).

## Requirements

- Node.js `>= 26.0.0` (built-in `node:sqlite` + native TypeScript execution)
- npm `>= 11.1.0`
- A Roblox OAuth 2.0 application (`openid profile` scopes) for production sign-in
- An optional local `plurnk` daemon for live agent coaching

## Quick Start

Copy `.env.example` to `.env`, configure `FUNISHMENTS_SESSION_SECRET` (at least
32 characters) and `FUNISHMENTS_ROSTER_SUBJECTS` (comma-separated immutable
Roblox user IDs), then run:

```sh
npm install
npm run dev
```

For local development without Roblox OAuth credentials, set
`FUNISHMENTS_TEST_AUTH=1` (`NODE_ENV` must not be `production`). Built-in test
authentication is refused when `NODE_ENV=production`.

## Configuration

| Variable | Required | Default | Purpose |
| :--- | :--- | :--- | :--- |
| `NODE_ENV` | No | `development` | `development`, `test`, or `production` |
| `FUNISHMENTS_PORT` | Yes | — | Loopback HTTP listen port (`127.0.0.1`) |
| `FUNISHMENTS_BASE_URL` | Yes | — | Public origin (`https://...` required in `production`) |
| `FUNISHMENTS_DB_PATH` | Yes | — | SQLite file path or `:memory:` |
| `FUNISHMENTS_SESSION_SECRET` | Yes | — | `>= 32`-character cookie & `/mcp` bearer secret |
| `FUNISHMENTS_ROSTER_SUBJECTS` | Yes | — | Comma-separated allowlist of numeric Roblox user IDs |
| `ROBLOX_OAUTH_CLIENT_ID` | Production | — | Roblox OAuth 2.0 client ID (`<FUNISHMENTS_BASE_URL>/redirect`) |
| `ROBLOX_OAUTH_CLIENT_SECRET` | Production | — | Roblox OAuth 2.0 client secret |
| `FUNISHMENTS_TIME_ZONE` | No | `UTC` | IANA timezone governing daily boundaries and RRULE evaluation |
| `FUNISHMENTS_SCHEME` | No | `azure` | Built-in `on_the_money` dual-polarity color scheme (`amber`, `azure`, `catppuccin`, `cyan`, `everforest`, `flexoki`, `green`, `gruvbox`, `kanagawa`, `nord`, `pink`, `purple`, `red`, `rose-pine`, `tokyo-night`, `zinc`) |
| `FUNISHMENTS_AGENT_USERNAME` | No | `assistant` | Administrative agent handle (`agent:<username>`) |
| `FUNISHMENTS_AGENT_NAME` | No | `Assistant` | Administrative agent display name |
| `FUNISHMENTS_AGENT_AVATAR_URL` | No | `/agent.svg` | Avatar URL shown on agent-assigned items |
| `FUNISHMENTS_AGENT_EMOJI` | No | — | Optional emoji rendered dynamically as a circular badge at `/agent.svg` |
| `FUNISHMENTS_AGENT_SEND_ICON` | No | `↑` | Chat composer submit icon |
| `FUNISHMENTS_PLURNK_URL` | No | `http://127.0.0.1:1066` | Plurnk ACP daemon base URL |
| `FUNISHMENTS_PLURNK_CWD` | No | `./agent` | Workspace directory passed to Plurnk `ensureSession` |
| `FUNISHMENTS_PLURNK_SESSION` | No | `<agent_username>` | Plurnk session name |
| `FUNISHMENTS_CHAT_MEDIA_DIR` | No | `<plurnk_cwd>/media` | Directory for `/chat/media/:filename` and `save_chat_media` |
| `FUNISHMENTS_SKILLS_DIR` | No | — | Optional directory of extra SEP-2640 skills and `/skills/media/:skill/*` assets |
| `FUNISHMENTS_REWARD_UNIT` | No | `points` | Unit label for the SQLite reward ledger |
| `FUNISHMENTS_REWARD_DAILY_CAP` | No | `300` | Per-recipient daily reward ceiling (`0`–`100000`) |
| `FUNISHMENTS_REWARD_TOMORROW_CAP` | No | `150` | Per-recipient next-day pre-bank ceiling (`<= DAILY_CAP`) |
| `FUNISHMENTS_OPERATOR_NAME` | No | `PossumTech Laboratories, LLC` | Operator entity rendered in `/legal/index.html` |
| `FUNISHMENTS_CONTACT_EMAIL` | No | `possumtech@pm.me` | Contact address rendered in `/legal/index.html` |

## Verification & Production Launch

Run the full release verification gate (SQL codegen, SQL boundary check, `tsc`,
Biome, ESLint, Stylelint `otm/layer-discipline`, `otm-lint`, esbuild bundle,
unit + integration tests, `npm audit`, and Playwright browser + no-JS suites):

```sh
npm run verify
```

In production, install locked dependencies with `npm ci` and start with
`npm start`. Register `<FUNISHMENTS_BASE_URL>/redirect` on the Roblox OAuth 2.0
application; the unauthenticated Terms of Service and Privacy Policy notice is
served without cookies at `<FUNISHMENTS_BASE_URL>/legal/index.html`.

## License

[MIT](./LICENSE) © 2026 PossumTech Laboratories, LLC
