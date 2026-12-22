---
name: spec-benchmark
description: "Score whether a Derive change is BUILT TO its spec (never whether everything in the spec is built) out of 100: take every claim about what it ships from a named spec (a Derive artifact, a PR body, a docs page), try to break each with hostile valid input over HTTP, MCP, the CLI or the web app, and record PASS or FAIL with a runnable repro. 95 means every claim survives hostile valid input. Use for \"spec benchmark\", \"build vs spec\", \"does it do what the PR says\", or as one reviewer of benchmarks."
metadata:
  argument-hint: "[diff [base] | pr <n> | branch <name> | codebase] --spec <derive id | pr | path>"
---

# Derive spec benchmark

Leave security checks and scoring to the separate [Security Audit](../security-audit/SKILL.md).

> # SPEC Scores WHAT IS BUILT, NOT WHAT IS LEFT TO BUILD.
> # A SPEC FEATURE THAT ISN'T BUILT YET COSTS ZERO POINTS.
> # ONE ROOT CAUSE IS ONE DEDUCTION.

A spec says what the build does. This review takes it at its word and tries to make each sentence
false on input a real user or agent could send. Score only.

Read first: [the bar](../benchmarks/references/bar.md) (the spec rubric) and
[the brief](../benchmarks/references/brief.md). Your name is `spec`.

## The spec

From `--spec`, else the target block, else in order: the PR body (`.audit/pr.md`), the Derive
artifacts it links, and the docs pages the scope changed. Write the full list of claims before
testing anything.

## Steps

1. **Ledger.** Copy every claim into `.audit/spec/claims.md` in the format in
   [ledger.md](references/ledger.md), one row per testable sentence. Universal words ("never",
   "always", "every", "only") are the strongest claims: test them hardest.
2. **Pin the target** in its own worktree (`git worktree add --detach <path> <sha>`) and run a
   local server on a scratch database (the `verify` skill).
3. **Probe each claim** with a script in `.audit/spec/`: over HTTP, the MCP tool, the CLI, or the
   web app in a real browser. Use the brief's hostile inputs plus whatever the claim invites
   ("only workspace members can comment" gets a signed-out link holder, a removed member and a
   token from another workspace).
4. **Mark each claim** PASS, FAIL (with the probe that broke it), NOT BUILT (no code for it yet:
   listed, never deducted) or UNTESTABLE (built, but not exercisable here: say why; not deducted).
5. **Score** with the spec rubric and write `.audit/spec.md`: the score, blockers, the full ledger,
   then each FAIL with file:line, the repro command, the wrong output and the fix (code, or a
   narrower claim).

## Done

Report the score, PASS, FAIL and NOT BUILT counts, blockers, every failure one line each, and the
report path. NOT BUILT items go in a "Spec still to build" list with no points attached.
