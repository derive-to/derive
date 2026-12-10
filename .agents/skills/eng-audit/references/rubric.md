# Engineering grade

Five categories for 100 points. Score what the scope adds or changes (`diff`) or the whole repo
(`codebase`).

## What matters here

1. **A leak.** One workspace's artifact, comment, collection, token or member list visible to
   another; a private artifact visible to someone it was not shared with; a fact or preview that
   shows more than its artifact.
2. **An authorization gap.** A mutating route with no gate, a role compared by name in a handler,
   an agent or API token doing more than its scope, an anonymous link holder above viewer.
3. **Lost or misplaced writes.** A revision that overwrites a newer version, a comment that lands
   on the wrong version, a delete that leaves orphans or removes too much.
4. **Untrusted content running where it should not.** Published HTML that executes on the app's
   origin or reads its cookies.
5. **Store and runtime drift.** A store method on SQLite but not Postgres or D1, a column that
   breaks an existing database, Node-only code on the Workers path.
6. **What the next agent copies.** A rule written twice, a hand-rolled helper, a one-off UI
   component, a test that checks the mechanism instead of the outcome.
7. **Green that checks nothing.** A test that passes whatever the code does.

## How to score

Start each category at its maximum. Subtract for each gap you can prove with a file and a line,
and name the fix. A scan hit costs nothing until you can state its concrete cost. A category with
no evidence line scores at most 80% of its maximum. Name the strongest candidate you weighed.

Do not deduct for: change size, commit count, comment coverage, test counts or coverage
numbers, formatting (Biome owns it), or naming taste beyond consistency.

## Key rules

- **One authorization gate.** Every access decision goes through `can(actor, action,
  visibility)` in `packages/core/src/permissions.ts` or the authz helpers built on it. Every
  mutating route references one (`apps/api/test/authz-coverage.test.ts`); a public mutation says
  why with `authz-exempt:`. Handlers never compare role names.
- **Tenancy in the store.** A query on workspace-owned data filters by workspace inside the
  `MetaStore` method, not in the route. A route reaches the database only through `ctx.meta`.
- **Visibility and sharing.** Private, workspace and link access read the same way everywhere:
  the API, MCP, the CLI, search, previews, exports, facts and notifications. An anonymous link
  holder never gets more than viewer.
- **Versions are immutable.** A publish makes a new version; a revision names the version it
  read and is refused when that is stale; a comment pins the version it was made on.
- **Untrusted content stays off the app origin.** Artifact bytes are served from the separate
  content origin when one is set, and from a sandboxed frame otherwise; the app never puts
  artifact HTML into its own DOM.
- **Every store at parity.** A `MetaStore` method is declared on its sub-port in
  `packages/core/src/ports.ts` and implemented in the shared SQLite repos (SQLite and D1) and in
  Postgres; tables are classified in `packages/db/src/parity.ts`; DDL is additive, and a new
  column is nullable or has a constant default.
- **One codebase, two runtimes.** Nothing Node-only on the Workers path; the Worker boots
  (`pnpm lint:worker-boots`).
- **Secrets never leave.** Tokens and keys never reach a log, an error, an export or a response;
  the server logs through `log`.
- **Input at the boundary.** Request bodies through `readJson(c, schema)`, errors through
  `fail(c, ...)`, MCP arguments through their schemas.

## 1. Checked (25)

- **Each key rule the scope touches has a test or guardrail** through the surface a user or
  agent uses (`app.request()`, the MCP tool, the CLI) against the real embedded store, and runs on
  Postgres in CI.
- **Tests can fail.** No assertion that holds whatever the code does, no mock standing in for the
  thing under test, no copy-string checks.
- **A bug fix adds the test that would have caught it**, in the file that owns the feature.
- **A rule a future change could break silently has a guardrail** (`scripts/check-*.mjs` or a
  Biome rule), not a note in a doc.

## 2. Untangled (20)

- **One owner per rule.** Access in `permissions.ts`, persistence behind the `MetaStore` ports,
  event names in `apps/api/src/events.ts`, storage keys in `apps/web/src/lib/storage-keys.ts`, UI
  primitives in `apps/web/src/components/ui`. A second copy of a rule is a blocker.
- **The dependency rule holds** (`pnpm lint:boundaries`): `core` imports nothing in-repo, `db`
  and `storage` depend only on `core`, the clients hold no runtime `@derive/core` import.
- **A small public surface.** Every export has a caller that needs it.
- **No wrapper layers** that only rename or forward.
- **One component kit.** Screens use the shared primitives and tokens; a hand-rolled button,
  input, menu or dialog when one exists is a deduction.

## 3. Safe by construction (25)

- **Refuse, never guess.** An unknown artifact, version, workspace, role or token is a typed
  refusal with the HTTP status that says so, never an empty success.
- **Stale writes are refused**, not merged silently.
- **Agents never escalate.** A token or agent acts within its scope and its owner's current
  access on every request; a revoke applies on the next one.
- **Writes are idempotent where they are retried:** a job claimed twice, a webhook delivered
  twice or a retried publish changes nothing twice.
- **Deletes are complete and bounded** (`pnpm lint:delete-cascade`): nothing orphaned, nothing
  outside the thing deleted.

## 4. Standard and lean (10)

- **A standard before our own code:** zod for input, the platform's `fetch` with a timeout, a
  real URL parser, the platform's crypto. Hand-written code needs a reason.
- **Nothing speculative**: no option, column or flag without a caller that needs it now.
- **No leftovers** (`pnpm lint:deadcode`): no dead files, debug logs or replaced code.
- **Dependencies earn their size**, above all in the Worker bundle (`pnpm lint:bundle`).

## 5. Legible contract (20)

- **One action, one shape** over HTTP, MCP and the CLI: the same names, the same refusals, the
  same fields.
- **Errors say what to do next**: one error shape, a reason, and the call that would succeed.
- **Types say the truth**: no `as` casts to quiet the compiler, no non-null assertions, no
  `any`.
- **Docs and tool descriptions match the code** the scope changed, and `.env.example` lists
  every setting (`pnpm lint:env`).

## Grade card

```markdown
| Category | Max | Score | Evidence | Strongest candidate weighed |
| --- | --- | --- | --- | --- |
| Checked | 25 | | | |
| Untangled | 20 | | | |
| Safe by construction | 25 | | | |
| Standard and lean | 10 | | | |
| Legible contract | 20 | | | |
| **Total** | 100 | | | |
```
