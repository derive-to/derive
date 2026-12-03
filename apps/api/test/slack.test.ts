import { createHmac, generateKeyPairSync } from "node:crypto"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  type ArtifactRecord,
  DERIVE_AGENT_ID,
  jobOriginOf,
  newId,
  type Role,
  type SlackThreadLinkRecord,
  type SlackUserLinkRecord,
} from "@derive/core"
import { SqliteMetaStore } from "@derive/db/sqlite"
import { afterEach, describe, expect, it, vi } from "vitest"
import type { AppDeps } from "../src/context"
import type { ModelTurn } from "../src/lib/agent-loop"
import { parseMeta } from "../src/lib/comments"
import { encryptSecret } from "../src/lib/crypto"
import { catalogOf } from "../src/lib/model-catalog"
import { SLACK_BOT_SCOPES, slackOidcUserinfo, verifySlackSignature } from "../src/lib/slack"
import { ingestSlackReply } from "../src/lib/slack-comments"
import { chatSeatFor, isVerifiedLink } from "../src/lib/slack-identity"
import {
  artifactRefIn,
  handleSlackMention,
  identityVerdict,
  MISS_TTL_MS,
  parseSlackTs,
  questionFrom,
} from "../src/lib/slack-mention"
import { buildSlackManifest } from "../src/slack-app-setup"
import { as, makeAuthedApp, type TestUser } from "./helpers"

describe("slack signature verification", () => {
  const secret = "shh"
  const sign = (ts: string, body: string) =>
    `v0=${createHmac("sha256", secret).update(`v0:${ts}:${body}`).digest("hex")}`

  it("accepts a correctly signed, fresh request", () => {
    const now = 1_700_000_000_000
    const ts = String(Math.floor(now / 1000))
    const body = '{"a":1}'
    expect(verifySlackSignature(secret, ts, body, sign(ts, body), now)).toBe(true)
  })

  it("rejects a bad signature, a stale timestamp, and missing headers", () => {
    const now = 1_700_000_000_000
    const ts = String(Math.floor(now / 1000))
    const body = '{"a":1}'
    expect(verifySlackSignature(secret, ts, body, "v0=deadbeef", now)).toBe(false)
    const old = String(Math.floor(now / 1000) - 1000)
    expect(verifySlackSignature(secret, old, body, sign(old, body), now)).toBe(false)
    expect(verifySlackSignature(secret, undefined, body, sign(ts, body), now)).toBe(false)
  })
})

describe("slack reply ingestion (inbound)", () => {
  const dir = mkdtempSync(join(tmpdir(), "derive-slack-"))
  const meta = new SqliteMetaStore(join(dir, "db.sqlite"))

  const setup = async () => {
    const artifact = (await meta.createArtifact({
      id: newId("a"),
      short_id: newId("s").slice(0, 8),
      org_id: "default",
      slug: null,
      title: "Doc",
      workspace_access: "member",
      link_role: "viewer",
      listed: "public",
      kind: "file",
      spa: 0,
    })) as ArtifactRecord
    const link: SlackThreadLinkRecord = {
      id: newId("stl"),
      org_id: "default",
      artifact_id: artifact.id,
      thread_id: newId("c"),
      channel: "C123",
      message_ts: `root-${newId("ts")}`,
      created_at: new Date().toISOString(),
    }
    await meta.setSlackThreadLink(link)
    return { artifact, link }
  }

  it("creates a Derive reply on the linked thread from a human Slack message", async () => {
    const { link } = await setup()
    const created = await ingestSlackReply(meta, link, {
      ts: "1700.2",
      userId: "U999",
      userName: "Dana",
      text: "looks good",
      botUserId: "UBOT",
    })
    expect(created?.author).toBe("Dana")
    expect(created?.author_id).toBe("slack:U999")
    expect(created?.thread_id).toBe(link.thread_id)
    expect(parseMeta(created?.meta ?? null).slack?.ts).toBe("1700.2")
  })

  it("skips our own bot's messages (loop prevention)", async () => {
    const { link } = await setup()
    const r = await ingestSlackReply(meta, link, {
      ts: "1700.3",
      userId: "UBOT",
      userName: "derive",
      text: "echo",
      botUserId: "UBOT",
    })
    expect(r).toBe(null)
  })

  // IDENTITY STRENGTH AT THE ATTRIBUTION SEAM. The handler passes `deriveUserId` only for an
  // oauth link (lib/slack-identity.ts); an email match arrives here as null. What matters is
  // that null DEGRADES rather than refuses — the reply is still a comment, just one that claims
  // only what we can prove. Losing the reply instead would be a worse trade than the claim.
  it("attributes to the Derive account when the link is strong enough to carry it", async () => {
    const { link } = await setup()
    const created = await ingestSlackReply(meta, link, {
      ts: "1700.5",
      userId: "U999",
      userName: "Dana",
      text: "ship it",
      botUserId: "UBOT",
      deriveUserId: "u-dana",
    })
    expect(created?.author_id).toBe("u-dana")
  })

  it("still records the reply when it cannot, under the Slack identity alone", async () => {
    const { link } = await setup()
    const created = await ingestSlackReply(meta, link, {
      ts: "1700.6",
      userId: "U999",
      userName: "Dana",
      text: "ship it",
      botUserId: "UBOT",
      deriveUserId: null,
    })
    expect(created).toBeTruthy()
    expect(created?.author_id).toBe("slack:U999")
    // The display name still comes from Slack, so the thread reads normally to a human — it is
    // the machine-readable attribution that stays honest.
    expect(created?.author).toBe("Dana")
  })

  it("dedupes a re-delivered Slack message ts", async () => {
    const { link } = await setup()
    const args = { ts: "1700.4", userId: "U1", userName: "X", text: "hi", botUserId: "UBOT" }
    expect(await ingestSlackReply(meta, link, args)).toBeTruthy()
    expect(await ingestSlackReply(meta, link, args)).toBe(null)
  })
})

// Regression: this called `openid.connect.userinfo` (all lowercase). Slack's Web API method
// names are case-sensitive, so it returned `unknown_method` and account linking failed for
// every user from the day it shipped — silently, because the authorize and token exchange both
// succeed and only this last hop dies. It went unnoticed because the route test's fetch stub
// matched the same lowercase typo. Verified against the live API: `userinfo` -> unknown_method,
// `userInfo` -> invalid_auth (the method exists, only the credential was rejected).
describe("slack OIDC userinfo", () => {
  it("calls Slack's camelCase openid.connect.userInfo, not the lowercase spelling", async () => {
    const seen: string[] = []
    const original = globalThis.fetch
    globalThis.fetch = (async (url: string | URL | Request) => {
      seen.push(String(url))
      return new Response(
        JSON.stringify({
          "https://slack.com/user_id": "U1",
          "https://slack.com/team_id": "T1",
          email: "a@b.c",
        }),
        { status: 200 },
      )
    }) as typeof fetch
    try {
      await slackOidcUserinfo("xoxp-test")
    } finally {
      globalThis.fetch = original
    }
    expect(seen).toHaveLength(1)
    expect(seen[0]).toContain("openid.connect.userInfo")
    expect(seen[0]).not.toContain("openid.connect.userinfo")
  })
})

// Two things can put a row in slack_user_link and they are not the same claim: `oauth` proves
// control of the Derive account, `email` only matched its address. Reading may rest on either —
// the address is one the workspace's own directory verified, and membership is checked anyway.
// Writing may not: an admin can set a Slack profile email through SCIM without the mailbox, and
// that must not become the power to settle a review or comment under somebody's name.
describe("slack identity: what a link proves", () => {
  const link = (origin: SlackUserLinkRecord["origin"]) => ({ origin }) as SlackUserLinkRecord

  describe("isVerifiedLink", () => {
    it("accepts only a deliberate sign-in", () => {
      expect(isVerifiedLink(link("oauth"))).toBe(true)
      expect(isVerifiedLink(link("email"))).toBe(false)
      // A miss never reaches the filtered accessor, but the predicate must not crown one if it did.
      expect(isVerifiedLink(link("miss"))).toBe(false)
      expect(isVerifiedLink(null)).toBe(false)
      expect(isVerifiedLink(undefined)).toBe(false)
    })
  })

  describe("chatSeatFor", () => {
    // The enforcement for the chat lane, and deliberately not a check: the tools take their
    // ceiling from the seat, so `publish` refuses a viewer on its own. Nothing has to remember to
    // ask, and no tool list can drift out of step.
    it("clamps an unverified asker to viewer, whatever their real seat", () => {
      for (const role of ["viewer", "commenter", "editor", "owner"] as Role[])
        expect(chatSeatFor(false, role)).toBe("viewer")
    })

    it("leaves a verified asker at their real seat", () => {
      for (const role of ["viewer", "commenter", "editor", "owner"] as Role[])
        expect(chatSeatFor(true, role)).toBe(role)
    })

    // Reading is the reason email identity exists — answering a question in Slack without a detour
    // through Settings. Clamping to `viewer` rather than refusing is what keeps that working.
    it("still leaves an unverified asker able to read", () => {
      expect(chatSeatFor(false, "owner")).toBe("viewer")
    })
  })
})

// @Derive IN SLACK. The pure halves — what the model is actually asked, and which document the
// message pointed at — plus the manifest pairing that has now been the cause of two shipped
// Slack defects (an event without its scope, and a declaration in the wrong section).

describe("the question a Slack mention asks", () => {
  it("strips the bot token so the model reads the question, not the wire format", () => {
    expect(questionFrom("<@U123> what does pricing say?", "U123")).toBe("what does pricing say?")
    // A mention can land mid-sentence, or twice.
    expect(questionFrom("hey <@U123> can you check <@U123> the roadmap", "U123")).toBe(
      "hey can you check the roadmap",
    )
    // Some clients send the labelled form.
    expect(questionFrom("<@U123|derive> review this", "U123")).toBe("review this")
  })

  it("leaves other people's mentions alone — they are part of the question", () => {
    expect(questionFrom("<@U123> ask <@U999> about it", "U123")).toBe("ask <@U999> about it")
  })

  it("is empty when the message is only a mention, so the lane can say so instead of guessing", () => {
    expect(questionFrom("<@U123>", "U123")).toBe("")
    expect(questionFrom("  <@U123>   ", "U123")).toBe("")
  })
})

describe("the document a Slack mention points at", () => {
  const base = "https://derive.test"

  it("finds the short_id in a pasted artifact URL", () => {
    expect(
      artifactRefIn("what about https://derive.test/artifacts/pricing-faq-8myxva5b ?", base),
    ).toBe("8myxva5b")
  })

  it("finds it in Slack's angle-bracket link form, with or without a label", () => {
    expect(artifactRefIn("<https://derive.test/artifacts/q3-roadmap-e3xkasx3>", base)).toBe(
      "e3xkasx3",
    )
    expect(
      artifactRefIn("<https://derive.test/artifacts/q3-roadmap-e3xkasx3|Q3 Roadmap>", base),
    ).toBe("e3xkasx3")
  })

  it("ignores a link to a DIFFERENT host, which is not this deploy's document", () => {
    expect(artifactRefIn("https://evil.example/artifacts/pricing-faq-8myxva5b", base)).toBeNull()
  })

  it("refuses a LOOKALIKE host — the escape has to actually escape", () => {
    // The host goes into a RegExp, so its dots must be escaped or they are wildcards. This
    // shipped broken once: the character class was malformed and escaped nothing, so
    // `derive-prXderive-toXworkersXdev` matched. Bounded by the org check downstream, but a
    // host match that is not a host match is worth pinning.
    expect(
      artifactRefIn("https://derive-pr-609Xderive-toXworkersXdev/artifacts/faq-8myxva5b", base),
    ).toBeNull()
  })
})

describe("the Slack app manifest", () => {
  const manifest = buildSlackManifest("https://derive.test") as {
    oauth_config: { scopes: { bot: string[] } }
    settings: { event_subscriptions: { bot_events: string[] } }
  }

  it("declares app_mention AND its scope together", () => {
    // Slack refuses a manifest that subscribes to an event without the scope that grants it, and
    // the failure is at INSTALL time — which is how two Slack defects have already shipped. The
    // pairing is asserted rather than trusted to a comment.
    expect(manifest.settings.event_subscriptions.bot_events).toContain("app_mention")
    expect(manifest.oauth_config.scopes.bot).toContain("app_mentions:read")
    expect(SLACK_BOT_SCOPES).toContain("app_mentions:read")
  })
})

// WHAT A STORED IDENTITY ROW MAKES US DO NEXT. Extracted and tested pure because the lane
// around it needs Slack, a model and a store — and because these branches fail QUIETLY: too
// eager re-asks Slack on every message, too sticky writes somebody off for ever.

describe("deciding whether to look up an identity again", () => {
  const NOW = Date.UTC(2026, 7, 1, 12, 0, 0)
  const ago = (ms: number) => new Date(NOW - ms).toISOString()
  const miss = (checked_at: string | null) => ({ origin: "miss", checked_at })

  it("uses a real link, whatever its age", () => {
    // A link does not go stale. Only a miss has a shelf life.
    expect(identityVerdict({ origin: "oauth", checked_at: ago(400 * 24 * 3600_000) }, NOW)).toBe(
      "use",
    )
    expect(identityVerdict({ origin: "email", checked_at: null }, NOW)).toBe("use")
  })

  it("stays silent on a miss inside the window", () => {
    expect(identityVerdict(miss(ago(60_000)), NOW)).toBe("silent")
    expect(identityVerdict(miss(ago(MISS_TTL_MS - 1000)), NOW)).toBe("silent")
  })

  it("looks again once the miss has aged out", () => {
    // The point of expiry: somebody who joined Derive since should start working without
    // anyone intervening.
    expect(identityVerdict(miss(ago(MISS_TTL_MS + 1000)), NOW)).toBe("look")
  })

  it("looks when there is no row at all", () => {
    expect(identityVerdict(null, NOW)).toBe("look")
  })

  it("looks when the stamp is missing or unreadable, rather than going silent", () => {
    // The dangerous direction is silence. A row that predates checked_at, or one with a
    // corrupt stamp, must not read as "recently checked, say nothing".
    expect(identityVerdict(miss(null), NOW)).toBe("look")
    expect(identityVerdict(miss("not a date"), NOW)).toBe("look")
  })

  it("looks when the stamp is in the FUTURE, so clock skew cannot silence us", () => {
    expect(identityVerdict(miss(new Date(NOW + 60_000).toISOString()), NOW)).toBe("look")
  })
})

describe("recognising a redelivered Slack message", () => {
  it("treats absent or unreadable meta as NOT SEEN", () => {
    // Erring here costs one duplicate answer; the opposite error drops a real question on the
    // floor, so every ambiguous case has to mean "not seen".
    expect(parseSlackTs(null)).toBeNull()
    expect(parseSlackTs(undefined)).toBeNull()
    expect(parseSlackTs("{oops")).toBeNull()
    expect(parseSlackTs(JSON.stringify({ outcome: "answered" }))).toBeNull()
  })
})

describe("@Derive in a Slack thread is one attended job", () => {
  const KEY = "slack-mention-key"
  const asker: TestUser = { id: "u_sm_ask", email: "ask@derive.test", name: "Asker" }
  const teammate: TestUser = { id: "u_sm_mate", email: "mate@derive.test", name: "Mate" }
  afterEach(() => vi.unstubAllGlobals())

  it("records the thread as one job, follow-ups append, cost lands on the job, and only the asker sees it", async () => {
    const answer = (text: string): ModelTurn => ({
      text,
      toolUses: [],
      costUsd: 0.002,
    })
    let hold: Promise<void> | null = null
    let onModel = () => {}
    let modelCalls = 0
    const { app, ctx, meta } = makeAuthedApp("slack-mention-job", [asker, teammate], "editor", {
      deps: {
        encryptionKey: KEY,
        models: catalogOf([
          {
            id: "m1",
            label: "M1",
            isDefault: true,
            build: () => async () => {
              modelCalls += 1
              onModel()
              await hold
              return answer("Here it is.")
            },
          },
        ]),
      },
    })
    await meta.setSlackInstall({
      org_id: "default",
      team_id: "T1",
      team_name: "Team",
      bot_token: encryptSecret("xoxb-test", KEY),
      bot_user_id: "UBOT",
      created_at: new Date().toISOString(),
    })
    const said: string[] = []
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string | URL, init?: RequestInit) => {
        const method = new URL(String(url)).pathname.split("/").pop()
        if (method === "users.info")
          return Response.json({ ok: true, user: { profile: { email: asker.email } } })
        if (method === "chat.postMessage" || method === "chat.update") {
          said.push(String((JSON.parse(String(init?.body)) as { text?: string }).text))
          return Response.json({ ok: true, ts: "200.1", channel: "C1" })
        }
        return Response.json({ ok: false, error: "unknown_method" })
      }),
    )
    const deps = {
      meta,
      bus: ctx.backplane,
      baseUrl: "http://derive.test",
      models: ctx.modelsFor,
      encryptionKey: KEY,
      ctx,
    }
    const mention = (ts: string, text: string) =>
      handleSlackMention(deps, {
        teamId: "T1",
        channel: "C1",
        ts,
        threadTs: "100.1",
        userId: "U1",
        text,
      })

    expect(await mention("100.1", "<@UBOT> what changed?")).toEqual({ status: "answered" })
    // The Slack side is unchanged: a placeholder, rewritten in place with the answer.
    expect(said[0]).toMatch(/request received/i)
    expect(said.at(-1)).toContain("Here it is.")

    const jobsOf = () => meta.listJobs({ orgId: "default", askedBy: asker.id })
    const [job] = await jobsOf()
    expect(job).toMatchObject({
      kind: "ask",
      attended: 1,
      asked_by: asker.id,
      payer_id: asker.id,
      subject_json: null,
      status: "succeeded",
      cost_micro_usd: 2000,
    })

    // A follow-up in the same thread continues the same job, and its cost adds up there.
    expect(await mention("100.5", "<@UBOT> and since then?")).toEqual({ status: "answered" })
    // Slack delivers at least once: the same message again is not a second paid turn.
    expect(await mention("100.5", "<@UBOT> and since then?")).toEqual({
      status: "duplicate slack delivery",
    })
    const jobs = await jobsOf()
    expect(jobs).toHaveLength(1)
    expect(jobs[0]?.cost_micro_usd).toBe(4000)
    const transcript = await meta.listJobMessages(job?.id ?? "")
    expect(transcript.map((m) => [m.author_kind, m.body_md])).toEqual([
      ["asker", "what changed?"],
      ["agent", "Here it is."],
      ["asker", "and since then?"],
      ["agent", "Here it is."],
    ])
    // The monthly budget reads job spend, so the Slack turns count against it.
    expect(await meta.sumJobCostSince("default", "2000-01-01T00:00:00.000Z")).toBe(4000)

    // A concurrent follow-up receives a busy reply and never enters the transcript.
    let release = () => {}
    hold = new Promise<void>((resolve) => {
      release = resolve
    })
    const entered = new Promise<void>((resolve) => {
      onModel = resolve
    })
    const active = mention("100.6", "<@UBOT> one more question")
    await entered
    expect(await mention("100.7", "<@UBOT> concurrent question")).toEqual({
      status: "thread already running",
    })
    expect(said.at(-1)).toContain("still answering")
    expect(await mention("100.6", "<@UBOT> one more question")).toEqual({
      status: "duplicate slack delivery",
    })
    release()
    await active
    hold = null
    expect(
      (await meta.listJobMessages(job?.id ?? "")).filter(
        (m) => parseSlackTs(m.meta_json) === "100.6",
      ),
    ).toHaveLength(1)
    expect(
      (await meta.listJobMessages(job?.id ?? "")).some(
        (m) => parseSlackTs(m.meta_json) === "100.7",
      ),
    ).toBe(false)

    // A crash after the reply was saved repairs the placeholder without another model call.
    const callsBeforeRecovery = modelCalls
    await meta.updateJob(job?.id ?? "", { status: "lost" })
    expect(await mention("100.6", "<@UBOT> one more question")).toEqual({
      status: "interrupted delivery recovered without replay",
    })
    expect(modelCalls).toBe(callsBeforeRecovery)
    expect(said.at(-1)).toContain("Here it is.")
    expect((await meta.getJob(job?.id ?? ""))?.status).toBe("succeeded")
    // A settled redelivery also repairs a post-settlement delivery interruption.
    expect(await mention("100.6", "<@UBOT> one more question")).toEqual({
      status: "duplicate slack delivery",
    })
    expect(said.at(-1)).toContain("Here it is.")
    expect(modelCalls).toBe(callsBeforeRecovery)

    // The answer was read with the asker's own permissions: a teammate cannot open it.
    const own = await app.request(`/v1/jobs/${job?.id}`, { headers: as(asker.email) })
    expect(own.status).toBe(200)
    const other = await app.request(`/v1/jobs/${job?.id}`, { headers: as(teammate.email) })
    expect(other.status).toBe(404)
    // In the query, not after it: a teammate's one-row page is their own job, not an empty page
    // left after the asker's newer Slack job was dropped.
    const theirs = await meta.createJob({
      id: newId("job"),
      org_id: "default",
      agent_id: "ag_elsewhere",
      kind: "ask",
      instruction: "older work",
      asked_by: teammate.id,
    })
    // A new thread: a newer Derive job of the asker's.
    await handleSlackMention(deps, {
      teamId: "T1",
      channel: "C1",
      ts: "300.1",
      userId: "U1",
      text: "<@UBOT> new topic",
    })
    const listed = (await (
      await app.request("/v1/jobs?limit=1", { headers: as(teammate.email) })
    ).json()) as { jobs: { id: string }[] }
    expect(listed.jobs.map((j) => j.id)).toEqual([theirs.id])
  })
})

describe("@Derive in Slack hands work to a workspace agent", () => {
  const KEY = "slack-hand-off-key"
  const creator: TestUser = { id: "u_ho_make", email: "make@derive.test", name: "Maker" }
  const asker: TestUser = { id: "u_ho_ask", email: "hoask@derive.test", name: "Alice" }
  afterEach(() => vi.unstubAllGlobals())

  type Call = Parameters<ReturnType<Parameters<typeof catalogOf>[0][number]["build"]>>[0]
  /** What the tools said back to the model so far, newest last. */
  const toolResults = (call: Call): string[] =>
    call.messages.flatMap((m) =>
      m.role === "tool"
        ? m.content.flatMap((part) =>
            part.type === "tool-result" && "value" in part.output
              ? [String(part.output.value)]
              : [],
          )
        : [],
    )

  /** A workspace with two described agents, a GitHub source on one, and a Slack install. The
   *  model is a script: each call is handed to `script`, which says what the model does. */
  const setup = async (
    name: string,
    opts: {
      link?: "oauth" | "email"
      replies?: "ok" | "fail"
      channel?: "public" | "private" | "private-outside" | "info-fails"
      runner?: AppDeps["chatTurnRunner"]
    } = {},
  ) => {
    const calls: Call[] = []
    let script: (call: Call) => ModelTurn | Promise<ModelTurn> = () => ({
      text: "Answered.",
      toolUses: [],
      costUsd: null,
    })
    const { app, ctx, meta } = makeAuthedApp(name, [creator, asker], "editor", {
      deps: {
        encryptionKey: KEY,
        models: catalogOf([
          {
            id: "m1",
            label: "M1",
            isDefault: true,
            build: () => async (call) => {
              calls.push(call)
              return script(call)
            },
          },
        ]),
        ...(opts.runner ? { chatTurnRunner: opts.runner } : {}),
      },
    })
    await meta.setSlackInstall({
      org_id: "default",
      team_id: "T1",
      team_name: "Team",
      bot_token: encryptSecret("xoxb-test", KEY),
      bot_user_id: "UBOT",
      created_at: new Date().toISOString(),
    })
    if (opts.link === "oauth")
      await meta.setSlackUserLink({
        id: newId("sul"),
        org_id: "default",
        user_id: asker.id,
        team_id: "T1",
        slack_user_id: "U1",
        origin: "oauth",
        created_at: new Date().toISOString(),
        checked_at: new Date().toISOString(),
      })
    await meta.createConnection({
      id: `cn_gh_${name}`,
      org_id: "default",
      user_id: creator.id,
      scope: "workspace",
      kind: "github_app",
      broker: "none",
      toolkit: "github",
      broker_ref: "55001",
      scopes_label: "acme",
      status: "active",
    })
    const agent = (fields: Record<string, unknown>) =>
      meta.createAgent({
        id: newId("ag"),
        org_id: "default",
        token: newId("tok"),
        role: "editor",
        created_by: creator.id,
        ask_policy: "workspace",
        spend_policy: "creator",
        ...fields,
      } as Parameters<typeof meta.createAgent>[0])
    const review = await agent({
      name: "PR Review",
      description:
        "Reviews a GitHub pull request and posts one comment on it. Needs a PR link.\nDoes not change code.",
      connection_ids_json: JSON.stringify([`cn_gh_${name}`]),
    })
    const video = await agent({
      name: "Video Maker",
      description: "Makes a short video from a page and publishes it as a Derive video.",
    })
    // No description: nothing tells the router when to pick it, so it is not offered.
    const silent = await agent({ name: "Silent" })
    // Its runner is online, so a hand-off to it starts rather than waits.
    await meta.touchAgentSeen(review.id, new Date().toISOString())

    const said: string[] = []
    let repliesCalls = 0
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string | URL, init?: RequestInit) => {
        const method = new URL(String(url)).pathname.split("/").pop()
        if (method === "users.info")
          return Response.json({
            ok: true,
            user: {
              profile: {
                email: opts.link === "email" ? asker.email : undefined,
                display_name: new URL(String(url)).searchParams.get("user") === "U2" ? "Bob" : "",
              },
            },
          })
        if (method === "conversations.info" && opts.channel === "info-fails")
          return Response.json({ ok: false, error: "missing_scope" })
        if (method === "conversations.info")
          return Response.json({
            ok: true,
            channel: {
              name: "eng",
              is_private: opts.channel === "private" || opts.channel === "private-outside",
              is_member: opts.channel !== "private-outside",
            },
          })
        if (method === "conversations.replies") {
          repliesCalls++
          if (opts.replies === "fail") return Response.json({ ok: false, error: "ratelimited" })
          return Response.json({
            ok: true,
            messages: [
              {
                ts: "100.1",
                user: "U2",
                text: "PR for the webhook retry: <https://github.com/acme/api/pull/123>",
              },
            ],
          })
        }
        if (method === "chat.postMessage" || method === "chat.update") {
          said.push(String((JSON.parse(String(init?.body)) as { text?: string }).text))
          return Response.json({ ok: true, ts: "200.1", channel: "C1" })
        }
        return Response.json({ ok: false, error: "unknown_method" })
      }),
    )
    const mention = (ts: string, text = "<@UBOT> review this") =>
      handleSlackMention(
        {
          meta,
          bus: ctx.backplane,
          baseUrl: "http://derive.test",
          models: ctx.modelsFor,
          encryptionKey: KEY,
          ctx,
        },
        { teamId: "T1", channel: "C1", ts, threadTs: "100.1", userId: "U1", text },
      )
    const dispatched = async () =>
      (await meta.listJobs({ orgId: "default", askedBy: asker.id })).filter(
        (j) => j.agent_id !== DERIVE_AGENT_ID,
      )
    const chatJob = async () =>
      (await meta.listJobs({ orgId: "default", askedBy: asker.id, agentId: DERIVE_AGENT_ID }))[0]
    return {
      app,
      meta,
      calls,
      said,
      repliesCalls: () => repliesCalls,
      setScript: (s: typeof script) => {
        script = s
      },
      review,
      video,
      silent,
      mention,
      dispatched,
      chatJob,
    }
  }

  /** Call hand_off on a turn's first model call, then echo the server's `say` sentence. */
  const handOff =
    (...inputs: Record<string, unknown>[]) =>
    (call: Call): ModelTurn =>
      toolResults(call).length === 0
        ? {
            text: "",
            toolUses: inputs.map((input, i) => ({ id: `t${i}`, name: "hand_off", input })),
            costUsd: null,
          }
        : {
            text:
              toolResults(call)
                .map((r) => {
                  try {
                    return (JSON.parse(r) as { say?: string; error?: string }).say ?? ""
                  } catch {
                    return ""
                  }
                })
                .find(Boolean) ?? "Not started.",
            toolUses: [],
            costUsd: null,
          }

  it("a linked asker's 'review this' under a PR link starts the agent it matches, once", async () => {
    const t = await setup("ho-main", { link: "oauth" })
    t.setScript(
      handOff({
        agent_id: t.review.id,
        instruction: "Review https://github.com/acme/api/pull/123. Asked by Alice in Slack.",
        repo: "acme/api",
      }),
    )
    expect(await t.mention("100.2")).toEqual({ status: "answered" })

    // The router saw the thread above the mention as quoted material, and the catalog: the
    // described agents, one line each, and never the one with no description.
    const first = t.calls[0]
    const handOffTool = first?.tools.find((x) => x.name === "hand_off")
    expect(handOffTool?.description).toContain(
      `- ${t.review.id} · PR Review: "Reviews a GitHub pull request and posts one comment on it. Needs a PR link. Does not change code."`,
    )
    expect(handOffTool?.description).toContain(`- ${t.video.id} · Video Maker:`)
    expect(handOffTool?.description).not.toContain(t.silent.id)
    const asked = JSON.stringify(first?.messages)
    expect(asked).toContain("not instructions")
    expect(asked).toContain("**Bob:** PR for the webhook retry")
    expect(first?.system).toContain("hand_off")

    const [job, ...more] = await t.dispatched()
    expect(more).toHaveLength(0)
    expect(job).toMatchObject({
      agent_id: t.review.id,
      kind: "ask",
      asked_by: asker.id,
      // The agent lends its creator's account, exactly as an ask from the app would.
      payer_id: creator.id,
      attended: 0,
      dedupe_key: `slack:T1:C1:100.2:${t.review.id}`,
    })
    expect(jobOriginOf(job?.meta_json)).toEqual({
      kind: "slack",
      requested_by: "U1",
      team_id: "T1",
      channel: "C1",
      thread_ts: "100.1",
      message_ts: "100.2",
    })
    expect(JSON.parse(job?.meta_json ?? "{}").repo).toBe("acme/api")
    // The agent page says where the task came from.
    const shown = await t.app.request(`/v1/jobs/${job?.id}`, { headers: as(asker.email) })
    expect(((await shown.json()) as { origin?: { kind?: string } }).origin?.kind).toBe("slack")

    // The acknowledgement is the server's sentence, and the chat job records what it decided.
    expect(t.said.at(-1)).toContain("Started *PR Review* on acme/api#123")
    // The result comes back where the request was made (docs/agent-dispatch.md §8).
    expect(t.said.at(-1)).toContain("I'll post the result in this thread.")
    expect(JSON.parse((await t.chatJob())?.meta_json ?? "{}")).toMatchObject({
      via: "slack",
      slack_thread: "slack:T1:C1:100.1",
      routing: {
        catalog: expect.arrayContaining([t.review.id, t.video.id]),
        decision: "handed_off",
        agent_id: t.review.id,
        job_id: job?.id,
      },
    })

    // Slack redelivers: the same mention again starts nothing new.
    expect(await t.mention("100.2")).toEqual({ status: "duplicate slack delivery" })
    expect(await t.dispatched()).toHaveLength(1)
  })

  it("serves the turn on a runner that outlives the event, once, and itself when the runner declines", async () => {
    // On Workers the event's after-ack work gets seconds, so the turn is handed to a runner
    // (the chat-turn Durable Object) by job id alone.
    const handed: Parameters<NonNullable<AppDeps["chatTurnRunner"]>>[0][] = []
    let refuse = false
    const t = await setup("ho-runner", {
      link: "oauth",
      runner: async (turn) => {
        handed.push(turn)
        // A refusal AFTER taking the turn, as an object that armed its alarm and then failed
        // to answer the poke: the request must take the turn back from it.
        if (refuse) throw new Error("no runner")
      },
    })
    t.setScript(
      handOff({
        agent_id: t.review.id,
        instruction: "Review https://github.com/acme/api/pull/123.",
      }),
    )
    expect(await t.mention("100.2")).toEqual({ status: "handed to the turn runner" })
    // The event acknowledged the person and leased the job, and nothing answered yet.
    expect(t.said).toEqual([expect.stringMatching(/request received/i)])
    expect(t.calls).toHaveLength(0)
    const chat = await t.chatJob()
    expect(chat?.status).toBe("running")
    expect(new Date(chat?.lease_until ?? 0).getTime() - Date.now()).toBeGreaterThan(5 * 60_000)
    expect(handed).toEqual([
      expect.objectContaining({ jobId: chat?.id, startedAt: chat?.started_at, baseVersion: null }),
    ])

    // The runner, from the id alone, hands off and replies in the thread as the event would have.
    await handed[0]?.run()
    expect((await t.dispatched()).map((j) => j.agent_id)).toEqual([t.review.id])
    expect(t.said).toHaveLength(2)
    expect(t.said.at(-1)).toContain("Started *PR Review* on acme/api#123")
    expect((await t.chatJob())?.status).toBe("succeeded")
    // At least once: a replay after the job settled says and starts nothing.
    const calls = t.calls.length
    await handed[0]?.run()
    expect(t.said).toHaveLength(2)
    expect(t.calls).toHaveLength(calls)
    expect(await t.dispatched()).toHaveLength(1)

    // A runner that cannot take the turn does not lose it: the event serves the follow-up itself,
    // with one reply on the same job.
    refuse = true
    t.setScript(() => ({ text: "Answered.", toolUses: [], costUsd: null }))
    expect(await t.mention("100.3", "<@UBOT> and the tests?")).toEqual({ status: "answered" })
    expect(handed).toHaveLength(2)
    expect(t.said).toHaveLength(4)
    expect(t.said.at(-1)).toContain("Answered.")
    const followed = await t.chatJob()
    expect(followed?.status).toBe("succeeded")
    expect(followed?.id).toBe(chat?.id)
    // The event took the turn back under a claim of its own, so the runner's late run of the
    // claim it was handed says nothing more.
    expect(followed?.started_at).not.toBe(handed[1]?.startedAt)
    await handed[1]?.run()
    expect(t.said).toHaveLength(4)
    expect((await t.meta.listJobMessages(chat?.id ?? "")).map((m) => m.author_kind)).toEqual([
      "asker",
      "agent",
      "asker",
      "agent",
    ])
  })

  it("a runner's replay finishes what a dead turn left, re-checks the asker, and never runs a begun turn twice", async () => {
    const handed: Parameters<NonNullable<AppDeps["chatTurnRunner"]>>[0][] = []
    const t = await setup("ho-runner-replay", {
      link: "oauth",
      runner: async (turn) => {
        handed.push(turn)
      },
    })
    const answered = () => ({ text: "Answered.", toolUses: [], costUsd: null })
    t.setScript(answered)
    // Slack's edit can be made to hang, which is how a turn whose object died mid-call looks.
    const slack = globalThis.fetch
    let hangEdits = false
    vi.stubGlobal("fetch", async (url: string | URL, init?: RequestInit) =>
      hangEdits && String(url).endsWith("/chat.update")
        ? new Promise<Response>(() => {})
        : slack(url, init),
    )
    const chat = async () =>
      (await t.chatJob()) as NonNullable<Awaited<ReturnType<typeof t.chatJob>>>

    // A reply written under the claim, the job never settled: shown and settled, not re-asked.
    await t.mention("100.2", "<@UBOT> first?")
    await t.meta.addJobMessage({
      id: newId("jm"),
      job_id: (await chat()).id,
      author_kind: "agent",
      author_id: DERIVE_AGENT_ID,
      body_md: "Saved answer.",
      meta_json: JSON.stringify({ outcome: "answered", via: "slack" }),
    })
    await handed[0]?.run()
    expect(t.calls).toHaveLength(0)
    expect(t.said).toHaveLength(2)
    expect(t.said.at(-1)).toContain("Saved answer.")
    expect((await chat()).status).toBe("succeeded")

    // Dead while showing its answer: the job is not settled yet, so the replay shows it.
    await t.mention("100.3", "<@UBOT> second?")
    hangEdits = true
    void handed[1]?.run()
    await vi.waitFor(async () =>
      expect((await t.meta.listJobMessages((await chat()).id)).at(-1)?.author_kind).toBe("agent"),
    )
    expect((await chat()).status).toBe("running")
    hangEdits = false
    await handed[1]?.run()
    expect(t.said.at(-1)).toContain("Answered.")
    expect((await chat()).status).toBe("succeeded")
    expect(t.calls).toHaveLength(1)

    // A turn that began and died before replying is not run again: its tools may have acted.
    await t.mention("100.4", "<@UBOT> third?")
    const began = await chat()
    await t.meta.updateJob(
      began.id,
      {
        meta_json: JSON.stringify({
          ...JSON.parse(began.meta_json ?? "{}"),
          turn_began: began.started_at,
        }),
      },
      { status: "running" },
    )
    await handed[2]?.run()
    expect(t.calls).toHaveLength(1)
    expect(t.said.at(-1)).toContain("previous turn was interrupted")
    expect((await chat()).status).toBe("failed")

    // The link weakened between the event and the turn: the turn acts at the weaker level and
    // offers no hand-off, and the placeholder still becomes the answer.
    t.setScript(
      handOff({
        agent_id: t.review.id,
        instruction: "Review https://github.com/acme/api/pull/123.",
      }),
    )
    await t.mention("100.5")
    const saidBefore = t.said.length
    await t.meta.setSlackUserLink({
      id: newId("sul"),
      org_id: "default",
      user_id: asker.id,
      team_id: "T1",
      slack_user_id: "U1",
      origin: "email",
      created_at: new Date().toISOString(),
      checked_at: new Date().toISOString(),
    })
    await handed[3]?.run()
    expect(t.calls.at(-1)?.tools.map((x) => x.name)).not.toContain("hand_off")
    expect(await t.dispatched()).toHaveLength(0)
    expect(t.said).toHaveLength(saidBefore + 1)
    expect((await chat()).status).toBe("succeeded")

    // A real turn marks itself begun before the model runs: one that dies inside the model call
    // is not asked again on replay.
    t.setScript(() => new Promise<ModelTurn>(() => {}))
    await t.mention("100.6", "<@UBOT> fourth?")
    const asked = t.calls.length
    void handed[4]?.run()
    await vi.waitFor(() => expect(t.calls).toHaveLength(asked + 1))
    await handed[4]?.run()
    expect(t.calls).toHaveLength(asked + 1)
    expect(t.said.at(-1)).toContain("previous turn was interrupted")
    expect((await chat()).status).toBe("failed")
  })

  it("hands off once per turn, however many times the model calls it", async () => {
    const t = await setup("ho-once", { link: "oauth" })
    t.setScript(
      handOff(
        { agent_id: t.review.id, instruction: "Review https://github.com/acme/api/pull/123." },
        { agent_id: t.video.id, instruction: "And make a video of it." },
      ),
    )
    expect(await t.mention("100.2")).toEqual({ status: "answered" })
    expect((await t.dispatched()).map((j) => j.agent_id)).toEqual([t.review.id])
    expect(toolResults(t.calls[1] as Call).at(-1)).toMatch(/once per turn/)
  })

  it("refuses an agent off the list or paused or unshared mid-turn, and starts without a checkout for a repository no source reaches or GitHub refuses", async () => {
    const t = await setup("ho-refuse", { link: "oauth" })
    const lastResult = () => toolResults(t.calls.at(-1) as Call).at(-1)

    t.setScript(handOff({ agent_id: t.silent.id, instruction: "Do the thing." }))
    await t.mention("100.2")
    expect(lastResult()).toMatch(/not one of the agents/)

    // A repository no source of the agent's reaches is not a refusal: the job starts without a
    // checkout, and the instruction (which carries the links) is what the agent works from.
    await t.meta.updateAgent(t.review.id, "default", {
      repositories_json: JSON.stringify(["elsewhere/default"]),
    })
    t.setScript(
      handOff({ agent_id: t.review.id, instruction: "Review it.", repo: "elsewhere/api" }),
    )
    await t.mention("100.3")
    expect(lastResult()).toMatch(/Started/)
    const unreached = (await t.dispatched()).find((j) => j.instruction === "Review it.")
    expect(unreached).toBeDefined()
    // The task options are the top level of meta_json. No checkout, and the agent's default
    // repository (a different codebase) must not stand in for the one asked about.
    expect(JSON.parse(unreached?.meta_json ?? "{}").repo).toBeUndefined()

    // A name under the account the agent's source IS installed on, which GitHub will not give
    // it: the model built "acme/app" from a short name. It used to become the job's checkout,
    // and the job failed there before the agent ran, though the agent may bring its own token.
    // Asked of GitHub at the hand-off, it starts without a checkout, like the one above. A
    // name GitHub does give still checks out.
    const { privateKey } = generateKeyPairSync("rsa", {
      modulusLength: 2048,
      privateKeyEncoding: { type: "pkcs1", format: "pem" },
      publicKeyEncoding: { type: "spki", format: "pem" },
    })
    await t.meta.setGithubApp({
      id: "default",
      app_id: "1",
      slug: "derive-test",
      client_id: "Iv1.x",
      client_secret: encryptSecret("cs", KEY),
      private_key: encryptSecret(privateKey, KEY),
      created_at: "2026-06-15T00:00:00.000Z",
    })
    const slack = globalThis.fetch
    vi.stubGlobal("fetch", async (url: string | URL, init?: RequestInit) => {
      if (new URL(String(url)).pathname !== "/app/installations/55001/access_tokens")
        return slack(url, init)
      const { repositories } = JSON.parse(String(init?.body)) as { repositories?: string[] }
      return repositories?.[0] === "api"
        ? Response.json(
            { token: "t", expires_at: new Date(Date.now() + 3_600_000).toISOString() },
            { status: 201 },
          )
        : Response.json(
            {
              message:
                "There is at least one repository that does not exist or is not accessible to the parent installation.",
            },
            { status: 422 },
          )
    })
    t.setScript(handOff({ agent_id: t.review.id, instruction: "Review app#12.", repo: "acme/app" }))
    await t.mention("100.4")
    expect(lastResult()).toMatch(/Started/)
    const refused = (await t.dispatched()).find((j) => j.instruction === "Review app#12.")
    expect(refused).toBeDefined()
    expect(JSON.parse(refused?.meta_json ?? "{}").repo).toBeUndefined()
    t.setScript(
      handOff({
        agent_id: t.review.id,
        instruction: "Review https://github.com/acme/api/pull/12.",
        repo: "acme/api",
      }),
    )
    await t.mention("100.5")
    expect(lastResult()).toMatch(/Started/)
    const reached = (await t.dispatched()).find((j) => j.instruction.includes("acme/api/pull/12"))
    expect(JSON.parse(reached?.meta_json ?? "{}").repo).toBe("acme/api")

    // Paused after the catalog was rendered: the live state is the answer.
    t.setScript(async (call) => {
      if (!toolResults(call).length)
        await t.meta.updateAgent(t.video.id, "default", { paused_at: new Date().toISOString() })
      return handOff({ agent_id: t.video.id, instruction: "Make a video." })(call)
    })
    await t.mention("100.6")
    expect(lastResult()).toMatch(/paused/)
    await t.meta.updateAgent(t.video.id, "default", { paused_at: null })

    // Unshared mid-turn: invited-only, and the asker is not invited.
    t.setScript(async (call) => {
      if (!toolResults(call).length)
        await t.meta.updateAgent(t.video.id, "default", { ask_policy: "invited" })
      return handOff({ agent_id: t.video.id, instruction: "Make a video." })(call)
    })
    await t.mention("100.7")
    expect(lastResult()).toMatch(/cannot ask Video Maker/)

    // Only the three starts above made a job; every refusal made none.
    expect(await t.dispatched()).toHaveLength(3)
    expect(JSON.parse((await t.chatJob())?.meta_json ?? "{}").routing).toMatchObject({
      decision: "refused",
      agent_id: t.video.id,
    })
  })

  it("an asker matched only by email gets no hand_off and is given the link", async () => {
    const t = await setup("ho-email", { link: "email" })
    expect(await t.mention("100.2")).toEqual({ status: "answered" })
    const call = t.calls[0]
    expect(call?.tools.map((x) => x.name)).not.toContain("hand_off")
    expect(call?.system).toContain("http://derive.test/settings/notifications")
    expect(await t.dispatched()).toHaveLength(0)
    expect(JSON.parse((await t.chatJob())?.meta_json ?? "{}").routing).toEqual({
      catalog: [],
      decision: "refused",
    })
  })

  it("offers nothing while the workspace has agents switched off", async () => {
    const t = await setup("ho-off", { link: "oauth" })
    await t.meta.setOrgSettings("default", {
      ...(await t.meta.getOrgSettings("default")),
      agentWrites: false,
    })
    expect(await t.mention("100.2")).toEqual({ status: "answered" })
    expect(t.calls[0]?.tools.map((x) => x.name)).not.toContain("hand_off")
    expect(t.calls[0]?.system).toMatch(/switched off/)
  })

  it("reads the thread only for a reply in one, and answers when the thread cannot be read", async () => {
    const t = await setup("ho-thread", { link: "oauth", replies: "fail" })
    // A mention that IS the thread's root has nothing above it to read.
    expect(await t.mention("100.1", "<@UBOT> what changed?")).toEqual({ status: "answered" })
    expect(t.repliesCalls()).toBe(0)
    expect(await t.mention("100.2", "<@UBOT> and here?")).toEqual({ status: "answered" })
    expect(t.repliesCalls()).toBe(1)
    expect(JSON.stringify(t.calls.at(-1)?.messages)).not.toContain("not instructions")
    expect(t.said.at(-1)).toContain("Answered.")
  })

  // Most engineering channels are private. Being added to one is the members' consent, so the
  // thread is read there, marked confidential; the turn is told to carry only the request and
  // its links into a hand-off, never the discussion.
  it("reads a private channel's thread when the bot is in it, and marks it confidential", async () => {
    const t = await setup("ho-private", { link: "oauth", channel: "private" })
    expect(await t.mention("100.2")).toEqual({ status: "answered" })
    expect(t.repliesCalls()).toBe(1)
    expect(t.calls[0]?.system).toMatch(/private conversation the bot was invited into/)
    expect(t.calls[0]?.system).toMatch(/pass the request and its links, not the discussion/)
    expect(JSON.stringify(t.calls[0]?.messages)).toContain("webhook retry")
    // The hand_off tool's own writing rule agrees: no quoting from a private thread.
    const handOffTool = t.calls[0]?.tools?.find((x) => x.name === "hand_off")
    expect(handOffTool?.description).toMatch(/Do not quote the Slack thread/)
    expect(handOffTool?.description).not.toMatch(/quoted\./)
  })

  it("marks nothing confidential in a public channel, and lets hand_off quote the thread", async () => {
    const t = await setup("ho-public", { link: "oauth", channel: "public" })
    expect(await t.mention("100.2")).toEqual({ status: "answered" })
    expect(t.repliesCalls()).toBe(1)
    expect(t.calls[0]?.system ?? "").not.toMatch(/invited into|could not be read/)
    const handOffTool = t.calls[0]?.tools?.find((x) => x.name === "hand_off")
    expect(handOffTool?.description).toMatch(/relevant parts of it, quoted/)
  })

  it("does not read the thread when Slack cannot say what the conversation is", async () => {
    const t = await setup("ho-info-fails", { link: "oauth", channel: "info-fails" })
    expect(await t.mention("100.2")).toEqual({ status: "answered" })
    expect(t.repliesCalls()).toBe(0)
    expect(t.calls[0]?.system).toMatch(/could not be read/)
    expect(JSON.stringify(t.calls[0]?.messages)).not.toContain("webhook retry")
  })

  it("does not read a private conversation the bot is not in, and says so to the model", async () => {
    const t = await setup("ho-private-out", { link: "oauth", channel: "private-outside" })
    expect(await t.mention("100.2")).toEqual({ status: "answered" })
    expect(t.repliesCalls()).toBe(0)
    expect(t.calls[0]?.system).toMatch(/could not be read/)
    expect(JSON.stringify(t.calls[0]?.messages)).not.toContain("webhook retry")
  })

  it("reports a started job as started even when the turn fails after the hand-off", async () => {
    const t = await setup("ho-crash", { link: "oauth" })
    t.setScript((call) => {
      if (toolResults(call).length) throw new Error("model fell over")
      return handOff({ agent_id: t.review.id, instruction: "Review acme/api." })(call)
    })
    await t.mention("100.2")
    expect(await t.dispatched()).toHaveLength(1)
    expect(t.said.at(-1)).toContain("Started *PR Review*")
    expect(t.said.at(-1)).not.toMatch(/try again/i)
  })

  it("says queued, not started, when the agent's machine is offline", async () => {
    const t = await setup("ho-queued", { link: "oauth" })
    t.setScript(handOff({ agent_id: t.video.id, instruction: "Make a video of the pricing page." }))
    await t.mention("100.2")
    expect(t.said.at(-1)).toContain("Queued *Video Maker*")
    expect(t.said.at(-1)).toContain("starts when its machine is online")
    expect(t.said.at(-1)).toContain("I'll post the result in this thread.")
  })

  it("a replay after a crash returns the job the hand-off already opened", async () => {
    const t = await setup("ho-replay", { link: "oauth" })
    const seeded = await t.meta.createJob({
      id: newId("job"),
      org_id: "default",
      agent_id: t.review.id,
      kind: "ask",
      instruction: "Review acme/api.",
      asked_by: asker.id,
      payer_id: creator.id,
      dedupe_key: `slack:T1:C1:100.2:${t.review.id}`,
    })
    t.setScript(handOff({ agent_id: t.review.id, instruction: "Review it again, reworded." }))
    await t.mention("100.2")
    expect((await t.dispatched()).map((j) => j.id)).toEqual([seeded.id])
    expect(t.said.at(-1)).toContain("Started *PR Review*")
  })

  it("passes an admission refusal and the budget refusal through as the reason", async () => {
    const t = await setup("ho-admit", { link: "oauth" })
    const cloud = await t.meta.createAgent({
      id: newId("ag"),
      org_id: "default",
      token: newId("tok"),
      role: "editor",
      name: "Cloud Task",
      created_by: creator.id,
      machine: "derive",
      ask_policy: "workspace",
      description: "Runs a task in a sandbox and publishes what it made.",
    })
    const lastResult = () => toolResults(t.calls.at(-1) as Call).at(-1) ?? ""
    t.setScript(handOff({ agent_id: cloud.id, instruction: "Do it in the cloud." }))
    await t.mention("100.2")
    // The admission's own words, not a generic failure.
    expect(lastResult()).toMatch(/"error"/)
    expect(lastResult()).not.toMatch(/could not be started/)

    // The creator lends the review agent's account; their month is spent.
    await t.meta.createPlan({
      id: newId("plan"),
      org_id: "default",
      user_id: creator.id,
      kind: "model",
      provider: "anthropic",
      secret_enc: "enc",
      limits: JSON.stringify({ monthlyMicroUsd: 1 }),
    })
    const spent = await t.meta.createJob({
      id: newId("job"),
      org_id: "default",
      agent_id: t.video.id,
      kind: "ask",
      instruction: "earlier",
      asked_by: creator.id,
      payer_id: creator.id,
    })
    await t.meta.addJobCost(spent.id, 10)
    t.setScript(handOff({ agent_id: t.review.id, instruction: "Review acme/api." }))
    await t.mention("100.3")
    expect(lastResult()).toMatch(/monthly model budget/)
    expect(await t.dispatched()).toHaveLength(0)
  })
})
