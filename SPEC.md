# Funishments Product and Architecture Specification

## Product Boundary

Funishments is a self-hosted daily accountability, interactive study, and
coaching application for a closed allowlisted roster. It is not a general
calendar, multi-tenant SaaS, or role-hierarchy manager. Every domain item is
scheduled by local calendar date in the configured IANA timezone
(`FUNISHMENTS_TIME_ZONE`, defaulting to `UTC`), progresses from incomplete
(optionally through assignee submission) to verified, and may carry an
interactive Magic Markdown Play deck paired with per-member coaching in Chat.

## Item Invariants

- Every item has one immutable assigner and one mutable human assignee.
- Any active human roster member may assign an item to any active human roster
  member, including themselves.
- Only the immutable assigner (or the administrative `/mcp` surface) may verify
  (`complete`), `uncomplete`, edit, or delete an item.
- When `assigneeId !== assignerId` on a non-Play item, the assignee may submit an
  active occurrence for approval (`assigned-incomplete` $\leftrightarrow$
  `assigned-submitted`) and cannot mark it verified directly.
- Date-only scheduling (`rrule`):
  - Persistent single-occurrence items (`repeat: "once"`, `rrule IS NULL`,
    `sticky = true`) remain active on Today from `startsOn` until verified, stay
    visible as verified all day on completion date `D` (`lastCompletedOn = D`),
    and age off Today and `list_tasks` on `D + 1`.
  - Expiring single-day items (`repeat: "single-day"`, `FREQ=DAILY;COUNT=1`,
    `sticky = false`) occur only on `startsOn` and expire at midnight without
    carryover.
  - Repeating schedules (`daily`, `weekdays`, `weekly`, `monthly`, `yearly`,
    with optional `UNTIL` or `COUNT` bounds) default to `sticky = false`
    (expiring each night) and may opt into `sticky = true` (`Stay until done if
    missed`) for standing obligations that carry across midnight until verified
    and collapse overlapping missed cycles into one active row.
  - Consecutive fulfilled occurrences derive `currentStreak`; multi-occurrence
    repeating items render a `🔥 N` streak badge.
- Optional plain-text `note` (trimmed, up to 1,000 characters) is editable in
  the item form and over `/mcp` without resetting submissions, completions,
  streaks, or Play progress. Today rows stay single-line; non-assigner assignees
  receive a trailing `🗒️` link to `/items/:id` when a note is present, and Play
  decks display any note in the deck header.
- Optional structured reward payout metadata (`rewardRecipientId`,
  `rewardAmount`) is supported on persistent one-time (`repeat: "once"`) items.
  SQLite triggers atomically enforce `FUNISHMENTS_REWARD_DAILY_CAP` on
  `todayDate` and `FUNISHMENTS_REWARD_TOMORROW_CAP` on `todayDate + 1` (refusing
  pre-banking two or more days ahead).
- Optional Magic Markdown Play decks (`item_play_artifacts`) are authored and
  updated exclusively over `/mcp` (`skill://play/SKILL.md`) and rendered at
  `/play/:itemId`:
  - Question cards following a `reading` card expose the nearest preceding
    reading passage inside a collapsible `<details id="play-reference">` drawer.
  - Choice cards with two or more `[x]` choices and at least one `[ ]`
    distractor render as multi-select checkboxes requiring the exact truth set.
  - `exact_input` grading normalizes whitespace, outer punctuation, leading
    English articles (`a`, `an`, `the`), and slash/parenthetical numeral
    equivalences.
  - Active card views record `first_viewed_at` to report per-card
    `dwellSeconds`.
  - Solving the final card atomically verifies today's occurrence; `"Play
    again"` resets attempts for practice without clearing verification or
    re-waking the agent; `reopen_play_card` unmarks today's completion and
    reopens a single card with coaching feedback while keeping all other solved
    cards intact.

## Today, Play, and Chat Surfaces

Authenticated members see a single ordered stack on `/`:

1. `assigned-incomplete`
2. `assigned-submitted`
3. `assigner-submitted`
4. `assigner-incomplete`
5. `assigned-verified`
6. `assigner-verified`
7. `assigner-inactive`

Within each status tier, rows sort with the viewing member's own assignments
first, then alphabetically by assignee display name, then by creation order.

Each row renders:

```text
[assignee avatar] emoji + title [streak / play / edit-or-note / assigner avatar]
```

The coaching agent is woken in `/chat` only when an assignee submits an
agent-assigned task or completes an agent-assigned Play deck for the first time
that occurrence. Human-assigned tasks and human verifications stay on the board.

In `/chat`, `PlurnkChatGateway` multiplexes all roster members over one passive
loopback Plurnk ACP v13 WebSocket:

- Initial attachment uses `ensureSession({ projection: "messages", replayFrom: null })`
  for $O(1)$ startup without replaying historical turns.
- Per-member transcripts hydrate and paginate backward on demand via Plurnk's
  HTTP `GET /acp/<workspaceId>/<sessionId>/messages?projection=messages&actor=<actorId>`
  endpoint (`history.older` cursor links), while live WebSocket updates stream
  over SSE (`/chat/stream`) and wakes resume deltas via `_plurnk_cursor`.
- Server-side Markdown rendering emits classless HTML: `<figure><table>`
  responsive GFM tables, KaTeX MathML, classless inline Mermaid SVGs,
  authenticated `/chat/media/:filename` images, and `realpath`-confined
  `/skills/media/:skill/*` skill figures (`skill://<skill>/<subpath>`).

## Identity and Authorization

- Roblox OpenID Connect authenticates human members via Authorization Code with
  PKCE (`S256`), `state`, and `nonce` using minimal `openid profile` scopes.
- The immutable numeric Roblox `sub` claim is the identity key; username,
  display name, and avatar URL refresh on login. Only subjects listed in
  `FUNISHMENTS_ROSTER_SUBJECTS` are admitted. OAuth tokens are discarded
  immediately after local session creation.
- The configured administrative agent (`FUNISHMENTS_AGENT_*`, subject
  `agent:<username>`) is enrolled as a non-human assigner and excluded from the
  assignable human roster. When `FUNISHMENTS_AGENT_EMOJI` is configured, `/agent.svg`
  renders a scheme-tinted circular emoji badge without requiring custom static assets.

## MCP Surface (`/mcp`) and SEP-2640 Skills

Funishments mounts a Streamable HTTP MCP server (`@modelcontextprotocol/server`,
protocol `2026-07-28` with stateless `2025` fallback) at `/mcp`:

- Admits direct loopback requests (`127.0.0.1` without forwarding headers) or
  requests carrying `Authorization: Bearer <FUNISHMENTS_SESSION_SECRET>`;
  rejects unauthenticated proxied requests with `401`.
- Publishes SEP-2640 Agent Skills (`io.modelcontextprotocol/skills`), including
  the built-in `skill://play/SKILL.md` deck authoring specification and any
  additional skills mounted under `FUNISHMENTS_SKILLS_DIR`.
- Exposes `list_members`, `list_tasks`, `get_task`, `get_reward_ledger`,
  `issue_reward`, `create_task`, `update_task`, `complete_task`,
  `reopen_play_card`, `uncomplete_task`, `delete_task`, `save_chat_media`, and
  resource `mcp:///tasks`.

## Legal, PWA, and Architectural Stack

- `/legal/index.html` (with `308` redirects from `/legal` and `/legal/`) renders
  before session middleware without setting cookies, deriving its canonical URL
  and operator/contact disclosures from `FUNISHMENTS_BASE_URL`,
  `FUNISHMENTS_OPERATOR_NAME`, and `FUNISHMENTS_CONTACT_EMAIL` while preserving
  all required Roblox Third-Party App disclosures and data commitments.
- Progressive Web App support caches versioned static assets and visited
  authenticated pages for offline reading, clears private caches at auth and
  sign-out boundaries, and declaratively disables all mutation controls while
  offline (`data-bind="disabled:offline"`).
- **CSS & Progressive Enhancement**: Server-rendered HTML forms (`POST` $\to$
  `303 See Other`) remain complete without JavaScript. `on_the_money` provides
  optional attribute-driven enhancement and the strict 5-S classless CSS cascade
  (`schema`, `scheme` [configurable via `FUNISHMENTS_SCHEME`, defaulting to
  `azure` and served at `/scheme.css`], `structure`, `style`, `state`) enforced
  by `stylelint` (`otm/layer-discipline`) and `otm-lint`.
- **SQL-First Persistence**: `@possumtech/sqlrite` v7 over `node:sqlite` owns
  all persistence (`STRICT` tables, schema-owned atomic mutation views/staging
  triggers, `json_each()` roster sync, and WAL reader concurrency). SQL string
  literals outside `.sql` files fail `npm run check:sql-boundary`.
