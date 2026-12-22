---
name: hardening
description: >
  Run a hardening wave on Derive: one owner per status, illegal states unrepresentable, the rule
  in core and the store as a thin shell, shared primitives that delete copies, races fixed with a
  failing test first, and every change proved through the surface a user or agent uses. Use for
  "harden X", "fix the races in X", "make X rock solid", "DRY this up", "who owns this status",
  or before a change to how jobs, renders, exports, imports, deliveries or versions move between
  states.
metadata:
  argument-hint: "[flow]"
---

# Hardening Derive

Design what the code would be on day one with today's requirements, then converge on it in a few
big, verified moves. One PR per wave; each wave ends with an `eng-benchmark` of what it touched.

## The properties

1. **One owner per status.** Every status column (render jobs, agent jobs, export and import
   jobs, webhook deliveries, connections, domains) has one store method per move, with its moves
   written down as a from-to table next to the type in `packages/core/src/ports.ts` or the
   feature's model file. A status written from two places is the first thing to fix.
2. **The rule in core, the store as a shell.** A decision lives in `packages/core` and is called
   by the route; the store loads and writes back. A decision written only in SQL (a `NOT EXISTS`,
   a `CASE`) is a rule outside core: move it, or test it on every store.
3. **The deletion test.** For each layer, flag or export, ask: if it went, would complexity
   disappear or spread? Delete what nothing imports (check callers first). Build the shared
   primitive, move every caller, delete the old path in the same PR.
4. **One source of truth.** A status union lives once in core; the drivers and the web client
   derive their types from it instead of copying it.
5. **Followable.** Follow one request end to end (asked, authorized, read, decided, written,
   answered, retried); every rule sits at one moment of that walk. Never split code to meet a size.
6. **Races.** A write another writer can race is guarded by a compare-and-set on the state it
   read (`WHERE status = ... AND lease_until < now`), a unique key, or one statement. Reads stay
   unlocked. Side effects (webhooks, emails, renders) happen after the write commits and only on a
   real transition. In the client: abort stale reads, one submit at a time, no busy and error
   state that can both be true.
7. **Prove it first.** A test that fails on the current code, through the surface a user or agent
   uses and on every store (`pnpm test`, then `pnpm test:pg` in CI), then the fix. A rule a future
   change could break silently gets a guardrail (`scripts/check-*.mjs`).

## A wave

1. Pick the flow and write the walk. Check it is live (routes, callers, flags).
2. List its statuses and every writer with its guard (search the store for updates to the
   table). A writer with no compare-and-set or unique key on a row another writer touches is a
   race candidate.
3. For each candidate, write the test that makes the race happen (two claims of one job, a
   lease that expires mid-run, a retry after a lost reply) and see it fail on today's code. Fix,
   and see it pass on SQLite and Postgres.
4. Make owners and tables, migrate the callers, delete the copies.
5. Scoped tests for what changed; CI runs the rest. Run `eng-benchmark` on the wave.
6. Report in the PR: the walk before and after, owners made, paths deleted, tests and guardrails
   added, what was not checked and why.
