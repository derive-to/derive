---
name: simplicity-benchmark
description: "Score Derive's simplicity out of 100: can one call be followed end to end and changed in one place, is there one way to do each thing across HTTP, MCP and the CLI, is anything built that nothing uses yet, does a change extend an existing concept before adding one, and how much must an adopter or an agent learn for the common job. Never a line, file or import count. Held to better-auth, Hono and Drizzle on their code. Use for \"simplicity benchmark\", \"is this over-built\", \"KISS review\", on a diff, a PR, the codebase or a design on a Derive page, or as one reviewer of benchmarks."
metadata:
  argument-hint: "[diff [base] | pr <n> | branch <name> | codebase | design <derive id>]"
---

# Derive simplicity benchmark

Leave security checks and scoring to the separate [Security Audit](../security-audit/SKILL.md).

Simple means followable. Score only. As one reviewer of `benchmarks`, follow its brief and report
to `.audit/simplicity.md`.

Read first: [the bar](../benchmarks/references/bar.md) (the simplicity rubric) and
[the brief](../benchmarks/references/brief.md). Your name is `simplicity`.

## Steps

1. **Follow three calls** the scope touches: a publish, a read with its comments, and a sharing
   change. For each, start at the MCP tool or CLI command and follow it through the API route,
   the gate and the store method, and back. Write the path down: each hop as `file:line`, each
   file opened, and every place the same rule is decided again.
2. **One way.** For each action in scope, list every way in (route, tool, command, screen) and
   every definition behind it. Two definitions of one action, or two owners of one rule, is a
   finding. Find them by doing the action each way, not by grepping for names.
3. **Nothing extra.** List the tables, columns, options, flags, env vars and docs the scope adds
   or keeps. For each, name what uses it today. Unused, or used only by a later stage, is a
   finding with what covers the need instead.
4. **Extends before it adds.** Count the new concepts (a noun a user or adopter must learn, a
   new top-level shape, a new kind of table). For each, say which existing one it could have
   been: an artifact, a version, a collection, a comment, a role, a template or a skill.
5. **Small surface.** Do the common job (publish a page and share it) from the docs and count the
   calls, the ids carried between them and the choices with no default.
6. **Score** with the simplicity rubric and write the report with the three paths in full.

For a design (a Derive page, not code), run the same steps on what it proposes: follow each
proposed call on paper through the code it would touch, and judge every new concept by what it
replaces.

## Never

- A finding that cites a line count, a file size or an import count, or asks to split or move
  code for its size.
- A finding that cuts scope the user agreed. Say how to build the same thing more simply.

## Done

Report the score, blockers, every finding one line each, and the report path.
