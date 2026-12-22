---
name: perf-benchmark
description: "Score Derive's performance out of 100 from measurements, never from reading alone: the artifact page at a small, large and very large bundle (time to first byte, first paint, interactive), the library, search and inbox at realistic and 10x workspace sizes, publish, revise and comment latency over HTTP and MCP, queries per request and EXPLAIN on hot queries on SQLite, D1 and Postgres, and gzipped bundle and Worker startup. Held to Linear and Notion for the app, Vercel for build and preview pipelines and Cloudflare's guidance for Workers. Use for \"perf benchmark\", \"is this fast\", \"what does a big bundle cost\", or as one reviewer of benchmarks."
metadata:
  argument-hint: "[diff [base] | pr <n> | branch <name> | codebase]"
---

# Derive performance benchmark

Leave security checks and scoring to the separate [Security Audit](../security-audit/SKILL.md).

Every number in the report is measured by a script in `.audit/perf/`. A suspicion from reading
code is a lead until a benchmark, a profile or an EXPLAIN shows its cost. Score only. As one
reviewer of `benchmarks`, follow its brief and report to `.audit/perf.md`.

Read first: [the bar](../benchmarks/references/bar.md) (the perf rubric) and
[the brief](../benchmarks/references/brief.md). Your name is `perf`. Recipes are in
[bench.md](references/bench.md).

## Steps

1. **Map the hot paths** in scope: per request, per artifact view, per publish, per list page,
   per query and per Worker start.
2. **The artifact page.** On a local server with a scratch database (the `verify` skill), publish
   a small, a large and a very large bundle (sizes in bench.md) and load each in a real browser:
   time to first byte, first contentful paint, interactive, and the preview pipeline's time to a
   rendered thumbnail. Median and p95 of at least 10 loads.
3. **The app.** Seed a workspace at realistic and 10x sizes and time the library, search and the
   inbox: first paint, time to data, scroll.
4. **The write path.** Publish, revise with a base version, and comment, over HTTP and over MCP:
   median and p95 of 30 calls each.
5. **Server and SQL.** Count queries per request on the hot routes (a count that grows with rows
   is N+1). `EXPLAIN` the hot queries on SQLite and, when Docker is available, on Postgres
   (`pnpm test:pg` starts one). Payload bytes per list page.
6. **Bundle and startup.** `pnpm lint:bundle` and gzipped size per entry; Worker startup CPU from
   `wrangler deploy --dry-run` output or the Worker's own timing logs.
7. **Prove each fix you propose** on a copy in `.audit/perf/patched/`, rerunning the same case.
8. **Score** with the perf rubric and write the report: a table per area (case, size, median,
   p95, runs, script).

## Done

Report the score, blockers, every finding one line each, and the report path. Stop any server you
started.
