---
name: benchmarks
description: "Run benchmarks for Derive. Use for \"run benchmarks\" or a full project review. Cover all applicable areas by default. Use --only for a requested subset and --fix for requested changes."
metadata:
  argument-hint: "[diff [base] | pr <n> | branch <name> | codebase] [--fix] [--spec <ref>] [--only <reviews>]"
---

# Run benchmarks for Derive

Run every benchmark for the selected scope unless the user names a subset.
Use the current change by default. Report any area you cannot run and explain why.
Score only by default. Keep Security Audit separate, including in fix and confirmation rounds.
Exclude security from `--only`, benchmark scores and pass criteria.
If requested, run [Security Audit](../security-audit/SKILL.md) separately and give it its own report.
Keep required repository safeguards in force. Compare trends only across matching rubrics.

Before opening the target, set `SKILLS` to the absolute path of the skill source directory (`.agents/skills`).
Give reviewers absolute paths to the brief, checklists and rubric from that directory.
Use the target checkout for the work under review, even if it predates the skill names.

Each review covers one area against [the bar](references/bar.md). The orchestrator (you) sets up
the target, starts the reviewers, checks their findings, writes the report and owns every edit.

| Area | Checklist |
| --- | --- |
| eng | `.agents/skills/eng-benchmark` |
| dx | `.agents/skills/dx-benchmark` |
| ux | `.agents/skills/ux-benchmark` |
| perf | `.agents/skills/perf-benchmark` |
| simplicity | `.agents/skills/simplicity-benchmark` |
| spec | `.agents/skills/spec-benchmark` |

Repo rules in `AGENTS.md`, `CLAUDE.md` and `CONTRIBUTING.md` win over anything here. This
repository is public: nothing from a benchmark that names a customer, a person or an internal URL
goes into a commit, a PR or a tracked file.

## Arguments

- Scope (default `diff`): `diff [base]` (HEAD against `origin/main` or the base), `pr <n>`,
  `branch <name>`, or `codebase` (everything at `origin/main`).
- `--fix`: fix everything found, then confirm once. Without it, score only.
- `--spec <ref>`: the spec for the spec review: a Derive artifact id, `pr`, or a docs path.
  Default: the PR body and the artifacts it links, else the docs the scope changed.
- `--only <eng,ux,...>`: run a subset. Default: every area the scope touches. A change with no
  web UI skips ux; a docs-only change runs dx and spec.

## 1. Set up the target

1. **Resolve the commit.** For `pr <n>`, make one GitHub call and keep it:
   `gh pr view <n> --json number,title,body,headRefName,headRefOid,baseRefName,files,url > .audit/pr.json`,
   then save the body to `.audit/pr.md`. Reviewers never call `gh`. For `branch`,
   `git fetch origin <name>` and take its SHA.
2. **Check it out apart.** Never switch branches in a shared checkout. Score only:
   `git worktree add --detach ../derive-audit-<scope> <sha>`. Fix mode: the PR's branch in its
   own worktree. Then `pnpm install --frozen-lockfile` there. Everything below runs in it.
3. **Make `.audit/`** (git-ignored). Copy [brief.md](references/brief.md) to `.audit/BRIEF.md`
   and fill in the target block, including
   `git hash-object "$SKILLS/benchmarks/references/bar.md"`.
4. **Read the last round** for this scope, if one was published, so the report can show the
   trend. Do not give it to the reviewers: they score blind.

## 2. Run independent reviewers

Follow [the reviewer guide](references/reviewers.md). Every reviewer gets the same pinned
checkout, the same brief and the same scope, and writes its own report under `.audit/`. Run one
benchmark round, one fix batch and at most one confirming round. Stop at 85 with no blocker.

## 3. Check, then merge

1. **Verify before you trust.** For each report, rerun the repro of its blockers and its top
   three findings. A finding that does not reproduce is dropped, and named as dropped.
2. **Check the bar was kept.** Each report names its comparables from bar.md and uses its
   weights. A report that brings in another comparable to move the score, or credits a planned
   change, is corrected and the correction noted.
3. **Merge** into `.audit/report.md`:
   - one line: what was scored, the full SHA, the bar.md blob SHA, the mode;
   - a score table (review, score, band, blockers, report) and the trend from the last round;
   - blockers across all reviews, deduplicated, each with file:line, repro and fix;
   - findings grouped by theme (not by reviewer), each tagged with who found it, with a
     **Generality** theme that gathers every reviewer's note and the three tasks eng traced;
   - what holds and is credited;
   - in fix mode, the rounds: what changed, the test or guardrail added first, the rescore.
4. **Publish it** as a Derive artifact for the people who asked (private to the workspace
   unless they say otherwise) and give them the link. The report stays out of the repository.

## 4. Fix mode (`--fix`)

1. Fix every blocker, then every finding, in this order: lost or corrupted data, spec failures, eng, ux, dx, perf, simplicity.
2. **Prove it first.** For each fix, add the test or guardrail that fails on the current code
   (the bar for a test is in `CONTRIBUTING.md` → Tests; a rule that a future change could break
   silently gets a `scripts/check-*.mjs` or a Biome rule), see it fail, fix, see it pass.
3. Run `pnpm verify` before you call it done, in the background: the API suite alone takes about
   a minute. Commit in a few large commits with conventional prefixes. Push only when asked.
4. **Self-check before a rescore.** Fix every finding from every reviewer in one batch, script
   each finding's check and run them all. Rescore only when the self-checks pass and you expect
   85 or more.
5. **Confirm with a fresh reviewer** on the new SHA: recheck the findings and the change since
   the first round. Record each round in the report.
6. Stop at 85 with no blocker, after at most one confirming round. Report what is left and why.

## Handoff

Lead with the scores and pass or fail, then blockers, then the report link. In fix mode, add the
rounds, the commits and the lines added and deleted.
