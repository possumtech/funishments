---
name: play
description: Author and review interactive Magic Markdown Play decks (`content` on `create_task` and `update_task`, card telemetry on `get_task`, and targeted coaching via `reopen_play_card`).
---

# Magic Markdown Play Decks

Attach an interactive Play deck to any task by setting `content` on `create_task` or `update_task`. Cards render sequentially at `/play/<itemId>`; solving the final card automatically verifies today's task occurrence.

## Card Structure

Separate cards with a standalone horizontal rule (`---`). Each card declares at most one interaction widget; cards with no widget render as `reading` passages with a `Continue` / `Finish` button.

### 1. Reading Card (`reading`)

Standard GitHub Flavored Markdown, KaTeX math (`$inline$`, `$$block$$`), Mermaid diagrams (` ```mermaid `), `/chat/media/<filename>` images, and `skill://<skill>/<subpath>` media assets.

- Subsequent question cards automatically expose the nearest preceding `reading` card inside a collapsible `Reread Card N` reference drawer.
- `get_task` and Play completion messages report `dwellSeconds` per viewed card.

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

Include one `<textarea>` tag for an ungraded synthesis response delivered verbatim on completion and readable via `get_task`:

```markdown
## Synthesis

Explain the difference between xylem and phloem in your own words.

<textarea placeholder="Write 1-2 complete sentences"></textarea>
```

## Targeted Coaching (`reopen_play_card`)

When a learner skims a `reading` card (`dwellSeconds` near zero with repeated wrong guesses) or submits an incomplete `<textarea>` response, call `reopen_play_card({ itemId, cardNumber, feedback })`. That reopens only the specified card with `feedback` displayed at the top while keeping all other solved cards intact. Use `uncomplete_task` only when resetting the entire deck from Card 1.
