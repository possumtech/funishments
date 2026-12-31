# Funishments Product and Architecture Specification

## Product Boundary

Funishments is a self-hosted daily accountability, interactive study, and
coaching application for a closed allowlisted roster, built as an idiomatic
application over [Plurnk](https://github.com/plurnk/plurnk-service) ACP (`v14.12+`).
It is not a general calendar, multi-tenant SaaS, or role-hierarchy manager.
Every obligation is scheduled by local calendar date in the configured IANA
timezone (`FUNISHMENTS_TIME_ZONE`, defaulting to `UTC`), progresses from
`open` (optionally through assignee `review`) to `done`, and may carry an
interactive Magic Markdown Play deck paired with per-member coaching in Chat.

## Plurnk-Native Division of Authority

Funishments delegates general actor identity, obligation scheduling, bilateral
status permissions, and per-actor chat multiplexing directly to Plurnk rather
than maintaining shadow roster or task tables:

- **Roster Directory (`workspace.actors`, RFC 7643 SCIM 2.0 `User`)**:
  - Human members live in Plurnk's workspace actor directory as SCIM 2.0 `User`
    records (`acp://<robloxSubject>`).
  - On startup and login, Funishments locks the workspace actor directory to
    `PLURNK_ACTORS_POLICY = "closed"` (`client.actors.setPolicy("closed")`),
    sets `PLURNK_SERVICE_PROPOSALS = "accept"` (so attenuated session operations
    execute directly within their capability ceiling without interactive steward
    modals), isolates workspace configuration roots to
    `PLURNK_SERVICE_ROOTS = "project"` (configurable via
    `FUNISHMENTS_PLURNK_ROOTS`, preventing host `~/.agents/` MCP/skill/env
    bleed), and synchronizes `FUNISHMENTS_ROSTER_SUBJECTS` with
    `workspace.actors` via partial SCIM updates (`client.actors.patch`,
    `active: true` for allowlisted subjects, `active: false` for removed
    subjects), preserving operator-curated SCIM attributes and URI-namespaced
    extensions without read-before-write round-trips.
  - The coaching agent is addressed natively as `session://<agentSessionName>`
    and never pollutes `workspace.actors` with synthetic non-human SCIM rows.
- **Obligations & Active Occurrence State (`workspace.schedule`)**:
  - Every task is a Plurnk `workspace.schedule` definition keyed by its
    schedule `alias` (`owner`: `acp://<subject>` or `session://<agent>`,
    `assignee`: `acp://<subject>`).
  - Schedules use RFC 5545 `VALUE=DATE` rules (`DTSTART;VALUE=DATE:YYYYMMDD`
    with `RRULE:...` and optional `UNTIL=YYYYMMDD` or `COUNT` bounds) plus
    `sticky: boolean`, `ephemeral: true` on single-occurrence and bounded
    schedules (retiring automatically from `workspace.schedule` after their
    terminal day's midnight), `title`, optional plain-text `description`
    (`note`), and `funishments:*` vendor extensions (`funishments:emoji`,
    `funishments:createdAt`, `funishments:rewardRecipient`,
    `funishments:rewardAmount`).
  - Obligations authored directly by the agent via `plurnk.schedule` without
    `funishments:*` vendor extensions render seamlessly on Today whenever
    `assignee` names an active `acp://<subject>` member; internal agent
    housekeeping crons without a human `acp://<subject>` assignee stay off the
    household board.
  - Human form mutations delegate `{ actor: "<subject>" }` to Plurnk so Plurnk
    enforces bilateral `(owner, assignee)` schedule permissions natively.
- **Funishments SQLite (`@possumtech/sqlrite` v7 over `node:sqlite`)**:
  - Stores strictly Funishments-owned relational state: HTTP `sessions` keyed by
    `actor_subject`, historical `task_completions` (auto-reconciled with Plurnk
    `detail.status === "done"` / `doneAt` to compute multi-day `🔥 N` streaks),
    factual `reward_payouts` ledger rows, Magic Markdown
    Play state (`task_play_artifacts`, `task_play_attempts`,
    `task_play_card_states`) keyed by schedule `alias`, monotonic
    `task_alias_counter`, and automatic one-time `001` $\to$ `002` cutover
    staging from legacy v1 SQLite databases into Plurnk `workspace.actors` and
    `workspace.schedule`.

## Obligation Invariants

- Every obligation has one immutable `owner` (assigner) and one mutable human
  `assignee` (`acp://<subject>`).
- Any active human roster member may assign an obligation to any active human
  roster member, including themselves.
- Only the immutable `owner` (or steward authority) may verify (`status: "done"`),
  reopen (`status: "open"`), edit, or delete an obligation.
- When `assignee !== owner` on a non-Play obligation, the assignee may submit an
  active occurrence for review (`open` $\leftrightarrow$ `review`;
  `assigned-incomplete` $\leftrightarrow$ `assigned-submitted`) and cannot mark
  it `done` directly.
- Date-only scheduling (`@plurnk/plurnk-schedule/rules`):
  - Persistent single-occurrence obligations (`repeat: "once"`, bare RFC 5545
    `DTSTART;VALUE=DATE:YYYYMMDD`, `sticky = true`) remain active on Today from
    `startsOn` until verified, stay visible as verified all day on completion
    date `D` (`lastCompletedOn = D`), and age off Today on `D + 1`.
  - Expiring single-day obligations (`repeat: "single-day"`, bare RFC 5545
    `DTSTART;VALUE=DATE:YYYYMMDD`, `sticky = false`) occur only on `startsOn`
    and expire at midnight without carryover.
  - Repeating schedules (`daily`, `weekdays`, `weekly`, `monthly`, `yearly`,
    with optional `UNTIL=YYYYMMDD` or `COUNT` bounds) default to
    `sticky = false` (expiring each night) and may opt into `sticky = true`
    (`Stay until done if missed`) for standing obligations that carry across
    midnight until verified and collapse overlapping missed cycles into one
    active row.
  - Consecutive fulfilled occurrences in `task_completions` derive
    `currentStreak`; multi-occurrence repeating items render a `🔥 N` streak
    badge.
- Optional plain-text `note` (`description`, trimmed, up to 1,000 characters) is
  editable in the item form and via `plurnk.schedule` without resetting review
  status, completions, streaks, or Play progress. Today rows stay single-line;
  non-assigner assignees receive a trailing `🗒️` link to `/items/:alias` when a
  note is present, and Play decks display any note in the deck header.
- Optional structured reward payout metadata (`funishments:rewardRecipient`,
  `funishments:rewardAmount`, mirrored in `reward_payouts`) is supported on
  persistent one-time (`repeat: "once"`) obligations (`1`–`100,000` units on any
  `startsOn >= todayDate`, leaving reward mechanics and pacing policy to the
  coaching workspace rather than hardcoded database caps). Live unsettled payout
  schedules synchronize bidirectionally with `workspace.schedule` (including
  amendments via `issue_reward({ alias, ... })` or `plurnk.schedule` and
  automatic release when an unsettled schedule is removed), whereas settled
  payouts (`lastCompletedOn !== null`) remain durably recorded in
  `reward_payouts` after schedule retirement.
- Optional Magic Markdown Play decks (`task_play_artifacts`, up to 256,000
  characters per deck, up to 16,000 characters per learner submission, and up to
  8,000 characters of Markdown coaching feedback on `reopen_play_card`) are
  authored and updated over `/mcp` (`skill://play/SKILL.md`, `set_play_deck`)
  and rendered at `/play/:alias`:
  - Question cards following a `reading` card expose the nearest preceding
    reading passage inside a collapsible `<details id="play-reference">` drawer.
  - Choice cards with two or more `[x]` choices and at least one `[ ]`
    distractor render as multi-select checkboxes requiring the exact truth set.
  - `exact_input` grading normalizes whitespace, outer punctuation, leading
    English articles (`a`, `an`, `the`), and slash/parenthetical numeral
    equivalences.
  - Active card views record `first_viewed_at` to report per-card
    `dwellSeconds`.
  - Solving the final card atomically transitions the Plurnk schedule to
    `status: "done"` and records today's completion; `"Play again"` resets
    attempts for practice without clearing verification or re-waking the agent;
    `reopen_play_card` reverts today's completion (`status: "open"`) and reopens
    a single card with coaching feedback while keeping all other solved cards
    intact.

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

Coaching session wakeups follow two non-overlapping paths:

- Submitting a non-Play obligation owned by `session://<agent>` transitions
  `workspace.schedule.status` to `"review"`, causing Plurnk's scheduler to wake
  `session://<agent>` natively via a `schedule:///rules/<alias>#review` event
  turn (with `submittedBy: acp://<subject>`, no synthetic user chat bubble, and
  outbound `done({ text })` replies routed back to the causal actor's thread).
- Completing a Play deck owned by `session://<agent>` for the first time on an
  occurrence dispatches an actor-attributed application event turn
  (`PlurnkActorSession.sendEvent` with `source: "funishments:///play/<alias>#completed"`
  and `waitForReply: false`) carrying the full lossless per-card attempt and
  dwell-time transcript (leaving prompt lazy-loading and previews to Plurnk's VM)—suppressing synthetic `"member"` chat bubbles while
  preserving causal actor `thinking` state and routing any coaching reply (or
  `reopen_play_card` explanation) back to that learner's isolated thread.
- Human-owned obligations and human verifications stay on the board without
  waking the agent.

In `/chat`, `PlurnkChatGateway` wraps `@plurnk/plurnk-acp/client`'s
`PlurnkActorSession` (`createActorSession`):

- Opens the coaching session fail-closed with `delegateActor: true`,
  `visibility: "actor"`, `attenuate: true`, optional `FUNISHMENTS_PLURNK_PERSONA`
  (validated against prompt-confidential `client.personas.profiles` at boot and
  used to hydrate default agent username, `PERSONA.md` `title` /
  `metadata.funishments.{emoji, avatarUrl, sendIcon}`, and session name when
  explicit `FUNISHMENTS_AGENT_*` / `FUNISHMENTS_PLURNK_SESSION` overrides are
  omitted),
  reject-by-default ACP permission gating, and a default least-privilege
  capability ceiling (`entries:write`, `files:read`, `mcp`, `net:read`,
  `schedule:write` — granting virtual SQLite `workspace:///` entry authoring and
  project file reading while forbidding host `exec`, host-disk `files:write`,
  and control-plane `acp` mutations).
- Multiplexes all active roster actors statelessly over a single ACP connection
  with on-demand per-actor `/messages` log-coordinate cursor pagination, live
  `onState` per-actor thinking state, progressive-enhancement `plurnk.question`
  form elicitations (`POST /chat/elicitations/:elicitationId` with 1-tap
  Dismiss), passive `client.schedule.watch` (`schedule/changed` + `onResync`)
  cross-device board refresh notifications, live SSE delta streaming
  (`/chat/stream`), and wake delta recovery.
- Renders classless HTML: `<figure><table>` responsive GFM tables, KaTeX MathML,
  classless inline Mermaid SVGs, native `ActorMessageAttachment` figures, and
  authenticated `/chat/entries?target=...` media streaming for both `skill://...`
  (`Cache-Control: private, max-age=86400`) and `workspace:///...`
  (`Cache-Control: private, no-cache`) targets (rewritten automatically from
  inline `skill://...` and `workspace:///...` Markdown URIs) with `ETag` /
  `304 Not Modified` revalidation.

## Identity and Authorization

- Roblox OpenID Connect authenticates human members via Authorization Code with
  PKCE (`S256`), `state`, and `nonce` using minimal `openid profile` scopes.
- The immutable numeric Roblox `sub` claim is the durable actor ID (`acp://<sub>`);
  `userName`, `displayName`, and primary `photos` refresh on login in
  `workspace.actors`. Only subjects listed in `FUNISHMENTS_ROSTER_SUBJECTS` are
  admitted. OAuth tokens are discarded immediately after local session creation.
- When `FUNISHMENTS_AGENT_EMOJI` is configured, `/agent.svg` renders a
  scheme-tinted circular emoji badge without requiring custom static assets.

## MCP Surface (`/mcp`) and SEP-2640 Skills

Funishments mounts a Streamable HTTP MCP server (`@modelcontextprotocol/server`,
protocol `2026-07-28` with stateless `2025` fallback) at `/mcp` strictly for
domain capabilities not native to Plurnk (`acp://*` and `plurnk.schedule` handle
all roster inspection and general obligation CRUD/settlement directly):

- Admits direct loopback requests (`127.0.0.1` without forwarding headers) or
  requests carrying `Authorization: Bearer <FUNISHMENTS_SESSION_SECRET>`;
  rejects unauthenticated proxied requests with `401`.
- Publishes the built-in SEP-2640 Agent Skill `skill://play/SKILL.md`
  (`io.modelcontextprotocol/skills`) defining the Play deck authoring grammar;
  external domain Deep Skills mount directly on `plurnk-service`.
- Exposes `set_play_deck`, `get_play_task`, `list_play_tasks`,
  `reopen_play_card`, `get_reward_ledger`, `issue_reward`,
  and snapshot resource `mcp:///play-and-rewards`.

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
  all relational persistence (`STRICT` tables and
  WAL reader concurrency). SQL string literals outside `.sql` files fail
  `npm run check:sql-boundary`.
