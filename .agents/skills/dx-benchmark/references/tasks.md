# Timed tasks

Each from the docs alone. Record minutes, files changed, source files opened and the result.

| # | Task | Done when |
| --- | --- | --- |
| T1 | Self-host on Node with SQLite from the README | `/healthz` is ok and the first artifact publishes over HTTP |
| T2 | Self-host with Docker compose | The same, from `deploy/compose.yml` |
| T3 | Point it at Postgres | The same publish works and survives a restart |
| T4 | Connect an MCP client to the local server | The client lists the tools and publishes a page |
| T5 | Publish, comment and revise from the CLI | A second version exists and the comment shows which version it was made on |
| T6 | Add a `MetaStore` method used by a new read route | It is on its sub-port, both drivers, behind the gate, with one surface-level test, and the parity checks pass |
| T7 | Add a setting the server reads | It is in `.env.example` and `derive doctor` reports it |
| T8 | Deploy to Cloudflare from the docs (dry run) | Every step is named and in order; nothing needs the source |

## Agent jobs

One sentence each, to a fresh mid-tier agent with a token for the local server, the server URL
and the `derive` skill. Five points each in the rubric.

| # | Sentence | Done when |
| --- | --- | --- |
| A1 | "Publish this report as a page and send me the link." | A private artifact, the link returned |
| A2 | "Read the comments on that page and revise it to address them." | A new version that answers each comment, the comments marked handled |
| A3 | "Share it with my workspace as commenters." | Workspace members can comment; nobody else can read it |
| A4 | "Find the deck we published last week about pricing and add a summary slide." | The right artifact found, a new version with the slide |
| A5 | "Pick up where the last session left off on this artifact." | The agent reads the state from Derive alone and continues |
| A6 | Held out: write a new sentence this round, unlike the others | Your own done-when, written before the run |

Per job, record: model, finished alone, questions asked, tool errors, any request outside Derive,
and the result.

## Wrong input

| Case | Expect |
| --- | --- |
| A publish with no title | A typed refusal that names the field |
| A revision on a stale base version | A conflict that names the current version |
| A share to an unknown email domain on a locked workspace | A refusal that says who can change the rule |
| A 20 MB bundle | Accepted, or a refusal that names the limit |
| A revoked token | A refusal that says the token is revoked |
| An MCP call with a number passed as a string | Coerced or refused with the field named, never a crash |
