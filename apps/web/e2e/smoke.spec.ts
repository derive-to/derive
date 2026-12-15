import type { Page } from "@playwright/test"
import {
  activateThread,
  addComment,
  expect,
  openArtifact,
  publishArtifact,
  signUp,
  test,
  uniqueEmail,
} from "./fixtures"

/**
 * The whole product's smoke suite, one file: a fast, broad pass over the core
 * loop (auth, publish/comment/resolve, share, settings/theme). Each test is
 * independent — a fresh `owner`/`secondUser` via the fixtures, per the
 * project's isolation model — so the file still runs fully parallel. This is
 * the post-merge gate; anything deeper belongs in its own focused test file,
 * not back in a tiered smoke/deep split.
 */

test("sign up creates an account and sign out returns to login", async ({ page }) => {
  await signUp(page)
  await expect(page).not.toHaveURL(/\/login/)
  await expect(page.getByTestId("user-menu-trigger")).toBeVisible()

  await page.getByTestId("user-menu-trigger").click()
  await page.getByTestId("menu-signout").click()
  await expect(page).toHaveURL(/\/login/)
})

test("publish, comment, resolve, and find it in the library", async ({ owner }) => {
  const shortId = await publishArtifact(owner, "smoke.md", "# Smoke\n\nbody text")
  await openArtifact(owner, shortId)

  await addComment(owner, "Looks good, shipping.")
  await activateThread(owner, "Looks good, shipping.")
  await owner.getByTestId("comment-resolve").click()
  // A settled thread folds to one line in the activity stream.
  await expect(owner.getByTestId(/^resolved-thread-/)).toBeVisible()

  // Re-fetch the library home so it picks up the freshly published artifact.
  await owner.goto("/")
  await expect(owner.getByTestId(`artifact-card-open-${shortId}`)).toBeVisible()
})

test("right-click an image to comment, then reload its durable anchor", async ({
  owner,
  secondUser,
}) => {
  const shortId = await publishArtifact(
    owner,
    "image-comments.html",
    `<body style="padding:40px;min-height:1800px">
      <h1 data-testid="image-heading">Image review</h1>
      <a href="https://example.com"><picture><img data-testid="review-image" id="landscape"
        alt="Landscape study" width="320" height="180"
        src="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='320' height='180'%3E%3Crect width='320' height='180' fill='teal'/%3E%3C/svg%3E"></picture></a>
    </body>`,
    "text/html",
  )
  await openArtifact(owner, shortId)
  const frame = owner.frameLocator("iframe[title]:not([aria-hidden])")
  const image = frame.getByTestId("review-image")
  const menu = owner.getByTestId("image-comment-menu")
  await image.hover()
  await expect(menu).toHaveCount(0)
  await expect(owner.getByTestId("selection-menu")).toHaveCount(0)

  await image.click({ button: "right" })
  await expect(menu).toBeVisible()
  await image.click({ button: "right", position: { x: 20, y: 20 } })
  await expect(menu).toBeVisible()
  await owner.keyboard.press("Escape")
  await expect(menu).toHaveCount(0)

  // Browser image actions remain available, and non-images keep their native menu.
  const prevented = (target: typeof image, shiftKey = false) =>
    target.evaluate((el, shift) => {
      const event = new MouseEvent("contextmenu", {
        bubbles: true,
        cancelable: true,
        shiftKey: shift,
      })
      el.dispatchEvent(event)
      return event.defaultPrevented
    }, shiftKey)
  expect(await prevented(image, true)).toBe(false)
  expect(await prevented(frame.getByTestId("image-heading"))).toBe(false)

  await image.click({ button: "right" })
  await expect(menu).toBeVisible()
  await frame.getByTestId("image-heading").click()
  await expect(menu).toHaveCount(0)

  await image.click({ button: "right" })
  await expect(menu).toBeVisible()
  await image.evaluate(() => window.scrollBy(0, 50))
  await expect(menu).toHaveCount(0)

  await image.click({ button: "right" })
  await expect(menu).toBeVisible()
  await expect(menu).toHaveCSS("opacity", "1")
  await owner.screenshot({ path: test.info().outputPath("image-context-menu.png") })
  await owner.getByTestId("comment-on-image").click()
  await owner.getByTestId("composer-input").fill("Brighten this landscape.")
  await owner.getByTestId("composer-submit").click()
  await expect(owner.getByText("Brighten this landscape.")).toBeVisible()
  const response = await owner.request.get(`/v1/artifacts/${shortId}/comments`)
  const { comments } = (await response.json()) as { comments: { anchor: string }[] }
  expect(comments).toHaveLength(1)
  expect(JSON.parse(comments[0]?.anchor ?? "null")).toMatchObject({
    type: "ElementSelector",
    tag: "img",
    id: "landscape",
    snapshot: { alt: "Landscape study" },
  })
  // Reload immediately: the persisted query cache can still contain the empty
  // pre-comment list, so reopening must reconcile against the saved thread.
  await owner.reload()
  await expect(owner.getByText("Brighten this landscape.")).toBeVisible()
  await expect(frame.locator(".derive-el-badge")).toBeVisible()

  await owner.getByTestId("artifact-inline-edit").click()
  await expect(owner.getByTestId("inline-edit-bar")).toBeVisible()
  expect(await prevented(image)).toBe(false)

  // A viewer's right-click must not be swallowed by an unavailable comment action.
  await secondUser.page.goto(`/artifacts/${shortId}`)
  const guestImage = secondUser.page
    .frameLocator("iframe[title]:not([aria-hidden])")
    .getByTestId("review-image")
  await expect(guestImage).toBeVisible()
  expect(await prevented(guestImage)).toBe(false)
})

test("click an image to view it full-frame, page on, and comment from the viewer", async ({
  owner,
}) => {
  const svg = (fill: string) =>
    `data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='640' height='360'%3E%3Crect width='640' height='360' fill='${fill}'/%3E%3C/svg%3E`
  const shortId = await publishArtifact(
    owner,
    "image-viewer.html",
    `<body style="padding:40px">
      <figure><img data-testid="first" id="first" alt="Teal study" width="320" height="180" src="${svg("teal")}">
        <figcaption>The first study.</figcaption></figure>
      <img id="second" alt="Coral study" width="320" height="180" src="${svg("coral")}">
      <a href="https://example.com"><img data-testid="linked" width="320" height="180" src="${svg("navy")}"></a>
    </body>`,
    "text/html",
  )
  await openArtifact(owner, shortId)
  const frame = owner.frameLocator("iframe[title]:not([aria-hidden])")
  const viewer = frame.getByRole("dialog", { name: "Image viewer" })

  await frame.getByTestId("first").click()
  await expect(viewer).toBeVisible()
  // The linked image belongs to its link, so the page has two pictures, not three.
  await expect(viewer.getByText("1 of 2")).toBeVisible()
  await expect(viewer.getByText("The first study.")).toBeVisible()
  await owner.keyboard.press("ArrowRight")
  await expect(viewer.getByText("2 of 2")).toBeVisible()
  await expect(viewer.getByText("Coral study")).toBeVisible()
  // Escape closes the viewer, not anything the host has open.
  await owner.keyboard.press("Escape")
  await expect(viewer).toHaveCount(0)

  await frame.getByTestId("first").click()
  await owner.keyboard.press("ArrowRight")
  await viewer.getByRole("button", { name: "Comment on this image" }).click()
  await expect(viewer).toHaveCount(0)
  await owner.getByTestId("composer-input").fill("Warmer, please.")
  await owner.getByTestId("composer-submit").click()
  await expect(owner.getByText("Warmer, please.")).toBeVisible()
  const response = await owner.request.get(`/v1/artifacts/${shortId}/comments`)
  const { comments } = (await response.json()) as { comments: { anchor: string }[] }
  expect(JSON.parse(comments[0]?.anchor ?? "null")).toMatchObject({
    type: "ElementSelector",
    tag: "img",
    id: "second",
  })
})

test("a cached screenshot still becomes a visible library thumbnail", async ({ owner }) => {
  const shortId = await publishArtifact(owner, "cached-thumb.md", "# Cached thumbnail")

  // Reproduce the production race: the screenshot is already decoded in the browser
  // cache before the card mounts and its non-bubbling load event is already gone, while
  // the library reports that a static preview exists.
  await owner.addInitScript(() => {
    const addEventListener = HTMLImageElement.prototype.addEventListener
    HTMLImageElement.prototype.addEventListener = function (
      type: string,
      listener: EventListenerOrEventListenerObject,
      options?: boolean | AddEventListenerOptions,
    ) {
      if (type === "load") return
      Reflect.apply(addEventListener, this, [type, listener, options])
    }
    Object.defineProperties(HTMLImageElement.prototype, {
      complete: { configurable: true, get: () => true },
      naturalWidth: { configurable: true, get: () => 1200 },
    })
  })
  await owner.route("**/v1/artifacts?**", async (route) => {
    const response = await route.fetch()
    const body = (await response.json()) as {
      artifacts: Array<{ short_id: string; has_preview?: boolean }>
      next_cursor: string | null
    }
    await route.fulfill({
      response,
      json: {
        ...body,
        artifacts: body.artifacts.map((artifact) =>
          artifact.short_id === shortId ? { ...artifact, has_preview: true } : artifact,
        ),
      },
    })
  })

  await owner.goto("/")
  const image = owner.locator(`img[src="/v1/og/${shortId}?v=1"]`)
  await expect(image).toBeVisible()
  await expect(image).toHaveCSS("opacity", "1")
})

test("owner shares an artifact and the member appears", async ({ owner, secondUser }) => {
  const shortId = await publishArtifact(owner)
  await owner.goto(`/artifacts/${shortId}`)

  await owner.getByTestId("share-trigger").click()
  await owner.getByTestId("share-email").fill(secondUser.email)
  await owner.getByTestId("share-role").click()
  await owner.getByRole("menuitemradio", { name: "Commenter", exact: true }).click()
  await owner.getByTestId("share-add").click()

  await expect(owner.locator('[data-testid^="share-member-row-"]')).toHaveCount(2)
})

test("a signed-in link holder gets guest chrome and can copy into their workspace", async ({
  owner,
  secondUser,
}) => {
  const shortId = await publishArtifact(owner, "guest.md", "# Someone else's document")
  await secondUser.page.goto(`/artifacts/${shortId}`)

  await expect(secondUser.page.getByTestId("artifact-make-copy")).toBeVisible()
  await expect(secondUser.page.getByTestId("share-trigger")).toHaveCount(0)
  await expect(secondUser.page.getByTestId("artifact-inline-edit")).toHaveCount(0)
  await expect(secondUser.page.getByTestId("artifact-show-comments")).toHaveCount(0)
  await expect(secondUser.page.getByTestId("library-menu")).toHaveCount(0)

  await secondUser.page.getByTestId("artifact-more").click()
  await expect(secondUser.page.getByTestId("artifact-report")).toBeVisible()
  await expect(secondUser.page.getByTestId("artifact-create-from")).toHaveCount(0)
  await expect(secondUser.page.getByTestId("artifact-collections")).toHaveCount(0)
  await expect(secondUser.page.getByTestId("artifact-insights")).toHaveCount(0)
  await secondUser.page.keyboard.press("Escape")

  await secondUser.page.getByTestId("artifact-make-copy").click()
  await expect(secondUser.page).not.toHaveURL(new RegExp(shortId))
  await expect(secondUser.page.getByTestId("share-trigger")).toBeVisible()
  await expect(secondUser.page.getByTestId("artifact-make-copy")).toHaveCount(0)
})

test("guest comment and edit links keep only their granted collaboration", async ({
  owner,
  secondUser,
}) => {
  const shortId = await publishArtifact(
    owner,
    "guest-roles.html",
    "<h1>Guest roles</h1>",
    "text/html",
  )
  const setLinkRole = async (linkRole: "commenter" | "editor") => {
    const response = await owner.request.patch(`/v1/artifacts/${shortId}/access`, {
      data: { linkRole },
    })
    expect(response.ok(), `access patch: ${response.status()}`).toBeTruthy()
  }

  await setLinkRole("commenter")
  await secondUser.page.goto(`/artifacts/${shortId}`)
  await expect(secondUser.page.getByTestId("artifact-show-comments")).toBeVisible()
  // A commenter gets no edit affordance — suggesting a change is a comment.
  await expect(secondUser.page.getByTestId("artifact-inline-edit")).toHaveCount(0)
  await expect(secondUser.page.getByTestId("share-trigger")).toHaveCount(0)

  await setLinkRole("editor")
  await secondUser.page.reload()
  await expect(secondUser.page.getByTestId("artifact-inline-edit")).toContainText("Edit")
  await expect(secondUser.page.getByTestId("share-trigger")).toHaveCount(0)
})

test("brandprint panel flips from the hand-off brief to live when the build lands", async ({
  owner,
}) => {
  // The profile hand-off state, seeded through the real API: a v1 profile stub and a
  // workspace Brandprint pointing at it. v1 is always the intake's stub; the agent's
  // publish (v2) IS the reveal.
  const profileId = await publishArtifact(
    owner,
    "index.html",
    "<h1>Brand profile</h1><p>Not generated yet.</p>",
    "text/html",
  )
  const col = await (
    await owner.request.post("/v1/collections", { data: { title: "Brandprint" } })
  ).json()
  // Write the pointer and read it back: a fresh account's personal workspace is
  // provisioned lazily, so the first write can land before the page's workspace is the
  // one it reads (publishArtifact retries for the same reason).
  await expect(async () => {
    const res = await owner.request.patch("/v1/workspace/settings", {
      data: { brandprint: { collectionId: col.id, profileId } },
    })
    expect(res.ok(), `settings patch: ${res.status()}`).toBeTruthy()
    const echo = await (await owner.request.get("/v1/workspace/settings")).json()
    expect(echo.brandprint?.profileId).toBe(profileId)
  }).toPass({ timeout: 10_000 })

  // That seeding went around the app, and workspace settings are Infinity-fresh in the
  // query cache the app restores from IndexedDB on boot (lib/persist.ts) — so drop the
  // persisted entry before the app starts, or it paints the pre-seed state and never
  // refetches. Real flows write through the app's mutations, which invalidate.
  await owner.addInitScript(() => indexedDB.deleteDatabase("keyval-store"))
  await owner.goto("/brandprint")
  await expect(owner.getByTestId("brandprint-handoff")).toBeVisible()

  // The build lands as v2 — live, like every agent write now. The panel polls the
  // artifact and flips to the live state without a reload.
  const built = await owner.request.post(`/v1/artifacts/${profileId}/versions`, {
    multipart: {
      file: {
        name: "index.html",
        mimeType: "text/html",
        buffer: Buffer.from("<h1>Built profile</h1>"),
      },
      message: "the build",
    },
  })
  expect(built.ok(), `build publish: ${built.status()}`).toBeTruthy()
  await expect(owner.getByTestId("brandprint-profile-live")).toBeVisible({ timeout: 15_000 })
  await expect(owner.getByTestId("brandprint-profile-frame")).toBeVisible()
})

test("settings save and theme switch persist", async ({ owner }) => {
  // Billing is disabled by default, including direct bookmarks to its old page.
  await owner.goto("/settings/billing")
  await expect(owner.getByTestId("settings-tab-profile")).toHaveAttribute("aria-current", "page")
  await expect(owner.getByTestId("settings-tab-billing")).toHaveCount(0)
  await expect(owner.getByTestId("billing-plan-card-team")).toHaveCount(0)
  await owner.getByTestId("settings-tab-general").click()
  await owner.getByTestId("workspace-name").fill("Acme HQ")
  await owner.getByTestId("workspace-save").click()
  await expect(owner.getByTestId("workspace-name")).toHaveValue("Acme HQ")

  await owner.getByTestId("user-menu-trigger").click()
  await owner.getByTestId("theme-option-dark").click()
  await expect(owner.locator("html")).toHaveClass(/dark/)
  await owner.reload()
  await expect(owner.locator("html")).toHaveClass(/dark/)
})

test("settings destinations and their retired paths resolve", async ({ owner }) => {
  // The rail is down to the two destinations that are places. Everything else is a
  // filter, a setting, or reachable from the surface it belongs to.
  await owner.goto("/")
  await expect(owner.getByTestId("sidebar-all")).toBeVisible()
  await expect(owner.getByTestId("nav-people")).toHaveCount(0)
  await expect(owner.getByTestId("nav-brandprint")).toHaveCount(0)

  // Brandprint is a settings section, reachable by its own path.
  await owner.goto("/settings/brandprint")
  await expect(owner.getByTestId("settings-tab-brandprint")).toHaveAttribute("aria-current", "page")

  await owner.goto("/settings/model-plans")
  await expect(owner).toHaveURL(/\/settings\/accounts$/)
  await expect(owner.getByTestId("settings-tab-accounts")).toHaveAttribute("aria-current", "page")
  await expect(owner.getByTestId("settings-tab-accounts")).toHaveText("Model accounts")
  await expect(owner.getByTestId("account-connect")).toBeVisible()
  // The retired agent-connection section lands on Machines; Credentials became the Secrets
  // group of Sources, and its old path lands there.
  await owner.goto("/settings/agents")
  await expect(owner).toHaveURL(/\/settings\/machines$/)
  await owner.goto("/settings/credentials")
  await expect(owner).toHaveURL(/\/settings\/sources#secrets$/)
  await expect(owner.getByTestId("settings-tab-sources")).toHaveAttribute("aria-current", "page")
  await expect(owner.getByTestId("settings-tab-credentials")).toHaveCount(0)
  await expect(owner.getByTestId("sources-tools")).toBeVisible()
  await expect(owner.getByTestId("credentials-add")).toBeVisible()
  // Automations is gone; its old path lands on Agents.
  await owner.goto("/settings/automations")
  await expect(owner).toHaveURL(/\/agents$/)

  // People is a standalone directory page; its retired settings path redirects out.
  await owner.goto("/people")
  await expect(owner).toHaveURL(/\/people$/)
  await expect(owner.getByTestId("people-search")).toBeVisible()
  await owner.goto("/settings/people")
  await expect(owner).toHaveURL(/\/people$/)
  await expect(owner.getByTestId("people-search")).toBeVisible()

  // The old Brandprint path keeps working — bookmarks, and links agents have already emitted.
  await owner.goto("/brandprint")
  await expect(owner).toHaveURL(/\/settings\/brandprint$/)

  // GitHub, Slack and MCP servers are all sources. The retired GitHub and Integrations paths
  // land on Sources, with no repository-mirroring controls or collection workflow.
  await owner.goto("/settings/github")
  await expect(owner).toHaveURL(/\/settings\/sources$/)
  await expect(owner.getByRole("heading", { name: "GitHub", exact: true })).toBeVisible()
  await owner.goto("/settings/integrations")
  await expect(owner).toHaveURL(/\/settings\/sources$/)
  await expect(owner.getByText("GitHub isn't set up on this Derive instance yet.")).toBeVisible()
  await expect(owner.getByTestId("toggle-github-post")).toHaveCount(0)
  await expect(owner.getByTestId("toggle-github-mirror")).toHaveCount(0)
  await expect(owner.getByTestId("toggle-github-preview-link")).toHaveCount(0)
})

test("Artifacts is the front door and Archived remains one of its filters", async ({ owner }) => {
  await owner.goto("/")
  await expect(owner.getByTestId("sidebar-all")).toContainText("Artifacts")
  // The rail leads with Artifacts, then Agents; Inbox sits at the foot with what else waits
  // for you (notifications, Activity), not among the destinations.
  const rail = owner.locator('[data-testid="sidebar-all"], [data-testid^="nav-"]')
  await expect(rail.first()).toHaveAttribute("data-testid", "sidebar-all")
  await expect(rail.nth(1)).toHaveAttribute("data-testid", "nav-agents")
  await expect(rail.last()).toHaveAttribute("data-testid", "nav-inbox")
  await expect(owner.getByRole("heading", { name: /^Artifacts\b/ })).toBeVisible()
  await expect(owner.getByTestId("library-view")).toHaveAttribute("aria-label", "Artifact views")
  await expect(owner.getByTestId("library-view-artifacts")).toHaveText("All")
  await expect(owner.getByTestId("library-view-collections")).toHaveText("Collections")
  await expect(owner).toHaveTitle("Artifacts · Derive")
  await expect(owner.getByTestId("nav-archived")).toHaveCount(0)

  await owner.getByTestId("library-filter").click()
  await owner.getByTestId("library-filter-archived").click()
  await expect(owner).toHaveURL(/\/archived$/)
  await expect(owner.getByRole("heading", { name: /^Artifacts\b/ })).toBeVisible()
  await expect(owner.getByTestId("library-filter")).toHaveAttribute(
    "aria-label",
    "Filter: Archived",
  )
  await expect(owner.getByTestId("library-view-artifacts")).toHaveAttribute("data-state", "on")

  await owner.getByTestId("library-filter").click()
  await owner.getByTestId("library-filter-all").click()
  await expect(owner).toHaveURL(/\/$|\/\?/)
})

test("starring a collection pins it to the sidebar's Starred group", async ({ owner }) => {
  await owner.goto("/")
  const name = `Shelf ${Date.now()}`
  await owner.getByTestId("library-view-collections").click()
  await owner.getByTestId("collections-new").click()
  await owner.getByTestId("collections-new-input").fill(name)
  await owner.getByTestId("collections-new-input").press("Enter")

  // Creating drops you into the new collection, so its header is right here. It is
  // unstarred, so the rail has no Starred group yet.
  await expect(owner.getByTestId("collection-star")).toHaveAttribute("aria-pressed", "false")
  await expect(owner.getByTestId("sidebar-starred")).toHaveCount(0)

  await owner.getByTestId("collection-star").click()
  await expect(owner.getByTestId("collection-star")).toHaveAttribute("aria-pressed", "true")

  // The rail now carries a Starred group holding exactly this one. (Matched by testid,
  // not text: the star button itself reads "Starred" when active.)
  await expect(owner.getByTestId("sidebar-starred")).toBeVisible()
  await expect(owner.getByRole("link", { name })).toHaveCount(1)

  // Unstarring empties the group entirely rather than leaving a bare heading — a
  // workspace with nothing starred opens on two nav rows.
  await owner.getByTestId("collection-star").click()
  await expect(owner.getByTestId("collection-star")).toHaveAttribute("aria-pressed", "false")
  await expect(owner.getByTestId("sidebar-starred")).toHaveCount(0)
  await expect(owner.getByRole("link", { name })).toHaveCount(0)
})

test("Collections is a digest of the week, then an alphabetical index", async ({ owner }) => {
  await owner.goto("/")
  const name = `Shelf ${Date.now()}`
  await owner.getByTestId("library-view-collections").click()
  await owner.getByTestId("collections-new").click()
  await owner.getByTestId("collections-new-input").fill(name)
  await owner.getByTestId("collections-new-input").press("Enter")
  // Creating opens the collection; its header names it.
  await expect(owner.getByTestId("collection-star")).toBeVisible()
  const colId = new URL(owner.url()).searchParams.get("collection")

  await owner.goto("/?view=collections")
  await expect(owner).toHaveTitle("Collections · Derive")
  // A brand-new empty collection is one index line — never a digest entry (no activity),
  // and never an apology about its contents.
  await expect(owner.getByTestId("collections-index")).toBeVisible()
  await expect(owner.getByTestId(`index-open-${colId}`)).toBeVisible()
  await expect(owner.getByTestId(`digest-entry-${colId}`)).toHaveCount(0)
  await expect(owner.getByText("Nothing here is visible to you")).toHaveCount(0)

  // The Collections view IS the page: the artifact grid must not render underneath it.
  await expect(owner.locator('[data-testid^="artifact-card-open-"]')).toHaveCount(0)

  // Starring works from the index row, optimistically.
  await owner.getByTestId(`collection-star-${colId}`).click()
  await expect(owner.getByTestId(`collection-star-${colId}`)).toHaveAttribute(
    "aria-pressed",
    "true",
  )

  // The view rides the URL, so it survives a reload and can be linked.
  await owner.reload()
  await expect(owner.getByTestId("collections-index")).toBeVisible()

  // Switching back to All leaves the Collections view entirely.
  await owner.getByTestId("library-view-artifacts").click()
  await expect(owner.getByTestId("collections-index")).toHaveCount(0)
  await expect(owner).toHaveTitle("Artifacts · Derive")
})

test("a card states three facts, not nine", async ({ owner }) => {
  const id = await publishArtifact(owner, "diet.md", "# Diet\n\nbody")
  await owner.goto("/")
  const card = owner.getByTestId(`artifact-card-open-${id}`)
  await expect(card).toBeVisible()

  // The version number and the type prefix are gone: the state line is the relative
  // time alone. `v1`/`HTML ·` would both match this.
  await expect(card).not.toContainText("v1")
  await expect(card).not.toContainText("·")

  // Every card names its author, yours included. Hiding it on your own work made a
  // missing chip ambiguous — "you made it" and "we don't know who did" looked alike.
  await expect(owner.getByTestId(`artifact-card-author-${id}`)).toBeVisible()

  // No view count, and no separate comment counts — a quiet document says
  // nothing at all in the meta row.
  await expect(owner.getByTestId("needs-you")).toHaveCount(0)
})

test("Grid or List is a preference the app remembers, not the route's choice", async ({
  owner,
}) => {
  await publishArtifact(owner, "layout.md", "# Layout\n\nbody")
  await owner.goto("/")
  await expect(owner.getByTestId("library-display")).toBeVisible()

  // Grid is the default: the render is the point.
  await owner.getByTestId("library-display").click()
  await owner.getByRole("menuitemradio", { name: "List" }).click()

  // Reload — the choice survives, which is what makes it a preference rather than a
  // per-visit toggle the route can override.
  await owner.reload()
  await owner.getByTestId("library-display").click()
  await expect(owner.getByRole("menuitemradio", { name: "List" })).toHaveAttribute(
    "aria-checked",
    "true",
  )
})

test("a shelf with fresh work leads the digest, covers and all", async ({ owner }) => {
  const shortId = await publishArtifact(owner, "cover.md", "# Cover\n\nbody")
  await owner.goto("/")
  const name = `Shelf ${Date.now()}`
  await owner.getByTestId("library-view-collections").click()
  await owner.getByTestId("collections-new").click()
  await owner.getByTestId("collections-new-input").fill(name)
  await owner.getByTestId("collections-new-input").press("Enter")
  await expect(owner.getByTestId("collection-star")).toBeVisible()
  const colId = new URL(owner.url()).searchParams.get("collection")
  const put = await owner.request.put(`/v1/collections/${colId}/items/${shortId}`)
  expect(put.ok(), `add item: ${put.status()}`).toBeTruthy()

  await owner.goto("/?view=collections")
  // Fresh work this week ⇒ a digest entry with the artifact's actual cover on it.
  const entry = owner.getByTestId(`digest-entry-${colId}`)
  await expect(entry).toBeVisible()
  await expect(entry.locator(`iframe[src*="${shortId}"], img[src*="${shortId}"]`)).toHaveCount(1)

  // The index carries the ledger line for the same shelf: a count, not a claim.
  await expect(owner.getByTestId(`index-open-${colId}`)).toBeVisible()

  // One shape, no knobs: the Display menu does not render on this view.
  await expect(owner.getByTestId("library-display")).toHaveCount(0)
})

test("the current page keeps its selected state under the pointer", async ({ owner }) => {
  await owner.goto("/")
  const bgOf = (l: ReturnType<typeof owner.getByTestId>) =>
    l.evaluate((el) => getComputedStyle(el.closest("a,button") ?? el).backgroundColor)

  const current = owner.getByTestId("sidebar-all")
  await expect(current).toBeVisible()
  const currentRest = await bgOf(current)

  // The bug this pins: `hover:bg-*` outranks `data-active:bg-*` on specificity — the
  // `:where()` Tailwind wraps data variants in contributes none — so the rail used to
  // repaint the current page's raised chip with the idle-row grey the moment you
  // pointed at it. Reordering can't fix that; the hover has to be scoped
  // (`not-data-active:`). See apps/web/src/lib/interaction.ts.
  //
  // Read the SETTLED colour, not a polled one: the row transitions over 100ms, and a
  // retrying matcher passes on the first frame — before the (wrong) colour lands.
  await current.hover()
  await owner.waitForTimeout(400)
  expect(await bgOf(current), "the active row changed colour on hover").toBe(currentRest)

  // …and the scoping didn't just disable hover everywhere: an idle row still washes.
  const idle = owner.getByTestId("nav-agents")
  const idleRest = await bgOf(idle)
  await idle.hover()
  await owner.waitForTimeout(400)
  expect(await bgOf(idle), "an idle row stopped responding to hover").not.toBe(idleRest)
})

test("a collection says where you are, and the way back is the trail", async ({ owner }) => {
  const shortId = await publishArtifact(owner, "in-col.md", "# In a collection\n\nbody")
  await owner.goto("/")
  await owner.getByTestId("library-view-collections").click()
  await owner.getByTestId("collections-new").click()
  await owner.getByTestId("collections-new-input").fill(`Shelf ${Date.now()}`)
  await owner.getByTestId("collections-new-input").press("Enter")
  await expect(owner.getByTestId("collection-share")).toBeVisible()
  const colId = new URL(owner.url()).searchParams.get("collection")
  const put = await owner.request.put(`/v1/collections/${colId}/items/${shortId}`)
  expect(put.ok(), `add item: ${put.status()}`).toBeTruthy()

  // The header answers "where am I" AND "how do I get out". It used to answer only the
  // first, with the way out an `×` chip over in the toolbar.
  await owner.goto(`/?collection=${colId}`)
  const home = owner.getByTestId("crumb-0")
  await expect(home).toHaveText("Artifacts")
  await home.click()
  await expect(owner).toHaveURL(/\/$|\/\?/)
  await expect(owner.getByTestId("collection-share")).toHaveCount(0)
  // The chip it replaced is gone rather than living alongside it.
  await expect(owner.getByTestId("library-clear-filter")).toHaveCount(0)
})

test("Artifacts is a drop target, and + New never hides", async ({ owner }) => {
  await owner.goto("/")
  // The one primary action is STABLE: visible even while the connect-agent card shows
  // (a fresh workspace used to have no visible way to create anything by hand).
  await expect(owner.getByTestId("library-new")).toBeVisible()

  // Drag a file over the window: the whole app says "drop it".
  const drag = (type: "dragenter" | "drop", withFile: boolean) =>
    owner.evaluate(
      ([t, f]) => {
        const dt = new DataTransfer()
        if (f)
          dt.items.add(
            new File(["# dropped\n\nvia drag"], "dropped-note.md", { type: "text/markdown" }),
          )
        window.dispatchEvent(new DragEvent(t as string, { dataTransfer: dt, bubbles: true }))
      },
      [type, withFile] as const,
    )
  await drag("dragenter", true)
  await expect(owner.getByTestId("library-drop-overlay")).toBeVisible()
  await drag("drop", true)
  await expect(owner.getByTestId("library-drop-overlay")).toHaveCount(0)
  // The drop published for real: the artifact lands in the grid.
  await expect(owner.getByText("dropped-note")).toBeVisible()

  // A text drag (no files) never summons the overlay.
  await drag("dragenter", false)
  await expect(owner.getByTestId("library-drop-overlay")).toHaveCount(0)
})

// The workspace join link end to end: an Admin creates a Creator link in Settings, a second
// person opens it signed out, creates an account from the sign-in prompt, and is joined
// without clicking Join again (?go=1 rides return_to through the auth hand-off). Membership
// is asserted through the owner's API session rather than the joiner's landing page, so
// the test holds whichever screen a brand-new account lands on afterwards.
test("a join link brings a new person into the workspace as a Creator", async ({
  owner,
  browser,
}) => {
  await owner.goto("/settings/members")
  await owner.getByTestId("join-link-create").click()
  await expect(owner.getByTestId("join-link-seat-line")).toHaveCount(0)
  const url = await owner.getByTestId("join-link-url").inputValue()
  expect(url).toContain("/join/dkj_")
  await expect(owner.getByTestId("join-link-meta")).toContainText("0 joined")

  // The second person, signed out, in their own browser context.
  const context = await browser.newContext()
  const joiner = await context.newPage()
  try {
    await joiner.goto(new URL(url).pathname)
    await expect(joiner.getByTestId("invite-accept")).toHaveText("Sign in to join")
    await joiner.getByTestId("invite-accept").click()
    await expect(joiner).toHaveURL(/\/login\?.*return_to=/)

    // Create an account right there; return_to carries /join/<token>?go=1 through the hand-off.
    await joiner.getByTestId("login-toggle").click()
    await joiner.getByTestId("login-name").fill("Joiner")
    await joiner.getByTestId("login-email").fill(uniqueEmail())
    await joiner.getByTestId("login-password").fill("e2e-pass-1234")
    await joiner.getByTestId("login-submit").click()

    // The join fires itself on the go=1 landing. Prove it through the owner's session: the
    // link's join count reaches 1 and the roster grows to two.
    await expect(async () => {
      const link = await (await owner.request.get("/v1/workspace/join-link")).json()
      expect(link.join_count).toBe(1)
    }).toPass({ timeout: 30_000 })
    const ws = await (await owner.request.get("/v1/workspace")).json()
    expect(ws.members).toHaveLength(2)
    expect(ws.members.some((m: { role: string }) => m.role === "editor")).toBe(true)

    // And the joiner ends up in the app (a fresh account may pass through /welcome first).
    const skip = joiner.getByTestId("welcome-skip")
    if (await skip.isVisible({ timeout: 15_000 }).catch(() => false)) await skip.click()
    await expect(joiner.getByTestId("library-menu")).toBeVisible({ timeout: 20_000 })
  } finally {
    await context.close()
  }

  // The owner's card reflects the join after a reload.
  await owner.reload()
  await expect(owner.getByTestId("join-link-meta")).toContainText("1 joined")
})

// ---- Agents -----------------------------------------------------------------------------
// Seeded through the same API a coding session and a runner use: create over /v1/agents, ask
// over /v1/jobs, and move jobs with the agent's own key through pull and report.

type Seeded = { id: string; token: string }

async function makeAgent(page: Page, body: Record<string, unknown>): Promise<Seeded> {
  let out: Seeded = { id: "", token: "" }
  // A new user's workspace is provisioned on first request; retry past that race.
  await expect(async () => {
    const r = await page.request.post("/v1/agents", { data: body })
    expect(r.status(), await r.text()).toBe(201)
    out = await r.json()
  }).toPass({ timeout: 10_000 })
  return out
}

async function askAgent(page: Page, agent: Seeded, instruction: string): Promise<string> {
  const r = await page.request.post("/v1/jobs", { data: { agent_id: agent.id, instruction } })
  expect(r.status(), await r.text()).toBe(201)
  return (await r.json()).id
}

/** Claim the agent's queued jobs as its runner would. */
async function pullAs(page: Page, agent: Seeded): Promise<{ id: string; started_at: string }[]> {
  const r = await page.request.post(`/v1/agents/${agent.id}/pull`, {
    headers: { authorization: `Bearer ${agent.token}` },
    data: {},
  })
  expect(r.ok(), await r.text()).toBeTruthy()
  return (await r.json()).jobs
}

async function reportAs(
  page: Page,
  agent: Seeded,
  job: { id: string; started_at: string },
  body: Record<string, unknown>,
) {
  const r = await page.request.post(`/v1/jobs/${job.id}/report`, {
    headers: { authorization: `Bearer ${agent.token}` },
    data: { started_at: job.started_at, ...body },
  })
  expect(r.ok(), await r.text()).toBeTruthy()
}

test("Agents home groups agents by where they run, and a leftover can be removed", async ({
  owner,
}, testInfo) => {
  const scheduled = await makeAgent(owner, {
    name: "Digest writer",
    description: "rewrites the weekly digest page",
    schedule: { cron: "0 9 * * 1-5", tz: "UTC", instruction: "Rewrite the digest." },
  })
  const asker = await makeAgent(owner, { name: "Reviewer", description: "reviews pull requests" })
  const busy = await makeAgent(owner, { name: "Builder", description: "builds things" })
  const idle = await makeAgent(owner, { name: "Idle helper" })
  const { user: me } = (await (await owner.request.get("/v1/me")).json()) as {
    user: { id: string }
  }

  await pullAs(owner, scheduled) // its runner has checked in: it belongs to this machine
  await askAgent(owner, asker, "Should I merge the stacked PRs?")
  const [held] = await pullAs(owner, asker)
  expect(held).toBeTruthy()
  if (held)
    await reportAs(owner, asker, held, {
      status: "needs_you",
      needs: { kind: "decision", question: "Merge all three now?", options: ["Merge", "Wait"] },
    })
  await askAgent(owner, asker, "Then tag the release")
  await askAgent(owner, busy, "Build the release notes")
  await pullAs(owner, busy)

  await owner.goto("/agents")
  await expect(owner.getByTestId("nav-agents")).toHaveAttribute("aria-current", "page")
  // The rail is Agents, Inbox, Artifacts, Skills, Chat; the retired rows are gone but their
  // pages still resolve.
  await expect(owner.getByTestId("nav-skills")).toHaveAttribute("href", "/skills")
  for (const gone of ["nav-contexts", "nav-workflows", "nav-templates"])
    await expect(owner.getByTestId(gone)).toHaveCount(0)
  // No ask box here: you ask an agent on its own page.
  await expect(owner.getByTestId("task-composer")).toHaveCount(0)
  await expect(owner.getByTestId("agents-group-needs")).toContainText("Merge all three now?")
  // Every agent whose runner has checked in sits under that machine, with its state.
  const machine = owner.getByTestId(`agents-group-machine-${me.id}`)
  await expect(machine).toContainText("Your machine")
  await expect(owner.getByTestId(`agents-group-machine-${me.id}-state`)).toHaveText("On")
  await expect(machine).toContainText("Builder")
  await expect(machine).toContainText("Build the release notes")
  await expect(machine).toContainText("Running")
  await expect(machine).toContainText("Reviewer")
  await expect(machine).toContainText("1 task waiting since")
  await expect(machine).toContainText("Digest writer")
  await expect(machine).toContainText("Weekdays 9:00")
  // A never-connected agent with no skill is a leftover: named as such, removable here.
  const notSetUp = owner.getByTestId("agents-group-not-set-up")
  await expect(notSetUp).toContainText("Idle helper")
  await expect(notSetUp).toContainText("No skill. Never connected.")
  await owner.screenshot({ path: testInfo.outputPath("agents-home.png"), fullPage: true })
  await owner.getByTestId(`agent-remove-${idle.id}`).click()
  await owner.getByTestId(`agent-remove-confirm-${idle.id}`).click()
  await expect(owner.getByTestId(`agent-row-${idle.id}`)).toHaveCount(0)
  expect((await owner.request.get(`/v1/agents/${idle.id}`)).status()).toBe(404)

  await owner.getByTestId(`agent-row-${scheduled.id}`).click()
  await expect(owner).toHaveURL(new RegExp(`/agents/${scheduled.id}$`))
  await expect(owner.getByTestId("agent-title")).toHaveText("Digest writer")
  await owner.getByTestId("agent-new-task").click()
  await expect(owner.getByTestId("agent-ask-input")).toHaveAttribute(
    "placeholder",
    "Ask Digest writer to…",
  )

  // An old Context bookmark that is not an imported paper lands on the Agents home.
  await owner.goto("/contexts/ctx_legacy")
  await expect(owner).toHaveURL(/\/agents$/)
})

test("New agent uses an owner runner and a saved Codex plan without cloud compute", async ({
  owner,
}, testInfo) => {
  const calls: string[] = []
  owner.on("request", (r) => {
    const path = new URL(r.url()).pathname
    if (path.startsWith("/v1/accounts") || path.startsWith("/v1/runtime/")) calls.push(path)
  })
  await owner.goto("/agents")
  await owner.getByTestId("agents-new").click()
  await expect(owner).toHaveURL(/\/agents\/new$/)
  await owner.getByTestId("new-agent-example-coding").click()
  await expect(owner.getByTestId("new-agent-machine-derive")).toBeDisabled()
  await expect(owner.getByTestId("new-agent-machine-owner")).toHaveAttribute("data-state", "on")
  await expect(owner.getByTestId("new-agent-draft")).toBeDisabled()
  await expect(owner.getByTestId("new-agent-go")).toBeEnabled()
  await owner.getByTestId("new-agent-connect-plan").click()
  await owner.screenshot({ path: testInfo.outputPath("codex-plan.png"), fullPage: true })
  await owner.getByTestId("account-login-file").setInputFiles({
    name: "auth.json",
    mimeType: "application/json",
    buffer: Buffer.from(JSON.stringify({ tokens: { access_token: "fixture only" } })),
  })
  await owner.getByTestId("account-save").click()
  await expect(owner.getByTestId("new-agent-account")).toHaveValue(/^acct_/)
  await expect(owner.getByText("Access not checked yet")).toBeVisible()
  expect(calls.every((path) => path === "/v1/accounts")).toBeTruthy()
  await owner.screenshot({ path: testInfo.outputPath("new-agent.png"), fullPage: true })
  await owner.getByTestId("new-agent-go").click()
  await expect(owner.getByTestId("new-agent-runner-command")).toContainText("runner serve")
  await owner.getByTestId("new-agent-runner-done").click()
  await expect(owner).toHaveURL(/\/agents\/ag_/)
  const { agents } = await (await owner.request.get("/v1/agents")).json()
  const coding = agents.find((a: { name: string }) => a.name === "Coding")
  expect(coding).toMatchObject({
    machine: "owner",
    provider: "codex",
    account_id: expect.stringMatching(/^acct_/),
  })
  await owner.goto("/settings/accounts")
  await owner.getByTestId(`account-reconnect-${coding.account_id}`).click()
  await owner.getByTestId("account-kind").click()
  await owner.getByRole("option", { name: "API key" }).click()
  await owner.getByTestId("account-secret").fill("fixture replacement")
  await owner.getByTestId("account-save").click()
  await expect(owner.getByTestId(`account-${coding.account_id}`)).toContainText("API key")
  await expect(
    owner.getByTestId("accounts").getByRole("button", { name: "Reconnect" }),
  ).toHaveCount(1)
  expect(calls.every((path) => path === "/v1/accounts")).toBeTruthy()
})

test("connect and disconnect an Ortam host before creating any agents", async ({
  owner,
  request,
}, testInfo) => {
  const personal = await (await owner.request.get("/v1/workspace")).json()
  const team = await (
    await owner.request.post("/v1/workspaces", { data: { name: "Field team" } })
  ).json()
  await owner.request.post("/v1/workspace/switch", { data: { id: personal.id } })
  await owner.goto("/settings/machines")
  await expect(owner.getByTestId("machines-ortam-workspace")).toHaveText("Personal")
  await owner.getByTestId("user-menu-trigger").click()
  await owner.getByTestId(`workspace-${team.id}`).click()
  await expect(owner.getByTestId("machines-ortam-workspace")).toHaveText("Field team")
  await expect(owner.getByTestId("machines-runner-command")).toHaveCount(0)

  await owner.screenshot({ path: testInfo.outputPath("connect.png"), fullPage: true })
  const pending = await request.post("/v1/ortam/connect", { data: { name: "worker-1" } })
  expect(pending.status()).toBe(201)
  const { code, token } = await pending.json()
  const input = owner.getByLabel("Connection code")
  const connect = owner.getByTestId("machines-ortam-connect")
  await input.fill("ABCD-1234")
  await expect(connect).toBeDisabled()
  await input.fill(code === "000000000000" ? "111111111111" : "000000000000")
  await connect.click()
  await expect(owner.getByRole("alert")).toContainText("Check the code")
  await input.fill(code.toLowerCase().replace(/(.{4})(.{4})(.{4})/, "$1-$2-$3"))
  const approval = owner.waitForRequest(
    (r) => r.method() === "POST" && new URL(r.url()).pathname === "/v1/ortam/host",
  )
  await connect.click()
  expect((await approval).postDataJSON()).toEqual({ workspace_id: team.id, code })
  await expect(owner).toHaveURL(/\/settings\/machines$/)
  const host = owner.getByTestId("machines-ortam-host")
  await expect(host).toContainText("worker-1")
  await expect(host).toContainText("Waiting for first check-in")
  await owner.goto("/agents")
  await owner.getByTestId("agents-new").click()
  await expect(owner.getByTestId("new-agent-machine-owner")).toHaveAttribute("data-state", "on")
  await owner.goBack()
  const headers = { authorization: `Bearer ${token}` }
  expect((await request.get("/v1/ortam/agents", { headers })).ok()).toBeTruthy()
  await owner.getByTestId("agents-new").click()
  const picker = owner.getByTestId("new-agent-machine")
  await expect(picker.getByRole("radio")).toHaveText(["Your machine", "Ortam", "boat.dev"])
  const ortam = owner.getByTestId("new-agent-machine-ortam")
  await expect(owner.getByTestId("new-agent-machine-owner")).toHaveAttribute("data-state", "on")
  await expect(owner.getByTestId("new-agent-host")).toHaveCount(0)
  await ortam.click()
  await expect(ortam).toHaveAttribute("data-state", "on")
  await expect(owner.getByTestId("new-agent-host")).toContainText("worker-1")
  await owner.getByTestId("new-agent-machine-owner").click()
  await expect(owner.getByTestId("new-agent-host")).toHaveCount(0)
  await ortam.click()
  await expect(owner.getByTestId("new-agent-host")).toContainText("worker-1")
  await owner.goto("/settings/machines")
  await expect(owner.getByTestId("machines-ortam-workspace")).toHaveText("Field team")
  await expect(host).toContainText("worker-1")
  await expect(host).toContainText("Last seen")
  await owner.screenshot({ path: testInfo.outputPath("connected.png"), fullPage: true })
  const tab = await owner.context().newPage()
  await tab.request.post("/v1/workspace/switch", { data: { id: personal.id } })
  const other = await (
    await request.post("/v1/ortam/connect", { data: { name: "worker-2" } })
  ).json()
  const paired = await tab.request.post("/v1/ortam/host", {
    data: { workspace_id: personal.id, code: other.code },
  })
  expect(paired.ok()).toBeTruthy()
  await owner.bringToFront()
  await expect(owner.getByTestId("machines-ortam-retry")).toBeVisible()
  await expect(owner.getByTestId("machines-ortam-disconnect")).toHaveCount(0)
  await owner.getByTestId("machines-ortam-retry").click()
  await expect(owner.getByTestId("machines-ortam-workspace")).toHaveText("Personal")
  await expect(host).toContainText("worker-2")
  await tab.request.post("/v1/workspace/switch", { data: { id: team.id } })
  await tab.close()
  await owner.reload()
  await expect(host).toContainText("worker-1")
  await owner.getByTestId("machines-ortam-disconnect").click()
  await owner.getByTestId("machines-ortam-confirm").click()
  await expect(input).toHaveValue("")
  expect((await request.get("/v1/ortam/connect", { headers })).status()).toBe(403)
})

test("managed Ortam runs without pairing or a runner check-in", async ({ owner }) => {
  const workspace = await (await owner.request.get("/v1/workspace")).json()
  await owner.request.post("/v1/accounts", {
    data: { provider: "codex", kind: "api_key", secret: "fixture-key" },
  })
  const computer = `derive-ag_coding@${"a".repeat(32)}`
  await owner.route("**/v1/ortam/host", (route) =>
    route.fulfill({ json: { workspace_id: workspace.id, host: null, managed: true } }),
  )
  await owner.route("**/v1/agents", async (route) => {
    if (route.request().method() !== "GET") return route.continue()
    const response = await route.fetch()
    const { agents } = await response.json()
    const managed = agents.flatMap((agent: { ortam_host: boolean }) => {
      if (!agent.ortam_host) return [agent]
      const fresh = { ...agent, ortam_managed: true }
      return [
        { ...fresh, computer },
        { ...fresh, id: "ag_fresh", name: "Fresh agent" },
      ]
    })
    await route.fulfill({ response, json: { agents: managed } })
  })
  await owner.route("**/v1/agents/ag_*", async (route) => {
    const response = await route.fetch()
    await route.fulfill({
      response,
      json: { ...(await response.json()), ortam_managed: true, computer },
    })
  })

  await owner.goto("/agents/new")
  await owner.getByTestId("new-agent-example-coding").click()
  await owner.getByTestId("new-agent-machine-ortam").click()
  await expect(owner.getByTestId("new-agent-host")).toContainText("managed Ortam")
  await expect(owner.getByTestId("new-agent-host-settings")).toHaveCount(0)
  await owner.getByTestId("new-agent-start-now").check()
  await owner.getByTestId("new-agent-go").click()
  await expect(owner.getByTestId("agent-tab-settings")).toBeVisible()
  await expect(owner.getByTestId("agent-warning")).toHaveCount(0)
  await owner.getByTestId("agent-tab-settings").click()
  await expect(owner.getByText("Managed Ortam", { exact: true })).toBeVisible()
  await expect(owner.getByTestId("agent-ortam-host")).toHaveCount(0)
  await expect(owner.getByTestId("agent-ortam-shell")).toHaveText(
    `ortam up ${computer} && ortam exec ${computer}`,
  )
  await owner.goto("/agents")
  await expect(owner.getByRole("heading", { name: "Managed Ortam" })).toBeVisible()
  await expect(owner.getByTestId("agent-row-ag_fresh")).toBeVisible()
  await expect(owner.getByTestId("agents-group-not-set-up")).toHaveCount(0)
  await owner.getByTestId("agents-tab-tasks").click()
  await expect(owner.getByTestId("agents-tasks")).toContainText("Waiting for its turn")
  await owner.getByTestId("nav-inbox").click()
  await expect(owner.getByTestId("inbox-empty")).toBeVisible()
  await owner.goto("/settings/machines")
  await expect(owner.getByTestId("machines-ortam-workspace")).toHaveText("Personal")
  await expect(owner.getByTestId("machines")).toContainText("Managed Ortam")
  await expect(owner.getByTestId("machines")).not.toContainText("Waiting for agent check-in")
  await expect(owner.getByLabel("Connection code")).toHaveCount(0)
  await expect(owner.getByTestId("machines-ortam-disconnect")).toHaveCount(0)
})

test("Ortam agents share one host setup and never need a runner key", async ({ owner }) => {
  await owner.goto("/agents/new")
  await owner.getByTestId("new-agent-example-coding").click()
  await owner.getByTestId("new-agent-machine-ortam").click()
  await expect(owner.getByTestId("new-agent-host-settings")).toHaveText("Connect an Ortam host")
  await expect(owner.getByTestId("new-agent-connect-compute")).toHaveCount(0)
  await expect(owner.getByTestId("new-agent-go")).toBeDisabled()
  await expect(owner.getByTestId("new-agent-account")).toHaveValue("")
  await owner.getByTestId("new-agent-connect-plan").click()
  await owner.getByTestId("account-kind").click()
  await owner.getByRole("option", { name: "API key" }).click()
  await owner.getByTestId("account-secret").fill("fixture only")
  await owner.getByTestId("account-save").click()
  await expect(owner.getByTestId("new-agent-account")).toHaveValue(/^acct_/)
  const created = owner.waitForResponse(
    (r) => new URL(r.url()).pathname === "/v1/agents" && r.request().method() === "POST",
  )
  await owner.getByTestId("new-agent-go").click()
  const agent = await (await created).json()
  expect(agent).toMatchObject({
    machine: "owner",
    account_id: expect.stringMatching(/^acct_/),
    ortam_host: true,
    ask_policy: "invited",
    runner_command: null,
    computer: null,
  })
  await expect(owner).toHaveURL(new RegExp(`/agents/${agent.id}$`))
  await expect(owner.getByTestId("new-agent-runner-command")).toHaveCount(0)
  const queued = await askAgent(owner, agent, "List the files in this computer")
  await owner.goto(`/tasks/${queued}`)
  await expect(owner.getByTestId("task-fact-machine")).toContainText("Ortam")
  await owner.goto(`/agents/${agent.id}`)
  await expect(owner.getByTestId("agent-warning")).toContainText("Ortam host")
  await owner.getByTestId("agent-start-runner").click()
  const origin = new URL(owner.url()).origin
  await expect(owner.getByTestId("machines-ortam-command")).toHaveText(
    `derive connect --server ${origin}`,
  )
  await expect(owner.getByLabel("Connection code")).toBeVisible()
  await expect(owner.getByTestId("machines-runner-command")).toHaveCount(0)
  await owner.getByTestId(`machine-agent-${agent.id}`).click()
  await owner.getByTestId("agent-tab-settings").click()
  await expect(owner.getByTestId("agent-ortam-host")).toBeVisible()
  await expect(owner.getByTestId("agent-ortam-shell")).toHaveCount(0)
  await expect(owner.getByTestId("agent-machine")).toHaveCount(0)
  await expect(owner.getByTestId("agent-machine-connect")).toHaveCount(0)
  await expect(owner.getByTestId("agent-max-run")).toHaveCount(0)
  await expect(owner.getByTestId("agent-key-replace")).toHaveCount(0)
  const computer = `derive-${agent.id}@${"b".repeat(32)}`
  await owner.route(`**/v1/agents/${agent.id}`, async (route) => {
    const response = await route.fetch()
    await route.fulfill({ response, json: { ...(await response.json()), computer } })
  })
  await owner.reload()
  await expect(owner.getByTestId("agent-ortam-shell")).toHaveText(
    `ortam up ${computer} && ortam exec ${computer}`,
  )
  await expect(owner.getByTestId("agent-key-replace")).toHaveCount(0)

  await owner.goto("/agents/new")
  await owner.getByTestId("new-agent-example-coding").click()
  await owner.getByTestId("new-agent-name").fill("Second agent")
  await owner.getByTestId("new-agent-machine-ortam").click()
  await owner.route("**/v1/agents", async (route) => {
    if (route.request().method() !== "POST") return route.continue()
    const saved = await route.fetch()
    expect(saved.status()).toBe(201)
    await route.fulfill({ status: 502, json: { error: "Lost creation response" } })
  })
  await owner.getByTestId("new-agent-go").click()
  await expect(owner.getByTestId("agent-warning")).toContainText("Ortam host")
  await owner.getByTestId("agent-start-runner").click()
  await expect(owner.getByTestId("machines")).toContainText("Second agent")
  await expect(owner.getByTestId("machines-ortam-command")).toHaveCount(1)
  await expect(owner.getByTestId("machines-runner-command")).toHaveCount(0)
})

test("an existing pinned Ortam runner reconnects with its own replacement key", async ({
  owner,
}) => {
  const agent = await makeAgent(owner, { name: "Analyst" })
  const computer = `analyst@${"a".repeat(32)}`
  const pull = await owner.request.post(`/v1/agents/${agent.id}/pull`, {
    headers: { authorization: `Bearer ${agent.token}` },
    data: { computer, limit: 1 },
  })
  expect(pull.ok(), await pull.text()).toBeTruthy()
  const local = await makeAgent(owner, { name: "Local" })
  await pullAs(owner, local)
  await owner.goto("/agents")
  const group = owner.getByRole("heading", { name: /Ortam.*analyst/ })
  await expect(group).toBeVisible()
  await expect(owner.getByRole("heading", { name: "Your machine", exact: true })).toBeVisible()
  await owner.getByTestId(`agent-row-${agent.id}`).click()
  await owner.getByTestId("agent-tab-settings").click()
  await expect(owner.getByTestId("agent-ortam-shell")).toHaveText(
    `ortam up ${computer} && ortam exec ${computer}`,
  )
  await expect(owner.getByText("10 minutes per model run")).toBeVisible()
  await expect(owner.getByText(/check the task before retrying/)).toBeVisible()
  await expect(owner.getByTestId("agent-machine")).toHaveCount(0)
  await expect(owner.getByTestId("agent-machine-connect")).toHaveCount(0)
  await expect(owner.getByTestId("agent-max-run")).toHaveCount(0)
  await owner.getByTestId("agent-key-replace").click()
  await owner.getByTestId("agent-key-confirm").click()
  await expect(owner.getByTestId("agent-key-secret")).toContainText(` --ortam ${computer}`)
  await owner.getByTestId("agent-key-done").click()
  await owner.goto("/settings/machines")
  await expect(owner.getByTestId("machines")).toContainText("Ortam · analyst")
})

test("a failed first task opens the saved agent instead of retrying on a different machine", async ({
  owner,
}) => {
  await owner.request.post("/v1/accounts", {
    data: { provider: "codex", kind: "api_key", secret: "fixture-key" },
  })
  await owner.route("**/v1/agents/runtime", (route) =>
    route.fulfill({ json: { enabled: true, provider: "boat" } }),
  )
  const machines: string[] = []
  await owner.route("**/v1/agents", (route) => {
    if (route.request().method() !== "POST") return route.continue()
    const input = route.request().postDataJSON()
    machines.push(input.machine)
    return route.fulfill({
      status: 201,
      json: { ...input, id: "ag_saved", token: "fixture", runner_command: null },
    })
  })
  await owner.route("**/v1/jobs", (route) =>
    route.request().method() === "POST"
      ? route.fulfill({ status: 409, json: { error: "Could not start task" } })
      : route.continue(),
  )
  await owner.goto("/agents/new")
  await owner.getByTestId("new-agent-example-check-a-release").click()
  await owner.getByTestId("new-agent-machine-derive").click()
  await owner.getByTestId("new-agent-go").click()
  await expect(owner.getByTestId("new-agent-open")).toBeVisible()
  await expect(owner.getByTestId("new-agent-machine-owner")).toHaveCount(0)
  expect(machines).toEqual(["derive"])
})

test("an agent's page answers, retries, and changes the agent", async ({ owner }, testInfo) => {
  const agent = await makeAgent(owner, { name: "Analyst", description: "answers data questions" })
  // It runs one job at a time, so each is pulled and settled before the next is asked.
  const failedId = await askAgent(owner, agent, "Count last week's signups")
  const [failed] = await pullAs(owner, agent)
  expect(failed?.id).toBe(failedId)
  if (failed)
    await reportAs(owner, agent, failed, {
      status: "failed",
      result: { failure: { reason: "the warehouse refused the query", retryable: false } },
    })
  const needsId = await askAgent(owner, agent, "Publish the chart?")
  const [needs] = await pullAs(owner, agent)
  expect(needs?.id).toBe(needsId)
  if (needs)
    await reportAs(owner, agent, needs, {
      status: "needs_you",
      needs: { kind: "decision", question: "Publish it to the team?", options: ["Publish"] },
    })

  await owner.goto(`/agents/${agent.id}`)
  await owner.getByTestId(`job-open-${failedId}`).click()
  await expect(owner.getByTestId("task-failure")).toContainText("the warehouse refused the query")
  await owner.getByTestId("task-retry-turn").click()
  await expect(owner.getByTestId("task-status")).toContainText("Waiting")
  await owner.getByTestId("task-agent-back").click()
  await owner.getByTestId(`job-open-${needsId}`).click()
  await expect(owner.getByTestId("task-question")).toContainText("Publish it to the team?")
  await owner.getByTestId("task-option-Publish").click()
  await owner.getByTestId("task-send").click()
  await expect(owner.getByTestId("task-status")).toContainText("Waiting")
  await expect(owner.getByTestId(`task-conversation-${needsId}`)).toContainText(
    "Publish the chart?",
  )
  await owner.getByTestId("task-agent-back").click()
  await owner.screenshot({ path: testInfo.outputPath("agent-jobs.png"), fullPage: true })

  // An agent people ask leads with its ask box: no button to find first.
  await expect(owner.getByTestId("agent-new-task")).toHaveCount(0)
  await owner.getByTestId("agent-ask-input").fill("Summarize the funnel")
  await owner.getByTestId("agent-ask-send").click()
  // Asking opens the task; its row is on the agent's page when you come back.
  await expect(owner).toHaveURL(/\/tasks\/job_/)
  await owner.goto(`/agents/${agent.id}`)
  await expect(owner.getByTestId("agent-jobs")).toContainText("Summarize the funnel")

  await owner.getByTestId("agent-tab-settings").click()
  await expect(owner).toHaveURL(/tab=settings/)
  await owner.getByTestId("agent-pause").click()
  await expect(owner.getByTestId("agent-state")).toContainText("Paused")
  await owner.getByTestId("agent-trigger-add").click()
  await owner.getByTestId("agent-schedule-cron").fill("0 8 * * 1")
  await owner.getByTestId("agent-trigger-instruction").fill("Write the Monday numbers.")
  await owner.getByTestId("agent-trigger-save").click()
  // The new schedule reads in words under the agent's name, with the pause it waits on.
  await expect(owner.getByTestId("agent-schedule")).toContainText("Mondays 8:00 · Paused")
  await owner.getByTestId("agent-write-policy-review").click()
  await expect(owner.getByTestId("agent-write-policy-review")).toHaveAttribute("data-state", "on")
  // A value pasted here becomes a secret named after the variable, and the row says so.
  await owner.getByTestId("agent-env-name").fill("database_url")
  await owner.getByTestId("agent-env-value").fill("postgres://smoke:fixture@db/reports")
  await owner.getByTestId("agent-env-add").click()
  await expect(owner.getByTestId("agent-env-DATABASE_URL")).toContainText("Personal")
  const saved = await (await owner.request.get(`/v1/agents/${agent.id}`)).json()
  expect(saved).toMatchObject({ paused: true, write_policy: "review" })
  expect(saved.environment_names).toEqual(["DATABASE_URL"])
  expect(saved.sources).toMatchObject([{ name: "DATABASE_URL", kind: "secret", scope: "personal" }])
  expect(JSON.stringify(saved)).not.toContain("smoke:fixture")
  expect(saved.triggers).toHaveLength(1)
  await owner.screenshot({ path: testInfo.outputPath("agent-settings.png"), fullPage: true })

  await owner.getByTestId("agent-delete").click()
  await owner.getByTestId("agent-delete-confirm").click()
  await expect(owner).toHaveURL(/\/agents$/)
  expect((await owner.request.get(`/v1/agents/${agent.id}`)).status()).toBe(404)
})

test("Settings lists the machines agents run on and the accounts they use", async ({
  owner,
}, testInfo) => {
  const agent = await makeAgent(owner, { name: "Night shift" })
  await pullAs(owner, agent) // its runner checks in

  await owner.goto("/settings/machines")
  await expect(owner.getByTestId("settings-tab-machines")).toHaveAttribute("aria-current", "page")
  await expect(owner.getByTestId("machines")).toContainText("Night shift")
  await expect(owner.getByTestId("machines")).toContainText("seen")
  await expect(owner.getByTestId("machines-runner-command")).toContainText("runner serve")
  await owner.screenshot({ path: testInfo.outputPath("settings-machines.png"), fullPage: true })
  // The workspace's agent brake lives in General, for its owner.
  await expect(owner.getByTestId("toggle-agent-writes")).toHaveCount(0)
  await owner.goto("/settings/general")
  const writes = owner.getByTestId("toggle-agent-writes")
  await expect(writes).toBeChecked()
  await writes.click()
  await expect(writes).not.toBeChecked()
  const settingsNow = await (await owner.request.get("/v1/workspace/settings")).json()
  expect(settingsNow.agentWrites).toBe(false)
  await writes.click()
  await expect(writes).toBeChecked()

  await owner.goto("/settings/accounts")
  await owner.getByTestId("account-connect").click()
  await owner.getByTestId("account-provider").click()
  await owner.getByRole("option", { name: "Claude" }).click()
  await owner.getByTestId("account-secret").fill("sk-test-e2e-key-abcd")
  await owner.getByTestId("account-save").click()
  const row = owner.getByTestId("accounts").locator("[data-testid^=account-acct_]")
  await expect(row).toContainText("Your Claude")
  await expect(row).toContainText("abcd")
  await owner.screenshot({ path: testInfo.outputPath("settings-accounts.png"), fullPage: true })
  await owner.getByTestId("accounts").getByRole("button", { name: "Disconnect" }).click()
  await owner.getByTestId("account-disconnect-confirm").click()
  await expect(owner.getByTestId("accounts")).toHaveCount(0)
})

/** Publish a page as the agent itself, the way its runner does. */
async function publishAsAgent(page: Page, agent: Seeded, title: string): Promise<string> {
  const r = await page.request.post("/v1/artifacts", {
    headers: { authorization: `Bearer ${agent.token}` },
    multipart: {
      file: {
        name: "page.md",
        mimeType: "text/markdown",
        buffer: Buffer.from(`# ${title}\n\nbody`),
      },
      title,
    },
  })
  expect(r.ok(), await r.text()).toBeTruthy()
  return ((await r.json()) as { short_id: string }).short_id
}

test("Inbox answers what needs you in place and lists what agents published today", async ({
  owner,
}, testInfo) => {
  const agent = await makeAgent(owner, { name: "Scribe", role: "editor" })
  const jobId = await askAgent(owner, agent, "Draft the release note")
  const [held] = await pullAs(owner, agent)
  if (held)
    await reportAs(owner, agent, held, {
      status: "needs_you",
      needs: { kind: "decision", question: "Ship it to the changelog?", options: ["Ship", "Hold"] },
    })
  await publishAsAgent(owner, agent, "Release note draft")

  await owner.goto("/")
  await expect(owner.getByTestId("nav-inbox")).toContainText("1")
  await owner.getByTestId("nav-inbox").click()
  await expect(owner).toHaveURL(/\/inbox$/)
  const row = owner.getByTestId(`inbox-job-${jobId}`)
  await expect(row).toContainText("Ship it to the changelog?")
  await expect(owner.getByTestId("inbox-today")).toContainText("Release note draft")
  await expect(owner.getByTestId("inbox-today")).toContainText("Scribe")
  await owner.screenshot({ path: testInfo.outputPath("inbox.png"), fullPage: true })
  await owner.getByTestId(`job-row-${jobId}`).click()
  await owner.getByTestId(`job-option-${jobId}-0`).click()
  await expect(row).toHaveCount(0)
  await expect(owner.getByTestId("nav-inbox")).not.toContainText("1")
  const job = await (await owner.request.get(`/v1/jobs/${jobId}`)).json()
  expect(job.status).toBe("queued")

  // The bell said so too, and its row opens the agent (the job has no report page yet).
  await owner.getByTestId("notif-bell").click()
  const bell = owner.locator('[data-testid^="notif-item-"]', { hasText: "needs you" })
  await expect(bell).toContainText("Scribe")
  await expect(bell).toContainText("Ship it to the changelog?")
  await bell.click()
  await expect(owner).toHaveURL(new RegExp(`/agents/${agent.id}$`))

  // A question can be put away without answering it; the agent asks again next time.
  const other = await makeAgent(owner, { name: "Sweeper", role: "editor" })
  const askedId = await askAgent(owner, other, "Run the sweep")
  const [sweep] = await pullAs(owner, other)
  if (sweep)
    await reportAs(owner, other, sweep, {
      status: "needs_you",
      needs: { kind: "escalation", question: "Ban the paired accounts for 14 days?" },
    })
  await owner.goto("/inbox")
  await owner.getByTestId(`job-dismiss-${askedId}`).click()
  await expect(owner.getByTestId(`inbox-job-${askedId}`)).toHaveCount(0)
  expect((await (await owner.request.get(`/v1/jobs/${askedId}`)).json()).status).toBe("cancelled")

  // A task asked of an agent whose runner has never connected is stuck, and its machine's
  // owner hears about it here, with the way to start it. The ask said so too.
  const { user: me } = (await (await owner.request.get("/v1/me")).json()) as {
    user: { id: string }
  }
  const cold = await makeAgent(owner, { name: "Night owl", role: "editor" })
  const stuckAsk = await owner.request.post("/v1/jobs", {
    data: { agent_id: cold.id, instruction: "Watch the error budget" },
  })
  expect((await stuckAsk.json()).waiting_for).toEqual({
    machine: "owner",
    owner: me.id,
    seen_at: null,
  })
  const stuckId = (await stuckAsk.json()).id
  await owner.goto("/inbox")
  const stuck = owner.getByTestId(`inbox-stuck-${me.id}`)
  await expect(stuck).toContainText("1 task is waiting for your machine")
  await expect(stuck).toContainText("never connected")
  await expect(stuck).toContainText("Night owl: 1")
  await expect(owner.getByTestId("nav-inbox")).toContainText("1")
  await expect(owner.getByTestId(`inbox-stuck-start-${me.id}`)).toHaveAttribute(
    "href",
    "/settings/machines",
  )
  await owner.screenshot({ path: testInfo.outputPath("inbox-stuck.png"), fullPage: true })
  await owner.getByTestId(`inbox-stuck-cancel-${me.id}`).click()
  await expect(stuck).toHaveCount(0)
  expect((await (await owner.request.get(`/v1/jobs/${stuckId}`)).json()).status).toBe("cancelled")
})

test("a job's report page says which job it is, and the job links to it", async ({
  owner,
}, testInfo) => {
  const agent = await makeAgent(owner, { name: "Reporter", role: "editor" })
  const jobId = await askAgent(owner, agent, "Summarize the week")
  const [held] = await pullAs(owner, agent)
  const report = await publishAsAgent(owner, agent, "Weekly summary")
  if (held)
    await reportAs(owner, agent, held, {
      status: "succeeded",
      body_md: "Wrote the summary.",
      report_short_id: report,
    })

  await owner.goto(`/agents/${agent.id}`)
  await owner.getByTestId(`job-report-link-${jobId}`).click()
  await expect(owner).toHaveURL(new RegExp(`/artifacts/${report}`))
  const header = owner.getByTestId("job-header")
  await expect(header).toHaveAttribute("data-status", "succeeded")
  await expect(header).toContainText("Done")
  await expect(header).toContainText("Reporter")
  await expect(header).toContainText("Asked by E2E")
  await expect(owner.getByTestId("activity-stream")).toBeVisible()
  await owner.waitForTimeout(600) // let the document finish fading in for the picture
  await owner.screenshot({ path: testInfo.outputPath("report-header.png") })

  // An ordinary page carries no job line.
  const plain = await publishArtifact(owner, "plain.md", "# Plain\n\nbody")
  await openArtifact(owner, plain)
  await expect(owner.getByTestId("job-header")).toHaveCount(0)
})

test("artifact Ask uses Luna and excludes custom agent jobs", async ({ owner }, testInfo) => {
  const agent = await makeAgent(owner, { name: "Helper", role: "editor" })
  const page = await publishAsAgent(owner, agent, "The plan")
  const custom = await owner.request.post("/v1/jobs", {
    data: {
      agent_id: agent.id,
      instruction: "Custom agent conversation",
      subject: { kind: "artifact", id: page },
    },
  })
  expect(custom.ok()).toBeTruthy()
  // Configure the visible model state without calling a live model.
  await owner.route("**/v1/workspace", async (route) => {
    const response = await route.fetch()
    await route.fulfill({ json: { ...(await response.json()), assistant: true } })
  })
  await openArtifact(owner, page)
  await expect(owner.getByTestId("activity-stream")).toBeVisible()
  await owner.getByTestId("artifact-ask").click()
  await expect(owner.getByTestId("ask-panel-title")).toHaveText("Ask Luna")
  await expect(owner.getByTestId("ask-panel-audience")).toHaveText("Only you see this conversation")
  await expect(owner.getByTestId("ask-agent")).toHaveCount(0)
  await expect(owner.getByTestId("ask-job")).toHaveCount(0)
  await expect(owner.getByTestId("chat-history")).toHaveCount(0)
  await expect(owner.getByTestId("ask-input")).toBeFocused()
  await expect(owner.getByTestId("ask-input")).toHaveAttribute(
    "placeholder",
    "Ask about this artifact…",
  )
  await expect(owner.getByTestId("chat-scope")).toContainText("The plan")
  await expect(owner.getByTestId("chat-model")).toBeVisible()
  await expect(owner.getByTestId("ask-footnote")).toContainText("Private to you.")
  await owner.screenshot({ path: testInfo.outputPath("luna-only-ask.png") })
  await owner.getByTestId("artifact-show-comments").click()
  await expect(owner.getByTestId("activity-stream")).toBeVisible()
  await expect(owner.getByTestId("ask-panel")).toHaveCount(0)
})

test("a paper from arXiv is imported from Templates, on its own page", async ({ owner }) => {
  await owner.goto("/templates")
  await owner.getByTestId("template-academic-arxiv-import").click()
  await expect(owner).toHaveURL(/\/papers\/new$/)
  await expect(owner.getByTestId("context-arxiv-form")).toBeVisible()
  await owner.getByTestId("context-arxiv-link").fill("not a paper")
  await expect(owner.getByTestId("context-arxiv-submit")).toBeDisabled()
  await owner.getByTestId("context-arxiv-link").fill("2401.12345")
  await expect(owner.getByTestId("context-arxiv-submit")).toBeEnabled()
})

test("task workspace renders reports, follows up in place, pins artifacts and keeps mobile usage", async ({
  owner,
}, testInfo) => {
  await owner.setViewportSize({ width: 1280, height: 900 })
  const agent = await makeAgent(owner, {
    name: "Analytics",
    description: "Answers questions about payment recovery",
  })
  const artifact = await publishAsAgent(owner, agent, "Recovery benchmark")
  const id = await askAgent(owner, agent, "Payment recovery across organizations")
  const [held] = await pullAs(owner, agent)
  if (!held) throw new Error("task was not claimed")
  await reportAs(owner, agent, held, {
    status: "succeeded",
    body_md:
      "## 43.98% of failed-payment campaigns recover.\n\nRecovery by invoice value is lower because unrecovered invoices are substantially larger.\n\n| Measure | Recovery rate |\n|---|---|\n| Campaigns recovered | **43.98%** |\n| Organization rate | **39.67%** |\n| Dollars recovered | **12.4%** |\n\n427 organizations · 7.70M campaigns · Last 18 months.\n\n### Method\n\n1. Exclude campaigns less than 30 days old.\n2. Compare campaign and dollar recovery separately.\n\n```sql\nSELECT recovered / campaigns AS recovery_rate;\n```",
    result: { effects: [{ kind: "page", label: "Recovery benchmark", ref: artifact, version: 1 }] },
  })
  await owner.goto(`/tasks/${id}`)
  await expect(owner.getByTestId("task-title")).toHaveText("Payment recovery across organizations")
  const thread = owner.getByTestId(`task-conversation-${id}`)
  await expect(
    thread.getByRole("heading", { name: "43.98% of failed-payment campaigns recover." }),
  ).toBeVisible()
  await expect(thread.getByRole("table")).toBeVisible()
  await expect(thread.locator("pre code")).toContainText("SELECT recovered")
  await expect(thread.getByRole("link", { name: "Recovery benchmark v1" })).toHaveAttribute(
    "href",
    `/artifacts/${artifact}%40v1`,
  )
  await expect(owner.getByTestId("task-usage-summary")).toContainText("Unknown")
  await owner.screenshot({ path: testInfo.outputPath("task-desktop.png") })
  await thread.getByRole("button", { name: "Pin to agent" }).click()
  await expect(thread.getByRole("button", { name: "Pinned" })).toBeVisible()
  await owner.getByTestId("task-reply").fill("Break this down by industry")
  await owner.getByTestId("task-send").click()
  await expect(owner).toHaveURL(new RegExp(`/tasks/${id}$`))
  await expect(thread).toContainText("Break this down by industry")
  const [followup] = await pullAs(owner, agent)
  if (!followup) throw new Error("follow-up was not claimed")
  expect(followup.id).toBe(id)
  await reportAs(owner, agent, followup, {
    status: "succeeded",
    body_md: "### By industry\n\nThe original report remains above. SaaS leads recovery.",
  })
  await expect(thread.getByRole("heading", { name: "By industry" })).toBeInViewport()
  await expect(thread.getByRole("table")).toHaveCount(1)
  // Scheduling creates a trigger; the conversation remains the same task.
  await owner.getByTestId("task-make-daily").click()
  await owner.getByTestId("task-schedule-time").fill("09:00")
  await owner.getByTestId("task-schedule-save").click()
  await expect(owner.getByTestId("task-make-daily")).toHaveText("On a schedule")
  await owner.setViewportSize({ width: 390, height: 844 })
  await expect(owner.getByTestId("task-reply")).toBeVisible()
  await owner.getByTestId("task-view-receipt").filter({ visible: true }).click()
  await expect(owner.getByRole("dialog")).toContainText("Missing receipts stay unknown")
  await owner.getByRole("button", { name: "Close", exact: true }).click()
  await expect(owner.getByRole("dialog")).toHaveCount(0)
  expect(
    await owner.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
  ).toBe(true)
  await owner.screenshot({ path: testInfo.outputPath("task-mobile.png") })
  await owner.getByTestId("task-agent-back").click()
  // Pinned pages sit under the agent's name, with their version; the schedule it just got
  // makes this a scheduled agent, so the ask moves to a quiet header verb and runs read by day.
  await expect(owner.getByTestId("agent-pages")).toContainText("v1 · updated")
  await expect(owner.getByTestId(`agent-pin-${artifact}`)).toHaveText("Recovery benchmark")
  await owner.reload()
  await expect(owner.getByTestId(`agent-pin-${artifact}`)).toBeVisible()
  await expect(owner.getByTestId("agent-schedule")).toContainText("Every day 9:00")
  await expect(owner.getByTestId("agent-new-task")).toHaveText("Ask")
  await expect(owner.getByTestId("task-composer")).toHaveCount(0)
  await owner.setViewportSize({ width: 1280, height: 900 })
  await owner.screenshot({ path: testInfo.outputPath("agent-desktop.png") })
  // A run's row says what it did: the first sentence of its report, past its heading.
  await expect(owner.getByTestId(`job-open-${id}`)).toContainText(
    "The original report remains above.",
  )
  await owner.getByTestId("agent-tab-settings").click()
  await expect(owner.getByTestId(`agent-pin-row-${artifact}`)).toBeVisible()
  await owner.getByTestId("agent-tab-usage").click()
  await expect(owner.getByTestId("task-usage-empty")).toBeVisible()
  // Usage is a tab of the Agents home, not a rail destination.
  await owner.getByTestId("nav-agents").click()
  await owner.getByTestId("agents-tab-usage").click()
  await expect(owner).toHaveURL(/tab=usage/)
  await expect(owner.getByTestId("nav-usage")).toHaveCount(0)
})
