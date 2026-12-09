# Habits to cut and the fast scan

Agents make the same mistakes here. Each maps to a rubric category; deduct there, once.

## Habits

- **Role check in the handler** (blocker): `role === "owner"`, `isAdmin`, a permission decided
  inside a route instead of through `can()` or an authz helper.
- **Workspace filter in the caller** (blocker): a route that fetches broadly and filters by
  workspace afterwards, or a store method that trusts the route to add the scope.
- **Visibility read two ways** (blocker): search, previews, facts, exports or notifications
  deciding access differently from the artifact page.
- **Last write wins** (blocker): a revision or a state write with no base version or
  compare-and-set on what it read.
- **Artifact HTML on the app origin** (blocker): `dangerouslySetInnerHTML` with artifact bytes, a
  frame without `sandbox`, a content response served from the app's origin when a content origin
  is configured.
- **A store method on one driver** (blocker): added to the SQLite repos but not Postgres, or
  Postgres-only SQL outside the Postgres driver.
- **A column that breaks an existing database** (blocker): `NOT NULL` with no default, a
  destructive statement in the boot DDL.
- **Did not search** (untangled): a new date formatter, id helper, error shape or fetch wrapper
  when one exists.
- **Hand-rolled component** (untangled): a styled `<button>`, `<input>`, menu or dialog in a page
  when the kit has one; a raw colour or size instead of a token.
- **Guess instead of refuse** (safe): `?? []` on a failed read, `catch { return null }` around a
  call that should fail loudly.
- **Defensive noise** (contract): `try`/`catch` around code that cannot throw, `as` casts, checks
  repeated after the zod boundary.
- **Leftovers** (lean): scratch files, debug logs, commented-out code, unused exports.

## Fast scan

`BASE` is the merge base with `origin/main`. Each hit is a lead, not yet a deduction.

```bash
BASE=$(git merge-base origin/main HEAD)
git diff "$BASE"...HEAD --stat
git diff "$BASE"...HEAD -U0 -- 'apps/**/src/**' 'packages/**/src/**' | grep -E '^(\+\+\+ |\+.*(catch \{|\?\? (\[\]|""|0|null)|as unknown as|as any|console\.|oxlint-disable|biome-ignore|authz-exempt|tokens-ignore|schema-ignore))'
git diff "$BASE"...HEAD -U0 -- 'apps/api/src/**' | grep -E '^(\+\+\+ |\+.*(\.role ?[!=]==|role: ?"(owner|editor|viewer|commenter)"|isAdmin|isOwner))'
git diff "$BASE"...HEAD -U0 -- 'apps/web/src/**' | grep -E '^(\+\+\+ |\+.*(dangerouslySetInnerHTML|<iframe|srcDoc|sandbox=))'
git diff "$BASE"...HEAD -U0 -- 'packages/db/src/**' | grep -E '^(\+\+\+ |\+.*(NOT NULL|DROP |ALTER TABLE))'
git diff "$BASE"...HEAD --name-only -- 'packages/db/src/repos.ts' 'packages/db/src/pg.ts' 'packages/core/src/ports.ts'
git diff "$BASE"...HEAD -U0 -- '**/*.test.ts' | grep -E '^(\+\+\+ |\+.*(\.skip\(|\.only\(|toMatchSnapshot|vi\.mock))'
```

For each new store method, find both driver implementations and the test that runs it on
Postgres. For each new route, find its gate and the test that proves a refusal. For each new
export, find the caller that needs it.
