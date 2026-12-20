# AGENTS.md

In a checkout directly under `~/ptl`, read `../POSSUMTECH.md` before applying
the project guidance below, and stop if that workspace contract is unavailable.
It owns agent identity, forge roles, and project coordination. This file owns
Funishments' public behavior and contribution contract and stands alone in
distributed copies outside that workspace.

Instructions for AI agents. [SPEC.md](SPEC.md) is the complete behavior
contract — read it before modifying or extending this application.

## Engineering Rules

- Keep the core repository generic, terse, and free of household-specific lore
  or personal identifiers; persona voice, mascot assets, timezone, reward units,
  and roster membership belong strictly to `FUNISHMENTS_*` runtime
  configuration.
- SQL-first persistence (`@possumtech/sqlrite`): every schema object, migration,
  and query lives in `.sql` files under `migrations/` and `src/`. Never embed
  SQL string literals in `.ts` or `.js` files (`npm run check:sql-boundary`),
  and regenerate types with `npm run sql:types` after modifying any `.sql` file.
- Progressive enhancement (`on_the_money`): server-rendered semantic HTML forms
  (`POST` → `303 See Other`) must remain whole without JavaScript. All CSS
  follows the 5-S `@layer schema, scheme, structure, style, state;` stack with
  zero CSS classes, verified by `npm run lint:css` and `npm run lint:html`.
- Run `npm run verify` before committing or releasing.
