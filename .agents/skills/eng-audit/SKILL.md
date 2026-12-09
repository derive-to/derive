---
name: eng-audit
description: >
  Grade Derive's engineering out of 100 and fix it until it is rock solid: key rules checked
  (one authorization gate, workspace tenancy in the store, visibility and sharing, immutable
  versions, untrusted HTML kept off the app origin, every store at parity, Workers and Node from
  one codebase, secrets never logged), untangled (one owner per rule, the dependency rule, the
  MetaStore port), safe by construction, standard libraries over hand-rolled code, and a legible
  contract over HTTP, MCP and the CLI, with a generality review that keeps Derive open to any
  format, client, host and store. Use for "eng audit", "grade this change", "is this rock solid",
  or before a release.
metadata:
  argument-hint: "[codebase|diff [base]] [--grade-only]"
---

# Derive engineering audit

As one reviewer of `full-audit`, follow its brief and report to `.audit/eng.md`. Standalone, use
[the reviewer guide](../full-audit/references/reviewers.md) if you want a second opinion.

Derive hosts other people's work, shares it across workspaces and with the public, and lets
agents publish on people's behalf. The worst bugs it can have: one workspace reads another's
artifact, a private artifact is visible to someone it was not shared with, a write lands on the
wrong version or is lost, an agent does more than its token allows, or a published page runs
script on the app's origin. Agents write much of its code, so the audit keeps those from
happening: read the bar, gather evidence, grade, fix, regrade.

The bar is [the rubric](references/rubric.md). Habits to cut and the fast scan are in
[scan.md](references/scan.md). Every audit runs [the generality review](references/generality.md).
Repo rules in `AGENTS.md`, `CLAUDE.md` and `CONTRIBUTING.md` win over anything here. The
comparables for 95 are in [the shared bar](../full-audit/references/bar.md).

## Scope

- `diff` (default): what changed since `origin/main`, or since the base given.
- `codebase`: all of `apps/`, `packages/` and `scripts/`. Use it before a release.

## Grade (one pass)

1. **Run the gate** and record each result. A failing step is a blocker.
   ```bash
   pnpm run ci                        # biome + every custom guardrail (scripts/guardrails.mjs)
   pnpm --filter <package> test       # each package in scope, on the embedded SQLite store
   ```
   Typecheck and `pnpm test:pg` run in CI; read their result on the PR rather than running them
   locally when the machine is shared. A change to `packages/db` or a store method needs the
   Postgres run green before it can pass.
2. **Run the fast scan** in [scan.md](references/scan.md) over the scope.
3. **Walk the five categories** of the rubric against the code at `HEAD`. Search for an existing
   owner before judging reuse. Read every changed rule together with the test or guardrail that
   pins it.
4. **Check the key rules the scope touches** (rubric, "Key rules"). A route, tool or store method
   that breaks one is a blocker with its file and line.
5. **Run the generality review** in [generality.md](references/generality.md) over the formats,
   clients, stores and runtimes the scope touches.
6. **Write the grade card** and the JSON block. Every deduction has a file, a line and the fix.
   Every category names the evidence checked and the strongest candidate weighed.

With `--grade-only`, stop and report.

## Fix and regrade

1. Fix in this order: blockers, safe by construction, checked, untangled, legible contract,
   standard and lean.
2. When you fix a bug, first add the test or guardrail that would have caught it (the bar for a
   test is `CONTRIBUTING.md` → Tests: through the surface a user or agent uses, in the file that
   already owns the feature), then the fix.
3. Rerun the gate, then regrade from the new code. Never raise a score for a planned change.
4. Stop after three rounds. If it still does not pass, report the grade, the gaps left and why.

## Pass

90 or more with no blocker. A pass is not permission to push past a failing CI run.

## Handoff

Lead with the total, the band, pass or fail, and blockers. Then the card, the Generality line,
the fixes made, and lines added and deleted (source apart from tests).
