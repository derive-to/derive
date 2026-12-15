import { randomUUID as uuid } from "node:crypto"
import type {
  ArtifactRecord,
  MetaStore,
  NewArtifact,
  NewVersion,
  SortMode,
  SubscriptionRecord,
} from "@derive/core"
import {
  DEFAULT_ORG_SETTINGS,
  DYNAMIC_REVISION_LIMIT,
  maxRole,
  SHARED_STATE_ACTIVITY_LIMIT,
} from "@derive/core"
import { afterAll, beforeAll, describe, expect, it } from "vitest"

/**
 * The MetaStore contract, run against a concrete store. The cross-dialect query
 * layer (repos.ts) plus each driver (sqlite.ts / pg.ts) implement the same
 * interface, so the SAME assertions must hold on both — a wrong WHERE, a missing
 * org scope, or a broken transaction in either driver fails here. sqlite-store runs
 * this on in-memory SQLite (zero-config, every `pnpm test`); pg-store runs it on a
 * real Postgres when DERIVE_TEST_DB=pg (the `pnpm test:pg` / CI pg job), which is the
 * only place pg.ts gets exercised by this package's own suite.
 *
 * `setup` provisions an isolated store; `cleanup` tears it down (close the handle,
 * drop the pg schema). The user-directory methods (Better Auth's out-of-band table)
 * are dialect-specific and tested separately, not here.
 */
export function runStoreContract(
  label: string,
  setup: () => Promise<{ store: MetaStore; cleanup: () => void | Promise<void> }>,
): void {
  const ORG = `org_${uuid()}`
  let store: MetaStore
  let cleanup: () => void | Promise<void>

  // Default: a fully public doc (workspace seats + a world view link + listed in the
  // public directory) — the access-model v2 analogue of the old `visibility: public`.
  const newArtifact = (over: Partial<NewArtifact> = {}): NewArtifact => ({
    id: uuid(),
    short_id: uuid().slice(0, 8),
    org_id: ORG,
    slug: "doc",
    title: "Doc",
    workspace_access: "member",
    link_role: "viewer",
    listed: "public",
    kind: "file",
    spa: 0,
    ...over,
  })

  const newVersion = (over: Partial<NewVersion> = {}): NewVersion => ({
    id: uuid(),
    blob_key: `blob_${uuid()}`,
    content_type: "text/html",
    author: "amy",
    message: "v",
    size_bytes: 10,
    ...over,
  })

  beforeAll(async () => {
    ;({ store, cleanup } = await setup())
  })
  afterAll(async () => {
    await cleanup()
  })

  describe(`${label}: workspaces + memberships`, () => {
    it("creates a workspace, lists a user's workspaces with their role", async () => {
      const ws = await store.setWorkspace(ORG, "Acme")
      expect(ws.name).toBe("Acme")
      expect(await store.getWorkspace(ORG)).toMatchObject({ name: "Acme" })

      await store.setMembership({ id: uuid(), org_id: ORG, user_id: "amy", role: "owner" })
      await store.setMembership({ id: uuid(), org_id: ORG, user_id: "bob", role: "editor" })
      expect(await store.countMemberships(ORG)).toBe(2)
      expect(await store.getMembership(ORG, "amy")).toMatchObject({ role: "owner" })
      expect((await store.listMemberships(ORG)).length).toBe(2)
      const amyWs = await store.listWorkspaces("amy")
      expect(amyWs).toHaveLength(1)
      expect(amyWs[0]).toMatchObject({ role: "owner", name: "Acme" })
    })

    it("renames on a repeat setWorkspace and removes a membership", async () => {
      await store.setWorkspace(ORG, "Acme Renamed")
      expect((await store.getWorkspace(ORG))?.name).toBe("Acme Renamed")
      await store.setMembership({ id: uuid(), org_id: ORG, user_id: "temp", role: "viewer" })
      await store.removeMembership(ORG, "temp")
      expect(await store.getMembership(ORG, "temp")).toBeNull()
    })

    it("finds ownership that must be handed off before a member leaves", async () => {
      const org = `org_handoff_${uuid()}`
      const leaver = `leaver_${uuid()}`
      const successor = `successor_${uuid()}`
      await store.setWorkspace(org, "Handoff")
      await store.setMembership({ id: uuid(), org_id: org, user_id: leaver, role: "editor" })
      await store.setMembership({ id: uuid(), org_id: org, user_id: successor, role: "owner" })

      const artifact = await store.createArtifact(
        newArtifact({ org_id: org, author_id: leaver, workspace_access: "none" }),
      )
      await store.setArtifactMember({
        id: uuid(),
        artifact_id: artifact.id,
        user_id: leaver,
        role: "owner",
      })
      const collection = await store.createCollection({
        id: uuid(),
        org_id: org,
        title: "Private collection",
        created_by: leaver,
        workspace_access: "none",
      })
      await store.setCollectionMember({
        id: uuid(),
        collection_id: collection.id,
        user_id: leaver,
        role: "owner",
      })

      expect(await store.workspaceOwnershipBlockers(org, leaver)).toEqual({
        artifacts: 1,
        collections: 1,
      })

      await store.setArtifactMember({
        id: uuid(),
        artifact_id: artifact.id,
        user_id: successor,
        role: "owner",
      })
      await store.setCollectionMember({
        id: uuid(),
        collection_id: collection.id,
        user_id: successor,
        role: "owner",
      })
      expect(await store.workspaceOwnershipBlockers(org, leaver)).toEqual({
        artifacts: 0,
        collections: 0,
      })

      // A stale owner row belonging to someone who has left is not a handoff.
      await store.removeMembership(org, successor)
      expect(await store.workspaceOwnershipBlockers(org, leaver)).toEqual({
        artifacts: 1,
        collections: 1,
      })
    })

    it("workspacesAndOauthBinding matches the two calls it replaces", async () => {
      const orgA = `org_${uuid()}`
      const orgB = `org_${uuid()}`
      const user = `owc_${uuid()}`
      const client = `client_${uuid()}`
      await store.setWorkspace(orgA, "A")
      await store.setWorkspace(orgB, "B")
      await store.setMembership({ id: uuid(), org_id: orgA, user_id: user, role: "owner" })
      await store.setMembership({ id: uuid(), org_id: orgB, user_id: user, role: "editor" })

      // No grant binding yet — bound is empty ("all workspaces"), mine is unaffected.
      const unbound = await store.workspacesAndOauthBinding(user, client)
      expect(unbound.mine).toEqual(await store.listWorkspaces(user))
      expect(unbound.bound).toEqual([])

      // The consent multi-select narrows to orgA only.
      await store.setOAuthClientWorkspaces(user, client, [orgA])
      const bound = await store.workspacesAndOauthBinding(user, client)
      expect(bound.mine).toEqual(await store.listWorkspaces(user))
      expect(bound.bound).toEqual([orgA])

      // A DIFFERENT client's binding never leaks into this one's `bound`.
      const otherClient = `client_${uuid()}`
      expect((await store.workspacesAndOauthBinding(user, otherClient)).bound).toEqual([])

      // Empty clientId (a registered dk_agt_ token has none) never matches any binding.
      expect((await store.workspacesAndOauthBinding(user, "")).bound).toEqual([])
    })
  })

  describe(`${label}: artifacts + versions`, () => {
    it("creates, fetches by short id and internal id, and lists", async () => {
      const a = newArtifact({ title: "Hello World" })
      const created = await store.createArtifact(a)
      expect(created.short_id).toBe(a.short_id)
      expect(await store.getByShortId(a.short_id)).toMatchObject({ id: a.id })
      expect(await store.getArtifactById(a.id)).toMatchObject({ short_id: a.short_id })
      expect(await store.getByShortId("nope")).toBeNull()
      const list = await store.listArtifacts({ orgId: ORG })
      expect(list.some((x) => x.id === a.id)).toBe(true)
      expect(await store.countArtifacts(ORG)).toBeGreaterThan(0)
      // Remix lineage: null unless stamped at create, and round-trips when it is.
      expect(created.derived_from).toBeNull()
      const derived = await store.createArtifact({ ...newArtifact(), derived_from: a.id })
      expect((await store.getArtifactById(derived.id))?.derived_from).toBe(a.id)
    })

    it("appends versions, bumps current_version, lists newest data", async () => {
      const a = await store.createArtifact(newArtifact())
      // updated_at is null until first versioned (read as updated_at ?? created_at).
      expect(a.updated_at).toBeNull()
      const v1 = await store.addVersion(a.id, newVersion({ message: "first" }))
      const v2 = await store.addVersion(a.id, newVersion({ message: "second" }))
      expect(v1.n).toBe(1)
      expect(v2.n).toBe(2)
      const after = await store.getByShortId(a.short_id)
      expect(after?.current_version).toBe(2)
      // A new version sets updated_at (>= create time) — drives recency sort + label.
      expect(after?.updated_at && after.updated_at >= a.created_at).toBe(true)
      expect(await store.listVersions(a.id)).toHaveLength(2)
      expect((await store.getVersion(a.id, 1))?.message).toBe("first")
      expect(await store.getVersion(a.id, 99)).toBeNull()
      if (store.artifactWithVersion) {
        const current = await store.artifactWithVersion(a.short_id)
        expect(current?.artifact).toEqual(after)
        expect(current?.version).toEqual(await store.getVersion(a.id, 2))
        expect((await store.artifactWithVersion(a.short_id, 1))?.version).toEqual(v1)
        expect((await store.artifactWithVersion(a.short_id, 99))?.version).toBeNull()
        expect(await store.artifactWithVersion("nope")).toBeNull()
      }
      if (store.artifactWithVersionData) {
        const empty = await store.artifactWithVersionData(a.short_id, "$map")
        expect(empty?.artifact).toEqual(after)
        expect(empty?.version).toEqual(await store.getVersion(a.id, 2))
        expect(empty?.data).toBeNull()
        expect((await store.artifactWithVersionData(a.short_id, "$map", 99))?.version).toBeNull()
        expect(await store.artifactWithVersionData("nope", "$map")).toBeNull()
      }
    })

    it("appends conditionally, so two writers revising one version cannot both land", async () => {
      const a = await store.createArtifact(newArtifact())
      await store.addVersion(a.id, newVersion({ message: "first" }))
      // Both read version 1 and prepared from it. Only one append may land: the other's
      // content would otherwise supersede it without anyone being told.
      const won = await store.addVersionIfCurrent(a.id, 1, newVersion({ message: "mine" }))
      const lost = await store.addVersionIfCurrent(a.id, 1, newVersion({ message: "theirs" }))
      expect(won?.n).toBe(2)
      expect(lost).toBeNull()
      expect((await store.getByShortId(a.short_id))?.current_version).toBe(2)
      expect((await store.getVersion(a.id, 2))?.message).toBe("mine")
      // The loser writes nothing, and a version that never existed is refused the same way.
      expect(await store.addVersionIfCurrent(a.id, 99, newVersion())).toBeNull()
      expect(await store.listVersions(a.id)).toHaveLength(2)
    })

    it("replaces only the exact current version and clears its derived data", async () => {
      const a = await store.createArtifact(newArtifact())
      const v1 = await store.addVersion(a.id, newVersion({ blob_key: "working-1" }))
      await store.setVersionData(a.id, v1.n, [
        { id: uuid(), slot: "metric", json: "1", size_bytes: 1, gen: 1 },
      ])

      const replaced = await store.replaceCurrentVersion(
        a.id,
        { n: v1.n, blobKey: v1.blob_key },
        newVersion({ blob_key: "working-2", message: "small edit" }),
      )
      expect(replaced).toMatchObject({ n: 1, blob_key: "working-2", message: "small edit" })
      expect(await store.listVersions(a.id)).toHaveLength(1)
      expect(await store.getVersionData(a.id, 1)).toEqual([])

      await expect(
        store.replaceCurrentVersion(
          a.id,
          { n: 1, blobKey: "working-1" },
          newVersion({ blob_key: "stale" }),
        ),
      ).resolves.toBeNull()
      expect((await store.getVersion(a.id, 1))?.blob_key).toBe("working-2")
    })

    it("closes an inline edit session exactly once, and lists the idle ones", async () => {
      const a = await store.createArtifact(newArtifact())
      const v1 = await store.addVersion(
        a.id,
        newVersion({ author_id: "u1", edit_session: "s-1", blob_key: "w-1" }),
      )
      // A save in the same session keeps the version open.
      await store.replaceCurrentVersion(
        a.id,
        { n: 1, blobKey: v1.blob_key },
        newVersion({ author_id: "u1", edit_session: "s-1", blob_key: "w-2" }),
      )
      const later = new Date(Date.now() + 60_000).toISOString()
      expect(await store.listIdleEditSessions(later, 10)).toContainEqual({
        artifact_id: a.id,
        edit_session: "s-1",
      })
      expect(
        (await store.listIdleEditSessions("2000-01-01T00:00:00.000Z", 10)).filter(
          (s) => s.artifact_id === a.id,
        ),
      ).toEqual([])
      // Someone else can't close it; its author closes it once.
      expect(await store.closeEditSession(a.id, "s-1", "u2")).toEqual([])
      const closed = await store.closeEditSession(a.id, "s-1", "u1")
      expect(closed.map((v) => [v.n, v.blob_key, v.edit_session])).toEqual([[1, "w-2", null]])
      expect(await store.closeEditSession(a.id, "s-1")).toEqual([])
      expect(
        (await store.listIdleEditSessions(later, 10)).filter((s) => s.artifact_id === a.id),
      ).toEqual([])
    })

    it("stores and reads a version's facts by name and all-at-once", async () => {
      const a = await store.createArtifact(newArtifact())
      const v = await store.addVersion(a.id, newVersion())
      await store.setVersionData(a.id, v.n, [
        { id: uuid(), slot: "checks", json: `{"pass":44}`, size_bytes: 11, gen: 1 },
        { id: uuid(), slot: "budget", json: "[1,2]", size_bytes: 5, gen: 1 },
      ])
      // All facts, ordered by fact name.
      const all = await store.getVersionData(a.id, v.n)
      expect(all.map((r) => r.slot)).toEqual(["budget", "checks"])
      expect(all[0]?.gen).toBe(1)
      if (store.catchUpRead) {
        const snapshot = await store.catchUpRead(a.id, v.n, v.n)
        expect(snapshot.versions).toEqual([v])
        expect(snapshot.comments).toEqual([])
        expect(snapshot.rounds).toEqual([])
        expect(snapshot.beforeData).toEqual(all)
        expect(snapshot.afterData).toEqual(all)
      }
      if (store.artifactWithVersionData) {
        const joined = await store.artifactWithVersionData(a.short_id, "checks", v.n)
        expect(joined?.artifact).toEqual(await store.getByShortId(a.short_id))
        expect(joined?.version).toEqual(v)
        expect(joined?.data).toEqual(all.find((row) => row.slot === "checks"))
      }
      // One slot by name.
      const one = await store.getVersionData(a.id, v.n, "checks")
      expect(one).toHaveLength(1)
      expect(one[0]?.json).toBe(`{"pass":44}`)
      expect(one[0]?.size_bytes).toBe(11)
      // A missing slot / version ⇒ empty.
      expect(await store.getVersionData(a.id, v.n, "nope")).toEqual([])
      expect(await store.getVersionData(a.id, 999)).toEqual([])
    })

    it("setVersionData replaces a version's facts idempotently (delete-then-insert)", async () => {
      const a = await store.createArtifact(newArtifact())
      const v = await store.addVersion(a.id, newVersion())
      await store.setVersionData(a.id, v.n, [
        { id: uuid(), slot: "x", json: "1", size_bytes: 1, gen: 1 },
      ])
      // Re-extract the same version with a different set — the old rows are gone.
      await store.setVersionData(a.id, v.n, [
        { id: uuid(), slot: "y", json: "2", size_bytes: 1, gen: 1 },
      ])
      const all = await store.getVersionData(a.id, v.n)
      expect(all.map((r) => r.slot)).toEqual(["y"])
      // Empty set clears them entirely.
      await store.setVersionData(a.id, v.n, [])
      expect(await store.getVersionData(a.id, v.n)).toEqual([])
    })

    it("reads one slot across a version range, oldest first, in one query", async () => {
      const a = await store.createArtifact(newArtifact())
      // Five versions, each carrying "checks"; only some carry "other".
      for (let day = 1; day <= 5; day++) {
        const v = await store.addVersion(a.id, newVersion())
        const rows = [
          { id: uuid(), slot: "checks", json: `{"day":${day}}`, size_bytes: 11, gen: 1 },
          ...(day % 2 === 1
            ? [{ id: uuid(), slot: "other", json: `${day}`, size_bytes: 1, gen: 1 }]
            : []),
        ]
        await store.setVersionData(a.id, v.n, rows)
      }

      const all = await store.getVersionDataSeries(a.id, "checks", 1, 5, 100)
      expect(all.map((r) => r.n)).toEqual([1, 2, 3, 4, 5])
      expect(all.map((r) => r.json)).toEqual([1, 2, 3, 4, 5].map((d) => `{"day":${d}}`))
      // Scoped to the named slot only.
      expect((await store.getVersionDataSeries(a.id, "other", 1, 5, 100)).map((r) => r.n)).toEqual([
        1, 3, 5,
      ])
      // Sub-range, and a range covering versions that carry nothing.
      expect((await store.getVersionDataSeries(a.id, "checks", 2, 3, 100)).map((r) => r.n)).toEqual(
        [2, 3],
      )
      expect(await store.getVersionDataSeries(a.id, "nosuch", 1, 5, 100)).toEqual([])
      // The limit bounds the payload and keeps the OLDEST, so paging is predictable.
      expect((await store.getVersionDataSeries(a.id, "checks", 1, 5, 2)).map((r) => r.n)).toEqual([
        1, 2,
      ])
    })

    it("reads one slot across artifacts, and only from each one's CURRENT version", async () => {
      // Two artifacts carry "xchecks"; one of them moves on to a new version, and the
      // cross-artifact read must report the NEW value — reporting a superseded row as the
      // present state is the failure that would make this quietly wrong.
      const a = await store.createArtifact(newArtifact({ title: "Nightly A" }))
      const v1 = await store.addVersion(a.id, newVersion())
      await store.setVersionData(a.id, v1.n, [
        { id: uuid(), slot: "xchecks", json: '{"pass":1}', size_bytes: 11, gen: 1 },
      ])
      const v2 = await store.addVersion(a.id, newVersion())
      await store.setVersionData(a.id, v2.n, [
        { id: uuid(), slot: "xchecks", json: '{"pass":2}', size_bytes: 11, gen: 1 },
      ])
      const b = await store.createArtifact(newArtifact({ title: "Nightly B" }))
      const bv = await store.addVersion(b.id, newVersion())
      await store.setVersionData(b.id, bv.n, [
        { id: uuid(), slot: "xchecks", json: '{"pass":9}', size_bytes: 11, gen: 1 },
        { id: uuid(), slot: "xother", json: "1", size_bytes: 1, gen: 1 },
      ])

      const rows = await store.listFactAcrossArtifacts(ORG, "xchecks")
      const byId = new Map(rows.map((r) => [r.short_id, r]))
      expect(byId.get(a.short_id)?.json).toBe('{"pass":2}') // the current version, not v1
      expect(byId.get(a.short_id)?.n).toBe(v2.n)
      expect(byId.get(b.short_id)?.json).toBe('{"pass":9}')
      await store.setArtifactArchived(b.id, "2026-01-02T00:00:00.000Z")
      expect(
        (await store.listFactAcrossArtifacts(ORG, "xchecks")).map((row) => row.short_id),
      ).not.toContain(b.short_id)
      await store.setArtifactArchived(b.id, null)
      // A fact nobody carries is empty, not an error.
      expect(await store.listFactAcrossArtifacts(ORG, "nosuch")).toEqual([])
      // The limit bounds the payload.
      expect((await store.listFactAcrossArtifacts(ORG, "xchecks", { limit: 1 })).length).toBe(1)
    })

    it("batch-loads selected facts from current artifact versions", async () => {
      const a = await store.createArtifact(newArtifact({ title: "Workflow A" }))
      const old = await store.addVersion(a.id, newVersion())
      await store.setVersionData(a.id, old.n, [
        { id: uuid(), slot: "policy", json: '"old"', size_bytes: 5, gen: 1 },
      ])
      const current = await store.addVersion(a.id, newVersion())
      await store.setVersionData(a.id, current.n, [
        { id: uuid(), slot: "manifest", json: "{}", size_bytes: 2, gen: 1 },
        { id: uuid(), slot: "policy", json: '"current"', size_bytes: 9, gen: 1 },
        { id: uuid(), slot: "unrelated", json: "true", size_bytes: 4, gen: 1 },
      ])
      const b = await store.createArtifact(newArtifact({ title: "Workflow B" }))
      const bv = await store.addVersion(b.id, newVersion())
      await store.setVersionData(b.id, bv.n, [
        { id: uuid(), slot: "policy", json: '"second"', size_bytes: 8, gen: 1 },
      ])

      const rows = await store.currentVersionDataForArtifacts([a.id, b.id], ["manifest", "policy"])
      expect(rows).toHaveLength(3)
      expect(rows.map((row) => [row.artifact_id, row.n, row.slot, row.json])).toEqual(
        expect.arrayContaining([
          [a.id, current.n, "manifest", "{}"],
          [a.id, current.n, "policy", '"current"'],
          [b.id, bv.n, "policy", '"second"'],
        ]),
      )
      expect(await store.currentVersionDataForArtifacts([], ["policy"])).toEqual([])
      expect(await store.currentVersionDataForArtifacts([a.id], [])).toEqual([])
    })

    it("inverts $links into backlinks — candidates the caller confirms, current version only", async () => {
      // The corpus inversion. Every assertion here is a way the scan can be quietly wrong,
      // and quietly wrong is the whole risk: an index that under-reports reads exactly like
      // an artifact nothing links to.
      const target = "tgt99999"
      const linker = await store.createArtifact(newArtifact({ title: "Linker" }))
      const lv = await store.addVersion(linker.id, newVersion())
      await store.setDerivedVersionData(linker.id, lv.n, [
        {
          id: uuid(),
          slot: "$links",
          json: `{"refs":["${target}","zzzz0000"]}`,
          size_bytes: 40,
          gen: 2,
        },
      ])
      // SUPERSEDED: v1 links to the target, v2 does not. The current-version join must drop it.
      const moved = await store.createArtifact(newArtifact({ title: "Moved on" }))
      const mv1 = await store.addVersion(moved.id, newVersion())
      await store.setDerivedVersionData(moved.id, mv1.n, [
        { id: uuid(), slot: "$links", json: `{"refs":["${target}"]}`, size_bytes: 26, gen: 2 },
      ])
      const mv2 = await store.addVersion(moved.id, newVersion())
      await store.setDerivedVersionData(moved.id, mv2.n, [
        { id: uuid(), slot: "$links", json: '{"refs":["zzzz0000"]}', size_bytes: 26, gen: 2 },
      ])
      // NEAR MISSES the quote anchoring must exclude, and the one only the caller's parse
      // can: an unquoted occurrence inside another string is a candidate, not an edge.
      const embedded = await store.createArtifact(newArtifact({ title: "Embedded" }))
      const ev = await store.addVersion(embedded.id, newVersion())
      await store.setDerivedVersionData(embedded.id, ev.n, [
        { id: uuid(), slot: "$links", json: `{"refs":["x${target}y"]}`, size_bytes: 30, gen: 2 },
      ])
      const substring = await store.createArtifact(newArtifact({ title: "Substring" }))
      const sv = await store.addVersion(substring.id, newVersion())
      await store.setDerivedVersionData(substring.id, sv.n, [
        {
          id: uuid(),
          slot: "$links",
          json: `{"refs":["zzzz0000"],"titles":{"${target}":"Some doc"}}`,
          size_bytes: 60,
          gen: 2,
        },
      ])

      const rows = await store.listArtifactsLinkingTo(ORG, target)
      const ids = rows.map((r) => r.short_id)
      expect(ids).toContain(linker.short_id)
      expect(ids).not.toContain(moved.short_id) // superseded, via the current-version join
      expect(ids).not.toContain(embedded.short_id) // "xtgt99999y" is not "tgt99999"
      // The quote anchoring is exact only while $links holds nothing but `refs`. This row is
      // what a FOURTH deriver output looks like — the ref quoted as an object KEY — and it
      // survives the LIKE. It must die on the caller's parse, which is why the store returns
      // `json` and calls these candidates rather than answers.
      const confirmed = rows.filter((r) => (JSON.parse(r.json).refs ?? []).includes(target))
      expect(ids).toContain(substring.short_id)
      expect(confirmed.map((r) => r.short_id)).not.toContain(substring.short_id)

      await store.setArtifactArchived(linker.id, "2026-01-02T00:00:00.000Z")
      expect(
        (await store.listArtifactsLinkingTo(ORG, target)).map((r) => r.short_id),
      ).not.toContain(linker.short_id)
      await store.setArtifactArchived(linker.id, null)

      // CASE: SQLite's LIKE is ASCII case-insensitive and Postgres's is not. Whatever each
      // dialect's candidate set, the confirmed answer must be identical on both.
      const upper = await store.createArtifact(newArtifact({ title: "Upper" }))
      const uv = await store.addVersion(upper.id, newVersion())
      await store.setDerivedVersionData(upper.id, uv.n, [
        { id: uuid(), slot: "$links", json: '{"refs":["TGT99999"]}', size_bytes: 26, gen: 2 },
      ])
      const afterUpper = await store.listArtifactsLinkingTo(ORG, target)
      expect(
        afterUpper
          .filter((r) => (JSON.parse(r.json).refs ?? []).includes(target))
          .map((r) => r.short_id),
      ).not.toContain(upper.short_id)

      // A tombstoned linker is out of the library, so out of the graph.
      await store.setArtifactRemoved(linker.id, new Date().toISOString())
      expect(
        (await store.listArtifactsLinkingTo(ORG, target)).map((r) => r.short_id),
      ).not.toContain(linker.short_id)

      // A self-link is an edge like any other — the deriver records it, so the inversion does.
      const selfy = await store.createArtifact(newArtifact({ title: "Selfy" }))
      const yv = await store.addVersion(selfy.id, newVersion())
      await store.setDerivedVersionData(selfy.id, yv.n, [
        {
          id: uuid(),
          slot: "$links",
          json: `{"refs":["${selfy.short_id}"]}`,
          size_bytes: 30,
          gen: 2,
        },
      ])
      expect(
        (await store.listArtifactsLinkingTo(ORG, selfy.short_id)).map((r) => r.short_id),
      ).toContain(selfy.short_id)

      // gen rides along so the caller can say the index is older than the deriver, and `at`
      // is the artifact's activity time — NOT version_data.created_at, which for a lazily
      // derived row is when the host got round to indexing.
      const self = (await store.listArtifactsLinkingTo(ORG, selfy.short_id))[0]
      expect(self?.gen).toBe(2)
      expect(self?.at).toBeTruthy()
      // Nothing links to an id nobody references; a malformed ref is empty, never a wildcard.
      expect(await store.listArtifactsLinkingTo(ORG, "nosuch99")).toEqual([])
      expect(await store.listArtifactsLinkingTo(ORG, "%")).toEqual([])
      expect((await store.listArtifactsLinkingTo(ORG, target, { limit: 1 })).length).toBe(1)
    })

    it("lists the workspace's slot vocabulary as RAW rows, uncounted, carrying artifact_id", async () => {
      const rows = await store.listWorkspaceFacts(ORG)
      // Deliberately (slot, artifact) pairs rather than counts: the count has to be taken
      // AFTER the caller's visibility gate, so the artifact_id it gates on must survive
      // this far. A pre-aggregated count would already include artifacts the caller may
      // not read, with the evidence needed to correct it thrown away.
      const checks = rows.filter((r) => r.slot === "xchecks")
      expect(new Set(checks.map((r) => r.artifact_id)).size).toBeGreaterThanOrEqual(2)
      expect(rows.filter((r) => r.slot === "xother").length).toBe(1)
      expect(checks[0]?.at).toBeTruthy()
      expect(rows.every((r) => !!r.artifact_id)).toBe(true)
      expect((await store.listWorkspaceFacts(ORG, { limit: 1 })).length).toBe(1)
      const archivedId = checks[0]?.artifact_id
      if (!archivedId) throw new Error("expected an artifact carrying xchecks")
      await store.setArtifactArchived(archivedId, "2026-01-02T00:00:00.000Z")
      expect((await store.listWorkspaceFacts(ORG)).map((r) => r.artifact_id)).not.toContain(
        archivedId,
      )
      await store.setArtifactArchived(archivedId, null)
    })

    it("filters listArtifacts by tag in the query, and still applies the viewer gate", async () => {
      const tagged = await store.createArtifact(newArtifact({ title: "Tagged starter" }))
      const plain = await store.createArtifact(newArtifact({ title: "Plain" }))
      await store.setArtifactTags(tagged.id, ["template"])
      const byTag = (await store.listArtifacts({ orgId: ORG, tag: "Template" })).map((x) => x.id)
      expect(byTag).toContain(tagged.id)
      expect(byTag).not.toContain(plain.id)

      // The tag filter composes with the listing gate: an unlisted, members-only row stays
      // invisible to a non-member viewer. Regression: the gate used to be an `else` of the
      // filter above it.
      const hidden = await store.createArtifact(
        newArtifact({
          title: "Hidden starter",
          listed: "none",
          workspace_access: "none",
          link_role: "none",
        }),
      )
      await store.setArtifactTags(hidden.id, ["template"])
      const forStranger = (
        await store.listArtifacts({ orgId: ORG, tag: "template", viewerId: "stranger" })
      ).map((x) => x.id)
      expect(forStranger).toContain(tagged.id)
      expect(forStranger).not.toContain(hidden.id)
      // A trusted read (no viewer) sees it; a public-only read does not.
      expect(
        (await store.listArtifacts({ orgId: ORG, tag: "template" })).map((x) => x.id),
      ).toContain(hidden.id)
      expect(
        (await store.listArtifacts({ orgId: ORG, tag: "template", publicOnly: true })).map(
          (x) => x.id,
        ),
      ).not.toContain(hidden.id)
    })

    it("filters listArtifacts by artifact title, tag, or collection title and by id set", async () => {
      const a = await store.createArtifact(newArtifact({ title: "Quarterly Report XYZ" }))
      expect((await store.listArtifacts({ q: "quarterly report xyz" })).map((x) => x.id)).toContain(
        a.id,
      )
      await store.setArtifactTags(a.id, ["Finance Planning"])
      expect((await store.listArtifacts({ q: "finance" })).map((x) => x.id)).toContain(a.id)

      const col = await store.createCollection({
        id: uuid(),
        org_id: ORG,
        title: "Board Materials",
        created_by: "amy",
      })
      await store.addCollectionItem(col.id, a.id)
      expect((await store.listArtifacts({ q: "board material" })).map((x) => x.id)).toContain(a.id)
      expect(
        (
          await store.listArtifacts({ q: "board material", collectionSearchViewerId: "stranger" })
        ).map((x) => x.id),
      ).not.toContain(a.id)
      expect(
        (await store.listArtifacts({ q: "board material", collectionSearchViewerId: "amy" })).map(
          (x) => x.id,
        ),
      ).toContain(a.id)

      expect((await store.listArtifacts({ ids: [a.id] })).map((x) => x.id)).toEqual([a.id])
      expect(await store.listArtifacts({ ids: [] })).toEqual([])
    })

    it("setAccess changes the access triple (and sets/clears the password lock)", async () => {
      const a = await store.createArtifact(
        newArtifact({ workspace_access: "none", link_role: "none", listed: "none" }),
      )
      // Fail-closed store defaults when nothing's stamped.
      expect(a.workspace_access).toBe("none")
      expect(a.link_role).toBe("none")
      expect(a.listed).toBe("none")
      // A locked public doc: listed public + a password hash + a world view link.
      await store.setAccess(a.id, "member", "public", "viewer", "hash123")
      expect(await store.getByShortId(a.short_id)).toMatchObject({
        workspace_access: "member",
        listed: "public",
        password_hash: "hash123",
        link_role: "viewer",
      })
      // Unlock it and grant comment: hash cleared, the triple round-trips.
      await store.setAccess(a.id, "member", "public", "commenter", null)
      expect(await store.getByShortId(a.short_id)).toMatchObject({
        listed: "public",
        password_hash: null,
        link_role: "commenter",
      })
      // Editor — the full range.
      await store.setAccess(a.id, "member", "public", "editor", null)
      expect((await store.getByShortId(a.short_id))?.link_role).toBe("editor")
      // Back to invite-only (all off).
      await store.setAccess(a.id, "none", "none", "none", null)
      expect(await store.getByShortId(a.short_id)).toMatchObject({
        workspace_access: "none",
        listed: "none",
        link_role: "none",
      })
    })

    it("the world link is independent of listing — an unlisted artifact carries a live link", async () => {
      const a = await store.createArtifact(
        newArtifact({ workspace_access: "member", link_role: "none", listed: "none" }),
      )
      expect(a.link_role).toBe("none")
      // Unlisted, workspace seats + a world comment link (a shareable draft).
      await store.setAccess(a.id, "member", "none", "commenter", null)
      expect(await store.getByShortId(a.short_id)).toMatchObject({
        listed: "none",
        workspace_access: "member",
        link_role: "commenter",
      })
      // Unlisted, world view link, no workspace access (external-only).
      await store.setAccess(a.id, "none", "none", "viewer", null)
      expect(await store.getByShortId(a.short_id)).toMatchObject({
        listed: "none",
        workspace_access: "none",
        link_role: "viewer",
      })
    })

    it("createArtifact stamps an explicit access triple (the publish() path)", async () => {
      const a = await store.createArtifact(
        newArtifact({ workspace_access: "member", link_role: "commenter", listed: "none" }),
      )
      expect(a.workspace_access).toBe("member")
      expect(a.link_role).toBe("commenter")
      expect(a.listed).toBe("none")
    })

    it("counts storage bytes once per distinct blob (content-addressed)", async () => {
      const a = await store.createArtifact(newArtifact())
      await store.addVersion(a.id, newVersion({ blob_key: "shared", size_bytes: 100 }))
      await store.addVersion(a.id, newVersion({ blob_key: "shared", size_bytes: 100 }))
      await store.addVersion(a.id, newVersion({ blob_key: "other", size_bytes: 50 }))
      // 100 (shared, counted once) + 50 (other) = 150
      expect(await store.storageBytes(ORG)).toBeGreaterThanOrEqual(150)
    })
  })

  describe(`${label}: artifact shared state`, () => {
    it("compare-and-swaps JSON collections and keeps attributed activity", async () => {
      const a = await store.createArtifact(newArtifact())
      expect(await store.getSharedState(a.id, "bugs")).toBeNull()
      expect(await store.countSharedStateKeys(a.id)).toBe(0)
      const first = await store.putSharedState({
        id: uuid(),
        artifact_id: a.id,
        key: "bugs",
        json: `[{"id":"b1","votes":0}]`,
        expected_version: 0,
        updated_by_id: "amy",
        updated_by_name: "Amy",
        updated_at: "2026-01-01T00:00:00.000Z",
      })
      expect(first).toMatchObject({ version: 1, updated_by_id: "amy" })
      expect(await store.countSharedStateKeys(a.id)).toBe(1)

      // A stale writer cannot overwrite the row that won.
      expect(
        await store.putSharedState({
          id: uuid(),
          artifact_id: a.id,
          key: "bugs",
          json: `[]`,
          expected_version: 0,
          updated_by_id: "bob",
          updated_by_name: "Bob",
          updated_at: "2026-01-01T00:00:01.000Z",
        }),
      ).toBeNull()
      const second = await store.putSharedState({
        id: uuid(),
        artifact_id: a.id,
        key: "bugs",
        json: `[{"id":"b1","votes":1}]`,
        expected_version: 1,
        updated_by_id: "bob",
        updated_by_name: "Bob",
        updated_at: "2026-01-01T00:00:01.000Z",
      })
      expect(second).toMatchObject({ version: 2, updated_by_name: "Bob" })

      await store.appendSharedStateActivity({
        id: uuid(),
        artifact_id: a.id,
        key: "bugs",
        version: 2,
        action: "update",
        item_id: "b1",
        actor_id: "bob",
        actor_name: "Bob",
        created_at: "2026-01-01T00:00:01.000Z",
      })
      expect(await store.listSharedStateActivity(a.id, "bugs", 10)).toMatchObject([
        { action: "update", item_id: "b1", actor_id: "bob" },
      ])
      await expect(
        store.appendSharedStateActivity({
          id: uuid(),
          artifact_id: a.id,
          key: "bugs",
          version: 2,
          action: "update",
          item_id: "b1",
          actor_id: "amy",
          actor_name: "Amy",
          created_at: "2026-01-01T00:00:02.000Z",
        }),
      ).rejects.toThrow()
    })

    it("retains only the bounded recent activity feed", async () => {
      const a = await store.createArtifact(newArtifact())
      for (let version = 1; version <= SHARED_STATE_ACTIVITY_LIMIT + 2; version++) {
        await store.appendSharedStateActivity({
          id: uuid(),
          artifact_id: a.id,
          key: "votes",
          version,
          action: "update",
          item_id: "b1",
          actor_id: "amy",
          actor_name: "Amy",
          created_at: new Date(Date.UTC(2026, 0, 1, 0, 0, version)).toISOString(),
        })
      }
      const rows = await store.listSharedStateActivity(
        a.id,
        "votes",
        SHARED_STATE_ACTIVITY_LIMIT + 10,
      )
      expect(rows).toHaveLength(SHARED_STATE_ACTIVITY_LIMIT)
      expect(rows[0]?.version).toBe(SHARED_STATE_ACTIVITY_LIMIT + 2)
      expect(rows.at(-1)?.version).toBe(3)
    })
  })

  describe(`${label}: artifact dynamic data`, () => {
    const slotRow = (artifactId: string, n: number, name: string, json = "{}") => ({
      id: uuid(),
      artifact_id: artifactId,
      n,
      name,
      json,
      revision: 0,
      updated_by_id: "system",
      updated_by_name: "seed",
      updated_at: "2026-01-01T00:00:00.000Z",
    })
    const revisionRow = (artifactId: string, n: number, name: string, revision: number) => ({
      id: uuid(),
      artifact_id: artifactId,
      n,
      name,
      revision,
      json: `{"revision":${revision}}`,
      size_bytes: 16,
      actor_id: "amy",
      actor_name: "Amy",
      note: null,
      created_at: new Date(Date.UTC(2026, 0, 1, 0, 0, revision)).toISOString(),
    })

    it("keeps one slot per version and compare-and-swaps its revision", async () => {
      const a = await store.createArtifact(newArtifact())
      expect(await store.listDynamicSlots(a.id, 1)).toEqual([])
      const seeded = await store.insertDynamicSlot(slotRow(a.id, 1, "results", `{"seed":true}`))
      expect(seeded).toMatchObject({ n: 1, name: "results", revision: 0 })
      // A replayed seed (the same version bump running twice) changes nothing.
      expect(await store.insertDynamicSlot(slotRow(a.id, 1, "results", `{"seed":2}`))).toBeNull()
      expect(await store.countDynamicSlots(a.id, 1)).toBe(1)
      expect(await store.countDynamicSlots(a.id, 2)).toBe(0)
      // Internal dynamic rows reuse shared_state without consuming the public key quota.
      expect(await store.countSharedStateKeys(a.id)).toBe(0)

      const write = {
        artifact_id: a.id,
        n: 1,
        name: "results",
        json: `{"acc":0.9}`,
        updated_by_id: "bob",
        updated_by_name: "Bob",
        updated_at: "2026-01-01T00:00:01.000Z",
      }
      const first = await store.updateDynamicSlot({ ...write, expected_revision: 0 })
      expect(first).toMatchObject({ revision: 1, json: `{"acc":0.9}`, updated_by_name: "Bob" })
      // A stale writer cannot overwrite the row that won.
      expect(await store.updateDynamicSlot({ ...write, expected_revision: 0 })).toBeNull()
      expect((await store.getDynamicSlot(a.id, 1, "results"))?.revision).toBe(1)
      // Another version's slot with the same name is a different row.
      await store.insertDynamicSlot(slotRow(a.id, 2, "results", `{"acc":0.9}`))
      expect((await store.listDynamicSlots(a.id, 2)).map((s) => s.revision)).toEqual([0])
      expect((await store.getDynamicSlot(a.id, 1, "results"))?.json).toBe(`{"acc":0.9}`)

      await store.deleteDynamicSlot(a.id, 2, "results")
      expect(await store.getDynamicSlot(a.id, 2, "results")).toBeNull()
      expect(await store.getDynamicSlot(a.id, 1, "results")).not.toBeNull()
    })

    it("applies a head-only write only while its version is still current", async () => {
      const a = await store.createArtifact(newArtifact())
      const head = (await store.addVersion(a.id, newVersion())).n
      const write = {
        artifact_id: a.id,
        n: head,
        name: "results",
        json: `{"acc":0.9}`,
        size_bytes: 11,
        updated_by_id: "bob",
        updated_by_name: "Bob",
        updated_at: "2026-01-01T00:00:01.000Z",
      }
      // At the head, the guarded create, update and delete all apply.
      expect(
        await store.insertDynamicSlot(slotRow(a.id, head, "results"), { head_only: true }),
      ).toMatchObject({ n: head, revision: 0 })
      expect(
        await store.updateDynamicSlot({ ...write, expected_revision: 0, head_only: true }),
      ).toMatchObject({ revision: 1 })
      await store.insertDynamicSlot(slotRow(a.id, head, "extra"))
      expect(await store.deleteDynamicSlot(a.id, head, "extra", { head_only: true })).toBe(true)

      // The next version freezes this one for guarded writes, and only for them: the seed
      // pass still inserts rows for the version it was handed.
      await store.addVersion(a.id, newVersion())
      expect(
        await store.updateDynamicSlot({ ...write, expected_revision: 1, head_only: true }),
      ).toBeNull()
      expect((await store.getDynamicSlot(a.id, head, "results"))?.revision).toBe(1)
      expect(
        await store.insertDynamicSlot(slotRow(a.id, head, "late"), { head_only: true }),
      ).toBeNull()
      expect(await store.getDynamicSlot(a.id, head, "late")).toBeNull()
      expect(await store.deleteDynamicSlot(a.id, head, "results", { head_only: true })).toBe(false)
      expect(await store.getDynamicSlot(a.id, head, "results")).not.toBeNull()
      expect(await store.insertDynamicSlot(slotRow(a.id, head, "late"))).not.toBeNull()
      expect(await store.deleteDynamicSlot(a.id, head, "late")).toBe(true)
      expect(await store.deleteDynamicSlot(a.id, head, "late")).toBe(false)
      // The new head takes guarded writes as before.
      expect(
        await store.insertDynamicSlot(slotRow(a.id, head + 1, "results"), { head_only: true }),
      ).not.toBeNull()
      expect(await store.deleteDynamicSlot(a.id, head + 1, "results", { head_only: true })).toBe(
        true,
      )
    })

    it("retains the seed plus the bounded recent revisions", async () => {
      const a = await store.createArtifact(newArtifact())
      for (let revision = 0; revision <= DYNAMIC_REVISION_LIMIT + 2; revision++)
        await store.appendDynamicRevision(revisionRow(a.id, 1, "results", revision))
      const rows = await store.listDynamicRevisions(a.id, 1, "results", DYNAMIC_REVISION_LIMIT + 10)
      expect(rows).toHaveLength(DYNAMIC_REVISION_LIMIT + 1)
      expect(rows[0]?.revision).toBe(DYNAMIC_REVISION_LIMIT + 2)
      expect(rows.at(-2)?.revision).toBe(3)
      expect(rows.at(-1)?.revision).toBe(0)
      await expect(
        store.appendDynamicRevision(revisionRow(a.id, 1, "results", 0)),
      ).rejects.toThrow()
    })

    it("clears slots and revisions with the artifact", async () => {
      const a = await store.createArtifact(newArtifact())
      await store.insertDynamicSlot(slotRow(a.id, 1, "results"))
      await store.appendDynamicRevision(revisionRow(a.id, 1, "results", 0))
      await store.deleteArtifact(a.id)
      expect(await store.listDynamicSlots(a.id, 1)).toEqual([])
      expect(await store.listDynamicRevisions(a.id, 1, "results", 5)).toEqual([])
    })
  })

  describe(`${label}: listArtifacts sort modes`, () => {
    // Space the creations far enough apart to land on DISTINCT created_at values.
    // This was 2ms, which is under the timer granularity of some virtualized
    // hosts: on a 16-vCPU CI runner two rows inserted 2ms apart came back with the
    // SAME timestamp, so `created` fell through to its `id` tiebreak — and since
    // ids are random uuids, the expected order then held or didn't by luck.
    // Nothing was wrong with the store; that tiebreak is exactly what keeps
    // production ordering deterministic under a tie. The test simply needs
    // distinct instants, and created_at is stamped by the store's own SQL default,
    // so wall-clock spacing is the only lever available. 25ms clears any plausible
    // tick and costs 75ms across the whole test.
    const tick = () => new Promise((r) => setTimeout(r, 25))

    it("orders by each mode (title sort case-insensitive + null-safe) and paginates the keyset", async () => {
      const org = `org_sort_${uuid()}`
      // Titles chosen so case-SENSITIVE byte order (B=66 < a=97) would rank "Banana" before
      // "apple", but the store's lower() ranks "apple" first — the az/za assertions only hold if
      // lower(coalesce(title,'')) is actually applied. `nullish` has a null title to exercise
      // coalesce(title,'') (sorts as "" → first under az) deterministically on both dialects.
      const banana = await store.createArtifact(newArtifact({ org_id: org, title: "Banana" }))
      await tick()
      const apple = await store.createArtifact(newArtifact({ org_id: org, title: "apple" }))
      await tick()
      const cherry = await store.createArtifact(newArtifact({ org_id: org, title: "cherry" }))
      await tick()
      const nullish = await store.createArtifact(newArtifact({ org_id: org, title: null }))
      // updated_at: distinct + independent of created order (banana oldest-created but
      // newest-updated); nullish left versionless (updated_at null → coalesces to its created_at).
      await store.setArtifactUpdatedAt(banana.id, "2030-01-01T00:00:00.000Z")
      await store.setArtifactUpdatedAt(apple.id, "2029-01-01T00:00:00.000Z")
      await store.setArtifactUpdatedAt(cherry.id, "2028-01-01T00:00:00.000Z")

      const ids = async (sort: SortMode) =>
        (await store.listArtifacts({ orgId: org, sort })).map((a) => a.id)

      // updated: banana(2030) > apple(2029) > cherry(2028) > nullish(its created_at, ~now < 2028).
      expect(await ids("updated")).toEqual([banana.id, apple.id, cherry.id, nullish.id])
      expect(await ids("updated-asc")).toEqual([nullish.id, cherry.id, apple.id, banana.id])
      // created (the store-side default) ignores versions: newest-created first.
      expect(await ids("created")).toEqual([nullish.id, cherry.id, apple.id, banana.id])
      // az: lower(coalesce(title,'')) → "" (nullish), "apple", "banana", "cherry". A case-sensitive
      // sort would rank "Banana"(66) before "apple"(97); this order proves it does not.
      expect(await ids("az")).toEqual([nullish.id, apple.id, banana.id, cherry.id])
      expect(await ids("za")).toEqual([cherry.id, banana.id, apple.id, nullish.id])

      // Keyset pagination under az across a page boundary reassembles the full set, no dup/gap.
      const p1 = await store.listArtifacts({ orgId: org, sort: "az", limit: 2 })
      const lastOfP1 = p1[p1.length - 1]
      const p2 = await store.listArtifacts({
        orgId: org,
        sort: "az",
        limit: 2,
        cursor: { key: lastOfP1.title ?? "", id: lastOfP1.id },
      })
      expect([...p1, ...p2].map((a) => a.id)).toEqual([nullish.id, apple.id, banana.id, cherry.id])
    })

    it("paginates title sort with no drop/dup, including a non-ASCII-uppercase title", async () => {
      const org = `org_sort_i18n_${uuid()}`
      // SQLite's lower() is ASCII-only (leaves Ü); the cursor key must be lowered by the same
      // engine as the ORDER BY or this row is dropped/duplicated at a page boundary.
      for (const t of ["Banana", "apple", "Über", "cherry", null]) {
        await store.createArtifact(newArtifact({ org_id: org, title: t }))
        await tick()
      }
      const full = (await store.listArtifacts({ orgId: org, sort: "az" })).map((a) => a.id)
      const walked: string[] = []
      let cursor: { key: string; id: string } | undefined
      for (let guard = 0; guard < 12; guard++) {
        const page = await store.listArtifacts({ orgId: org, sort: "az", limit: 1, cursor })
        if (page.length === 0) break
        walked.push(...page.map((a) => a.id))
        const last = page[page.length - 1]
        cursor = { key: last.title ?? "", id: last.id }
      }
      expect(walked).toEqual(full)
    })

    it("names the version bump as the newest work (the default's whole point)", async () => {
      const org = `org_bump_${uuid()}`
      const older = await store.createArtifact(newArtifact({ org_id: org, title: "older" }))
      await tick()
      const newer = await store.createArtifact(newArtifact({ org_id: org, title: "newer" }))
      // `older` is created first but gets a brand-new version → newest work.
      await store.setArtifactUpdatedAt(older.id, "2031-01-01T00:00:00.000Z")

      const updated = (await store.listArtifacts({ orgId: org, sort: "updated" })).map((a) => a.id)
      const created = (await store.listArtifacts({ orgId: org, sort: "created" })).map((a) => a.id)
      expect(updated).toEqual([older.id, newer.id]) // version bump wins
      expect(created).toEqual([newer.id, older.id]) // created ignores the bump
    })

    it("revised: re-versioned docs sort as one block above never-revised uploads", async () => {
      const org = `org_revised_${uuid()}`
      // Two genuinely revised docs (current_version >= 2), with controlled revise times.
      const reviseOld = await store.createArtifact(
        newArtifact({ org_id: org, title: "revise-old" }),
      )
      await store.addVersion(reviseOld.id, newVersion())
      await store.addVersion(reviseOld.id, newVersion())
      const reviseNew = await store.createArtifact(
        newArtifact({ org_id: org, title: "revise-new" }),
      )
      await store.addVersion(reviseNew.id, newVersion())
      await store.addVersion(reviseNew.id, newVersion())
      await store.setArtifactUpdatedAt(reviseOld.id, "2028-01-01T00:00:00.000Z")
      await store.setArtifactUpdatedAt(reviseNew.id, "2029-01-01T00:00:00.000Z")
      // A never-revised v1 upload with a DECEPTIVELY-new updated_at, and a versionless stub.
      const freshUpload = await store.createArtifact(newArtifact({ org_id: org, title: "fresh" }))
      await store.addVersion(freshUpload.id, newVersion()) // current_version = 1 (not revised)
      await store.setArtifactUpdatedAt(freshUpload.id, "2030-01-01T00:00:00.000Z")
      const stub = await store.createArtifact(newArtifact({ org_id: org, title: "stub" })) // v0

      const revisedIds = (await store.listArtifacts({ orgId: org, sort: "revised" })).map(
        (a) => a.id,
      )
      // Revised block first (newest revision first), then the never-revised uploads by activity.
      // freshUpload's 2030 stamp does NOT float it above the revised docs — it was never revised.
      expect(revisedIds).toEqual([reviseNew.id, reviseOld.id, freshUpload.id, stub.id])

      // Keyset pagination under `revised` reassembles that order one row at a time, no drop/dup.
      const walked: string[] = []
      let cursor: { key: string; id: string } | undefined
      for (let guard = 0; guard < 8; guard++) {
        const page = await store.listArtifacts({ orgId: org, sort: "revised", limit: 1, cursor })
        if (page.length === 0) break
        walked.push(...page.map((a) => a.id))
        const last = page[page.length - 1]
        const flag = last.current_version >= 2 ? "1:" : "0:"
        cursor = { key: `${flag}${last.updated_at ?? last.created_at}`, id: last.id }
      }
      expect(walked).toEqual(revisedIds)
    })
  })

  describe(`${label}: unlisted listings (the draft state)`, () => {
    it("shows unlisted rows to their members only — the owner's drafts stay theirs", async () => {
      const owner = `u_pv_owner_${uuid()}`
      const other = `u_pv_other_${uuid()}`
      const org = `${ORG}_pv_${uuid()}`
      const draft = await store.createArtifact(
        newArtifact({
          org_id: org,
          listed: "none",
          link_role: "none",
          workspace_access: "member",
          title: "Agent Draft Alpha",
        }),
      )
      await store.setArtifactMember({
        id: uuid(),
        artifact_id: draft.id,
        user_id: owner,
        role: "owner",
      })
      const listed = await store.createArtifact(
        newArtifact({ org_id: org, listed: "workspace", link_role: "none", title: "Team Doc" }),
      )

      // The owner sees their draft in an ordinary listing; a teammate never does —
      // not in the list, not via title search.
      const ownersView = (await store.listArtifacts({ orgId: org, viewerId: owner })).map(
        (x) => x.id,
      )
      expect(ownersView).toContain(draft.id)
      expect(ownersView).toContain(listed.id)
      const othersView = (await store.listArtifacts({ orgId: org, viewerId: other })).map(
        (x) => x.id,
      )
      expect(othersView).not.toContain(draft.id)
      expect(othersView).toContain(listed.id)
      expect(
        (await store.listArtifacts({ orgId: org, viewerId: other, q: "agent draft" })).map(
          (x) => x.id,
        ),
      ).toEqual([])

      // A trusted caller (no viewerId — operator/internal) still sees everything.
      expect((await store.listArtifacts({ orgId: org })).map((x) => x.id)).toContain(draft.id)
      // publicOnly (anonymous listings) never shows it.
      expect(
        (await store.listArtifacts({ orgId: org, publicOnly: true })).map((x) => x.id),
      ).not.toContain(draft.id)
    })

    it("keeps unlisted work off profiles, even across a shared workspace", async () => {
      const author = `u_pv_author_${uuid()}`
      const org = `${ORG}_pv_pp_${uuid()}`
      const draft = await store.createArtifact(
        newArtifact({ org_id: org, listed: "none", link_role: "none" }),
      )
      await store.addVersion(draft.id, newVersion({ author: "Author", author_id: author }))
      const works = await store.listUserWorks(author, [], { visibleOrgIds: [org] })
      expect(works.map((a) => a.id)).not.toContain(draft.id)
    })
  })

  describe(`${label}: historical imported-author attribution`, () => {
    it("preserves historical GitHub attribution until a normal edit becomes current", async () => {
      const a = await store.createArtifact(newArtifact())
      const v1 = await store.addVersion(
        a.id,
        newVersion({
          author: "Ada Lovelace",
          author_login: "ada",
          author_avatar: "https://avatars/ada.png",
          author_gh_id: "4242",
        }),
      )
      // The version row carries the full GitHub author…
      expect(v1).toMatchObject({
        author: "Ada Lovelace",
        author_login: "ada",
        author_avatar: "https://avatars/ada.png",
        author_gh_id: "4242",
      })
      // …and it's denormalized onto the artifact as the current author.
      expect(await store.getByShortId(a.short_id)).toMatchObject({
        author_name: "Ada Lovelace",
        author_login: "ada",
        author_avatar: "https://avatars/ada.png",
        author_gh_id: "4242",
      })

      // A later edit with no GitHub identity overwrites the current author and clears
      // the GitHub fields (the `?? null` denormalization branches).
      await store.addVersion(a.id, newVersion({ author: "bob" }))
      expect(await store.getByShortId(a.short_id)).toMatchObject({
        author_name: "bob",
        author_login: null,
        author_avatar: null,
        author_gh_id: null,
      })
      // The historical v1 keeps its own author; v2 has none.
      expect((await store.getVersion(a.id, 1))?.author_login).toBe("ada")
      expect((await store.getVersion(a.id, 2))?.author_login).toBeNull()
    })

    it("filters artifacts by author login (case-insensitive, org-scoped)", async () => {
      const mine = await store.createArtifact(newArtifact())
      await store.addVersion(mine.id, newVersion({ author: "Ada", author_login: "ada" }))
      expect(await store.artifactIdsByAuthor(ORG, "ada")).toContain(mine.id)
      expect(await store.artifactIdsByAuthor(ORG, "ADA")).toContain(mine.id) // case-insensitive
      expect(await store.artifactIdsByAuthor(ORG, "grace")).not.toContain(mine.id) // other login
      expect(await store.artifactIdsByAuthor(`${ORG}_other`, "ada")).not.toContain(mine.id) // other org
    })

    it("filters + counts artifacts by owner row (the library's Created-by-me filter)", async () => {
      const me = `u_owned_${uuid()}`
      const someoneElse = `u_owned_other_${uuid()}`
      const org = `${ORG}_owned_${uuid()}`
      const mine = await store.createArtifact(
        newArtifact({ org_id: org, listed: "none", link_role: "none", author_id: me }),
      )
      await store.setArtifactMember({
        id: uuid(),
        artifact_id: mine.id,
        user_id: me,
        role: "owner",
      })
      const theirs = await store.createArtifact(
        newArtifact({
          org_id: org,
          listed: "workspace",
          link_role: "none",
          author_id: someoneElse,
        }),
      )
      await store.setArtifactMember({
        id: uuid(),
        artifact_id: theirs.id,
        user_id: someoneElse,
        role: "owner",
      })
      // A non-owner share row must NOT put someone else's doc under "Created by me".
      await store.setArtifactMember({
        id: uuid(),
        artifact_id: theirs.id,
        user_id: me,
        role: "editor",
      })
      expect(await store.artifactIdsOwnedBy(org, me)).toEqual([mine.id])
      expect(await store.artifactIdsOwnedBy(org, someoneElse)).toEqual([theirs.id])
      expect(await store.countOwnedBy(org, me)).toBe(1)
      expect(await store.countOwnedBy(org, someoneElse)).toBe(1)
      // The listing narrow (the not-in-a-feed pending badge).
      expect(await store.countOwnedBy(org, me, "none")).toBe(1)
      expect(await store.countOwnedBy(org, me, "workspace")).toBe(0)
      // Scoped to the workspace — an owner row elsewhere doesn't leak in.
      expect(await store.countOwnedBy(`${org}_other`, me)).toBe(0)
    })

    it("keeps Created-by-me stable across republishes by others (owner row, not author_id)", async () => {
      // The exact flows that broke the author_id-keyed filter: a teammate
      // republishes your doc, then CI republishes with no author at all. The
      // artifact's denormalized author_id moves (to them, then to null) — the
      // owner row doesn't, and the filter keys on the row.
      const me = `u_owned_stable_${uuid()}`
      const org = `${ORG}_owned_stable_${uuid()}`
      const a = await store.createArtifact(
        newArtifact({ org_id: org, listed: "none", link_role: "none", author_id: me }),
      )
      await store.setArtifactMember({ id: uuid(), artifact_id: a.id, user_id: me, role: "owner" })

      await store.addVersion(
        a.id,
        newVersion({ author: "Teammate", author_id: `u_other_${uuid()}` }),
      )
      expect(await store.artifactIdsOwnedBy(org, me)).toEqual([a.id])

      await store.addVersion(a.id, newVersion({ author: "ci", author_id: null }))
      expect((await store.getArtifactById(a.id))?.author_id).toBeNull() // the denorm moved…
      expect(await store.artifactIdsOwnedBy(org, me)).toEqual([a.id]) // …the filter didn't
      expect(await store.countOwnedBy(org, me, "none")).toBe(1)
    })
  })

  describe(`${label}: comments + threads`, () => {
    it("creates comments, filters by state, resolves a whole thread", async () => {
      const a = await store.createArtifact(newArtifact())
      const thread = uuid()
      const c = await store.createComment({
        id: uuid(),
        artifact_id: a.id,
        thread_id: thread,
        base_version: 1,
        body_md: "nice",
        author: "amy",
      })
      expect(await store.getComment(c.id)).toMatchObject({ body_md: "nice" })
      expect(await store.listComments(a.id)).toHaveLength(1)
      const edited = await store.updateComment(c.id, { body_md: "edited" })
      expect(edited?.body_md).toBe("edited")
      const n = await store.setThreadState(a.id, thread, "resolved")
      expect(n).toBe(1)
      expect(await store.listComments(a.id, { state: "open" })).toHaveLength(0)
      expect(await store.listComments(a.id, { state: "resolved" })).toHaveLength(1)
    })

    it("computes per-artifact comment signals for a viewer (open threads, mentions, participation)", async () => {
      const me = `u_${uuid()}`
      const other = `u_${uuid()}`
      const a = await store.createArtifact(newArtifact())
      const mention = JSON.stringify({ mentions: [{ id: me, name: "Me" }] })
      // t1: OPEN, authored by other, @mentions me → mentions_me.
      const c1 = await store.createComment({
        id: uuid(),
        artifact_id: a.id,
        thread_id: "t1",
        base_version: 1,
        body_md: "hi",
        author: "other",
        author_id: other,
      })
      await store.updateComment(c1.id, { meta: mention })
      // t2: OPEN, authored by me → i_participated.
      await store.createComment({
        id: uuid(),
        artifact_id: a.id,
        thread_id: "t2",
        base_version: 1,
        body_md: "mine",
        author: "me",
        author_id: me,
      })
      // t3: RESOLVED, mentions me → must NOT count (only open threads signal).
      const c3 = await store.createComment({
        id: uuid(),
        artifact_id: a.id,
        thread_id: "t3",
        base_version: 1,
        body_md: "done",
        author: "other",
        author_id: other,
      })
      await store.updateComment(c3.id, { meta: mention })
      await store.setThreadState(a.id, "t3", "resolved")

      // The viewer sees 2 open threads, is mentioned, and participated.
      const sig = (await store.commentSignals([a.id], me))[a.id]
      expect(sig).toEqual({ open_threads: 2, mentions_me: true, i_participated: true })
      // An anonymous viewer gets the thread count but no personal flags.
      const anon = (await store.commentSignals([a.id], null))[a.id]
      expect(anon).toEqual({ open_threads: 2, mentions_me: false, i_participated: false })
      // Empty input ⇒ {}; an artifact with no comments has no entry.
      expect(await store.commentSignals([], me)).toEqual({})
      const blank = await store.createArtifact(newArtifact())
      expect((await store.commentSignals([blank.id], me))[blank.id]).toBeUndefined()
    })
  })

  describe(`${label}: shares, favorites, tags`, () => {
    it("sets and removes a per-artifact member (share)", async () => {
      const a = await store.createArtifact(newArtifact())
      await store.setArtifactMember({
        id: uuid(),
        artifact_id: a.id,
        user_id: "bob",
        role: "editor",
      })
      expect(await store.getArtifactMember(a.id, "bob")).toMatchObject({ role: "editor" })
      expect(await store.listArtifactMembers(a.id)).toHaveLength(1)
      await store.removeArtifactMember(a.id, "bob")
      expect(await store.getArtifactMember(a.id, "bob")).toBeNull()
    })

    it("treats collaborator rows, but not owner rows, as cross-workspace shares", async () => {
      const a = await store.createArtifact(newArtifact({ author_id: "amy" }))
      await store.setArtifactMember({
        id: uuid(),
        artifact_id: a.id,
        user_id: "bob",
        role: "owner",
      })
      expect(await store.artifactIdsSharedWith("bob")).not.toContain(a.id)
      await store.setArtifactMember({
        id: uuid(),
        artifact_id: a.id,
        user_id: "bob",
        role: "editor",
      })
      expect(await store.artifactIdsSharedWith("bob")).toContain(a.id)
    })

    it("stars + unstars an artifact", async () => {
      const a = await store.createArtifact(newArtifact())
      await store.setFavorite(a.id, "amy")
      expect(await store.listUserFavoriteIds("amy")).toContain(a.id)
      await store.removeFavorite(a.id, "amy")
      expect(await store.listUserFavoriteIds("amy")).not.toContain(a.id)
    })

    it("stars + unstars a collection, per user and idempotently", async () => {
      const col = await store.createCollection({
        id: uuid(),
        org_id: ORG,
        title: "Q3 planning",
        created_by: "amy",
      })
      await store.setCollectionFavorite(col.id, "amy")
      // Starring twice must not throw or double-insert — the rail reads this list
      // directly, so a duplicate would render the same row twice.
      await store.setCollectionFavorite(col.id, "amy")
      expect(await store.listUserFavoriteCollectionIds("amy")).toEqual([col.id])

      // A star is per user: amy's must not appear for bob.
      expect(await store.listUserFavoriteCollectionIds("bob")).not.toContain(col.id)

      await store.removeCollectionFavorite(col.id, "amy")
      expect(await store.listUserFavoriteCollectionIds("amy")).not.toContain(col.id)
      // Removing again is a no-op rather than an error.
      await store.removeCollectionFavorite(col.id, "amy")
    })

    it("reports the collections a user has worked in, and only those", async () => {
      const worked = await store.createCollection({
        id: uuid(),
        org_id: ORG,
        title: "Worked in",
        created_by: "amy",
      })
      const untouched = await store.createCollection({
        id: uuid(),
        org_id: ORG,
        title: "Never touched",
        created_by: "amy",
      })
      const a1 = await store.createArtifact(newArtifact())
      const a2 = await store.createArtifact(newArtifact())
      await store.addCollectionItem(worked.id, a1.id)
      await store.addCollectionItem(untouched.id, a2.id)

      const since = new Date(Date.now() - 30 * 86400_000).toISOString()
      // Nothing done yet. Creating a collection auto-adds you as its owner, and that
      // must NOT count — otherwise every shelf you ever made reads as active forever.
      expect(await store.collectionsWorkedIn("amy", ORG, since)).toEqual([])

      // A comment is a deliberate act, and it carries a stable author id — and the read
      // reports WHEN, because the digest orders your shelves by your own latest touch.
      await store.createComment({
        id: uuid(),
        artifact_id: a1.id,
        thread_id: uuid(),
        base_version: 1,
        body_md: "looks right",
        author: "Amy",
        author_id: "amy",
      })
      const worked1 = await store.collectionsWorkedIn("amy", ORG, since)
      expect(worked1.map((w) => w.id)).toEqual([worked.id])
      expect(typeof worked1[0]?.at).toBe("string")

      // Someone else's comment is not your activity.
      expect(await store.collectionsWorkedIn("bob", ORG, since)).toEqual([])

      // The window is real: an act older than `since` does not count.
      const future = new Date(Date.now() + 60_000).toISOString()
      expect(await store.collectionsWorkedIn("amy", ORG, future)).toEqual([])
    })

    it("reports each artifact's collections in one batched read", async () => {
      // The grouped-by-collection list groups on this. It must agree with the per-artifact
      // method the detail route uses — one is the batched face of the other, and a listing
      // that disagreed with the document you opened would be worse than no grouping.
      const one = await store.createCollection({
        id: uuid(),
        org_id: ORG,
        title: "One",
        created_by: "amy",
      })
      const two = await store.createCollection({
        id: uuid(),
        org_id: ORG,
        title: "Two",
        created_by: "amy",
      })
      const filedTwice = await store.createArtifact(newArtifact())
      const filedOnce = await store.createArtifact(newArtifact())
      const unfiled = await store.createArtifact(newArtifact())
      await store.addCollectionItem(one.id, filedTwice.id)
      await store.addCollectionItem(two.id, filedTwice.id)
      await store.addCollectionItem(one.id, filedOnce.id)

      const map = await store.collectionsForArtifacts([filedTwice.id, filedOnce.id, unfiled.id])
      // Membership is not exclusive, and the list view shows such an artifact under both.
      expect([...(map[filedTwice.id] ?? [])].sort()).toEqual([one.id, two.id].sort())
      expect(map[filedOnce.id]).toEqual([one.id])
      // Absent, not an empty array — the caller distinguishes "no collections" by absence.
      expect(map[unfiled.id]).toBeUndefined()
      expect(await store.collectionsForArtifacts([])).toEqual({})
      // Scoped to the page asked for. Without the id filter every assertion above still
      // passes while the query returns the whole table — right answers, ruinous read.
      expect(Object.keys(map).sort()).toEqual([filedOnce.id, filedTwice.id].sort())

      // Agrees with the single-artifact method it batches.
      for (const id of [filedTwice.id, filedOnce.id, unfiled.id])
        expect([...(map[id] ?? [])].sort(), `collections for ${id}`).toEqual(
          [...(await store.collectionIdsForArtifact(id))].sort(),
        )
    })

    it("previews a collection's newest artifacts, batched and capped", async () => {
      const shelf = await store.createCollection({
        id: uuid(),
        org_id: ORG,
        title: "Shelf",
        created_by: "amy",
      })
      const other = await store.createCollection({
        id: uuid(),
        org_id: ORG,
        title: "Other shelf",
        created_by: "amy",
      })
      // Five artifacts, oldest first, so the newest-first order is unambiguous.
      const made = []
      for (let i = 0; i < 5; i++) {
        const a = await store.createArtifact(
          newArtifact({ title: `Doc ${i}`, updated_at: `2026-01-0${i + 1}T00:00:00.000Z` }),
        )
        await store.addCollectionItem(shelf.id, a.id)
        made.push(a)
      }
      const lone = await store.createArtifact(newArtifact({ title: "Lone" }))
      await store.addCollectionItem(other.id, lone.id)

      const previews = await store.collectionPreviews([shelf.id, other.id], 3)
      // Capped per collection, newest first — the strip is a preview, not a listing.
      expect(previews[shelf.id]?.map((p) => p.short_id)).toEqual([
        made[4].short_id,
        made[3].short_id,
        made[2].short_id,
      ])
      // One call covers every collection on screen.
      expect(previews[other.id]?.map((p) => p.short_id)).toEqual([lone.short_id])

      // A deleted artifact leaves the strip — the shelf must not show a cover that
      // 404s when you click it.
      await store.setArtifactRemoved(made[4].id, new Date().toISOString())
      expect(previews[shelf.id]?.[0]?.short_id).toBe(made[4].short_id)
      const after = await store.collectionPreviews([shelf.id], 3)
      expect(after[shelf.id]?.map((p) => p.short_id)).toEqual([
        made[3].short_id,
        made[2].short_id,
        made[1].short_id,
      ])
      // …and the COUNT agrees with the strip: item rows for tombstoned artifacts do not
      // count. "3 artifacts" over an empty shelf was the count lying about what opening
      // the collection actually shows (a PR-preview teardown tombstones the artifacts
      // but keeps the collection_item rows).
      const counted = (await store.listCollections(ORG)).find((c) => c.id === shelf.id)
      expect(counted?.count).toBe(4)

      // An empty collection is absent rather than an empty array, and no ids means no
      // query at all.
      const empty = await store.createCollection({
        id: uuid(),
        org_id: ORG,
        title: "Empty",
        created_by: "amy",
      })
      expect((await store.collectionPreviews([empty.id], 3))[empty.id]).toBeUndefined()
      expect(await store.collectionPreviews([], 3)).toEqual({})
    })

    it("scopes starred collections to a workspace when one is given", async () => {
      const here = await store.createCollection({
        id: uuid(),
        org_id: ORG,
        title: "This workspace",
        created_by: "amy",
      })
      const elsewhere = await store.createCollection({
        id: uuid(),
        org_id: `org_${uuid()}`,
        title: "Another workspace",
        created_by: "amy",
      })
      await store.setCollectionFavorite(here.id, "amy")
      await store.setCollectionFavorite(elsewhere.id, "amy")

      // Unscoped: both, because the caller asked for every star this user holds.
      const all = await store.listUserFavoriteCollectionIds("amy")
      expect(all).toEqual(expect.arrayContaining([here.id, elsewhere.id]))

      // Scoped: only this workspace's — the rail must not show a star from a
      // workspace you have switched away from.
      const scoped = await store.listUserFavoriteCollectionIds("amy", ORG)
      expect(scoped).toContain(here.id)
      expect(scoped).not.toContain(elsewhere.id)
    })

    it("replaces a tag set and resolves ids/counts by tag", async () => {
      const a = await store.createArtifact(newArtifact())
      await store.setArtifactTags(a.id, ["alpha", "beta"])
      expect((await store.tagsForArtifacts([a.id]))[a.id]?.sort()).toEqual(["alpha", "beta"])
      expect(await store.artifactIdsByTag("alpha")).toContain(a.id)
      expect((await store.tagCounts(ORG)).find((t) => t.tag === "alpha")?.count).toBeGreaterThan(0)
      // Replacing drops the old tags.
      await store.setArtifactTags(a.id, ["alpha"])
      expect(await store.artifactIdsByTag("beta")).not.toContain(a.id)
    })
  })

  describe(`${label}: list enrichment (the batched decoration call)`, () => {
    it("matches the individual queries it batches, per artifact", async () => {
      const me = `u_${uuid()}`
      const a = await store.createArtifact(newArtifact())
      const b = await store.createArtifact(newArtifact())
      // a: tags, a ready preview, views, an open comment thread, a share.
      await store.setArtifactTags(a.id, ["beta", "alpha"])
      await store.addVersion(a.id, newVersion())
      await store.setVersionPreview(a.id, 1, { preview_key: "png", preview_status: "ready" })
      await store.recordView({
        id: uuid(),
        artifact_id: a.id,
        version: 1,
        viewer: me,
        viewer_kind: "user",
      })
      await store.recordView({
        id: uuid(),
        artifact_id: a.id,
        version: 1,
        viewer: "x",
        viewer_kind: "anon",
      })
      await store.createComment({
        id: uuid(),
        artifact_id: a.id,
        thread_id: "t1",
        base_version: 1,
        body_md: "mine",
        author: "me",
        author_id: me,
      })
      await store.setArtifactMember({ id: uuid(), artifact_id: a.id, user_id: me, role: "editor" })
      await store.setFavorite(a.id, me)

      const ids = [a.id, b.id]
      const enr = await store.listEnrichment({
        ids,
        ghIds: [],
        authorIds: [],
        viewerId: me,
        memberId: me,
        views: true,
      })
      // The batch must be indistinguishable from the calls it replaces.
      expect(enr.views).toEqual(await store.viewCounts(ids))
      expect(enr.tags).toEqual(await store.tagsForArtifacts(ids))
      expect(enr.previews).toEqual(await store.previewReady(ids))
      expect(enr.signals).toEqual(await store.commentSignals(ids, me))
      expect(enr.shareRoles).toEqual(await store.artifactRolesFor(me, ids))
      // Page-scoped by contract: the whole-list call clipped to `ids`, which is what the
      // pg driver's arm returns natively and what the compose path has to narrow to.
      expect([...enr.favorites].sort()).toEqual(
        (await store.listUserFavoriteIds(me)).filter((id) => ids.includes(id)).sort(),
      )
      // Spot-check the shape is actually populated, not vacuously equal-empty.
      expect(enr.views[a.id]).toBe(2)
      expect(enr.tags[a.id]).toEqual(["alpha", "beta"])
      expect(enr.previews[a.id]).toBe(true)
      expect(enr.signals[a.id]?.open_threads).toBe(1)
      expect(enr.shareRoles[a.id]).toBe("editor")
      expect(enr.favorites).toEqual([a.id])
      expect(enr.views[b.id]).toBeUndefined()
    })

    it("honors the gates: no views, no viewer, no member", async () => {
      const a = await store.createArtifact(newArtifact())
      await store.recordView({
        id: uuid(),
        artifact_id: a.id,
        version: 1,
        viewer: "x",
        viewer_kind: "anon",
      })
      const enr = await store.listEnrichment({
        ids: [a.id],
        ghIds: [],
        authorIds: [],
        viewerId: null,
        memberId: null,
        views: false,
      })
      expect(enr.views).toEqual({})
      expect(enr.signals).toEqual({})
      expect(enr.shareRoles).toEqual({})
      // No viewer ⇒ no star to report, on either driver.
      expect(enr.favorites).toEqual([])
    })

    it("degrades the user-directory pieces to empty instead of failing the listing", async () => {
      // The contract schemas carry no Better Auth "user"/"account" tables — exactly
      // the deployment shape those lookups are best-effort for. The core decoration
      // must still come back.
      const a = await store.createArtifact(newArtifact())
      await store.setArtifactTags(a.id, ["gamma"])
      const enr = await store.listEnrichment({
        ids: [a.id],
        ghIds: ["12345"],
        authorIds: [`u_${uuid()}`],
        viewerId: null,
        memberId: null,
        views: false,
      })
      expect(enr.handles).toEqual([])
      expect(enr.bylines).toEqual([])
      expect(enr.tags[a.id]).toEqual(["gamma"])
    })

    it("returns all-empty for an empty page", async () => {
      const enr = await store.listEnrichment({
        ids: [],
        ghIds: [],
        authorIds: [],
        viewerId: null,
        memberId: null,
        views: true,
      })
      expect(enr).toEqual({
        views: {},
        tags: {},
        collections: {},
        previews: {},
        handles: [],
        bylines: [],
        signals: {},
        shareRoles: {},
        favorites: [],
      })
    })
  })

  describe(`${label}: follows`, () => {
    it("returns [] from followedArtifactIds when the user follows nothing", async () => {
      expect(await store.followedArtifactIds(`u_${uuid()}`, ORG)).toEqual([])
    })
  })

  describe(`${label}: follows (people, cross-workspace)`, () => {
    it("surfaces a followed person's PUBLIC work in ANY workspace, hides their private work", async () => {
      const follower = `u_${uuid()}`
      const followerOrg = `${ORG}_follower_ws` // the viewer's OWN workspace (not the author's)
      const maya = `u_maya_${uuid()}`
      const mayaOrg = `${ORG}_maya_ws` // the author publishes in HER workspace

      // Maya's PUBLIC work, in her own workspace (author_id stamped on hand-publish).
      const pub = await store.createArtifact(newArtifact({ org_id: mayaOrg, listed: "public" }))
      await store.addVersion(pub.id, newVersion({ author: "Maya", author_id: maya }))
      // Maya's PRIVATE work — must NOT leak into a follower's feed.
      const priv = await store.createArtifact(
        newArtifact({ org_id: mayaOrg, listed: "none", link_role: "none" }),
      )
      await store.addVersion(priv.id, newVersion({ author: "Maya", author_id: maya }))
      // Someone else's public work in another workspace — not followed, must not appear.
      const other = await store.createArtifact(
        newArtifact({ org_id: `${ORG}_other_ws`, listed: "public" }),
      )
      await store.addVersion(
        other.id,
        newVersion({ author: "Nora", author_id: `u_nora_${uuid()}` }),
      )

      // The follower follows Maya the PERSON (people-follows are global, org_id "*").
      await store.addFollow({
        id: uuid(),
        org_id: "*",
        user_id: follower,
        kind: "user",
        target: maya,
      })

      // The feed is queried with the FOLLOWER's active workspace — which is NOT Maya's.
      const ids = await store.followedArtifactIds(follower, followerOrg)
      expect(ids).toContain(pub.id) // public work, surfaced across workspaces
      expect(ids).not.toContain(priv.id) // private work never leaks
      expect(ids).not.toContain(other.id) // not a followed person

      // A tombstoned public work drops out of the feed.
      await store.setArtifactRemoved(pub.id, new Date().toISOString())
      expect(await store.followedArtifactIds(follower, followerOrg)).not.toContain(pub.id)
      await store.setArtifactRemoved(pub.id, null)
    })
  })

  describe(`${label}: people profiles (works, shared orgs, follower counts)`, () => {
    it("lists + counts a person's work, gated by visibility (public always; shared orgs widen)", async () => {
      const author = `u_author_${uuid()}`
      const homeOrg = `${ORG}_pp_home_${uuid()}`
      const ghId = `gh-${uuid()}` // distinctive, unused by any other test
      // Public work, hand-authored (author_id) in the author's workspace.
      const pub = await store.createArtifact(newArtifact({ org_id: homeOrg, listed: "public" }))
      await store.addVersion(pub.id, newVersion({ author: "Author", author_id: author }))
      // Org-visible (non-public) work by the same author.
      const orgWork = await store.createArtifact(
        newArtifact({ org_id: homeOrg, listed: "workspace", link_role: "none" }),
      )
      await store.addVersion(orgWork.id, newVersion({ author: "Author", author_id: author }))
      // Public work attributed by a linked GitHub id (no author_id) — matched via ghIds.
      const ghWork = await store.createArtifact(newArtifact({ org_id: homeOrg, listed: "public" }))
      await store.addVersion(
        ghWork.id,
        newVersion({ author: "Gh", author_login: "gh", author_gh_id: ghId }),
      )

      // Anonymous viewer (no shared orgs): public work only — both author_id + gh-id matches.
      const anon = await store.listUserWorks(author, [ghId], {})
      const anonIds = anon.map((a) => a.id)
      expect(anonIds).toContain(pub.id)
      expect(anonIds).toContain(ghWork.id)
      expect(anonIds).not.toContain(orgWork.id) // non-public, no shared workspace
      expect(await store.countUserWorks(author, [ghId], {})).toBe(anon.length)

      // A viewer who shares the author's workspace also sees the org-visible work.
      const shared = await store.listUserWorks(author, [], { visibleOrgIds: [homeOrg] })
      expect(shared.map((a) => a.id)).toContain(orgWork.id)
      expect(await store.countUserWorks(author, [], { visibleOrgIds: [homeOrg] })).toBe(
        shared.length,
      )

      // No author_id match and no linked gh ids → nothing.
      expect(await store.listUserWorks(`u_${uuid()}`, [], {})).toEqual([])
    })

    it("computes the shared-workspace set between two users", async () => {
      const a = `u_${uuid()}`
      const b = `u_${uuid()}`
      const shared = `${ORG}_shared_${uuid()}`
      const onlyA = `${ORG}_onlyA_${uuid()}`
      await store.setMembership({ id: uuid(), org_id: shared, user_id: a, role: "editor" })
      await store.setMembership({ id: uuid(), org_id: shared, user_id: b, role: "viewer" })
      await store.setMembership({ id: uuid(), org_id: onlyA, user_id: a, role: "owner" })
      const orgs = await store.sharedOrgIds(a, b)
      expect(orgs).toContain(shared)
      expect(orgs).not.toContain(onlyA) // only `a` is a member there
    })

    it("derives a user's GitHub login from historical author attribution (null when unknown)", async () => {
      const gh = await store.createArtifact(newArtifact())
      await store.addVersion(
        gh.id,
        newVersion({ author: "Octo", author_login: "octocat", author_gh_id: "583231-pp" }),
      )
      expect(await store.githubLoginForUser(`u_${uuid()}`, ["583231-pp"])).toBe("octocat")
      expect(await store.githubLoginForUser(`u_${uuid()}`, [])).toBeNull() // no linked ids
      expect(await store.githubLoginForUser(`u_${uuid()}`, ["no-such-gh"])).toBeNull() // no match
    })

    it("counts a person's followers and following (people-follows only)", async () => {
      const maya = `u_maya_${uuid()}`
      const f1 = `u_${uuid()}`
      const f2 = `u_${uuid()}`
      await store.addFollow({ id: uuid(), org_id: "*", user_id: f1, kind: "user", target: maya })
      await store.addFollow({ id: uuid(), org_id: "*", user_id: f2, kind: "user", target: maya })
      await store.addFollow({ id: uuid(), org_id: "*", user_id: maya, kind: "user", target: f1 })
      expect(await store.countFollowers(maya)).toBe(2)
      expect(await store.countFollowing(maya)).toBe(1)
      // listFollowers/Following resolve names via Better Auth's user table, which this
      // contract store doesn't provision — they degrade to [] safely (no throw).
      expect(Array.isArray(await store.listFollowers(maya, 50))).toBe(true)
      expect(Array.isArray(await store.listFollowing(maya, 50))).toBe(true)
    })
  })

  describe(`${label}: collections`, () => {
    it("creates a collection, adds/removes items, tracks membership roles", async () => {
      const a = await store.createArtifact(newArtifact())
      const col = await store.createCollection({
        id: uuid(),
        org_id: ORG,
        title: "Reading",
        created_by: "amy",
      })
      expect(await store.getCollection(col.id)).toMatchObject({ title: "Reading" })
      await store.addCollectionItem(col.id, a.id)
      expect(await store.collectionArtifactIds(col.id)).toContain(a.id)
      expect(await store.collectionIdsForArtifact(a.id)).toContain(col.id)
      expect((await store.listCollections(ORG)).find((c) => c.id === col.id)?.count).toBe(1)

      // listArtifacts scopes to a collection by JOIN (not an id IN(...) of every member):
      // it returns only members, and an artifact outside the collection is excluded.
      const outside = await store.createArtifact(newArtifact())
      const inCol = await store.listArtifacts({ collectionId: col.id, orgId: ORG })
      expect(inCol.map((x) => x.id)).toContain(a.id)
      expect(inCol.map((x) => x.id)).not.toContain(outside.id)

      await store.setCollectionMember({
        id: uuid(),
        collection_id: col.id,
        user_id: "bob",
        role: "viewer",
      })
      expect(await store.getCollectionMember(col.id, "bob")).toMatchObject({ role: "viewer" })
      expect(await store.listCollectionMembers(col.id)).toHaveLength(1)
      expect(await store.collectionRolesForArtifact(a.id, "bob")).toContain("viewer")
      expect(
        await store.collectionRolesForArtifact(a.id, "bob", { includeWorkspaceSeats: false }),
      ).toContain("viewer")

      const renamed = await store.updateCollection(col.id, { title: "Renamed" })
      expect(renamed?.title).toBe("Renamed")
      await store.removeCollectionItem(col.id, a.id)
      expect(await store.collectionArtifactIds(col.id)).not.toContain(a.id)
      await store.removeCollectionMember(col.id, "bob")
      await store.deleteCollection(col.id)
      expect(await store.getCollection(col.id)).toBeNull()
    })

    it("propagates a workspace-open collection's seat role to its artifacts; invite-only does not", async () => {
      // A private artifact (workspace_access=none) no one is an explicit member of.
      const priv = await store.createArtifact(
        newArtifact({ workspace_access: "none", link_role: "none", listed: "none" }),
      )
      // carol has a workspace SEAT (editor) but is NOT an explicit collection member.
      await store.setMembership({ id: uuid(), org_id: ORG, user_id: "carol", role: "editor" })

      // A workspace-open collection hands carol her seat role on every artifact inside
      // it — even a private one — purely via her workspace membership.
      const open = await store.createCollection({
        id: uuid(),
        org_id: ORG,
        title: "Open",
        created_by: "amy",
        workspace_access: "member",
      })
      await store.addCollectionItem(open.id, priv.id)
      expect(await store.collectionRolesForArtifact(priv.id, "carol")).toContain("editor")
      expect(
        await store.collectionRolesForArtifact(priv.id, "carol", {
          includeWorkspaceSeats: false,
        }),
      ).toHaveLength(0)

      // An invite-only collection (workspace_access=none) grants a bare seat nothing —
      // only its explicit members reach it.
      const invite = await store.createCollection({
        id: uuid(),
        org_id: ORG,
        title: "Invite",
        created_by: "amy",
        workspace_access: "none",
      })
      const priv2 = await store.createArtifact(
        newArtifact({ workspace_access: "none", link_role: "none", listed: "none" }),
      )
      await store.addCollectionItem(invite.id, priv2.id)
      expect(await store.collectionRolesForArtifact(priv2.id, "carol")).toHaveLength(0)
    })
  })

  describe(`${label}: github app`, () => {
    it("creates the instance GitHub App once and only updates that App in place", async () => {
      expect(await store.getGithubApp()).toBeNull()
      const first = {
        id: "default",
        app_id: "111",
        slug: "derive-on-acme",
        client_id: "Iv1.abc",
        client_secret: "enc-secret",
        private_key: "enc-pem",
        created_at: "2026-06-15T00:00:00.000Z",
      }
      expect(await store.createGithubApp(first)).toBe(true)
      expect(await store.getGithubApp()).toMatchObject({ app_id: "111", slug: "derive-on-acme" })
      expect(
        await store.createGithubApp({
          ...first,
          app_id: "222",
          slug: "derive-on-acme-2",
        }),
      ).toBe(false)
      expect(await store.getGithubApp()).toMatchObject({ app_id: "111", slug: "derive-on-acme" })
      // A live rename may refresh metadata without replacing the credentials.
      await store.setGithubApp({
        ...first,
        id: "default",
        slug: "derive-on-acme-renamed",
      })
      expect(await store.getGithubApp()).toMatchObject({
        app_id: "111",
        slug: "derive-on-acme-renamed",
      })
    })
  })

  describe(`${label}: review rounds`, () => {
    it("lets exactly one concurrent review-round settlement win", async () => {
      const a = await store.createArtifact(newArtifact())
      const round = await store.createReviewRound({
        id: uuid(),
        artifact_id: a.id,
        version: 1,
        requested_by: "agent_1",
        requested_for: "u_amy",
      })
      const [amy, bob] = await Promise.all([
        store.resolveReviewRound(round.id, {
          note: "good to go",
          resolved_by: "u_amy",
          resolved_by_name: "Amy",
        }),
        store.resolveReviewRound(round.id, {
          note: "needs another pass",
          resolved_by: "u_bob",
          resolved_by_name: "Bob",
        }),
      ])
      expect([amy, bob].filter(Boolean)).toHaveLength(1)
      const settled = (await store.listReviewRounds(a.id)).find((item) => item.id === round.id)
      expect(settled?.state).toBe("sent_back")
      expect(settled?.resolved_by).toBe(amy ? "u_amy" : "u_bob")
      expect(settled?.note).toBe(amy ? "good to go" : "needs another pass")
      // The loser got null back, and a late second settlement stays null.
      await expect(
        store.resolveReviewRound(round.id, {
          resolved_by: "u_late",
          resolved_by_name: "Late",
        }),
      ).resolves.toBeNull()
    })
  })

  describe(`${label}: views + analytics`, () => {
    it("records views and aggregates stats, de-dups, prunes", async () => {
      const a = await store.createArtifact(newArtifact())
      await store.recordView({
        id: uuid(),
        artifact_id: a.id,
        version: 1,
        viewer: "amy",
        viewer_kind: "user",
      })
      await store.recordView({
        id: uuid(),
        artifact_id: a.id,
        version: 1,
        viewer: "anon1",
        viewer_kind: "anon",
      })
      const stats = await store.viewStats(a.id)
      expect(stats.total).toBe(2)
      expect(stats.unique).toBe(2)
      expect(stats.anonViewers).toBe(1)
      // A view alone is not a read: link-preview crawlers fetch and execute the page.
      expect(stats.reads).toBe(0)
      // The rolling 24h window powers the Insights "24h" tile. Both rows were just
      // recorded, so all of them fall inside it.
      expect(stats.last24h).toBe(2)
      expect((await store.viewCounts([a.id]))[a.id]).toBe(2)
      expect(await store.viewedSince(a.id, "amy", 1, "2000-01-01T00:00:00.000Z")).toBe(true)
      // Cleanup helpers.
      expect(await store.pruneViewsByViewers(["amy"])).toBeGreaterThanOrEqual(1)
      expect(await store.pruneViews("2999-01-01T00:00:00.000Z")).toBeGreaterThanOrEqual(1)
    })

    it("confirms a read only for a viewer who stayed, and counts it once", async () => {
      const a = await store.createArtifact(newArtifact())
      await store.recordView({
        id: uuid(),
        artifact_id: a.id,
        version: 1,
        viewer: "anon_reader",
        viewer_kind: "anon",
      })
      const future = new Date(Date.now() + 60_000).toISOString()
      const past = new Date(Date.now() - 60_000).toISOString()

      // Too soon: the view landed after the cutoff, which is the crawler's signature.
      await store.confirmRead(a.id, "anon_reader", past)
      expect((await store.viewStats(a.id)).reads).toBe(0)

      // A viewer with no view row at all can never be promoted.
      await store.confirmRead(a.id, "anon_ghost", future)
      expect((await store.viewStats(a.id)).reads).toBe(0)

      // Still present after the delay: a reader.
      await store.confirmRead(a.id, "anon_reader", future)
      expect((await store.viewStats(a.id)).reads).toBe(1)

      // Idempotent: every later heartbeat is a no-op, not another read.
      await store.confirmRead(a.id, "anon_reader", future)
      await store.confirmRead(a.id, "anon_reader", future)
      expect((await store.viewStats(a.id)).reads).toBe(1)
      expect((await store.viewStats(a.id)).total).toBe(1)
    })

    it("stamps first_foreign_view_at on the first view only (the activation moment)", async () => {
      const a = await store.createArtifact(newArtifact())
      expect((await store.getByShortId(a.short_id))?.first_foreign_view_at).toBeNull()

      await store.recordView({
        id: uuid(),
        artifact_id: a.id,
        version: 1,
        viewer: "visitor1",
        viewer_kind: "anon",
      })
      const stamped = (await store.getByShortId(a.short_id))?.first_foreign_view_at
      expect(stamped).toBeTruthy()

      // A later view never moves the stamp — activation happened once.
      await store.recordView({
        id: uuid(),
        artifact_id: a.id,
        version: 1,
        viewer: "visitor2",
        viewer_kind: "user",
      })
      expect((await store.getByShortId(a.short_id))?.first_foreign_view_at).toBe(stamped)
    })

    it("flips public_history (off by default) without touching access", async () => {
      const a = await store.createArtifact(newArtifact())
      expect((await store.getByShortId(a.short_id))?.public_history).toBeFalsy()

      await store.setPublicHistory(a.id, 1)
      const on = await store.getByShortId(a.short_id)
      expect(on?.public_history).toBe(1)
      // The flag rides alone — the access triple is untouched.
      expect(on?.workspace_access).toBe(a.workspace_access)
      expect(on?.link_role).toBe(a.link_role)

      await store.setPublicHistory(a.id, 0)
      expect((await store.getByShortId(a.short_id))?.public_history).toBeFalsy()
    })
  })

  describe(`${label}: webhooks + outbox`, () => {
    it("registers a webhook, enqueues a delivery, claims it under lease, updates it", async () => {
      const a = await store.createArtifact(newArtifact())
      const wh = await store.createWebhook({
        id: uuid(),
        org_id: ORG,
        url: "https://hook.example/x",
        secret: "s",
        kind: "generic",
        events: "version.published",
      })
      expect(await store.getWebhook(wh.id, ORG)).toMatchObject({ url: "https://hook.example/x" })
      expect(await store.listWebhooks(ORG)).toHaveLength(1)
      expect((await store.activeWebhooks(a.id, ORG)).length).toBeGreaterThanOrEqual(1)

      const d = {
        id: uuid(),
        webhook_id: wh.id,
        url: wh.url,
        secret: "s",
        kind: "generic" as const,
        event_type: "version.published",
        payload: "{}",
      }
      await store.enqueueDelivery(d)
      const claimed = await store.claimDueDeliveries(
        new Date().toISOString(),
        10,
        "2999-01-01T00:00:00.000Z",
      )
      expect(claimed.map((x) => x.id)).toContain(d.id)
      // A second claim finds nothing (the first lease hides it).
      expect(
        await store.claimDueDeliveries(new Date().toISOString(), 10, "2999-01-01T00:00:00.000Z"),
      ).toHaveLength(0)
      await store.updateDelivery(d.id, {
        status: "delivered",
        attempts: 1,
        last_error: null,
        next_attempt_at: new Date().toISOString(),
      })
      expect((await store.recentDeliveries(wh.id, 10)).find((x) => x.id === d.id)?.status).toBe(
        "delivered",
      )
      await store.deleteWebhook(wh.id, ORG)
      expect(await store.getWebhook(wh.id, ORG)).toBeNull()
    })
  })

  describe(`${label}: domains`, () => {
    it("claims a host (globally unique), updates status, releases it", async () => {
      const a = await store.createArtifact(newArtifact())
      const host = `${uuid().slice(0, 8)}.derived.app`
      const dom = await store.setDomain({ host, artifact_id: a.id, org_id: ORG, kind: "subdomain" })
      expect(dom).toMatchObject({ host })
      expect(await store.getDomain(host)).toMatchObject({ host })
      // A second claim of the same host returns null (taken).
      expect(await store.setDomain({ host, org_id: ORG, kind: "custom" })).toBeNull()
      expect(await store.getArtifactDomains(a.id)).toHaveLength(1)
      await store.updateDomain(host, { status: "active" })
      expect((await store.getDomain(host))?.status).toBe("active")
      await store.deleteDomain(host, ORG)
      expect(await store.getDomain(host)).toBeNull()
    })
  })

  describe(`${label}: notifications`, () => {
    it("creates per-recipient notifications, counts unread, marks read", async () => {
      const a = await store.createArtifact(newArtifact())
      const base = {
        actor: "bob",
        kind: "mention" as const,
        artifact_id: a.id,
        artifact_short_id: a.short_id,
        artifact_title: "Doc",
        thread_id: uuid(),
        comment_id: uuid(),
        preview: "hey",
      }
      await store.createNotification({ id: uuid(), user_id: "amy", ...base })
      await store.createNotification({ id: uuid(), user_id: "amy", ...base })
      expect(await store.unreadNotificationCount("amy")).toBe(2)
      expect(await store.listNotifications("amy", 10)).toHaveLength(2)
      await store.markNotificationsRead("amy", "all")
      expect(await store.unreadNotificationCount("amy")).toBe(0)
    })

    it("createNotifications inserts a whole fan-out in one call (empty ⇒ no-op)", async () => {
      const a = await store.createArtifact(newArtifact())
      const base = {
        actor: "bob",
        kind: "publish" as const,
        artifact_id: a.id,
        artifact_short_id: a.short_id,
        artifact_title: "Doc",
        thread_id: "",
        comment_id: "",
        preview: "shipped",
      }
      await store.createNotifications([]) // no-op, no throw
      await store.createNotifications([
        { id: uuid(), user_id: "cara", ...base },
        { id: uuid(), user_id: "dave", ...base },
        { id: uuid(), user_id: "cara", ...base },
      ])
      expect(await store.unreadNotificationCount("cara")).toBe(2)
      expect(await store.unreadNotificationCount("dave")).toBe(1)
    })
  })

  describe(`${label}: batched reads (no N+1)`, () => {
    it("getArtifactsByIds / getCollections load a set in one call (empty ⇒ [])", async () => {
      const a1 = await store.createArtifact(newArtifact({ title: "One" }))
      const a2 = await store.createArtifact(newArtifact({ title: "Two" }))
      expect(await store.getArtifactsByIds([])).toEqual([])
      const arts = await store.getArtifactsByIds([a1.id, a2.id, "missing"])
      expect(new Set(arts.map((a) => a.id))).toEqual(new Set([a1.id, a2.id]))

      const c1 = await store.createCollection({
        id: uuid(),
        org_id: ORG,
        title: "C1",
        created_by: "amy",
      })
      const c2 = await store.createCollection({
        id: uuid(),
        org_id: ORG,
        title: "C2",
        created_by: "amy",
      })
      expect(await store.getCollections([])).toEqual([])
      const cols = await store.getCollections([c1.id, c2.id])
      expect(new Set(cols.map((c) => c.title))).toEqual(new Set(["C1", "C2"]))
    })

    it("listMembershipsForOrgs returns memberships across orgs (empty ⇒ [])", async () => {
      const orgA = `org_${uuid()}`
      const orgB = `org_${uuid()}`
      await store.setWorkspace(orgA, "A")
      await store.setWorkspace(orgB, "B")
      await store.setMembership({ id: uuid(), org_id: orgA, user_id: "amy", role: "owner" })
      await store.setMembership({ id: uuid(), org_id: orgB, user_id: "amy", role: "editor" })
      await store.setMembership({ id: uuid(), org_id: orgB, user_id: "bob", role: "viewer" })
      expect(await store.listMembershipsForOrgs([])).toEqual([])
      const rows = await store.listMembershipsForOrgs([orgA, orgB])
      expect(rows.filter((m) => m.org_id === orgA)).toHaveLength(1)
      expect(rows.filter((m) => m.org_id === orgB)).toHaveLength(2)
    })

    it("setArtifactsRemoved tombstones many artifacts in one update (empty ⇒ no-op)", async () => {
      const a1 = await store.createArtifact(newArtifact())
      const a2 = await store.createArtifact(newArtifact())
      await store.setArtifactsRemoved([]) // no-op
      expect((await store.getArtifactById(a1.id))?.removed_at ?? null).toBeNull()
      await store.setArtifactsRemoved([a1.id, a2.id], "2026-01-01T00:00:00.000Z")
      expect((await store.getArtifactById(a1.id))?.removed_at).toBe("2026-01-01T00:00:00.000Z")
      expect((await store.getArtifactById(a2.id))?.removed_at).toBe("2026-01-01T00:00:00.000Z")
    })

    it("setArtifactsArchived moves many artifacts off the default shelf without deleting them", async () => {
      const a1 = await store.createArtifact(newArtifact({ title: "Archive one" }))
      const a2 = await store.createArtifact(newArtifact({ title: "Archive two" }))
      await store.setArtifactsArchived([]) // no-op
      expect((await store.getArtifactById(a1.id))?.archived_at ?? null).toBeNull()

      await store.setArtifactsArchived([a1.id, a2.id], "2026-01-02T00:00:00.000Z")
      expect((await store.getArtifactById(a1.id))?.archived_at).toBe("2026-01-02T00:00:00.000Z")
      expect((await store.getArtifactById(a2.id))?.archived_at).toBe("2026-01-02T00:00:00.000Z")
      expect((await store.listArtifacts({ orgId: ORG })).map((a) => a.id)).not.toContain(a1.id)
      expect(
        (await store.listArtifacts({ orgId: ORG, archived: "only" })).map((a) => a.id).sort(),
      ).toEqual([a1.id, a2.id].sort())

      await store.setArtifactArchived(a1.id, null)
      expect((await store.getArtifactById(a1.id))?.archived_at).toBeNull()
      expect((await store.listArtifacts({ orgId: ORG })).map((a) => a.id)).toContain(a1.id)
    })

    it("enqueueDeliveries inserts a whole subscriber fan-out in one call (empty ⇒ no-op)", async () => {
      const a = await store.createArtifact(newArtifact())
      const hook = await store.createWebhook({
        id: uuid(),
        artifact_id: a.id,
        org_id: ORG,
        url: "https://example.test/hook",
        secret: "s",
        events: "*",
        kind: "generic",
      })
      const row = (id: string) => ({
        id,
        webhook_id: hook.id,
        url: hook.url,
        secret: hook.secret,
        kind: hook.kind,
        event_type: "version.published",
        payload: "{}",
      })
      await store.enqueueDeliveries([]) // no-op
      await store.enqueueDeliveries([row(uuid()), row(uuid())])
      const due = await store.claimDueDeliveries(
        new Date(Date.now() + 60_000).toISOString(),
        10,
        new Date(Date.now() + 120_000).toISOString(),
      )
      expect(due.filter((d) => d.webhook_id === hook.id)).toHaveLength(2)
    })
  })

  describe(`${label}: round-2 batched reads`, () => {
    it("collectionRolesForUser folds explicit membership and workspace-seat access (higher wins), one call", async () => {
      const org = `org_${uuid()}`
      await store.setWorkspace(org, "Round2")
      const seated = await store.createCollection({
        id: uuid(),
        org_id: org,
        title: "Seated",
        created_by: "amy",
        workspace_access: "member",
      })
      const inviteOnly = await store.createCollection({
        id: uuid(),
        org_id: org,
        title: "Invite-only",
        created_by: "amy",
        workspace_access: "none",
      })
      const untouched = await store.createCollection({
        id: uuid(),
        org_id: org,
        title: "Untouched",
        created_by: "amy",
        workspace_access: "none",
      })
      await store.setMembership({ id: uuid(), org_id: org, user_id: "bob", role: "viewer" })
      // Explicit share on the invite-only collection, at a HIGHER role than bob's seat
      // would ever grant on the seated one — proves fold-by-max, not last-write-wins.
      await store.setCollectionMember({
        id: uuid(),
        collection_id: inviteOnly.id,
        user_id: "bob",
        role: "owner",
      })
      expect(await store.collectionRolesForUser([], "bob")).toEqual({})
      const roles = await store.collectionRolesForUser(
        [seated.id, inviteOnly.id, untouched.id],
        "bob",
      )
      expect(roles[seated.id]).toBe("viewer") // seat only
      expect(roles[inviteOnly.id]).toBe("owner") // explicit share only
      expect(roles[untouched.id]).toBeUndefined() // neither
      expect(
        await store.collectionRolesForUser([seated.id, inviteOnly.id, untouched.id], "bob", {
          includeWorkspaceSeats: false,
        }),
      ).toEqual({ [inviteOnly.id]: "owner" })
    })

    it("notificationsPage matches listNotifications + unreadNotificationCount, and unread counts the WHOLE history not just the page", async () => {
      const a = await store.createArtifact(newArtifact())
      const base = {
        actor: "bob",
        kind: "mention" as const,
        artifact_id: a.id,
        artifact_short_id: a.short_id,
        artifact_title: "Doc",
        thread_id: uuid(),
        comment_id: uuid(),
        preview: "hey",
      }
      const user = `u_${uuid()}`
      for (let i = 0; i < 5; i++)
        await store.createNotification({ id: uuid(), user_id: user, ...base })
      // Page of 2, but all 5 are unread — `unread` must reflect the full 5, not the page.
      const page = await store.notificationsPage(user, 2)
      expect(page.notifications).toHaveLength(2)
      expect(page.unread).toBe(5)
      expect(page.notifications).toEqual(await store.listNotifications(user, 2))
      expect(page.unread).toBe(await store.unreadNotificationCount(user))
      await store.markNotificationsRead(user, "all")
      expect((await store.notificationsPage(user, 2)).unread).toBe(0)
    })

    it("activity seen: null before a visit, forward-only unless manual, one row per (user, scope)", async () => {
      const user = `u_${uuid()}`
      const scope = `ws:org_${uuid()}`
      expect(await store.getActivitySeen(user, scope)).toBeNull()
      expect(await store.setActivitySeen(user, scope, "2026-08-28T10:00:00.000Z")).toBe(
        "2026-08-28T10:00:00.000Z",
      )
      // Forward: a later stamp replaces; an older one (a slow write racing a fresh one) is ignored.
      expect(await store.setActivitySeen(user, scope, "2026-08-28T11:00:00.000Z")).toBe(
        "2026-08-28T11:00:00.000Z",
      )
      expect(await store.setActivitySeen(user, scope, "2026-08-28T09:00:00.000Z")).toBe(
        "2026-08-28T11:00:00.000Z",
      )
      expect(await store.getActivitySeen(user, scope)).toBe("2026-08-28T11:00:00.000Z")
      // A manual rewind ("mark new from here") does move it back.
      expect(
        await store.setActivitySeen(user, scope, "2026-08-28T09:00:00.000Z", { manual: true }),
      ).toBe("2026-08-28T09:00:00.000Z")
      // Scopes and users are independent rows.
      expect(await store.getActivitySeen(user, `artifact:${uuid()}`)).toBeNull()
      expect(await store.getActivitySeen(`u_${uuid()}`, scope)).toBeNull()
    })

    it("artifactDetail matches every individual call it replaces", async () => {
      const org = `org_${uuid()}`
      await store.setWorkspace(org, "Detail")
      const viewer = `u_${uuid()}`
      const a = await store.createArtifact(newArtifact({ org_id: org }))
      await store.addVersion(a.id, newVersion())
      await store.addVersion(a.id, newVersion())
      await store.setArtifactTags(a.id, ["zeta", "alpha"])
      await store.setFavorite(a.id, viewer)
      const col = await store.createCollection({
        id: uuid(),
        org_id: org,
        title: "Holder",
        created_by: "amy",
      })
      await store.addCollectionItem(col.id, a.id)
      // Two comments in ONE open thread + one resolved thread: openThreads counts
      // DISTINCT open threads, so this must be 1, not 2 and not 3.
      const openThread = uuid()
      for (const body of ["first", "second"])
        await store.createComment({
          id: uuid(),
          artifact_id: a.id,
          thread_id: openThread,
          base_version: 1,
          body_md: body,
          author: "amy",
        })
      const doneThread = uuid()
      await store.createComment({
        id: uuid(),
        artifact_id: a.id,
        thread_id: doneThread,
        base_version: 1,
        body_md: "done",
        author: "amy",
      })
      await store.setThreadState(a.id, doneThread, "resolved")
      await store.setOrgSettings(org, { ...DEFAULT_ORG_SETTINGS, whiteLabel: true })

      const detail = await store.artifactDetail({ artifactId: a.id, orgId: org, viewerId: viewer })
      // Indistinguishable from the calls it replaces.
      expect(detail.versions).toEqual(await store.listVersions(a.id))
      expect(detail.tags).toEqual((await store.tagsForArtifacts([a.id]))[a.id] ?? [])
      expect(detail.collectionIds).toEqual(await store.collectionIdsForArtifact(a.id))
      expect(detail.openThreads).toBe(
        (await store.commentSignals([a.id], null))[a.id]?.open_threads ?? 0,
      )
      expect(detail.favorite).toBe((await store.listUserFavoriteIds(viewer)).includes(a.id))
      expect(detail.settings).toEqual(await store.getOrgSettings(org))
      // Populated, not vacuously equal-empty — and ORDER matters: the route indexes its
      // mapped array against `versions[i]`, so ascending-by-n is part of the contract.
      expect(detail.versions.map((v) => v.n)).toEqual([1, 2])
      expect(detail.tags).toEqual(["alpha", "zeta"])
      expect(detail.collectionIds).toEqual([col.id])
      expect(detail.openThreads).toBe(1)
      expect(detail.favorite).toBe(true)
      expect(detail.settings.whiteLabel).toBe(true)

      // An anonymous viewer has no favorite; everything else is unchanged.
      const anon = await store.artifactDetail({ artifactId: a.id, orgId: org, viewerId: null })
      expect(anon.favorite).toBe(false)
      expect(anon.versions).toEqual(detail.versions)
      expect(anon.openThreads).toBe(1)
      // A DIFFERENT user's favorite must not leak into this viewer's answer.
      const stranger = await store.artifactDetail({
        artifactId: a.id,
        orgId: org,
        viewerId: `u_${uuid()}`,
      })
      expect(stranger.favorite).toBe(false)
    })

    it("artifactDetail on a bare artifact returns empties + settings defaults, no crash", async () => {
      const org = `org_${uuid()}`
      await store.setWorkspace(org, "Bare")
      const a = await store.createArtifact(newArtifact({ org_id: org }))
      const detail = await store.artifactDetail({
        artifactId: a.id,
        orgId: org,
        viewerId: `u_${uuid()}`,
      })
      expect(detail.versions).toEqual([])
      expect(detail.tags).toEqual([])
      expect(detail.collectionIds).toEqual([])
      expect(detail.openThreads).toBe(0)
      expect(detail.favorite).toBe(false)
      // No org_settings row ⇒ the parsed defaults, same as getOrgSettings would give.
      expect(detail.settings).toEqual(await store.getOrgSettings(org))
    })

    it("artifactDetail scopes to ITS artifact — a sibling's versions/tags/comments never bleed in", async () => {
      const org = `org_${uuid()}`
      await store.setWorkspace(org, "Scoping")
      const mine = await store.createArtifact(newArtifact({ org_id: org }))
      const other = await store.createArtifact(newArtifact({ org_id: org }))
      await store.addVersion(mine.id, newVersion())
      await store.addVersion(other.id, newVersion())
      await store.addVersion(other.id, newVersion())
      await store.setArtifactTags(other.id, ["not-mine"])
      await store.createComment({
        id: uuid(),
        artifact_id: other.id,
        thread_id: uuid(),
        base_version: 1,
        body_md: "on the other one",
        author: "amy",
      })
      const detail = await store.artifactDetail({
        artifactId: mine.id,
        orgId: org,
        viewerId: null,
      })
      expect(detail.versions).toHaveLength(1)
      expect(detail.tags).toEqual([])
      expect(detail.openThreads).toBe(0)
    })

    it("commentsPage matches listComments + getVersion, honors ?state=, and preserves oldest-first order", async () => {
      const a = await store.createArtifact(newArtifact())
      await store.addVersion(a.id, newVersion({ message: "v1" }))
      await store.addVersion(a.id, newVersion({ message: "v2" }))
      const openThread = uuid()
      const doneThread = uuid()
      for (const [thread, body] of [
        [openThread, "first"],
        [openThread, "second"],
        [doneThread, "third"],
      ] as const)
        await store.createComment({
          id: uuid(),
          artifact_id: a.id,
          thread_id: thread,
          base_version: 1,
          body_md: body,
          author: "amy",
        })
      await store.setThreadState(a.id, doneThread, "resolved")

      const all = await store.commentsPage(a.id, 2)
      expect(all.comments).toEqual(await store.listComments(a.id))
      expect(all.version).toEqual(await store.getVersion(a.id, 2))
      expect(all.comments).toHaveLength(3)
      expect(all.version?.n).toBe(2)
      // Oldest-first is the rail's render order and part of the contract.
      const times = all.comments.map((cm) => cm.created_at)
      expect([...times].sort()).toEqual(times)
      // The state filter passes through.
      const open = await store.commentsPage(a.id, 2, { state: "open" })
      expect(open.comments).toEqual(await store.listComments(a.id, { state: "open" }))
      expect(open.comments).toHaveLength(2)
      // A version that doesn't exist ⇒ null, not a throw (and the comments still come back).
      const missing = await store.commentsPage(a.id, 99)
      expect(missing.version).toBeNull()
      expect(missing.comments).toHaveLength(3)
    })

    it("contextsWithManifests resolves each context's manifest short_id, preserving listContexts' rows, order and org scope", async () => {
      const org = `org_${uuid()}`
      await store.setWorkspace(org, "Ctx")
      const first = await store.createArtifact(newArtifact({ org_id: org }))
      const second = await store.createArtifact(newArtifact({ org_id: org }))
      const mk = (name: string, manifestId: string) =>
        store.createContext({
          id: `ctx_${uuid()}`,
          org_id: org,
          name,
          agent_id: `ag_${uuid()}`,
          manifest_artifact_id: manifestId,
          created_by: "amy",
        })
      const a = await mk("First", first.id)
      const b = await mk("Second", second.id)
      // A context in ANOTHER workspace must not leak into this list.
      const otherOrg = `org_${uuid()}`
      await store.setWorkspace(otherOrg, "Elsewhere")
      const elsewhere = await store.createArtifact(newArtifact({ org_id: otherOrg }))
      await store.createContext({
        id: `ctx_${uuid()}`,
        org_id: otherOrg,
        name: "Not yours",
        agent_id: `ag_${uuid()}`,
        manifest_artifact_id: elsewhere.id,
        created_by: "amy",
      })

      const rows = await store.contextsWithManifests(org)
      expect(rows.find((r) => r.id === a.id)?.manifest_short_id).toBe(first.short_id)
      expect(rows.find((r) => r.id === b.id)?.manifest_short_id).toBe(second.short_id)
      expect(rows.every((r) => r.org_id === org)).toBe(true)
      // Same rows, same order, as listContexts — the JOIN must not reorder or drop.
      // (Both schemas put a FK on manifest_artifact_id, so the JOIN's null branch is
      // unreachable in practice; it stays a LEFT JOIN because the code it replaces also
      // tolerated an unresolvable manifest rather than dropping the row.)
      expect(rows.map((r) => r.id)).toEqual((await store.listContexts(org)).map((r) => r.id))
    })

    it("artifactWithSettings returns the artifact and its workspace's settings together", async () => {
      const org = `org_${uuid()}`
      await store.setWorkspace(org, "Settings WS")
      const a = await store.createArtifact(newArtifact({ org_id: org }))
      // No settings row yet ⇒ the parsed defaults, same as getOrgSettings.
      const before = await store.artifactWithSettings(a.short_id)
      expect(before.artifact?.id).toBe(a.id)
      expect(before.settings).toEqual(await store.getOrgSettings(org))
      // …and after one is written, the joined value tracks it.
      await store.setOrgSettings(org, { ...DEFAULT_ORG_SETTINGS })
      const after = await store.artifactWithSettings(a.short_id)
      expect(after.settings.agentWrites).toBe(true)
      expect(after.settings).toEqual(await store.getOrgSettings(org))
      expect(after.artifact).toEqual(await store.getByShortId(a.short_id))
      // An unknown short id ⇒ null artifact + defaults, never a throw.
      const missing = await store.artifactWithSettings("nosuchid")
      expect(missing.artifact).toBeNull()
      expect(missing.settings).toEqual(DEFAULT_ORG_SETTINGS)
    })

    it("unfurlInfo counts versions + comments in the database and returns the current version", async () => {
      const a = await store.createArtifact(newArtifact())
      const other = await store.createArtifact(newArtifact())
      await store.addVersion(a.id, newVersion({ message: "v1" }))
      await store.addVersion(a.id, newVersion({ message: "v2" }))
      await store.addVersion(other.id, newVersion())
      const thread = uuid()
      for (const body of ["one", "two", "three"])
        await store.createComment({
          id: uuid(),
          artifact_id: a.id,
          thread_id: thread,
          base_version: 1,
          body_md: body,
          author: "amy",
        })
      // A comment and version on ANOTHER artifact must not be counted here.
      await store.createComment({
        id: uuid(),
        artifact_id: other.id,
        thread_id: uuid(),
        base_version: 1,
        body_md: "elsewhere",
        author: "amy",
      })

      // Facts on the CURRENT version, and a decoy on v1 that must not leak into
      // the v2 read (the facts branch is keyed on the version, not just the artifact).
      await store.setVersionData(a.id, 1, [
        { id: uuid(), slot: "old", json: JSON.stringify({ stale: true }), size_bytes: 20, gen: 1 },
      ])
      await store.setVersionData(a.id, 2, [
        { id: uuid(), slot: "metrics", json: JSON.stringify({ mrr: 42 }), size_bytes: 16, gen: 1 },
        { id: uuid(), slot: "answers", json: JSON.stringify({ n: 7 }), size_bytes: 12, gen: 1 },
      ])

      const info = await store.unfurlInfo(a.id, 2)
      // Same numbers the whole-list reads it replaces would have produced.
      expect(info.versionCount).toBe((await store.listVersions(a.id)).length)
      expect(info.commentCount).toBe((await store.listComments(a.id)).length)
      expect(info.version).toEqual(await store.getVersion(a.id, 2))
      expect(info.versionCount).toBe(2)
      expect(info.commentCount).toBe(3)
      expect(info.version?.message).toBe("v2")
      // Facts match the getVersionData call this replaces, narrowed to slot+json and in
      // NAME order — factSummary reads them in order, and a UNION ALL promises none.
      expect(info.facts).toEqual(
        (await store.getVersionData(a.id, 2)).map((r) => ({ slot: r.slot, json: r.json })),
      )
      expect(info.facts).toEqual([
        { slot: "answers", json: JSON.stringify({ n: 7 }) },
        { slot: "metrics", json: JSON.stringify({ mrr: 42 }) },
      ])
      // v1's fact stays on v1 — asking for v2 never sees it.
      expect((await store.unfurlInfo(a.id, 1)).facts).toEqual([
        { slot: "old", json: JSON.stringify({ stale: true }) },
      ])
      // Counts include RESOLVED threads (the card shows total discussion, not open).
      await store.setThreadState(a.id, thread, "resolved")
      expect((await store.unfurlInfo(a.id, 2)).commentCount).toBe(3)
      // A bare artifact: zeroes, a null version and no facts, not a throw.
      const bare = await store.createArtifact(newArtifact())
      expect(await store.unfurlInfo(bare.id, 1)).toEqual({
        versionCount: 0,
        commentCount: 0,
        version: null,
        facts: [],
      })
    })

    it("currentVersions returns each artifact's CURRENT version only, matching getVersion per id", async () => {
      const a = await store.createArtifact(newArtifact())
      const b = await store.createArtifact(newArtifact())
      const noVersions = await store.createArtifact(newArtifact())
      await store.addVersion(a.id, newVersion({ message: "a1" }))
      await store.addVersion(a.id, newVersion({ message: "a2" }))
      await store.addVersion(a.id, newVersion({ message: "a3" }))
      await store.addVersion(b.id, newVersion({ message: "b1" }))

      expect(await store.currentVersions([])).toEqual({})
      const cur = await store.currentVersions([a.id, b.id, noVersions.id, "art_missing"])
      // Indistinguishable from a getVersion(id, current_version) per artifact…
      const freshA = await store.getArtifactById(a.id)
      expect(cur[a.id]).toEqual(await store.getVersion(a.id, freshA?.current_version ?? 0))
      // …and it is the CURRENT one (3), not the first or an arbitrary row.
      expect(cur[a.id]?.n).toBe(3)
      expect(cur[a.id]?.message).toBe("a3")
      expect(cur[b.id]?.n).toBe(1)
      // An artifact with no versions, and an id that doesn't exist, are simply absent.
      expect(cur[noVersions.id]).toBeUndefined()
      expect(cur.art_missing).toBeUndefined()
      // Each entry belongs to the artifact it is keyed under — no cross-wiring.
      expect(cur[a.id]?.artifact_id).toBe(a.id)
      expect(cur[b.id]?.artifact_id).toBe(b.id)
    })

    it("versionsForArtifacts returns every exact version for the requested artifacts", async () => {
      const a = await store.createArtifact(newArtifact())
      const b = await store.createArtifact(newArtifact())
      await store.addVersion(a.id, newVersion({ message: "a1" }))
      await store.addVersion(a.id, newVersion({ message: "a2" }))
      await store.addVersion(b.id, newVersion({ message: "b1" }))

      expect(await store.versionsForArtifacts([])).toEqual([])
      const all = await store.versionsForArtifacts([b.id, a.id, "art_missing"])
      expect(all).toHaveLength(3)
      expect(all.map((version) => [version.artifact_id, version.n, version.message])).toEqual(
        expect.arrayContaining([
          [a.id, 1, "a1"],
          [a.id, 2, "a2"],
          [b.id, 1, "b1"],
        ]),
      )
      expect(await store.versionsForArtifacts([a.id], { limit: 1 })).toHaveLength(1)
    })

    it("workspaceSummary matches the six calls it replaces, and keeps each one's scoping rules", async () => {
      const org = `org_${uuid()}`
      const otherOrg = `org_${uuid()}`
      await store.setWorkspace(org, "Summary WS")
      await store.setWorkspace(otherOrg, "Elsewhere")
      const me = `u_${uuid()}`

      // Owned + listed, owned + unlisted, and one owned by someone else.
      const listedMine = await store.createArtifact(newArtifact({ org_id: org, listed: "public" }))
      const unlistedMine = await store.createArtifact(newArtifact({ org_id: org, listed: "none" }))
      const theirs = await store.createArtifact(newArtifact({ org_id: org }))
      for (const a of [listedMine, unlistedMine])
        await store.setArtifactMember({
          id: uuid(),
          artifact_id: a.id,
          user_id: me,
          role: "owner",
        })
      await store.setArtifactMember({
        id: uuid(),
        artifact_id: theirs.id,
        user_id: `u_${uuid()}`,
        role: "owner",
      })
      await store.setArtifactTags(listedMine.id, ["alpha", "beta"])
      await store.setArtifactTags(theirs.id, ["alpha"])

      // Favorites: one live in-org (counts), one in ANOTHER workspace (must not),
      // one removed (must not) — the scoping the route's comment calls out.
      await store.setFavorite(listedMine.id, me)
      const elsewhere = await store.createArtifact(newArtifact({ org_id: otherOrg }))
      await store.setFavorite(elsewhere.id, me)
      const removed = await store.createArtifact(newArtifact({ org_id: org }))
      await store.setFavorite(removed.id, me)
      await store.setArtifactsRemoved([removed.id], "2026-01-01T00:00:00.000Z")
      const archived = await store.createArtifact(newArtifact({ org_id: org }))
      await store.setArtifactMember({
        id: uuid(),
        artifact_id: archived.id,
        user_id: me,
        role: "owner",
      })
      await store.setArtifactTags(archived.id, ["alpha"])
      await store.setFavorite(archived.id, me)
      await store.setArtifactArchived(archived.id, "2026-01-02T00:00:00.000Z")

      const s = await store.workspaceSummary(org, me)
      // Indistinguishable from the calls it replaces.
      expect(s.total).toBe((await store.countArtifacts(org)) - 1)
      expect(s.archived).toBe(1)
      expect([...s.tags].sort((a, b) => a.tag.localeCompare(b.tag))).toEqual(
        await store.tagCounts(org),
      )
      expect(s.workspace).toBe((await store.getWorkspace(org))?.name ?? null)
      expect(s.favorites).toBe((await store.listUserFavoriteIds(me, org)).length)
      expect(s.mine).toBe(await store.countOwnedBy(org, me))
      expect(s.minePrivate).toBe(await store.countOwnedBy(org, me, "none"))
      // …and the values are the ones the scoping rules demand.
      expect(s.workspace).toBe("Summary WS")
      expect(s.mine).toBe(2)
      expect(s.minePrivate).toBe(1)
      expect(s.favorites).toBe(1) // NOT 3: the other workspace's and the removed one drop
      expect(s.tags.find((t) => t.tag === "alpha")?.count).toBe(2)
      expect(s.tags.find((t) => t.tag === "beta")?.count).toBe(1)

      // An anonymous caller gets the workspace-level facts and zero per-user counts.
      const anon = await store.workspaceSummary(org, null)
      expect(anon.total).toBe(s.total)
      expect(anon.archived).toBe(1)
      expect(anon.workspace).toBe("Summary WS")
      expect(anon.favorites).toBe(0)
      expect(anon.mine).toBe(0)
      expect(anon.minePrivate).toBe(0)

      // A workspace that doesn't exist ⇒ null name and zeroes, not a throw.
      const missing = await store.workspaceSummary(`org_${uuid()}`, me)
      expect(missing.workspace).toBeNull()
      expect(missing.total).toBe(0)
      expect(missing.archived).toBe(0)
      expect(missing.tags).toEqual([])
      expect(missing.favorites).toBe(0)
    })

    it("collectionsOverview matches listCollections for the same org", async () => {
      const org = `org_${uuid()}`
      await store.setWorkspace(org, "Overview")
      await store.createCollection({
        id: uuid(),
        org_id: org,
        title: "Planning",
        created_by: "amy",
      })
      const overview = await store.collectionsOverview(org)
      expect(overview.collections.map((c) => c.id)).toEqual(
        (await store.listCollections(org)).map((c) => c.id),
      )
      // No viewer ⇒ the per-user arms are empty rather than absent, so a caller can
      // destructure them unconditionally.
      expect(overview.starred).toEqual([])
      expect(overview.workedIn).toEqual([])
      expect(overview.previews).toEqual({})
      // An org with nothing yields empties, not an error.
      const empty = await store.collectionsOverview(`org_${uuid()}`)
      expect(empty).toEqual({
        collections: [],
        starred: [],
        workedIn: [],
        previews: {},
        previewBylines: [],
      })
    })

    it("bootstrap reports the same collection roles as the batched method", async () => {
      // The boot batch and /v1/collections both feed the same UI, and a collection
      // with no role is dropped from the response entirely — so if these two disagree,
      // a collection appears on boot and vanishes on the next fetch (or the reverse).
      // Postgres shipped exactly that: its bootstrap arm counted explicit member rows
      // and forgot the workspace seat, so every workspace-open collection the caller
      // had not explicitly joined flickered. Assert the two agree rather than
      // re-asserting either one's contents.
      const org = `org_${uuid()}`
      await store.setWorkspace(org, "Roles parity")
      await store.setMembership({ id: uuid(), org_id: org, user_id: "amy", role: "editor" })
      await store.setMembership({ id: uuid(), org_id: org, user_id: "zed", role: "owner" })

      // The case that broke: workspace-open, created by someone else, amy is not an
      // explicit member. Her seat is the ONLY thing that gives her a role here.
      const open = await store.createCollection({
        id: uuid(),
        org_id: org,
        title: "Workspace-open",
        created_by: "zed",
      })
      // Invite-only, amy explicitly added — the half that never went missing.
      const invited = await store.createCollection({
        id: uuid(),
        org_id: org,
        title: "Invite only",
        created_by: "zed",
        workspace_access: "none",
      })
      await store.setCollectionMember({
        id: uuid(),
        collection_id: invited.id,
        user_id: "amy",
        role: "commenter",
      })
      // Both sources at once: the higher of seat and member row must win, which is
      // why the merge is maxRole and not last-one-in.
      const both = await store.createCollection({
        id: uuid(),
        org_id: org,
        title: "Seat and member row",
        created_by: "zed",
      })
      await store.setCollectionMember({
        id: uuid(),
        collection_id: both.id,
        user_id: "amy",
        role: "viewer",
      })

      const ids = [open.id, invited.id, both.id]
      const batched = await store.collectionRolesForUser(ids, "amy")
      const boot = await store.bootstrap(org, "amy", 20, {
        activeSince: new Date(Date.now() - 30 * 86400_000).toISOString(),
        previewPer: 4,
      })

      for (const id of ids) expect(boot.collectionRoles[id], `role for ${id}`).toBe(batched[id])
      // Not vacuously equal: the seat really does grant a role on the open one.
      expect(batched[open.id]).toBe("editor")
      expect(batched[invited.id]).toBe("commenter")
      // Seat (editor) outranks the explicit viewer row.
      expect(batched[both.id]).toBe("editor")
    })

    it("answers the viewer's stars, worked-in set, and preview strips in the same call", async () => {
      // The whole point of the viewer arms: three reads a route must NOT make separately
      // (see apps/api/test/round-trip-budget.test.ts). They must agree exactly with the
      // standalone methods, or folding them in changed behaviour rather than cost.
      const org = `org_${uuid()}`
      await store.setWorkspace(org, "Viewer overview")
      const starredCol = await store.createCollection({
        id: uuid(),
        org_id: org,
        title: "Starred",
        created_by: "amy",
      })
      const workedCol = await store.createCollection({
        id: uuid(),
        org_id: org,
        title: "Worked in",
        created_by: "amy",
      })
      await store.setCollectionFavorite(starredCol.id, "amy")

      const older = await store.createArtifact(
        newArtifact({ org_id: org, title: "Older", updated_at: "2026-01-01T00:00:00.000Z" }),
      )
      const newer = await store.createArtifact(
        newArtifact({ org_id: org, title: "Newer", updated_at: "2026-02-01T00:00:00.000Z" }),
      )
      await store.addCollectionItem(workedCol.id, older.id)
      await store.addCollectionItem(workedCol.id, newer.id)
      await store.createComment({
        id: uuid(),
        artifact_id: newer.id,
        thread_id: uuid(),
        base_version: 1,
        body_md: "worked on this",
        author: "Amy",
        author_id: "amy",
      })

      const since = new Date(Date.now() - 30 * 86400_000).toISOString()
      const viewer = { userId: "amy", activeSince: since, previewPer: 2 }
      const read = await store.collectionsOverview(org, viewer)

      expect(read.starred).toEqual(await store.listUserFavoriteCollectionIds("amy", org))
      expect(read.starred).toEqual([starredCol.id])
      const workedDirect = await store.collectionsWorkedIn("amy", org, since)
      expect([...read.workedIn].sort((a, b) => a.id.localeCompare(b.id))).toEqual(
        [...workedDirect].sort((a, b) => a.id.localeCompare(b.id)),
      )
      expect(read.workedIn.map((w) => w.id)).toEqual([workedCol.id])
      // The touch is the viewer's own comment time — the digest orders on it.
      expect(typeof read.workedIn[0]?.at).toBe("string")

      // Newest first, capped, and each cover carries whether a static render exists.
      expect(read.previews[workedCol.id]?.map((p) => p.short_id)).toEqual([
        newer.short_id,
        older.short_id,
      ])
      expect(read.previews[workedCol.id]?.[0]?.has_preview).toBe(false)
      // The strip attributes the work: caption + byline ride the same read on every
      // driver (the pg overview arm selects them; SQLite reads the artifact row).
      expect(read.previews[workedCol.id]?.[0]?.title).toBe("Newer")
      expect(read.previews[workedCol.id]?.[0]).toHaveProperty("author_name")
      // A collection with nothing in it is absent, not mapped to an empty array.
      expect(read.previews[starredCol.id]).toBeUndefined()

      // Another member of the same workspace sees the org halves and none of amy's
      // personal decoration — these arms are user-scoped, not org-scoped.
      const bobs = await store.collectionsOverview(org, { ...viewer, userId: "bob" })
      expect(bobs.collections.map((c) => c.id).sort()).toEqual(
        read.collections.map((c) => c.id).sort(),
      )
      expect(bobs.starred).toEqual([])
      expect(bobs.workedIn).toEqual([])
      // Previews are a property of the collection, not the reader, so they still come.
      expect(bobs.previews[workedCol.id]).toHaveLength(2)

      // The contract schemas carry no Better Auth "user" table, so the byline heal has
      // nothing to read: previewBylines is EMPTY (never an error), and the denormalized
      // name stands. On Postgres this exercises the retry-without-bylines path — the
      // statement's "user" join fails and the second pass answers.
      expect(read.previewBylines).toEqual([])
      expect(read.previews[workedCol.id]?.[0]?.author_id).toBeDefined()
    })
  })

  describe(`${label}: agents`, () => {
    it("creates an agent, resolves it by token, queues + acks mentions", async () => {
      const a = await store.createArtifact(newArtifact())
      const token = `tok_${uuid()}`
      const agent = await store.createAgent({
        id: uuid(),
        org_id: ORG,
        name: "bot",
        token,
        role: "editor",
      })
      expect(await store.getAgentByToken(token)).toMatchObject({ id: agent.id })
      expect(await store.listAgents(ORG)).toHaveLength(1)
      const m = {
        id: uuid(),
        agent_id: agent.id,
        artifact_id: a.id,
        artifact_short_id: a.short_id,
        comment_id: uuid(),
        thread_id: uuid(),
        body: "@bot help",
        author: "amy",
      }
      await store.createAgentMention(m)
      const pending = await store.listPendingAgentMentions(agent.id, 10)
      expect(pending).toHaveLength(1)
      expect(await store.ackAgentMention(agent.id, m.id)).toBe(true)
      expect(await store.listPendingAgentMentions(agent.id, 10)).toHaveLength(0)
      await store.deleteAgent(agent.id, ORG)
      expect(await store.getAgentByToken(token)).toBeNull()
    })

    it("rotates a token (org-scoped) and round-trips the managed flag", async () => {
      const t1 = `tok_${uuid()}`
      const agent = await store.createAgent({
        id: uuid(),
        org_id: ORG,
        name: "ctx access",
        token: t1,
        role: "editor",
        managed: 1,
      })
      // managed round-trips; an unmarked agent defaults to 0.
      expect(agent.managed).toBe(1)
      const plain = await store.createAgent({
        id: uuid(),
        org_id: ORG,
        name: "persona",
        token: `tok_${uuid()}`,
        role: "editor",
      })
      expect(plain.managed).toBe(0)
      // Rotation: the old hash dies, the new one resolves, identity is untouched.
      const t2 = `tok_${uuid()}`
      const rotated = await store.rotateAgentToken(agent.id, ORG, t2)
      expect(rotated).toMatchObject({ id: agent.id, name: "ctx access", managed: 1 })
      expect(await store.getAgentByToken(t1)).toBeNull()
      expect(await store.getAgentByToken(t2)).toMatchObject({ id: agent.id })
      // Org-scoped: a foreign org rotates nothing.
      expect(await store.rotateAgentToken(agent.id, "org_other", `tok_${uuid()}`)).toBeNull()
    })
  })

  describe(`${label}: the agent model (agents, jobs, triggers, accounts)`, () => {
    const mkAgent = (over: Record<string, unknown> = {}) =>
      store.createAgent({
        id: uuid(),
        org_id: ORG,
        name: `agent ${uuid().slice(0, 6)}`,
        token: `tok_${uuid()}`,
        role: "editor",
        ...over,
      })
    const mkJob = (agentId: string, over: Record<string, unknown> = {}) =>
      store.createJob({
        id: uuid(),
        org_id: ORG,
        agent_id: agentId,
        kind: "ask",
        instruction: "do the thing",
        ...over,
      })
    const at = (msFromNow: number) => new Date(Date.now() + msFromNow).toISOString()

    it("keeps the built-in Derive's jobs to their asker inside the query, so a page stays full", async () => {
      const org = `org_${uuid()}`
      const agent = await mkAgent({ org_id: org })
      const derive = (askedBy: string) =>
        mkJob("derive", { org_id: org, asked_by: askedBy, attended: 1 })
      const own = await derive("amy")
      const mine = await mkJob(agent.id, { org_id: org, asked_by: "amy" })
      // Newer than both, and not Bob's: a filter applied after the limit would return them and
      // then drop them, leaving Bob a short page.
      for (let i = 0; i < 3; i++) await derive("amy")
      const bob = await store.listJobs({ orgId: org, viewer: "bob", limit: 1 })
      expect(bob.map((j) => j.id)).toEqual([mine.id])
      const amy = await store.listJobs({ orgId: org, viewer: "amy", limit: 10 })
      expect(amy.map((j) => j.id)).toContain(own.id)
      expect(amy).toHaveLength(5)
      // No viewer named: nobody's Derive jobs.
      expect((await store.listJobs({ orgId: org, viewer: "" })).map((j) => j.id)).toEqual([mine.id])
    })

    it("samples only @Derive's own answers for model timings, whatever runners report", async () => {
      const agent = await mkAgent()
      const runnerJob = await mkJob(agent.id)
      const slackJob = await mkJob("derive", { asked_by: "amy", attended: 1 })
      const say = (jobId: string, authorId: string, meta: object | null) =>
        store.addJobMessage({
          id: uuid(),
          job_id: jobId,
          author_kind: "agent",
          author_id: authorId,
          body_md: "x",
          meta_json: meta ? JSON.stringify(meta) : null,
        })
      await say(slackJob.id, "derive", { model: { id: "m" }, model_ms: 900 })
      for (let i = 0; i < 5; i++) await say(runnerJob.id, agent.id, { progress: true })
      await say(slackJob.id, "derive", { model: { id: "m" }, model_ms: 700 })
      await say(runnerJob.id, agent.id, null)
      const sample = await store.listRecentAgentJobMessages(2)
      expect(sample.map((m) => m.job_id)).toEqual([slackJob.id, slackJob.id])
    })

    it("the boot read counts the jobs waiting on a person by the inbox's rule", async () => {
      const org = `org_${uuid()}`
      await store.setWorkspace(org, "Inbox count")
      await store.setMembership({ id: uuid(), org_id: org, user_id: "amy", role: "editor" })
      await store.setMembership({ id: uuid(), org_id: org, user_id: "zed", role: "owner" })
      const mine = await mkAgent({ org_id: org, created_by: "amy" })
      const theirs = await mkAgent({ org_id: org, created_by: "zed" })
      const waits = (agentId: string, askedBy: string | null) =>
        mkJob(agentId, { org_id: org, asked_by: askedBy }).then((j) =>
          store.updateJob(j.id, { status: "needs_you" }),
        )
      await waits(theirs.id, "amy") // she asked it
      await waits(mine.id, null) // her agent's schedule
      await waits(theirs.id, "zed") // not hers
      await mkJob(mine.id, { org_id: org, asked_by: "amy" }) // queued, not waiting
      const boot = (user: string) =>
        store.bootstrap(org, user, 20, {
          activeSince: new Date(Date.now() - 30 * 86400_000).toISOString(),
          previewPer: 4,
        })
      expect((await boot("amy")).needsYou).toBe(2)
      // The owner manages every agent; someone without a seat has nothing waiting.
      expect((await boot("zed")).needsYou).toBe(3)
      expect((await boot("nobody")).needsYou).toBe(0)
    })

    it("an agent carries its model fields with defaults, and updateAgent is org-scoped", async () => {
      const a = await mkAgent()
      expect(a).toMatchObject({
        machine: "owner",
        ask_policy: "workspace",
        write_policy: "publish",
        max_concurrency: 1,
        paused_at: null,
        instructions_artifact_id: null,
      })
      const upd = await store.updateAgent(a.id, ORG, {
        machine: "derive",
        description: "Keeps the MRR page current",
        paused_at: "2026-09-30T00:00:00.000Z",
      })
      expect(upd).toMatchObject({ machine: "derive", description: "Keeps the MRR page current" })
      expect(await store.updateAgent(a.id, "org_other", { machine: "owner" })).toBeNull()
      await store.touchAgentSeen(a.id, "2026-09-30T01:00:00.000Z")
      expect((await store.getAgent(a.id))?.seen_at).toBe("2026-09-30T01:00:00.000Z")
    })

    it("artifact pins are explicit, idempotent, workspace scoped and removed with their agent", async () => {
      const a = await mkAgent()
      const art = await store.createArtifact(newArtifact())
      const foreign = await store.createArtifact(newArtifact({ org_id: "org_pin_other" }))
      await Promise.all([
        store.setAgentArtifactPin(a.id, ORG, art.id, true),
        store.setAgentArtifactPin(a.id, ORG, art.id, true),
      ])
      await store.setAgentArtifactPin(a.id, ORG, foreign.id, true)
      expect(await store.listAgentArtifactPins(a.id, ORG)).toEqual([
        { agent_id: a.id, org_id: ORG, artifact_id: art.id },
      ])
      expect(await store.listAgentArtifactPins(a.id, "org_other")).toEqual([])
      await store.setAgentArtifactPin(a.id, "org_other", art.id, false)
      expect(await store.listAgentArtifactPins(a.id, ORG)).toHaveLength(1)
      await store.setAgentArtifactPin(a.id, ORG, art.id, false)
      expect(await store.listAgentArtifactPins(a.id, ORG)).toEqual([])
      await store.setAgentArtifactPin(a.id, ORG, art.id, true)
      await store.deleteAgent(a.id, ORG)
      expect(await store.listAgentArtifactPins(a.id, ORG)).toEqual([])
    })

    it("shares an agent with people at a role, re-roles in place, scoped and removed with it", async () => {
      const a = await mkAgent()
      const other = await mkAgent()
      await store.setAgentMember(a.id, ORG, "u_share_ed", "editor")
      await store.setAgentMember(a.id, ORG, "u_share_ed", "owner")
      await store.setAgentMember(other.id, ORG, "u_share_ed", "editor")
      await store.setAgentMember(a.id, "org_other", "u_share_x", "owner")
      expect(await store.listAgentMembers(a.id, ORG)).toEqual([
        expect.objectContaining({
          agent_id: a.id,
          org_id: ORG,
          user_id: "u_share_ed",
          role: "owner",
        }),
      ])
      expect(
        (await store.listAgentGrants(ORG, "u_share_ed")).map((g) => [g.agent_id, g.role]).sort(),
      ).toEqual(
        [
          [a.id, "owner"],
          [other.id, "editor"],
        ].sort(),
      )
      await store.setAgentMember(a.id, ORG, "u_share_ed", null)
      expect(await store.listAgentMembers(a.id, ORG)).toEqual([])
      await store.deleteAgent(other.id, ORG)
      expect(await store.listAgentGrants(ORG, "u_share_ed")).toEqual([])
    })

    describe("Ortam connections", () => {
      const now = "2026-10-01T10:00:00.000Z"
      const expires_at = "2026-10-01T10:10:00.000Z"
      const enroll = async (org_id: string, user_id: string) =>
        store.setMembership({ id: uuid(), org_id, user_id, role: "editor" })
      const request = async () => {
        const host = {
          id: uuid(),
          name: "linux",
          token_hash: uuid(),
          code_hash: uuid(),
          expires_at,
        }
        await store.createOrtamHost(host, now)
        return host
      }

      it("hides digests and rejects expired codes and tokens even before cleanup", async () => {
        const user = uuid()
        await enroll(ORG, user)
        const host = await request()
        expect(await store.findOrtamHost(host.token_hash, now)).toEqual({
          id: host.id,
          name: host.name,
          org_id: null,
          user_id: null,
          seen_at: null,
        })
        expect(await store.findOrtamHost(host.token_hash, expires_at)).toBeNull()
        expect(await store.approveOrtamHost(host.code_hash, ORG, user, expires_at)).toBeNull()
        await store.createOrtamHost({ ...host, expires_at: "2026-10-01T10:20:00.000Z" }, expires_at)
      })

      it("consumes a code once across competing members and forgets the host on departure", async () => {
        const users = [uuid(), uuid()] as const
        for (const user of users) await enroll(ORG, user)
        const host = await request()
        const approve = (user: string) => store.approveOrtamHost(host.code_hash, ORG, user, now)
        expect(await approve("nonmember")).toBeNull()
        const approvals = await Promise.all(users.map(approve))
        expect(approvals.filter(Boolean)).toHaveLength(1)
        const user = approvals[0] ? users[0] : users[1]
        const connected = {
          id: host.id,
          name: host.name,
          org_id: ORG,
          user_id: user,
          seen_at: null,
        }
        expect(await store.findOrtamHost(host.token_hash, expires_at)).toEqual(connected)
        expect(await store.getOrtamHost(ORG, user)).toEqual(connected)
        await store.touchOrtamHost(host.id, now)
        await store.touchOrtamHost(host.id, "2026-10-01T10:00:20.000Z")
        expect((await store.getOrtamHost(ORG, user))?.seen_at).toBe(now)
        await store.touchOrtamHost(host.id, expires_at)
        expect((await store.getOrtamHost(ORG, user))?.seen_at).toBe(expires_at)
        await store.removeMembership(ORG, user)
        await enroll(ORG, user)
        expect(await store.findOrtamHost(host.token_hash, now)).toBeNull()
        expect(await store.getOrtamHost(ORG, user)).toBeNull()
      })

      it("returns only work for this host and uses its heartbeat only for its bound agents", async () => {
        const user = uuid()
        await enroll(ORG, user)
        const host = await request()
        await store.approveOrtamHost(host.code_hash, ORG, user, now)
        await store.touchOrtamHost(host.id, now)
        const optedIn = { created_by: user, ortam_host: 1 }
        const unbound = await mkAgent(optedIn)
        const bound = await mkAgent({ ...optedIn, computer: "bound" })
        const ordinary = await mkAgent({ created_by: user, computer: "ordinary" })
        const teammate = await mkAgent({ ...optedIn, created_by: uuid(), computer: "theirs" })
        const elsewhere = await mkAgent({ ...optedIn, org_id: uuid(), computer: "elsewhere" })
        for (const agent of [ordinary, teammate, elsewhere]) {
          await mkJob(agent.id, { org_id: agent.org_id })
          expect((await store.getAgent(agent.id))?.seen_at).toBeNull()
        }
        const agents = await store.listAgents(ORG)
        expect(agents.find((a) => a.id === unbound.id)?.seen_at).toBeNull()
        expect(agents.find((a) => a.id === bound.id)?.seen_at).toBe(now)
        const work = async (writes = true) =>
          (await store.listOrtamWork(ORG, user, now, writes)).map((row) => row.id).sort()
        await mkJob(bound.id, { attended: 1 })
        await mkJob(bound.id, { kind: "graph" })
        await mkJob(bound.id, { scheduled_for: expires_at })
        expect(await work()).toEqual([unbound.id])
        await mkJob(bound.id)
        await mkJob(bound.id)
        expect(await work()).toEqual([bound.id, unbound.id].sort())
        expect(await work(false)).toEqual([unbound.id])
        expect((await store.getAgent(bound.id))?.seen_at).toBeNull()
        await store.touchOrtamHost(host.id, expires_at)
        expect((await store.getAgent(bound.id))?.seen_at).toBeNull()
        await store.updateAgent(bound.id, ORG, { paused_at: now })
        expect(await work()).toEqual([unbound.id])
        await store.updateAgent(bound.id, ORG, { paused_at: null })
        expect(await store.claimJobs(bound.id, 1, expires_at, now, [], "bound")).toHaveLength(1)
        expect(await work()).toEqual([unbound.id])
        await store.revokeOrtamHost(host.id, ORG, user)
        expect((await store.getAgent(bound.id))?.seen_at).toBeNull()
      })

      it("checks each active Ortam schedule against its latest window", async () => {
        const user = uuid()
        const agent = await mkAgent({ created_by: user, ortam_host: 1, computer: "bound" })
        const schedule = await store.createTrigger({
          id: uuid(),
          org_id: ORG,
          agent_id: agent.id,
          kind: "schedule",
          instruction: "Morning report",
          cron: "0 9 * * *",
          tz: "Europe/Lisbon",
        })
        const run = (scheduled_for: string) =>
          mkJob(agent.id, { kind: "scheduled", trigger_id: schedule.id, scheduled_for })
        const last = await run(expires_at)
        await store.updateJob(last.id, { status: "lost" })
        const older = await run(now)
        await store.updateJob(older.id, { status: "succeeded" })
        const work = () => store.listOrtamWork(ORG, user, expires_at, true)
        expect(await work()).toEqual([
          {
            id: agent.id,
            computer: agent.computer,
            cron: schedule.cron,
            tz: schedule.tz,
            created_at: schedule.created_at,
            scheduled_for: expires_at,
            status: "lost",
          },
        ])
        await store.updateTrigger(schedule.id, ORG, { enabled: 0 })
        expect(await work()).toEqual([])
      })

      it("allows only one host per membership and fences stale revocations", async () => {
        const user = uuid()
        await enroll(ORG, user)
        const hosts = await Promise.all([request(), request()])
        const approve = (host: (typeof hosts)[number]) =>
          store.approveOrtamHost(host.code_hash, ORG, user, now)
        const approvals = await Promise.all(hosts.map(approve))
        expect(approvals.filter(Boolean)).toHaveLength(1)
        const winner = approvals[0] ? hosts[0] : hosts[1]
        const pending = approvals[0] ? hosts[1] : hosts[0]
        expect(await store.revokeOrtamHost(winner.id, uuid(), user)).toBe(false)
        expect(await store.revokeOrtamHost(winner.id, ORG, uuid())).toBe(false)
        expect(await store.revokeOrtamHost(winner.id, ORG, user)).toBe(true)
        expect(await store.findOrtamHost(winner.token_hash, now)).toBeNull()
        expect(await approve(pending)).toMatchObject({ id: pending.id })
        expect(await store.revokeOrtamHost(winner.id, ORG, user)).toBe(false)
        expect((await store.getOrtamHost(ORG, user))?.id).toBe(pending.id)
        await store.deleteUserData(user)
        expect(await store.findOrtamHost(pending.token_hash, now)).toBeNull()
      })
    })

    it("reserves Ortam host jobs for the pinned runner even before enrollment", async () => {
      const agent = await mkAgent({ ortam_host: 1 })
      const job = await mkJob(agent.id)
      const claim = (pin?: string) => store.claimJobs(agent.id, 1, at(600_000), at(0), [], pin)
      expect(await store.updateAgent(agent.id, ORG, { machine: "derive" })).toBeNull()
      expect(await claim()).toEqual([])
      const computer = `derive-${agent.id}@${"a".repeat(32)}`
      expect(await claim(computer)).toEqual([])
      expect(await store.bindAgentComputer(agent.id, ORG, computer)).toMatchObject({ computer })
      expect(await claim(computer)).toMatchObject([{ id: job.id }])
    })

    it("serializes computer enrollment with ordinary pulls and fences later claims", async () => {
      const agent = await mkAgent()
      const job = await mkJob(agent.id)
      const computer = `runner@${"a".repeat(32)}`
      const bind = () => store.bindAgentComputer(agent.id, ORG, computer)
      const claim = (pin?: string) => store.claimJobs(agent.id, 10, at(600_000), at(0), [], pin)
      const [bound, ordinary] = await Promise.all([bind(), claim()])
      expect(Number(!!bound) + ordinary.length).toBe(1)
      if (!bound) {
        expect(ordinary[0]?.id).toBe(job.id)
        expect(await bind()).toBeNull()
        await store.updateJob(job.id, { status: "succeeded" })
        expect(await bind()).toMatchObject({ computer })
      }
      expect(await store.updateAgent(agent.id, ORG, { machine: "derive" })).toBeNull()
      await mkJob(agent.id)
      await mkJob(agent.id)
      expect(await claim()).toEqual([])
      expect(await claim(`runner@${"b".repeat(32)}`)).toEqual([])
      const claims = await Promise.all([claim(computer), claim(computer)])
      expect(claims.flat()).toMatchObject([{ agent_id: agent.id, status: "running" }])
      const { lost } = await store.reclaimStaleJobs(at(700_000), 3)
      expect(lost.map((j) => j.id)).toContain(claims.flat()[0]?.id)
    })

    it("claims an agent's queued jobs oldest first, disjointly, and not before scheduled_for", async () => {
      const a = await mkAgent()
      const other = await mkAgent()
      const j1 = await mkJob(a.id)
      // Oldest first means by created_at; a same-millisecond pair has no oldest.
      await new Promise((r) => setTimeout(r, 3))
      const j2 = await mkJob(a.id)
      await mkJob(a.id, { scheduled_for: at(60_000) })
      await mkJob(other.id)
      const now = at(0)
      const first = await store.claimJobs(a.id, 1, at(600_000), now)
      expect(first.map((j) => j.id)).toEqual([j1.id])
      expect(first[0]).toMatchObject({ status: "running", started_at: now })
      const second = await store.claimJobs(a.id, 10, at(600_000), now)
      expect(second.map((j) => j.id)).toEqual([j2.id])
      expect(await store.claimJobs(a.id, 10, at(600_000), now)).toEqual([])
      expect(await store.countRunningJobs(a.id, now)).toBe(2)
      // One job by id, only while queued.
      const o = (await store.listJobs({ orgId: ORG, agentId: other.id }))[0]
      expect(await store.claimJob(o?.id ?? "", at(600_000), now)).toMatchObject({
        status: "running",
      })
      expect(await store.claimJob(o?.id ?? "", at(600_000), now)).toBeNull()
    })

    it("updateJob compare-and-sets on status and on the claim's started_at", async () => {
      const a = await mkAgent()
      await mkJob(a.id)
      const [claimed] = await store.claimJobs(a.id, 1, at(600_000), at(0))
      if (!claimed) throw new Error("no claim")
      // A settle from a superseded claim (wrong started_at) lands nowhere.
      expect(
        await store.updateJob(
          claimed.id,
          { status: "succeeded" },
          { started_at: "1999-01-01T00:00:00.000Z" },
        ),
      ).toBeNull()
      const done = await store.updateJob(
        claimed.id,
        { status: "succeeded", finished_at: at(0), cost_micro_usd: 1500 },
        { status: "running", started_at: claimed.started_at },
      )
      expect(done).toMatchObject({ status: "succeeded", cost_micro_usd: 1500 })
      expect(
        await store.updateJob(claimed.id, { status: "failed" }, { status: "running" }),
      ).toBeNull()
    })

    it("reclaims lapsed leases: requeue with attempt + 1, lost at the cap, attended lost at once", async () => {
      const a = await mkAgent()
      const past = at(-60_000)
      const now = at(0)
      const fresh = await mkJob(a.id)
      const tired = await mkJob(a.id)
      const attended = await mkJob(a.id, { attended: 1 })
      const live = await mkJob(a.id)
      await store.claimJobs(a.id, 10, past, at(-120_000))
      // A runner's pull never takes an attended job; the in-process turn claims it by id.
      await store.claimJob(attended.id, past, at(-120_000))
      await store.updateJob(tired.id, { attempt: 2 })
      await store.updateJob(live.id, { lease_until: at(600_000) })
      const { requeued, lost } = await store.reclaimStaleJobs(now, 3)
      expect(requeued.map((j) => j.id)).toEqual([fresh.id])
      expect(requeued[0]).toMatchObject({ status: "queued", attempt: 1, lease_until: null })
      expect(lost.map((j) => j.id).sort()).toEqual([tired.id, attended.id].sort())
      expect((await store.getJob(live.id))?.status).toBe("running")
      // Scoped to a workspace list: another org's lapsed job is untouched.
      expect(await store.reclaimStaleJobs(now, 3, ["org_nobody"])).toEqual({
        requeued: [],
        lost: [],
      })
    })

    it("fences Derive machine state: sandbox and job transitions compare-and-set on a revision", async () => {
      const a = await mkAgent()
      const first = await store.transitionAgentSandbox(a.id, ORG, 0, {
        phase: "creating",
        state_json: '{"x":1}',
      })
      expect(first).toMatchObject({ sandbox_phase: "creating", sandbox_rev: 1 })
      // A stale writer loses.
      expect(await store.transitionAgentSandbox(a.id, ORG, 0, { phase: "failed" })).toBeNull()
      expect(
        await store.transitionAgentSandbox(a.id, "org_other", 1, { phase: "ready" }),
      ).toBeNull()
      expect((await store.listAgentsInSandboxPhase(["creating"], 10)).map((x) => x.id)).toContain(
        a.id,
      )
      const j = await mkJob(a.id)
      const k = await mkJob(a.id)
      const held = await store.transitionJobMachine(j.id, 0, {
        phase: "starting",
        machine_json: "{}",
      })
      expect(held).toMatchObject({ machine_phase: "starting", machine_rev: 1 })
      expect(await store.transitionJobMachine(j.id, 0, { phase: "ready" })).toBeNull()
      // Each task may hold its own machine at once; the shared sandbox's one-at-a-time rule is
      // the agent row's revision, not the job rows.
      expect(await store.transitionJobMachine(k.id, 0, { phase: "creating" })).toMatchObject({
        machine_phase: "creating",
      })
      expect((await store.listMachineJobs(10)).map((x) => x.id).sort()).toEqual([j.id, k.id].sort())
      // A parked machine holds no compute, so the machine pass no longer walks it.
      await store.transitionJobMachine(k.id, 1, { phase: "parked" })
      await store.transitionJobMachine(j.id, 1, { phase: "released" })
      expect(await store.listMachineJobs(10)).toEqual([])
    })

    it("keeps one open job per dedupe key and one job per trigger window", async () => {
      const a = await mkAgent()
      const j = await mkJob(a.id, { asked_by: "u_1", dedupe_key: "k" })
      await expect(mkJob(a.id, { asked_by: "u_1", dedupe_key: "k" })).rejects.toThrow()
      expect(await store.findOpenJobByDedupe(a.id, "u_1", "k")).toMatchObject({ id: j.id })
      await store.updateJob(j.id, { status: "succeeded", dedupe_key: null })
      await mkJob(a.id, { asked_by: "u_1", dedupe_key: "k" })
      const t = await store.createTrigger({
        id: uuid(),
        org_id: ORG,
        agent_id: a.id,
        kind: "schedule",
        cron: "0 9 * * *",
        tz: "UTC",
        instruction: "refresh",
      })
      const w = "2026-09-30T09:00:00.000Z"
      await mkJob(a.id, { kind: "scheduled", trigger_id: t.id, scheduled_for: w })
      await expect(
        mkJob(a.id, { kind: "scheduled", trigger_id: t.id, scheduled_for: w }),
      ).rejects.toThrow()
      expect((await store.latestJobForTrigger(t.id))?.scheduled_for).toBe(w)
    })

    it("lists Derive-machine work only for unpaused agents, and sums cost", async () => {
      const derive = await mkAgent({ machine: "derive" })
      const paused = await mkAgent({ machine: "derive" })
      await store.updateAgent(paused.id, ORG, { paused_at: at(0) })
      const owner = await mkAgent()
      const queue = async (agent: typeof derive, attended: 0 | 1 = 0) => {
        if (!store.jobExecution) return mkJob(agent.id, { attended })
        const id = uuid()
        await store.jobExecution.command({
          intent: "start",
          source: "app",
          key: id,
          actor_id: "u_maker",
          request_hash: id,
          org_id: ORG,
          job: { id, agent_id: agent.id, org_id: ORG, kind: "ask", instruction: "test", attended },
          body: "test",
          execution: {
            version: 1,
            agent_name: agent.name,
            provider: "codex",
            model: null,
            account_id: null,
            connection_ids: [],
            repositories_json: "[]",
            environment_json: "{}",
            skill: null,
            sandbox: { provider: "boat", connection_id: "connection", account_id: "account" },
          },
        })
        return { id }
      }
      const d = await queue(derive)
      await queue(paused)
      await queue(owner)
      await queue(derive, 1)
      if (store.jobExecution) await mkJob(derive.id)
      const due = (await store.listQueuedDeriveJobs(100, [ORG])).map((j) => j.id)
      expect(due).toContain(d.id)
      expect(due).toHaveLength(1)
      const since = at(-1000)
      const c = await mkJob(owner.id)
      await store.updateJob(c.id, { cost_micro_usd: 2500 })
      expect(await store.sumJobCostSince(ORG, since)).toBeGreaterThanOrEqual(2500)
    })

    it("lists jobs by filter, newest first, and keeps a transcript in order", async () => {
      const a = await mkAgent()
      const parent = await mkJob(a.id, { kind: "graph" })
      const child = await mkJob(a.id, { kind: "node", parent_id: parent.id, node_id: "certify" })
      expect((await store.listJobs({ orgId: ORG, parentId: parent.id })).map((j) => j.id)).toEqual([
        child.id,
      ])
      expect(
        (await store.listJobs({ orgId: ORG, agentId: a.id, kind: ["graph"] })).map((j) => j.id),
      ).toEqual([parent.id])
      await store.addJobMessage({
        id: uuid(),
        job_id: parent.id,
        author_kind: "asker",
        author_id: "u",
        body_md: "one",
      })
      await store.addJobMessage({
        id: uuid(),
        job_id: parent.id,
        author_kind: "agent",
        author_id: a.id,
        body_md: "two",
      })
      expect((await store.listJobMessages(parent.id)).map((m) => m.body_md)).toEqual(["one", "two"])
    })

    it("triggers: org-scoped updates bump revision; the schedule list is enabled schedules only", async () => {
      const a = await mkAgent()
      const t = await store.createTrigger({
        id: uuid(),
        org_id: ORG,
        agent_id: a.id,
        kind: "schedule",
        cron: "0 9 * * 1-5",
        tz: "America/New_York",
        instruction: "refresh",
      })
      expect(t).toMatchObject({ revision: 0, enabled: 1 })
      expect(await store.updateTrigger(t.id, "org_other", { enabled: 0 })).toBeNull()
      const off = await store.updateTrigger(t.id, ORG, { enabled: 0 })
      expect(off).toMatchObject({ enabled: 0, revision: 1 })
      expect((await store.listEnabledScheduleTriggers([ORG])).map((x) => x.id)).not.toContain(t.id)
      await store.updateTrigger(t.id, ORG, { enabled: 1 })
      expect((await store.listEnabledScheduleTriggers([ORG])).map((x) => x.id)).toContain(t.id)
      expect((await store.listTriggers(ORG, a.id)).map((x) => x.id)).toEqual([t.id])
      const ev = await store.createTrigger({
        id: uuid(),
        org_id: ORG,
        agent_id: a.id,
        kind: "event",
        on_event: '{"github":{"event":"push","repository":"o/r"}}',
        instruction: "check the push",
      })
      const events = (await store.listEnabledEventTriggers()).map((x) => x.id)
      expect(events).toContain(ev.id)
      expect(events).not.toContain(t.id)
      expect((await store.listEnabledScheduleTriggers([ORG])).map((x) => x.id)).not.toContain(ev.id)
      await store.updateTrigger(ev.id, ORG, { enabled: 0 })
      expect((await store.listEnabledEventTriggers()).map((x) => x.id)).not.toContain(ev.id)
      expect(await store.deleteTrigger(t.id, ORG)).toBe(true)
      expect(await store.getTrigger(t.id)).toBeNull()
    })

    it("accounts: a person sees their own and the workspace pool, never a teammate's", async () => {
      const mine = await store.createAccount({
        id: uuid(),
        org_id: ORG,
        user_id: "u_me",
        provider: "claude",
        kind: "oauth",
      })
      const pool = await store.createAccount({
        id: uuid(),
        org_id: ORG,
        user_id: "__workspace__",
        provider: "codex",
        kind: "api_key",
      })
      const theirs = await store.createAccount({
        id: uuid(),
        org_id: ORG,
        user_id: "u_them",
        provider: "claude",
        kind: "oauth",
      })
      const seen = (await store.listAccounts(ORG, "u_me")).map((x) => x.id)
      expect(seen).toContain(mine.id)
      expect(seen).toContain(pool.id)
      expect(seen).not.toContain(theirs.id)
      expect(mine.status).toBe("not_checked")
      expect(
        await store.updateAccount(mine.id, ORG, { status: "ready", hint: "…abcd" }),
      ).toMatchObject({
        status: "ready",
        hint: "…abcd",
      })
      expect(await store.deleteAccount(mine.id, "org_other")).toBe(false)
      expect(await store.deleteAccount(mine.id, ORG)).toBe(true)
    })

    it("model secrets leave with the member, the user, and the workspace; the workspace takes its agents", async () => {
      const org = `org_purge_${uuid()}`
      const other = `org_purge_${uuid()}`
      const leaver = `u_leave_${uuid()}`
      const stayer = `u_stay_${uuid()}`
      const gone = `u_gone_${uuid()}`
      await store.setWorkspace(org, "Purge")
      await store.setWorkspace(other, "Elsewhere")
      for (const [o, u] of [
        [org, leaver],
        [org, stayer],
        [org, gone],
        [other, gone],
      ] as const)
        await store.setMembership({ id: uuid(), org_id: o, user_id: u, role: "editor" })
      const acct = (o: string, user_id: string) =>
        store.createAccount({
          id: uuid(),
          org_id: o,
          user_id,
          provider: "claude",
          kind: "api_key",
          secret_enc: "v1.secret",
        })
      const plan = (o: string, user_id: string | null) =>
        store.createPlan({
          id: uuid(),
          org_id: o,
          user_id,
          kind: "broker",
          provider: "composio",
          secret_enc: "v1.plan",
        })
      const leaverKey = await acct(org, leaver)
      const leaverPlan = await plan(org, leaver)
      const goneElsewherePlan = await plan(other, gone)
      const stayerKey = await acct(org, stayer)
      const pool = await acct(org, "__workspace__")
      const goneHere = await acct(org, gone)
      const goneThere = await acct(other, gone)
      const otherPool = await acct(other, "__workspace__")

      // What a member started: an agent of theirs, and an open job they asked a teammate's.
      const leaversAgent = await store.createAgent({
        id: uuid(),
        org_id: org,
        name: "leaver's",
        token: `tok_${uuid()}`,
        role: "editor",
        created_by: leaver,
      })
      const stayersAgent = await store.createAgent({
        id: uuid(),
        org_id: org,
        name: "stayer's",
        token: `tok_${uuid()}`,
        role: "editor",
        created_by: stayer,
      })
      const leaversAsk = await store.createJob({
        id: uuid(),
        org_id: org,
        agent_id: stayersAgent.id,
        kind: "ask",
        instruction: "x",
        asked_by: leaver,
      })
      const stayersAsk = await store.createJob({
        id: uuid(),
        org_id: org,
        agent_id: stayersAgent.id,
        kind: "ask",
        instruction: "y",
        asked_by: stayer,
      })

      // A removed member's personal account and plan go; a teammate's and the pool stay. Their
      // agents pause in the same write; a teammate's do not. (Cancelling their open jobs, with
      // a wake for each asker, is the API's job: lib/jobs.ts standDownMember.)
      await store.removeMembership(org, leaver)
      expect(await store.getAccount(leaverKey.id)).toBeNull()
      expect(await store.getPlan(leaverPlan.id)).toBeNull()
      expect((await store.getAgent(leaversAgent.id))?.paused_at).toBeTruthy()
      expect((await store.getAgent(stayersAgent.id))?.paused_at).toBeNull()
      expect((await store.getJob(leaversAsk.id))?.status).toBe("queued")
      expect((await store.getJob(stayersAsk.id))?.status).toBe("queued")
      expect(await store.getAccount(stayerKey.id)).not.toBeNull()
      expect(await store.getAccount(pool.id)).not.toBeNull()
      // A deleted user's agents lose their key before they lose their creator.
      const goneToken = `tok_${uuid()}`
      const goneAgent = await store.createAgent({
        id: uuid(),
        org_id: other,
        name: "gone's",
        token: goneToken,
        role: "editor",
        created_by: gone,
      })
      expect(await store.getAgentByToken(goneToken)).not.toBeNull()
      // A deleted user's accounts go in every workspace; no pool goes with them.
      await store.deleteUserData(gone)
      expect(await store.getAgentByToken(goneToken)).toBeNull()
      expect(await store.getAgent(goneAgent.id)).toMatchObject({ created_by: null })
      expect((await store.getAgent(goneAgent.id))?.paused_at).toBeTruthy()
      expect(await store.getAccount(goneHere.id)).toBeNull()
      expect(await store.getAccount(goneThere.id)).toBeNull()
      expect(await store.getPlan(goneElsewherePlan.id)).toBeNull()
      expect(await store.getAccount(otherPool.id)).not.toBeNull()

      // A deleted workspace takes every account, agent, schedule, job and transcript it held.
      const agent = await store.createAgent({
        id: uuid(),
        org_id: org,
        name: "doomed",
        token: `tok_${uuid()}`,
        role: "editor",
      })
      const keeper = await store.createAgent({
        id: uuid(),
        org_id: other,
        name: "keeper",
        token: `tok_${uuid()}`,
        role: "editor",
      })
      const job = await store.createJob({
        id: uuid(),
        org_id: org,
        agent_id: agent.id,
        kind: "ask",
        instruction: "x",
      })
      await store.addJobMessage({
        id: uuid(),
        job_id: job.id,
        author_kind: "asker",
        author_id: stayer,
        body_md: "x",
      })
      const keptJob = await store.createJob({
        id: uuid(),
        org_id: other,
        agent_id: keeper.id,
        kind: "ask",
        instruction: "y",
      })
      const trigger = await store.createTrigger({
        id: uuid(),
        org_id: org,
        agent_id: agent.id,
        kind: "schedule",
        cron: "0 9 * * *",
        instruction: "refresh",
      })
      // Every other secret the workspace held.
      const poolPlan = await plan(org, null)
      await store.createConnection({
        id: `cn_${uuid()}`,
        org_id: org,
        user_id: stayer,
        kind: "secret",
        secret_enc: "v1.conn",
        broker: "none",
        toolkit: "custom",
        broker_ref: `ref_${uuid()}`,
        status: "active",
      })
      await store.setSlackInstall({
        org_id: org,
        team_id: `T${uuid()}`,
        team_name: "Purge",
        bot_token: "v1.bot",
        bot_user_id: "UBOT",
        created_at: new Date().toISOString(),
      })
      const hook = await store.createWebhook({
        id: uuid(),
        org_id: org,
        url: "https://hooks.test/x",
        secret: "whsec",
        kind: "generic",
        events: "*",
      })
      await store.enqueueDeliveries([
        {
          id: uuid(),
          webhook_id: hook.id,
          url: hook.url,
          secret: hook.secret,
          kind: "generic",
          event_type: "version.published",
          payload: "{}",
        },
      ])
      await store.replaceJoinLink({
        id: `wjl_${uuid()}`,
        org_id: org,
        role: "editor",
        token: `dkj_${uuid()}`,
        created_by: null,
        expires_at: new Date(Date.now() + 60_000).toISOString(),
      })
      // Deleted with a member still seated: their key goes with the workspace.
      expect(await store.getMembership(org, stayer)).not.toBeNull()
      await store.deleteWorkspace(org)
      expect(await store.getAccount(stayerKey.id)).toBeNull()
      expect(await store.getPlan(poolPlan.id)).toBeNull()
      expect(await store.listPlans(org)).toEqual([])
      expect(await store.listConnections(org, stayer)).toEqual([])
      expect(await store.getSlackInstall(org)).toBeNull()
      expect(await store.listWebhooks(org)).toEqual([])
      expect(await store.recentDeliveries(hook.id, 10)).toEqual([])
      expect(await store.getJoinLink(org)).toBeNull()
      expect(await store.getAccount(pool.id)).toBeNull()
      expect(await store.getAgent(agent.id)).toBeNull()
      expect(await store.getJob(job.id)).toBeNull()
      expect(await store.listJobMessages(job.id)).toEqual([])
      expect(await store.getTrigger(trigger.id)).toBeNull()
      // Another workspace's rows are untouched.
      expect(await store.getAgent(keeper.id)).not.toBeNull()
      expect(await store.getJob(keptJob.id)).not.toBeNull()
      expect(await store.getAccount(otherPool.id)).not.toBeNull()
    })

    it("addJobCost accumulates onto any job whatever its status, and sumJobCostSince sees it", async () => {
      const org = `org_cost_${uuid()}`
      const a = await mkAgent({ org_id: org })
      const j = await store.createJob({
        id: uuid(),
        org_id: org,
        agent_id: a.id,
        kind: "ask",
        instruction: "spend",
      })
      // Unknown cost starts null; the first add makes it a number.
      expect((await store.getJob(j.id))?.cost_micro_usd).toBeNull()
      await store.addJobCost(j.id, 1_000)
      await store.updateJob(j.id, { status: "cancelled" })
      // A late report on a stopped job still adds.
      await store.addJobCost(j.id, 250)
      expect((await store.getJob(j.id))?.cost_micro_usd).toBe(1_250)
      expect(await store.sumJobCostSince(org, at(-60_000))).toBe(1_250)
      // A missing job is a no-op, not an error.
      await store.addJobCost(`job_${uuid()}`, 5)
    })

    it("a job keeps its payer; spend sums and claims follow it", async () => {
      const org = `org_payer_${uuid()}`
      const a = await mkAgent({ org_id: org, created_by: "u_maker", max_concurrency: 10 })
      const job = async (payer_id: string | null, cost: number) => {
        const j = await store.createJob({
          id: uuid(),
          org_id: org,
          agent_id: a.id,
          kind: "ask",
          instruction: "x",
          payer_id,
        })
        if (cost) await store.addJobCost(j.id, cost)
        return j
      }
      const maker = await job("u_maker", 100)
      expect(maker.payer_id).toBe("u_maker")
      await job("u_asker", 20)
      await job(null, 3)
      const since = at(-60_000)
      expect(await store.sumJobCostSince(org, since)).toBe(123)
      expect(await store.sumJobCostSince(org, since, "u_maker")).toBe(100)
      expect(await store.sumJobCostSince(org, since, "u_asker")).toBe(20)
      expect(await store.sumJobCostSince(org, since, "u_nobody")).toBe(0)
      // A claim leaves held payers' jobs queued, the pool included when named.
      const claimed = await store.claimJobs(a.id, 10, at(600_000), at(0), ["u_maker", null])
      expect(claimed.map((j) => j.payer_id)).toEqual(["u_asker"])
    })

    it("listOpenGraphJobs lists queued and running graph jobs only", async () => {
      const a = await mkAgent()
      const queued = await mkJob(a.id, { kind: "graph" })
      const running = await mkJob(a.id, { kind: "graph" })
      await store.updateJob(running.id, { status: "running" })
      const done = await mkJob(a.id, { kind: "graph" })
      await store.updateJob(done.id, { status: "succeeded" })
      const waiting = await mkJob(a.id, { kind: "graph" })
      await store.updateJob(waiting.id, { status: "needs_you" })
      const plain = await mkJob(a.id)
      const ids = (await store.listOpenGraphJobs(200)).map((j) => j.id)
      expect(ids).toContain(queued.id)
      expect(ids).toContain(running.id)
      expect(ids).not.toContain(done.id)
      expect(ids).not.toContain(waiting.id)
      expect(ids).not.toContain(plain.id)
    })
  })

  describe(`${label}: contexts + sessions`, () => {
    const newContext = async () => {
      const manifest = await store.createArtifact(newArtifact({ kind: "bundle" }))
      return store.createContext({
        id: uuid(),
        org_id: ORG,
        name: `analytics_${uuid().slice(0, 8)}`,
        agent_id: uuid(),
        manifest_artifact_id: manifest.id,
        created_by: "rob",
      })
    }

    it("creates a context, lists it by workspace, resolves by id", async () => {
      const ctx = await newContext()
      expect(await store.getContext(ctx.id)).toMatchObject({ name: ctx.name })
      expect((await store.listContexts(ORG)).some((x) => x.id === ctx.id)).toBe(true)
      expect(await store.listContexts(`other_${uuid()}`)).toHaveLength(0)
    })

    it("rejects a duplicate context name within a workspace", async () => {
      const ctx = await newContext()
      await expect(
        store.createContext({
          id: uuid(),
          org_id: ORG,
          name: ctx.name,
          agent_id: uuid(),
          manifest_artifact_id: ctx.manifest_artifact_id,
          created_by: "rob",
        }),
      ).rejects.toThrow()
    })

    it("deleteArtifact on a manifest cascades its context", async () => {
      const ctx = await newContext()
      // Without the cascade this FK-throws on pg/D1 (context.manifest_artifact_id).
      await store.deleteArtifact(ctx.manifest_artifact_id, ORG)
      expect(await store.getContext(ctx.id)).toBeNull()
    })

    it("deleteContext is scoped to its workspace", async () => {
      const ctx = await newContext()
      // Wrong workspace: a no-op, so another tenant's delete cannot touch the context.
      await store.deleteContext(ctx.id, `other_${uuid()}`)
      expect(await store.getContext(ctx.id)).not.toBeNull()
      await store.deleteContext(ctx.id, ORG)
      expect(await store.getContext(ctx.id)).toBeNull()
    })

    // Imported contexts (a paper fetched from arXiv). The queue and the request gate are
    // the two primitives every driver must get right for one deployment's workers to
    // fetch one job at a time and never faster than the upstream allows.
    const newImport = async (ref: string, scope = "https://derive.test") => {
      const manifest = await store.createArtifact(newArtifact({ kind: "doc" }))
      const ctx = await store.createContext({
        id: uuid(),
        org_id: ORG,
        name: `arXiv:${ref}-${uuid().slice(0, 6)}`,
        agent_id: uuid(),
        manifest_artifact_id: manifest.id,
        created_by: "rob",
        ask_policy: "workspace",
        import_source: "arxiv",
        import_ref: ref,
      })
      const job = await store.enqueueImportJob({
        id: uuid(),
        org_id: ORG,
        context_id: ctx.id,
        requested_by: "rob",
        kind: "arxiv",
        ref,
        scope,
      })
      return { ctx, job }
    }

    it("import jobs: one claim per scope, retry when due, lapsed lease reclaimed, resume markers", async () => {
      const ref = `2401.${uuid().slice(0, 5).replace(/\D/g, "1")}`
      const { ctx, job } = await newImport(ref)
      expect(job).toMatchObject({ status: "pending", attempts: 0, context_id: ctx.id })
      expect(await store.getImportJobForContext(ctx.id)).toMatchObject({ id: job.id })
      expect((await store.getImportJobsForContexts([ctx.id, uuid()])).map((j) => j.id)).toEqual([
        job.id,
      ])
      expect(await store.findContextByImport(ORG, "arxiv", ref)).toMatchObject({ id: ctx.id })
      expect(await store.findContextByImport(ORG, "arxiv", "0000.00000")).toBeNull()

      const t0 = "2999-01-01T00:00:00.000Z"
      const lease = "2999-01-01T00:04:00.000Z"
      // Another deployment's worker never sees this job.
      expect(await store.claimDueImportJob(t0, lease, "https://other.test", "w0:a")).toBeNull()
      const claimed = await store.claimDueImportJob(t0, lease, "https://derive.test", "w1:a")
      expect(claimed).toMatchObject({
        id: job.id,
        status: "fetching",
        attempts: 1,
        lease_until: lease,
        claim_token: "w1:a",
      })
      // Held: a second worker on the same scope gets nothing until the lease lapses.
      expect(await store.claimDueImportJob(t0, lease, "https://derive.test", "w2:a")).toBeNull()
      await store.updateImportJob(job.id, { paper_artifact_id: "a_paper", resolved_version: 2 })
      const reclaimed = await store.claimDueImportJob(
        "2999-01-01T00:05:00.000Z",
        "2999-01-01T00:09:00.000Z",
        "https://derive.test",
        "w2:b",
      )
      expect(reclaimed).toMatchObject({
        id: job.id,
        attempts: 2,
        paper_artifact_id: "a_paper",
        claim_token: "w2:b",
      })

      // A failed job is due only after its backoff.
      await store.updateImportJob(job.id, {
        status: "failed",
        lease_until: null,
        error_code: "unavailable",
        error_detail: "503",
        next_attempt_at: "2999-01-01T01:00:00.000Z",
      })
      expect(await store.countActiveImportJobs(ORG)).toBeGreaterThanOrEqual(1)
      expect(
        await store.claimDueImportJob(
          "2999-01-01T00:30:00.000Z",
          lease,
          "https://derive.test",
          "w3:a",
        ),
      ).toBeNull()
      expect(
        await store.claimDueImportJob(
          "2999-01-01T01:00:00.000Z",
          lease,
          "https://derive.test",
          "w3:b",
        ),
      ).toMatchObject({ id: job.id, attempts: 3 })
      await store.updateImportJob(job.id, {
        status: "ready",
        lease_until: null,
        manifest_version: 2,
      })
      expect(await store.getImportJob(job.id)).toMatchObject({
        status: "ready",
        manifest_version: 2,
      })
      expect(
        await store.claimDueImportJob(
          "2999-01-02T00:00:00.000Z",
          lease,
          "https://derive.test",
          "w4:a",
        ),
      ).toBeNull()
    })

    it("import jobs: a claim's writes are its own, and a job that keeps being cut off stops being due", async () => {
      const scope = `https://cutoff-${uuid()}.test`
      const { job } = await newImport(`2402.${uuid().slice(0, 5).replace(/\D/g, "2")}`, scope)
      const t0 = "2999-01-01T00:00:00.000Z"
      const lease = "2999-01-01T00:04:00.000Z"
      expect(await store.claimDueImportJob(t0, lease, scope, "w1:first")).toMatchObject({
        attempts: 1,
      })
      // The owning claim's write lands; any other token lands nowhere, and says so.
      const renewed = "2999-01-01T00:08:00.000Z"
      expect(await store.updateImportJob(job.id, { lease_until: renewed }, "w1:first")).toBe(true)
      expect(await store.updateImportJob(job.id, { status: "ready" }, "w9:stale")).toBe(false)
      expect(await store.getImportJob(job.id)).toMatchObject({
        status: "fetching",
        lease_until: renewed,
        claim_token: "w1:first",
      })
      // A write without a token (a requeue from a route) always lands, and clearing the
      // token takes the claim away from the worker that held it.
      expect(await store.updateImportJob(job.id, { claim_token: null })).toBe(true)
      expect(await store.updateImportJob(job.id, { status: "ready" }, "w1:first")).toBe(false)
      expect(await store.updateImportJob(uuid(), { status: "ready" })).toBe(false)

      // Cut off on every attempt: each claim lapses without writing anything. The lapse of
      // the last attempt is claimable once more, for the worker to record it dead, and then
      // the job is never due again.
      await store.updateImportJob(job.id, { status: "fetching", attempts: 3, lease_until: t0 })
      expect(
        await store.claimDueImportJob(
          "2999-01-01T00:10:00.000Z",
          "2999-01-01T00:14:00.000Z",
          scope,
          "w2:over",
        ),
      ).toMatchObject({ id: job.id, attempts: 4, claim_token: "w2:over" })
      expect(
        await store.claimDueImportJob(
          "2999-01-01T00:20:00.000Z",
          "2999-01-01T00:24:00.000Z",
          scope,
          "w3:never",
        ),
      ).toBeNull()
    })

    it("import lease: compare-and-set, the upstream's next allowed instant, release", async () => {
      const scope = `https://lease-${uuid()}.test`
      const t0 = "2999-01-01T00:00:00.000Z"
      expect(
        await store.acquireImportLease("arxiv", scope, "w1", t0, "2999-01-01T00:04:00.000Z"),
      ).toBe(true)
      expect(
        await store.acquireImportLease("arxiv", scope, "w2", t0, "2999-01-01T00:04:00.000Z"),
      ).toBe(false)
      expect(await store.getImportLease("arxiv", scope)).toMatchObject({ holder: "w1" })
      // Only the holder can restamp it.
      await store.updateImportLease("arxiv", scope, "w2", {
        next_allowed_at: "2999-01-01T00:00:03.000Z",
      })
      expect((await store.getImportLease("arxiv", scope))?.next_allowed_at).toBe(t0)
      await store.updateImportLease("arxiv", scope, "w1", {
        holder: null,
        lease_until: null,
        next_allowed_at: "2999-01-01T00:00:03.000Z",
      })
      // Released, but the upstream said not before :03.
      expect(
        await store.acquireImportLease(
          "arxiv",
          scope,
          "w2",
          "2999-01-01T00:00:02.000Z",
          "2999-01-01T00:04:02.000Z",
        ),
      ).toBe(false)
      expect(
        await store.acquireImportLease(
          "arxiv",
          scope,
          "w2",
          "2999-01-01T00:00:03.000Z",
          "2999-01-01T00:04:03.000Z",
        ),
      ).toBe(true)
      // A lapsed lease is taken over.
      expect(
        await store.acquireImportLease(
          "arxiv",
          scope,
          "w3",
          "2999-01-01T00:05:00.000Z",
          "2999-01-01T00:09:00.000Z",
        ),
      ).toBe(true)
      expect(await store.getImportLease("arxiv", scope)).toMatchObject({ holder: "w3" })
    })

    it("an imported paper carries the repository that implements it", async () => {
      const { ctx, job } = await newImport("2403.00007")
      expect(ctx.code_url).toBeNull()
      expect(job).toMatchObject({
        code_status: null,
        code_error: null,
        code_ref: null,
        code_commit: null,
      })

      // Attached at import time or later: the same column either way.
      await store.setContextCodeUrl(ctx.id, "https://github.com/o/r")
      expect((await store.getContext(ctx.id))?.code_url).toBe("https://github.com/o/r")

      // The repository's fetch state is the job's, and it is NOT the job's status: a
      // repository that could not be fetched leaves the paper's import ready.
      await store.updateImportJob(job.id, {
        status: "ready",
        code_status: "failed",
        code_error: "the repository could not be reached",
        code_ref: "github.com/o/r",
      })
      expect(await store.getImportJob(job.id)).toMatchObject({
        status: "ready",
        code_status: "failed",
        code_error: "the repository could not be reached",
        code_ref: "github.com/o/r",
      })

      // A fetch that lands records the commit the repository's archive named.
      const commit = "0123456789abcdef0123456789abcdef01234567"
      await store.updateImportJob(job.id, {
        code_status: "ready",
        code_error: null,
        code_commit: commit,
      })
      expect(await store.getImportJob(job.id)).toMatchObject({
        code_status: "ready",
        code_ref: "github.com/o/r",
        code_commit: commit,
      })

      // Removing the implementation clears the link.
      await store.setContextCodeUrl(ctx.id, null)
      expect((await store.getContext(ctx.id))?.code_url).toBeNull()
    })

    it("an imported paper links one implementation analysis, and loses it with the analysis", async () => {
      const { ctx } = await newImport("2403.00008")
      expect(ctx.analysis_artifact_id).toBeNull()
      const a = await store.createArtifact(newArtifact({ kind: "bundle" }))
      const b = await store.createArtifact(newArtifact({ kind: "bundle" }))
      // The link is conditional on what the Context points at now: of two racing, one wins.
      expect(await store.setContextAnalysis(ctx.id, a.id, null)).toBe(true)
      expect(await store.setContextAnalysis(ctx.id, b.id, null)).toBe(false)
      expect(await store.setContextAnalysis(ctx.id, a.id, a.id)).toBe(true)
      expect((await store.getContext(ctx.id))?.analysis_artifact_id).toBe(a.id)
      // Found from either side: the paper the Context is, and the analysis it links.
      expect((await store.listContextsForArtifact(a.id)).map((x) => x.id)).toEqual([ctx.id])
      expect(
        (await store.listContextsForArtifact(ctx.manifest_artifact_id)).map((x) => x.id),
      ).toEqual([ctx.id])
      expect(await store.listContextsForArtifact(b.id)).toEqual([])
      // Deleting the analysis unlinks it; the Context and its paper stay.
      await store.deleteArtifact(a.id, ORG)
      expect(await store.getContext(ctx.id)).toMatchObject({ analysis_artifact_id: null })
    })

    it("renameContext keeps the per-workspace unique name", async () => {
      const a = await newContext()
      const b = await newContext()
      await store.renameContext(a.id, "Attention Is All You Need")
      expect((await store.getContext(a.id))?.name).toBe("Attention Is All You Need")
      await expect(store.renameContext(b.id, "Attention Is All You Need")).rejects.toThrow()
      expect((await store.getContext(b.id))?.name).toBe(b.name)
    })

    it("deleteContext and deleteArtifact on the manifest clear the import job", async () => {
      const first = await newImport("2402.00001")
      await store.deleteContext(first.ctx.id, ORG)
      expect(await store.getImportJob(first.job.id)).toBeNull()
      const second = await newImport("2402.00002")
      // Without the cascade this FK-throws on pg/D1 (import_job.context_id).
      await store.deleteArtifact(second.ctx.manifest_artifact_id, ORG)
      expect(await store.getContext(second.ctx.id)).toBeNull()
      expect(await store.getImportJob(second.job.id)).toBeNull()
    })
  })

  describe(`${label}: Skill indexes and usage truth`, () => {
    it("replaces version-scoped relations and keeps incoming/outgoing reads workspace-scoped", async () => {
      const source = await store.createArtifact(newArtifact({ kind: "bundle" }))
      const target = await store.createArtifact(newArtifact({ kind: "bundle" }))
      await store.replaceSkillRelations(ORG, source.id, 2, [
        {
          id: uuid(),
          org_id: ORG,
          source_artifact_id: source.id,
          source_version: 2,
          target_artifact_id: target.id,
          target_version: 4,
          kind: "requires",
        },
      ])
      expect(await store.listSkillRelations(source.id, ORG)).toMatchObject([
        { source_version: 2, target_version: 4, kind: "requires" },
      ])
      expect(await store.listSkillRelations(target.id, ORG)).toHaveLength(1)
      expect(await store.listSkillRelations(source.id, `org_${uuid()}`)).toEqual([])

      await store.replaceSkillRelations(ORG, source.id, 2, [
        {
          id: uuid(),
          org_id: ORG,
          source_artifact_id: source.id,
          source_version: 2,
          target_artifact_id: target.id,
          target_version: 5,
          kind: "recommends",
        },
      ])
      expect(await store.listSkillRelations(source.id, ORG)).toMatchObject([
        { source_version: 2, target_version: 5, kind: "recommends" },
      ])
    })

    it("upserts native installation state without recording a local path", async () => {
      const skill = await store.createArtifact(newArtifact({ kind: "bundle" }))
      const base = {
        id: uuid(),
        org_id: ORG,
        skill_artifact_id: skill.id,
        skill_version: 3,
        scope_kind: "project" as const,
        opaque_scope_id: "sha256:project-a",
        client: "codex" as const,
        digest: "sha256:bundle-v3",
        policy: "pinned" as const,
        installed_by: "u1",
        updated_at: "2026-09-01T20:00:00.000Z",
      }
      await store.upsertSkillInstallation(base)
      await store.upsertSkillInstallation({
        ...base,
        id: uuid(),
        skill_version: 4,
        digest: "sha256:bundle-v4",
        updated_at: "2026-09-01T21:00:00.000Z",
      })
      expect(await store.listSkillInstallations(skill.id, ORG)).toMatchObject([
        {
          skill_version: 4,
          opaque_scope_id: "sha256:project-a",
          client: "codex",
          removed_at: null,
        },
      ])
    })

    it("deduplicates observed Skill use and stores scan coverage", async () => {
      const skill = await store.createArtifact(newArtifact({ kind: "bundle" }))
      const use = {
        id: uuid(),
        event_id: "scan-event-1",
        org_id: ORG,
        skill_artifact_id: skill.id,
        skill_version: 2,
        used_by: "u1",
        client: "claude" as const,
        stage: "loaded" as const,
        evidence: "structured_log" as const,
        skill_digest: "a".repeat(64),
        opaque_session_id: "b".repeat(64),
        occurred_at: "2026-09-05T20:00:00.000Z",
        updated_at: "2026-09-05T20:00:00.000Z",
      }
      await store.recordSkillUse(use)
      await store.recordSkillUse({ ...use, id: uuid(), useful: 1 })
      expect(await store.skillLocalUsage(skill.id, ORG)).toMatchObject([
        {
          skill_version: 2,
          client: "claude",
          stage: "loaded",
          evidence: "structured_log",
          count: 1,
          useful: 1,
        },
      ])

      const coverage = {
        id: uuid(),
        org_id: ORG,
        scanned_by: "u1",
        client: "claude" as const,
        source_files: 4,
        sessions_scanned: 4,
        records_scanned: 200,
        parser_version: 1,
        scanned_at: "2026-09-05T20:01:00.000Z",
        updated_at: "2026-09-05T20:01:00.000Z",
      }
      await store.upsertSkillScanCoverage(coverage)
      await store.upsertSkillScanCoverage({
        ...coverage,
        id: uuid(),
        sessions_scanned: 5,
        updated_at: "2026-09-05T20:02:00.000Z",
      })
      expect(await store.listSkillScanCoverage(ORG)).toMatchObject([
        { client: "claude", sessions_scanned: 5 },
      ])
      expect(await store.listSkillScanCoverage(`org_${uuid()}`)).toEqual([])
    })

    it("deduplicates local artifact scans and queries opaque sessions", async () => {
      const graph = await store.createArtifact(newArtifact())
      const output = await store.createArtifact(newArtifact())
      await store.addVersion(graph.id, newVersion())
      await store.addVersion(output.id, newVersion())
      const read = {
        id: uuid(),
        event_id: "artifact-scan-read",
        org_id: ORG,
        artifact_id: graph.id,
        artifact_version: 1,
        scanned_by: "u1",
        client: "codex" as const,
        action: "read" as const,
        evidence: "structured_tool_result" as const,
        opaque_session_id: "a".repeat(64),
        occurred_at: "2026-09-07T20:00:00.000Z",
        created_at: "2026-09-07T20:01:00.000Z",
      }
      const first = await store.recordArtifactScanEvent(read)
      const duplicate = await store.recordArtifactScanEvent({ ...read, id: uuid() })
      expect(duplicate.id).toBe(first.id)
      await store.recordArtifactScanEvent({
        ...read,
        id: uuid(),
        event_id: "artifact-scan-publish",
        artifact_id: output.id,
        action: "published",
        occurred_at: "2026-09-07T20:00:10.000Z",
      })
      expect(await store.listArtifactScanEvents(graph.id, ORG)).toMatchObject([
        { event_id: "artifact-scan-read", action: "read" },
      ])
      expect(
        await store.listArtifactScanSessionEvents(ORG, [
          { scannedBy: "u1", opaqueSessionId: "a".repeat(64) },
        ]),
      ).toHaveLength(2)
      expect(
        await store.listArtifactScanSessionEvents(ORG, [
          { scannedBy: "u2", opaqueSessionId: "a".repeat(64) },
        ]),
      ).toEqual([])

      const coverage = {
        id: uuid(),
        org_id: ORG,
        scanned_by: "u1",
        client: "codex" as const,
        source_files: 2,
        sessions_scanned: 3,
        records_scanned: 100,
        parser_version: 1,
        scanned_at: "2026-09-07T20:02:00.000Z",
        updated_at: "2026-09-07T20:02:00.000Z",
      }
      await store.upsertArtifactScanCoverage(coverage)
      await store.upsertArtifactScanCoverage({
        ...coverage,
        id: uuid(),
        records_scanned: 120,
      })
      expect(await store.listArtifactScanCoverage(ORG)).toMatchObject([
        { client: "codex", records_scanned: 120 },
      ])
    })

    it("counts a Skill's runs by version and keeps Artifact provenance deterministic", async () => {
      const skill = await store.createArtifact(newArtifact({ kind: "bundle" }))
      await store.addVersion(skill.id, newVersion({ content_type: "derive/skill" }))
      const agent = await store.createAgent({
        id: uuid(),
        org_id: ORG,
        name: `skill-agent-${uuid()}`,
        token: `tok_${uuid()}`,
        role: "editor",
      })
      await store.updateAgent(agent.id, ORG, { instructions_artifact_id: skill.id })
      for (const id of [uuid(), uuid()])
        await store.createJob({
          id,
          org_id: ORG,
          agent_id: agent.id,
          kind: "ask",
          instruction: "use the skill",
        })
      // A job of an agent on other instructions is not this Skill's run.
      const other = await store.createAgent({
        id: uuid(),
        org_id: ORG,
        name: `other-agent-${uuid()}`,
        token: `tok_${uuid()}`,
        role: "editor",
      })
      await store.createJob({
        id: uuid(),
        org_id: ORG,
        agent_id: other.id,
        kind: "ask",
        instruction: "something else",
      })

      const workflow = await store.createArtifact(newArtifact())
      const workflowVersion = await store.addVersion(workflow.id, newVersion())
      const binding = {
        id: uuid(),
        org_id: ORG,
        artifact_id: workflow.id,
        artifact_version: workflowVersion.n,
        skill_artifact_id: skill.id,
        skill_version: 1,
        role: "workflow-definition" as const,
        linked_by: "migration",
      }
      await store.linkArtifactSkill(binding)
      await store.linkArtifactSkill({ ...binding, id: uuid() })
      expect(await store.listArtifactSkillLinks(workflow.id, workflowVersion.n, ORG)).toHaveLength(
        1,
      )
      expect(await store.listArtifactSkillLinkHistory(workflow.id, ORG)).toHaveLength(1)
      expect(await store.listSkillArtifactLinks(skill.id, ORG)).toHaveLength(1)
      const usage = await store.skillUsage(skill.id, ORG)
      expect(usage.runs).toMatchObject([{ skill_version: 1, count: 2 }])
      expect(await store.skillUsage(skill.id, `org_${uuid()}`)).toEqual({ runs: [] })
    })
  })

  describe(`${label}: deleteArtifact`, () => {
    it("hard-deletes the artifact row and all FK-dependent rows", async () => {
      const a = await store.createArtifact(newArtifact())
      const thread = uuid()
      const dv = await store.addVersion(a.id, newVersion())
      // Same trap for the view ledger and its reads: both carry a NOT NULL FK to
      // artifact(id), and neither is a drizzle model, so check-delete-cascade.mjs cannot
      // see them. Postgres enforces the FK; better-sqlite3 does not, so only a live
      // delete catches a miss here.
      await store.recordView({
        id: uuid(),
        artifact_id: a.id,
        version: 1,
        viewer: "anon_reader",
        viewer_kind: "anon",
      })
      await store.confirmRead(a.id, "anon_reader", new Date(Date.now() + 60_000).toISOString())
      // Facts hang off the version by artifact_id — a delete that doesn't clear them
      // first hits a FOREIGN KEY constraint (found by deleting a fact-bearing artifact live).
      await store.setVersionData(a.id, dv.n, [
        { id: uuid(), slot: "checks", json: `{"pass":1}`, size_bytes: 10, gen: 1 },
      ])
      await store.createComment({
        id: uuid(),
        artifact_id: a.id,
        thread_id: thread,
        base_version: 1,
        body_md: "hi",
        author: "amy",
      })
      await store.setArtifactMember({
        id: uuid(),
        artifact_id: a.id,
        user_id: "bob",
        role: "viewer",
      })
      // An artifact-SCOPED webhook FKs to artifact.id too — the same trap as version_data,
      // and it was live in the codebase until scripts/check-delete-cascade.mjs named it.
      await store.createWebhook({
        id: uuid(),
        org_id: ORG,
        artifact_id: a.id,
        url: "https://example.test/hook",
        secret: "s",
        kind: "generic",
        events: "*",
      })
      await store.setFavorite(a.id, "amy")
      await store.setArtifactTags(a.id, ["del-tag"])
      await store.setSlackThreadLink({
        id: uuid(),
        org_id: ORG,
        artifact_id: a.id,
        thread_id: thread,
        channel: "C1",
        message_ts: "1.1",
        created_at: "2026-01-01T00:00:00.000Z",
      })
      await store.putSharedState({
        id: uuid(),
        artifact_id: a.id,
        key: "bugs",
        json: `[{"id":"b1"}]`,
        expected_version: 0,
        updated_by_id: "amy",
        updated_by_name: "Amy",
        updated_at: "2026-01-01T00:00:00.000Z",
      })
      await store.appendSharedStateActivity({
        id: uuid(),
        artifact_id: a.id,
        key: "bugs",
        version: 1,
        action: "add",
        item_id: "b1",
        actor_id: "amy",
        actor_name: "Amy",
        created_at: "2026-01-01T00:00:00.000Z",
      })

      await store.deleteArtifact(a.id, ORG)

      expect(await store.getByShortId(a.short_id)).toBeNull()
      expect(await store.getArtifactById(a.id)).toBeNull()
      expect(await store.listVersions(a.id)).toHaveLength(0)
      expect(await store.getVersionData(a.id, dv.n)).toHaveLength(0)
      expect(await store.listComments(a.id)).toHaveLength(0)
      expect(await store.getArtifactMember(a.id, "bob")).toBeNull()
      expect(await store.listUserFavoriteIds("amy")).not.toContain(a.id)
      expect(await store.artifactIdsByTag("del-tag")).not.toContain(a.id)
      expect(await store.getSharedState(a.id, "bugs")).toBeNull()
      expect(await store.listSharedStateActivity(a.id, "bugs", 10)).toHaveLength(0)
      // The Slack thread link is thread-keyed, not artifact_id-obvious — regression guard
      // that it's cleaned too (it was orphaned before).
      expect(await store.listSlackThreadLinksByThread(thread)).toHaveLength(0)
    })
  })

  describe(`${label}: deleteThread`, () => {
    it("hard-removes a thread's comments, notifications, and Slack link — scoped to the thread", async () => {
      const a = await store.createArtifact(newArtifact())
      const dead = uuid()
      const kept = uuid()
      const mkComment = (thread: string, body: string) =>
        store.createComment({
          id: uuid(),
          artifact_id: a.id,
          thread_id: thread,
          base_version: 1,
          body_md: body,
          author: "amy",
        })
      // The doomed thread (root + reply) and a sibling thread that must survive.
      await mkComment(dead, "root")
      await mkComment(dead, "reply")
      await mkComment(kept, "untouched")
      const mkNotif = (thread: string, commentId: string) =>
        store.createNotification({
          id: uuid(),
          user_id: "bob",
          actor: "amy",
          kind: "mention",
          artifact_id: a.id,
          artifact_short_id: a.short_id,
          artifact_title: null,
          thread_id: thread,
          comment_id: commentId,
          preview: "hi",
        })
      await mkNotif(dead, uuid())
      await mkNotif(kept, uuid())
      await store.setSlackThreadLink({
        id: uuid(),
        org_id: ORG,
        artifact_id: a.id,
        thread_id: dead,
        channel: "C1",
        message_ts: "1.1",
        created_at: "2026-01-01T00:00:00.000Z",
      })

      await store.deleteThread(a.id, dead)

      // The whole dead thread is gone — no ghost, no dangling notification or Slack link.
      const comments = await store.listComments(a.id)
      expect(comments.map((c) => c.thread_id)).toEqual([kept])
      expect(await store.listSlackThreadLinksByThread(dead)).toHaveLength(0)
      const notifs = await store.listNotifications("bob", 50)
      expect(notifs.map((n) => n.thread_id)).toEqual([kept]) // the sibling's survives
    })
  })

  describe(`${label}: full-text search index`, () => {
    const ids = (hits: { id: string }[]) => hits.map((h) => h.id).sort()
    it("indexes text, finds it ranked, scoped to one org; reindex/unindex mutate it", async () => {
      const a = await store.createArtifact(newArtifact())
      const b = await store.createArtifact(newArtifact())
      const elsewhere = await store.createArtifact(newArtifact({ org_id: `org_${uuid()}` }))
      await store.indexArtifact(
        a.id,
        ORG,
        "Revenue report",
        "quarterly revenue grew twenty percent",
      )
      await store.indexArtifact(b.id, ORG, "Costs", "operating costs held flat this period")
      await store.indexArtifact(elsewhere.id, elsewhere.org_id, "Revenue", "revenue in another org")

      // Relevance: "revenue" finds a, not b; "costs" finds b, not a.
      expect(ids(await store.searchArtifactIds(ORG, "revenue", 10))).toEqual([a.id])
      expect(ids(await store.searchArtifactIds(ORG, "costs", 10))).toEqual([b.id])
      if (store.searchArtifactIdsMany) {
        const batch = await store.searchArtifactIdsMany(ORG, ["revenue", "costs", "!!!"], 10)
        expect(batch.map(ids)).toEqual([[a.id], [b.id], []])
      }
      // Org isolation: the same-word artifact in another org never leaks into ORG.
      expect(ids(await store.searchArtifactIds(ORG, "revenue", 10))).not.toContain(elsewhere.id)
      expect(ids(await store.searchArtifactIds(elsewhere.org_id, "revenue", 10))).toEqual([
        elsewhere.id,
      ])
      // Title is searchable too.
      expect(ids(await store.searchArtifactIds(ORG, "report", 10))).toEqual([a.id])

      // Reindex (a new version) REPLACES the prior text.
      await store.indexArtifact(a.id, ORG, "Now", "entirely different subject matter here")
      expect(await store.searchArtifactIds(ORG, "revenue", 10)).toHaveLength(0)
      expect(ids(await store.searchArtifactIds(ORG, "subject", 10))).toEqual([a.id])

      // Unindex drops it.
      await store.unindexArtifact(a.id)
      expect(await store.searchArtifactIds(ORG, "subject", 10)).toHaveLength(0)

      // A punctuation-only query yields nothing — the literal text is never read as
      // query syntax (no FTS injection / no error).
      expect(await store.searchArtifactIds(ORG, "!!! (*)", 10)).toHaveLength(0)
    })

    it("ranks a more-relevant artifact first, and honours the limit", async () => {
      const hi = await store.createArtifact(newArtifact())
      const lo = await store.createArtifact(newArtifact())
      await store.indexArtifact(hi.id, ORG, null, Array(12).fill("kestrel").join(" "))
      await store.indexArtifact(lo.id, ORG, null, "kestrel among many unrelated other words here")
      const ranked = await store.searchArtifactIds(ORG, "kestrel", 10)
      expect(ranked).toHaveLength(2)
      expect(ranked[0]?.id).toBe(hi.id) // far more occurrences → higher rank in both dialects
      expect(ranked[0]?.rank).toBeGreaterThanOrEqual(ranked[1]?.rank ?? 0)
      expect(await store.searchArtifactIds(ORG, "kestrel", 1)).toHaveLength(1)
    })

    it("prefix-matches a partial word onto its whole word (both dialects)", async () => {
      const a = await store.createArtifact(newArtifact())
      await store.indexArtifact(a.id, ORG, null, "the authentication flow uses rotating tokens")
      // A partial word finds the whole word — candidate recall; the caller's grep pass
      // still enforces the exact literal. Same behaviour on fts5 (`"auth"*`) and
      // tsvector (`auth:*`).
      expect(ids(await store.searchArtifactIds(ORG, "auth", 10))).toEqual([a.id])
      expect(ids(await store.searchArtifactIds(ORG, "rotat", 10))).toEqual([a.id])
      // Multiple prefix tokens AND together.
      expect(ids(await store.searchArtifactIds(ORG, "auth token", 10))).toEqual([a.id])
      // A word absent from the text still doesn't match.
      expect(await store.searchArtifactIds(ORG, "invoice", 10)).toHaveLength(0)
    })

    it("deleteArtifact drops the artifact's index row", async () => {
      const a = await store.createArtifact(newArtifact())
      await store.indexArtifact(a.id, ORG, "Ledger", "reconciliation of the general ledger")
      expect(ids(await store.searchArtifactIds(ORG, "reconciliation", 10))).toEqual([a.id])
      await store.deleteArtifact(a.id)
      expect(await store.searchArtifactIds(ORG, "reconciliation", 10)).toHaveLength(0)
    })

    it("moveArtifactOrg re-scopes the index row to the new workspace", async () => {
      const target = `org_${uuid()}`
      const a = await store.createArtifact(newArtifact())
      await store.indexArtifact(a.id, ORG, null, "migration playbook for the platform team")
      expect(ids(await store.searchArtifactIds(ORG, "migration", 10))).toEqual([a.id])
      await store.moveArtifactOrg(a.id, target)
      // Gone from the old workspace's search; present in the new one (its text is
      // unchanged by the move — only the scope column moves).
      expect(await store.searchArtifactIds(ORG, "migration", 10)).toHaveLength(0)
      expect(ids(await store.searchArtifactIds(target, "migration", 10))).toEqual([a.id])
    })

    it("is accent-SENSITIVE identically on both dialects (fts5 remove_diacritics 0 == tsvector 'simple')", async () => {
      const a = await store.createArtifact(newArtifact())
      await store.indexArtifact(a.id, ORG, null, "the café résumé report")
      // The exact accented form matches; the unaccented form does NOT — the same on
      // fts5 and tsvector, and consistent with the byte-literal grep-confirm ("cafe"
      // would not grep "café" either). unicode61's default would fold café→cafe and
      // silently diverge from Postgres; remove_diacritics 0 pins the parity.
      expect(ids(await store.searchArtifactIds(ORG, "café", 10))).toEqual([a.id])
      expect(ids(await store.searchArtifactIds(ORG, "résumé", 10))).toEqual([a.id])
      expect(await store.searchArtifactIds(ORG, "cafe", 10)).toHaveLength(0)
    })

    it("excludeRemoved drops taken-down rows from listArtifacts (the search visibility gate)", async () => {
      const a = await store.createArtifact(newArtifact({ listed: "workspace" }))
      const seen = async (opts: Parameters<typeof store.listArtifacts>[0]) =>
        (await store.listArtifacts(opts)).map((x) => x.id)
      expect(await seen({ orgId: ORG, ids: [a.id] })).toEqual([a.id])
      await store.setArtifactRemoved(a.id, new Date().toISOString())
      // The default (feed) listing still returns the tombstone; the search gate,
      // which reads the live blob, must exclude it — this is what keeps a moderated
      // artifact's text out of workspace search.
      expect(await seen({ orgId: ORG, ids: [a.id] })).toEqual([a.id])
      expect(
        await store.listArtifacts({ orgId: ORG, ids: [a.id], excludeRemoved: true }),
      ).toHaveLength(0)
    })
  })

  describe(`${label}: moderation (reports, takedown, audit)`, () => {
    it("files a report, transitions it, takes down an artifact, logs the action", async () => {
      const a = await store.createArtifact(newArtifact())
      const r = await store.createReport({
        id: uuid(),
        org_id: ORG,
        artifact_id: a.id,
        artifact_short_id: a.short_id,
        reason: "spam",
        detail: "looks off",
      })
      expect(await store.getReport(r.id, ORG)).toMatchObject({ reason: "spam" })
      expect(await store.countOpenReports(ORG)).toBeGreaterThanOrEqual(1)
      expect((await store.listReports(ORG, { state: "open" })).map((x) => x.id)).toContain(r.id)
      await store.setReportState(r.id, "actioned", ORG)
      expect((await store.getReport(r.id, ORG))?.state).toBe("actioned")

      await store.setArtifactRemoved(a.id, new Date().toISOString())
      expect((await store.getArtifactById(a.id))?.removed_at).toBeTruthy()
      await store.setArtifactRemoved(a.id, null)
      expect((await store.getArtifactById(a.id))?.removed_at).toBeFalsy()

      await store.createAuditLog({
        id: uuid(),
        org_id: ORG,
        action: "takedown",
        artifact_id: a.id,
        actor: "amy",
        detail: "removed",
      })
      const log = await store.listAuditLog(ORG, { artifactId: a.id })
      expect(log.map((x) => x.action)).toContain("takedown")
    })

    it("takedownArtifact applies the tombstone, resolves open reports, and audits atomically", async () => {
      const a = await store.createArtifact(newArtifact())
      // Two open reports against this artifact, plus one against another that must
      // be left untouched (the bulk resolve is scoped to the target artifact).
      const r1 = await store.createReport({
        id: uuid(),
        org_id: ORG,
        artifact_id: a.id,
        artifact_short_id: a.short_id,
        reason: "spam",
      })
      const r2 = await store.createReport({
        id: uuid(),
        org_id: ORG,
        artifact_id: a.id,
        artifact_short_id: a.short_id,
        reason: "abuse",
      })
      const other = await store.createArtifact(newArtifact())
      const rOther = await store.createReport({
        id: uuid(),
        org_id: ORG,
        artifact_id: other.id,
        artifact_short_id: other.short_id,
        reason: "unrelated",
      })

      await store.takedownArtifact({
        artifactId: a.id,
        orgId: ORG,
        removedAt: "2026-06-14T00:00:00.000Z",
        audit: {
          id: uuid(),
          org_id: ORG,
          action: "takedown",
          artifact_id: a.id,
          actor: "amy",
          detail: "policy",
        },
      })

      // Tombstone set, both of this artifact's reports actioned, the other left open.
      expect((await store.getArtifactById(a.id))?.removed_at).toBe("2026-06-14T00:00:00.000Z")
      expect((await store.getReport(r1.id, ORG))?.state).toBe("actioned")
      expect((await store.getReport(r2.id, ORG))?.state).toBe("actioned")
      expect((await store.getReport(rOther.id, ORG))?.state).toBe("open")
      // The audit entry landed in the same step.
      const log = await store.listAuditLog(ORG, { artifactId: a.id })
      expect(log.map((x) => x.action)).toContain("takedown")
    })
  })

  describe(`${label}: plans (broker key + monthly limit)`, () => {
    it("resolves a plan personal-first, then the workspace pool", async () => {
      const pool = await store.createPlan({
        id: uuid(),
        org_id: ORG,
        user_id: null,
        kind: "model",
        provider: "anthropic",
        secret_enc: "enc_pool",
      })
      expect(await store.resolvePlan(ORG, "u_amy", "model")).toMatchObject({ id: pool.id })
      const mine = await store.createPlan({
        id: uuid(),
        org_id: ORG,
        user_id: "u_amy",
        kind: "model",
        provider: "anthropic",
        secret_enc: "enc_amy",
      })
      // Whoever initiated the run pays for it: their own plan outranks the shared pool.
      expect(await store.resolvePlan(ORG, "u_amy", "model")).toMatchObject({ id: mine.id })
      // A clock-fired run has no person behind it, so it can only reach the pool.
      expect(await store.resolvePlan(ORG, null, "model")).toMatchObject({ id: pool.id })
      // Hands and thinking are billed separately: a model plan never pays for a broker.
      expect(await store.resolvePlan(ORG, "u_amy", "broker")).toBeNull()

      expect(await store.getPlan(mine.id)).toMatchObject({ provider: "anthropic" })
      expect((await store.listPlans(ORG)).map((p) => p.id)).toEqual(
        expect.arrayContaining([pool.id, mine.id]),
      )
      await store.deletePlan(mine.id, ORG)
      expect(await store.getPlan(mine.id)).toBeNull()
      // Detached, the run falls back to the pool rather than failing to resolve.
      expect(await store.resolvePlan(ORG, "u_amy", "model")).toMatchObject({ id: pool.id })
    })

    it("keeps plans inside their workspace — resolve, list, and delete are all org-scoped", async () => {
      // Every assertion above lives in ONE workspace, so all three org filters could be
      // deleted from the driver and the suite would still pass. A plan is a payment
      // credential; "another tenant can spend it" has to be a test, not a code comment.
      const other = `org_plan_${uuid()}`
      const theirs = await store.createPlan({
        id: uuid(),
        org_id: other,
        user_id: "u_amy",
        kind: "model",
        provider: "anthropic",
        secret_enc: "enc_theirs",
      })

      // Same user, same kind, different workspace: must not resolve across the boundary.
      const hereForAmy = await store.resolvePlan(ORG, "u_amy", "model")
      expect(hereForAmy?.id).not.toBe(theirs.id)
      expect((await store.listPlans(ORG)).map((p) => p.id)).not.toContain(theirs.id)

      // A delete naming the wrong workspace must not take effect.
      await store.deletePlan(theirs.id, ORG)
      expect(await store.getPlan(theirs.id)).toMatchObject({ id: theirs.id })
      // …and the rightful workspace can still remove it.
      await store.deletePlan(theirs.id, other)
      expect(await store.getPlan(theirs.id)).toBeNull()
    })
  })

  describe(`${label}: integration settings + Slack`, () => {
    it("returns defaults for an unset org, then round-trips an override (insert + upsert)", async () => {
      const settingsOrg = `org_${uuid()}`
      // Unset → the full default set.
      expect(await store.getOrgSettings(settingsOrg)).toEqual(DEFAULT_ORG_SETTINGS)
      // First write (insert path). Overridden channels stick; the rest stay default on read.
      await store.setOrgSettings(settingsOrg, {
        ...DEFAULT_ORG_SETTINGS,
        emailNotifications: false,
      })
      expect(await store.getOrgSettings(settingsOrg)).toMatchObject({
        emailNotifications: false,
      })
      // Second write for the same org exercises the onConflict update path.
      await store.setOrgSettings(settingsOrg, {
        ...DEFAULT_ORG_SETTINGS,
        emailNotifications: false,
      })
      expect(await store.getOrgSettings(settingsOrg)).toMatchObject({
        emailNotifications: false,
      })
    })

    it("compare-and-sets settings by revision across insert and update paths", async () => {
      const settingsOrg = `org_${uuid()}`
      const first = { ...DEFAULT_ORG_SETTINGS, settingsRevision: 1 }
      expect(await store.setOrgSettingsIfRevision(settingsOrg, 0, first)).toBe(true)
      // A second writer holding revision zero loses and cannot overwrite the winner.
      expect(
        await store.setOrgSettingsIfRevision(settingsOrg, 0, {
          ...DEFAULT_ORG_SETTINGS,
          settingsRevision: 1,
          agentWrites: false,
        }),
      ).toBe(false)
      expect((await store.getOrgSettings(settingsOrg)).agentWrites).toBe(true)
      expect(
        await store.setOrgSettingsIfRevision(settingsOrg, 1, {
          ...first,
          settingsRevision: 2,
        }),
      ).toBe(true)
      expect(await store.getOrgSettings(settingsOrg)).toMatchObject({
        settingsRevision: 2,
      })
    })

    it("installs, re-installs (token rotation), and deletes a Slack workspace", async () => {
      expect(await store.getSlackInstall(ORG)).toBeNull()
      await store.setSlackInstall({
        org_id: ORG,
        team_id: "T1",
        team_name: "Acme",
        bot_token: "xoxb-1",
        bot_user_id: "U1",
        created_at: "2026-06-20T00:00:00.000Z",
      })
      expect(await store.getSlackInstall(ORG)).toMatchObject({ team_id: "T1", bot_token: "xoxb-1" })
      // Re-install (onConflict update): rotate the token, rename, change channel.
      await store.setSlackInstall({
        org_id: ORG,
        team_id: "T1",
        team_name: "Acme Inc",
        bot_token: "xoxb-2",
        bot_user_id: "U1",
        created_at: "2026-06-21T00:00:00.000Z",
      })
      expect(await store.getSlackInstall(ORG)).toMatchObject({
        team_name: "Acme Inc",
        bot_token: "xoxb-2",
      })
      await store.deleteSlackInstall(ORG)
      expect(await store.getSlackInstall(ORG)).toBeNull()
    })

    it("links a Slack thread to an artifact per channel, found by (thread, channel) or channel+ts", async () => {
      const a = await store.createArtifact(newArtifact())
      const link = {
        id: uuid(),
        org_id: ORG,
        artifact_id: a.id,
        thread_id: `th_${uuid()}`,
        channel: "C9",
        message_ts: "1700000000.000100",
        created_at: "2026-06-20T00:00:00.000Z",
      }
      await store.setSlackThreadLink(link)
      expect(await store.getSlackThreadLink(link.thread_id, "C9")).toMatchObject({
        artifact_id: a.id,
        channel: "C9",
        message_ts: "1700000000.000100",
      })
      expect(await store.getSlackThreadLinkByTs("C9", "1700000000.000100")).toMatchObject({
        thread_id: link.thread_id,
      })
      // The same thread mirrored into a SECOND channel is a second link, not a conflict —
      // that is the whole point of keying on (thread_id, channel).
      await store.setSlackThreadLink({
        ...link,
        id: uuid(),
        channel: "C8",
        message_ts: "1700000000.000200",
      })
      expect(
        (await store.listSlackThreadLinksByThread(link.thread_id)).map((l) => l.channel).sort(),
      ).toEqual(["C8", "C9"])
      // Misses return null / empty.
      expect(await store.getSlackThreadLink(link.thread_id, "C-nope")).toBeNull()
      expect(await store.listSlackThreadLinksByThread(`missing_${uuid()}`)).toHaveLength(0)
      expect(await store.getSlackThreadLinkByTs("C9", "nope")).toBeNull()
    })

    it("subscribes channels to a workspace, scoped and filtered, and upserts by target", async () => {
      const org = `org_sub_${uuid()}`
      const ws = await store.upsertSlackSubscription({
        id: uuid(),
        org_id: org,
        channel_id: "C-eng",
        channel_name: "#eng",
        created_by: "u-1",
      })
      // Defaults: the whole workspace, every event, either author, live.
      expect(ws).toMatchObject({
        scope_kind: "workspace",
        scope_id: "",
        events: "*",
        authors: "all",
        active: 1,
      })

      // A collection scope on the SAME channel is a different subscription, not a conflict.
      const coll = await store.upsertSlackSubscription({
        id: uuid(),
        org_id: org,
        channel_id: "C-eng",
        scope_kind: "collection",
        scope_id: "col_1",
        events: "version.published",
        authors: "human",
      })
      expect(coll.id).not.toBe(ws.id)
      expect(await store.listSlackSubscriptions(org)).toHaveLength(2)

      // The same TARGET upserts in place rather than duplicating. This is the case a nullable
      // scope_id would have broken: SQL treats NULLs as distinct, so the workspace-scoped row
      // would have inserted a second time and the upsert would never have matched.
      const again = await store.upsertSlackSubscription({
        id: uuid(),
        org_id: org,
        channel_id: "C-eng",
        events: "comment.created",
      })
      expect(again.id).toBe(ws.id)
      expect(again.events).toBe("comment.created")
      expect(await store.listSlackSubscriptions(org)).toHaveLength(2)
    })

    it("updates and deletes subscriptions, org-scoped", async () => {
      const org = `org_sub2_${uuid()}`
      const other = `org_sub3_${uuid()}`
      const sub = await store.upsertSlackSubscription({
        id: uuid(),
        org_id: org,
        channel_id: "C-design",
      })
      expect(
        await store.updateSlackSubscription(sub.id, org, { active: 0, authors: "agent" }),
      ).toMatchObject({ active: 0, authors: "agent" })
      // A caller in another workspace can neither read nor write it.
      expect(await store.updateSlackSubscription(sub.id, other, { active: 1 })).toBeNull()
      await store.deleteSlackSubscription(sub.id, other)
      expect(await store.listSlackSubscriptions(org)).toHaveLength(1)
      await store.deleteSlackSubscription(sub.id, org)
      expect(await store.listSlackSubscriptions(org)).toHaveLength(0)
    })

    it("removes every subscription for a channel (the /derive unsubscribe path)", async () => {
      const org = `org_sub4_${uuid()}`
      await store.upsertSlackSubscription({ id: uuid(), org_id: org, channel_id: "C-x" })
      await store.upsertSlackSubscription({
        id: uuid(),
        org_id: org,
        channel_id: "C-x",
        scope_kind: "collection",
        scope_id: "col_9",
      })
      await store.upsertSlackSubscription({ id: uuid(), org_id: org, channel_id: "C-keep" })
      await store.deleteSlackSubscriptionsByChannel(org, "C-x")
      expect((await store.listSlackSubscriptions(org)).map((x) => x.channel_id)).toEqual(["C-keep"])
    })

    it("serializes template-library mutations and only lets the holder release", async () => {
      const library = await store.createTemplateLibrary({
        id: uuid(),
        org_id: ORG,
        title: "Lease-protected starters",
        scope: "private",
        created_by: "u-template-owner",
      })
      const oldEnough = new Date(Date.now() - 2 * 60_000).toISOString()

      expect(await store.acquireTemplateLibraryMutation(library.id, "holder-a", oldEnough)).toBe(
        true,
      )
      expect(await store.acquireTemplateLibraryMutation(library.id, "holder-b", oldEnough)).toBe(
        false,
      )
      expect(await store.renewTemplateLibraryMutation(library.id, "not-the-holder")).toBe(false)
      expect(await store.renewTemplateLibraryMutation(library.id, "holder-a")).toBe(true)
      await store.releaseTemplateLibraryMutation(library.id, "not-the-holder")
      expect(await store.acquireTemplateLibraryMutation(library.id, "holder-b", oldEnough)).toBe(
        false,
      )
      await store.releaseTemplateLibraryMutation(library.id, "holder-a")
      expect(await store.acquireTemplateLibraryMutation(library.id, "holder-b", oldEnough)).toBe(
        true,
      )
      const forceExpired = new Date(Date.now() + 60_000).toISOString()
      expect(await store.acquireTemplateLibraryMutation(library.id, "holder-c", forceExpired)).toBe(
        true,
      )
      expect(await store.renewTemplateLibraryMutation(library.id, "holder-b")).toBe(false)
      expect(await store.renewTemplateLibraryMutation(library.id, "holder-c")).toBe(true)
      await store.releaseTemplateLibraryMutation(library.id, "holder-c")
    })

    it("keeps template-library listing and search behavior identical across dialects", async () => {
      const org = `org_tpl_catalog_${uuid()}`
      const otherOrg = `org_tpl_other_${uuid()}`
      const owner = `tpl_owner_${uuid()}`
      const otherOwner = `tpl_other_${uuid()}`
      const createLibrary = (
        title: string,
        scope: "private" | "workspace" | "public",
        createdBy = owner,
        orgId = org,
      ) =>
        store.createTemplateLibrary({
          id: uuid(),
          org_id: orgId,
          title,
          description: `${title} reusable catalog`,
          scope,
          created_by: createdBy,
        })
      const privateMine = await createLibrary("Alpha private needle", "private")
      const workspace = await createLibrary("Alpha workspace needle", "workspace")
      const privateOther = await createLibrary("Alpha hidden needle", "private", otherOwner)
      const publicOther = await createLibrary("Alpha public needle", "public", otherOwner, otherOrg)
      await createLibrary("Unrelated workspace", "workspace")

      expect(
        (await store.listTemplateLibraries({ orgId: org, scope: "private", createdBy: owner })).map(
          (library) => library.id,
        ),
      ).toEqual([privateMine.id])
      expect(
        new Set(
          (await store.listTemplateLibraries({ orgId: org, query: "ALPHA", limit: 20 })).map(
            (library) => library.id,
          ),
        ),
      ).toEqual(new Set([privateMine.id, workspace.id, privateOther.id]))

      const ordered = await store.listTemplateLibraries({ orgId: org, limit: 20 })
      const first = ordered[0]
      if (!first) throw new Error("expected template libraries")
      expect(
        await store.listTemplateLibraries({
          orgId: org,
          before: { createdAt: first.created_at, id: first.id },
          limit: 20,
        }),
      ).toEqual(ordered.slice(1))

      const entryFor = (libraryId: string, title: string) =>
        store.createTemplateLibraryEntry({
          id: uuid(),
          library_id: libraryId,
          source_artifact_id: uuid(),
          source_version: 1,
          source_blob_key: `blob_${uuid()}`,
          source_content_type: "text/markdown",
          kind: "artifact",
          category: "Doc",
          format: "md",
          title,
          description: "Needle discovery contract",
          outcome: "Find the right starter.",
          sections_json: "[]",
          inputs_json: "[]",
          tags_json: '["needle"]',
          created_by: owner,
        })
      await Promise.all([
        entryFor(privateMine.id, "Private result"),
        entryFor(workspace.id, "Workspace result"),
        entryFor(privateOther.id, "Hidden result"),
        entryFor(publicOther.id, "Public result"),
      ])

      const visible = await store.searchTemplateLibraryEntries({
        orgId: org,
        ownerId: owner,
        query: "needle",
        limit: 20,
      })
      expect(new Set(visible.map(({ library }) => library.id))).toEqual(
        new Set([privateMine.id, workspace.id, publicOther.id]),
      )
      expect(
        await store.searchTemplateLibraryEntries({
          orgId: org,
          ownerId: owner,
          query: "needle",
          limit: 2,
        }),
      ).toHaveLength(2)
      expect(
        (
          await store.searchTemplateLibraryEntries({
            orgId: org,
            ownerId: null,
            query: "private result",
            limit: 20,
          })
        ).map(({ entry }) => entry.id),
      ).toEqual([])
    })

    it("deleteUserData: removes the user's rows, anonymizes authorship, keeps others' content", async () => {
      const org = `org_del_${uuid()}`
      const leaver = `leaver_${uuid()}`
      const other = `other_${uuid()}`
      // A shared workspace + the leaver's personal one.
      await store.setWorkspace(org, "Shared")
      await store.setWorkspace(`ws_p_${leaver}`, "Leaver's Workspace")
      await store.setMembership({ id: uuid(), org_id: org, user_id: leaver, role: "owner" })
      // Deliberately an editor: account deletion must fall back to a workspace
      // editor when no other owner is available to manage a surviving library.
      await store.setMembership({ id: uuid(), org_id: org, user_id: other, role: "editor" })
      await store.setMembership({
        id: uuid(),
        org_id: `ws_p_${leaver}`,
        user_id: leaver,
        role: "owner",
      })
      // Two artifacts: one authored by the leaver, one by someone else.
      const mine = await store.createArtifact(newArtifact({ org_id: org, author_id: leaver }))
      const theirs = await store.createArtifact(newArtifact({ org_id: org, author_id: other }))
      // The leaver's associations: a favorite and a follow.
      await store.setFavorite(theirs.id, leaver)
      await store.addFollow({
        id: uuid(),
        user_id: leaver,
        org_id: org,
        kind: "user",
        target: other,
      })

      const privateLibrary = await store.createTemplateLibrary({
        id: uuid(),
        org_id: org,
        title: "Private leaver library",
        scope: "private",
        created_by: leaver,
      })
      const sharedLibrary = await store.createTemplateLibrary({
        id: uuid(),
        org_id: org,
        title: "Shared team library",
        scope: "workspace",
        created_by: leaver,
      })
      const personalLibrary = await store.createTemplateLibrary({
        id: uuid(),
        org_id: `ws_p_${leaver}`,
        title: "Personal public library",
        scope: "public",
        created_by: leaver,
      })
      const otherOwnedLibrary = await store.createTemplateLibrary({
        id: uuid(),
        org_id: org,
        title: "Other member's library",
        scope: "workspace",
        created_by: other,
      })
      const entryFor = async (libraryId: string) =>
        store.createTemplateLibraryEntry({
          id: uuid(),
          library_id: libraryId,
          source_artifact_id: uuid(),
          source_version: 1,
          source_blob_key: `blob_${uuid()}`,
          source_content_type: "text/markdown",
          kind: "artifact",
          category: "Doc",
          format: "md",
          title: "Starter",
          description: "A durable starter.",
          outcome: "A useful result.",
          sections_json: "[]",
          inputs_json: "[]",
          tags_json: "[]",
          created_by: leaver,
        })
      const privateEntry = await entryFor(privateLibrary.id)
      const sharedEntry = await entryFor(sharedLibrary.id)
      const personalEntry = await entryFor(personalLibrary.id)
      const contributedEntry = await entryFor(otherOwnedLibrary.id)

      await store.deleteUserData(leaver)

      // Their memberships are gone (both shared + personal); the other member stays.
      expect(await store.getMembership(org, leaver)).toBeNull()
      expect(await store.getMembership(`ws_p_${leaver}`, leaver)).toBeNull()
      expect(await store.getMembership(org, other)).not.toBeNull()
      // Their personal workspace row is dropped; the shared one survives.
      expect(await store.getWorkspace(`ws_p_${leaver}`)).toBeNull()
      expect(await store.getWorkspace(org)).not.toBeNull()
      // Account-owned libraries disappear with their entries. Shared/public
      // libraries survive, but no response-visible publisher field retains the
      // deleted user: the remaining editor now manages both the library and entry.
      expect(await store.getTemplateLibrary(privateLibrary.id)).toBeNull()
      expect(await store.getTemplateLibraryEntry(privateEntry.id)).toBeNull()
      expect(await store.getTemplateLibrary(personalLibrary.id)).toBeNull()
      expect(await store.getTemplateLibraryEntry(personalEntry.id)).toBeNull()
      expect(await store.getTemplateLibrary(sharedLibrary.id)).toMatchObject({ created_by: other })
      expect(await store.getTemplateLibraryEntry(sharedEntry.id)).toMatchObject({
        created_by: other,
      })
      expect(await store.getTemplateLibrary(otherOwnedLibrary.id)).toMatchObject({
        created_by: other,
      })
      expect(await store.getTemplateLibraryEntry(contributedEntry.id)).toMatchObject({
        created_by: "__deleted_template_library_owner__",
      })
      // Associations cleared.
      expect(await store.listUserFavoriteIds(leaver)).toEqual([])
      expect(await store.listFollows(leaver, org)).toEqual([])
      // Authorship anonymized on their artifact; the other's is untouched — and BOTH
      // artifacts still exist (content is never hard-deleted).
      expect((await store.getArtifactById(mine.id))?.author_id ?? null).toBeNull()
      expect((await store.getArtifactById(theirs.id))?.author_id).toBe(other)
      // Their connected plan token is PURGED; the workspace-pool row (sentinel user) and
    })

    it("deleteUserData: leaves a scrubbed public library recoverable when no manager remains", async () => {
      const org = `org_tpl_orphan_${uuid()}`
      const leaver = `tpl_orphan_${uuid()}`
      await store.setWorkspace(org, "Orphaned templates")
      await store.setMembership({ id: uuid(), org_id: org, user_id: leaver, role: "owner" })
      const library = await store.createTemplateLibrary({
        id: uuid(),
        org_id: org,
        title: "Public community library",
        scope: "public",
        created_by: leaver,
      })
      const entry = await store.createTemplateLibraryEntry({
        id: uuid(),
        library_id: library.id,
        source_artifact_id: uuid(),
        source_version: 1,
        source_blob_key: `blob_${uuid()}`,
        source_content_type: "text/html",
        kind: "artifact",
        category: "Site",
        format: "html",
        title: "Public starter",
        description: "Still readable after account deletion.",
        outcome: "A reusable public page.",
        sections_json: "[]",
        inputs_json: "[]",
        tags_json: "[]",
        created_by: leaver,
      })

      await store.deleteUserData(leaver)

      expect(await store.getTemplateLibrary(library.id)).toMatchObject({
        created_by: "__deleted_template_library_owner__",
      })
      expect(await store.getTemplateLibraryEntry(entry.id)).toMatchObject({
        created_by: "__deleted_template_library_owner__",
      })
    })

    it("deleteWorkspace purges the workspace's template libraries", async () => {
      const org = `org_ws_${uuid()}`
      const member = `member_${uuid()}`
      await store.setWorkspace(org, "WS")
      await store.setMembership({ id: uuid(), org_id: org, user_id: member, role: "editor" })
      const library = await store.createTemplateLibrary({
        id: uuid(),
        org_id: org,
        title: "Workspace lifecycle library",
        scope: "workspace",
        created_by: member,
      })
      const entry = await store.createTemplateLibraryEntry({
        id: uuid(),
        library_id: library.id,
        source_artifact_id: uuid(),
        source_version: 1,
        source_blob_key: `blob_${uuid()}`,
        source_content_type: "text/markdown",
        kind: "artifact",
        category: "Doc",
        format: "md",
        title: "Workspace starter",
        description: "Must not be orphaned.",
        outcome: "No orphan rows.",
        sections_json: "[]",
        inputs_json: "[]",
        tags_json: "[]",
        created_by: member,
      })

      await store.removeMembership(org, member)
      // Deleting the workspace leaves nothing orphaned.
      await store.deleteWorkspace(org)
      expect(await store.getTemplateLibrary(library.id)).toBeNull()
      expect(await store.getTemplateLibraryEntry(entry.id)).toBeNull()
    })
  })

  describe(`${label}: subscriptions (Stripe billing cache)`, () => {
    it("subscription: absent → null; upsert inserts then updates; stripe-id lookup", async () => {
      const org = `sub_org_${uuid()}`
      expect(await store.getSubscription(org)).toBeNull()
      expect(await store.getSubscriptionByStripeId("sub_nope")).toBeNull()
      const now = new Date().toISOString()
      const stripeSubscriptionId = `sub_stripe_${uuid()}`
      await store.upsertSubscription({
        org_id: org,
        stripe_customer_id: "cus_1",
        stripe_subscription_id: stripeSubscriptionId,
        tier: "team",
        billing_interval: "month",
        status: "active",
        quantity: 4,
        current_period_end: "2026-08-30T00:00:00.000Z",
        created_at: now,
        updated_at: now,
      })
      const row = await store.getSubscription(org)
      expect(row?.tier).toBe("team")
      expect(row?.quantity).toBe(4)
      expect((await store.getSubscriptionByStripeId(stripeSubscriptionId))?.org_id).toBe(org)
      // Second upsert for the same org exercises the onConflict update path.
      await store.upsertSubscription({
        ...(row as SubscriptionRecord),
        status: "canceled",
        quantity: 5,
        updated_at: new Date().toISOString(),
      })
      const updated = await store.getSubscription(org)
      expect(updated?.status).toBe("canceled")
      expect(updated?.quantity).toBe(5)
    })
  })

  describe(`${label}: standalone image assets (POST /v1/assets -> GET /blob/:hash)`, () => {
    it("stages an asset, reads it back by hash, and is idempotent on re-upload", async () => {
      const hash = uuid().replace(/-/g, "").padEnd(64, "0")
      const created = await store.createAsset({
        hash,
        org_id: ORG,
        content_type: "image/png",
        size_bytes: 1234,
      })
      expect(created).toMatchObject({
        hash,
        org_id: ORG,
        content_type: "image/png",
        size_bytes: 1234,
      })
      expect(await store.getAsset(hash)).toMatchObject({ hash, content_type: "image/png" })

      // Re-uploading the exact same bytes (same hash) is a no-op, not a duplicate
      // or an error — it just returns the existing row unchanged.
      const again = await store.createAsset({
        hash,
        org_id: ORG,
        content_type: "image/png",
        size_bytes: 1234,
      })
      expect(again).toMatchObject({ hash, org_id: ORG, size_bytes: 1234 })
    })

    it("returns null for a hash that was never staged", async () => {
      expect(await store.getAsset(uuid().replace(/-/g, "").padEnd(64, "0"))).toBeNull()
    })

    it("sums an org's staged assets, scoped away from another org's", async () => {
      const otherOrg = `org_${uuid()}`
      const h1 = uuid().replace(/-/g, "").padEnd(64, "1")
      const h2 = uuid().replace(/-/g, "").padEnd(64, "2")
      const hOther = uuid().replace(/-/g, "").padEnd(64, "3")
      await store.createAsset({ hash: h1, org_id: ORG, content_type: "image/png", size_bytes: 100 })
      await store.createAsset({
        hash: h2,
        org_id: ORG,
        content_type: "image/jpeg",
        size_bytes: 250,
      })
      await store.createAsset({
        hash: hOther,
        org_id: otherOrg,
        content_type: "image/png",
        size_bytes: 999,
      })

      expect(await store.assetStorageBytes(ORG)).toBeGreaterThanOrEqual(350)
      const otherTotal = await store.assetStorageBytes(otherOrg)
      expect(otherTotal).toBe(999)
    })
  })

  describe(`${label}: invitation consumption`, () => {
    it("lets exactly one caller atomically spend a live invitation", async () => {
      const orgId = `invite_org_${uuid()}`
      await store.setWorkspace(orgId, "Invitation Contract")
      const invitedArtifact = newArtifact({
        id: uuid(),
        short_id: uuid().slice(0, 8),
        org_id: orgId,
      })
      await store.createArtifact(invitedArtifact)
      const future = new Date(Date.now() + 60_000).toISOString()
      const past = new Date(Date.now() - 60_000).toISOString()
      const workspaceInvitation = await store.createInvitation({
        id: uuid(),
        org_id: orgId,
        email: "workspace@example.com",
        role: "editor",
        token: uuid(),
        invited_by: null,
        expires_at: future,
      })
      const artifactInvitation = await store.createArtifactInvite({
        id: uuid(),
        artifact_id: invitedArtifact.id,
        email: "artifact@example.com",
        role: "commenter",
        token: uuid(),
        invited_by: null,
        expires_at: future,
      })
      const expiredInvitation = await store.createInvitation({
        id: uuid(),
        org_id: orgId,
        email: "expired@example.com",
        role: "viewer",
        token: uuid(),
        invited_by: null,
        expires_at: past,
      })

      const now = new Date().toISOString()
      const [first, second] = await Promise.all([
        store.consumeInvitation(workspaceInvitation.id, now),
        store.consumeInvitation(workspaceInvitation.id, now),
      ])
      expect([first, second].sort()).toEqual([false, true])
      await expect(store.consumeArtifactInvite(artifactInvitation.id, now)).resolves.toBe(true)
      await expect(store.consumeArtifactInvite(artifactInvitation.id, now)).resolves.toBe(false)
      await expect(store.consumeInvitation(expiredInvitation.id, now)).resolves.toBe(false)
    })
  })

  describe(`${label}: workspace join link`, () => {
    it("keeps one link per workspace, rotates by replacing, counts joins, and revokes", async () => {
      const orgId = `join_org_${uuid()}`
      await store.setWorkspace(orgId, "Join Link Contract")
      const future = new Date(Date.now() + 60_000).toISOString()
      await expect(store.getJoinLink(orgId)).resolves.toBeNull()

      const first = await store.replaceJoinLink({
        id: `wjl_${uuid()}`,
        org_id: orgId,
        role: "editor",
        token: `dkj_${uuid()}`,
        created_by: null,
        expires_at: future,
      })
      expect(first.join_count).toBe(0)
      await expect(store.getJoinLinkById(first.id)).resolves.toMatchObject({ org_id: orgId })
      await expect(store.getJoinLinkByToken(first.token)).resolves.toMatchObject({
        id: first.id,
        role: "editor",
      })

      await store.bumpJoinCount(first.id)
      await store.bumpJoinCount(first.id)
      expect((await store.getJoinLink(orgId))?.join_count).toBe(2)

      // Rotating replaces the row: the old token stops resolving the moment the new one exists.
      const second = await store.replaceJoinLink({
        id: `wjl_${uuid()}`,
        org_id: orgId,
        role: "commenter",
        token: `dkj_${uuid()}`,
        created_by: null,
        expires_at: future,
      })
      expect(second.id).not.toBe(first.id)
      await expect(store.getJoinLinkByToken(first.token)).resolves.toBeNull()
      expect((await store.getJoinLink(orgId))?.role).toBe("commenter")

      await store.deleteJoinLink(orgId)
      await expect(store.getJoinLink(orgId)).resolves.toBeNull()
      await expect(store.getJoinLinkByToken(second.token)).resolves.toBeNull()
      // Revoking a workspace without a link is a no-op, not an error.
      await expect(store.deleteJoinLink(orgId)).resolves.toBeUndefined()
    })
  })

  describe(`${label}: instance operators`, () => {
    it("binds authority idempotently to an immutable user id", async () => {
      const userId = `operator_${uuid()}`
      await expect(store.hasInstanceOperators()).resolves.toBe(false)
      await store.addInstanceOperator(userId)
      await store.addInstanceOperator(userId)
      await expect(store.isInstanceOperator(userId)).resolves.toBe(true)
      await expect(store.isInstanceOperator(`${userId}_other`)).resolves.toBe(false)
      await expect(store.hasInstanceOperators()).resolves.toBe(true)
    })
  })

  describe(`${label}: signup attribution`, () => {
    it("records the signup source once per user (first write wins) and reads it back", async () => {
      const userId = `u_${uuid()}`
      await store.recordSignupAttribution({
        id: uuid(),
        user_id: userId,
        source_kind: "badge",
        source_artifact: "ab12cd34",
        landing_path: "/artifacts/doc-ab12cd34",
        referrer: "news.ycombinator.com",
      })
      // A duplicate hook fire (retry, double submit) must not add a second row or
      // overwrite the first — the attribution of record is the one at signup time.
      await store.recordSignupAttribution({
        id: uuid(),
        user_id: userId,
        source_kind: "comment_wall",
        source_artifact: null,
        landing_path: null,
        referrer: null,
      })

      const rec = await store.getSignupAttribution(userId)
      expect(rec).toMatchObject({
        user_id: userId,
        source_kind: "badge",
        source_artifact: "ab12cd34",
        landing_path: "/artifacts/doc-ab12cd34",
        referrer: "news.ycombinator.com",
      })
      expect(rec?.created_at).toBeTruthy()
    })

    it("returns null for a user with no recorded source (organic signup)", async () => {
      expect(await store.getSignupAttribution(`u_${uuid()}`)).toBeNull()
    })

    it("stores nullable fields as null (a campaign link with no artifact)", async () => {
      const userId = `u_${uuid()}`
      await store.recordSignupAttribution({
        id: uuid(),
        user_id: userId,
        source_kind: "hn-launch",
        source_artifact: null,
        landing_path: "/",
        referrer: null,
      })
      const rec = await store.getSignupAttribution(userId)
      expect(rec?.source_kind).toBe("hn-launch")
      expect(rec?.source_artifact).toBeNull()
      expect(rec?.referrer).toBeNull()
    })
  })

  // OPTIONAL FAST PATH. `workspaceWithMembers` collapses the workspace row, its roster and
  // the directory rows for that roster into one statement. Held to the three reads it
  // replaces, over the same fixtures.
  describe(`${label}: workspaceWithMembers agrees with the three reads it replaces`, () => {
    it("matches the workspace, the roster and the directory", async () => {
      if (!store.workspaceWithMembers) return

      const org = `org_wwm_${uuid()}`
      await store.setWorkspace(org, "Roster")
      const ids = [`u_a_${uuid()}`, `u_b_${uuid()}`, `u_c_${uuid()}`]
      const roles = ["owner", "editor", "viewer"] as const
      for (let i = 0; i < ids.length; i++)
        await store.setMembership({
          id: uuid(),
          org_id: org,
          user_id: ids[i] as string,
          role: roles[i] as (typeof roles)[number],
        })

      const fast = await store.workspaceWithMembers(org)
      const ws = await store.getWorkspace(org)
      const members = await store.listMemberships(org)
      const users = await store.getUsers(members.map((m) => m.user_id))

      expect(fast.workspace).toEqual(ws)
      const byId = (xs: { id: string }[]) => [...xs].sort((a, b) => a.id.localeCompare(b.id))
      expect(byId(fast.members)).toEqual(byId(members))
      expect(byId(fast.users)).toEqual(byId(users))
      // Not vacuously empty: the roster has to have actually come back.
      expect(fast.members.length).toBe(3)
    })

    it("returns a null workspace and an empty roster for an unknown org", async () => {
      if (!store.workspaceWithMembers) return
      const r = await store.workspaceWithMembers(`org_missing_${uuid()}`)
      expect(r.workspace).toBeNull()
      expect(r.members).toEqual([])
      expect(r.users).toEqual([])
    })
  })

  // OPTIONAL FAST PATH. `listPage` collapses the library list AND its decoration into one
  // statement. Two things can go wrong that a "does it return rows" test would miss: the
  // decoration could disagree with `listEnrichment`, and the ORDER could be lost — a UNION
  // ALL does not preserve its arms' order, and the LAST row of the page is what the keyset
  // cursor is built from, so losing it is a pagination bug, not a cosmetic one.
  //
  // So this asserts against the pair it replaces, over the same fixtures, including order.
  describe(`${label}: listPage agrees with listArtifacts + listEnrichment`, () => {
    it("matches rows, order and every decoration arm", async () => {
      if (!store.listPage) return // dialect has no fast path — the pair is the only path

      const org = `org_page_${uuid()}`
      const me = `u_page_${uuid()}`
      await store.setWorkspace(org, "Page")
      await store.setMembership({ id: uuid(), org_id: org, user_id: me, role: "owner" })

      // Enough shape to light up every arm: several artifacts (so order is observable),
      // tags, a favorite, a share and an open comment.
      const made = []
      for (let i = 0; i < 5; i++) {
        const a = newArtifact({ org_id: org, title: `Page ${i}` })
        await store.createArtifact(a)
        made.push(a)
      }
      const [first, second] = made as [(typeof made)[0], (typeof made)[0]]
      await store.setArtifactTags(first.id, ["zeta", "alpha"])
      await store.setFavorite(second.id, me)
      await store.setArtifactMember({
        id: uuid(),
        artifact_id: first.id,
        user_id: me,
        role: "editor",
      })

      // A collection membership, so the collections arm is non-vacuous: the pg fast
      // path shipped with this arm MISSING while every field-by-field assertion below
      // passed — an empty map agrees with an empty map. The fixture is the assertion.
      const shelf = await store.createCollection({
        id: uuid(),
        org_id: org,
        title: "Page shelf",
        created_by: me,
      })
      await store.addCollectionItem(shelf.id, first.id)
      await store.addCollectionItem(shelf.id, second.id)

      const list = { orgId: org, limit: 10, sort: "created" as const }
      const opts = { list, viewerId: me, memberId: me, views: true }

      const fast = await store.listPage(opts)
      const rows = await store.listArtifacts(list)
      const slow = await store.listEnrichment({
        ids: rows.map((r) => r.id),
        ghIds: [...new Set(rows.map((r) => r.author_gh_id).filter((x): x is string => !!x))],
        authorIds: [...new Set(rows.map((r) => r.author_id).filter((x): x is string => !!x))],
        viewerId: me,
        memberId: me,
        views: true,
      })

      // ORDER, not just membership — this is the one the cursor depends on.
      expect(fast.artifacts.map((a) => a.id)).toEqual(rows.map((r) => r.id))
      expect(fast.artifacts).toEqual(rows)
      expect(fast.enrichment.tags).toEqual(slow.tags)
      expect(fast.enrichment.collections).toEqual(slow.collections)
      expect(fast.enrichment.previews).toEqual(slow.previews)
      expect(fast.enrichment.views).toEqual(slow.views)
      expect(fast.enrichment.signals).toEqual(slow.signals)
      expect(fast.enrichment.shareRoles).toEqual(slow.shareRoles)
      expect([...fast.enrichment.favorites].sort()).toEqual([...slow.favorites].sort())
      // Not vacuously equal-empty: the fixtures above must actually have lit these up.
      expect(fast.artifacts.length).toBe(5)
      expect(fast.enrichment.tags[first.id]).toEqual(["alpha", "zeta"])
      expect(fast.enrichment.favorites).toEqual([second.id])
      expect(fast.enrichment.shareRoles[first.id]).toBe("editor")
      expect(fast.enrichment.collections[first.id]).toEqual([shelf.id])
      expect(fast.enrichment.collections[second.id]).toEqual([shelf.id])
    })

    it("returns an empty page for an empty id narrowing, like the pair does", async () => {
      if (!store.listPage) return
      const opts = { list: { ids: [], limit: 10 }, viewerId: null, memberId: null, views: false }
      const fast = await store.listPage(opts)
      expect(fast.artifacts).toEqual([])
      expect(fast.enrichment.tags).toEqual({})
    })

    it("honors the limit, and keeps the page the list query would have returned", async () => {
      if (!store.listPage) return
      const org = `org_lim_${uuid()}`
      await store.setWorkspace(org, "Lim")
      for (let i = 0; i < 4; i++) await store.createArtifact(newArtifact({ org_id: org }))
      const list = { orgId: org, limit: 2, sort: "created" as const }
      const fast = await store.listPage({ list, viewerId: null, memberId: null, views: false })
      expect(fast.artifacts.map((a) => a.id)).toEqual(
        (await store.listArtifacts(list)).map((r) => r.id),
      )
      expect(fast.artifacts.length).toBe(2)
    })
  })

  // OPTIONAL FAST PATH. `artifactGrants` collapses four reads — membership, artifact share, and
  // both halves of collectionRolesForArtifact — into one statement, and it is an authorization
  // INPUT: a disagreement is not a slow page, it is someone seeing a document they should not,
  // or losing one they own.
  //
  // So rather than assert hand-written expectations, run BOTH paths over the same fixtures and
  // require them to agree. The four-read path is the specification. A store that does not
  // implement the fast path skips this, which is what makes implementing it optional.
  describe(`${label}: artifactGrants agrees with the four reads it replaces`, () => {
    it("matches for a stranger, a member, a sharee, and both kinds of collection share", async () => {
      if (!store.artifactGrants) return // dialect has no fast path — the fallback is the only path

      const org = `org_grants_${uuid()}`
      const other = `org_other_${uuid()}`
      await store.setWorkspace(org, "Grants")
      await store.setWorkspace(other, "Other")
      const art = newArtifact({ org_id: org, workspace_access: "member", link_role: "none" })
      await store.createArtifact(art)

      const [owner, member, sharee, collab, stranger] = [
        `u_own_${uuid()}`,
        `u_mem_${uuid()}`,
        `u_shr_${uuid()}`,
        `u_col_${uuid()}`,
        `u_str_${uuid()}`,
      ]
      for (const [u, role] of [
        [owner, "owner"],
        [member, "editor"],
        [collab, "viewer"],
      ] as const)
        await store.setMembership({ id: uuid(), org_id: org, user_id: u, role })
      // An explicit share held by a NON-member: artifact role present, org role must stay null.
      await store.setArtifactMember({
        id: uuid(),
        artifact_id: art.id,
        user_id: sharee,
        role: "commenter",
      })
      // TWO collections holding the same artifact — one shared explicitly, one open to the
      // workspace so members inherit their SEAT role. Several collections is precisely where a
      // join would multiply the membership row.
      const explicitCol = uuid()
      const openCol = uuid()
      await store.createCollection({
        id: explicitCol,
        org_id: org,
        title: "Explicit",
        created_by: owner,
        workspace_access: "none",
      })
      await store.createCollection({
        id: openCol,
        org_id: org,
        title: "Open",
        created_by: owner,
        workspace_access: "member",
      })
      await store.addCollectionItem(explicitCol, art.id)
      await store.addCollectionItem(openCol, art.id)
      await store.setCollectionMember({
        id: uuid(),
        collection_id: explicitCol,
        user_id: collab,
        role: "editor",
      })

      const slow = async (orgId: string, userId: string) => {
        const orgRole = (await store.getMembership(orgId, userId))?.role ?? null
        const am = await store.getArtifactMember(art.id, userId)
        const cRoles = await store.collectionRolesForArtifact(art.id, userId)
        const portableCollectionRoles = await store.collectionRolesForArtifact(art.id, userId, {
          includeWorkspaceSeats: false,
        })
        return {
          orgRole,
          artifactRole: maxRole(am?.role ?? null, ...cRoles),
          portableArtifactRole: maxRole(
            am?.role === "owner" ? null : (am?.role ?? null),
            ...portableCollectionRoles.filter((role) => role !== "owner"),
          ),
        }
      }
      const fast = async (orgId: string, userId: string) => {
        const g = await store.artifactGrants?.(art.id, orgId, userId)
        if (!g) throw new Error("artifactGrants vanished mid-test")
        return {
          orgRole: g.orgRole,
          artifactRole: maxRole(null, ...g.artifactRoles),
          portableArtifactRole: maxRole(null, ...g.portableArtifactRoles),
        }
      }

      // The THIRD path: the same grants, resolved by SHORT ID alongside the artifact row,
      // so the document open pays one round trip instead of two. It answers the identical
      // question, so it is held to the identical answer.
      const combined = async (userId: string) => {
        const r = await store.artifactWithGrants?.(art.short_id, userId)
        if (!r) throw new Error("artifactWithGrants found no artifact")
        return {
          orgRole: r.orgRole,
          artifactRole: maxRole(null, ...r.artifactRoles),
          portableArtifactRole: maxRole(null, ...r.portableArtifactRoles),
        }
      }

      for (const u of [owner, member, sharee, collab, stranger]) {
        expect(await fast(org, u), `grants disagree for ${u}`).toEqual(await slow(org, u))
        if (store.artifactWithGrants)
          expect(await combined(u), `artifactWithGrants disagrees for ${u}`).toEqual(
            await slow(org, u),
          )
        if (store.artifactWithGrants && store.artifactsWithGrants) {
          const one = await store.artifactWithGrants(art.short_id, u)
          const many = await store.artifactsWithGrants([art.short_id, `sid_missing_${uuid()}`], u)
          expect(many, `artifactsWithGrants disagrees for ${u}`).toEqual(one ? [one] : [])
        }
      }

      // An edit save's preflight answers every read it replaces, in one statement.
      if (store.editPreflight) {
        await store.addVersion(art.id, {
          id: uuid(),
          blob_key: "k1",
          content_type: "text/html",
          author: "o",
          message: null,
        })
        await store.setArtifactMember({
          id: uuid(),
          artifact_id: art.id,
          user_id: `ag_${art.id}`,
          role: "editor",
        })
        const fresh = (await store.getByShortId(art.short_id)) as ArtifactRecord
        // The current version's dynamic data (in key order), and not another version's.
        for (const [n, name] of [
          [fresh.current_version, "zeta"],
          [fresh.current_version, "alpha"],
          [fresh.current_version + 1, "later"],
        ] as const)
          await store.insertDynamicSlot({
            id: uuid(),
            artifact_id: art.id,
            n,
            name,
            json: `{"kind":"table","columns":[],"rows":[]}`,
            revision: 0,
            updated_by_id: owner,
            updated_by_name: "O",
            updated_at: new Date().toISOString(),
          })
        for (const u of [owner, member, sharee, collab, stranger]) {
          const pre = await store.editPreflight(art.short_id, u, `ag_${art.id}`)
          if (!pre) throw new Error("editPreflight found no artifact")
          expect(pre.artifact).toEqual(fresh)
          expect(pre.version).toEqual(await store.getVersion(art.id, fresh.current_version))
          expect(
            pre.grants && {
              orgRole: pre.grants.orgRole,
              artifactRole: maxRole(null, ...pre.grants.artifactRoles),
              portableArtifactRole: maxRole(null, ...pre.grants.portableArtifactRoles),
            },
            `editPreflight grants disagree for ${u}`,
          ).toEqual(await slow(org, u))
          expect(pre.membership).toEqual(await store.getMembership(org, u))
          expect(pre.agentRole).toBe("editor")
          expect(pre.subscription).toEqual(await store.getSubscription(org))
          expect(pre.billableSeats).toBe(
            (await store.listMemberships(org)).filter((m) => ["editor", "owner"].includes(m.role))
              .length,
          )
          expect(pre.settings).toEqual(await store.getOrgSettings(org))
          expect(pre.feedback).toEqual({ comments: false, reviews: false })
          expect(pre.workspaces).toEqual(await store.listWorkspaces(u))
          expect(pre.slots.map((x) => x.name)).toEqual(["alpha", "zeta"])
          expect(pre.slots).toEqual(await store.listDynamicSlots(art.id, fresh.current_version))
        }
        await store.createComment({
          id: uuid(),
          artifact_id: art.id,
          thread_id: uuid(),
          base_version: fresh.current_version,
          body_md: "note",
          author: "o",
          author_id: owner,
        })
        expect((await store.editPreflight(art.short_id, owner, null))?.feedback).toEqual({
          comments: true,
          reviews: false,
        })
        expect(await store.editPreflight(`sid_missing_${uuid()}`, owner, null)).toBeNull()
      }

      // The org arm must key on the org PASSED IN, not on the artifact's own workspace.
      for (const u of [owner, stranger]) expect(await fast(other, u)).toEqual(await slow(other, u))

      // An unknown short id is null, not a throw and not an empty-grants object — the
      // route distinguishes "no such document" (404) from "no standing on it".
      if (store.artifactWithGrants)
        expect(await store.artifactWithGrants(`sid_missing_${uuid()}`, owner)).toBeNull()
    })
  })
  // CHAOS: the same question, asked both ways, over randomly-shaped access graphs.
  //
  // The curated case above covers the shapes I thought of. This covers the ones I did not: a
  // seeded random walk over memberships, per-artifact shares, open and closed collections, and
  // artifacts that sit in several collections at once — the arrangement where a join would
  // multiply rows and the two paths would quietly disagree.
  //
  // Seeded so a failure reproduces: the seed is printed with the mismatch.
  describe(`${label}: artifactGrants survives randomised access graphs`, () => {
    it("agrees with the four reads across 40 random configurations", async () => {
      if (!store.artifactGrants) return

      // xorshift32 — small, deterministic, and dependency-free.
      let seed = 0x9e3779b9
      const rnd = () => {
        seed ^= seed << 13
        seed ^= seed >>> 17
        seed ^= seed << 5
        return Math.abs(seed) / 2 ** 31
      }
      const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rnd() * xs.length)] as T
      const ROLES = ["owner", "admin", "editor", "commenter", "viewer"] as const

      for (let round = 0; round < 40; round++) {
        const startSeed = seed
        const org = `org_fz_${uuid()}`
        await store.setWorkspace(org, "Fuzz")
        const art = newArtifact({
          org_id: org,
          workspace_access: pick(["member", "none"]),
          link_role: pick(["none", "viewer"]),
        })
        await store.createArtifact(art)

        const users = Array.from({ length: 4 }, () => `u_fz_${uuid()}`)
        for (const u of users) {
          // Each user independently may hold: a seat, a direct share, and membership of
          // collections that may or may not contain the artifact.
          if (rnd() < 0.6)
            await store.setMembership({ id: uuid(), org_id: org, user_id: u, role: pick(ROLES) })
          if (rnd() < 0.4)
            await store.setArtifactMember({
              id: uuid(),
              artifact_id: art.id,
              user_id: u,
              role: pick(ROLES),
            })
        }
        // Between zero and three collections, each independently workspace-open or not, each
        // independently holding the artifact, each with a random subset of members.
        const collections = Math.floor(rnd() * 4)
        for (let ci = 0; ci < collections; ci++) {
          const col = uuid()
          await store.createCollection({
            id: col,
            org_id: org,
            title: `C${ci}`,
            created_by: users[0] as string,
            workspace_access: rnd() < 0.5 ? "member" : "none",
          })
          if (rnd() < 0.75) await store.addCollectionItem(col, art.id)
          for (const u of users)
            if (rnd() < 0.35)
              await store.setCollectionMember({
                id: uuid(),
                collection_id: col,
                user_id: u,
                role: pick(ROLES),
              })
        }

        for (const u of users) {
          const orgRole = (await store.getMembership(org, u))?.role ?? null
          const am = await store.getArtifactMember(art.id, u)
          const cRoles = await store.collectionRolesForArtifact(art.id, u)
          const portableCollectionRoles = await store.collectionRolesForArtifact(art.id, u, {
            includeWorkspaceSeats: false,
          })
          const slow = {
            orgRole,
            artifactRole: maxRole(am?.role ?? null, ...cRoles),
            portableArtifactRole: maxRole(
              am?.role === "owner" ? null : (am?.role ?? null),
              ...portableCollectionRoles.filter((role) => role !== "owner"),
            ),
          }
          const g = await store.artifactGrants?.(art.id, org, u)
          const fast = {
            orgRole: g?.orgRole ?? null,
            artifactRole: maxRole(null, ...(g?.artifactRoles ?? [])),
            portableArtifactRole: maxRole(null, ...(g?.portableArtifactRoles ?? [])),
          }
          expect(fast, `round ${round} (seed ${startSeed}) disagreed for ${u}`).toEqual(slow)
        }
      }
    })
  })
  describe(`${label}: connection credentials`, () => {
    // The one mutation the connection table never had. It exists for OAuth — the row is created
    // `pending` before the redirect and completed on callback — and for every refresh after that.
    const mkConn = async (over: Record<string, unknown> = {}) =>
      store.createConnection({
        id: `conn_${uuid().slice(0, 8)}`,
        org_id: ORG,
        user_id: "u1",
        scope: "personal",
        kind: "mcp",
        broker: "mcp",
        toolkit: "stripe",
        broker_ref: "mcp::https://mcp.stripe.com",
        secret_enc: "v1.old",
        status: "pending",
        ...over,
      } as never)

    it("writes the credential, the ref and the status together", async () => {
      const cn = await mkConn()
      const out = await store.updateConnectionCredential(cn.id, ORG, {
        secret_enc: "v1.new",
        broker_ref: "mcp:s256-abc:https://mcp.stripe.com",
        status: "active",
        scopes_label: "oauth",
      })
      expect(out?.secret_enc).toBe("v1.new")
      expect(out?.broker_ref).toBe("mcp:s256-abc:https://mcp.stripe.com")
      expect(out?.status).toBe("active")
      expect(out?.scopes_label).toBe("oauth")
    })

    it("is org-scoped — another workspace cannot rewrite the credential", async () => {
      const cn = await mkConn()
      expect(
        await store.updateConnectionCredential(cn.id, `org_${uuid()}`, { secret_enc: "v1.x" }),
      ).toBeNull()
      expect((await store.getConnection(cn.id))?.secret_enc).toBe("v1.old")
    })

    it("COMPARE-AND-SWAP: a stale refresh cannot overwrite a newer token", async () => {
      // Two runs hit an expired access token in the same second. Both refresh. The slower reply
      // must not put its older token back over the newer one and invalidate a working grant.
      const cn = await mkConn()
      const fast = await store.updateConnectionCredential(
        cn.id,
        ORG,
        { secret_enc: "v1.fresh" },
        "v1.old",
      )
      expect(fast?.secret_enc).toBe("v1.fresh")
      const slow = await store.updateConnectionCredential(
        cn.id,
        ORG,
        { secret_enc: "v1.stale" },
        "v1.old", // what the slow caller READ before it refreshed
      )
      expect(slow, "the stale write is refused, not applied").toBeNull()
      expect((await store.getConnection(cn.id))?.secret_enc).toBe("v1.fresh")
    })

    it("an in-flight replacement cannot write after revocation", async () => {
      const cn = await mkConn({ status: "active" })
      await store.setConnectionStatus(cn.id, ORG, "revoked")
      expect(
        await store.updateConnectionCredential(
          cn.id,
          ORG,
          {
            secret_enc: "v1.replacement",
            status: "active",
          },
          cn.secret_enc,
          "active",
        ),
      ).toBeNull()
      expect(await store.getConnection(cn.id)).toMatchObject({
        status: "revoked",
        secret_enc: cn.secret_enc,
      })
    })

    it("the swap guard matches a NULL credential too, so a first write is safe", async () => {
      const cn = await mkConn({ secret_enc: null })
      expect(
        (await store.updateConnectionCredential(cn.id, ORG, { secret_enc: "v1.first" }, null))
          ?.secret_enc,
      ).toBe("v1.first")
      // And a second caller expecting null now loses.
      expect(
        await store.updateConnectionCredential(cn.id, ORG, { secret_enc: "v1.second" }, null),
      ).toBeNull()
    })

    // A MISS SHARES THE LINK TABLE, and must never escape as a link.
    //
    // Eleven call sites treat a non-null result from getSlackUserLinkBySlackId as a real Derive
    // user — one of them DMs `user_id` directly, which on a miss is the empty string. The filter
    // therefore belongs in the STORE, and it belongs in this contract suite so all three dialects
    // prove it rather than one.
    describe("slack identity: links vs misses", () => {
      const linkRow = (over: Record<string, unknown> = {}) => ({
        id: `sul-${Math.abs(Date.now() % 100000)}-${String(over.slack_user_id ?? "U1")}`,
        org_id: ORG,
        user_id: "u-1",
        team_id: "T1",
        slack_user_id: "U1",
        origin: "oauth" as const,
        created_at: new Date().toISOString(),
        checked_at: new Date().toISOString(),
        ...over,
      })

      it("hands back a real link", async () => {
        await store.setSlackUserLink(linkRow({ slack_user_id: "U-real" }))
        expect((await store.getSlackUserLinkBySlackId("T1", "U-real"))?.user_id).toBe("u-1")
        expect((await store.getSlackUserLinkByUser("T1", "u-1"))?.slack_user_id).toBe("U-real")
      })

      it("HIDES a miss from both link accessors", async () => {
        await store.setSlackUserLink(
          linkRow({ slack_user_id: "U-miss", user_id: "", origin: "miss" as const }),
        )
        expect(await store.getSlackUserLinkBySlackId("T1", "U-miss")).toBeNull()
        expect(await store.getSlackUserLinkByUser("T1", "")).toBeNull()
      })

      it("shows the miss to the accessor that asks for it, with checked_at", async () => {
        const at = new Date(Date.now() - 60_000).toISOString()
        await store.setSlackUserLink(
          linkRow({
            slack_user_id: "U-seen",
            user_id: "",
            origin: "miss" as const,
            checked_at: at,
          }),
        )
        const state = await store.getSlackIdentityState("T1", "U-seen")
        expect(state?.origin).toBe("miss")
        expect(state?.checked_at).toBe(at)
      })

      it("a later success REPLACES the miss on the same row — self-healing", async () => {
        await store.setSlackUserLink(
          linkRow({ slack_user_id: "U-fix", user_id: "", origin: "miss" as const }),
        )
        expect(await store.getSlackUserLinkBySlackId("T1", "U-fix")).toBeNull()
        await store.setSlackUserLink(
          linkRow({ slack_user_id: "U-fix", user_id: "u-9", origin: "email" as const }),
        )
        // No cleanup job: the upsert on (team_id, slack_user_id) did it.
        expect((await store.getSlackUserLinkBySlackId("T1", "U-fix"))?.user_id).toBe("u-9")
        expect((await store.getSlackIdentityState("T1", "U-fix"))?.origin).toBe("email")
      })

      it("refreshes checked_at on re-miss while PRESERVING created_at", async () => {
        // created_at is first-seen and the upsert strips it; checked_at is what ages a miss out,
        // so it has to move or a miss could never be retried a second time.
        const old = new Date(Date.now() - 5 * 60_000).toISOString()
        await store.setSlackUserLink(
          linkRow({
            slack_user_id: "U-age",
            user_id: "",
            origin: "miss" as const,
            created_at: old,
            checked_at: old,
          }),
        )
        const now = new Date().toISOString()
        await store.setSlackUserLink(
          linkRow({
            slack_user_id: "U-age",
            user_id: "",
            origin: "miss" as const,
            created_at: now,
            checked_at: now,
          }),
        )
        const state = await store.getSlackIdentityState("T1", "U-age")
        expect(state?.created_at).toBe(old)
        expect(state?.checked_at).toBe(now)
      })
    })
  })
}
