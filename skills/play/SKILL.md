---
name: play
description: Author, inspect, and coach interactive Magic Markdown Play decks (`set_play_deck`, `get_play_task`, `list_play_tasks`, `reopen_play_card`) paired with Plurnk native `acp://` actors and `plurnk.schedule` obligations.
---

# Magic Markdown Play Decks

Funishments splits coaching responsibilities cleanly with Plurnk:

- **Roster & General Obligations (Plurnk Native)**: Read active family members via `acp://*` SCIM actors (`acp://<subject>`) and manage general chores, recurring obligations, and `#review` approvals (`status: "done"` or `"open"`) directly via `plurnk.schedule`.
- **Interactive Play & Factual Reward Ledger (Funishments `/mcp`)**: Attach or mint Magic Markdown Play decks with `funishments.set_play_deck`, inspect learner card telemetry with `funishments.get_play_task` / `funishments.list_play_tasks`, reopen individual cards with `funishments.reopen_play_card`, and manage reward payouts against the factual SQLite ledger via `funishments.get_reward_ledger` and `funishments.issue_reward`.

Cards render sequentially at `/play/<alias>`; solving the final card automatically verifies today's occurrence (`status: "done"`).

## Authoring (`set_play_deck`)

Call `funishments.set_play_deck({ alias, content })` to attach or update a Play deck on an existing Plurnk schedule `alias` (or pass `content: null` to remove a deck), or pass `{ title, assignee: "acp://<subject>", content, ... }` to mint the Plurnk schedule and attach the Play deck in one call.

## Card Structure

Separate cards with a standalone horizontal rule (`---`). Each card declares at most one interaction widget; cards with no widget render as `reading` passages with a `Continue` / `Finish` button.

### 1. Reading Card (`reading`)

Standard GitHub Flavored Markdown, KaTeX math (`$inline$`, `$$block$$`), Mermaid diagrams (` ```mermaid `), `workspace:///<path>` workspace entry images, and `skill://<skill>/<subpath>` media assets.

- Subsequent question cards automatically expose the nearest preceding `reading` card inside a collapsible `Reread Card N` reference drawer.
- `get_play_task` and Play completion messages report `dwellSeconds` per viewed card.

### 2. Choice Card (`choices`)

Use GFM task-list items (`- [x]` correct, `- [ ]` distractor):

- **Single-select** (1 `[x]` item + 1+ `[ ]` distractors): renders one button per option.
- **Multi-select** (2+ `[x]` items + 1+ `[ ]` distractors): renders checkboxes (`Select all that apply`) requiring the exact set of `[x]` options.

```markdown
## Vascular Tissue

Which statements match the passage?

- [x] Xylem transports water upward from roots.
- [x] Phloem distributes sugars produced in leaves.
- [ ] Xylem stores chlorophyll inside root hairs.
```

### 3. Exact Input Card (`exact_input`)

Include one `<input>` tag with `value` (or `data-answer`) listing one or more `|`-separated accepted answers. Normalization is case-insensitive, strips outer punctuation and leading English articles (`a`, `an`, `the`), and accepts compound learner answers such as `"Eight/8"` or `"eight (8)"`.

```markdown
## Quick Check

How many legs does an arachnid have?

<input value="eight|8" placeholder="Enter count">
```

### 4. Written Response Card (`open_input`)

Include one `<textarea>` tag for an ungraded synthesis response delivered verbatim on completion and readable via `get_play_task`:

```markdown
## Synthesis

Explain the difference between xylem and phloem in your own words.

<textarea placeholder="Write 1-2 complete sentences"></textarea>
```

## Targeted Coaching (`reopen_play_card`)

When a learner skims a `reading` card (`dwellSeconds` near zero with repeated wrong guesses) or submits an incomplete `<textarea>` response, call `funishments.reopen_play_card({ alias, cardNumber, feedback })`. That reopens only the specified card with `feedback` displayed at the top, reverts today's verification, and sets the Plurnk schedule back to `status: "open"` while keeping all other solved cards intact. To reset an entire Play task from Card 1, reopen the obligation via `plurnk.schedule({ alias, status: "open" })`.
