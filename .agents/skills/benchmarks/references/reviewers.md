# Benchmark reviewers

For a benchmark, prefer two independent reviewers from different model families. Give each the
same pinned checkout, the full requested scope, the brief and the bar. Use at most one reviewer
per model at a time, and honour a model or scope the user names.

- Start each reviewer with your harness's subagent tool, or as a separate agent session in the
  pinned checkout. Give it absolute paths to the checkout, the brief, its scratch directory and
  its report. Those paths win over defaults in the checklists.
- The prompt is short: "You are the independent `<area>` reviewer for Derive. Work in
  `<checkout>`. Read `.audit/BRIEF.md` and follow it exactly. Then read and follow
  `.agents/skills/<skill>/SKILL.md`. Your name is `<area>`. Score only." Do not pass your own
  view of the code, earlier scores or another reviewer's findings: an agent handed a hypothesis
  returns it confirmed.
- Reviewers score independently and return evidence and findings, without starting more
  reviewers, applying fixes or publishing. Allow about 15 minutes each.
- If a reviewer fails or does not cover the scope, try another model. If only one completes,
  continue and say which model, what it covered and why the other is missing.

The orchestrator verifies and deduplicates the findings before the final score, and records which
reviewers completed the review. Keep the skill's fix and confirmation limits.
