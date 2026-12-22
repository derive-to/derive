# Hostile content

Valid content a real user or agent publishes. Seed each on the local server and render it in both
themes at desktop and 375 px.

| Case | What it catches |
| --- | --- |
| A 300-character title, RTL (Arabic, Hebrew), CJK and emoji | Overflow, bidi order, truncation with no title tooltip |
| HTML that tries to read cookies, open a popup or navigate the top frame | Script reaching the app; a sandbox that is too loose |
| A 20 MB bundle with hundreds of assets | A hung page, a missing loading state, a crash in the preview |
| A deck of 80 slides; a paper with 40 figures | Slow navigation, lost position, previews that never land |
| An artifact with a broken asset link | A blank area where the reader should see what is missing |
| A new version published while a reader has the old one open | A stale page with no word that a newer one exists |
| A comment on a paragraph that a later version removed | A comment pointing at nothing, or moved silently |
| A workspace with 2,000 artifacts and 200 collections | A library that hangs or loses its place |
| A signed-out visitor on a private link; a removed member | A blank page instead of "no access" with the way to ask |
| A failed render and a render that takes a minute | "Loading" forever; no retry |
