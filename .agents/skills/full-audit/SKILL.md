---
name: full-audit
description: >
  Run a full Derive audit: engineering, developer and agent experience, UX, performance,
  simplicity and build against spec, by independent reviewers held to one fixed bar of modern
  products and open-source projects (Linear, Notion, Figma, Vercel, GitHub, better-auth, Hono,
  Drizzle and others). Takes a scope (a diff against origin/main, a PR, a branch or the codebase),
  grades only by default, and with --fix fixes what it found and confirms once. Use for "full
  audit", "audit PR 1100", "grade everything", "is this ready to merge", or before a release.
metadata:
  argument-hint: "[diff [base] | pr <n> | branch <name> | codebase] [--fix] [--spec <ref>] [--only <reviews>]"
---

# Full audit

Each review covers one area against [the bar](references/bar.md). The orchestrator (you) sets up
the target, starts the reviewers, checks their findings, writes the report and owns every edit.

| Area | Checklist |
| --- | --- |
| eng | `.agents/skills/eng-audit` |
| dx | `.agents/skills/dx-audit` |
| ux | `.agents/skills/ux-audit` |
| perf | `.agents/skills/perf-audit` |
| simplicity | `.agents/skills/simplicity-audit` |
| spec | `.agents/skills/spec-audit` |

Repo rules in `AGENTS.md`, `CLAUDE.md` and `CONTRIBUTING.md` win over anything here. This
repository is public: nothing from an audit that names a customer, a person or an internal URL
goes into a commit, a PR or a tracked file.

## Arguments

- Scope (default `diff`): `diff [base]` (HEAD against `origin/main` or the base), `pr <n>`,
  `branch <name>`, or `codebase` (everything at `origin/main`).
- `--fix`: fix everything found, then confirm once. Without it, grade only.
- `--spec <ref>`: the spec for the spec review: a Derive artifact id, `pr`, or a docs path.
  Default: the PR body and the artifacts it links, else the docs the scope changed.
- `--only <eng,ux,...>`: run a subset. Default: every area the scope touches. A change with no
  web UI skips ux; a docs-only change runs dx and spec.

## 1. Set up the target

1. **Resolve the commit.** For `pr <n>`, make one GitHub call and keep it:
   `gh pr view <n> --json number,title,body,headRefName,headRefOid,baseRefName,files,url > .audit/pr.json`,
   then save the body to `.audit/pr.md`. Reviewers never call `gh`. For `branch`,
   `git fetch origin <name>` and take its SHA.
2. **Check it out apart.** Never switch branches in a shared checkout. Grade only:
   `git worktree add --detach ../derive-audit-<scope> <sha>`. Fix mode: the PR's branch in its
   own worktree. Then `pnpm install --frozen-lockfile` there. Everything below runs in it.
3. **Make `.audit/`** (git-ignored). Copy [brief.md](references/brief.md) to `.audit/BRIEF.md`
   and fill in the target block, including
   `git rev-parse HEAD:.agents/skills/full-audit/references/bar.md`.
4. **Read the last round** for this scope, if one was published, so the report can show the
   trend. Do not give it to the reviewers: they grade blind.

## 2. Run independent reviewers

Follow [the reviewer guide](references/reviewers.md). Every reviewer gets the same pinned
checkout, the same brief and the same scope, and writes its own report under `.audit/`. Run one
audit round, one fix batch and at most one confirming round. Stop at 85 with no blocker.

## 3. Check, then merge

1. **Verify before you trust.** For each report, rerun the repro of its blockers and its top
   three findings. A finding that does not reproduce is dropped, and named as dropped.
2. **Check the bar was kept.** Each report names its comparables from bar.md and uses its
   weights. A report that brings in another comparable to move the score, or credits a planned
   change, is corrected and the correction noted.
3. **Merge** into `.audit/report.md`:
   - one line: what was graded, the full SHA, the bar.md blob SHA, the mode;
   - a score table (review, score, band, blockers, report) and the trend from the last round;
   - blockers across all reviews, deduplicated, each with file:line, repro and fix;
   - findings grouped by theme (not by reviewer), each tagged with who found it, with a
     **Generality** theme that gathers every reviewer's note and the three tasks eng traced;
   - what holds and is credited;
   - in fix mode, the rounds: what changed, the test or guardrail added first, the regrade.
4. **Publish it** as a Derive artifact for the people who asked (private to the workspace
   unless they say otherwise) and give them the link. The report stays out of the repository.

## 4. Fix mode (`--fix`)

1. Fix every blocker, then every finding, in this order: a cross-workspace leak or an
   authorization gap, lost or corrupted data, spec failures, eng, ux, dx, perf, simplicity.
2. **Prove it first.** For each fix, add the test or guardrail that fails on the current code
   (the bar for a test is in `CONTRIBUTING.md` → Tests; a rule that a future change could break
   silently gets a `scripts/check-*.mjs` or a Biome rule), see it fail, fix, see it pass.
3. Run `pnpm verify` before you call it done, in the background: the API suite alone takes about
   a minute. Commit in a few large commits with conventional prefixes. Push only when asked.
4. **Self-check before a regrade.** Fix every finding from every reviewer in one batch, script
   each finding's check and run them all. Regrade only when the self-checks pass and you expect
   85 or more.
5. **Confirm with a fresh reviewer** on the new SHA: recheck the findings and the change since
   the first round. Record each round in the report.
6. Stop at 85 with no blocker, after at most one confirming round. Report what is left and why.

## Handoff

Lead with the scores and pass or fail, then blockers, then the report link. In fix mode, add the
rounds, the commits and the lines added and deleted.
