---
name: ux-audit
description: >
  Grade Derive's UX out of 100 from real screens in a real browser: the artifact page (reading,
  versions, comments, review), the library and search, sharing and access, workspaces and
  members, agents and their runs, and settings; light and dark, desktop and 375 px, hostile
  content, keyboard, the screen-reader tree, computed WCAG contrast, every state (rendering,
  failed, stale, no access, deleted), access as each role and as a signed-out link holder, one
  component kit, and every spec claim checked on screen. Held to Linear, Notion, Figma, Google
  Docs, GitHub, Vercel and Raycast. Use for "ux audit", "grade the UX", "check it on screen", or as
  one reviewer of full-audit.
metadata:
  argument-hint: "[diff [base] | pr <n> | branch <name> | codebase] [--spec <ref>]"
---

# UX audit

What a reader, a reviewer and a workspace admin actually see, rendered in a real browser, on
content chosen to break it. Grade only. As one reviewer of `full-audit`, follow its brief and
report to `.audit/ux.md`.

Read first: [the bar](../full-audit/references/bar.md) (the ux rubric),
[the brief](../full-audit/references/brief.md), the `derive-polish` skill (the build bar for
screens) and `docs/design-system.md` (tokens, type, focus, motion, voice). Your name is `ux`.

## Browser and app

Run the API and the web app locally from the checkout against a scratch database (the `verify`
skill; `pnpm dev:all` for both), seed the cases in [cases.md](references/cases.md), and drive it
with your harness's browser tool. Screenshots go to `.audit/ux/shots/` with names that say the
screen, theme, size and case (`artifact-dark-375-rtl-title.png`). Stop every server you start.

## Checks

1. **Reading and reviewing.** The artifact renders as published, inside its sandbox. The version
   in view is always named; moving between versions and seeing what changed is one step. A
   comment is anchored where it was made and says which version it belongs to; a review request
   says who is waiting on whom.
2. **Sharing and access.** Who can see this artifact reads in words (Google Docs and Notion are the
   bar): private, the workspace, anyone with the link, and each person's role. Inviting, changing
   a link role and requesting access each take one step. A control a role cannot use stays visible
   and says why and who can grant it; a silent disable or an action that fails only after the
   click is a deduction. A role that can do more than it should is a blocker.
3. **States.** Empty library, a render still running, a failed render, a stale version open
   while a new one lands, offline, no access, deleted, a very large bundle, a broken asset: each
   is clear at a glance, with a few words only where the look cannot say it (why it failed, what to do).
   **Prefer visual over text.** A UI should explain itself through layout, shape, color, icons,
   motion and familiar controls. Text that repeats what the look already says usually goes, such
   as "Removed because…" beside a struck line, a sentence under a control, or a banner that
   narrates a click. This is a judgment call, not a ban. Keep text where a person would choose
   wrong or get stuck without it. Do not ask for more text when a look, a control or a hover can
   do the job. Accessible names stay.
4. **Speed felt.** Navigation is instant, writes are optimistic with an honest rollback, nothing
   shifts as it loads.
5. **Colour.** Compute contrast for every token pair drawn, both themes, with
   [contrast.py](references/contrast.py): text 4.5:1, marks and focus rings 3:1. State never by
   colour alone.
6. **Keyboard and screen reader.** Everything is reachable by keyboard with a visible focus ring;
   the command menu reaches every action; the accessibility tree names controls and states, with a
   live region for progress.
7. **Responsive.** At 375 px: read an artifact, read and add a comment, share it; long titles,
   RTL and CJK.
8. **One component kit.** Buttons, inputs, menus, dialogs and tabs look and behave the same on
   every screen (sizes, focus, keyboard, states). A screen that drifts from the kit is a
   deduction, with screenshots side by side.
9. **Timed tasks.** Do the tasks in [tasks.md](references/tasks.md) as a first-time user and
   record seconds, hesitations and done; they score the "first use" area.
10. **Many kinds of work.** Open a page, a deck, a paper and a bundle. Titles, icons, previews,
    empty states and actions read right for each; a screen that only makes sense for one format
    is a deduction.
11. **Spec claims on screen.** Each claim from the spec points to the screenshot that shows it
    holds or fails.
12. **Score** with the ux rubric and write the report: every finding with its screenshot path,
    file:line and fix; the claims that hold on screen.

## Done

Report the score, blockers, every finding one line each, and the report path. Stop any server you
started.
