---
name: dx-audit
description: >
  Grade Derive's developer and agent experience out of 100 by doing the work an adopter does,
  timed, from the docs alone: self-host it (Node and SQLite, Docker compose, Postgres), publish a
  first artifact, connect an agent client over MCP, drive the publish, comment and revise loop
  from one sentence, and extend it (a store method on every store, a route behind the gate).
  Also grades the MCP tools, the CLI, errors, types, docs, llms.txt and packages against
  better-auth, Hono, Drizzle, the Workers SDK, the GitHub and Stripe CLIs and the reference MCP
  servers. Use for "dx audit", "how easy is it to self-host", "can an agent use this", or as one
  reviewer of full-audit.
metadata:
  argument-hint: "[diff [base] | pr <n> | branch <name> | codebase]"
---

# Developer and agent experience audit

As one reviewer of `full-audit`, follow its brief and report to `.audit/dx.md`. Standalone, fill
in the brief's target block yourself.

Someone outside the team wants Derive on their own box, or wants their agent to publish to it.
The audit plays both: a fresh clone, only the docs, a stopwatch. Grade only.

Read first: [the bar](../full-audit/references/bar.md) (the dx rubric) and
[the brief](../full-audit/references/brief.md). Your name is `dx`.

## Steps

1. **Start fresh.** Clone the checkout's commit into `.audit/dx/clone/` and follow `README.md`
   and `apps/docs/content/self-hosting` from the first line. Note every step that is missing,
   wrong or needs the source.
2. **Run the timed tasks** in [tasks.md](references/tasks.md), using only the README, the docs,
   `llms.txt`, the skills and the MCP tool descriptions. Start a clock per task; stop it at the
   first correct result. Each time you had to open source code is a docs deduction.
3. **Run the agent jobs** in [tasks.md](references/tasks.md#agent-jobs): one fresh mid-tier
   subagent per job, given only the sentence, a token for a local server, the server URL and the
   `derive` skill. Write the held-out job yourself, new this round. Keep each transcript in
   `.audit/dx/agents/`. Run them one at a time.
4. **Wrong input.** Run the wrong-input table in tasks.md and record, per case: a typed refusal
   that names the fix, a raw crash, or a silently wrong result.
5. **Count the blast radius.** For each extension task, list the files you changed. A store
   method that needs more than its port, its two drivers and a test is a deduction.
6. **Leave tests out.** The repo's own tests never move the dx score; that is eng's call.
7. **Score** with the dx rubric and write `.audit/dx.md` as the brief says, with a timing table
   (task, minutes, files changed, source files opened, result) and an agent-job table (job,
   model, finished alone, questions, tool errors, requests outside Derive, result).

## Done

Report the score, blockers, every finding one line each, and the report path. Do not edit
tracked files, publish anything, or delete anything outside `.audit/dx/`. Stop every server you
started.
