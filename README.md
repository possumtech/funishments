# Funishments

Self-hosted daily accountability, interactive Magic Markdown **Play** decks, and
per-member **Chat** coaching over Roblox OpenID Connect and
[Plurnk](https://github.com/plurnk/plurnk-service) ACP (`v14.4+`).

The product and architecture specification is [SPEC.md](./SPEC.md).

## Overview

Funishments is a thin, Plurnk-native web and MCP application serving three
progressively enhanced views on a single shell:

- **Tasks (`/`)**: One ungrouped daily stack backed directly by Plurnk
  `workspace.actors` (RFC 7643 SCIM 2.0 `User`, `acp://<robloxSubject>`) and
  `workspace.schedule` (date-only RFC 5545 `VALUE=DATE` recurrence, bilateral
  `open` / `review` / `done` status permissions, native `#review` session
  wakeups, and `sticky` carryover for standing obligations), paired with a local
  SQLite completion streak and capped reward ledger.
- **Play (`/play`, `/play/:alias`)**: Server-rendered interactive decks parsed
  from Magic Markdown (`---` card separators, collapsible open-book reference
  passages, single- and multi-select `- [x]` / `- [ ]` checks, forgiving exact
  inputs, free-text synthesis prompts, per-card dwell timing, and single-card
  coach reopening).
- **Chat (`/chat`)**: Continuous per-member transcript driven by
  `@plurnk/plurnk-acp/client`'s `PlurnkActorSession` with on-demand per-actor
  `/messages` cursor pagination, GFM `<figure><table>` rendering, KaTeX MathML,
  inline Mermaid SVG, native `ActorMessageAttachment` support, and authenticated
  `/chat/media/:filename`, `/skills/media/:skill/*`, and `/chat/entries` media
  routes.

Funishments' Streamable HTTP MCP endpoint (`/mcp`) complements Plurnk's native
`acp://*` actor directory and `plurnk.schedule` surface without duplicating
general task or roster CRUD: it exposes `set_play_deck`, `get_play_task`,
`list_play_tasks`, `reopen_play_card`, `get_reward_ledger`, `issue_reward`,
`save_chat_media`, resource `mcp:///play-and-rewards`, and SEP-2640 Agent Skills
(`skill://play/SKILL.md` plus any skills mounted in `FUNISHMENTS_SKILLS_DIR`).

## Requirements

- Node.js `>= 26.0.0` (built-in `node:sqlite` + native TypeScript execution)
- npm `>= 11.1.0`
- A Roblox OAuth 2.0 application (`openid profile` scopes) for production sign-in
- A running `plurnk-service` (`>= 14.4.0`) daemon when `FUNISHMENTS_PLURNK_URL`
  is configured (omit `FUNISHMENTS_PLURNK_URL` in local standalone dev to use
  the in-process `@plurnk/plurnk-schedule` + loopback chat fallback)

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

To mount Funishments' `/mcp` server and its SEP-2640 `skill://play/SKILL.md`
skill in your Plurnk agent workspace, add `.agents/mcp.json`:

```json
{
  "mcpServers": {
    "funishments": {
      "type": "streamable-http",
      "url": "http://127.0.0.1:3000/mcp",
      "plurnkSkills": ["play"]
    }
  }
}
```

Existing v1 SQLite databases (`001-initial.sql`) automatically migrate on first
startup (`002-plurnk-native.sql`), importing legacy members and active tasks
idempotently into Plurnk `workspace.actors` and `workspace.schedule` while
preserving active user sessions, historical completions, reward payouts, and
Play decks.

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
| `FUNISHMENTS_TIME_ZONE` | No | `UTC` | IANA timezone governing daily boundaries and `VALUE=DATE` RRULE evaluation |
| `FUNISHMENTS_SCHEME` | No | `azure` | Built-in `on_the_money` dual-polarity color scheme (`amber`, `azure`, `catppuccin`, `cyan`, `everforest`, `flexoki`, `green`, `gruvbox`, `kanagawa`, `nord`, `pink`, `purple`, `red`, `rose-pine`, `tokyo-night`, `zinc`) |
| `FUNISHMENTS_AGENT_USERNAME` | No | `assistant` | Coaching session default name (`session://<username>`) |
| `FUNISHMENTS_AGENT_NAME` | No | `Assistant` | Coaching agent display name |
| `FUNISHMENTS_AGENT_AVATAR_URL` | No | `/agent.svg` | Avatar URL shown on agent-owned items |
| `FUNISHMENTS_AGENT_EMOJI` | No | — | Optional emoji rendered dynamically as a circular badge at `/agent.svg` |
| `FUNISHMENTS_AGENT_SEND_ICON` | No | `↑` | Chat composer submit icon |
| `FUNISHMENTS_PLURNK_URL` | No | `http://127.0.0.1:1066` | Plurnk ACP daemon base URL (enables live `AcpPlurnkWorkspace` & `PlurnkChatGateway` when set) |
| `FUNISHMENTS_PLURNK_WORKSPACE` | No | `<workspace from session>` or `default` | Target Plurnk workspace name or numeric ID |
| `FUNISHMENTS_PLURNK_SESSION` | No | `<agent_username>` | Target Plurnk coaching session (`<session>` or `<workspace>#<session>`) |
| `FUNISHMENTS_PLURNK_CWD` | No | `./agent` | Workspace directory passed when opening Plurnk sessions |
| `FUNISHMENTS_PLURNK_TOKEN` | No | — | Optional Bearer token when connecting to an OAuth-protected Plurnk daemon |
| `FUNISHMENTS_PLURNK_PERSONA` | No | — | Optional Plurnk workspace persona (`<plurnk_cwd>/.agents/personas/<name>/PERSONA.md`) bound to the coaching session |
| `FUNISHMENTS_PLURNK_SCOPES` | No | `entries:write,files:read,mcp,net:read,schedule:write` | Monotonic session capability ceiling (`acp` forbidden; zero host `exec` and zero host-disk `files:write` by default) |
| `FUNISHMENTS_PLURNK_ROOTS` | No | `project` | Per-workspace `PLURNK_SERVICE_ROOTS` ceiling isolating the app workspace from personal `~/.agents` configuration |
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
unit + integration tests, `npm audit`, and Playwright browser + no-JS suites
running against a live `plurnk-service` daemon):

```sh
npm run verify
```

In production, install locked dependencies with `npm ci` and start with
`npm start`. Register `<FUNISHMENTS_BASE_URL>/redirect` on the Roblox OAuth 2.0
application; the unauthenticated Terms of Service and Privacy Policy notice is
served without cookies at `<FUNISHMENTS_BASE_URL>/legal/index.html`.

## License

[MIT](./LICENSE) © 2026 PossumTech Laboratories, LLC
