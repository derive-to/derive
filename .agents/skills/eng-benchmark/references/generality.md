# Generality review

Derive is an open publishing layer for agent output: any agent client should be able to publish
any kind of work (a page, a deck, a paper, a dashboard, a bundle), read the review back and
revise, on any host (derive.to, Workers, a Node box with SQLite or Postgres). A feature that fits
only the format, client, host or task it came from is a cost every adopter pays.

Run this review on every benchmark over what the scope adds or changes.

## Questions

1. **A format or a special case?** Behaviour that branches on one artifact format (HTML, deck,
   LaTeX, markdown, bundle) where the format layer should decide it.
2. **Any client?** A feature that works from the web app but not over MCP, the CLI or plain HTTP,
   or one that assumes a particular agent product.
3. **Any host?** Code that works on derive.to but not on a self-hosted Node server, or on Node
   but not on Workers; a setting read in code but missing from `.env.example`.
4. **Any store?** SQL that only one database accepts outside its driver, or a store behaviour the
   Postgres run does not check.
5. **One shape per concept?** A second way to say "who can see this" or "which version", a new
   top-level field per format.
6. **Whose knowledge is this?** One team's workflow, one template's wording or one use case's
   rules built into the API or a shared screen, instead of a template, a skill or the artifact's
   own content.
7. **Declared but not honoured?** A role, link setting, expiry or limit that the API accepts and
   nothing enforces.
8. **Composition over addition?** Before a new top-level concept, check whether it is an
   artifact, a version, a collection, a comment, a role or a skill.
9. **Whose AI?** Derive works with any agent. A vendor's SDK, model id or key name in product
   code, or a screen that names one agent product as the only way in, is a finding. Setup is the
   standard MCP config any client reads.
10. **Built to one page?** A spec or plan describes one task; it is an input, never part of the
    code. Its terms, titles or sample content in the API, the store or a shared screen (outside
    tests, fixtures and docs examples) is a **blocker**.

## Many tasks, traced

Pick three tasks unlike each other and unlike the one the scope was built for (for example: a
weekly report a team comments on, a slide deck a stranger opens from a link, a paper with
figures revised by an agent) and trace each through what the scope changed: publish, render,
share, comment, revise, export, agent. Write down what each would need. Content, a template or a
skill is fine; a change to the API, the store or a shared screen is a finding, sized by how many
tasks it blocks.

## How it counts

- A finding the scope adds is a deduction in Untangled (shape, ownership) or Legible contract (a
  setting nothing honours). Fix it, or say in the PR why it stays.
- Every report has a **Generality** line: what was reviewed, the three tasks traced and what each
  would need, and any hit on question 10.
