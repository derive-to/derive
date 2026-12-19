import { describe, expect, it } from "vitest"
import { anonName } from "../src/lib/http"
import { inMemoryLimiter, inMemoryRateLimiters } from "../src/lib/rate-limit"
import { bearer, json, jsonAs, publishAs, quotaApp, TEST_TOKEN } from "./helpers"

describe("artifact presence", () => {
  it("rejects cursor broadcasts from older authenticated clients", async () => {
    const { app } = quotaApp("realtime-cursor", {})
    const headers = bearer(TEST_TOKEN)
    const { short_id } = await (
      await publishAs(app, "<h1>doc</h1>", { visibility: "public" }, headers)
    ).json()
    const res = await app.request(
      `/v1/artifacts/${short_id}/cursor`,
      jsonAs(headers, { x: 0.5, y: 0.5 }),
    )
    expect(res.status).toBe(404)
  })

  it("stops anonymous heartbeats when link access is revoked", async () => {
    const { app } = quotaApp("realtime-access", {})
    const headers = bearer(TEST_TOKEN)
    const { short_id } = await (
      await publishAs(app, "<h1>doc</h1>", { visibility: "public" }, headers)
    ).json()
    const path = `/v1/artifacts/${short_id}`
    expect((await app.request(`${path}/presence`, json({}))).status).toBe(200)
    const access = { workspaceAccess: "none", linkRole: "none", listed: "none" }
    expect((await app.request(`${path}/access`, jsonAs(headers, access, "PATCH"))).status).toBe(200)
    const record = await (await app.request(path, { headers })).json()
    expect(record.link_role).toBe("none")
    expect((await app.request(`${path}/presence`, json({}))).status).toBe(404)
  })

  it("bounds realtime floods independently, without disabling edit protection", async () => {
    const { app } = quotaApp("realtime-flood-budget", {
      rateLimit: true,
      rateLimiters: {
        ...inMemoryRateLimiters(),
        realtime: inMemoryLimiter(10_000, 2),
        write: inMemoryLimiter(60_000, 2),
      },
    })
    const headers = { ...bearer(TEST_TOKEN), "x-forwarded-for": "203.0.113.25" }
    const { short_id } = await (
      await publishAs(app, "<h1>doc</h1>", { visibility: "public" }, headers)
    ).json()
    const path = `/v1/artifacts/${short_id}`
    const heartbeat = () => app.request(`${path}/presence`, jsonAs(headers, {}))
    expect((await heartbeat()).status).toBe(200)
    expect((await heartbeat()).status).toBe(200)
    const blocked = await heartbeat()
    expect(blocked.status).toBe(429)
    expect(Number(blocked.headers.get("Retry-After"))).toBeGreaterThan(0)
    expect(Number(blocked.headers.get("Retry-After"))).toBeLessThanOrEqual(10)
    const edit = () => app.request(`${path}/access`, jsonAs(headers, { listed: "none" }, "PATCH"))
    expect((await edit()).status).toBe(200)
    expect((await edit()).status).toBe(429)
    // The pre-auth abuse backstop is scoped to the source, not the whole site.
    expect(
      (await app.request(`${path}/presence`, jsonAs({ "x-forwarded-for": "203.0.113.26" }, {})))
        .status,
    ).toBe(200)
  })
})

// Presence identity is pinned to the guest token the browser carries (`?g=`), so one
// browser is one "viewing now" row — never several phantoms from a cookie raced across a
// page's concurrent mount requests (the bug this replaced). The token is opaque: the
// server derives the handle from it and never trusts it for anything else.
describe("presence identity (one browser = one viewer)", () => {
  const seed = async () => {
    const { app } = quotaApp("realtime-presence", {})
    const { short_id } = await (
      await publishAs(app, "<h1>doc</h1>", { visibility: "public" }, bearer(TEST_TOKEN))
    ).json()
    const roster = async (token?: string) =>
      (
        (await (
          await app.request(
            `/v1/artifacts/${short_id}/presence${token ? `?g=${encodeURIComponent(token)}` : ""}`,
            json({}),
          )
        ).json()) as { viewers: { id: string; name: string }[] }
      ).viewers
    return { roster }
  }

  it("collapses repeated heartbeats from one guest token to a single viewer", async () => {
    const { roster } = await seed()
    const first = await roster("alpha")
    expect(first).toHaveLength(1)
    // Identity + display handle both come from the one token — no id/name split.
    expect(first[0]?.id).toBe("anon_alpha")
    expect(first[0]?.name).toBe(anonName("anon_alpha"))
    // A second beat with the SAME token is the SAME viewer, not a phantom second row.
    const again = await roster("alpha")
    expect(again).toHaveLength(1)
    expect(again[0]?.id).toBe("anon_alpha")
  })

  it("sanitizes + namespaces the token so a client can't forge a real user id", async () => {
    const { roster } = await seed()
    const one = await roster("usr_boss!! drop")
    expect(one).toHaveLength(1)
    // Punctuation/whitespace stripped, then namespaced under anon_ — can never equal usr_boss.
    expect(one[0]?.id).toBe("anon_usr_bossdrop")
  })
})
