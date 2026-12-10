# Claim ledger

One row per testable sentence. The ledger is the report's spine: a regrade reruns every probe.

```markdown
| # | Claim (quoted) | Source | Probe | Input that tries to break it | Result | Evidence |
| --- | --- | --- | --- | --- | --- | --- |
| C1 | "A revision on an old version is refused." | PR body | `node .audit/spec/c01-stale.mjs` | two agents revise from version 3; the second sends base_version 3 after the first made 4 | PASS | `.audit/spec/c01.json` |
| C2 | "Link holders can only view." | Docs: sharing | `node .audit/spec/c02-link.mjs` | signed-out holder of a commenter link posts a comment | FAIL: 201 | `.audit/spec/c02.json` |
```

## Each FAIL, below the ledger

```markdown
### C2 · FAIL · <severity: leak or lost data | misleads | edge>

A signed-out holder of a commenter link posted a comment (201).

Repro: `node .audit/spec/c02-link.mjs` prints the request and the response.

Fix: clamp anonymous link holders to viewer in the gate; add the case to the file that owns
sharing.
```

## Probe shape

A probe exits non-zero when the claim fails, so a regrade can run them all in one loop and read
the exit codes.
