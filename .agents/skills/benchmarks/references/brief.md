# Reviewer brief

Score only the selected benchmarks. Leave security controls and security findings to the separate Security Audit.

Every benchmark reviewer follows this. `benchmarks` copies it to `.audit/BRIEF.md` with the target
block filled in; a single-skill run fills the block itself. Repo rules in `AGENTS.md`,
`CLAUDE.md` and `CONTRIBUTING.md` win over anything here.

> # Score the behavior that the build delivers.
> # NOTHING LOSES POINTS FOR A SPEC FEATURE THAT ISN'T BUILT YET.

## Target block

```text
Target:   <scope: diff vs origin/main | PR <n> | branch <name> | codebase>
Commit:   <full SHA scored>
Checkout: <absolute path> (deps installed)
Diff:     git diff <base>...<sha>  (<files> files, +<added> -<deleted>)
Spec:     <Derive artifact ids, PR body saved at .audit/pr.md, docs pages>
Areas:    eng, dx, ux, perf, simplicity, spec (keep only the selected areas)
Mode:     score only | fix round <n>
Bar:      <absolute path to the source rubric and its blob SHA>
```

## Speed

- **Move fast and don't be overzealous.** About 15 minutes and 40 tool calls.
- **Real findings only:** list every real defect a user, an agent or an engineer would hit, one
  line each, plus blockers. No hostile-data matrices, theme or 375 px sweeps, or re-measuring
  unless you are proving a blocker. Source-only findings are fine.
- Write the report once. Stop as soon as the score is clear.

## Rules

- **Score only**, unless the mode says fix and you are the fixer. Reviewers never edit tracked
  files, commit, push, or write to GitHub or a Derive instance. The orchestrator owns every write.
- **No paid calls and no real accounts.** Use a local server on a scratch database (the `verify`
  skill), recorded responses and free public pages. Never sign in as anyone or post on anyone's
  behalf.
- **Scratch goes in `.audit/<your-name>/`** and the report in `.audit/<your-name>.md`.
- **Scoped tests only**: `pnpm --filter <package> test` for the packages in scope.
- **One GitHub read**, made by the orchestrator: the PR body is in `.audit/pr.md`. Never call
  `gh` yourself and never poll anything.
- **A real browser for screens**, driven by your harness's browser tool. Close every tab you
  open and stop every server you start.
- **Make the important things fail by running them**, within the time box. Hostile valid input
  for Derive: a 20 MB bundle, an artifact whose HTML tries to read the app's cookies or navigate
  the top frame, a title of 300 characters, RTL and CJK text, a version published while a reader
  has the old one open, two agents revising one artifact at once, a comment on a version that has
  since changed, a share link opened signed out, a member removed mid-session, a revoked token,
  the same request on SQLite, D1 and Postgres.
- **Every deduction** has file:line, a repro (the command or script path, or a screenshot path),
  what is wrong, and the fix. A deduction you cannot reproduce is a lead.
- **Score out of 100 against [the bar](bar.md)** for your area: name the comparables, use the
  weights, and say what 95 would need. Nothing planned is credited. List blockers apart.
- **Credit what works**, briefly, with the evidence. A rescore reads it to know what not to break.
- **Stays generic.** Derive serves many kinds of work, not the one a change was built for. Flag
  what fits only one: a branch on one artifact format, copy or a screen written for one use case,
  a doc that walks one task. End your findings with a one-line **Generality** note, even when
  there is nothing to flag (see `.agents/skills/eng-benchmark/references/generality.md`).
- **Public repo.** Nothing in a finding meant for a commit or PR names a customer, a person or an
  internal URL.

## Report

`.audit/<your-name>.md`, in this order:

1. Name the scope, commit, selected areas and scratch directory. Repeat steps 2 to 6 for each selected area.
2. `## Score: <n> / 100` with the comparables named, and the area table (area, weight, score, why).
3. `## Blockers`, numbered, each with file:line, repro, fix.
4. `## Findings`, numbered, grouped, each with file:line, repro, fix.
5. What works and is credited.
6. `## Evidence`: scripts, logs, screenshots and measurements, as absolute paths.
7. Include one JSON object per selected area. Each object follows this example.
   ```json
   { "review": "eng", "commit": "<sha>", "score": 86, "blockers": 0,
     "areas": { "Checked": 22 }, "top": ["apps/api/src/routes/x.ts:120 reads another workspace's row"] }
   ```

Then reply with: score, blockers, every finding one line each, and the report path. Nothing else.
