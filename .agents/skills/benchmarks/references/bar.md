# The bar

Score product behavior using authorized examples. Exclude security controls and security claims from every area.

Every Derive benchmark scores against this page. It pins the comparables for each area so a score
means the same thing in every round, whoever runs it: **95 means as good as the best of the
named products at that thing**. Not their average, and not the one we like best: for each point
in a rubric, find which comparable does it best and hold the work to that.

Changing this page re-anchors every score. Do it only in a PR of its own that says why, and say
so in the next benchmark report so the trend shows the step.

## Calibration

- **Score against these names only.** A reviewer may cite another product as an example of a
  fix, but may not raise or lower the bar with it.
- **A score moves only when the work moves.** Between two rounds, every point gained or lost
  cites the commit or file that changed it.
- **Per-point best, not per-product best.** Linear may be best at keyboard flow and Figma at
  comments on a canvas; the bar for each point is whichever is best at it.
- **Nothing planned is credited.** A known gap in a README, a TODO or a follow-up PR scores as
  absent.
- **Measured over remembered.** Where a comparable's behaviour matters to a deduction, check it
  now (its docs, its source, its public demo) and say what was checked. Never pay to check.
- **Blockers are listed apart.** A blocker does not change the arithmetic of a score; it fails
  the benchmark on its own.
- **Bands** (all areas): 95+ best in class, 90 to 94 pass, 80 to 89 good with named gaps,
  70 to 79 works with real problems a user meets, below 70 not ready to ship.

## Comparables

Products people love to use and the best open-source projects. The bar is how good software
feels and is built, never what a rival in our own space ships.

### Product UX

The artifact page (reading, versions, comments, review), the library and search, sharing and
access, workspaces and members, agents and their runs, settings.

| Product | Best at |
| --- | --- |
| Linear | Speed and calm: keyboard first, a command menu for everything, instant optimistic updates, quiet density |
| Notion | Pages a non-engineer shares: permissions that read plainly, inline comments, a sidebar that scales |
| Figma | Comments anchored to a place on the work, threads, resolve and reopen, who is here now |
| Google Docs | Sharing: general access, invite by email, roles named in plain words, request access |
| GitHub | Review: a diff between versions, review requests, a review state everyone can read |
| Vercel | Long-running work made legible: a deploy per version with a preview URL, status per step, logs, a clear failure and a retry |
| Raycast | Command-first flows, fast search, extensions that look and behave alike |

### Engineering, developer and agent experience

The API, the MCP server, the CLI, self-hosting, the stores and the code itself.

| Project | Best at |
| --- | --- |
| better-auth | One config file, plugins, errors that say what to do |
| Hono | Small, typed, runs on Workers and Node, middleware you compose |
| Drizzle | The schema as TypeScript, typed queries, one schema on several databases |
| Cloudflare Workers SDK | One codebase on Workers with D1, R2 and Durable Objects, a local dev loop that matches the edge |
| GitHub CLI and Stripe CLI | A CLI an agent can drive: one command per action, JSON out, errors that name the next command |
| Model Context Protocol servers (the reference servers) | Tools with tight schemas, descriptions that say when to use them, errors an agent can act on |
| shadcn/ui | Own the code: primitives copied in, themed with CSS variables, one look |

The eng review judges the code of these projects (tests, types, module shape, release
discipline), plus the eng-benchmark rubric (`.agents/skills/eng-benchmark/references/rubric.md`), which
holds this repo's own rules.

### Which set each review uses

| Review | Comparables |
| --- | --- |
| eng | Engineering, developer and agent experience, on their code |
| dx | Engineering, developer and agent experience |
| simplicity | Engineering, developer and agent experience, on their code |
| ux | Product UX |
| perf | Linear and Notion for the app; Vercel for build and preview pipelines; Cloudflare's own Workers guidance for startup and CPU |
| spec | None: 95 means every claim survives hostile valid input |

## Rubrics

Each review scores its weighted areas, then sums them. Start each area at its maximum and take
off only what you can prove (file:line, repro, fix). An area with no evidence line scores at
most 80% of its maximum.

### Engineering (eng)

The eng-benchmark rubric: Checked 25, Untangled 20, Safe by construction 25, Standard and lean 10,
Legible contract 20.

- **95**: every key rule pinned by a test or guardrail through the surface a user or agent uses,
  one owner per rule, no blocker, the gate green on every store, and the code reads like the best
  of the comparables' cores.
- **85**: gate green, key rules checked, a few duplicated helpers or loose casts with a named fix.
- **70**: a key rule unchecked, a second copy of a rule, or a flaky test.

### Developer and agent experience (dx)

| Area | Weight |
| --- | --- |
| Agent jobs: a mid-tier agent finishes publish, revise from a comment, answer comments, share, find and resume from one sentence (5 each) | 30 |
| Agent surface: the MCP tools and skills, `llms.txt`, tool and command descriptions, the same action over MCP, CLI and HTTP, refusals that name the next step, reads that fit a context | 15 |
| Self-host from the README (Node and SQLite, Docker compose, Postgres), first publish | 15 |
| Extend it: a `MetaStore` method on every store, a new format, a new route behind the gate, from the docs | 15 |
| Types and errors (typed, one error shape, say what to do, never a raw crash) | 10 |
| Docs: one page per task, every example runs | 10 |
| Install, packages and releases (names, versions, the plugin and the skills) | 5 |

Tests are never part of the dx score; test quality belongs to eng.

- **95**: a mid-tier agent finishes every agent job twice running with nothing outside Derive;
  a developer self-hosts in under 10 minutes and adds a store method on every store from the
  docs alone, with the parity checks telling them exactly what is missing.
- **85**: every built agent job passes, one with a named trip; every developer task works from the
  docs, one or two need a detour into the source.
- **70**: an agent finishes only on a stronger model or by going around the API; self-hosting
  needs the source.

### Simplicity (simplicity)

Simple means followable: a person or an agent can follow one call end to end and change it in
one place. Never a count of lines, files or imports; a finding that asks to split or move code
for its size is wrong.

| Area | Weight |
| --- | --- |
| Followable: follow three calls (a publish, a read with comments, a sharing change) from MCP or the CLI to the store and back; hops, files opened, places one rule is restated | 35 |
| One way: one definition per route, tool and command; one owner per rule; no second path that does the same thing | 20 |
| Nothing extra: every table, option, flag, env var and doc is used by what is built now | 20 |
| Extends before it adds: a new concept is shown not to fit an existing one (an artifact, a version, a collection, a role, a skill) | 15 |
| Small surface: what an adopter or an agent must learn for the common job; defaults that are right | 10 |

- **95**: each of the three calls is followed in a few hops with no rule met twice, nothing in
  scope is unused, and the common job is one call with defaults.
- **85**: the calls follow cleanly; a duplicated helper or an unused option with a named fix.
- **70**: a rule lives in two places that can disagree, or a layer that exists only for later.

### UX (ux)

| Area | Weight |
| --- | --- |
| Reading and reviewing (the artifact renders as published, versions and their diff, comments anchored and threaded, review state) | 25 |
| Sharing and access (who can see it, in words; invites, link roles, request access; a refusal that says why) | 20 |
| States (empty, rendering, failed render, stale version, offline, no access, deleted, a big bundle) | 15 |
| Speed felt (instant navigation, optimistic writes, no layout shift) | 10 |
| Colour and accessibility (WCAG computed for text and controls, both themes, keyboard, screen-reader tree) | 10 |
| Responsive (375 px, long titles, RTL and CJK, nothing scrolls sideways) | 5 |
| First use (the timed tasks, done without help) | 15 |

- **95**: a reader always knows what they are looking at, which version, who can see it and what
  is waiting on them; the keyboard reaches everything; hostile content never breaks the page.
- **85**: the main flows are best in class; a few edge states read poorly but never lie.
- **70**: a reader cannot tell who can see an artifact, or a comment lands on the wrong version.

### Performance (perf)

| Area | Weight |
| --- | --- |
| The artifact page: time to first byte, first paint and interactive, at a small, a large and a very large bundle | 25 |
| The app: library, search and inbox at realistic and 10x workspace sizes | 20 |
| The write path: publish, revise and comment latency over HTTP and MCP, median and p95 | 20 |
| Server and SQL: queries per request, N+1, EXPLAIN on hot queries, on SQLite, D1 and Postgres | 20 |
| Bundle and startup: gz per entry, Worker startup CPU | 15 |

- **95**: a large artifact opens as fast as a static page, the library at 10x feels like Linear,
  no query count grows with rows, and Worker startup stays inside Cloudflare's guidance.
- **85**: realistic sizes are fast; 10x degrades linearly with a known cap.
- **70**: a realistic page is visibly slow, or a hot path makes a query per row.

### Build against spec (spec)

> # SPEC Scores WHAT IS BUILT, NOT WHAT IS LEFT TO BUILD.
> # A SPEC FEATURE THAT ISN'T BUILT YET COSTS ZERO POINTS.
> # ONE ROOT CAUSE IS ONE DEDUCTION.

Severity-weighted over the claims about what is built. Start at 100. Per built claim that fails
on hostile valid input: lost data costs 8 to 12; a claim that misleads a reader 4 to 8; a claim that holds except at an edge
the spec does not exclude 2 to 4. A failure found by more than one probe counts once.

- **95**: every claim holds on every hostile valid input tried, and the probes are the hard ones.
- **85**: the claims hold except at a few edges, none of them lost data.
- **70**: a claim fails on ordinary data.
