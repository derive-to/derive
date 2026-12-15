import { execFile } from "node:child_process"
import { generateKeyPairSync } from "node:crypto"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { promisify } from "node:util"
import { jobOriginOf, newId } from "@derive/core"
import { sessionApi, sessionCommand } from "@derive-to/cli/sessions"
import { describe, expect, it, vi } from "vitest"
import {
  JobClient,
  jobDrainPass,
  loadJobRunnerConfig,
  runOneJob,
  serveJob,
} from "../../../packages/cli/src/job-runner.js"
import type { AppDeps } from "../src/context"
import { purgeUserDataAndSyncSeats } from "../src/lib/account"
import type { ModelTurn } from "../src/lib/agent-loop"
import { signCapabilityToken } from "../src/lib/capability-token"
import { decryptSecret, encryptSecret, sha256 } from "../src/lib/crypto"
import { ortamFromEnv } from "../src/lib/env"
import { jobPayer, resolveJobCredential } from "../src/lib/job-accounts"
import { advanceGraph, graphAware, graphPass } from "../src/lib/job-graph"
import {
  advanceMachineJob,
  advanceSandbox,
  machineDepsFrom,
  machinePass,
  machineWakeFor,
} from "../src/lib/job-machine"
import { HELD_FOR_BUDGET, jobTick, OWNER_LEFT } from "../src/lib/jobs"
import { catalogOf } from "../src/lib/model-catalog"
import { notifyJob } from "../src/lib/notify-job"
import { ortamPass } from "../src/lib/ortam"
import { as, bearer, dir, jsonAs, makeAuthedApp, publishAs, type TestUser } from "./helpers"
import { appWithGrant } from "./mcp-helpers"

// THE AGENT MODEL, through the surface people and runners use: an agent is created, asked,
// pulled, reported on, followed up, answered, scheduled, paused, and fenced.

const owner: TestUser = { id: "u_job_own", email: "jobown@derive.test", name: "Owner" }
const ed: TestUser = { id: "u_job_ed", email: "jobed@derive.test", name: "Ed" }
const outsider: TestUser = { id: "u_job_out", email: "jobout@derive.test", name: "Outsider" }

type App = ReturnType<typeof makeAuthedApp>["app"]

const setup = async (name: string, deps: Partial<AppDeps> = {}) => {
  const made = makeAuthedApp(name, [owner, ed, outsider], "editor", {
    deps: { encryptionKey: "test-encryption-key", ...deps },
  })
  const { app, meta } = made
  await app.request("/v1/me", { headers: as(owner.email) })
  await app.request("/v1/me", { headers: as(ed.email) })
  // The outsider signs in but holds no seat in this workspace.
  await app.request("/v1/me", { headers: as(outsider.email) })
  await meta.removeMembership("default", outsider.id).catch(() => {})
  return made
}

const createAgent = async (app: App, body: Record<string, unknown> = {}) => {
  const res = await app.request(
    "/v1/agents",
    jsonAs(as(owner.email), {
      name: `Analytics ${Math.random().toString(36).slice(2, 7)}`,
      role: "editor",
      ...body,
    }),
  )
  expect(res.status).toBe(201)
  return (await res.json()) as {
    id: string
    token: string
    runner_command: string | null
    machine: string
  }
}

const ask = (
  app: App,
  who: string,
  agentId: string,
  instruction: string,
  extra: Record<string, unknown> = {},
) => app.request("/v1/jobs", jsonAs(as(who), { agent_id: agentId, instruction, ...extra }))

const pull = async (app: App, agent: { id: string; token: string }) => {
  const res = await app.request(`/v1/agents/${agent.id}/pull`, jsonAs(bearer(agent.token), {}))
  expect(res.status).toBe(200)
  return (
    (await res.json()) as {
      jobs: Array<Record<string, unknown> & { id: string; started_at: string }>
    }
  ).jobs
}

const report = (app: App, token: string, jobId: string, body: Record<string, unknown>) =>
  app.request(`/v1/jobs/${jobId}/report`, jsonAs(bearer(token), body))

describe("jobs: ask, pull, report", () => {
  it("an agent on the owner's machine is created with the command that runs it", async () => {
    const { app } = await setup("jobs-create")
    const a = await createAgent(app)
    expect(a.machine).toBe("owner")
    expect(a.runner_command).toContain(`--agent ${a.id}`)
    expect(a.runner_command).toContain(a.token)
    // A commenter-grade seat cannot create one.
    const { app: app2 } = makeAuthedApp("jobs-create-c", [owner, ed], "commenter")
    await app2.request("/v1/me", { headers: as(owner.email) })
    await app2.request("/v1/me", { headers: as(ed.email) })
    expect((await app2.request("/v1/agents", jsonAs(as(ed.email), { name: "Nope" }))).status).toBe(
      403,
    )
  })

  it("a member asks; the runner pulls it with its transcript and instructions; the report settles it", async () => {
    const { app } = await setup("jobs-loop")
    const manifest = (await (
      await publishAs(
        app,
        "<h1>Analytics</h1><p>Answer data questions.</p>",
        { title: "Analytics" },
        as(owner.email),
      )
    ).json()) as { short_id: string }
    const a = await createAgent(app, { instructions_short_id: manifest.short_id })
    const asked = await ask(app, ed.email, a.id, "How many active orgs had sessions yesterday?")
    expect(asked.status).toBe(201)
    const job = (await asked.json()) as {
      id: string
      status: string
      messages: { body_md: string }[]
    }
    expect(job.status).toBe("queued")
    expect(job.messages.map((m) => m.body_md)).toEqual([
      "How many active orgs had sessions yesterday?",
    ])

    const [pulled] = await pull(app, a)
    if (!pulled) throw new Error("nothing pulled")
    expect(pulled.id).toBe(job.id)
    expect(pulled.status).toBe("running")
    expect((pulled.instructions as { body_md: string }).body_md).toContain("Answer data questions.")
    expect(await pull(app, a)).toEqual([]) // claimed once

    // A settle naming the wrong claim lands nowhere.
    expect(
      (
        await report(app, a.token, job.id, {
          started_at: "1999-01-01T00:00:00.000Z",
          status: "succeeded",
        })
      ).status,
    ).toBe(409)
    const ok = await report(app, a.token, job.id, {
      started_at: pulled.started_at,
      status: "succeeded",
      body_md: "## **357 orgs** had sessions.\n\nThat is 12 more than the day before.",
      cost_micro_usd: 1200,
      result: { effects: [{ kind: "page", label: "Active orgs", ref: manifest.short_id }] },
    })
    expect(ok.status).toBe(200)
    const detail = (await (
      await app.request(`/v1/jobs/${job.id}`, { headers: as(owner.email) })
    ).json()) as {
      status: string
      cost_micro_usd: number
      result: { effects: unknown[]; summary?: string }
      messages: { author_kind: string; body_md: string }[]
    }
    expect(detail.status).toBe("succeeded")
    expect(detail.cost_micro_usd).toBe(1200)
    expect(detail.result.effects).toHaveLength(1)
    // The row's one line is the report's first sentence, marks dropped, unless the runner
    // sends its own.
    expect(detail.result.summary).toBe("357 orgs had sessions.")
    expect(detail.messages.map((m) => m.author_kind)).toEqual(["asker", "agent"])

    const again = await ask(app, ed.email, a.id, "And the week before?")
    const [second] = await pull(app, a)
    await report(app, a.token, ((await again.json()) as { id: string }).id, {
      started_at: second?.started_at ?? null,
      status: "succeeded",
      body_md: "Long report follows.\n\n…",
      result: { summary: "Nothing due, 93 completed games." },
    })
    const list = (await (
      await app.request(`/v1/jobs?agent=${a.id}`, { headers: as(owner.email) })
    ).json()) as { jobs: { result: { summary?: string } }[] }
    expect(list.jobs.map((j) => j.result.summary)).toEqual([
      "Nothing due, 93 completed games.",
      "357 orgs had sessions.",
    ])
  })

  it("only the configured owner launches on Ortam, once even if the launch reply is lost", async () => {
    const calls: string[] = []
    const config = {
      workspaceId: "default",
      creatorId: owner.id,
      endpoint: "https://machines.test",
      token: "host-only",
      tools: `tools@${"a".repeat(32)}`,
    }
    let jobToken = ""
    let jobId = ""
    const runtimeFetch: typeof fetch = async (url, init) => {
      const op = String(url).slice(config.endpoint.length)
      calls.push(op)
      expect(init?.redirect).toBe("manual")
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer host-only")
      const body = JSON.parse(String(init?.body))
      expect(JSON.stringify(body)).not.toContain(config.token)
      if (op === "/save") {
        expect(body).toMatchObject({
          computer: config.tools,
          request: sha256(JSON.stringify(["https://derive.test", "default", owner.id])),
        })
        return Response.json({ computer: `${body.name}@${"b".repeat(32)}` })
      }
      if (op === "/up") return Response.json({ computer: body.computer })
      if (op !== "/exec") throw Error("unexpected operation")
      expect(body.argv).toContain("https://derive.test")
      expect(JSON.stringify(body.argv)).not.toContain("dkjob_")
      jobId = body.argv.at(-2)
      jobToken = body.stdin.trim()
      if (calls.length > 5) return Response.json({ code: 75, stdout: "", stderr: "" })
      if (calls.length > 3) return Response.json({ error: "busy" }, { status: 503 })
      throw Error("lost reply")
    }
    const { app, meta } = await setup("direct", {
      baseUrl: "https://derive.test",
      ortam: config,
      runtimeFetch,
    })
    const human = as(owner.email)
    const host = async (email: string) =>
      (await app.request("/v1/ortam/host", { headers: as(email) })).json()
    expect(await host(owner.email)).toEqual({ workspace_id: "default", host: null, managed: true })
    expect(await host(ed.email)).toEqual({ workspace_id: "default", host: null })
    const { code, token } = (await (
      await app.request("/v1/ortam/connect", jsonAs({}, { name: "old" }))
    ).json()) as { code: string; token: string }
    expect(
      (await app.request("/v1/ortam/host", jsonAs(human, { workspace_id: "default", code })))
        .status,
    ).toBe(409)
    await meta.approveOrtamHost(sha256(code), "default", owner.id, new Date().toISOString())
    expect((await app.request("/v1/ortam/agents", { headers: bearer(token) })).status).toBe(403)
    const account = await meta.createAccount({
      id: newId("acct"),
      org_id: "default",
      user_id: owner.id,
      provider: "claude",
      kind: "api_key",
      secret_enc: encryptSecret("fake", "test-encryption-key"),
    })
    const agent = await createAgent(app, { ortam_host: true, account_id: account.id })
    expect(agent).toMatchObject({ ortam_managed: true })
    const ordinary = await createAgent(app)
    await ask(app, owner.email, ordinary.id, "local")
    expect(calls).toEqual([])
    const asked = await ask(app, owner.email, agent.id, "work")
    expect(asked.status).toBe(201)
    expect(await asked.json()).toMatchObject({ waiting_for: null })
    expect(calls).toEqual(["/save", "/up", "/exec"])
    expect(jobToken).toMatch(/^dkjob_/)
    const job = await meta.getJob(jobId)
    expect(job?.status).toBe("running")
    expect((await meta.getAgent(agent.id))?.computer).toBe(`derive-${agent.id}@${"b".repeat(32)}`)
    await Promise.all([
      ask(app, owner.email, agent.id, "next"),
      ask(app, owner.email, agent.id, "last"),
    ])
    expect(calls).toHaveLength(3)
    const first = jobId
    const finished = await report(app, jobToken, first, {
      started_at: job?.started_at,
      status: "succeeded",
    })
    expect(finished.status).toBe(200)
    expect((await meta.getJob(first))?.status).toBe("succeeded")
    expect(calls).toEqual(["/save", "/up", "/exec", "/up", "/exec"])
    expect(jobId).not.toBe(job?.id)
    expect((await meta.getJob(jobId))?.status).toBe("failed")
    await ortamPass(
      { meta, ortam: config, cloud: { secret: "test-encryption-key" } },
      "https://derive.test",
      runtimeFetch,
    )
    expect(calls.slice(5)).toEqual(["/up", "/exec"])
    expect((await meta.getJob(jobId))?.status).toBe("failed")
  })

  it("reconciles an interrupted copy on the tick and refuses to run on a different computer", async () => {
    const server = "https://derive.test"
    const raw = {
      endpoint: "https://machines.test",
      token: "d".repeat(64),
      tools: `tools@${"a".repeat(32)}`,
      creatorId: owner.id,
      workspaceId: "default",
    }
    for (const endpoint of [
      "http://machines.test",
      "https://user@machines.test",
      "https://machines.test/exec",
      "not a URL",
    ])
      expect(() => ortamFromEnv(JSON.stringify({ ...raw, endpoint }), server)).toThrow(
        "Check DERIVE_ORTAM",
      )
    expect(() => ortamFromEnv(JSON.stringify(raw), `${server} `)).toThrow("Check DERIVE_ORTAM")
    const host = ortamFromEnv(JSON.stringify(raw), server)
    const saves: string[] = []
    const calls: string[] = []
    const runtimeFetch: typeof fetch = async (url, init) => {
      const op = new URL(String(url)).pathname
      calls.push(op)
      if (op === "/save") {
        saves.push(String(init?.body))
        if (saves.length === 1) throw Error("reply lost")
        if (saves.length === 2)
          await meta.setMembership({
            id: "owner",
            org_id: "default",
            user_id: owner.id,
            role: "viewer",
          })
        return Response.json({ computer: `${JSON.parse(saves[0] ?? "").name}@${"b".repeat(32)}` })
      }
      return Response.json({ computer: `replacement@${"c".repeat(32)}` })
    }
    const { app, meta, ctx } = await setup("ortam-tick", {
      baseUrl: server,
      ortam: host,
      runtimeFetch,
      attendedTurnBudgetMs: 22000,
    })
    const tick = () =>
      ortamPass(
        { meta, ortam: host, cloud: { secret: "test-encryption-key" } },
        server,
        runtimeFetch,
      )
    const account = await meta.createAccount({
      id: newId("acct"),
      org_id: "default",
      user_id: owner.id,
      provider: "claude",
      kind: "api_key",
      secret_enc: encryptSecret("fake", "test-encryption-key"),
    })
    const { id } = await createAgent(app, { ortam_host: true, account_id: account.id })
    await tick()
    expect(calls).toEqual([])
    expect((await ask(app, owner.email, id, "test")).status).toBe(201)
    expect((await meta.getAgent(id))?.computer).toBeNull()
    const [queued] = await meta.listJobs({ orgId: "default", agentId: id })
    if (!queued) throw Error("missing queued job")
    expect(await machineWakeFor(ctx, queued, "mention")).toBeNull()
    expect(await machineWakeFor(ctx, { ...queued, status: "cancelled" }, "request")).toBeNull()
    await tick()
    expect((await meta.getAgent(id))?.computer).toBeNull()
    await meta.setMembership({ id: "owner", org_id: "default", user_id: owner.id, role: "owner" })
    await Promise.all([tick(), tick()])
    expect(new Set(saves).size).toBe(1)
    expect(saves.length).toBeGreaterThan(1)
    expect(calls.filter((op) => op !== "/save")).toEqual(["/up"])
    const jobs = await meta.listJobs({ orgId: "default", agentId: id })
    expect(jobs.map((j) => j.status)).toEqual(["failed"])
  })

  it("only the creator's authorized Ortam host can enroll and run opted-in agents", async () => {
    const name = "jobs-ortam-host"
    const { app, token, meta, teammate } = appWithGrant(dir, name, "derive:read derive:publish", {
      encryptionKey: "test-encryption-key",
      defaultOrgId: "default",
    })
    const other = teammate("u_ed", "host_ed", "derive:publish")
    const reader = teammate("u_o", "host_read", "derive:read")
    const human = as("owner@x.test")
    const login = (value: string) => ({ ...bearer(value), "x-derive-workspace": "default" })
    const start = async () => {
      const res = await app.request("/v1/ortam/connect", jsonAs({}, { name: "test-server" }))
      expect(res.status).toBe(201)
      return (await res.json()) as { token: string; code: string }
    }
    const approve = (
      code: string,
      headers: Record<string, string> = human,
      workspace_id = "default",
    ) => app.request("/v1/ortam/host", jsonAs(headers, { code, workspace_id }))
    const status = async () => (await app.request("/v1/ortam/host", { headers: human })).json()
    const disconnect = (id: string) =>
      app.request(`/v1/ortam/host/${id}`, { headers: human, method: "DELETE" })
    const request = await start()
    const host = bearer(request.token)
    const pairing = () => app.request("/v1/ortam/connect", { headers: host })
    expect(await (await pairing()).json()).toEqual({ state: "pending" })
    expect((await app.request("/v1/ortam/agents", { headers: host })).status).toBe(403)
    expect(await status()).toEqual({ workspace_id: "default", host: null })
    expect((await approve(request.code, login(token))).ok).toBe(false)
    expect((await approve(request.code, human, "other")).ok).toBe(false)
    const approvals = await Promise.all([approve(request.code), approve(request.code)])
    expect(approvals.map((r) => r.status).sort()).toEqual([200, 409])
    const linked = (await status()) as { host: { id: string } }
    expect(linked).toEqual({
      workspace_id: "default",
      host: { id: expect.any(String), name: "test-server", seen_at: null },
    })
    expect(await (await pairing()).json()).toMatchObject({
      state: "connected",
      id: linked.host.id,
      workspace_id: "default",
      creator_id: "u_o",
    })
    expect((await approve((await start()).code)).status).toBe(409)
    expect((await app.request("/v1/agents", { headers: host })).ok).toBe(false)
    const account = await meta.createAccount({
      id: newId("acct"),
      org_id: "default",
      user_id: "u_o",
      provider: "claude",
      kind: "api_key",
      secret_enc: encryptSecret("test-model", "test-encryption-key"),
    })
    const input = { name, machine: "owner", ortam_host: true, account_id: account.id }
    const create = (body: object) => app.request("/v1/agents", jsonAs(human, body))
    expect((await create({ ...input, account_id: null })).status).toBe(400)
    expect((await create({ ...input, account_id: "missing" })).status).toBe(400)
    expect((await create({ ...input, provider: "codex" })).status).toBe(400)
    expect((await create({ ...input, machine: "derive" })).status).toBe(400)
    expect((await app.request("/v1/agents", jsonAs(login(token), input))).status).toBe(403)
    expect((await app.request("/v1/agents", jsonAs(host, input))).ok).toBe(false)
    const ordinary = (await (await create({ name: "Ordinary" })).json()) as {
      id: string
      token: string
    }
    const created = await create(input)
    expect(created.status).toBe(201)
    const agent = (await created.json()) as { id: string }
    expect(agent).toMatchObject({
      ortam_host: true,
      ask_policy: "invited",
      computer: null,
      token: "",
      runner_command: null,
    })
    const path = `/v1/agents/${agent.id}`
    expect((await app.request(path, jsonAs(human, { machine: "derive" }, "PATCH"))).status).toBe(
      409,
    )
    expect((await app.request(`${path}/rotate`, jsonAs(human, {}))).status).toBe(409)
    expect((await app.request(path, jsonAs(human, { account_id: null }, "PATCH"))).status).toBe(400)
    expect((await app.request(path, jsonAs(human, { provider: "codex" }, "PATCH"))).status).toBe(
      400,
    )
    const enrolled = await meta.getAgent(agent.id)
    if (!enrolled) throw new Error("Missing host agent")
    const resolve = (account_id: string | null) =>
      resolveJobCredential(
        meta,
        "test-encryption-key",
        { ...enrolled, account_id },
        { asked_by: "u_o" },
        "claude-code",
      )
    expect(await resolve(account.id)).toMatchObject({ account_id: account.id })
    expect((await resolve(null)).credential).toBeNull()
    await meta.updateAccount(account.id, "default", { user_id: "u_ed" })
    expect((await resolve(account.id)).credential).toBeNull()
    expect(await jobPayer(meta, enrolled, "u_o")).not.toBe("u_ed")
    await meta.updateAccount(account.id, "default", { user_id: "u_o" })
    const askAsEditor = (agent_id: string) =>
      app.request("/v1/jobs", jsonAs(login(other), { agent_id, instruction: "from editor" }))
    expect((await askAsEditor(ordinary.id)).status).toBe(201)
    expect((await askAsEditor(agent.id)).status).toBe(404)
    const roster = (headers: Record<string, string>) => app.request("/v1/ortam/agents", { headers })
    const pin = (digit: string) => `derive-${agent.id}@${digit.repeat(32)}`
    const pullPath = `/v1/ortam/agents/${agent.id}/pull`
    expect(
      (await app.request(`${path}/pull`, jsonAs(login(token), { computer: pin("a") }))).ok,
    ).toBe(false)
    const claim = (headers: Record<string, string>, computer?: string) =>
      app.request(pullPath, jsonAs(headers, { computer, limit: 1 }))
    for (const headers of [
      human,
      bearer(token),
      login(token),
      login(reader),
      login(ordinary.token),
      { ...host, "x-derive-workspace": "other" },
    ]) {
      expect((await roster(headers)).status).toBe(403)
      expect((await claim(headers, pin("a"))).ok).toBe(false)
    }
    expect((await roster(login(other))).status).toBe(403)
    expect((await claim(login(other), pin("a"))).status).toBe(403)
    expect((await claim(host)).status).toBe(409)
    expect((await claim(host, `derive-${agent.id}`)).status).toBe(400)
    expect(
      (await app.request(pullPath, jsonAs(host, { computer: pin("a"), limit: 2 }))).status,
    ).toBe(400)
    expect((await claim(host, `derive-${ordinary.id}@${"a".repeat(32)}`)).status).toBe(409)
    expect(
      (
        await app.request(
          `/v1/ortam/agents/${ordinary.id}/pull`,
          jsonAs(host, { computer: pin("a") }),
        )
      ).status,
    ).toBe(403)
    expect(await (await roster(host)).json()).toEqual({
      agents: [{ id: agent.id, computer: null }],
    })
    expect((await ask(app, "owner@x.test", agent.id, "first")).status).toBe(201)
    const responses = await Promise.all([claim(host, pin("a")), claim(host, pin("b"))])
    expect(responses.map((r) => r.status).sort()).toEqual([200, 409])
    const winner = responses.find((r) => r.ok)
    if (!winner) throw new Error("no assignment")
    const { jobs } = (await winner.json()) as {
      jobs: { id: string; started_at: string; job_token: string }[]
    }
    const job = jobs[0]
    if (!job) throw new Error("no job")
    const computer = pin(responses[0]?.ok ? "a" : "b")
    expect(await (await roster(host)).json()).toEqual({ agents: [] })
    expect(await (await claim(host, computer)).json()).toEqual({ jobs: [] })
    const progress = { started_at: job.started_at, status: "progress" }
    expect((await app.request(`/v1/jobs/${job.id}/report`, jsonAs(host, progress))).ok).toBe(false)
    expect((await report(app, job.job_token, job.id, progress)).status).toBe(200)
    expect(
      (await report(app, job.job_token, job.id, { ...progress, status: "succeeded" })).status,
    ).toBe(200)
    const receipt = () => app.request(`/v1/ortam/jobs/${job.id}`, { headers: host })
    expect((await app.request(`/v1/jobs/${job.id}`, { headers: host })).ok).toBe(false)
    expect(await (await receipt()).json()).toEqual({
      status: "succeeded",
      started_at: job.started_at,
      agent_id: agent.id,
      id: job.id,
    })
    expect(await status()).toMatchObject({ host: { seen_at: expect.any(String) } })
    expect(await (await roster(host)).json()).toEqual({ agents: [] })
    expect((await ask(app, "owner@x.test", agent.id, "next")).status).toBe(201)
    expect(await (await roster(host)).json()).toEqual({ agents: [{ id: agent.id, computer }] })
    const seat = await meta.getMembership("default", "u_o")
    if (!seat) throw new Error("no seat")
    await meta.setMembership({ ...seat, role: "viewer" })
    expect((await roster(host)).status).toBe(403)
    expect((await claim(host, computer)).status).toBe(403)
    await meta.setMembership(seat)
    expect((await roster(host)).status).toBe(200)
    expect((await disconnect(linked.host.id)).ok).toBe(true)
    expect((await roster(host)).status).toBe(403)
    expect((await claim(host, computer)).status).toBe(403)
    expect((await receipt()).status).toBe(403)
    expect((await pairing()).status).toBe(403)
    expect((await approve(request.code)).ok).toBe(false)
    const fresh = await start()
    expect((await approve(fresh.code)).ok).toBe(true)
    expect((await disconnect(linked.host.id)).ok).toBe(false)
    expect((await roster(bearer(fresh.token))).status).toBe(200)
    await meta.removeMembership("default", "u_o")
    expect((await roster(bearer(fresh.token))).status).toBe(403)
    expect((await claim(bearer(fresh.token), computer)).status).toBe(403)
  })

  it("keeps an idle Ortam agent online and wakes it once per schedule window without a deployment tick", async () => {
    const { app, meta } = await setup("jobs-ortam-schedule")
    const human = as(owner.email)
    const pairing = await app.request("/v1/ortam/connect", jsonAs({}, { name: "test-server" }))
    const { token, code } = (await pairing.json()) as { token: string; code: string }
    const approval = await app.request(
      "/v1/ortam/host",
      jsonAs(human, { code, workspace_id: "default" }),
    )
    expect(approval.status).toBe(200)
    const headers = bearer(token)
    const roster = async () => (await app.request("/v1/ortam/agents", { headers })).json()
    const account = await meta.createAccount({
      id: newId("acct"),
      org_id: "default",
      user_id: owner.id,
      provider: "claude",
      kind: "api_key",
      secret_enc: encryptSecret("test-model", "test-encryption-key"),
    })
    vi.useFakeTimers({ toFake: ["Date"] })
    try {
      vi.setSystemTime(new Date("2026-10-01T08:30:00Z"))
      const { id } = await createAgent(app, {
        ortam_host: true,
        account_id: account.id,
        schedule: { cron: "0 9 * * *", tz: "UTC", instruction: "Morning report" },
      })
      const computer = `derive-${id}@${"a".repeat(32)}`
      const claim = () => app.request(`/v1/ortam/agents/${id}/pull`, jsonAs(headers, { computer }))
      expect(await roster()).toEqual({ agents: [{ id, computer: null }] })
      expect(await (await claim()).json()).toEqual({ jobs: [] })
      vi.setSystemTime(new Date("2026-10-01T08:59:00Z"))
      expect(await roster()).toEqual({ agents: [] })
      const detail = await app.request(`/v1/agents/${id}`, { headers: human })
      expect(await detail.json()).toMatchObject({ seen_at: new Date().toISOString() })
      vi.setSystemTime(new Date("2026-10-01T09:00:00Z"))
      expect(await roster()).toEqual({ agents: [{ id, computer }] })
      expect(await meta.listJobs({ orgId: "default", agentId: id })).toEqual([])
      const { jobs } = (await (await claim()).json()) as {
        jobs: { id: string; started_at: string; job_token: string }[]
      }
      const job = jobs[0]
      if (!job) throw new Error("Missing scheduled job")
      expect(await meta.getJob(job.id)).toMatchObject({
        kind: "scheduled",
        instruction: "Morning report",
      })
      const result = await report(app, job.job_token, job.id, {
        started_at: job.started_at,
        status: "succeeded",
      })
      expect(result.status).toBe(200)
      expect(await roster()).toEqual({ agents: [] })
      vi.setSystemTime(new Date("2026-10-02T09:00:00Z"))
      expect(await roster()).toEqual({ agents: [{ id, computer }] })
    } finally {
      vi.useRealTimers()
    }
  })

  it("pins the first owner computer and hands it only a single live claim", async () => {
    const { app, meta } = await setup("jobs-computer")
    const agent = await createAgent(app, { max_concurrency: 2, role: "viewer" })
    const key = bearer(agent.token)
    const endpoint = `/v1/agents/${agent.id}/pull`
    const claim = (computer?: string, limit = 1) =>
      app.request(endpoint, jsonAs(key, { computer, limit }))
    const computer = `build-1@${"a".repeat(32)}`
    const other = `build-1@${"b".repeat(32)}`
    const first = (await (await ask(app, ed.email, agent.id, "first")).json()) as { id: string }
    const second = (await (await ask(app, ed.email, agent.id, "next")).json()) as { id: string }
    expect((await claim("unpinned")).status).toBe(400)
    expect((await claim(computer, 2)).status).toBe(400)
    const response = await claim(computer)
    expect(response.status).toBe(200)
    expect(response.headers.get("cache-control")).toBe("no-store")
    const body = (await response.json()) as {
      jobs: { id: string; started_at: string; job_token: string }[]
    }
    expect(body).toEqual({
      jobs: [
        {
          id: first.id,
          started_at: expect.any(String),
          job_token: expect.stringMatching(/^dkjob_/),
        },
      ],
    })
    const [job] = body.jobs
    if (!job) throw new Error("no job claimed")
    const scoped = bearer(job.job_token)
    const work = () =>
      app.request(`/v1/jobs/${job.id}/work?protocol_version=1`, { headers: scoped })
    expect(await (await work()).json()).toMatchObject({
      job: { id: first.id, instruction: "first" },
    })
    expect((await app.request(endpoint, jsonAs(scoped, { computer }))).ok).toBe(false)
    expect((await app.request(`/v1/jobs/${second.id}`, { headers: scoped })).ok).toBe(false)
    expect((await app.request("/v1/agent/inbox", { headers: scoped })).ok).toBe(false)
    expect(await (await claim(computer)).json()).toEqual({ jobs: [] })
    expect((await claim(other)).status).toBe(409)
    expect((await claim()).status).toBe(409)
    expect((await meta.getJob(second.id))?.status).toBe("queued")
    expect(await (await app.request("/v1/agent/inbox", { headers: key })).json()).toMatchObject({
      agent: { computer },
    })
    expect(
      await (await app.request(`/v1/agents/${agent.id}`, { headers: as(owner.email) })).json(),
    ).toMatchObject({ computer })
    const started_at = job.started_at
    expect(
      (await report(app, agent.token, job.id, { started_at, status: "progress" })).status,
    ).toBe(200)
    expect(
      (await report(app, job.job_token, job.id, { started_at, status: "succeeded" })).status,
    ).toBe(200)
    expect((await work()).status).toBe(401)
    const detail = await app.request(`/v1/jobs/${job.id}`, { headers: key })
    expect(await detail.json()).toMatchObject({
      id: first.id,
      agent_id: agent.id,
      started_at,
      status: "succeeded",
    })
    expect(await (await claim(computer)).json()).toMatchObject({ jobs: [{ id: second.id }] })
    await jobTick({ meta }, new Date(Date.now() + 2 * 60 * 60_000))
    expect(await meta.getJob(second.id)).toMatchObject({ status: "lost", attempt: 0 })
    expect(await (await claim(computer)).json()).toEqual({ jobs: [] })
  })

  it("enrolls exactly one computer and refuses enrollment during ordinary work", async () => {
    const { app } = await setup("jobs-computer-race")
    const agent = await createAgent(app)
    const enroll = (name: string) =>
      app.request(
        `/v1/agents/${agent.id}/pull`,
        jsonAs(bearer(agent.token), { computer: `${name}@${"a".repeat(32)}` }),
      )
    await ask(app, ed.email, agent.id, "held")
    const [held] = await pull(app, agent)
    if (!held) throw new Error("no job pulled")
    expect((await enroll("runner")).status).toBe(409)
    await report(app, agent.token, held.id, { started_at: held.started_at, status: "succeeded" })
    const attempts = await Promise.all([enroll("runner"), enroll("other")])
    expect(attempts.map((r) => r.status).sort()).toEqual([200, 409])
    const switched = await app.request(`/v1/agents/${agent.id}`, {
      ...jsonAs(as(owner.email), { machine: "derive" }),
      method: "PATCH",
    })
    expect(switched.status).toBe(409)
  })

  it("allows only the registered owner runner to enroll a computer", async () => {
    const { app, meta } = await setup("jobs-computer-owner")
    const agent = await createAgent(app)
    const other = await createAgent(app)
    const enroll = (token: string) =>
      app.request(
        `/v1/agents/${agent.id}/pull`,
        jsonAs(bearer(token), { computer: `mac@${"a".repeat(32)}` }),
      )
    expect((await enroll(other.token)).status).toBe(403)
    await meta.updateAgent(agent.id, "default", { machine: "derive" })
    expect((await enroll(agent.token)).status).toBe(403)
    expect((await meta.getAgent(agent.id))?.computer).toBeNull()
  })

  it("does not bind or claim when computer dispatch cannot sign the job token", async () => {
    const { app, meta } = await setup("jobs-computer-key", { encryptionKey: undefined })
    const agent = await createAgent(app)
    await ask(app, ed.email, agent.id, "awaiting signer")
    const res = await app.request(
      `/v1/agents/${agent.id}/pull`,
      jsonAs(bearer(agent.token), { computer: `runner@${"a".repeat(32)}` }),
    )
    expect(res.status).toBe(503)
    expect((await meta.getAgent(agent.id))?.computer).toBeNull()
    expect(await pull(app, agent)).toMatchObject([{ instruction: "awaiting signer" }])
  })

  it("an ask says which machine it waits for while that runner is off", async () => {
    const { app, meta } = await setup("jobs-waiting")
    const a = await createAgent(app)
    // Never connected: the ask is accepted, and says so.
    const first = (await (await ask(app, ed.email, a.id, "Count the orgs")).json()) as {
      status: string
      waiting_for: { machine: string; owner: string | null; seen_at: string | null } | null
    }
    expect(first.status).toBe("queued")
    expect(first.waiting_for).toEqual({ machine: "owner", owner: owner.id, seen_at: null })
    // The runner polls: the next ask will be picked up, so it waits for nobody.
    await pull(app, a)
    const second = (await (await ask(app, ed.email, a.id, "Count them again")).json()) as {
      waiting_for: unknown
    }
    expect(second.waiting_for).toBeNull()
    // A check-in three minutes old is a runner that has stopped polling.
    const stale = new Date(Date.now() - 3 * 60_000).toISOString()
    await meta.touchAgentSeen(a.id, stale)
    const third = (await (await ask(app, ed.email, a.id, "And once more")).json()) as {
      waiting_for: { seen_at: string | null } | null
    }
    expect(third.waiting_for).toEqual({ machine: "owner", owner: owner.id, seen_at: stale })
  })

  it("a follow-up reopens a settled job with its transcript; the runner sees both turns", async () => {
    const { app } = await setup("jobs-followup")
    const a = await createAgent(app)
    const job = (await (await ask(app, ed.email, a.id, "first question")).json()) as { id: string }
    const [p1] = await pull(app, a)
    await report(app, a.token, job.id, {
      started_at: p1?.started_at ?? null,
      status: "succeeded",
      body_md: "first answer",
    })
    const again = await app.request(
      `/v1/jobs/${job.id}/messages`,
      jsonAs(as(ed.email), { body_md: "and yesterday?" }),
    )
    expect(((await again.json()) as { status: string }).status).toBe("queued")
    const [p2] = await pull(app, a)
    expect(p2?.id).toBe(job.id)
    expect((p2?.messages as { body_md: string }[]).map((m) => m.body_md)).toEqual([
      "first question",
      "first answer",
      "and yesterday?",
    ])
  })

  it("needs_you waits on a person; the answer must be an authored option and reopens the job", async () => {
    const { app } = await setup("jobs-needs")
    const a = await createAgent(app)
    const job = (await (await ask(app, ed.email, a.id, "send the September update")).json()) as {
      id: string
    }
    const [p] = await pull(app, a)
    await report(app, a.token, job.id, {
      started_at: p?.started_at ?? null,
      status: "needs_you",
      needs: { kind: "effect", question: "Send to 14 customers?", options: ["Send", "Skip"] },
    })
    const waiting = (await (
      await app.request(`/v1/jobs/${job.id}`, { headers: as(ed.email) })
    ).json()) as {
      status: string
      needs: { options: string[] }
    }
    expect(waiting.status).toBe("needs_you")
    expect(waiting.needs.options).toEqual(["Send", "Skip"])
    expect(
      (await app.request(`/v1/jobs/${job.id}/answer`, jsonAs(as(ed.email), { option: "Maybe" })))
        .status,
    ).toBe(400)
    const answered = await app.request(
      `/v1/jobs/${job.id}/answer`,
      jsonAs(as(ed.email), { option: "Send" }),
    )
    expect(((await answered.json()) as { status: string }).status).toBe("queued")
    const [again] = await pull(app, a)
    expect((again?.messages as { body_md: string }[]).at(-1)?.body_md).toContain("Decision: Send")
  })

  it("a retryable failure requeues within the attempt cap; a plain failure settles and can be retried", async () => {
    const { app } = await setup("jobs-retry")
    const a = await createAgent(app)
    const job = (await (await ask(app, ed.email, a.id, "flaky")).json()) as { id: string }
    const [p1] = await pull(app, a)
    await report(app, a.token, job.id, {
      started_at: p1?.started_at ?? null,
      status: "failed",
      retryable: true,
      cost_micro_usd: 100,
    })
    const [p2] = await pull(app, a)
    expect(p2?.attempt).toBe(1)
    await report(app, a.token, job.id, {
      started_at: p2?.started_at ?? null,
      status: "failed",
      cost_micro_usd: 100,
    })
    const failed = (await (
      await app.request(`/v1/jobs/${job.id}`, { headers: as(ed.email) })
    ).json()) as {
      status: string
      cost_micro_usd: number
    }
    expect(failed.status).toBe("failed")
    expect(failed.cost_micro_usd).toBe(200) // cost accumulates across attempts
    expect(
      (
        (await (
          await app.request(`/v1/jobs/${job.id}/retry`, jsonAs(as(ed.email), {}))
        ).json()) as { status: string }
      ).status,
    ).toBe("queued")
  })

  it("a dedupe key returns the open job instead of opening a second one", async () => {
    const { app } = await setup("jobs-dedupe")
    const a = await createAgent(app)
    const first = await ask(app, ed.email, a.id, "refresh MRR", { dedupe_key: "mrr" })
    const second = await ask(app, ed.email, a.id, "refresh MRR", { dedupe_key: "mrr" })
    expect(first.status).toBe(201)
    expect(second.status).toBe(200)
    expect(((await first.json()) as { id: string }).id).toBe(
      ((await second.json()) as { id: string }).id,
    )
  })
})

describe("jobs: who may ask, see, and run", () => {
  it("an invited-only agent refuses a member who is not its creator; a non-member sees nothing", async () => {
    const { app } = await setup("jobs-access")
    const a = await createAgent(app, { ask_policy: "invited" })
    expect((await ask(app, ed.email, a.id, "hi")).status).toBe(404)
    const mine = (await (await ask(app, owner.email, a.id, "hi")).json()) as { id: string }
    expect((await app.request(`/v1/jobs/${mine.id}`, { headers: as(outsider.email) })).status).toBe(
      404,
    )
    expect((await app.request(`/v1/agents/${a.id}`, { headers: as(outsider.email) })).status).toBe(
      404,
    )
    const detail = (await (
      await app.request(`/v1/agents/${a.id}`, { headers: as(ed.email) })
    ).json()) as {
      can_ask: boolean
      can_manage: boolean
    }
    expect(detail).toMatchObject({ can_ask: false, can_manage: false })
    // Sharing it with Ed as an editor lets him ask, and nothing more; as an owner he also
    // manages it and who it is shared with. Its creator always owns it.
    const share = (who: string, body: Record<string, unknown>) =>
      app.request(`/v1/agents/${a.id}/members`, { ...jsonAs(as(who), body), method: "PUT" })
    const rename = (who: string) =>
      app.request(`/v1/agents/${a.id}`, {
        ...jsonAs(as(who), { description: "Shared" }),
        method: "PATCH",
      })
    expect((await share(owner.email, { user: outsider.email, role: "editor" })).status).toBe(404)
    expect((await share(owner.email, { user: owner.email, role: "editor" })).status).toBe(409)
    expect((await share(owner.email, { user: ed.email, role: "editor" })).status).toBe(200)
    expect((await ask(app, ed.email, a.id, "hi")).status).toBe(201)
    expect((await rename(ed.email)).status).toBe(404)
    expect((await share(ed.email, { user: ed.email, role: "owner" })).status).toBe(404)
    const shared = await share(owner.email, { user: ed.email, role: "owner" })
    expect(((await shared.json()) as { members: unknown[] }).members).toEqual([
      expect.objectContaining({ user_id: owner.id, role: "owner" }),
      expect.objectContaining({ user_id: ed.id, role: "owner" }),
    ])
    expect((await rename(ed.email)).status).toBe(200)
    const unshare = await app.request(`/v1/agents/${a.id}/members/${ed.id}`, {
      method: "DELETE",
      headers: as(owner.email),
    })
    expect(unshare.status).toBe(200)
    expect((await ask(app, ed.email, a.id, "again")).status).toBe(404)
  })

  it("a retired work token (dkrun_, dksess_, dkwfr_) resolves to nobody, even when well signed", async () => {
    const { app } = await setup("jobs-retired-tokens")
    const a = await createAgent(app)
    const job = (await (await ask(app, ed.email, a.id, "for a")).json()) as { id: string }
    const exp = Date.now() + 10 * 60_000
    for (const [prefix, domain] of [
      ["dkrun_", "derive-run-token:"],
      ["dksess_", "derive-session-token:"],
      ["dkwfr_", "derive-workflow-token:"],
    ]) {
      // Signed exactly as the retired lanes minted them, with the deployment's own key.
      const token = `${prefix}${await signCapabilityToken(domain ?? "", "test-encryption-key", [job.id, a.id, "default"], exp)}`
      // Anonymous: refused at the door for a write, and nothing to see for a read.
      expect([401, 403]).toContain(
        (await app.request(`/v1/agents/${a.id}/pull`, jsonAs(bearer(token), {}))).status,
      )
      expect([401, 404]).toContain(
        (await app.request(`/v1/jobs/${job.id}`, { headers: bearer(token) })).status,
      )
    }
  })

  it("a runner pulls and reports only its own agent's work", async () => {
    const { app } = await setup("jobs-fence")
    const a = await createAgent(app)
    const b = await createAgent(app)
    const job = (await (await ask(app, ed.email, a.id, "for a")).json()) as { id: string }
    expect((await app.request(`/v1/agents/${a.id}/pull`, jsonAs(bearer(b.token), {}))).status).toBe(
      403,
    )
    const [p] = await pull(app, a)
    expect(
      (
        await report(app, b.token, job.id, {
          started_at: p?.started_at ?? null,
          status: "succeeded",
        })
      ).status,
    ).toBe(404)
    // A person's session is not a runner.
    expect((await app.request(`/v1/agents/${a.id}/pull`, jsonAs(as(owner.email), {}))).status).toBe(
      401,
    )
  })

  it("a paused agent, or a workspace with agent writes off, hands a runner nothing", async () => {
    const { app, meta } = await setup("jobs-brake")
    const a = await createAgent(app)
    await ask(app, ed.email, a.id, "while paused")
    expect(
      (
        await app.request(`/v1/agents/${a.id}`, {
          ...jsonAs(as(owner.email), { paused: true }),
          method: "PATCH",
        })
      ).status,
    ).toBe(200)
    expect(await pull(app, a)).toEqual([])
    await app.request(`/v1/agents/${a.id}`, {
      ...jsonAs(as(owner.email), { paused: false }),
      method: "PATCH",
    })
    const settings = await meta.getOrgSettings("default")
    await meta.setOrgSettings("default", { ...settings, agentWrites: false })
    expect(await pull(app, a)).toEqual([])
    await meta.setOrgSettings("default", settings)
    expect(await pull(app, a)).toHaveLength(1)
  })

  it("a runner never holds more of an agent's jobs than its concurrency cap", async () => {
    const { app } = await setup("jobs-concurrency")
    const a = await createAgent(app, { max_concurrency: 2 })
    for (const n of [1, 2, 3]) await ask(app, ed.email, a.id, `job ${n}`)
    const first = await pull(app, a)
    expect(first).toHaveLength(2)
    expect(await pull(app, a)).toEqual([])
    const [done] = first
    if (!done) throw new Error("nothing pulled")
    await report(app, a.token, done.id, { started_at: done.started_at, status: "succeeded" })
    // One slot freed: exactly one more job.
    expect(await pull(app, a)).toHaveLength(1)
  })

  it("a workspace whose agent-write switch cannot be read hands a runner nothing", async () => {
    const { app, meta } = await setup("jobs-brake-closed")
    const a = await createAgent(app)
    await ask(app, ed.email, a.id, "while the settings are unreadable")
    const broken = vi.spyOn(meta, "getOrgSettings").mockRejectedValue(new Error("db down"))
    try {
      expect(await pull(app, a)).toEqual([])
    } finally {
      broken.mockRestore()
    }
    expect(await pull(app, a)).toHaveLength(1)
  })

  it("an imported paper's hidden managed agent cannot be asked or mentioned", async () => {
    const { app, meta } = await setup("jobs-managed")
    const hidden = await meta.createAgent({
      id: "ag_paper_hidden",
      org_id: "default",
      name: "arXiv:2401.00001",
      token: "hash_not_handed_out",
      role: "editor",
      created_by: owner.id,
      managed: 1,
    })
    const asked = await ask(app, owner.email, hidden.id, "Do something")
    expect(asked.status).toBe(404)
    expect(await meta.listJobs({ orgId: "default", agentId: hidden.id })).toEqual([])
    const visible = await createAgent(app, { name: "arXiv helper" })
    const dir = (await (
      await app.request("/v1/users?query=arxiv", { headers: as(owner.email) })
    ).json()) as { users: { id: string }[] }
    expect(dir.users.map((u) => u.id)).toContain(visible.id)
    expect(dir.users.map((u) => u.id)).not.toContain(hidden.id)
  })

  it("cancelling a graph job cancels its open children", async () => {
    const { app, meta } = await setup("jobs-cancel")
    const a = await createAgent(app)
    const parent = (await (
      await ask(app, ed.email, a.id, "run the certification graph")
    ).json()) as { id: string }
    const child = await meta.createJob({
      id: "job_child_1",
      org_id: "default",
      agent_id: a.id,
      kind: "node",
      parent_id: parent.id,
      node_id: "certify",
      instruction: "certify",
    })
    expect(
      (await app.request(`/v1/jobs/${parent.id}/cancel`, jsonAs(as(ed.email), {}))).status,
    ).toBe(200)
    expect((await meta.getJob(child.id))?.status).toBe("cancelled")
  })
})

describe("jobs: the agents list the home screen reads", () => {
  it("carries each agent's schedules and when it last had work, and its creator can replace its key", async () => {
    const { app } = await setup("jobs-list-shape")
    const quiet = await createAgent(app)
    const busy = (await (
      await app.request(
        "/v1/agents",
        jsonAs(as(ed.email), {
          name: "Nightly",
          schedule: { cron: "0 3 * * *", instruction: "Tidy" },
        }),
      )
    ).json()) as { id: string }
    await ask(app, ed.email, busy.id, "Now")
    const list = (await (await app.request("/v1/agents", { headers: as(ed.email) })).json()) as {
      agents: { id: string; triggers: { cron: string }[]; last_job_at: string | null }[]
    }
    const byId = new Map(list.agents.map((a) => [a.id, a]))
    expect(byId.get(busy.id)?.triggers.map((t) => t.cron)).toEqual(["0 3 * * *"])
    expect(byId.get(busy.id)?.last_job_at).toBeTruthy()
    expect(byId.get(quiet.id)).toMatchObject({ triggers: [], last_job_at: null })
    // Ed made "Nightly": Ed replaces its key; Ed cannot replace the owner's agent's.
    const mine = await app.request(`/v1/agents/${busy.id}/rotate`, jsonAs(as(ed.email), {}))
    expect(mine.status).toBe(200)
    const theirs = await app.request(`/v1/agents/${quiet.id}/rotate`, jsonAs(as(ed.email), {}))
    expect(theirs.status).toBe(404)
  })

  it("names each agent's instructions page, on the list, an edit, and a key rotation", async () => {
    const { app } = await setup("jobs-list-instructions")
    const page = (await (
      await publishAs(app, "<h1>Brief</h1>", { title: "Brief" }, as(owner.email))
    ).json()) as { short_id: string }
    const briefed = await createAgent(app, { instructions_short_id: page.short_id })
    const bare = await createAgent(app)
    const list = (await (await app.request("/v1/agents", { headers: as(ed.email) })).json()) as {
      agents: { id: string; instructions_short_id: string | null }[]
    }
    const byId = new Map(list.agents.map((a) => [a.id, a]))
    expect(byId.get(briefed.id)?.instructions_short_id).toBe(page.short_id)
    expect(byId.get(bare.id)?.instructions_short_id).toBeNull()
    const edited = (await (
      await app.request(`/v1/agents/${briefed.id}`, {
        ...jsonAs(as(owner.email), { description: "Reads the brief" }),
        method: "PATCH",
      })
    ).json()) as { instructions_short_id: string | null }
    expect(edited).toMatchObject({ instructions_short_id: page.short_id })
    const rotated = (await (
      await app.request(`/v1/agents/${briefed.id}/rotate`, jsonAs(as(owner.email), {}))
    ).json()) as { instructions_short_id: string | null }
    expect(rotated).toMatchObject({ instructions_short_id: page.short_id })
  })
})

describe("jobs: what a teammate cannot do with someone else's agent or job", () => {
  it("an agent cannot be given a teammate's personal connection", async () => {
    const { app, meta } = await setup("jobs-conn-bind")
    await meta.createConnection({
      id: "cn_ed_gmail",
      org_id: "default",
      user_id: ed.id,
      kind: "oauth",
      broker: "none",
      toolkit: "gmail",
      broker_ref: "ed_gmail",
      status: "active",
    })
    const made = await app.request(
      "/v1/agents",
      jsonAs(as(owner.email), { name: "Inbox", connection_ids: ["cn_ed_gmail"] }),
    )
    expect(made.status).toBe(400)
    const agent = await createAgent(app)
    const edit = await app.request(`/v1/agents/${agent.id}`, {
      ...jsonAs(as(owner.email), { connection_ids: ["cn_ed_gmail"] }),
      method: "PATCH",
    })
    expect(edit.status).toBe(400)
    // Ed may attach their own to an agent Ed makes.
    const edsOwn = await app.request(
      "/v1/agents",
      jsonAs(as(ed.email), { name: "Ed's inbox", connection_ids: ["cn_ed_gmail"] }),
    )
    expect(edsOwn.status).toBe(201)
  })

  it("an agent's environment names only secrets its creator may give it, and its jobs get the values", async () => {
    const { app } = await setup("jobs-env-bind")
    const secret = async (email: string, value: string) => {
      const res = await app.request(
        "/v1/connections",
        jsonAs(as(email), { kind: "secret", toolkit: "environment", secret: value }),
      )
      expect(res.status).toBe(201)
      return ((await res.json()) as { id: string }).id
    }
    const edsKey = await secret(ed.email, "eds-own-fixture")
    const ownersKey = await secret(owner.email, "reporting-db-fixture")
    // A teammate's personal secret is refused on create and on edit.
    const made = await app.request(
      "/v1/agents",
      jsonAs(as(owner.email), { name: "Reporter", environment: { DB_URL: edsKey } }),
    )
    expect(made.status).toBe(400)
    const agent = await createAgent(app, { environment: { DB_URL: ownersKey } })
    const edit = await app.request(`/v1/agents/${agent.id}`, {
      ...jsonAs(as(owner.email), { environment: { DB_URL: edsKey } }),
      method: "PATCH",
    })
    expect(edit.status).toBe(400)
    const shown = (await (
      await app.request(`/v1/agents/${agent.id}`, { headers: as(owner.email) })
    ).json()) as { environment: Record<string, string> }
    expect(shown.environment).toEqual({ DB_URL: ownersKey })
    expect(JSON.stringify(shown)).not.toContain("reporting-db-fixture")
    // The value only ever leaves through a running job's claim.
    expect((await ask(app, owner.email, agent.id, "report")).status).toBe(201)
    const [job] = await pull(app, agent)
    if (!job) throw new Error("no job pulled")
    const env = await app.request(`/v1/jobs/${job.id}/environment`, {
      headers: { ...bearer(agent.token), "x-derive-claim": job.started_at },
    })
    expect(await env.json()).toEqual({ environment: { DB_URL: "reporting-db-fixture" } })
    const cleared = await app.request(`/v1/agents/${agent.id}`, {
      ...jsonAs(as(owner.email), { environment: {} }),
      method: "PATCH",
    })
    expect(((await cleared.json()) as { environment: Record<string, string> }).environment).toEqual(
      {},
    )
  })

  it("only the asker or the agent's manager steers a job; everyone else only sees it", async () => {
    const { app } = await setup("jobs-steer")
    const agent = await createAgent(app)
    const job = (await (await ask(app, ed.email, agent.id, "Mine")).json()) as { id: string }
    // The asker may cancel their own job; on a job the owner asked, Ed only watches.
    const other = await app.request(`/v1/jobs/${job.id}/cancel`, jsonAs(as(ed.email), {}))
    expect(other.status).toBe(200)
    const again = (await (await ask(app, owner.email, agent.id, "Owner's")).json()) as {
      id: string
    }
    const byEd = await app.request(`/v1/jobs/${again.id}/cancel`, jsonAs(as(ed.email), {}))
    expect(byEd.status).toBe(403)
    const seen = await app.request(`/v1/jobs/${again.id}`, { headers: as(ed.email) })
    expect(seen.status).toBe(200)
  })

  it("the inbox lists the jobs you asked and your agents' jobs, not a teammate's", async () => {
    const { app } = await setup("jobs-mine")
    const ownerAgent = await createAgent(app)
    const edAgent = (await (
      await app.request("/v1/agents", jsonAs(as(ed.email), { name: "Ed's helper" }))
    ).json()) as { id: string }
    const edAsked = (await (await ask(app, ed.email, ownerAgent.id, "Ed asks")).json()) as {
      id: string
    }
    const ownerAsked = (await (
      await ask(app, owner.email, ownerAgent.id, "Owner asks")
    ).json()) as {
      id: string
    }
    const onEds = (await (await ask(app, owner.email, edAgent.id, "On Ed's agent")).json()) as {
      id: string
    }
    const ids = async (email: string) =>
      (
        (await (await app.request("/v1/jobs?mine=1", { headers: as(email) })).json()) as {
          jobs: { id: string }[]
        }
      ).jobs
        .map((j) => j.id)
        .sort()
    // Ed: the job he asked, and the one on the agent he made. Not the owner's own ask.
    expect(await ids(ed.email)).toEqual([edAsked.id, onEds.id].sort())
    // A workspace owner manages every agent, so every job is theirs to act on.
    expect(await ids(owner.email)).toEqual([edAsked.id, ownerAsked.id, onEds.id].sort())
  })

  it("asking about a page needs a page the asker can read, in the agent's workspace", async () => {
    const { app } = await setup("jobs-subject")
    const agent = await createAgent(app)
    const privatePage = (await (
      await publishAs(
        app,
        "# Owner only",
        { workspace_access: "none", link_role: "none" },
        as(owner.email),
      )
    ).json()) as { short_id: string }
    const edsPage = (await (await publishAs(app, "# Ed's page", {}, as(ed.email))).json()) as {
      short_id: string
    }
    const about = (id: string) =>
      ask(app, ed.email, agent.id, "What is missing?", { subject: { kind: "artifact", id } })
    expect((await about(privatePage.short_id)).status).toBe(404)
    expect((await about("nosuchpage")).status).toBe(404)
    const ok = await about(edsPage.short_id)
    expect(ok.status).toBe(201)
    expect(((await ok.json()) as { subject: unknown }).subject).toEqual({
      kind: "artifact",
      id: edsPage.short_id,
    })
  })

  it("a report page finds the job it reports on, and only in its own workspace", async () => {
    const { app } = await setup("jobs-report-lookup")
    const agent = await createAgent(app)
    const job = (await (await ask(app, ed.email, agent.id, "Write it up")).json()) as {
      id: string
    }
    const [p] = await pull(app, agent)
    const page = (await (await publishAs(app, "# Report", {}, bearer(agent.token))).json()) as {
      short_id: string
    }
    const settled = await report(app, agent.token, job.id, {
      started_at: p?.started_at ?? null,
      status: "succeeded",
      report_short_id: page.short_id,
    })
    expect(settled.status).toBe(200)
    const found = (await (
      await app.request(`/v1/jobs?report=${page.short_id}`, { headers: as(ed.email) })
    ).json()) as { jobs: { id: string; report_short_id: string }[] }
    expect(found.jobs.map((j) => j.id)).toEqual([job.id])
    expect(found.jobs[0]?.report_short_id).toBe(page.short_id)
    const other = (await (await publishAs(app, "# Not a report", {}, as(ed.email))).json()) as {
      short_id: string
    }
    const none = (await (
      await app.request(`/v1/jobs?report=${other.short_id}`, { headers: as(ed.email) })
    ).json()) as { jobs: unknown[] }
    expect(none.jobs).toEqual([])
  })

  it("a refused late report still counts what the run spent", async () => {
    const { app, meta } = await setup("jobs-late-cost")
    const agent = await createAgent(app)
    const job = (await (await ask(app, ed.email, agent.id, "Go")).json()) as { id: string }
    const [p] = await pull(app, agent)
    await app.request(`/v1/jobs/${job.id}/cancel`, jsonAs(as(ed.email), {}))
    const late = await app.request(
      `/v1/jobs/${job.id}/report`,
      jsonAs(bearer(agent.token), {
        started_at: p?.started_at,
        status: "succeeded",
        cost_micro_usd: 4200,
      }),
    )
    expect(late.status).toBe(409)
    expect(await meta.getJob(job.id)).toMatchObject({ status: "cancelled", cost_micro_usd: 4200 })

    // A settling report sent twice is counted once.
    const second = (await (await ask(app, ed.email, agent.id, "Again")).json()) as { id: string }
    const [q] = await pull(app, agent)
    const settle = () =>
      app.request(
        `/v1/jobs/${second.id}/report`,
        jsonAs(bearer(agent.token), {
          started_at: q?.started_at,
          status: "succeeded",
          cost_micro_usd: 1000,
        }),
      )
    expect((await settle()).status).toBe(200)
    expect((await settle()).status).toBe(409)
    expect((await meta.getJob(second.id))?.cost_micro_usd).toBe(1000)
  })
})

describe("jobs: interrupted native saves", () => {
  it("refuses retry when the commit result is unknown", async () => {
    const { app, meta } = await setup("jobs-unknown-save")
    const job = await meta.createJob({
      id: newId("job"),
      org_id: "default",
      agent_id: "derive",
      kind: "ask",
      instruction: "Save a plan",
      asked_by: ed.id,
      attended: 1,
      meta_json: JSON.stringify({ via: "chat", saving: true }),
    })
    await meta.updateJob(job.id, { status: "lost" })
    const response = await app.request(`/v1/jobs/${job.id}/retry`, jsonAs(as(ed.email), {}))
    expect(response.status).toBe(400)
    expect(await response.text()).toContain("save was interrupted")
    expect((await meta.getJob(job.id))?.status).toBe("lost")
    expect(await meta.listJobMessages(job.id)).toHaveLength(0)
  })
})

describe("jobs: the built-in Derive, asked from a page", () => {
  /** A model that reads the page the prompt names, then answers from what the read returned. */
  const pageReader = () =>
    catalogOf([
      {
        id: "m1",
        label: "M1",
        isDefault: true,
        build:
          () =>
          async (input: {
            system: string
            messages: { role: string; content: unknown }[]
          }): Promise<ModelTurn> => {
            const last = input.messages.at(-1)?.content
            if (input.messages.at(-1)?.role === "tool")
              return {
                text: JSON.stringify(last).includes("billed annually")
                  ? "It says seats are billed annually."
                  : "I could not read it.",
                toolUses: [],
                costUsd: 0.001,
              }
            const shortId = /Scope: artifact (\w+),/.exec(input.system)?.[1] ?? ""
            return {
              text: "",
              toolUses: [{ id: "t1", name: "read", input: { short_id: shortId } }],
              costUsd: 0.001,
            }
          },
      },
    ])

  it("answers on a job only the asker sees, about the page, and a follow-up is another turn on it", async () => {
    const { app } = await setup("jobs-derive-page", { models: pageReader() })
    const ws = (await (await app.request("/v1/workspace", { headers: as(ed.email) })).json()) as {
      assistant: boolean
    }
    expect(ws.assistant).toBe(true)
    const page = (await (
      await publishAs(app, "# Pricing\n\nSeats are billed annually.", {}, as(owner.email))
    ).json()) as { short_id: string }

    const res = await ask(app, ed.email, "derive", "What does this say about seats?", {
      subject: { kind: "artifact", id: page.short_id },
    })
    expect(res.status).toBe(201)
    const job = (await res.json()) as { id: string; agent_id: string; subject: unknown }
    expect(job.agent_id).toBe("derive")
    expect(job.subject).toEqual({ kind: "artifact", id: page.short_id })

    const read = (who: string) => app.request(`/v1/jobs/${job.id}`, { headers: as(who) })
    const mine = (await (await read(ed.email)).json()) as {
      status: string
      cost_micro_usd: number | null
      messages: { author_kind: string; body_md: string }[]
    }
    expect(mine.status).toBe("succeeded")
    expect(mine.cost_micro_usd).toBeGreaterThan(0)
    expect(mine.messages.map((m) => [m.author_kind, m.body_md])).toEqual([
      ["asker", "What does this say about seats?"],
      ["agent", "It says seats are billed annually."],
    ])
    // Read with the asker's permissions, so nobody else sees it, the workspace owner included.
    expect((await read(owner.email)).status).toBe(404)
    const listed = (await (await app.request("/v1/jobs", { headers: as(owner.email) })).json()) as {
      jobs: { id: string }[]
    }
    expect(listed.jobs.map((j) => j.id)).not.toContain(job.id)

    // A follow-up runs another turn on the same job; a teammate cannot write to it.
    const follow = (who: string) =>
      app.request(`/v1/jobs/${job.id}/messages`, jsonAs(as(who), { body_md: "And monthly?" }))
    expect((await follow(owner.email)).status).toBe(404)
    expect((await follow(ed.email)).status).toBe(200)
    const after = (await (await read(ed.email)).json()) as {
      status: string
      messages: { author_kind: string; body_md: string }[]
    }
    expect(after.status).toBe("succeeded")
    expect(after.messages.map((m) => m.author_kind)).toEqual(["asker", "agent", "asker", "agent"])
  })

  it("hands the turn to a runner that outlives the request, and serves it itself when the runner refuses", async () => {
    // A deploy that ends after-response work on its own clock (Workers) hands the turn to a
    // runner by job id alone, so the runner has to rebuild the turn from the job row.
    const handed: {
      jobId: string
      startedAt: string
      baseVersion: number | null
      run: () => Promise<void>
    }[] = []
    let refuse = false
    const { app, meta } = await setup("jobs-derive-runner", {
      models: pageReader(),
      // A request ceiling, as on Workers: with a runner the lease must not follow it.
      attendedTurnBudgetMs: 60_000,
      chatTurnRunner: async (turn) => {
        // A refusal AFTER taking the turn, as a Durable Object that armed its alarm and then
        // failed to answer the poke: the request must take the turn back from it.
        handed.push(turn)
        if (refuse) throw new Error("no runner")
      },
    })
    const page = (await (
      await publishAs(app, "# Pricing\n\nSeats are billed annually.", {}, as(owner.email))
    ).json()) as { short_id: string }
    const job = (await (
      await ask(app, ed.email, "derive", "What does this say about seats?", {
        subject: { kind: "artifact", id: page.short_id },
      })
    ).json()) as { id: string; status: string }
    // Running, handed over, and not answered by the request itself.
    expect(job.status).toBe("running")
    expect(handed.map((t) => t.jobId)).toEqual([job.id])
    const read = async () =>
      (await (await app.request(`/v1/jobs/${job.id}`, { headers: as(ed.email) })).json()) as {
        status: string
        messages: { author_kind: string; body_md: string }[]
      }
    expect((await read()).messages.map((m) => m.author_kind)).toEqual(["asker"])
    // The lease outlasts a turn that is no longer on the request's clock.
    const held = await meta.getJob(job.id)
    expect(new Date(held?.lease_until ?? 0).getTime() - Date.now()).toBeGreaterThan(5 * 60_000)
    expect(handed[0]?.startedAt).toBe(held?.started_at)
    expect(handed[0]?.baseVersion).toBe(1)
    // The runner, from the id alone, gives the answer the request path would have — once: a
    // runner is at-least-once, and a run after the job settled says nothing.
    await handed[0]?.run()
    await handed[0]?.run()
    const answered = await read()
    expect(answered.status).toBe("succeeded")
    expect(answered.messages.map((m) => m.author_kind)).toEqual(["asker", "agent"])
    expect(answered.messages.at(-1)?.body_md).toBe("It says seats are billed annually.")
    // A follow-up is handed over the same way, under a new claim: the first turn's runner,
    // run again now, is stale and stays silent.
    const follow = await app.request(
      `/v1/jobs/${job.id}/messages`,
      jsonAs(as(ed.email), { body_md: "And monthly?" }),
    )
    expect(follow.status).toBe(200)
    expect(handed.map((t) => t.jobId)).toEqual([job.id, job.id])
    expect(handed[1]?.startedAt).not.toBe(handed[0]?.startedAt)
    await handed[0]?.run()
    expect((await read()).status).toBe("running")
    await handed[1]?.run()
    expect((await read()).messages.map((m) => m.author_kind)).toEqual([
      "asker",
      "agent",
      "asker",
      "agent",
    ])
    // A turn that wrote its reply and died before settling is settled as that reply said, not
    // answered again; here the reply was a question, so the job waits on the person.
    const asked = await app.request(
      `/v1/jobs/${job.id}/messages`,
      jsonAs(as(ed.email), { body_md: "Which plan?" }),
    )
    expect(asked.status).toBe(200)
    const needs = {
      kind: "decision",
      question: "Which plan do you mean?",
      question_id: "q1",
      target_version: 1,
    }
    await meta.addJobMessage({
      id: newId("jm"),
      job_id: job.id,
      author_kind: "agent",
      author_id: "derive",
      body_md: "Which plan do you mean?",
      meta_json: JSON.stringify({ outcome: "needs_you", needs }),
    })
    await handed[2]?.run()
    const waiting = (await (
      await app.request(`/v1/jobs/${job.id}`, { headers: as(ed.email) })
    ).json()) as { status: string; needs: { question_id?: string } | null; messages: unknown[] }
    expect(waiting.status).toBe("needs_you")
    expect(waiting.needs?.question_id).toBe("q1")
    expect(waiting.messages).toHaveLength(6)
    const answered2 = await app.request(
      `/v1/jobs/${job.id}/answer`,
      jsonAs(as(ed.email), { text: "The annual one", question_id: "q1" }),
    )
    expect(answered2.status).toBe(200)
    expect(handed).toHaveLength(4)
    await handed[3]?.run()
    expect((await read()).status).toBe("succeeded")
    // A turn that died mid-save is not replayed: the runner refuses it the way Retry does.
    const third = await app.request(
      `/v1/jobs/${job.id}/messages`,
      jsonAs(as(ed.email), { body_md: "Yearly too?" }),
    )
    expect(third.status).toBe(200)
    const mid = await meta.getJob(job.id)
    await meta.updateJob(
      job.id,
      { meta_json: JSON.stringify({ ...JSON.parse(mid?.meta_json ?? "{}"), saving: true }) },
      { status: "running" },
    )
    await handed[4]?.run()
    const interrupted = await read()
    expect(interrupted.status).toBe("failed")
    expect(interrupted.messages.at(-1)?.body_md).toMatch(/A save was interrupted/)
    await meta.updateJob(
      job.id,
      { meta_json: JSON.stringify({ ...JSON.parse(mid?.meta_json ?? "{}"), saving: false }) },
      { status: "failed" },
    )
    expect((await app.request(`/v1/jobs/${job.id}/retry`, jsonAs(as(ed.email), {}))).status).toBe(
      200,
    )
    expect(handed).toHaveLength(6)
    await handed[5]?.run()
    expect((await read()).status).toBe("succeeded")
    // A runner that cannot take the turn does not lose it: the request serves it as before.
    refuse = true
    const again = await app.request(
      `/v1/jobs/${job.id}/messages`,
      jsonAs(as(ed.email), { body_md: "Any discounts?" }),
    )
    expect(again.status).toBe(200)
    expect(handed).toHaveLength(7)
    const served = await read()
    expect(served.status).toBe("succeeded")
    expect(served.messages).toHaveLength(14)
    // The request took the turn back under a claim of its own, so the runner's late run of
    // the claim it was handed says nothing more.
    expect((await meta.getJob(job.id))?.started_at).not.toBe(handed[6]?.startedAt)
    await handed[6]?.run()
    expect((await read()).messages).toHaveLength(14)
  })

  it("a page ask that publishes links the version it made, and a page's asks list by subject", async () => {
    // Revises the page the prompt names, then says so.
    const reviser = catalogOf([
      {
        id: "m1",
        label: "M1",
        isDefault: true,
        build:
          () =>
          async (input: { system: string; messages: unknown[] }): Promise<ModelTurn> => {
            if (input.messages.length > 1)
              return { text: "Added an owner.", toolUses: [], costUsd: 0.001 }
            const shortId = /Scope: artifact (\w+),/.exec(input.system)?.[1] ?? ""
            return {
              text: "",
              toolUses: [
                {
                  id: "t1",
                  name: "publish",
                  input: { short_id: shortId, base_version: 1, content: "# Plan\n\nOwner: Ed." },
                },
              ],
              costUsd: 0.001,
            }
          },
      },
    ])
    const { app } = await setup("jobs-derive-publish", { models: reviser })
    const page = (await (await publishAs(app, "# Plan", {}, as(ed.email))).json()) as {
      short_id: string
    }
    const other = (await (await publishAs(app, "# Other", {}, as(ed.email))).json()) as {
      short_id: string
    }
    const job = (await (
      await ask(app, ed.email, "derive", "Give it an owner", {
        subject: { kind: "artifact", id: page.short_id },
      })
    ).json()) as { id: string }
    const done = (await (
      await app.request(`/v1/jobs/${job.id}`, { headers: as(ed.email) })
    ).json()) as { status: string; result: { effects?: unknown[] } }
    expect(done.status).toBe("succeeded")
    expect(done.result.effects).toEqual([
      expect.objectContaining({ kind: "page", ref: page.short_id, version: 2 }),
    ])

    // The asker finds the page's conversation by its subject; nobody else does.
    const about = async (who: string, shortId: string, limit = 50) =>
      (
        (await (
          await app.request(`/v1/jobs?subject=${shortId}&limit=${limit}`, { headers: as(who) })
        ).json()) as { jobs: { id: string; asked_by: string }[] }
      ).jobs
    expect((await about(ed.email, page.short_id)).map((j) => j.id)).toEqual([job.id])
    expect(await about(ed.email, other.short_id)).toEqual([])
    expect(await about(owner.email, page.short_id)).toEqual([])

    // The subject lists the caller's own asks only, so a busy page cannot crowd yours out:
    // the owner (who manages every agent) asks a workspace agent about it many times, and the
    // newest of Ed's own is still the one he gets back, while the owner never gets Ed's.
    const agent = await createAgent(app)
    for (let i = 0; i < 21; i++)
      expect(
        (
          await ask(app, owner.email, agent.id, `Check ${i}`, {
            subject: { kind: "artifact", id: page.short_id },
          })
        ).status,
      ).toBe(201)
    expect((await about(ed.email, page.short_id, 1)).map((j) => j.id)).toEqual([job.id])
    const owners = await about(owner.email, page.short_id)
    expect(owners).toHaveLength(21)
    expect(owners.every((j) => j.asked_by === owner.id)).toBe(true)
  })

  it("is not found for a page the asker cannot read, and refuses plainly with no model", async () => {
    const { app } = await setup("jobs-derive-private", { models: pageReader() })
    const privatePage = (await (
      await publishAs(
        app,
        "# Owner only",
        { workspace_access: "none", link_role: "none" },
        as(owner.email),
      )
    ).json()) as { short_id: string }
    const about = (id: string) =>
      ask(app, ed.email, "derive", "Summarize it", { subject: { kind: "artifact", id } })
    expect((await about(privatePage.short_id)).status).toBe(404)
    expect((await about("nosuchpage")).status).toBe(404)
    expect((await ask(app, ed.email, "derive", "Summarize it")).status).toBe(201)
    const jobs = (await (await app.request("/v1/jobs", { headers: as(ed.email) })).json()) as {
      jobs: unknown[]
    }
    expect(jobs.jobs).toHaveLength(1)

    const bare = await setup("jobs-derive-no-model")
    const edsPage = (await (await publishAs(bare.app, "# Ed's", {}, as(ed.email))).json()) as {
      short_id: string
    }
    const ws = (await (
      await bare.app.request("/v1/workspace", { headers: as(ed.email) })
    ).json()) as { assistant: boolean }
    expect(ws.assistant).toBe(false)
    const refused = await ask(bare.app, ed.email, "derive", "Summarize it", {
      subject: { kind: "artifact", id: edsPage.short_id },
    })
    expect(refused.status).toBe(503)
    expect(((await refused.json()) as { error: string }).error).toMatch(/No model is configured/)
  })

  it("is asked by a person, not an agent's token, and a follow-up needs the page still readable", async () => {
    const { app } = await setup("jobs-derive-who", { models: pageReader() })
    // Ed's own agent: its token acts for Ed, the asker, so only the token check refuses it.
    const made = await app.request(
      "/v1/agents",
      jsonAs(as(ed.email), { name: "Ed's helper", role: "editor" }),
    )
    expect(made.status).toBe(201)
    const agent = (await made.json()) as { id: string; token: string }
    const page = (await (
      await publishAs(app, "# Pricing\n\nSeats are billed annually.", {}, as(owner.email))
    ).json()) as { short_id: string }
    const subject = { kind: "artifact", id: page.short_id }
    const byToken = await app.request(
      "/v1/jobs",
      jsonAs(bearer(agent.token), { agent_id: "derive", instruction: "Summarize", subject }),
    )
    expect(byToken.status).toBe(404)

    const job = (await (
      await ask(app, ed.email, "derive", "What about seats?", { subject })
    ).json()) as { id: string }
    const write = (headers: Record<string, string>) =>
      app.request(`/v1/jobs/${job.id}/messages`, jsonAs(headers, { body_md: "And monthly?" }))
    expect((await write(bearer(agent.token))).status).toBe(404)

    // The owner locks the page away from the workspace: Ed's follow-up is not read on his behalf.
    const locked = await app.request(
      `/v1/artifacts/${page.short_id}/access`,
      jsonAs(as(owner.email), { workspaceAccess: "none", linkRole: "none" }, "PATCH"),
    )
    expect(locked.status).toBe(200)
    expect((await write(as(ed.email))).status).toBe(404)
    const after = (await (
      await app.request(`/v1/jobs/${job.id}`, { headers: as(ed.email) })
    ).json()) as { messages: unknown[] }
    expect(after.messages).toHaveLength(2)
  })

  it("a follow-up waits for the running turn, and a turn past its budget settles failed and says so", async () => {
    // A model that holds its first answer until the test lets it go.
    let release: () => void = () => {}
    const held = new Promise<void>((r) => {
      release = r
    })
    const slow = catalogOf([
      {
        id: "m1",
        label: "M1",
        isDefault: true,
        build: () => async (): Promise<ModelTurn> => {
          await held
          return { text: "Done.", toolUses: [], costUsd: 0.001 }
        },
      },
    ])
    // Served after the response, as the deploys do, so the test can act while the turn runs.
    const { app } = await setup("jobs-derive-running", { models: slow, detachAfterResponse: true })
    const page = (await (await publishAs(app, "# Plan", {}, as(ed.email))).json()) as {
      short_id: string
    }
    const job = (await (
      await ask(app, ed.email, "derive", "What is missing?", {
        subject: { kind: "artifact", id: page.short_id },
      })
    ).json()) as { id: string; status: string }
    expect(job.status).toBe("running")
    const again = await app.request(
      `/v1/jobs/${job.id}/messages`,
      jsonAs(as(ed.email), { body_md: "Also this?" }),
    )
    expect(again.status).toBe(409)
    release()
    await vi.waitFor(async () => {
      const now = (await (
        await app.request(`/v1/jobs/${job.id}`, { headers: as(ed.email) })
      ).json()) as { status: string }
      expect(now.status).toBe("succeeded")
    })

    // Reads the page (a call that comes back and costs), then never answers the second call.
    const stalls = catalogOf([
      {
        id: "m1",
        label: "M1",
        isDefault: true,
        build:
          () =>
          async (input: { system: string; messages: unknown[] }): Promise<ModelTurn> => {
            if (input.messages.length > 1) return new Promise<ModelTurn>(() => {})
            const shortId = /Scope: artifact (\w+),/.exec(input.system)?.[1] ?? ""
            return {
              text: "",
              toolUses: [{ id: "t1", name: "read", input: { short_id: shortId } }],
              costUsd: 0.002,
            }
          },
      },
    ])
    const budgeted = await setup("jobs-derive-budget", {
      models: stalls,
      attendedTurnBudgetMs: 50,
    })
    const plan = (await (await publishAs(budgeted.app, "# Plan", {}, as(ed.email))).json()) as {
      short_id: string
    }
    const late = (await (
      await ask(budgeted.app, ed.email, "derive", "Read all of it", {
        subject: { kind: "artifact", id: plan.short_id },
      })
    ).json()) as { id: string }
    const settled = (await (
      await budgeted.app.request(`/v1/jobs/${late.id}`, { headers: as(ed.email) })
    ).json()) as {
      status: string
      cost_micro_usd: number | null
      messages: { author_kind: string; body_md: string }[]
    }
    expect(settled.status).toBe("failed")
    expect(settled.cost_micro_usd).toBeGreaterThan(0)
    expect(settled.messages.at(-1)?.body_md).toMatch(/took too long to answer in one go/)
  })
})

describe("jobs: schedules", () => {
  it("a schedule makes one job per window, not before it existed, and not while paused", async () => {
    const { app, meta } = await setup("jobs-schedule")
    const created = await app.request(
      "/v1/agents",
      jsonAs(as(owner.email), {
        name: "Stripe MRR",
        role: "editor",
        schedule: { cron: "0 9 * * *", tz: "UTC", instruction: "Rewrite the Stripe MRR page" },
      }),
    )
    const a = (await created.json()) as { id: string; token: string; trigger: { id: string } }
    expect(a.trigger.id).toBeTruthy()
    expect(
      (
        await app.request(
          "/v1/agents",
          jsonAs(as(owner.email), {
            name: "bad",
            schedule: { cron: "not cron", instruction: "x" },
          }),
        )
      ).status,
    ).toBe(400)
    // The 09:00 window of the day after tomorrow, twice: one job.
    const day = new Date(Date.now() + 2 * 86_400_000)
    const at = new Date(Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate(), 9, 30))
    await jobTick({ meta }, at)
    await jobTick({ meta }, at)
    const jobs = await meta.listJobs({ orgId: "default", agentId: a.id })
    expect(jobs).toHaveLength(1)
    expect(jobs[0]).toMatchObject({ kind: "scheduled", instruction: "Rewrite the Stripe MRR page" })
    // While that run still waits (its runner is offline), the next window folds into it.
    await jobTick({ meta }, new Date(at.getTime() + 86_400_000))
    expect(await meta.listJobs({ orgId: "default", agentId: a.id })).toHaveLength(1)
    // Paused: the next window makes nothing.
    await app.request(`/v1/agents/${a.id}`, {
      ...jsonAs(as(owner.email), { paused: true }),
      method: "PATCH",
    })
    await meta.updateJob(jobs[0]?.id ?? "", { status: "succeeded" })
    await jobTick({ meta }, new Date(at.getTime() + 2 * 86_400_000))
    expect(await meta.listJobs({ orgId: "default", agentId: a.id })).toHaveLength(1)
    // A schedule can be switched off and removed by its owner, not by another editor.
    expect(
      (
        await app.request(`/v1/triggers/${a.trigger.id}`, {
          ...jsonAs(as(ed.email), { enabled: false }),
          method: "PATCH",
        })
      ).status,
    ).toBe(404)
    expect(
      (
        await app.request(`/v1/triggers/${a.trigger.id}`, {
          ...jsonAs(as(owner.email), { enabled: false }),
          method: "PATCH",
        })
      ).status,
    ).toBe(200)
    expect(
      (
        await app.request(`/v1/triggers/${a.trigger.id}`, {
          method: "DELETE",
          headers: as(owner.email),
        })
      ).status,
    ).toBe(204)
  })

  it("filters one agent's tasks by the exact schedule without mixing manual asks", async () => {
    const { app, meta } = await setup("jobs-schedule-filter")
    const agent = await createAgent(app)
    const add = async (instruction: string) =>
      (
        await app.request(
          `/v1/agents/${agent.id}/triggers`,
          jsonAs(as(owner.email), { cron: "0 9 * * *", tz: "UTC", instruction }),
        )
      ).json()
    const first = await add("Refresh the forecast")
    const second = await add("Review quarterback availability")
    const day = new Date(Date.now() + 2 * 86_400_000)
    await jobTick(
      { meta },
      new Date(Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate(), 9, 30)),
    )
    await ask(app, owner.email, agent.id, "Explain the current forecast")
    const list = async (query: string) =>
      (
        await app.request(`/v1/jobs?agent=${agent.id}&${query}`, { headers: as(owner.email) })
      ).json()
    expect((await list(`trigger=${first.id}`)).jobs).toMatchObject([
      { trigger_id: first.id, instruction: "Refresh the forecast" },
    ])
    expect((await list(`trigger=${second.id}`)).jobs).toMatchObject([
      { trigger_id: second.id, instruction: "Review quarterback availability" },
    ])
    expect((await list("trigger=none&kind=ask,graph")).jobs).toMatchObject([
      { trigger_id: null, instruction: "Explain the current forecast" },
    ])
    expect((await list("trigger=removed-trigger")).jobs).toEqual([])
  })

  it("a schedule that asks again closes its earlier unanswered ask and counts the asks", async () => {
    const { app, meta } = await setup("jobs-supersede")
    const created = await app.request(
      "/v1/agents",
      jsonAs(as(owner.email), {
        name: "Sweep",
        role: "editor",
        schedule: { cron: "0 9 * * *", tz: "UTC", instruction: "Sweep and ask before any ban" },
      }),
    )
    const a = (await created.json()) as { id: string; token: string }
    // A runner claims a window only once it has arrived, so the clock moves with the mornings.
    const day = new Date(Date.now() + 2 * 86_400_000)
    const at = new Date(Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate(), 9, 30))
    vi.useFakeTimers({ toFake: ["Date"] })
    try {
      vi.setSystemTime(at)
      await jobTick({ meta }, at)
      const [first] = await pull(app, a)
      await report(app, a.token, first?.id ?? "", {
        started_at: first?.started_at ?? null,
        status: "needs_you",
        needs: { kind: "escalation", question: "Ban R?", options: ["Ban", "Clear"] },
      })
      // The next morning runs even though yesterday's question is open, and asks again.
      const next = new Date(at.getTime() + 86_400_000)
      vi.setSystemTime(next)
      await jobTick({ meta }, next)
      const [second] = await pull(app, a)
      expect(second?.id).toBeTruthy()
      expect(second?.id).not.toBe(first?.id)
      await report(app, a.token, second?.id ?? "", {
        started_at: second?.started_at ?? null,
        status: "needs_you",
        needs: { kind: "escalation", question: "Ban R? (again)", options: ["Ban", "Clear"] },
      })
      const jobs = (await (
        await app.request(`/v1/jobs?agent=${a.id}`, { headers: as(owner.email) })
      ).json()) as {
        jobs: {
          id: string
          status: string
          needs: { asked_times?: number; first_asked_at?: string } | null
          result: { superseded_by?: string }
        }[]
      }
      const open = jobs.jobs.filter((j) => j.status === "needs_you")
      expect(open.map((j) => j.id)).toEqual([second?.id])
      expect(open[0]?.needs?.asked_times).toBe(2)
      expect(open[0]?.needs?.first_asked_at).toBeTruthy()
      const closed = jobs.jobs.find((j) => j.id === first?.id)
      expect(closed).toMatchObject({ status: "cancelled", result: { superseded_by: second?.id } })
      // A run that fails with only a message still leaves its reason on the row.
      const answered = await app.request(
        `/v1/jobs/${second?.id}/answer`,
        jsonAs(as(owner.email), { option: "Clear" }),
      )
      expect(answered.status).toBe(200)
      const [third] = await pull(app, a)
      await report(app, a.token, third?.id ?? "", {
        started_at: third?.started_at ?? null,
        status: "failed",
        body_md: "The machine for this job failed to start.\nDetails follow.",
        retryable: false,
      })
      const failed = (await (
        await app.request(`/v1/jobs/${third?.id}`, { headers: as(owner.email) })
      ).json()) as { result: { failure?: { reason: string } } }
      expect(failed.result.failure?.reason).toBe("The machine for this job failed to start.")
    } finally {
      vi.useRealTimers()
    }
  })

  it("a lapsed lease is reclaimed by the tick and the job runs again", async () => {
    const { app, meta } = await setup("jobs-reclaim")
    const a = await createAgent(app)
    const job = (await (await ask(app, ed.email, a.id, "long one")).json()) as { id: string }
    await pull(app, a)
    await jobTick({ meta }, new Date(Date.now() + 2 * 60 * 60_000))
    expect(await meta.getJob(job.id)).toMatchObject({ status: "queued", attempt: 1 })
    expect((await pull(app, a))[0]?.id).toBe(job.id)
  })

  it("a job whose lease lapses on every one of its three attempts is lost, not retried again", async () => {
    const { app, meta } = await setup("jobs-lost")
    const a = await createAgent(app)
    const job = (await (await ask(app, ed.email, a.id, "flaky")).json()) as { id: string }
    for (let attempt = 0; attempt < 3; attempt++) {
      expect((await pull(app, a))[0]?.id).toBe(job.id)
      await jobTick({ meta }, new Date(Date.now() + 2 * 60 * 60_000))
    }
    const lost = (await (
      await app.request(`/v1/jobs/${job.id}`, { headers: as(ed.email) })
    ).json()) as { status: string; finished_at: string | null }
    expect(lost.status).toBe("lost")
    expect(lost.finished_at).toBeTruthy()
    expect(await pull(app, a)).toEqual([])
  })
})

describe("jobs: telling people", () => {
  type Bell = { kind: string; preview: string; thread_id: string; comment_id: string }
  const bells = async (app: App, email: string) =>
    (
      (await (await app.request("/v1/notifications", { headers: as(email) })).json()) as {
        notifications: Bell[]
      }
    ).notifications.filter((n) => n.kind === "job")
  const outbox = async (meta: ReturnType<typeof makeAuthedApp>["meta"]) => {
    const far = new Date(Date.now() + 10_000_000).toISOString()
    return meta.claimDueDeliveries(far, 200, far)
  }

  it("needs_you tells the asker and the agent's manager once, by bell, email and webhook", async () => {
    const { app, meta } = await setup("jobs-tell-needs")
    await meta.setOrgSettings("default", {
      ...(await meta.getOrgSettings("default")),
      emailNotifications: true,
    })
    await meta.setUserNotificationPref({
      id: "unp-jobs-tell-ed",
      org_id: "default",
      user_id: ed.id,
      prefs: JSON.stringify({ reviewEmail: true }),
      created_at: new Date().toISOString(),
    })
    await meta.createWebhook({
      id: "wh_jobs_tell",
      org_id: "default",
      url: "http://example.com/hook",
      secret: "s",
      kind: "generic",
      events: "job.needs_you,job.finished",
    })
    // A hook on every event predates job events: it does not start receiving them.
    await meta.createWebhook({
      id: "wh_jobs_star",
      org_id: "default",
      url: "http://example.com/all",
      secret: "s",
      kind: "generic",
      events: "*",
    })
    const a = await createAgent(app)
    const job = (await (await ask(app, ed.email, a.id, "Send the update")).json()) as {
      id: string
    }
    const [p] = await pull(app, a)
    const waits = {
      started_at: p?.started_at ?? null,
      status: "needs_you",
      needs: { kind: "effect", question: "Send to 14 people?", options: ["Send", "Skip"] },
    }
    expect((await report(app, a.token, job.id, waits)).status).toBe(200)
    // Sent again, the settle lands nowhere and tells nobody twice.
    expect((await report(app, a.token, job.id, waits)).status).toBe(409)
    for (const who of [ed, owner]) {
      const mine = await bells(app, who.email)
      expect(mine).toHaveLength(1)
      expect(mine[0]).toMatchObject({ thread_id: a.id, comment_id: job.id })
      expect(mine[0]?.preview).toContain("Send to 14 people?")
    }
    const sent = await outbox(meta)
    // Email only for the person who opted in; one webhook delivery for the workspace.
    expect(sent.filter((d) => d.kind === "email" && d.event_type === "job.needs_you")).toHaveLength(
      1,
    )
    const hooks = sent.filter((d) => d.webhook_id === "wh_jobs_tell")
    expect(hooks.map((d) => d.event_type)).toEqual(["job.needs_you"])
    expect(sent.filter((d) => d.webhook_id === "wh_jobs_star")).toEqual([])
    expect(JSON.parse(hooks[0]?.payload ?? "{}")).toMatchObject({
      event: "job.needs_you",
      job: { id: job.id, status: "needs_you", question: "Send to 14 people?" },
    })
  })

  it("finished tells the asker once, even across a retry, and not the manager", async () => {
    const { app } = await setup("jobs-tell-finished")
    const a = await createAgent(app)
    const job = (await (await ask(app, ed.email, a.id, "flaky")).json()) as { id: string }
    const [p1] = await pull(app, a)
    await report(app, a.token, job.id, {
      started_at: p1?.started_at ?? null,
      status: "failed",
      retryable: true,
    })
    // Back in the queue for another attempt: not finished, so nobody is told.
    expect(await bells(app, ed.email)).toHaveLength(0)
    const [p2] = await pull(app, a)
    const done = { started_at: p2?.started_at ?? null, status: "succeeded", body_md: "Done." }
    expect((await report(app, a.token, job.id, done)).status).toBe(200)
    expect((await report(app, a.token, job.id, done)).status).toBe(409)
    const mine = await bells(app, ed.email)
    expect(mine).toHaveLength(1)
    expect(mine[0]?.preview).toContain("finished")
    expect(await bells(app, owner.email)).toHaveLength(0)
    // Cancelling your own job tells you nothing.
    const other = (await (await ask(app, ed.email, a.id, "never mind")).json()) as { id: string }
    await app.request(`/v1/jobs/${other.id}/cancel`, jsonAs(as(ed.email), {}))
    expect(await bells(app, ed.email)).toHaveLength(1)
  })

  it("a scheduled job, which nobody asked, tells the agent's creator", async () => {
    const { app, meta } = await setup("jobs-tell-scheduled")
    const created = await app.request(
      "/v1/agents",
      jsonAs(as(owner.email), {
        name: "Weekly digest",
        role: "editor",
        schedule: { cron: "0 9 * * *", tz: "UTC", instruction: "Write the weekly digest" },
      }),
    )
    const a = (await created.json()) as { id: string; token: string }
    const day = new Date(Date.now() + 2 * 86_400_000)
    const at = new Date(Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate(), 9, 30))
    await jobTick({ meta }, at)
    const [job] = await meta.listJobs({ orgId: "default", agentId: a.id })
    if (!job) throw new Error("no scheduled job")
    const claimed = await meta.claimJob(
      job.id,
      new Date(Date.now() + 60_000).toISOString(),
      new Date().toISOString(),
    )
    expect(
      (
        await report(app, a.token, job.id, {
          started_at: claimed?.started_at ?? null,
          status: "succeeded",
        })
      ).status,
    ).toBe(200)
    expect(await bells(app, owner.email)).toHaveLength(1)
    expect(await bells(app, ed.email)).toHaveLength(0)
  })

  it("interrupts are for asked work, and a burst on one agent is one message", async () => {
    const { app, meta } = await setup("jobs-tell-interrupts")
    await meta.setOrgSettings("default", {
      ...(await meta.getOrgSettings("default")),
      emailNotifications: true,
    })
    for (const u of [owner, ed])
      await meta.setUserNotificationPref({
        id: `unp-jobs-int-${u.id}`,
        org_id: "default",
        user_id: u.id,
        prefs: JSON.stringify({ reviewEmail: true }),
        created_at: new Date().toISOString(),
      })
    const a = await createAgent(app)
    // Three of Ed's asks fail in one pass: three bells, one email.
    const ids: string[] = []
    for (const n of [1, 2, 3])
      ids.push(((await (await ask(app, ed.email, a.id, `job ${n}`)).json()) as { id: string }).id)
    for (const id of ids) {
      const claimed = await meta.claimJob(
        id,
        new Date(Date.now() + 60_000).toISOString(),
        new Date().toISOString(),
      )
      await report(app, a.token, id, { started_at: claimed?.started_at ?? null, status: "failed" })
    }
    expect(await bells(app, ed.email)).toHaveLength(3)

    // A schedule's routine result rings its creator's bell and sends nothing louder.
    const job = await meta.createJob({
      id: newId("job"),
      org_id: "default",
      agent_id: a.id,
      kind: "scheduled",
      instruction: "nightly",
    })
    const claimed = await meta.claimJob(
      job.id,
      new Date(Date.now() + 60_000).toISOString(),
      new Date().toISOString(),
    )
    await report(app, a.token, job.id, {
      started_at: claimed?.started_at ?? null,
      status: "succeeded",
    })
    expect(await bells(app, owner.email)).toHaveLength(1)
    // One email in all: Ed's, for the burst. None for the schedule's owner.
    const emails = (await outbox(meta)).filter((d) => d.kind === "email")
    expect(emails.map((d) => JSON.parse(d.payload).to)).toEqual([ed.email])
  })

  it("every question is its own email, even two from one agent in the same minute", async () => {
    const { app, meta } = await setup("jobs-tell-questions")
    await meta.setOrgSettings("default", {
      ...(await meta.getOrgSettings("default")),
      emailNotifications: true,
    })
    await meta.setUserNotificationPref({
      id: "unp-jobs-q-ed",
      org_id: "default",
      user_id: ed.id,
      prefs: JSON.stringify({ reviewEmail: true }),
      created_at: new Date().toISOString(),
    })
    const a = await createAgent(app)
    const asked = async (instruction: string) =>
      ((await (await ask(app, ed.email, a.id, instruction)).json()) as { id: string }).id
    const waits = async (id: string, question: string) => {
      const claimed = await meta.claimJob(
        id,
        new Date(Date.now() + 60_000).toISOString(),
        new Date().toISOString(),
      )
      await report(app, a.token, id, {
        started_at: claimed?.started_at ?? null,
        status: "needs_you",
        needs: { kind: "decision", question },
      })
    }
    const first = await asked("Pick a plan")
    await waits(first, "Monthly or yearly?")
    await waits(await asked("Pick a region"), "EU or US?")
    // Answered, it asks again: a new question, so a new email too.
    await app.request(`/v1/jobs/${first}/answer`, jsonAs(as(ed.email), { text: "Monthly" }))
    await waits(first, "Which card?")
    const emails = (await outbox(meta)).filter(
      (d) => d.kind === "email" && d.event_type === "job.needs_you",
    )
    expect(emails.map((d) => JSON.parse(d.payload).text.split("\n")[2])).toEqual(
      expect.arrayContaining(["Monthly or yearly?", "EU or US?", "Which card?"]),
    )
    expect(emails).toHaveLength(3)
  })

  it("a graph's step that needs a person tells the graph's asker and manager", async () => {
    const { app, meta } = await setup("jobs-tell-step")
    const graphAgent = await createAgent(app)
    const stepAgent = await createAgent(app)
    const graph = await meta.createJob({
      id: newId("job"),
      org_id: "default",
      agent_id: graphAgent.id,
      kind: "graph",
      instruction: "Ship the release",
      asked_by: ed.id,
    })
    const step = await meta.createJob({
      id: newId("job"),
      org_id: "default",
      agent_id: stepAgent.id,
      kind: "node",
      instruction: "Check the changelog",
      asked_by: ed.id,
      parent_id: graph.id,
      node_id: "check",
    })
    const [p] = await pull(app, stepAgent)
    expect(p?.id).toBe(step.id)
    await report(app, stepAgent.token, step.id, {
      started_at: p?.started_at ?? null,
      status: "needs_you",
      needs: { kind: "decision", question: "Include the beta notes?" },
    })
    for (const who of [ed, owner]) {
      const mine = (await bells(app, who.email)).filter((b) => b.preview.startsWith("needs you"))
      expect(mine).toHaveLength(1)
      expect(mine[0]).toMatchObject({ thread_id: graphAgent.id, comment_id: graph.id })
      expect(mine[0]?.preview).toContain("Include the beta notes?")
    }
  })

  it("needs_you tells the agent's creator only while they may still manage it", async () => {
    const { app, meta } = await setup("jobs-tell-demoted")
    const made = await app.request("/v1/agents", jsonAs(as(ed.email), { name: "Ed's helper" }))
    expect(made.status).toBe(201)
    const a = (await made.json()) as { id: string; token: string }
    const seat = await meta.getMembership("default", ed.id)
    if (!seat) throw new Error("no seat")
    await meta.setMembership({ id: seat.id, org_id: "default", user_id: ed.id, role: "viewer" })
    const job = (await (await ask(app, owner.email, a.id, "Which one?")).json()) as { id: string }
    const [p] = await pull(app, a)
    await report(app, a.token, job.id, {
      started_at: p?.started_at ?? null,
      status: "needs_you",
      needs: { kind: "decision", question: "Left or right?" },
    })
    expect(await bells(app, owner.email)).toHaveLength(1)
    expect(await bells(app, ed.email)).toHaveLength(0)
  })

  it("a report page a runner attaches becomes private to the workspace", async () => {
    const { app, meta } = await setup("jobs-tell-report-private")
    const a = await createAgent(app)
    const job = (await (await ask(app, ed.email, a.id, "Write it up")).json()) as { id: string }
    const [p] = await pull(app, a)
    // An older runner publishes with the workspace's defaults, or wider.
    const page = (await (
      await publishAs(app, "# Report", { link_role: "viewer" }, bearer(a.token))
    ).json()) as { short_id: string }
    await report(app, a.token, job.id, {
      started_at: p?.started_at ?? null,
      status: "succeeded",
      report_short_id: page.short_id,
    })
    expect(await meta.getByShortId(page.short_id)).toMatchObject({
      workspace_access: "member",
      link_role: "none",
      listed: "none",
    })
  })

  it("the boot payload carries how many jobs wait on you", async () => {
    const { app } = await setup("jobs-tell-boot")
    const a = await createAgent(app)
    const count = async (email: string) =>
      (
        (await (await app.request("/v1/bootstrap", { headers: as(email) })).json()) as {
          needs_you: number
        }
      ).needs_you
    const job = (await (await ask(app, ed.email, a.id, "Which plan?")).json()) as { id: string }
    expect(await count(ed.email)).toBe(0)
    const [p] = await pull(app, a)
    await report(app, a.token, job.id, {
      started_at: p?.started_at ?? null,
      status: "needs_you",
      needs: { kind: "decision", question: "Monthly or yearly?" },
    })
    // The asker, and the owner who manages every agent.
    expect(await count(ed.email)).toBe(1)
    expect(await count(owner.email)).toBe(1)
    await app.request(`/v1/jobs/${job.id}/answer`, jsonAs(as(ed.email), { text: "Monthly" }))
    expect(await count(ed.email)).toBe(0)
  })

  // THE SLACK THREAD REPLY (docs/agent-dispatch.md §8): a job handed off from "@Derive review
  // this" answers in that thread, once per announcement, and spares its asker the DM.
  const SLACK_ORIGIN = {
    kind: "slack",
    requested_by: "U0ASKER",
    team_id: "T1",
    channel: "C1",
    thread_ts: "100.1",
    message_ts: "100.2",
  }
  const threadSetup = async (name: string, slack: "ok" | "refuse" = "ok") => {
    const made = await setup(name)
    const { app, meta } = made
    await meta.setSlackInstall({
      org_id: "default",
      team_id: "T1",
      team_name: "Team",
      bot_token: encryptSecret("xoxb-test", "test-encryption-key"),
      bot_user_id: "UBOT",
      created_at: new Date().toISOString(),
    })
    const posts: { channel: string; thread_ts?: string; text: string }[] = []
    vi.stubGlobal("fetch", async (url: string | URL | Request, init?: RequestInit) => {
      if (!String(url).endsWith("/chat.postMessage")) return Response.json({ ok: false })
      if (slack === "refuse") return Response.json({ ok: false, error: "channel_not_found" })
      posts.push(JSON.parse(String(init?.body)))
      return Response.json({ ok: true, ts: `300.${posts.length}`, channel: "C1" })
    })
    const a = await createAgent(app)
    const handedOff = (origin: Record<string, unknown> | null = SLACK_ORIGIN) =>
      meta.createJob({
        id: newId("job"),
        org_id: "default",
        agent_id: a.id,
        kind: "ask",
        instruction: "Review https://github.com/acme/api/pull/123",
        asked_by: ed.id,
        ...(origin ? { meta_json: JSON.stringify({ repo: "acme/api", origin }) } : {}),
      })
    const settle = async (jobId: string, body: Record<string, unknown>) => {
      const [p] = await pull(app, a)
      expect(p?.id).toBe(jobId)
      const sent = { started_at: p?.started_at ?? null, ...body }
      expect((await report(app, a.token, jobId, sent)).status).toBe(200)
      return sent
    }
    const dms = async () =>
      (await outbox(meta)).filter(
        (d) => d.kind === "slack_dm" && JSON.parse(d.payload).userId === ed.id,
      )
    const replies = async (jobId: string) =>
      (JSON.parse((await meta.getJob(jobId))?.meta_json ?? "{}") as { origin_replies?: unknown[] })
        .origin_replies ?? []
    return { ...made, a, posts, handedOff, settle, dms, replies }
  }

  it("a job handed off from a Slack thread posts its result there once, and the asker gets no DM", async () => {
    const t = await threadSetup("jobs-thread-finished")
    try {
      const job = await t.handedOff()
      const done = await t.settle(job.id, {
        status: "succeeded",
        body_md: "Reviewed the PR. Two findings.",
        result: {
          summary: "Reviewed acme/api#123: 2 findings, posted on the PR.",
          effects: [
            {
              kind: "pr",
              label: "acme/api#123",
              url: "https://github.com/acme/api/pull/123#issuecomment-55",
            },
          ],
        },
        // A report's own meta can neither move nor drop where the job was asked from.
        meta: { note: "runner meta", origin: { ...SLACK_ORIGIN, channel: "C_ELSEWHERE" } },
      })
      expect(t.posts).toHaveLength(1)
      const [post] = t.posts
      expect(post).toMatchObject({ channel: "C1", thread_ts: "100.1" })
      expect(post?.text.startsWith("<@U0ASKER> ")).toBe(true)
      expect(post?.text).toContain("Reviewed acme/api#123: 2 findings, posted on the PR.")
      expect(post?.text).toContain(
        "<https://github.com/acme/api/pull/123#issuecomment-55|acme/api#123>",
      )
      expect(post?.text).toContain(`<http://derive.test/tasks/${job.id}|Open in Derive>`)
      expect(await t.replies(job.id)).toEqual([
        expect.objectContaining({ announcement: "job.finished", status: "succeeded", ts: "300.1" }),
      ])
      // They read it in the thread; the bell still rings.
      expect(await t.dms()).toHaveLength(0)
      expect(await bells(t.app, ed.email)).toHaveLength(1)

      // Resent, the report lands nowhere; announced a second time, the marker holds.
      expect((await report(t.app, t.a.token, job.id, done)).status).toBe(409)
      const settled = await t.meta.getJob(job.id)
      if (!settled) throw new Error("no job")
      await notifyJob(
        { meta: t.meta, baseUrl: "http://derive.test", encryptionKey: "test-encryption-key" },
        settled,
      )
      expect(t.posts).toHaveLength(1)
      expect(await t.replies(job.id)).toHaveLength(1)
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it("a Slack-asked job that needs its asker, then finishes, is two replies in the thread", async () => {
    const t = await threadSetup("jobs-thread-needs")
    try {
      const job = await t.handedOff()
      await t.settle(job.id, {
        status: "needs_you",
        needs: { kind: "decision", question: "Post the findings as a blocking review?" },
      })
      expect(t.posts).toHaveLength(1)
      expect(t.posts[0]?.text).toContain("Post the findings as a blocking review?")
      expect(t.posts[0]?.text).toContain(`<http://derive.test/tasks/${job.id}|Answer in Derive>`)
      await t.app.request(`/v1/jobs/${job.id}/answer`, jsonAs(as(ed.email), { text: "Yes" }))
      await t.settle(job.id, { status: "succeeded", body_md: "Posted a blocking review." })
      expect(t.posts).toHaveLength(2)
      expect(t.posts[1]?.text).toContain("Posted a blocking review.")
      expect((await t.replies(job.id)).map((r) => (r as { status: string }).status)).toEqual([
        "needs_you",
        "succeeded",
      ])
      expect(await t.dms()).toHaveLength(0)
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it("a Slack-asked job that fails says why in the thread", async () => {
    const t = await threadSetup("jobs-thread-failed")
    try {
      const job = await t.handedOff()
      await t.settle(job.id, {
        status: "failed",
        result: { failure: { reason: "The PR branch was deleted.", retryable: false } },
      })
      expect(t.posts).toHaveLength(1)
      expect(t.posts[0]?.text).toContain("The PR branch was deleted.")
      expect(t.posts[0]?.text).toContain(`<http://derive.test/tasks/${job.id}|Open in Derive>`)
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it("a thread reply Slack refuses leaves no marker, and the asker's DM still goes", async () => {
    const t = await threadSetup("jobs-thread-refused", "refuse")
    try {
      const job = await t.handedOff()
      await t.settle(job.id, { status: "succeeded", body_md: "Reviewed." })
      expect(await t.replies(job.id)).toEqual([])
      const dms = await t.dms()
      expect(dms).toHaveLength(1)
      expect(dms[0]?.event_type).toBe("job.finished")
      expect(await bells(t.app, ed.email)).toHaveLength(1)
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it("a job asked inside Derive, from GitHub, or cancelled, posts nothing to Slack", async () => {
    const t = await threadSetup("jobs-thread-none")
    try {
      const plain = await t.handedOff(null)
      await t.settle(plain.id, { status: "succeeded", body_md: "Done." })
      expect(t.posts).toHaveLength(0)
      expect(await t.dms()).toHaveLength(1)
      expect((await t.meta.getJob(plain.id))?.meta_json ?? null).toBeNull()

      const github = await t.handedOff({
        kind: "github",
        requested_by: "octocat",
        repository: "acme/api",
        number: 123,
        delivery_id: "d1",
      })
      await t.settle(github.id, { status: "succeeded", body_md: "Reviewed." })
      expect(t.posts).toHaveLength(0)

      const dropped = await t.handedOff()
      await t.app.request(`/v1/jobs/${dropped.id}/cancel`, jsonAs(as(owner.email), {}))
      expect((await t.meta.getJob(dropped.id))?.status).toBe("cancelled")
      expect(t.posts).toHaveLength(0)
    } finally {
      vi.unstubAllGlobals()
    }
  })

  // THE PULL REQUEST COMMENT REPLY (docs/agent-dispatch.md §17): a job handed off from
  // "@derive review this" on a pull request appends its outcome to the one comment Derive
  // answered with, so the comment reads as the request's history.
  const PR_ORIGIN = {
    kind: "github",
    requested_by: "alice-gh",
    repository: "acme/api",
    number: 123,
    delivery_id: "dlv-1",
    comment_id: 501,
    ack_comment_id: 7001,
  }
  const STARTED =
    "Started **PR Review** on acme/api#123. I'll update this comment when it finishes."
  const commentSetup = async (name: string, edit: "ok" | "refuse" | "unreadable" = "ok") => {
    const made = await setup(name)
    const { app, meta } = made
    const { privateKey } = generateKeyPairSync("rsa", {
      modulusLength: 2048,
      privateKeyEncoding: { type: "pkcs1", format: "pem" },
      publicKeyEncoding: { type: "spki", format: "pem" },
    })
    await meta.setGithubApp({
      id: "default",
      app_id: "1",
      slug: "derive-test",
      client_id: "Iv1.x",
      client_secret: encryptSecret("cs", "test-encryption-key"),
      private_key: encryptSecret(privateKey, "test-encryption-key"),
      created_at: "2026-06-15T00:00:00.000Z",
    })
    await meta.createConnection({
      id: `cn_gh_${name}`,
      org_id: "default",
      user_id: owner.id,
      scope: "workspace",
      kind: "github_app",
      broker: "none",
      toolkit: "github",
      broker_ref: "55001",
      scopes_label: "acme",
      status: "active",
    })
    // Slack too, so the asker has a DM for the reply to stand in for.
    await meta.setSlackInstall({
      org_id: "default",
      team_id: "T1",
      team_name: "Team",
      bot_token: encryptSecret("xoxb-test", "test-encryption-key"),
      bot_user_id: "UBOT",
      created_at: new Date().toISOString(),
    })
    const calls: { method: string; path: string; body?: { body?: string } }[] = []
    vi.stubGlobal("fetch", async (url: string | URL | Request, init?: RequestInit) => {
      const path = new URL(String(url)).pathname
      const method = init?.method ?? "GET"
      if (path.endsWith("/access_tokens"))
        return Response.json(
          { token: "t", expires_at: new Date(Date.now() + 3_600_000).toISOString() },
          { status: 201 },
        )
      calls.push({ method, path, ...(init?.body ? { body: JSON.parse(String(init.body)) } : {}) })
      if (path === "/repos/acme/api/installation") return Response.json({ id: 55001 })
      if (path === "/repos/acme/api/issues/comments/7001" && method === "GET")
        return edit === "unreadable"
          ? new Response("unavailable", { status: 502 })
          : Response.json({ id: 7001, body: STARTED, user: { login: "derive-test[bot]" } })
      if (path === "/repos/acme/api/issues/comments/7001" && method === "PATCH")
        return edit === "refuse"
          ? Response.json({ message: "Resource not accessible by integration" }, { status: 403 })
          : Response.json({ id: 7001 })
      if (path === "/repos/acme/api/issues/123/comments" && method === "POST")
        return Response.json({ id: 7002 }, { status: 201 })
      if (path === "/repos/acme/api/issues/comments/7002" && method === "GET")
        return Response.json({
          id: 7002,
          body: "earlier outcome",
          user: { login: "derive-test[bot]" },
        })
      if (path === "/repos/acme/api/issues/comments/7002" && method === "PATCH")
        return Response.json({ id: 7002 })
      return Response.json({ ok: false, error: "unknown" })
    })
    const a = await createAgent(app, { name: "PR Review" })
    const handedOff = (origin: Record<string, unknown> = PR_ORIGIN) =>
      meta.createJob({
        id: newId("job"),
        org_id: "default",
        agent_id: a.id,
        kind: "ask",
        instruction: "Review https://github.com/acme/api/pull/123",
        asked_by: ed.id,
        meta_json: JSON.stringify({ repo: "acme/api@abc123", origin }),
      })
    const settle = async (jobId: string, body: Record<string, unknown>) => {
      const [p] = await pull(app, a)
      const sent = { started_at: p?.started_at ?? null, ...body }
      expect((await report(app, a.token, jobId, sent)).status).toBe(200)
      return sent
    }
    const writes = () => calls.filter((c) => c.method === "PATCH" || c.method === "POST")
    const replies = async (jobId: string) =>
      (JSON.parse((await meta.getJob(jobId))?.meta_json ?? "{}") as { origin_replies?: unknown[] })
        .origin_replies ?? []
    const dms = async () =>
      (await outbox(meta)).filter(
        (d) => d.kind === "slack_dm" && JSON.parse(d.payload).userId === ed.id,
      )
    return { ...made, a, calls, writes, handedOff, settle, replies, dms }
  }

  it("a job handed off from a pull request comment edits that comment with its outcome, once", async () => {
    const t = await commentSetup("jobs-pr-finished")
    try {
      const job = await t.handedOff()
      const done = await t.settle(job.id, {
        status: "succeeded",
        body_md: "Reviewed the PR.",
        result: {
          summary: "Two findings, posted on the PR. cc @acme/backend",
          effects: [
            {
              kind: "pr",
              label: "acme/api#123",
              url: "https://github.com/acme/api/pull/123#issuecomment-55",
            },
          ],
        },
      })
      const [edit, ...more] = t.writes()
      expect(more).toEqual([])
      expect(edit).toMatchObject({ method: "PATCH", path: "/repos/acme/api/issues/comments/7001" })
      const body = edit?.body?.body ?? ""
      // What started stays above how it ended: the comment reads as the request's history.
      expect(body.startsWith(`${STARTED}\n\n✅ **PR Review** finished: Two findings`)).toBe(true)
      // A mention in an agent's words never pages anybody in Derive's name.
      expect(body).toContain("cc @\u200bacme/backend")
      expect(body).toContain(
        "- [acme/api#123](https://github.com/acme/api/pull/123#issuecomment-55)",
      )
      expect(body).toContain(`[Open in Derive](http://derive.test/tasks/${job.id})`)
      expect(await t.replies(job.id)).toEqual([
        expect.objectContaining({ announcement: "job.finished", status: "succeeded", ts: "7001" }),
      ])
      // They read it on the pull request; the bell still rings.
      expect(await t.dms()).toHaveLength(0)

      expect((await report(t.app, t.a.token, job.id, done)).status).toBe(409)
      const settled = await t.meta.getJob(job.id)
      if (!settled) throw new Error("no job")
      await notifyJob(
        { meta: t.meta, baseUrl: "http://derive.test", encryptionKey: "test-encryption-key" },
        settled,
      )
      expect(t.writes()).toHaveLength(1)
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it("a pull request comment GitHub will not let Derive edit is replaced once, and the new one is edited", async () => {
    const t = await commentSetup("jobs-pr-refused", "refuse")
    try {
      const job = await t.handedOff()
      await t.settle(job.id, {
        status: "needs_you",
        needs: { kind: "decision", question: "Post the findings as a blocking review?" },
      })
      const [posted, ...more] = t.writes().filter((c) => c.method === "POST")
      expect(more).toEqual([])
      expect(posted?.path).toBe("/repos/acme/api/issues/123/comments")
      expect(posted?.body?.body).toContain("❓ **PR Review** needs you: Post the findings")
      // The new comment is the one later outcomes edit.
      expect(jobOriginOf((await t.meta.getJob(job.id))?.meta_json)).toMatchObject({
        ack_comment_id: 7002,
      })
      await t.app.request(`/v1/jobs/${job.id}/answer`, jsonAs(as(ed.email), { text: "Yes" }))
      await t.settle(job.id, {
        status: "failed",
        result: { failure: { reason: "The PR branch was deleted.", retryable: false } },
      })
      const last = t.writes().at(-1)
      expect(t.writes().filter((c) => c.method === "POST")).toHaveLength(1)
      expect(last).toMatchObject({ method: "PATCH", path: "/repos/acme/api/issues/comments/7002" })
      expect(last?.body?.body).toContain(
        "earlier outcome\n\n❌ **PR Review** failed: The PR branch was deleted.",
      )
      expect((await t.replies(job.id)).map((r) => (r as { ts: string }).ts)).toEqual([
        "7002",
        "7002",
      ])
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it("a pull request comment GitHub cannot show just now is not replaced; the asker's DM goes", async () => {
    const t = await commentSetup("jobs-pr-unreadable", "unreadable")
    try {
      const job = await t.handedOff()
      await t.settle(job.id, { status: "succeeded", body_md: "Reviewed." })
      expect(t.writes()).toEqual([])
      expect(await t.replies(job.id)).toEqual([])
      expect(await t.dms()).toHaveLength(1)
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it("a job from a GitHub automation, with no comment of Derive's, writes nothing to GitHub", async () => {
    const t = await commentSetup("jobs-pr-automation")
    try {
      const { comment_id: _c, ack_comment_id: _a, ...automation } = PR_ORIGIN
      const job = await t.handedOff(automation)
      await t.settle(job.id, { status: "succeeded", body_md: "Reviewed." })
      expect(t.calls).toEqual([])
      expect(await t.replies(job.id)).toEqual([])
      expect(await t.dms()).toHaveLength(1)
    } finally {
      vi.unstubAllGlobals()
    }
  })
})

describe("jobs: the monthly model budget", () => {
  const limitTo = (meta: ReturnType<typeof makeAuthedApp>["meta"], monthlyMicroUsd: number) =>
    meta.createPlan({
      id: newId("plan"),
      org_id: "default",
      user_id: null,
      kind: "model",
      provider: "anthropic",
      secret_enc: "enc",
      limits: JSON.stringify({ monthlyMicroUsd }),
    })

  const lastMessage = async (meta: ReturnType<typeof makeAuthedApp>["meta"], id: string) =>
    (await meta.listJobMessages(id)).at(-1)?.body_md

  it("a workspace past its month refuses new work, and held work says why and waits", async () => {
    const { app, meta } = await setup("jobs-budget")
    const a = await createAgent(app, { schedule: { cron: "* * * * *", instruction: "Tick" } })
    const done = (await (await ask(app, ed.email, a.id, "before the limit")).json()) as {
      id: string
    }
    const [p] = await pull(app, a)
    await report(app, a.token, done.id, { started_at: p?.started_at, status: "succeeded" })
    await meta.addJobCost(done.id, 5_000)
    const waiting = (await (await ask(app, ed.email, a.id, "queued before the limit")).json()) as {
      id: string
    }
    const plan = await limitTo(meta, 1_000)

    const refused = await ask(app, ed.email, a.id, "after the limit")
    expect(refused.status).toBe(402)
    expect(((await refused.json()) as { error: string }).error).toMatch(/monthly model budget/)
    // A follow-up that would reopen a settled job is new work too.
    const followUp = await app.request(
      `/v1/jobs/${done.id}/messages`,
      jsonAs(as(ed.email), { body_md: "one more thing" }),
    )
    expect(followUp.status).toBe(402)
    // The queued job waits rather than running, and says so once however often it is pulled.
    expect(await pull(app, a)).toEqual([])
    expect(await pull(app, a)).toEqual([])
    expect(await lastMessage(meta, waiting.id)).toBe(HELD_FOR_BUDGET)
    expect(
      (await meta.listJobMessages(waiting.id)).filter((m) => m.body_md === HELD_FOR_BUDGET),
    ).toHaveLength(1)
    // A schedule window opens its job, held and saying so.
    const later = new Date(Date.now() + 2 * 60_000)
    expect((await jobTick({ meta }, later)).materialized).toBe(1)
    const [scheduled] = await meta.listJobs({
      orgId: "default",
      agentId: a.id,
      kind: ["scheduled"],
    })
    expect(scheduled?.status).toBe("queued")
    expect(await lastMessage(meta, scheduled?.id ?? "")).toBe(HELD_FOR_BUDGET)

    await meta.deletePlan(plan.id, "default")
    const [resumed] = await pull(app, a)
    expect(resumed?.id).toBe(waiting.id)
    // The note was for the people watching; the runner's transcript is only what was said.
    const said = (resumed?.messages as { body_md: string }[]).map((m) => m.body_md)
    expect(said).toEqual(["queued before the limit"])
  })

  it("a personal limit counts only the spend that bills that person", async () => {
    const { app, meta } = await setup("jobs-budget-personal")
    const owners = await createAgent(app)
    const edsAgent = (await (
      await app.request("/v1/agents", jsonAs(as(ed.email), { name: "Ed's own" }))
    ).json()) as { id: string }
    // The owner's agent spent well past what Ed allows himself.
    const big = (await (await ask(app, ed.email, owners.id, "big")).json()) as { id: string }
    await meta.addJobCost(big.id, 50_000)
    await meta.createPlan({
      id: newId("plan"),
      org_id: "default",
      user_id: ed.id,
      kind: "model",
      provider: "anthropic",
      secret_enc: "enc",
      limits: JSON.stringify({ monthlyMicroUsd: 1_000 }),
    })
    // Ed's own agent bills Ed: none of that spend was his.
    const mine = await ask(app, ed.email, edsAgent.id, "mine")
    expect(mine.status).toBe(201)
    await meta.addJobCost(((await mine.json()) as { id: string }).id, 2_000)
    // Now his own is spent; the owner's agent bills the owner, who has no limit.
    expect((await ask(app, ed.email, edsAgent.id, "again")).status).toBe(402)
    expect((await ask(app, ed.email, owners.id, "theirs")).status).toBe(201)
  })
})

describe("jobs: which account a job runs with", () => {
  it("saves and reconnects a private Codex login for an owner runner without compute", async () => {
    const runtimeFetch = vi.fn<typeof fetch>()
    const { app, meta } = await setup("jobs-codex-login", { runtimeFetch })
    const save = (who: string, input: Record<string, unknown>) =>
      app.request("/v1/accounts", jsonAs(as(who), { provider: "codex", kind: "login", ...input }))
    const login = (value: string) => JSON.stringify({ tokens: { access_token: value } })
    const secret = login("test-codex-login-value")
    expect((await save(owner.email, { secret: "not a login file" })).status).toBe(400)
    expect((await save(owner.email, { secret: JSON.stringify({ tokens: {} }) })).status).toBe(400)
    const created = await save(owner.email, { secret, name: "Work" })
    expect(created.status).toBe(201)
    const account = (await created.json()) as { id: string }
    expect(account).toMatchObject({
      provider: "codex",
      kind: "login",
      status: "not_checked",
      mine: true,
      shared: false,
      name: "Work",
    })
    expect(JSON.stringify(account)).not.toContain("test-codex-login-value")
    const stored = await meta.getAccount(account.id)
    expect(stored?.user_id).toBe(owner.id)
    expect(stored?.secret_enc).not.toContain("test-codex-login-value")
    expect(decryptSecret(stored?.secret_enc ?? "", "test-encryption-key")).toBe(secret)
    const agent = await createAgent(app, { provider: "codex", account_id: account.id })
    await meta.updateAccount(account.id, "default", { status: "needs_attention" })
    const replacement = { account_id: account.id, secret: login("test-codex-reconnected") }
    expect((await save(ed.email, replacement)).status).toBe(404)
    expect(
      (
        await save(owner.email, {
          account_id: account.id,
          provider: "claude",
          kind: "api_key",
          secret: "different-provider",
        })
      ).status,
    ).toBe(400)
    expect((await meta.getAccount(account.id))?.secret_enc).toBe(stored?.secret_enc)
    const reconnected = await save(owner.email, replacement)
    expect(reconnected.status).toBe(201)
    expect(await reconnected.json()).toMatchObject({ ...account, status: "not_checked" })
    const list = async (who: string) =>
      (await app.request("/v1/accounts", { headers: as(who) })).json()
    expect(await list(owner.email)).toEqual({ accounts: [account] })
    expect(await list(ed.email)).toEqual({ accounts: [] })
    expect((await ask(app, owner.email, agent.id, "run")).status).toBe(201)
    const [job] = await pull(app, agent)
    if (!job) throw new Error("no job pulled")
    const resolved = await app.request(
      `/v1/jobs/${job.id}/account?claim=${encodeURIComponent(job.started_at)}`,
      { headers: bearer(agent.token) },
    )
    expect(await resolved.json()).toMatchObject({
      source: "agent",
      credential: { kind: "login", value: replacement.secret },
    })
    expect(runtimeFetch).not.toHaveBeenCalled()
  })

  it("marks only the Codex account version used by successful work ready", async () => {
    const { app, meta } = await setup("jobs-account-ready")
    const save = async (value: string, account_id?: string) => {
      const res = await app.request(
        "/v1/accounts",
        jsonAs(as(owner.email), {
          account_id,
          provider: "codex",
          kind: "login",
          secret: JSON.stringify({ tokens: { access_token: value } }),
        }),
      )
      expect(res.status).toBe(201)
      return (await res.json()) as { id: string }
    }
    const account = await save("test-codex-initial")
    const other = await save("test-codex-other")
    const agent = await createAgent(app, { provider: "codex", account_id: account.id })
    const run = async () => {
      await ask(app, owner.email, agent.id, "run")
      const [job] = await pull(app, agent)
      if (!job) throw new Error("no job pulled")
      const response = await app.request(`/v1/jobs/${job.id}/account`, {
        headers: { ...bearer(agent.token), "x-derive-claim": job.started_at },
      })
      const { account_id, credential_version } = (await response.json()) as {
        account_id: string
        credential_version: string
      }
      expect(account_id).toBe(account.id)
      return (status: string, fields = { account_id, credential_version }) =>
        report(app, agent.token, job.id, { status, started_at: job.started_at, ...fields })
    }

    const failed = await run()
    expect((await failed("failed")).status).toBe(200)
    expect((await meta.getAccount(account.id))?.status).toBe("not_checked")
    const stale = await run()
    await save("test-codex-replacement", account.id)
    expect((await stale("succeeded")).status).toBe(200)
    expect((await meta.getAccount(account.id))?.status).toBe("not_checked")
    const wrong = await run()
    expect(
      (
        await wrong("succeeded", {
          account_id: other.id,
          credential_version: sha256((await meta.getAccount(other.id))?.secret_enc ?? ""),
        })
      ).status,
    ).toBe(200)
    expect((await meta.getAccount(other.id))?.status).toBe("not_checked")
    const current = await run()
    expect((await current("progress")).status).toBe(200)
    expect((await meta.getAccount(account.id))?.status).toBe("not_checked")
    expect((await current("succeeded")).status).toBe(200)
    expect((await meta.getAccount(account.id))?.status).toBe("ready")
    expect((await meta.getAccount(other.id))?.status).toBe("not_checked")
  })

  it("does not replace a private credential after the account becomes shared during reconnect", async () => {
    const { app, meta } = await setup("jobs-account-share-race")
    const original = { provider: "codex", kind: "api_key", secret: "original-test-value" }
    const created = await app.request("/v1/accounts", jsonAs(as(owner.email), original))
    expect(created.status).toBe(201)
    const { id } = (await created.json()) as { id: string }
    const before = await meta.getAccount(id)
    const shareBeforeWrite = async (...args: Parameters<typeof meta.updateAccount>) => {
      const shared = await app.request(
        `/v1/accounts/${id}`,
        jsonAs(as(owner.email), { shared: true }, "PATCH"),
      )
      expect(shared.status).toBe(200)
      return meta.updateAccount(...args)
    }
    const reconnect = await setup("jobs-account-reconnect-race", {
      meta: new Proxy(meta, {
        get: (target, key, receiver) =>
          key === "updateAccount" ? shareBeforeWrite : Reflect.get(target, key, receiver),
      }),
    })
    const response = await reconnect.app.request(
      "/v1/accounts",
      jsonAs(as(owner.email), { ...original, account_id: id, secret: "private-replacement" }),
    )
    expect(response.status).toBe(409)
    const stale = await app.request(
      "/v1/accounts",
      jsonAs(as(owner.email), {
        ...original,
        account_id: id,
        shared: false,
        secret: "private-replacement",
      }),
    )
    expect(stale.status).toBe(409)
    const after = await meta.getAccount(id)
    expect(after?.user_id).not.toBe(owner.id)
    expect(after?.secret_enc).toBe(before?.secret_enc)
  })

  it("an owner-machine job never runs on a teammate's key; shared, then assigned accounts cover it", async () => {
    const { app } = await setup("jobs-accounts")
    const a = await createAgent(app)
    const addAccount = async (who: string, body: Record<string, unknown>) => {
      const res = await app.request(
        "/v1/accounts",
        jsonAs(as(who), { provider: "claude", kind: "api_key", ...body }),
      )
      expect(res.status).toBe(201)
      return (await res.json()) as { id: string; hint: string }
    }
    // A shared account needs an owner.
    expect(
      (
        await app.request(
          "/v1/accounts",
          jsonAs(as(ed.email), {
            provider: "claude",
            kind: "api_key",
            secret: "sk-shared-0000",
            shared: true,
          }),
        )
      ).status,
    ).toBe(403)
    await addAccount(owner.email, { secret: "sk-shared-1111", shared: true })
    const mine = await addAccount(ed.email, { secret: "sk-ed-2222" })
    expect(mine.hint).toBe("…2222")

    const job = (await (await ask(app, ed.email, a.id, "use my key")).json()) as { id: string }
    const [p] = await pull(app, a)
    const credFor = async () =>
      (await (
        await app.request(
          `/v1/jobs/${job.id}/account?claim=${encodeURIComponent(p?.started_at ?? "")}`,
          {
            headers: bearer(a.token),
          },
        )
      ).json()) as {
        credential: { value: string } | null
        source: string
      }
    // The agent runs on its creator's machine, so Ed's own key never leaves for it: whoever
    // runs a job holds its credential. The shared account covers Ed's ask.
    expect(await credFor()).toMatchObject({
      credential: { value: "sk-shared-1111" },
      source: "pool",
    })
    const accounts = (await (
      await app.request("/v1/accounts", { headers: as(ed.email) })
    ).json()) as {
      accounts: { id: string; mine: boolean; shared: boolean }[]
    }
    expect(accounts.accounts.filter((x) => x.shared)).toHaveLength(1)
    expect(accounts.accounts.find((x) => x.mine)?.id).toBe(mine.id)

    // Its manager assigns their own account; a teammate's cannot be assigned.
    const own = await addAccount(owner.email, { secret: "sk-owner-3333" })
    const edsSecond = await addAccount(ed.email, { secret: "sk-ed-4444" })
    const patch = (body: Record<string, unknown>) =>
      app.request(`/v1/agents/${a.id}`, { ...jsonAs(as(owner.email), body), method: "PATCH" })
    expect((await patch({ account_id: edsSecond.id })).status).toBe(400)
    expect((await patch({ account_id: own.id })).status).toBe(200)
    expect(await credFor()).toMatchObject({
      credential: { value: "sk-owner-3333" },
      source: "agent",
    })
    // Only the runner holding the job can read it.
    expect(
      (await app.request(`/v1/jobs/${job.id}/account`, { headers: as(owner.email) })).status,
    ).toBe(401)
  })

  it("a Claude token runs as what its prefix says it is, whichever kind was picked", async () => {
    const { app, meta } = await setup("jobs-accounts-kind")
    // A setup token pasted under "API key" is stored as the OAuth token it is.
    const pasted = (await (
      await app.request(
        "/v1/accounts",
        jsonAs(as(owner.email), {
          provider: "claude",
          kind: "api_key",
          secret: "sk-ant-oat01-setup-fixture",
        }),
      )
    ).json()) as { id: string; kind: string }
    expect(pasted.kind).toBe("oauth")
    await app.request(`/v1/accounts/${pasted.id}`, { method: "DELETE", headers: as(owner.email) })

    // One saved before that, under the wrong kind, reaches the runner as OAuth and is fixed.
    const stale = await meta.createAccount({
      id: newId("acct"),
      org_id: "default",
      user_id: owner.id,
      provider: "claude",
      kind: "api_key",
      secret_enc: encryptSecret("sk-ant-oat01-stale-fixture", "test-encryption-key"),
    })
    const a = await createAgent(app)
    expect((await ask(app, owner.email, a.id, "run")).status).toBe(201)
    const [job] = await pull(app, a)
    if (!job) throw new Error("no job pulled")
    const cred = await (
      await app.request(`/v1/jobs/${job.id}/account?claim=${encodeURIComponent(job.started_at)}`, {
        headers: bearer(a.token),
      })
    ).json()
    expect(cred).toMatchObject({
      credential: { kind: "oauth", value: "sk-ant-oat01-stale-fixture" },
    })
    expect((await meta.getAccount(stale.id))?.kind).toBe("oauth")
  })

  it("an account carries the name its owner gives it, and only they (or an owner, for a shared one) rename it", async () => {
    const { app } = await setup("jobs-accounts-names")
    const add = async (who: string, body: Record<string, unknown>) =>
      (await (
        await app.request(
          "/v1/accounts",
          jsonAs(as(who), { provider: "claude", kind: "oauth", ...body }),
        )
      ).json()) as { id: string; name: string | null }
    const rename = (who: string, id: string, name: string | null) =>
      app.request(`/v1/accounts/${id}`, { ...jsonAs(as(who), { name }), method: "PATCH" })
    const work = await add(ed.email, { secret: "sk-ant-oat-work-1111", name: "  Work Max  " })
    expect(work.name).toBe("Work Max")
    const shared = await add(owner.email, { secret: "sk-shared-2222", shared: true })
    expect(shared.name).toBeNull()

    const renamed = await rename(ed.email, work.id, "Automations")
    expect(((await renamed.json()) as { name: string }).name).toBe("Automations")
    // Blank clears it back to the provider name.
    expect(
      ((await (await rename(ed.email, work.id, " ")).json()) as { name: null }).name,
    ).toBeNull()
    // Not a teammate's personal account, and a shared one needs a workspace owner.
    expect((await rename(owner.email, work.id, "Mine now")).status).toBe(404)
    expect((await rename(ed.email, shared.id, "Ed's")).status).toBe(404)
    expect((await rename(owner.email, shared.id, "Team")).status).toBe(200)

    // An owner shares their own account with the workspace; a member cannot share theirs.
    const share = (who: string, id: string) =>
      app.request(`/v1/accounts/${id}`, { ...jsonAs(as(who), { shared: true }), method: "PATCH" })
    expect((await share(ed.email, work.id)).status).toBe(403)
    const plan = await add(owner.email, { secret: "sk-ant-oat-plan-3333" })
    const sharedPlan = await share(owner.email, plan.id)
    expect(await sharedPlan.json()).toMatchObject({ id: plan.id, shared: true, mine: false })
    // A teammate now sees it, and still cannot rename it.
    const edsList = (await (
      await app.request("/v1/accounts", { headers: as(ed.email) })
    ).json()) as { accounts: { id: string; shared: boolean }[] }
    expect(edsList.accounts).toContainEqual(expect.objectContaining({ id: plan.id, shared: true }))
    expect((await rename(ed.email, plan.id, "Ed's")).status).toBe(404)
  })

  it("a removed member's key stops paying for their agent's jobs", async () => {
    const { app, meta } = await setup("jobs-accounts-leaver")
    const add = async (who: string, body: Record<string, unknown>) =>
      (await (
        await app.request(
          "/v1/accounts",
          jsonAs(as(who), { provider: "claude", kind: "api_key", ...body }),
        )
      ).json()) as { id: string }
    await add(owner.email, { secret: "sk-shared-1111", shared: true })
    const edsKey = await add(ed.email, { secret: "sk-ed-secret-2222" })
    // The list carries a hint, never the secret or its ciphertext.
    const listed = await (await app.request("/v1/accounts", { headers: as(ed.email) })).text()
    expect(listed).toContain("…2222")
    expect(listed).not.toContain("sk-ed-secret")
    expect(listed).not.toContain("secret_enc")

    const edsAgent = (await (
      await app.request("/v1/agents", jsonAs(as(ed.email), { name: "Ed's helper" }))
    ).json()) as { id: string; token: string }
    await app.request(`/v1/agents/${edsAgent.id}`, {
      ...jsonAs(as(ed.email), { account_id: edsKey.id }),
      method: "PATCH",
    })
    // A teammate asks Ed's agent, and Ed asks it something too.
    const job = (await (await ask(app, owner.email, edsAgent.id, "use Ed's key")).json()) as {
      id: string
    }
    const edsAsk = (await (await ask(app, ed.email, edsAgent.id, "mine")).json()) as {
      id: string
    }
    const waiting = (await (await ask(app, owner.email, edsAgent.id, "later")).json()) as {
      id: string
    }
    const [held] = await pull(app, edsAgent)
    expect(held).toBeDefined()
    const credFor = (headers: Record<string, string>) =>
      app.request(
        `/v1/jobs/${held?.id}/account?claim=${encodeURIComponent(held?.started_at ?? "")}`,
        { headers },
      )
    expect(await (await credFor(bearer(edsAgent.token))).json()).toMatchObject({
      credential: { value: "sk-ed-secret-2222" },
      source: "agent",
    })

    expect(
      (
        await app.request(`/v1/workspace/members/${ed.id}`, {
          method: "DELETE",
          headers: as(owner.email),
        })
      ).status,
    ).toBe(204)
    expect(await meta.getAccount(edsKey.id)).toBeNull()
    // The agent's key acted for Ed, so it now authenticates nobody: no key to read, no work
    // to pull, nothing to publish.
    expect((await credFor(bearer(edsAgent.token))).status).toBe(401)
    // An anonymous write is turned away before any route (403); a read says 401.
    expect([401, 403]).toContain(
      (await app.request(`/v1/agents/${edsAgent.id}/pull`, jsonAs(bearer(edsAgent.token), {})))
        .status,
    )
    expect([401, 403]).toContain(
      (await publishAs(app, "<h1>after</h1>", { title: "After" }, bearer(edsAgent.token))).status,
    )
    // Their agent is paused. The job they asked is cancelled, and so are a teammate's jobs on
    // it, waiting or running (its runner's key is dead, so it could only lapse), each saying why.
    const agentNow = (await (
      await app.request(`/v1/agents/${edsAgent.id}`, { headers: as(owner.email) })
    ).json()) as { paused: boolean }
    expect(agentNow.paused).toBe(true)
    expect((await meta.getJob(edsAsk.id))?.status).toBe("cancelled")
    const told = (await (
      await app.request(`/v1/jobs/${waiting.id}`, { headers: as(owner.email) })
    ).json()) as { status: string; messages: { body_md: string }[] }
    expect(told.status).toBe("cancelled")
    expect(told.messages.at(-1)?.body_md).toBe(OWNER_LEFT)
    expect((await meta.getJob(job.id))?.status).toBe("cancelled")
  })

  it("a deleted account's agent keys stop working, though the agents lose their creator", async () => {
    const { app, meta } = await setup("jobs-accounts-deleted")
    const edsAgent = (await (
      await app.request("/v1/agents", jsonAs(as(ed.email), { name: "Ed's runner" }))
    ).json()) as { id: string; token: string }
    const asked = (await (await ask(app, owner.email, edsAgent.id, "go")).json()) as { id: string }
    expect((await pull(app, edsAgent))[0]?.id).toBe(asked.id)
    // The path the auth layer's delete-user hook takes.
    await purgeUserDataAndSyncSeats(meta, undefined, ed.id)
    expect(await meta.getAgent(edsAgent.id)).toMatchObject({ created_by: null })
    const key = bearer(edsAgent.token)
    expect((await app.request(`/v1/jobs/${asked.id}/work`, { headers: key })).status).toBe(401)
    expect([401, 403]).toContain(
      (await app.request(`/v1/agents/${edsAgent.id}/pull`, jsonAs(key, {}))).status,
    )
    expect([401, 403]).toContain(
      (await publishAs(app, "<h1>after</h1>", { title: "After" }, key)).status,
    )
    expect((await meta.getJob(asked.id))?.status).toBe("cancelled")
  })

  it("an agent's tools run on its creator's personal broker plan", async () => {
    const { app, meta } = await setup("jobs-broker-plan")
    const attached = await app.request(
      "/v1/plans",
      jsonAs(as(owner.email), { kind: "broker", provider: "composio", secret: "ck-owner-plan" }),
    )
    expect(attached.status).toBe(201)
    await meta.createConnection({
      id: "cn_owner_gmail",
      org_id: "default",
      user_id: owner.id,
      kind: "oauth",
      broker: "composio",
      toolkit: "gmail",
      broker_ref: "ca_owner_gmail",
      status: "active",
    })
    const a = await createAgent(app, { connection_ids: ["cn_owner_gmail"] })
    await ask(app, ed.email, a.id, "triage the inbox")
    const keys: (string | null)[] = []
    const real = globalThis.fetch
    vi.stubGlobal("fetch", async (url: string | URL | Request, init?: RequestInit) => {
      if (!String(url).includes("composio.dev")) return real(url, init)
      keys.push(new Headers(init?.headers).get("x-api-key"))
      return new Response(JSON.stringify({ items: [{ name: "GMAIL_LIST", description: "" }] }), {
        headers: { "content-type": "application/json" },
      })
    })
    try {
      const [j] = await pull(app, a)
      expect((j?.tools as { ref: string }[]).map((t) => t.ref)).toContain("ca_owner_gmail")
    } finally {
      vi.unstubAllGlobals()
    }
    expect(keys).toContain("ck-owner-plan")
  })
})

describe("jobs: the CLI runner (derive runner serve --agent)", () => {
  // These cases inject model replies. Supply the harness version that preflight checks,
  // so they do not depend on a model CLI installed on the CI machine.
  const harness = join(mkdtempSync(join(tmpdir(), "derive-runner-version-")), "claude")
  writeFileSync(harness, "#!/bin/sh\nprintf '1.0.0\\n'\n")
  chmodSync(harness, 0o755)
  const runnerFor = (app: App, agent: { id: string; token: string }, extra = {}) => {
    const cfg = loadJobRunnerConfig(
      {},
      {
        agent: agent.id,
        token: agent.token,
        server: "http://derive.test",
        "claude-bin": harness,
        ...extra,
      },
    )
    return {
      cfg,
      client: new JobClient(cfg, (url, init) => Promise.resolve(app.request(url, init))),
    }
  }

  it("drains the agent's queue through pull and report", async () => {
    const { app } = await setup("jobs-cli-drain")
    const agent = await createAgent(app)
    const res = await ask(app, ed.email, agent.id, "Count the signups")
    const job = (await res.json()) as { id: string }
    const { cfg, client } = runnerFor(app, agent, { mock: "true" })
    expect(await jobDrainPass(cfg, client)).toEqual({ served: 1, failed: 0, considered: 1 })
    const done = (await (
      await app.request(`/v1/jobs/${job.id}`, { headers: as(ed.email) })
    ).json()) as {
      status: string
      report_short_id: string | null
      messages: { author_kind: string; body_md: string }[]
    }
    expect(done.status).toBe("succeeded")
    expect(done.messages.at(-1)?.author_kind).toBe("agent")
    // Routine answers stay on the task, without an automatic report artifact.
    expect(done.report_short_id).toBeNull()

    // A follow-up reopens the same task.
    await app.request(
      `/v1/jobs/${job.id}/messages`,
      jsonAs(as(ed.email), { body_md: "And last week?" }),
    )
    expect(await jobDrainPass(cfg, client)).toMatchObject({ served: 1 })
    const again = (await (
      await app.request(`/v1/jobs/${job.id}`, { headers: as(ed.email) })
    ).json()) as { report_short_id: string | null }
    expect(again.report_short_id).toBeNull()
  })

  it("a report must be a page the agent made, not a teammate's", async () => {
    const { app } = await setup("jobs-report-owner")
    const agent = await createAgent(app)
    const theirs = (await (
      await publishAs(app, "# Ed's private notes", {}, as(ed.email))
    ).json()) as {
      short_id: string
    }
    const job = (await (await ask(app, ed.email, agent.id, "Go")).json()) as { id: string }
    const [p] = await pull(app, agent)
    const res = await app.request(
      `/v1/jobs/${job.id}/report`,
      jsonAs(bearer(agent.token), {
        started_at: p?.started_at,
        status: "succeeded",
        report_short_id: theirs.short_id,
      }),
    )
    expect(res.status).toBe(400)
  })

  it("runs with its creator's account, and a retryable failure goes back in the queue", async () => {
    const { app } = await setup("jobs-cli-account")
    const agent = await createAgent(app)
    await app.request(
      "/v1/accounts",
      jsonAs(as(owner.email), {
        provider: "claude",
        kind: "api_key",
        secret: "sk-ant-own-0001234",
      }),
    )
    const job = (await (await ask(app, ed.email, agent.id, "Go")).json()) as { id: string }
    const { cfg, client } = runnerFor(app, agent)
    const [pulled] = (await client.pull()).jobs
    if (!pulled) throw new Error("nothing pulled")
    let sawEnv: Record<string, string> = {}
    const out = await serveJob(client, pulled, cfg, {
      runAgent: async (_p, opts) => {
        sawEnv = opts.env as Record<string, string>
        return { ok: false, error: "provider overloaded", retryable: true }
      },
    })
    expect(out).toBe("failed")
    expect(sawEnv.ANTHROPIC_API_KEY).toBe("sk-ant-own-0001234")
    // The model never inherits the agent's key.
    expect(sawEnv.DERIVE_TOKEN).toBeUndefined()
    const after = (await (
      await app.request(`/v1/jobs/${job.id}`, { headers: as(ed.email) })
    ).json()) as {
      status: string
      attempt: number
    }
    expect(after).toMatchObject({ status: "queued", attempt: 1 })
  })

  it("a machine check that fails ends the task before any model runs; effort reaches the harness", async () => {
    const { app } = await setup("jobs-cli-machine-check")
    const agent = await createAgent(app, {
      effort: "medium",
      sandbox: { check: "echo 'no checkout at ~/app'; exit 3" },
    })
    const shown = (await (
      await app.request(`/v1/agents/${agent.id}`, { headers: as(owner.email) })
    ).json()) as { effort: string | null; sandbox: Record<string, unknown> }
    expect(shown).toMatchObject({
      effort: "medium",
      sandbox: { check: "echo 'no checkout at ~/app'; exit 3" },
    })
    const job = (await (await ask(app, ed.email, agent.id, "Go")).json()) as { id: string }
    const { cfg, client } = runnerFor(app, agent)
    const [pulled] = (await client.pull()).jobs
    if (!pulled) throw new Error("nothing pulled")
    expect(pulled.execution).toMatchObject({ effort: "medium" })
    let modelRan = false
    const out = await serveJob(client, pulled, cfg, {
      runAgent: async () => {
        modelRan = true
        return { ok: true, answer: { body_md: "done", escalate: false } }
      },
    })
    expect(out).toBe("failed")
    expect(modelRan).toBe(false)
    const after = (await (
      await app.request(`/v1/jobs/${job.id}`, { headers: as(ed.email) })
    ).json()) as { status: string; messages: { body_md: string }[] }
    expect(after.status).toBe("failed")
    expect(after.messages.at(-1)?.body_md).toContain("The machine is not ready")
    expect(after.messages.at(-1)?.body_md).toContain("no checkout at ~/app")

    // A passing check lets the same agent's next task run with its effort.
    await app.request(
      `/v1/agents/${agent.id}`,
      jsonAs(as(owner.email), { sandbox: { check: "true" } }, "PATCH"),
    )
    await ask(app, ed.email, agent.id, "Go again")
    const [next] = (await client.pull()).jobs
    if (!next) throw new Error("nothing pulled")
    let effort: unknown = null
    expect(
      await serveJob(client, next, cfg, {
        runAgent: async (_p, opts) => {
          effort = opts.effort
          return { ok: true, answer: { body_md: "done", escalate: false } }
        },
      }),
    ).toBe("succeeded")
    expect(effort).toBe("medium")
  })

  it("a report's local screenshots are staged as assets, so the published page shows them", async () => {
    const { app } = await setup("jobs-cli-report-images")
    const agent = await createAgent(app)
    await ask(app, ed.email, agent.id, "Check the page and show me")
    const cwd = mkdtempSync(join(tmpdir(), "jobs-cli-images-"))
    mkdirSync(join(cwd, "qa", "shots"), { recursive: true })
    writeFileSync(
      join(cwd, "qa", "shots", "home.png"),
      Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
        "base64",
      ),
    )
    writeFileSync(
      join(cwd, "qa", "report.html"),
      '<h1>PASS</h1><img src="shots/home.png" alt="Home"><img src="https://example.test/x.png">',
    )
    const { cfg, client } = runnerFor(app, agent, { cwd })
    const [pulled] = (await client.pull()).jobs
    if (!pulled) throw new Error("nothing pulled")
    expect(
      await serveJob(client, pulled, cfg, {
        runAgent: async () => ({
          ok: true,
          answer: {
            body_md: "PASS",
            escalate: false,
            artifact: { title: "Proof", path: "qa/report.html" },
          },
        }),
      }),
    ).toBe("succeeded")
    const done = (await (
      await app.request(`/v1/jobs/${pulled.id}`, { headers: as(ed.email) })
    ).json()) as { result: { effects?: { ref: string }[] }; messages: { body_md: string }[] }
    const ref = done.result.effects?.[0]?.ref
    expect(ref).toBeTruthy()
    const page = await (
      await app.request(`/v1/artifacts/${ref}/content`, { headers: as(owner.email) })
    ).text()
    expect(page).not.toContain('src="shots/home.png"')
    expect(page).toMatch(/src="[^"]*\/blob\/[0-9a-f]{64}/)
    // Remote images are left alone.
    expect(page).toContain('src="https://example.test/x.png"')
    expect(done.messages.at(-1)?.body_md).not.toContain("could not be attached")
  })

  it("with no stored account, a laptop runner uses its own model login; opted out, it fails plainly", async () => {
    const { app } = await setup("jobs-cli-noaccount")
    const agent = await createAgent(app)
    // Default: the job runs on whatever login this machine's model CLI has, from this shell.
    const first = (await (await ask(app, ed.email, agent.id, "Go")).json()) as { id: string }
    const { cfg, client } = runnerFor(app, agent)
    const [pulled] = (await client.pull()).jobs
    if (!pulled) throw new Error("nothing pulled")
    const before = process.env.ANTHROPIC_API_KEY
    process.env.ANTHROPIC_API_KEY = "sk-ant-local-shell"
    let sawEnv: Record<string, string> = {}
    try {
      expect(
        await serveJob(client, pulled, cfg, {
          runAgent: async (_p, opts) => {
            sawEnv = opts.env as Record<string, string>
            return { ok: true, answer: { body_md: "done locally" } }
          },
        }),
      ).toBe("succeeded")
    } finally {
      if (before === undefined) delete process.env.ANTHROPIC_API_KEY
      else process.env.ANTHROPIC_API_KEY = before
    }
    expect(sawEnv.ANTHROPIC_API_KEY).toBe("sk-ant-local-shell")
    expect(sawEnv.DERIVE_TOKEN).toBeUndefined()
    void first

    // Opted out, the runner refuses rather than spending the machine's login.
    const second = (await (await ask(app, ed.email, agent.id, "Again")).json()) as { id: string }
    const strict = runnerFor(app, agent, { "no-local-login": "true" })
    const [next] = (await strict.client.pull()).jobs
    if (!next) throw new Error("nothing pulled")
    expect(
      await serveJob(strict.client, next, strict.cfg, {
        runAgent: async () => ({ ok: true, answer: { body_md: "x" } }),
      }),
    ).toBe("failed")
    const after = (await (
      await app.request(`/v1/jobs/${second.id}`, { headers: as(ed.email) })
    ).json()) as { status: string; messages: { body_md: string }[] }
    expect(after.status).toBe("failed")
    expect(after.messages.at(-1)?.body_md).toMatch(/no claude-code account for this agent/)
  })

  it("gives the model its sources' tools through a shim and a job token, never the agent key", async () => {
    const { app, meta } = await setup("jobs-cli-tools")
    await meta.createConnection({
      id: "cn_owner_stripe",
      org_id: "default",
      user_id: owner.id,
      kind: "oauth",
      broker: "local",
      toolkit: "stripe",
      broker_ref: `local:stripe:${owner.id}`,
      status: "active",
    })
    const agent = await createAgent(app, { connection_ids: ["cn_owner_stripe"] })
    const job = (await (await ask(app, ed.email, agent.id, "What is MRR?")).json()) as {
      id: string
    }
    // The shim runs as its own process, as the model would run it, so the app needs a real
    // address for it to reach.
    const bridge = createServer((req, res) => {
      const chunks: Buffer[] = []
      req.on("data", (c: Buffer) => chunks.push(c))
      req.on("end", async () => {
        const r = await app.request(req.url ?? "/", {
          method: req.method,
          headers: req.headers as Record<string, string>,
          body: chunks.length ? Buffer.concat(chunks) : undefined,
        })
        res.writeHead(r.status, { "content-type": r.headers.get("content-type") ?? "text/plain" })
        res.end(Buffer.from(await r.arrayBuffer()))
      })
    })
    await new Promise<void>((r) => bridge.listen(0, "127.0.0.1", r))
    const server = `http://127.0.0.1:${(bridge.address() as AddressInfo).port}`
    const cwd = mkdtempSync(join(tmpdir(), "jobs-cli-tools-"))
    try {
      const { cfg, client } = runnerFor(app, agent, { server, cwd })
      const [pulled] = (await client.pull(1)).jobs
      if (!pulled) throw new Error("nothing pulled")
      expect(pulled.id).toBe(job.id)
      // Claim the target before creating the other job. This check tests token isolation,
      // so it must not depend on queue order when both jobs share a creation timestamp.
      const other = (await (await ask(app, ed.email, agent.id, "And churn?")).json()) as {
        id: string
      }
      // The model's token is a tool token, never the runner's own kind.
      const token = pulled.tool_token ?? ""
      expect(token).toMatch(/^dkjtool_/)

      const call = (jobId: string) =>
        app.request(`/v1/jobs/${jobId}/tool`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${token}`,
            "content-type": "application/json",
            "x-derive-claim": pulled.started_at,
          },
          body: JSON.stringify({ tool: "stripe.read", args: {} }),
        })
      let sawEnv: Record<string, string> = {}
      let result: unknown = null
      const out = await serveJob(client, pulled, cfg, {
        runAgent: async (_p, opts) => {
          sawEnv = opts.env as Record<string, string>
          // The model reads the tool and how to call it from its prompt, then runs the shim.
          const shim = /`node (\S+) <tool>/.exec(String(opts.systemPrompt))?.[1]
          expect(String(opts.systemPrompt)).toContain("stripe.read")
          if (!shim) throw new Error("no shim in the prompt")
          const run = await promisify(execFile)(
            process.execPath,
            [shim, "stripe.read", '{"query":"mrr"}'],
            { cwd: String(opts.cwd), env: sawEnv },
          )
          result = JSON.parse(run.stdout)
          // While it is live, the model's token reaches its own job's tool route and nothing
          // else: not another job, not the runner's routes, not MCP, not a publish.
          const key = bearer(token)
          const claim = { ...key, "x-derive-claim": pulled.started_at }
          const refused: [string, Response][] = [
            ["other job's tool", await call(other.id)],
            ["pull", await app.request(`/v1/agents/${agent.id}/pull`, jsonAs(key, {}))],
            [
              "ask",
              await app.request("/v1/jobs", jsonAs(key, { agent_id: agent.id, instruction: "x" })),
            ],
            ["read job", await app.request(`/v1/jobs/${job.id}`, { headers: key })],
            [
              "account",
              await app.request(`/v1/jobs/${job.id}/account?provider=codex`, { headers: claim }),
            ],
            [
              "environment",
              await app.request(`/v1/jobs/${job.id}/environment`, { headers: claim }),
            ],
            [
              "report",
              await app.request(
                `/v1/jobs/${job.id}/report`,
                jsonAs(key, { started_at: pulled.started_at, status: "progress" }),
              ),
            ],
            ["work", await app.request(`/v1/jobs/${job.id}/work`, { headers: key })],
            ["publish", await publishAs(app, "<h1>x</h1>", { title: "X" }, key)],
            [
              "mcp",
              await app.request("/mcp", {
                method: "POST",
                headers: {
                  ...key,
                  "content-type": "application/json",
                  accept: "application/json, text/event-stream",
                },
                body: JSON.stringify({
                  jsonrpc: "2.0",
                  id: 1,
                  method: "tools/call",
                  params: { name: "list_workspaces", arguments: {} },
                }),
              }),
            ],
          ]
          for (const [what, res] of refused) expect([401, 403], what).toContain(res.status)
          return { ok: true, answer: { body_md: "MRR read." } }
        },
      })
      expect(out).toBe("succeeded")
      // The call went through the job's tool route to the agent's source.
      expect(result).toMatchObject({ tool: "stripe.read", args: { query: "mrr" } })
      // The model held the tool token, and not the agent's key.
      expect(sawEnv.DERIVE_TOOL_TOKEN).toBe(token)
      expect(sawEnv.DERIVE_TOKEN).toBeUndefined()
      expect(Object.values(sawEnv)).not.toContain(agent.token)
      // The shim is gone after the job.
      expect(existsSync(join(cwd, ".derive"))).toBe(false)

      // And it dies with its job.
      expect([401, 403]).toContain((await call(job.id)).status)
    } finally {
      bridge.close()
    }
  })
})

// Cloud execution uses Postgres. The native deployed proof covers its machine lifecycle.
describe("jobs: machine availability", () => {
  it("is refused where Derive machines are off", async () => {
    const { app } = await setup("jobs-machine-off")
    const res = await app.request(
      "/v1/agents",
      jsonAs(as(owner.email), { name: "Nope", machine: "derive" }),
    )
    expect(res.status).toBe(400)
  })
})

describe("jobs: graphs (a workflow on an agent's instructions page)", () => {
  const graphHtml = (writer: string, publisher: string) => {
    const nodes = [
      { id: "draft", label: "Draft", note: "Write the draft" },
      { id: "review", label: "Review", note: "A person decides" },
      { id: "publish", label: "Publish", note: "Publish it" },
    ]
    const edges = [
      { from: "draft", to: "review", label: "drafted" },
      { from: "review", to: "publish", label: "ship" },
      { from: "review", to: "draft", label: "revise" },
    ]
    const manifest = {
      schema: "derive.linked-bundle/v1",
      purpose: "Draft, review, publish",
      members: [],
      diagrams: [{ id: "ship", title: "Ship", type: "graph", nodes, edges }],
    }
    const definition = {
      schema: "derive.workflow/v1",
      purpose: "Draft, review, publish",
      diagrams: [
        {
          id: "ship",
          entry: "draft",
          nodes: [
            {
              id: "draft",
              kind: "context",
              context_ref: writer,
              instruction: "Write the draft.",
              result: "A draft",
            },
            {
              id: "review",
              kind: "human",
              decision: "Ship it?",
              options: ["ship", "revise"],
              resume: "Continue with the decision",
            },
            {
              id: "publish",
              kind: "context",
              context_ref: publisher,
              instruction: "Publish the draft.",
              result: "Published",
              terminal: true,
            },
          ],
          routes: [
            { from: "draft", to: "review", when: "drafted" },
            { from: "review", to: "publish", when: "ship" },
            { from: "review", to: "draft", when: "revise" },
          ],
          loops: [
            {
              id: "revise",
              nodes: ["draft", "review"],
              goal: "A draft worth shipping",
              evaluate: "The reviewer ships it",
              stop: { max_attempts: 2, human_stop: "The reviewer stops" },
            },
          ],
          scenarios: [
            {
              id: "expected",
              kind: "expected",
              path: ["draft", "review", "publish"],
              outcome: "Shipped",
            },
            { id: "failure", kind: "failure", path: ["draft"], outcome: "Draft failed" },
            {
              id: "human",
              kind: "human",
              path: ["draft", "review", "draft", "review", "publish"],
              outcome: "Revised once, then shipped",
            },
          ],
        },
      ],
    }
    return `<!doctype html><html><body><a href="#draft">Draft</a><a href="#review">Review</a><a href="#publish">Publish</a><script type="application/derive-facts" data-fact="bundle-manifest">${JSON.stringify(manifest)}</script><script type="application/derive-facts" data-fact="workflow-definition">${JSON.stringify(definition)}</script></body></html>`
  }

  it("walks the graph as child jobs, waits on the person, loops back, and finishes", async () => {
    const made = await setup("jobs-graph")
    const { app, meta } = made
    const writer = await createAgent(app, { name: "Writer" })
    const publisher = await createAgent(app, { name: "Publisher" })
    const page = (await (
      await publishAs(
        app,
        graphHtml(writer.id, "Publisher"),
        { title: "Ship flow" },
        as(owner.email),
      )
    ).json()) as { short_id: string }
    const graph = await createAgent(app, {
      name: "Ship flow",
      instructions_short_id: page.short_id,
    })
    const deps = graphAware({ meta, blobs: made.ctx.blobs })

    const asked = (await (await ask(app, ed.email, graph.id, "Ship the launch note")).json()) as {
      id: string
      kind: string
    }
    expect(asked.kind).toBe("graph")
    // No runner ever takes the graph itself.
    expect(await pull(app, graph)).toEqual([])
    await graphPass(deps)

    const settle = async (agent: { id: string; token: string }, reply: string) => {
      const [j] = await pull(app, agent)
      if (!j) throw new Error(`nothing for ${agent.id}`)
      const res = await app.request(
        `/v1/jobs/${j.id}/report`,
        jsonAs(bearer(agent.token), {
          started_at: j.started_at,
          status: "succeeded",
          body_md: reply,
        }),
      )
      expect(res.status).toBe(200)
      return j
    }
    const parent = () => meta.getJob(asked.id)
    const answer = (option: string) =>
      app.request(`/v1/jobs/${asked.id}/answer`, jsonAs(as(ed.email), { option }))

    const first = await settle(writer, "Draft one.")
    expect(first).toMatchObject({ kind: "node", node_id: "draft", parent_id: asked.id })
    // The draft settled: the graph now waits on the person with the authored options.
    expect(await parent()).toMatchObject({ status: "needs_you" })
    expect(JSON.parse((await parent())?.needs_json ?? "{}")).toMatchObject({
      kind: "decision",
      question: "Ship it?",
      options: ["ship", "revise"],
    })

    expect((await answer("revise")).status).toBe(200)
    await graphPass(deps)
    await settle(writer, "Draft two.")
    expect((await answer("ship")).status).toBe(200)
    await graphPass(deps)
    await settle(publisher, "Published.")

    const done = await parent()
    expect(done?.status).toBe("succeeded")
    const route = (JSON.parse(done?.result_json ?? "{}") as { route: { node_id: string }[] }).route
    expect(route.map((r) => r.node_id)).toEqual(["draft", "review", "draft", "review", "publish"])
  })

  const joinHtml = (a: string) => {
    const ids = ["split", "left", "right", "merge"]
    const edges = [
      { from: "split", to: "left", label: "always" },
      { from: "split", to: "right", label: "always" },
      { from: "left", to: "merge", label: "done" },
      { from: "right", to: "merge", label: "done" },
    ]
    const manifest = {
      schema: "derive.linked-bundle/v1",
      purpose: "Split and join",
      members: [],
      diagrams: [
        {
          id: "join",
          title: "Join",
          type: "graph",
          nodes: ids.map((id) => ({ id, label: id, note: id })),
          edges,
        },
      ],
    }
    const step = (id: string, extra = {}) => ({
      id,
      kind: "context",
      context_ref: a,
      instruction: `Do ${id}.`,
      result: id,
      ...extra,
    })
    const definition = {
      schema: "derive.workflow/v1",
      purpose: "Split and join",
      diagrams: [
        {
          id: "join",
          entry: "split",
          nodes: [
            step("split", { routing: "all" }),
            step("left"),
            step("right"),
            step("merge", { terminal: true }),
          ],
          routes: edges.map((e) => ({ from: e.from, to: e.to, when: e.label })),
          scenarios: [
            {
              id: "expected",
              kind: "expected",
              path: ["split", "left", "merge"],
              outcome: "Joined",
            },
            { id: "failure", kind: "failure", path: ["split"], outcome: "Split failed" },
          ],
        },
      ],
    }
    return `<!doctype html><html><body>${ids.map((i) => `<a href="#${i}">${i}</a>`).join("")}<script type="application/derive-facts" data-fact="bundle-manifest">${JSON.stringify(manifest)}</script><script type="application/derive-facts" data-fact="workflow-definition">${JSON.stringify(definition)}</script></body></html>`
  }

  it("opens a step where branches meet once, after both branches finish", async () => {
    const made = await setup("jobs-graph-join")
    const { app, meta } = made
    const worker = await createAgent(app, { name: "Worker", max_concurrency: 3 })
    const page = (await (
      await publishAs(app, joinHtml(worker.id), { title: "Join flow" }, as(owner.email))
    ).json()) as { short_id: string }
    const graph = await createAgent(app, { name: "Join", instructions_short_id: page.short_id })
    const deps = graphAware({ meta, blobs: made.ctx.blobs })
    const asked = (await (await ask(app, ed.email, graph.id, "Go")).json()) as { id: string }
    await graphPass(deps)
    const done = async (j: { id: string; started_at: string }) =>
      app.request(
        `/v1/jobs/${j.id}/report`,
        jsonAs(bearer(worker.token), {
          started_at: j.started_at,
          status: "succeeded",
          body_md: "ok",
        }),
      )
    const [split] = await pull(app, worker)
    if (!split) throw new Error("no split")
    await done(split)
    const branches = await pull(app, worker)
    expect(branches.map((b) => b.node_id).sort()).toEqual(["left", "right"])
    const [first, second] = branches
    if (!first || !second) throw new Error("no branches")
    await done(first)
    // One branch in: the join waits.
    expect(await pull(app, worker)).toEqual([])
    await done(second)
    await graphPass(deps)
    const merge = await pull(app, worker)
    expect(merge.map((m) => m.node_id)).toEqual(["merge"])
    await done(merge[0] as { id: string; started_at: string })
    await graphPass(deps)
    expect((await meta.getJob(asked.id))?.status).toBe("succeeded")
    const kids = await meta.listJobs({ orgId: "default", parentId: asked.id, limit: 50 })
    expect(kids.filter((k) => k.node_id === "merge")).toHaveLength(1)
  })

  it("two passes racing on one graph open each step once", async () => {
    const made = await setup("jobs-graph-race")
    const { app, meta } = made
    const writer = await createAgent(app, { name: "Writer" })
    await createAgent(app, { name: "Publisher" })
    const page = (await (
      await publishAs(
        app,
        graphHtml(writer.id, "Publisher"),
        { title: "Ship flow" },
        as(owner.email),
      )
    ).json()) as { short_id: string }
    const graph = await createAgent(app, { name: "Race", instructions_short_id: page.short_id })
    const deps = graphAware({ meta, blobs: made.ctx.blobs })
    const asked = (await (await ask(app, ed.email, graph.id, "Go")).json()) as { id: string }
    const stale = await meta.getJob(asked.id)
    if (!stale) throw new Error("no graph")
    await Promise.all([advanceGraph(deps, stale), advanceGraph(deps, stale), graphPass(deps)])
    const kids = await meta.listJobs({ orgId: "default", parentId: asked.id, limit: 50 })
    expect(kids.map((k) => k.node_id)).toEqual(["draft"])
    expect((await meta.getJob(asked.id))?.status).toBe("running")
  })

  it("a message at a decision step that is not a decision leaves the graph waiting", async () => {
    const made = await setup("jobs-graph-chat")
    const { app, meta } = made
    const writer = await createAgent(app, { name: "Writer" })
    await createAgent(app, { name: "Publisher" })
    const page = (await (
      await publishAs(
        app,
        graphHtml(writer.id, "Publisher"),
        { title: "Ship flow" },
        as(owner.email),
      )
    ).json()) as { short_id: string }
    const graph = await createAgent(app, { name: "Chat", instructions_short_id: page.short_id })
    const deps = graphAware({ meta, blobs: made.ctx.blobs })
    const asked = (await (await ask(app, ed.email, graph.id, "Go")).json()) as { id: string }
    await graphPass(deps)
    const [j] = await pull(app, writer)
    if (!j) throw new Error("no draft")
    await app.request(
      `/v1/jobs/${j.id}/report`,
      jsonAs(bearer(writer.token), { started_at: j.started_at, status: "succeeded", body_md: "x" }),
    )
    expect((await meta.getJob(asked.id))?.status).toBe("needs_you")
    await app.request(
      `/v1/jobs/${asked.id}/messages`,
      jsonAs(as(ed.email), { body_md: "hold on, checking" }),
    )
    await graphPass(deps)
    expect((await meta.getJob(asked.id))?.status).toBe("needs_you")
    expect(await meta.listJobs({ orgId: "default", parentId: asked.id, limit: 50 })).toHaveLength(1)
  })

  it("a step where a longer branch meets a shorter one waits for the longer", async () => {
    const made = await setup("jobs-graph-uneven")
    const { app, meta } = made
    const worker = await createAgent(app, { name: "Worker", max_concurrency: 4 })
    // split → left → merge, and split → long → right → merge
    const html = joinHtml(worker.id)
      .replaceAll(
        '{"from":"split","to":"right","label":"always"}',
        '{"from":"split","to":"long","label":"always"},{"from":"long","to":"right","label":"then"}',
      )
      .replaceAll(
        '{"from":"split","to":"right","when":"always"}',
        '{"from":"split","to":"long","when":"always"},{"from":"long","to":"right","when":"then"}',
      )
      .replace(
        '"nodes":[{"id":"split"',
        '"nodes":[{"id":"long","label":"long","note":"long"},{"id":"split"',
      )
      .replace(
        '{"id":"left","kind":"context"',
        `{"id":"long","kind":"context","context_ref":"${worker.id}","instruction":"Do long.","result":"long"},{"id":"left","kind":"context"`,
      )
      .replace('<a href="#split">', '<a href="#long">long</a><a href="#split">')
    const page = (await (
      await publishAs(app, html, { title: "Uneven" }, as(owner.email))
    ).json()) as { short_id: string }
    const graph = await createAgent(app, { name: "Uneven", instructions_short_id: page.short_id })
    const deps = graphAware({ meta, blobs: made.ctx.blobs })
    const asked = (await (await ask(app, ed.email, graph.id, "Go")).json()) as { id: string }
    expect((await meta.getJob(asked.id))?.kind).toBe("graph")
    await graphPass(deps)
    const done = (j: { id: string; started_at: string }) =>
      app.request(
        `/v1/jobs/${j.id}/report`,
        jsonAs(bearer(worker.token), {
          started_at: j.started_at,
          status: "succeeded",
          body_md: "ok",
        }),
      )
    const byNode = async () => {
      const got = await pull(app, worker)
      return new Map(got.map((j) => [j.node_id as string, j]))
    }
    let open = await byNode()
    await done(open.get("split") as { id: string; started_at: string })
    open = await byNode()
    expect([...open.keys()].sort()).toEqual(["left", "long"])
    await done(open.get("left") as { id: string; started_at: string })
    // Left arrived at merge, but the long branch can still reach it: merge waits.
    await done(open.get("long") as { id: string; started_at: string })
    open = await byNode()
    expect([...open.keys()]).toEqual(["right"])
    await done(open.get("right") as { id: string; started_at: string })
    open = await byNode()
    expect([...open.keys()]).toEqual(["merge"])
    await done(open.get("merge") as { id: string; started_at: string })
    expect((await meta.getJob(asked.id))?.status).toBe("succeeded")
  })

  it("a pass right after a step settles never counts that step's successor as a second try", async () => {
    const made = await setup("jobs-graph-race2")
    const { app, meta } = made
    const writer = await createAgent(app, { name: "Writer" })
    await createAgent(app, { name: "Publisher" })
    const page = (await (
      await publishAs(
        app,
        graphHtml(writer.id, "Publisher"),
        { title: "Ship flow" },
        as(owner.email),
      )
    ).json()) as { short_id: string }
    const graph = await createAgent(app, { name: "Race2", instructions_short_id: page.short_id })
    const deps = graphAware({ meta, blobs: made.ctx.blobs })
    const asked = (await (await ask(app, ed.email, graph.id, "Go")).json()) as { id: string }
    await graphPass(deps)
    const [j] = await pull(app, writer)
    if (!j) throw new Error("no draft")
    const stale = await meta.getJob(asked.id)
    await app.request(
      `/v1/jobs/${j.id}/report`,
      jsonAs(bearer(writer.token), { started_at: j.started_at, status: "succeeded", body_md: "x" }),
    )
    await Promise.all([graphPass(deps), stale ? advanceGraph(deps, stale) : null])
    expect((await meta.getJob(asked.id))?.status).toBe("needs_you")
    // An answer that names no route is not a decision: still waiting, question intact.
    await app.request(
      `/v1/jobs/${asked.id}/messages`,
      jsonAs(as(ed.email), { body_md: "Decision: maybe" }),
    )
    await graphPass(deps)
    const still = await meta.getJob(asked.id)
    expect(still?.status).toBe("needs_you")
    expect(JSON.parse(still?.needs_json ?? "{}")).toMatchObject({ question: "Ship it?" })
  })

  it("a step whose budget is used up waits, says so, and opens once the limit lifts", async () => {
    const made = await setup("jobs-graph-budget")
    const { app, meta } = made
    const writer = await createAgent(app, { name: "Writer" })
    await createAgent(app, { name: "Publisher" })
    const page = (await (
      await publishAs(app, graphHtml(writer.id, "Publisher"), { title: "Flow" }, as(owner.email))
    ).json()) as { short_id: string }
    const graph = await createAgent(app, { name: "Flow", instructions_short_id: page.short_id })
    const asked = (await (await ask(app, ed.email, graph.id, "Go")).json()) as { id: string }
    // The budget runs out after the graph was asked, before its first step opens.
    await meta.addJobCost(asked.id, 5_000)
    const plan = await meta.createPlan({
      id: newId("plan"),
      org_id: "default",
      user_id: null,
      kind: "model",
      provider: "anthropic",
      secret_enc: "enc",
      limits: JSON.stringify({ monthlyMicroUsd: 1_000 }),
    })
    const deps = graphAware({ meta, blobs: made.ctx.blobs })
    await graphPass(deps)
    expect(await meta.listJobs({ orgId: "default", agentId: writer.id })).toEqual([])
    expect((await meta.listJobMessages(asked.id)).at(-1)?.body_md).toBe(HELD_FOR_BUDGET)
    expect((await meta.getJob(asked.id))?.status).not.toBe("failed")
    await meta.deletePlan(plan.id, "default")
    await graphPass(deps)
    // The graph holds each pass for a short window; let it lapse.
    for (
      let i = 0;
      i < 3 && !(await meta.listJobs({ orgId: "default", agentId: writer.id })).length;
      i++
    ) {
      const g = await meta.getJob(asked.id)
      await meta.updateJob(asked.id, {
        meta_json: JSON.stringify({
          ...JSON.parse(g?.meta_json ?? "{}"),
          graph: { ...JSON.parse(g?.meta_json ?? "{}").graph, pass_until: undefined },
        }),
      })
      await graphPass(deps)
    }
    expect(await meta.listJobs({ orgId: "default", agentId: writer.id })).toHaveLength(1)
  })

  it("a step naming an imported paper's hidden agent is not run by it", async () => {
    const made = await setup("jobs-graph-managed")
    const { app, meta } = made
    const hidden = await meta.createAgent({
      id: "ag_graph_hidden",
      org_id: "default",
      name: "arXiv:2401.00002",
      token: "hash_not_handed_out_2",
      role: "editor",
      created_by: owner.id,
      managed: 1,
    })
    await createAgent(app, { name: "Publisher" })
    const page = (await (
      await publishAs(app, graphHtml(hidden.id, "Publisher"), { title: "Flow" }, as(owner.email))
    ).json()) as { short_id: string }
    const graph = await createAgent(app, { name: "Flow", instructions_short_id: page.short_id })
    const asked = (await (await ask(app, ed.email, graph.id, "Go")).json()) as { id: string }
    await graphPass(graphAware({ meta, blobs: made.ctx.blobs }))
    expect(await meta.listJobs({ orgId: "default", agentId: hidden.id })).toEqual([])
    expect((await meta.getJob(asked.id))?.status).toBe("failed")
    const last = (await meta.listJobMessages(asked.id)).at(-1)?.body_md
    expect(last).toMatch(/not an agent here/)
  })

  it("stops at the loop's limit instead of revising forever", async () => {
    const made = await setup("jobs-graph-limit")
    const { app, meta } = made
    const writer = await createAgent(app, { name: "Writer" })
    await createAgent(app, { name: "Publisher" })
    const page = (await (
      await publishAs(
        app,
        graphHtml(writer.id, "Publisher"),
        { title: "Ship flow" },
        as(owner.email),
      )
    ).json()) as { short_id: string }
    const graph = await createAgent(app, { name: "Loop", instructions_short_id: page.short_id })
    const deps = graphAware({ meta, blobs: made.ctx.blobs })
    const asked = (await (await ask(app, ed.email, graph.id, "Go")).json()) as { id: string }
    await graphPass(deps)
    for (let round = 0; round < 3; round++) {
      const [j] = await pull(app, writer)
      if (!j) break
      await app.request(
        `/v1/jobs/${j.id}/report`,
        jsonAs(bearer(writer.token), {
          started_at: j.started_at,
          status: "succeeded",
          body_md: "x",
        }),
      )
      if ((await meta.getJob(asked.id))?.status !== "needs_you") break
      await app.request(`/v1/jobs/${asked.id}/answer`, jsonAs(as(ed.email), { option: "revise" }))
      await graphPass(deps)
    }
    const done = await meta.getJob(asked.id)
    expect(done?.status).toBe("failed")
    const last = (await meta.listJobMessages(asked.id)).at(-1)?.body_md
    expect(last).toMatch(/limit of 2 tries/)
  })
})

// Derive machines need the Postgres execution store; `pnpm test:pg` runs these.
describe.runIf(process.env.DERIVE_TEST_DB === "pg")("jobs: Derive machines on boat.dev", () => {
  const workspaceKey = "workspace-compute-key"
  /** boat.dev as the BoatClient sees it: sandboxes that come up, stop, resume, and run the
   *  launched runner as a detached command whose state the test drives. */
  const fakeBoat = () => {
    const creates: Array<{ body: Record<string, unknown>; key: string }> = []
    const created = new Map<string, { id: string; fingerprint: string }>()
    const createOutcome = { status: 200, holdNext: undefined as Promise<void> | undefined }
    const provisioning = { ready: true }
    const sshGrants: string[] = []
    const requests: string[] = []
    const boxes = new Map<
      string,
      { state: string; stopped: boolean; archiveAt: number; env?: Record<string, string> }
    >()
    // The runner's state per launch, keyed by its operation directory, as the runner's marker is.
    const launches = new Map<string, { box: string; state: "running" | "exited" }>()
    const operation = (command: string) => /operations\/([a-f0-9]{64})/.exec(command)?.[1] ?? ""
    const calls: string[] = []
    // Starts boat.dev refuses next, as a plan's start limit does.
    const limited = { starts: 0, refusals: 0, refuse: false, lostReplies: 0, lostLaunchReplies: 0 }
    let next = 0
    const fetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input))
      requests.push(url.href)
      expect(url.origin).toBe("https://boat.dev")
      const headers = new Headers(init?.headers)
      expect(headers.get("Authorization")).toBe(`Bearer ${workspaceKey}`)
      const path = url.pathname.replace("/api/v1", "")
      const method = init?.method ?? "GET"
      const body = init?.body ? JSON.parse(String(init.body)) : {}
      const json = (b: unknown) => new Response(JSON.stringify(b), { status: 200 })
      if (path === "/me") return json({ user: { id: "boat-user" } })
      if (path === "/sandboxes" && method === "POST") {
        const key = headers.get("Idempotency-Key")
        if (!key) throw new Error("Missing Boat create key")
        creates.push({ body, key })
        const { status, holdNext } = createOutcome
        createOutcome.holdNext = undefined
        await holdNext
        if (status !== 200) return new Response(null, { status })
        if (limited.refusals > 0) {
          limited.refusals--
          return new Response(null, { status: 422 })
        }
        if (limited.refuse)
          return new Response(
            JSON.stringify({ message: "Add a payment method to keep starting sandboxes." }),
            { status: 402 },
          )
        if (limited.starts > 0) {
          limited.starts--
          return new Response(
            JSON.stringify({ message: "Rate limit hit: 210 sandbox starts per hour." }),
            { status: 429, headers: { "retry-after": "1" } },
          )
        }
        const previous = created.get(key)
        const fingerprint = JSON.stringify(body)
        if (previous) {
          if (previous.fingerprint !== fingerprint) return new Response(null, { status: 409 })
          return json({ sandbox: { id: previous.id, state: "provisioned" } })
        }
        const id = `bx_${++next}`
        created.set(key, { id, fingerprint })
        boxes.set(id, {
          state: "idle",
          stopped: false,
          archiveAt: Date.now() + (body.ttlSeconds ?? 1800) * 1000,
        })
        calls.push(`create ${id} ${body.from ?? "-"} ${body.type}`)
        if (limited.lostReplies > 0) {
          limited.lostReplies--
          throw new Error("create response lost")
        }
        return json({ sandbox: { id, state: "provisioned" } })
      }
      const [, , id, action] = path.split("/")
      const box = id ? boxes.get(id) : undefined
      if (!id || !box) return new Response("{}", { status: 404 })
      const sandbox = () => ({
        id,
        state: box.stopped ? "archived" : box.state,
        setupStatus: "done",
        hydrated: provisioning.ready,
        archiveAfter: new Date(box.archiveAt).toISOString(),
        ...(box.stopped ? { stop: { id: `stop-${id}`, status: "completed" } } : {}),
      })
      if (!action) return json({ sandbox: sandbox() })
      if (action === "stop") {
        calls.push(`stop ${id}`)
        box.stopped = true
        return json({})
      }
      if (action === "resume") {
        calls.push(`resume ${id}`)
        box.stopped = false
        // boat.dev starts the stop timer when the resume finishes, a little after it was asked.
        box.archiveAt = Date.now() + (body.ttlSeconds + 20) * 1000
        return json({})
      }
      if (action === "files") {
        box.env = JSON.parse(body.content)
        return json({ success: true })
      }
      if (action === "commands") {
        if (body.detached) {
          launches.set(operation(body.command), { box: id, state: "running" })
          calls.push(`launch ${id}`)
          if (limited.lostLaunchReplies > 0) {
            limited.lostLaunchReplies--
            throw new Error("launch response lost")
          }
          return json({ processId: 1, success: true })
        }
        return json({
          success: true,
          stdout: body.command.includes("claim")
            ? (launches.get(operation(body.command))?.state ?? "starting")
            : "",
        })
      }
      if (action === "usage")
        return json({ sandboxId: id, seconds: 30, dollars: 0.0006, running: false })
      if (action === "sshkey") {
        sshGrants.push(body.key)
        calls.push(`sshkey ${id} ${body.key.split(" ")[0]}`)
        return json({
          success: true,
          machineIp: "203.0.113.10",
          sshUser: "user",
          hostKey: "ssh-ed25519 AAAAhost",
        })
      }
      return new Response("{}", { status: 404 })
    }) as typeof fetch
    /** The runner process on a sandbox finished (its newest launch). */
    const exit = (id: string) => {
      const last = [...launches.values()].filter((l) => l.box === id).at(-1)
      if (last) last.state = "exited"
    }
    return {
      fetcher,
      boxes,
      calls,
      exit,
      limited,
      creates,
      createOutcome,
      provisioning,
      sshGrants,
      launches,
      requests,
    }
  }

  const SESSION_UUID = "0b6f2a1e-3c4d-4e5f-8a9b-0c1d2e3f4a5b"
  const harness = join(mkdtempSync(join(tmpdir(), "derive-machine-codex-")), "codex")
  writeFileSync(harness, "#!/bin/sh\nprintf 'codex-cli 0.162.1\\n'\n")
  chmodSync(harness, 0o755)

  const cloudSetup = async (
    name: string,
    options: {
      limits?: { global: number; workspace: number }
      reserveOnly?: boolean
    } = {},
  ) => {
    const boat = fakeBoat()
    const runtime = {
      runnerPath: "/opt/derive/bin/derive.js",
      limits: options.limits ?? { global: 100, workspace: 20 },
    }
    const made = await setup(name, {
      detachAfterResponse: options.reserveOnly,
      runtime,
      runtimeFetch: boat.fetcher,
      baseUrl: "http://derive.test",
    })
    const { app, meta } = made
    expect(
      (
        await app.request(
          "/v1/runtime/connection",
          jsonAs(as(owner.email), { api_key: workspaceKey, provider: "boat" }, "PUT"),
        )
      ).status,
    ).toBe(200)
    await app.request(
      "/v1/accounts",
      jsonAs(as(owner.email), {
        provider: "codex",
        kind: "api_key",
        secret: "sk-codex-0001234",
        shared: true,
      }),
    )
    const deps = machineDepsFrom(meta, {
      secret: "test-encryption-key",
      server: "http://derive.test",
      config: runtime,
      fetcher: boat.fetcher,
    })
    if (!deps) throw new Error("no machine deps")
    const pass = () => machinePass(deps, { maxRequests: 400, maxTransitions: 200 })
    /** Run passes until the job's machine reaches `phase` (or fail after a few). */
    const until = async (jobId: string, phase: string) => {
      for (let i = 0; i < 8; i++) {
        if ((await meta.getJob(jobId))?.machine_phase === phase) return
        await pass()
      }
      expect((await meta.getJob(jobId))?.machine_phase).toBe(phase)
    }
    /** Act as the runner the machine launched: claim the job with its token and report. */
    const runTurn = async (
      sandboxId: string,
      answer: string,
      runSession?: (opts: {
        args: string[]
        env: Record<string, string>
        cwd: string
      }) => Promise<"exited" | "idle" | "stopped">,
      hold?: Promise<void>,
      /** The turn stops to ask the person this. */
      question?: string,
    ) => {
      const env = boat.boxes.get(sandboxId)?.env
      if (!env) throw new Error(`nothing launched on ${sandboxId}`)
      const cfg = {
        ...loadJobRunnerConfig(
          {},
          {
            token: env.DERIVE_TOKEN ?? "",
            agent: "from-job",
            server: "http://derive.test",
            "agent-bin": harness,
          },
        ),
        localLogin: false,
        jobId: env.DERIVE_JOB_ID ?? "",
      }
      const client = new JobClient(cfg, (url, init) => Promise.resolve(app.request(url, init)))
      const out = await runOneJob(cfg, client, {
        // A model turn as Codex leaves it: an answer plus its session file in CODEX_HOME,
        // which the runner checkpoints so the next turn continues the conversation.
        runAgent: async (_p, raw) => {
          const opts = raw as { env: Record<string, string>; meter: { sessionId?: string } }
          const day = join(opts.env.CODEX_HOME ?? "", "sessions", "2026", "10", "13")
          mkdirSync(day, { recursive: true })
          writeFileSync(
            join(day, `rollout-1-${sandboxId}-thread.jsonl`),
            `{"answer":"${answer}"}\n`,
          )
          opts.meter.sessionId = `${sandboxId}-thread`
          await hold
          return {
            ok: true,
            answer: question
              ? { body_md: answer, escalate: true, escalation_reason: question }
              : { body_md: answer, escalate: false },
          }
        },
        // An interactive harness leaves its own session file, named by the id it chose.
        ...(runSession
          ? {
              runSession: async (opts: {
                bin: string
                args: string[]
                env: Record<string, string>
                cwd: string
              }) => {
                const day = join(opts.env.CODEX_HOME ?? "", "sessions", "2026", "10", "13")
                mkdirSync(day, { recursive: true })
                // What a person and Codex did in the session, as Codex records it.
                const at = new Date(Date.now() + 1000).toISOString()
                writeFileSync(
                  join(day, `rollout-2026-10-13T00-00-00-${SESSION_UUID}.jsonl`),
                  [
                    { type: "event_msg", payload: { type: "user_message", message: "Tidy it" } },
                    {
                      type: "response_item",
                      payload: {
                        type: "function_call",
                        name: "shell",
                        arguments: JSON.stringify({ command: ["pnpm", "test", "inbox"] }),
                      },
                    },
                    {
                      type: "event_msg",
                      payload: {
                        type: "agent_message",
                        message: "Done. Token sk-live0123456789abcdef stays out of it.",
                      },
                    },
                  ]
                    .map((item) => JSON.stringify({ timestamp: at, ...item }))
                    .join("\n"),
                )
                return runSession(opts)
              },
            }
          : {}),
      })
      boat.exit(sandboxId)
      return out
    }
    return { ...made, boat, deps, pass, until, runTurn }
  }

  it("an agent lends its creator's account and secrets to the people it names, and only its creator changes it", async () => {
    const { app, meta } = await cloudSetup("jobs-machine-lend")
    // The workspace's shared account is Codex, so nothing covers a Claude agent but a person's.
    const account = await app.request(
      "/v1/accounts",
      jsonAs(as(owner.email), { provider: "claude", kind: "api_key", secret: "sk-lend-0001" }),
    )
    expect(account.status).toBe(201)
    const secret = await app.request(
      "/v1/connections",
      jsonAs(as(owner.email), { kind: "secret", toolkit: "environment", secret: "warehouse-url" }),
    )
    const agent = await createAgent(app, {
      machine: "derive",
      provider: "claude-code",
      ask_policy: "invited",
      environment: { DB_URL: ((await secret.json()) as { id: string }).id },
    })
    const patch = (who: string, body: Record<string, unknown>) =>
      app.request(`/v1/agents/${agent.id}`, { ...jsonAs(as(who), body), method: "PATCH" })
    expect((await ask(app, ed.email, agent.id, "revenue by plan")).status).toBe(404)
    const share = await app.request(`/v1/agents/${agent.id}/members`, {
      ...jsonAs(as(owner.email), { user: ed.email, role: "editor" }),
      method: "PUT",
    })
    expect(share.status).toBe(200)
    // Ed may ask now, but has no model account and may not spend the owner's secret.
    expect((await ask(app, ed.email, agent.id, "revenue by plan")).status).toBe(409)
    const lending = await patch(owner.email, { spend_policy: "creator" })
    expect(await lending.json()).toMatchObject({ spend_policy: "creator" })
    const lent = await ask(app, ed.email, agent.id, "revenue by plan")
    expect(lent.status).toBe(201)
    const job = await meta.getJob(((await lent.json()) as { id: string }).id)
    expect(job?.payer_id).toBe(owner.id)

    // Lending is its creator's alone: a workspace owner managing a teammate's agent may stop
    // the lending or pause it, and change nothing else while it lends.
    const edsAgent = await app.request(
      "/v1/agents",
      jsonAs(as(ed.email), { name: "Ed's reports", machine: "derive", spend_policy: "creator" }),
    )
    expect(edsAgent.status).toBe(201)
    const edsId = ((await edsAgent.json()) as { id: string }).id
    const ownerEdits = (body: Record<string, unknown>) =>
      app.request(`/v1/agents/${edsId}`, { ...jsonAs(as(owner.email), body), method: "PATCH" })
    expect((await ownerEdits({ model: "opus" })).status).toBe(403)
    const widen = await app.request(`/v1/agents/${edsId}/members`, {
      ...jsonAs(as(owner.email), { user: owner.email, role: "editor" }),
      method: "PUT",
    })
    expect(widen.status).toBe(403)
    expect((await ownerEdits({ spend_policy: "asker" })).status).toBe(200)
    expect((await ownerEdits({ spend_policy: "creator" })).status).toBe(403)
    expect((await ownerEdits({ model: "opus" })).status).toBe(200)
  })

  it("a fresh agent gives each task its own machine: parallel, parked between turns, resumed, retired on stop", async () => {
    const { app, meta, boat, until, runTurn } = await cloudSetup("jobs-machine-own")
    const agent = await createAgent(app, {
      machine: "derive",
      provider: "codex",
      sandbox: { snapshot: "team-image", size: "large", fresh: true },
    })
    const a = (await (await ask(app, ed.email, agent.id, "Fix the inbox copy")).json()) as {
      id: string
    }
    const b = (await (await ask(app, ed.email, agent.id, "Bump the bundler")).json()) as {
      id: string
    }
    await until(a.id, "running")
    await until(b.id, "running")
    // Two tasks on one agent run at once, each on its own large machine from the snapshot.
    expect(boat.calls.filter((c) => c.startsWith("create"))).toEqual([
      "create bx_1 team-image large",
      "create bx_2 team-image large",
    ])
    const jobA = await meta.getJob(a.id)
    const jobB = await meta.getJob(b.id)
    expect([jobA?.machine_phase, jobB?.machine_phase]).toEqual(["running", "running"])
    const sandboxOf = (job: typeof jobA) => JSON.parse(job?.machine_json ?? "{}").own.sandbox_id
    const boxA = sandboxOf(jobA)
    const boxB = sandboxOf(jobB)

    expect(await runTurn(boxA, "Inbox copy fixed")).toBe("succeeded")
    expect(await runTurn(boxB, "Bundler bumped")).toBe("succeeded")
    await until(a.id, "parked")
    await until(b.id, "parked")
    // Finished turns park their machines: stopped, files kept, no compute held.
    expect((await meta.getJob(a.id))?.machine_phase).toBe("parked")
    expect(boat.boxes.get(boxA)?.stopped).toBe(true)

    // A follow-up resumes the same machine instead of building a new one.
    await app.request(
      `/v1/jobs/${a.id}/messages`,
      jsonAs(as(ed.email), { body_md: "Also the empty state" }),
    )
    await until(a.id, "running")
    expect(boat.calls).toContain(`resume ${boxA}`)
    expect(boat.calls.filter((c) => c.startsWith("create"))).toHaveLength(2)
    expect(await runTurn(boxA, "Empty state too")).toBe("succeeded")
    await until(a.id, "parked")

    // Stopping a task for good retires its parked machine.
    await app.request(`/v1/jobs/${b.id}/cancel`, { method: "POST", headers: as(ed.email) })
    await until(b.id, "released")
    const usage = JSON.parse((await meta.getJob(a.id))?.result_json ?? "{}").compute
    expect(usage).toHaveLength(2)
    const switched = await app.request(
      `/v1/agents/${agent.id}`,
      jsonAs(as(owner.email), { machine: "owner" }, "PATCH"),
    )
    expect(switched.status).toBe(200)
    const completed = await meta.getJob(a.id)
    const transcript = await meta.listJobMessages(a.id)
    const follow = await app.request(
      `/v1/jobs/${a.id}/messages`,
      jsonAs(as(ed.email), { body_md: "Continue" }),
    )
    expect(follow.status).toBe(409)
    expect(await meta.getJob(a.id)).toEqual(completed)
    expect(await meta.listJobMessages(a.id)).toEqual(transcript)
  })

  it("an interactive session runs the native harness, parks when idle, and only its starter attaches", async () => {
    const { app, meta, boat, until, runTurn } = await cloudSetup("jobs-machine-session")
    // A session gets its own machine even on an agent that keeps files.
    const agent = await createAgent(app, { machine: "derive", provider: "codex", effort: "medium" })
    const res = await app.request(
      "/v1/jobs",
      jsonAs(as(ed.email), {
        agent_id: agent.id,
        instruction: "Tidy the inbox empty state",
        session: true,
      }),
    )
    const job = (await res.json()) as { id: string }
    await until(job.id, "running")
    const box = JSON.parse((await meta.getJob(job.id))?.machine_json ?? "{}").own.sandbox_id
    const key = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOx3 ed@laptop"
    const attach = (who: string) =>
      app.request(`/v1/jobs/${job.id}/attach`, jsonAs(as(who), { public_key: key }))

    // Only the person who started the session gets a shell on its machine.
    expect((await attach(owner.email)).status).toBe(403)
    const opened = await attach(ed.email)
    expect(opened.status).toBe(200)
    // The task keeps who opened a terminal on it.
    expect((await meta.listJobMessages(job.id)).at(-1)?.body_md).toMatch(
      /opened a terminal on this session\.$/,
    )
    expect(await opened.json()).toEqual({
      host: "203.0.113.10",
      port: 22,
      user: "user",
      host_key: "ssh-ed25519 AAAAhost",
      tmux_session: "derive",
    })

    // The runner starts the harness interactively with the task's model and effort.
    let first: string[] = []
    let home: Record<string, string> = {}
    await runTurn(box, "", async ({ args, env, cwd }) => {
      first = args
      // The private model home answers the interactive harness's first-run questions.
      home = {
        auth: readFileSync(join(env.CODEX_HOME ?? "", "auth.json"), "utf8"),
        config: readFileSync(join(env.CODEX_HOME ?? "", "config.toml"), "utf8"),
        agents: readFileSync(join(env.CODEX_HOME ?? "", "AGENTS.md"), "utf8"),
        cwd,
      }
      return "idle"
    })
    expect(JSON.parse(home.auth ?? "{}")).toEqual({ OPENAI_API_KEY: "sk-codex-0001234" })
    expect(home.config).toContain(`[projects.${JSON.stringify(home.cwd)}]\ntrust_level = "trusted"`)
    expect(first.slice(0, 5)).toEqual([
      "--dangerously-bypass-approvals-and-sandbox",
      "-m",
      "gpt-6-luna",
      "-c",
      'model_reasoning_effort="medium"',
    ])
    // The person sees the task as the first message; the instructions ride AGENTS.md.
    expect(first.at(-1)).toBe("Tidy the inbox empty state")
    expect(home.agents).toContain("Derive")
    await until(job.id, "parked")
    // The session's conversation lands in the task, credentials masked, then how it ended.
    const record = (await meta.listJobMessages(job.id)).at(-1)?.body_md ?? ""
    expect(record).toContain("**You:** Tidy it")
    expect(record).toContain("**Codex:** Done. Token [redacted] stays out of it.")
    expect(record).toContain("Session paused")
    const view = (await (
      await app.request(`/v1/jobs/${job.id}`, { headers: as(ed.email) })
    ).json()) as {
      events: { label?: string }[]
    }
    expect(view.events.map((e) => e.label)).toContain("pnpm test inbox")
    expect((await attach(ed.email)).status).toBe(409)
    // `derive ls` lists it as a paused session.
    const printed: string[] = []
    const log = vi
      .spyOn(console, "log")
      .mockImplementation((line) => void printed.push(String(line)))
    const cli = sessionApi({
      server: "http://derive.test",
      token: null,
      workspaceId: null,
      fetcher: (url: RequestInfo | URL, init?: RequestInit) =>
        Promise.resolve(
          app.request(String(url), {
            ...init,
            headers: { ...(init?.headers as Record<string, string>), ...as(ed.email) },
          }),
        ),
    })
    expect(await sessionCommand("ls", [], {}, cli)).toBe(0)
    log.mockRestore()
    expect(printed.join("\n")).toMatch(
      new RegExp(`${job.id.slice(-6)}\\s+.+?\\s+codex\\s+session\\s+-\\s+paused`),
    )

    // Reopening resumes the same conversation on the same machine without a new message.
    await app.request(
      `/v1/jobs/${job.id}/messages`,
      jsonAs(as(ed.email), { body_md: "Resume the session." }),
    )
    await until(job.id, "running")
    expect(boat.calls).toContain(`resume ${box}`)
    let second: string[] = []
    await runTurn(box, "", async ({ args }) => {
      second = args
      return "exited"
    })
    expect(second[0]).toBe("resume")
    expect(second.at(-1)).toBe(SESSION_UUID)
  })

  it("a code task carries its repository, and fails plainly with no GitHub connection for it", async () => {
    const { app, meta, until, runTurn } = await cloudSetup("jobs-machine-repo")
    const agent = await createAgent(app, { machine: "derive", provider: "codex" })
    const res = await app.request(
      "/v1/jobs",
      jsonAs(as(ed.email), {
        agent_id: agent.id,
        instruction: "Fix the flaky test",
        repo: "acme-dev/widgets@main",
      }),
    )
    const job = (await res.json()) as { id: string; task: { repo: string } }
    expect(job.task.repo).toBe("acme-dev/widgets@main")
    await until(job.id, "running")
    // The runner asks for the repository's token before any model runs, and is told why not.
    expect(await runTurn("bx_1", "unused")).toBe("failed")
    const failed = (await (
      await app.request(`/v1/jobs/${job.id}`, { headers: as(ed.email) })
    ).json()) as {
      result: { failure: { reason: string; retryable: boolean } }
    }
    expect(failed.result.failure).toEqual({
      reason: "Bind a GitHub connection for acme-dev to this agent to work in acme-dev/widgets.",
      retryable: false,
    })
    // From a laptop: `derive show` says where it ran, its repository and why it stopped, and
    // `derive send` follows up on it.
    const cli = sessionApi({
      server: "http://derive.test",
      token: null,
      workspaceId: null,
      fetcher: (url: RequestInfo | URL, init?: RequestInit) =>
        Promise.resolve(
          app.request(String(url), {
            ...init,
            headers: { ...(init?.headers as Record<string, string>), ...as(ed.email) },
          }),
        ),
    })
    const printed: string[] = []
    const log = vi
      .spyOn(console, "log")
      .mockImplementation((line) => void printed.push(String(line)))
    expect(await sessionCommand("show", [job.id.slice(-6)], {}, cli)).toBe(0)
    log.mockRestore()
    const shown = printed.join("\n")
    expect(shown).toMatch(/runs on\s+Derive cloud/)
    expect(shown).toMatch(/repository\s+acme-dev\/widgets@main/)
    expect(shown).toMatch(/failed\s+Bind a GitHub connection for acme-dev/)
    expect(
      await sessionCommand("send", [job.id.slice(-6), "Try again with the token"], {}, cli, {
        log: () => {},
      }),
    ).toBe(0)
    expect((await meta.listJobMessages(job.id)).at(-1)?.body_md).toBe("Try again with the token")
    // A team's own box takes repository tasks too; interactive sessions stay on Derive machines.
    const box = await createAgent(app, { provider: "codex" })
    const onBox = await app.request(
      "/v1/jobs",
      jsonAs(as(ed.email), { agent_id: box.id, instruction: "x", repo: "acme-dev/widgets" }),
    )
    expect(onBox.status).toBe(201)
    expect(((await onBox.json()) as { task: { repo: string } }).task.repo).toBe("acme-dev/widgets")
    const session = await app.request(
      "/v1/jobs",
      jsonAs(as(ed.email), { agent_id: box.id, instruction: "x", session: true }),
    )
    expect(session.status).toBe(400)
  })

  it("an interrupting follow-up ends the running turn and runs next; a plain one waits", async () => {
    const { app, meta, boat, pass, until, runTurn } = await cloudSetup("jobs-machine-interrupt")
    const agent = await createAgent(app, {
      machine: "derive",
      provider: "codex",
      sandbox: { fresh: true },
    })
    const job = (await (await ask(app, ed.email, agent.id, "Refactor the parser")).json()) as {
      id: string
    }
    await until(job.id, "running")
    // The runner is mid-turn when the interrupt arrives.
    let release = () => {}
    const inFlight = runTurn(
      "bx_1",
      "Half done",
      undefined,
      new Promise<void>((resolve) => {
        release = resolve
      }),
    )
    const turnRunning = async () =>
      (
        (await (await app.request(`/v1/jobs/${job.id}`, { headers: as(ed.email) })).json()) as {
          turns: { status: string }[]
        }
      ).turns[0]?.status === "running"
    for (let i = 0; i < 250 && !(await turnRunning()); i++)
      await new Promise((resolve) => setTimeout(resolve, 20))
    expect(await turnRunning()).toBe(true)
    const machineTurn = async () =>
      JSON.parse((await meta.getJob(job.id))?.machine_json ?? "{}").turn as string
    const first = await machineTurn()
    const say = (body_md: string, interrupt?: boolean) =>
      app.request(
        `/v1/jobs/${job.id}/messages`,
        jsonAs(as(ed.email), { body_md, ...(interrupt ? { interrupt } : {}) }),
      )
    // A plain follow-up waits for the turn in progress.
    expect(((await (await say("Also add tests")).json()) as { status: string }).status).toBe(
      "running",
    )
    // An interrupting one ends its claim at once: the task is queued again.
    const after = (await (await say("Stop, use the old API", true)).json()) as {
      status: string
      lease_until: string | null
    }
    expect(after).toMatchObject({ status: "queued", lease_until: null })
    // The runner's late answer counts its usage but cannot settle the cancelled turn. The
    // runner exits; the next turn starts.
    release()
    await inFlight
    const interrupted = (
      (await (await app.request(`/v1/jobs/${job.id}`, { headers: as(ed.email) })).json()) as {
        turns: { status: string; body_result_md: string | null }[]
      }
    ).turns[0]
    expect(interrupted).toMatchObject({ status: "cancelled", body_result_md: null })
    for (let i = 0; i < 6 && (await machineTurn()) === first; i++) await pass()
    await until(job.id, "running")
    expect(await machineTurn()).not.toBe(first)
    expect((await meta.getJob(job.id))?.status).toBe("running")
    // Nothing had finished before the interrupt, so the next turn starts the conversation
    // from the transcript rather than failing for want of a checkpoint.
    expect(await runTurn("bx_1", "Kept the old API")).toBe("succeeded")
    // The waiting turn took the running machine: no stop, no resume, no second start.
    expect(boat.calls.filter((c) => /^(stop|resume|create)/.test(c))).toEqual([
      "create bx_1 - small",
    ])
  })

  it("a turn that stops to ask hands off to what the person already sent, and an answer needs no question id", async () => {
    const { app, meta, pass, until, runTurn } = await cloudSetup("jobs-machine-asks")
    const agent = await createAgent(app, {
      machine: "derive",
      provider: "codex",
      sandbox: { fresh: true },
    })
    const job = (await (await ask(app, ed.email, agent.id, "Set up the demo")).json()) as {
      id: string
    }
    await until(job.id, "running")
    let release = () => {}
    const asking = runTurn(
      "bx_1",
      "Prepared it.",
      undefined,
      new Promise<void>((resolve) => {
        release = resolve
      }),
      "Which brand?",
    )
    const status = async () => (await meta.getJob(job.id))?.status
    for (let i = 0; i < 250 && (await status()) !== "running"; i++)
      await new Promise((resolve) => setTimeout(resolve, 20))
    // The person writes while the turn is still working; then the turn stops to ask.
    await app.request(
      `/v1/jobs/${job.id}/messages`,
      jsonAs(as(ed.email), { body_md: "Use the olive oil brand." }),
    )
    release()
    expect(await asking).toBe("needs_you")
    // Their message is the answer: the task goes on with it instead of waiting on the question.
    const handedOff = await meta.getJob(job.id)
    expect(handedOff?.needs_json).toBeNull()
    expect(["queued", "running"]).toContain(handedOff?.status)
    for (let i = 0; i < 6 && (await status()) !== "running"; i++) await pass()
    await until(job.id, "running")
    // This time it asks with nothing waiting, so the task waits on the person.
    expect(
      await runTurn("bx_1", "Need one more thing.", undefined, undefined, "Which channels?"),
    ).toBe("needs_you")
    expect(await status()).toBe("needs_you")
    // An answer that names no question answers the one waiting.
    const answered = await app.request(
      `/v1/jobs/${job.id}/answer`,
      jsonAs(as(ed.email), { text: "X and Instagram." }),
    )
    expect(answered.status).toBe(200)
    expect(["queued", "running"]).toContain(await status())
  })

  it("a provider start limit makes the task wait, saying why, then start", async () => {
    const { app, boat, pass, until } = await cloudSetup("jobs-machine-start-limit")
    const agent = await createAgent(app, {
      machine: "derive",
      provider: "codex",
      sandbox: { fresh: true },
    })
    boat.limited.starts = 1
    const job = (await (await ask(app, ed.email, agent.id, "Fix the copy")).json()) as {
      id: string
    }
    for (let i = 0; i < 3; i++) await pass()
    const view = async () =>
      (await (await app.request(`/v1/jobs/${job.id}`, { headers: as(ed.email) })).json()) as {
        machine_phase: string
        machine_waiting: string | null
      }
    expect(await view()).toMatchObject({
      machine_phase: "creating",
      machine_waiting: "Rate limit hit: 210 sandbox starts per hour.",
    })
    // It does not ask again until the provider's window passes.
    expect(boat.calls.filter((c) => c.startsWith("create"))).toEqual([])
    await new Promise((resolve) => setTimeout(resolve, 1100))
    await until(job.id, "running")
    expect((await view()).machine_waiting).toBeNull()

    // A task stopped while it waits is released without a machine ever being built.
    boat.limited.starts = 1
    const other = (await (await ask(app, ed.email, agent.id, "Bump deps")).json()) as {
      id: string
    }
    for (let i = 0; i < 3; i++) await pass()
    await app.request(`/v1/jobs/${other.id}/cancel`, { method: "POST", headers: as(ed.email) })
    await new Promise((resolve) => setTimeout(resolve, 1100))
    await until(other.id, "released")
    expect(boat.calls.filter((c) => c.startsWith("create"))).toHaveLength(1)
  })

  it("releases a refused shared create after a provider rate limit proved no allocation", async () => {
    const { app, meta, boat, pass } = await cloudSetup("jobs-machine-shared-rate-refusal")
    const agent = await createAgent(app, { machine: "derive", provider: "codex" })
    boat.limited.starts = 1
    await ask(app, ed.email, agent.id, "Fix the copy")
    const waiting = await meta.getAgent(agent.id)
    expect(waiting?.sandbox_phase).toBe("creating")
    expect(JSON.parse(waiting?.sandbox_state_json ?? "{}").create_submitted_at).toBeUndefined()
    boat.limited.refusals = 1
    await pass()
    const after = await meta.getAgent(agent.id)
    expect(after?.sandbox_phase).toBe("failed")
    expect(JSON.parse(after?.sandbox_state_json ?? "{}").create_problem).toBeUndefined()
    expect(boat.calls.filter((call) => call.startsWith("create"))).toHaveLength(0)
  })

  it("releases a refused shared create after a billing refusal proved no allocation", async () => {
    const { app, meta, boat, pass } = await cloudSetup("jobs-machine-shared-billing-refusal")
    const agent = await createAgent(app, { machine: "derive", provider: "codex" })
    boat.limited.refuse = true
    await ask(app, ed.email, agent.id, "Fix the copy")
    const waiting = await meta.getAgent(agent.id)
    expect(waiting?.sandbox_phase).toBe("creating")
    expect(JSON.parse(waiting?.sandbox_state_json ?? "{}").create_submitted_at).toBeUndefined()
    boat.limited.refuse = false
    boat.limited.refusals = 1
    await pass()
    const after = await meta.getAgent(agent.id)
    expect(after?.sandbox_phase).toBe("failed")
    expect(JSON.parse(after?.sandbox_state_json ?? "{}").create_problem).toBeUndefined()
    expect(boat.calls.filter((call) => call.startsWith("create"))).toHaveLength(0)
  })

  it("retains shared creation ownership when billing refusal follows a lost accepted response", async () => {
    const { app, meta, boat, pass } = await cloudSetup("jobs-machine-shared-unknown-billing")
    const agent = await createAgent(app, { machine: "derive", provider: "codex" })
    boat.limited.lostReplies = 1
    await ask(app, ed.email, agent.id, "Fix the copy")
    const submitted = JSON.parse((await meta.getAgent(agent.id))?.sandbox_state_json ?? "{}")
    expect(submitted.create_submitted_at).toBeDefined()
    expect(boat.boxes.size).toBe(1)
    boat.limited.refuse = true
    await pass()
    const refused = JSON.parse((await meta.getAgent(agent.id))?.sandbox_state_json ?? "{}")
    expect(refused.create_submitted_at).toBe(submitted.create_submitted_at)
    boat.limited.refuse = false
    boat.limited.refusals = 1
    await pass()
    const held = await meta.getAgent(agent.id)
    const state = JSON.parse(held?.sandbox_state_json ?? "{}")
    expect(held?.sandbox_phase).toBe("creating")
    expect(state.create_problem).toContain("a retry was refused after an unknown outcome")
    expect(state.create_submitted_at).toBe(submitted.create_submitted_at)
    expect(state.generation).toBe(submitted.generation)
    expect(state.credential_enc).toBe(submitted.credential_enc)
    expect(state.create_request).toEqual(submitted.create_request)
    expect(boat.boxes.size).toBe(1)
  })

  it("a provider that refuses to start a machine fails the task once, in its own words", async () => {
    const { app, meta, boat, until } = await cloudSetup("jobs-machine-refused")
    const agent = await createAgent(app, {
      machine: "derive",
      provider: "codex",
      sandbox: { fresh: true },
    })
    boat.limited.refuse = true
    const job = (await (await ask(app, ed.email, agent.id, "Fix the copy")).json()) as {
      id: string
    }
    await until(job.id, "released")
    const failed = await meta.getJob(job.id)
    expect(failed?.status).toBe("failed")
    expect(JSON.parse(failed?.result_json ?? "{}").failure).toEqual({
      reason:
        "boat.dev would not start a machine: Add a payment method to keep starting sandboxes.",
      retryable: false,
    })
  })

  it("requires a workspace Boat connection before running cloud agents", async () => {
    const runtimeFetch = vi.fn<typeof fetch>()
    const { app } = await setup("jobs-machine-unconnected", {
      runtime: { runnerPath: "/opt/derive/bin/derive.js", limits: { global: 100, workspace: 20 } },
      runtimeFetch,
    })
    const compute = await app.request("/v1/runtime/connection", { headers: as(owner.email) })
    expect(await compute.json()).toMatchObject({
      available: true,
      connected: false,
      account_id: null,
    })
    const status = await app.request("/v1/agents/runtime", { headers: as(owner.email) })
    expect(await status.json()).toMatchObject({ enabled: false, provider: null })
    const made = await app.request(
      "/v1/agents",
      jsonAs(as(owner.email), { name: "Anywhere", machine: "derive", provider: "codex" }),
    )
    expect(made.status).toBe(400)
    for (const provider of [undefined, "other"]) {
      const connected = await app.request(
        "/v1/runtime/connection",
        jsonAs(as(owner.email), { api_key: workspaceKey, provider }, "PUT"),
      )
      expect(connected.status).toBe(400)
    }
    expect(runtimeFetch).not.toHaveBeenCalled()
  })

  it("refuses a cloud job after disconnect and keeps the refusal when the request is retried", async () => {
    const { app, boat } = await cloudSetup("jobs-machine-disconnected")
    const agent = await createAgent(app, { machine: "derive", provider: "codex" })
    const disconnected = await app.request("/v1/runtime/connection", {
      method: "DELETE",
      headers: as(owner.email),
    })
    expect(disconnected.status).toBe(200)
    boat.requests.length = 0
    const submit = () => ask(app, ed.email, agent.id, "Run this once", { dedupe_key: "once" })
    const rejected = await submit()
    expect(rejected.status).toBe(409)
    expect(boat.requests).toEqual([])
    const restored = await app.request(
      "/v1/runtime/connection",
      jsonAs(as(owner.email), { provider: "boat", api_key: workspaceKey }, "PUT"),
    )
    expect(restored.status).toBe(200)
    const retried = await submit()
    expect(retried.status).toBe(409)
    expect(await retried.json()).toEqual(await rejected.json())
    expect(boat.creates).toEqual([])
  })

  it("has no device sign-in endpoints and never launches compute for a Codex account", async () => {
    const { app, boat } = await cloudSetup("jobs-machine-account")
    const status = await app.request("/v1/agents/runtime", { headers: as(owner.email) })
    expect(await status.json()).toMatchObject({ enabled: true, provider: "boat" })
    boat.requests.length = 0
    const saved = await app.request(
      "/v1/accounts",
      jsonAs(as(owner.email), {
        provider: "codex",
        kind: "login",
        secret: JSON.stringify({ tokens: { access_token: "test-codex-local" } }),
      }),
    )
    expect(saved.status).toBe(201)
    const { id } = (await saved.json()) as { id: string }
    for (const [method, suffix] of [
      ["GET", "login-options"],
      ["POST", "login"],
      ["GET", `${id}/login`],
      ["DELETE", `${id}/login`],
      ["GET", `${id}/login-callback`],
      ["POST", `${id}/login-callback`],
    ] as const) {
      const response = await app.request(
        `/v1/accounts/${suffix}`,
        method === "POST" ? jsonAs(as(owner.email), {}) : { method, headers: as(owner.email) },
      )
      expect(response.status, `${method} ${suffix}`).toBe(404)
    }
    const deleted = await app.request(`/v1/accounts/${id}`, {
      method: "DELETE",
      headers: as(owner.email),
    })
    expect(deleted.status).toBe(204)
    expect(boat.requests).toEqual([])
  })

  it("the workspace machine limit holds the next task until a machine frees", async () => {
    const { app, meta, pass, runTurn, boat } = await cloudSetup("jobs-machine-limit", {
      limits: { global: 100, workspace: 1 },
    })
    const agent = await createAgent(app, {
      machine: "derive",
      provider: "codex",
      sandbox: { fresh: true },
    })
    const a = (await (await ask(app, ed.email, agent.id, "One")).json()) as { id: string }
    const b = (await (await ask(app, ed.email, agent.id, "Two")).json()) as { id: string }
    for (let i = 0; i < 4; i++) await pass()
    expect((await meta.getJob(a.id))?.machine_phase).toBe("running")
    expect((await meta.getJob(b.id))?.status).toBe("queued")
    await runTurn("bx_1", "done")
    for (let i = 0; i < 4; i++) await pass()
    // A parked machine holds no compute, so the waiting task starts.
    expect((await meta.getJob(a.id))?.machine_phase).toBe("parked")
    expect((await meta.getJob(b.id))?.machine_phase).toBe("running")
    expect(boat.calls.filter((c) => c.startsWith("create"))).toHaveLength(2)
  })

  const machineFixture = async (
    name: string,
    options: {
      session?: boolean
      reserveOnly?: boolean
      fresh?: boolean
    } = {},
  ) => {
    const made = await cloudSetup(name, options)
    const { deps, boat } = made
    const agent = await createAgent(made.app, {
      machine: "derive",
      provider: "codex",
      sandbox: { fresh: options.fresh ?? true },
    })
    const body = jsonAs(as(ed.email), {
      agent_id: agent.id,
      instruction: "Fix the parser",
      session: options.session ?? false,
    })
    const response = options.reserveOnly
      ? await made.app.request("/v1/jobs", body, { outgoing: { once: () => {} } })
      : await made.app.request("/v1/jobs", body)
    expect(response.status).toBe(201)
    const job = (await response.json()) as { id: string }
    const until = async (phase: string) => {
      for (let i = 0; i < 12; i++) {
        const current = await made.meta.getJob(job.id)
        if (current?.machine_phase === phase) return
        if (current?.machine_phase) await advanceMachineJob(deps, current)
        else
          await machinePass(deps, {
            maxRequests: 400,
            maxTransitions: phase === "creating" ? 1 : 2,
          })
      }
      expect((await made.meta.getJob(job.id))?.machine_phase).toBe(phase)
    }
    return { ...made, ...boat, job, agent, until }
  }

  it("keeps queued cloud turns off an owner runner after changing machines", async () => {
    const { app, meta, agent, job } = await machineFixture("jobs-cloud-owner-switch", {
      reserveOnly: true,
    })
    const switching = await app.request(
      `/v1/agents/${agent.id}`,
      jsonAs(as(owner.email), { machine: "owner" }, "PATCH"),
    )
    expect(switching.status).toBe(409)
    await meta.updateAgent(agent.id, "default", { machine: "owner" })
    const local = await ask(app, owner.email, agent.id, "Local only")
    expect(local.status).toBe(201)
    expect((await pull(app, agent)).map((j) => j.id)).toEqual([
      ((await local.json()) as { id: string }).id,
    ])
    expect((await meta.getJob(job.id))?.status).toBe("queued")
  })

  it("fails only jobs waiting for a shared machine and preserves owner work", async () => {
    const { app, agent, meta, job, deps } = await machineFixture("jobs-shared-failure", {
      reserveOnly: true,
      fresh: false,
    })
    const local = await meta.createJob({
      id: newId("job"),
      agent_id: agent.id,
      org_id: "default",
      kind: "ask",
      instruction: "owner work",
    })
    await meta.transitionAgentSandbox(agent.id, "default", 0, {
      phase: "failed",
      state_json: JSON.stringify({ failures: 3 }),
    })
    await machinePass(deps, { maxRequests: 400, maxTransitions: 200 })
    expect((await meta.getJob(job.id))?.status).toBe("failed")
    expect(await meta.getJob(local.id)).toEqual(local)
    const former = await createAgent(app)
    await meta.transitionAgentSandbox(former.id, "default", 0, {
      phase: "failed",
      state_json: JSON.stringify({
        provider: "retired",
        identity: "previous",
        retired_at: new Date().toISOString(),
      }),
    })
    const removed = await app.request(`/v1/agents/${former.id}`, {
      method: "DELETE",
      headers: as(owner.email),
    })
    expect(removed.status).toBe(204)
  })

  it("refuses shared tasks and deletion before changing a retired agent", async () => {
    const { app, meta, agent, job } = await machineFixture("jobs-retired-shared", {
      reserveOnly: true,
      fresh: false,
    })
    const before = await meta.transitionAgentSandbox(agent.id, "default", 0, {
      phase: "ready",
      sandbox_id: "old",
      state_json: JSON.stringify({ provider: "retired", identity: "previous" }),
    })
    expect(before).toBeTruthy()
    const queued = await meta.getJob(job.id)
    const task = await ask(app, owner.email, agent.id, "Modify the existing disk")
    expect(task.status).toBe(409)
    expect(await task.text()).toMatch(/unavailable/i)
    expect((await meta.listQueuedDeriveJobs(50)).map((j) => j.id)).not.toContain(job.id)
    for (let i = 0; i < 2; i++) {
      const result = await app.request(`/v1/agents/${agent.id}`, {
        method: "DELETE",
        headers: as(owner.email),
      })
      expect(result.status).toBe(409)
      expect(await result.text()).toMatch(/retired/i)
    }
    expect(await meta.getAgent(agent.id)).toEqual(before)
    expect(await meta.getJob(job.id)).toEqual(queued)
  })

  it("leaves retired machines untouched and reserves the only slot for a Boat job", async () => {
    const { app, meta, boat, deps, job, until } = await machineFixture("jobs-boat-retired", {
      reserveOnly: true,
    })
    await until("creating")
    const original = await meta.getJob(job.id)
    if (!original) throw new Error("missing reserved job")
    const retired = { provider: "retired", api_url: "https://retired.test", sandbox_id: "former" }
    const owned = await meta.transitionJobMachine(original.id, original.machine_rev, {
      phase: "running",
      machine_json: JSON.stringify({ own: retired }),
    })
    const agent = await createAgent(app, { machine: "derive", provider: "codex" })
    const shared = await meta.transitionAgentSandbox(agent.id, "default", 0, {
      phase: "provisioning",
      sandbox_id: "former-shared",
      state_json: JSON.stringify(retired),
    })
    if (!owned || !shared) throw new Error("could not seed retired machines")
    boat.requests.length = 0
    await advanceMachineJob(deps, owned)
    await advanceSandbox(deps, shared)
    expect(boat.requests).toEqual([])

    const current = await createAgent(app, {
      machine: "derive",
      provider: "codex",
      sandbox: { fresh: true },
    })
    const submitted = await app.request(
      "/v1/jobs",
      jsonAs(as(ed.email), {
        agent_id: current.id,
        instruction: "Run on Boat",
      }),
      { outgoing: { once: () => {} } },
    )
    expect(submitted.status).toBe(201)
    const active = (await submitted.json()) as { id: string }
    const limited = { ...deps, config: { ...deps.config, limits: { global: 1, workspace: 1 } } }
    for (let i = 0; i < 4; i++)
      await machinePass(limited, { maxRequests: 400, maxTransitions: 200 })
    expect((await meta.getJob(active.id))?.machine_phase).toBe("running")
    expect(boat.calls).toEqual(["create bx_1 - small", "launch bx_1"])
    expect(boat.requests.some((url) => url.includes("former"))).toBe(false)
    const parked = await meta.transitionJobMachine(owned.id, owned.machine_rev, { phase: "parked" })
    const result = await app.request(`/v1/agents/${original.agent_id}`, {
      method: "DELETE",
      headers: as(owner.email),
    })
    expect(result.status).toBe(409)
    expect(await result.text()).toMatch(/retired/i)
    expect(await meta.getJob(job.id)).toEqual(parked)
    expect(await meta.getAgent(agent.id)).toEqual(shared)
  })

  it("tells the job how its runner ended when the machine stops before it reports", async () => {
    const { meta, deps, job, until, boat } = await machineFixture("jobs-boat-runner-exit")
    await until("running")
    const running = await meta.getJob(job.id)
    if (!running) throw new Error("missing running job")
    boat.exit("bx_1")
    await advanceMachineJob(deps, running)
    const stopping = await meta.getJob(job.id)
    expect(stopping?.machine_phase).toBe("stopping")
    expect(JSON.parse(stopping?.machine_json ?? "{}").exit).toEqual({ status: "exited" })
    await until("parked")
    const failed = await meta.getJob(job.id)
    expect(failed?.status).toBe("failed")
    const failure = JSON.parse(failed?.result_json ?? "{}").failure
    expect(failure.retryable).toBe(true)
    expect(failure.reason).toContain("The runner exited")
    expect(failure.reason).not.toContain("dkjob_")
  })

  it("names the run budget when the deadline stops a runner that never reported", async () => {
    const { meta, deps, job, until } = await machineFixture("jobs-boat-runner-deadline")
    await until("running")
    const running = await meta.getJob(job.id)
    if (!running) throw new Error("missing running Boat job")
    const machine = JSON.parse(running.machine_json ?? "{}")
    const late = { ...deps, now: () => new Date(Date.parse(machine.deadline_at) + 1) }
    await advanceMachineJob(late, running)
    expect((await meta.getJob(job.id))?.machine_phase).toBe("stopping")
    await until("parked")
    const failed = await meta.getJob(job.id)
    expect(failed?.status).toBe("failed")
    expect(JSON.parse(failed?.result_json ?? "{}").failure.reason).toMatch(
      /run budget before it reported back/,
    )
  })

  it("freezes shared creation and retires a lost response after admission is removed", async () => {
    const fixture = await machineFixture("jobs-boat-shared-create-recovery", {
      reserveOnly: true,
      fresh: false,
    })
    const unreserved = await fixture.meta.getAgent(fixture.agent.id)
    if (!unreserved) throw new Error("missing unreserved agent")
    await advanceSandbox(fixture.deps, unreserved, ed.id)
    const first = await fixture.meta.getAgent(fixture.agent.id)
    if (!first) throw new Error("missing shared agent")
    expect(first.sandbox_phase).toBe("creating")
    fixture.limited.lostReplies = 1
    await advanceSandbox(fixture.deps, first).catch(() => null)
    expect(fixture.creates).toHaveLength(1)
    const submitted = await fixture.meta.getAgent(fixture.agent.id)
    const state = JSON.parse(submitted?.sandbox_state_json ?? "{}")
    expect(state.create_request).toBeDefined()
    expect(state.create_submitted_at).toBeDefined()
    await fixture.meta.updateAgent(fixture.agent.id, "default", {
      paused_at: new Date().toISOString(),
    })
    const deps = {
      ...fixture.deps,
      config: {
        ...fixture.deps.config,
        runnerArchive: { url: "https://derive.test/new-runner.tgz", sha256: "a".repeat(64) },
      },
      now: () => new Date(Date.parse(state.create_submitted_at) + 60_000),
    }
    fixture.provisioning.ready = true
    for (let i = 0; i < 6; i++) {
      const agent = await fixture.meta.getAgent(fixture.agent.id)
      if (!agent || agent.sandbox_phase === null) break
      await advanceSandbox(deps, agent)
    }
    expect((await fixture.meta.getAgent(fixture.agent.id))?.sandbox_phase).toBeNull()
    expect(fixture.creates).toHaveLength(2)
    expect(fixture.creates[1]).toEqual(fixture.creates[0])
    expect(fixture.launches.size).toBe(0)
  })

  it.each([
    true,
    false,
  ])("deletes an unsubmitted shared creation with workspace connected: %s", async (configured) => {
    const fixture = await machineFixture(`jobs-boat-shared-unsubmitted-delete-${configured}`, {
      reserveOnly: true,
      fresh: false,
    })
    const unreserved = await fixture.meta.getAgent(fixture.agent.id)
    if (!unreserved) throw new Error("missing unreserved agent")
    await advanceSandbox(fixture.deps, unreserved, ed.id)
    const deleting = () =>
      fixture.app.request(`/v1/agents/${fixture.agent.id}`, {
        method: "DELETE",
        headers: as(owner.email),
      })
    expect((await deleting()).status).toBe(409)
    const paused = await fixture.meta.getAgent(fixture.agent.id)
    if (!paused) throw new Error("missing paused agent")
    if (!configured) {
      const disconnected = await fixture.app.request("/v1/runtime/connection", {
        method: "DELETE",
        headers: as(owner.email),
      })
      expect(disconnected.status).toBe(200)
    }
    await advanceSandbox(fixture.deps, paused)
    expect((await deleting()).status).toBe(204)
    expect(await fixture.meta.getAgent(fixture.agent.id)).toBeNull()
    expect(fixture.creates).toHaveLength(0)
    expect(fixture.launches.size).toBe(0)
  })

  it("does not show a fresh agent a shared sandbox left from before", async () => {
    const fixture = await machineFixture("jobs-boat-fresh-stale-runtime", { fresh: true })
    const agent = await fixture.meta.getAgent(fixture.agent.id)
    if (!agent) throw new Error("missing agent")
    await fixture.meta.transitionAgentSandbox(agent.id, agent.org_id, agent.sandbox_rev, {
      phase: "failed",
      state_json: JSON.stringify({ provider: "boat", failures: 1, create_problem: "old sandbox" }),
    })
    const response = await fixture.app.request(`/v1/agents/${fixture.agent.id}`, {
      headers: as(owner.email),
    })
    const visible = (await response.json()) as {
      runtime: { phase: string | null; reason: string | null }
    }
    expect(visible.runtime).toMatchObject({ phase: null, reason: null })
    const fresh = await fixture.meta.getAgent(agent.id)
    if (!fresh) throw new Error("missing agent")
    await fixture.meta.transitionAgentSandbox(agent.id, agent.org_id, fresh.sandbox_rev, {
      phase: "failed",
      state_json: JSON.stringify({ failures: 1, failed_at: new Date().toISOString() }),
    })
    const retry = await fixture.app.request(`/v1/agents/${agent.id}`, { headers: as(owner.email) })
    expect(await retry.json()).toMatchObject({
      runtime: { provider: "boat", phase: null, reason: null },
    })
  })

  it("retains a legacy shared creation without guessing its key's age", async () => {
    const fixture = await machineFixture("jobs-boat-shared-create-legacy", {
      reserveOnly: true,
      fresh: false,
    })
    const unreserved = await fixture.meta.getAgent(fixture.agent.id)
    if (!unreserved) throw new Error("missing unreserved agent")
    await advanceSandbox(fixture.deps, unreserved, ed.id)
    const first = await fixture.meta.getAgent(fixture.agent.id)
    if (!first) throw new Error("missing shared agent")
    const state = JSON.parse(first.sandbox_state_json ?? "{}")
    delete state.create_request
    delete state.create_submitted_at
    const legacy = await fixture.meta.transitionAgentSandbox(
      first.id,
      first.org_id,
      first.sandbox_rev,
      { phase: "creating", state_json: JSON.stringify(state) },
    )
    if (!legacy) throw new Error("could not seed legacy agent")
    await advanceSandbox(fixture.deps, legacy)
    const after = await fixture.meta.getAgent(fixture.agent.id)
    expect(fixture.creates).toHaveLength(0)
    expect(after?.sandbox_phase).toBe("creating")
    expect(JSON.parse(after?.sandbox_state_json ?? "{}").generation).toBe(state.generation)
    expect(JSON.parse(after?.sandbox_state_json ?? "{}").create_problem).toMatch(/manual recovery/)
    const response = await fixture.app.request(`/v1/agents/${fixture.agent.id}`, {
      headers: as(owner.email),
    })
    expect(response.status).toBe(200)
    const visible = (await response.json()) as { runtime: { reason: string | null } }
    expect(visible.runtime.reason).toMatch(/manual recovery/)
    expect(JSON.stringify(visible)).not.toContain("create_request")
    expect(JSON.stringify(visible)).not.toContain(workspaceKey)
  })

  const attemptCreate = async (
    fixture: Awaited<ReturnType<typeof machineFixture>>,
    deps = fixture.deps,
  ) => {
    for (let i = 0; i < 4 && fixture.creates.length === 0; i++) {
      const current = await fixture.meta.getJob(fixture.job.id)
      if (!current) throw new Error("missing creating job")
      await advanceMachineJob(deps, current).catch(() => null)
    }
    expect(fixture.creates).toHaveLength(1)
  }

  it("replays the durable create body after response loss and deployment changes", async () => {
    const fixture = await machineFixture("jobs-boat-create-replay", { reserveOnly: true })
    await fixture.until("creating")
    fixture.limited.lostReplies = 1
    await attemptCreate(fixture)
    const first = await fixture.meta.getJob(fixture.job.id)
    const machine = JSON.parse(first?.machine_json ?? "{}")
    expect(machine.own.create_request).toBeDefined()
    expect(machine.own.create_submitted_at).toBeDefined()
    if (!first) throw new Error("missing submitted job")
    await advanceMachineJob(
      {
        ...fixture.deps,
        config: {
          ...fixture.deps.config,
          runnerArchive: { url: "https://derive.test/new-runner.tgz", sha256: "a".repeat(64) },
        },
        now: () => new Date(Date.parse(machine.own.create_submitted_at) + 60_000),
      },
      first,
    )
    expect((await fixture.meta.getJob(fixture.job.id))?.machine_phase).toBe("provisioning")
    expect(fixture.creates[1]).toEqual(fixture.creates[0])
    expect(fixture.boxes.size).toBe(1)
    expect(fixture.creates[1]?.body.setupScript).toContain("@derive-to/cli@")
    expect(fixture.creates[1]?.body.setupScript).not.toContain("new-runner.tgz")
  })

  it.each([
    "cancel",
    "deadline",
    "lease",
  ])("recovers a submitted create after %s and deletes without launching", async (stop) => {
    const fixture = await machineFixture(`jobs-boat-create-retire-${stop}`, {
      reserveOnly: true,
    })
    await fixture.until("creating")
    fixture.limited.lostReplies = 1
    await attemptCreate(fixture)
    const first = await fixture.meta.getJob(fixture.job.id)
    const machine = JSON.parse(first?.machine_json ?? "{}")
    const deps =
      stop === "cancel"
        ? fixture.deps
        : {
            ...fixture.deps,
            now: () => new Date(Date.parse(machine.deadline_at) + (stop === "lease" ? 600_001 : 1)),
          }
    if (stop === "cancel")
      await fixture.app.request(`/v1/jobs/${fixture.job.id}/cancel`, {
        method: "POST",
        headers: as(ed.email),
      })
    if (stop === "lease") await fixture.meta.reclaimStaleJobs(deps.now?.().toISOString() ?? "", 3)
    for (let i = 0; i < 8; i++) {
      const current = await fixture.meta.getJob(fixture.job.id)
      if (!current || current.machine_phase === "released") break
      await advanceMachineJob(deps, current)
    }
    expect((await fixture.meta.getJob(fixture.job.id))?.machine_phase).toBe("released")
    expect(fixture.creates).toHaveLength(2)
    expect(fixture.creates[1]).toEqual(fixture.creates[0])
    expect(fixture.launches.size).toBe(0)
  })

  it("settles the turn deadline while a submitted create operation is still queued", async () => {
    const fixture = await machineFixture("jobs-boat-create-deadline-queued", {
      reserveOnly: true,
    })
    await fixture.until("creating")
    fixture.provisioning.ready = false
    await attemptCreate(fixture)
    const first = await fixture.meta.getJob(fixture.job.id)
    if (!first) throw new Error("missing provisioning job")
    expect(first.machine_phase).toBe("provisioning")
    const machine = JSON.parse(first.machine_json ?? "{}")
    const deps = { ...fixture.deps, now: () => new Date(Date.parse(machine.deadline_at) + 1) }
    await advanceMachineJob(deps, first)
    const queued = await fixture.meta.getJob(fixture.job.id)
    expect(queued?.status).not.toBe("running")
    expect(queued?.machine_phase).toBe("provisioning")
    expect(JSON.parse(queued?.machine_json ?? "{}").own.sandbox_id).toBe("bx_1")
    fixture.provisioning.ready = true
    for (let i = 0; i < 6; i++) {
      const current = await fixture.meta.getJob(fixture.job.id)
      if (!current || current.machine_phase === "released") break
      await advanceMachineJob(deps, current)
    }
    expect((await fixture.meta.getJob(fixture.job.id))?.machine_phase).toBe("released")
    expect(fixture.launches.size).toBe(0)
  })

  it("fences a refusing first attempt against an accepted concurrent replay", async () => {
    const fixture = await machineFixture("jobs-boat-create-concurrent-refusal", {
      reserveOnly: true,
    })
    await fixture.until("creating")
    const first = await fixture.meta.getJob(fixture.job.id)
    if (!first) throw new Error("missing reserved job")
    let refuse = () => {}
    let accepted = () => {}
    fixture.createOutcome.status = 422
    fixture.createOutcome.holdNext = new Promise<void>((resolve) => {
      refuse = resolve
    })
    const original = advanceMachineJob(fixture.deps, first)
    await vi.waitFor(() => expect(fixture.creates).toHaveLength(1))
    const replaying = await fixture.meta.getJob(fixture.job.id)
    if (!replaying) throw new Error("missing submitted job")
    fixture.createOutcome.status = 200
    fixture.createOutcome.holdNext = new Promise<void>((resolve) => {
      accepted = resolve
    })
    const replay = advanceMachineJob(fixture.deps, replaying)
    await vi.waitFor(() => expect(fixture.creates).toHaveLength(2))
    try {
      refuse()
      await original
      expect((await fixture.meta.getJob(fixture.job.id))?.machine_phase).toBe("creating")
      expect((await fixture.meta.getJob(fixture.job.id))?.status).toBe("running")
      accepted()
      await replay
      const after = await fixture.meta.getJob(fixture.job.id)
      expect(after?.machine_phase).toBe("provisioning")
      expect(after?.status).toBe("running")
      expect(JSON.parse(after?.machine_json ?? "{}").own.sandbox_id).toBe("bx_1")
      expect(fixture.creates[1]).toEqual(fixture.creates[0])
      expect(fixture.launches.size).toBe(0)
    } finally {
      refuse()
      accepted()
      await Promise.allSettled([original, replay])
    }
  })

  it("settles a persisted recovery diagnostic after interruption before job failure", async () => {
    const fixture = await machineFixture("jobs-boat-create-held-interruption", {
      reserveOnly: true,
    })
    await fixture.until("creating")
    const first = await fixture.meta.getJob(fixture.job.id)
    if (!first) throw new Error("missing reserved job")
    const machine = JSON.parse(first.machine_json ?? "{}")
    const reason = "This machine creation needs manual recovery: its result is unknown."
    machine.own.create_problem = reason
    machine.waiting = { reason, until: "9999-12-31T23:59:59.999Z" }
    const interrupted = await fixture.meta.transitionJobMachine(first.id, first.machine_rev, {
      phase: "creating",
      machine_json: JSON.stringify(machine),
    })
    if (!interrupted) throw new Error("could not persist interrupted recovery diagnostic")
    await advanceMachineJob(fixture.deps, interrupted)
    const after = await fixture.meta.getJob(fixture.job.id)
    expect(after?.status).not.toBe("running")
    expect(after?.machine_phase).toBe("creating")
    expect(JSON.parse(after?.machine_json ?? "{}").own.generation).toBe(machine.own.generation)
    expect(fixture.creates).toHaveLength(0)
  })

  it("does not submit a reserved create once its turn deadline has passed", async () => {
    const fixture = await machineFixture("jobs-boat-create-expired-unsubmitted", {
      reserveOnly: true,
    })
    await fixture.until("creating")
    const first = await fixture.meta.getJob(fixture.job.id)
    const machine = JSON.parse(first?.machine_json ?? "{}")
    if (!first) throw new Error("missing reserved job")
    await advanceMachineJob(
      { ...fixture.deps, now: () => new Date(Date.parse(machine.deadline_at) + 1) },
      first,
    )
    expect(fixture.creates).toHaveLength(0)
    expect((await fixture.meta.getJob(fixture.job.id))?.machine_phase).toBe("released")
  })

  it("releases a definitive preallocation refusal without retrying for the entire turn", async () => {
    const fixture = await machineFixture("jobs-boat-create-refused", { reserveOnly: true })
    await fixture.until("creating")
    fixture.createOutcome.status = 422
    await attemptCreate(fixture)
    expect((await fixture.meta.getJob(fixture.job.id))?.machine_phase).toBe("released")
    expect((await fixture.meta.getJob(fixture.job.id))?.status).not.toBe("running")
  })

  it("retains an unknown allocation if a later retry is refused", async () => {
    const fixture = await machineFixture("jobs-boat-create-uncertain-refused", {
      reserveOnly: true,
    })
    await fixture.until("creating")
    fixture.limited.lostReplies = 1
    await attemptCreate(fixture)
    fixture.createOutcome.status = 422
    const first = await fixture.meta.getJob(fixture.job.id)
    if (!first) throw new Error("missing uncertain job")
    const machine = JSON.parse(first.machine_json ?? "{}")
    await advanceMachineJob(
      { ...fixture.deps, now: () => new Date(Date.parse(machine.deadline_at) + 1) },
      first,
    )
    const after = await fixture.meta.getJob(fixture.job.id)
    expect(after?.machine_phase).toBe("creating")
    expect(after?.status).not.toBe("running")
    expect(JSON.parse(after?.machine_json ?? "{}").own).toMatchObject({
      generation: machine.own.generation,
      create_request: machine.own.create_request,
      create_submitted_at: machine.own.create_submitted_at,
    })
  })

  it("does not invent a replay body for a legacy uncertain create", async () => {
    const fixture = await machineFixture("jobs-boat-create-legacy", { reserveOnly: true })
    await fixture.until("creating")
    const first = await fixture.meta.getJob(fixture.job.id)
    if (!first) throw new Error("missing legacy job")
    const machine = JSON.parse(first.machine_json ?? "{}")
    delete machine.own.create_request
    delete machine.own.create_submitted_at
    const legacy = await fixture.meta.transitionJobMachine(first.id, first.machine_rev, {
      phase: "creating",
      machine_json: JSON.stringify(machine),
    })
    if (!legacy) throw new Error("could not seed legacy state")
    await advanceMachineJob(fixture.deps, legacy)
    const after = await fixture.meta.getJob(fixture.job.id)
    expect(fixture.creates).toHaveLength(0)
    expect(after?.machine_phase).toBe("creating")
    expect(JSON.parse(after?.machine_json ?? "{}").own.generation).toBe(machine.own.generation)
    expect(JSON.parse(after?.machine_json ?? "{}").waiting.reason).toMatch(/manual recovery/)
  })

  it("only the running session's starter is listed for SSH on the sandbox", async () => {
    const { app, meta, job, agent, until, sshGrants } = await machineFixture("jobs-boat-attach", {
      session: true,
    })
    await until("running")
    const publicKey = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOx3 ed@laptop"
    const attach = (headers: Record<string, string>) =>
      app.request(`/v1/jobs/${job.id}/attach`, jsonAs(headers, { public_key: publicKey }))
    expect((await attach(as(owner.email))).status).toBe(403)
    expect((await attach(as(outsider.email))).status).toBe(404)
    expect((await attach(bearer(agent.token))).status).toBe(403)
    expect(sshGrants).toEqual([])
    const opened = await attach(as(ed.email))
    expect(opened.status).toBe(200)
    const current = await meta.getJob(job.id)
    expect(await opened.json()).toEqual({
      host: "203.0.113.10",
      port: 22,
      user: "user",
      host_key: "ssh-ed25519 AAAAhost",
      tmux_session: "derive",
    })
    const granted = [publicKey]
    expect(sshGrants).toEqual(granted)
    const relayed = await app.request(`/v1/jobs/${job.id}/ssh`, {
      headers: {
        ...as(ed.email),
        upgrade: "websocket",
        "x-derive-job-claim": current?.started_at ?? "",
      },
    })
    expect(relayed.status).toBe(404)
    if (!current) throw new Error("missing attached Boat session")
    const machine = JSON.parse(current.machine_json ?? "{}")
    await meta.transitionJobMachine(job.id, current.machine_rev, { phase: "parked" })
    expect((await attach(as(ed.email))).status).toBe(409)
    const parked = await meta.getJob(job.id)
    if (!parked) throw new Error("missing parked Boat session")
    await meta.transitionJobMachine(job.id, parked.machine_rev, {
      phase: "running",
      machine_json: JSON.stringify(machine),
    })
    await meta.updateJob(job.id, { meta_json: "{}" })
    expect((await attach(as(ed.email))).status).toBe(409)
    await meta.updateJob(job.id, { meta_json: current.meta_json })
    const fresh = await meta.getJob(job.id)
    if (!fresh) throw new Error("missing running Boat session")
    delete machine.own
    await meta.transitionJobMachine(job.id, fresh.machine_rev, {
      phase: "running",
      machine_json: JSON.stringify(machine),
    })
    expect((await attach(as(ed.email))).status).toBe(409)
    expect(sshGrants).toEqual(granted)
  })

  it("recovers a lost launch response from the runner marker without a second launch", async () => {
    const { meta, deps, job, until, boat } = await machineFixture("jobs-boat-legacy-launch", {
      reserveOnly: true,
    })
    await until("ready")
    const ready = await meta.getJob(job.id)
    if (!ready) throw new Error("missing ready Boat job")
    const machine = JSON.parse(ready.machine_json ?? "{}")
    machine.launch_timeout_seconds = Math.ceil(
      (Date.parse(machine.deadline_at) - Date.now()) / 1000,
    )
    const launching = await meta.transitionJobMachine(job.id, ready.machine_rev, {
      phase: "launching",
      machine_json: JSON.stringify(machine),
    })
    if (!launching) throw new Error("legacy launch reservation lost")
    boat.limited.lostLaunchReplies = 1
    await expect(advanceMachineJob(deps, launching)).rejects.toThrow(
      "boat.dev request outcome is unknown",
    )
    expect((await meta.getJob(job.id))?.machine_phase).toBe("launching")
    const replay = await meta.getJob(job.id)
    if (!replay) throw new Error("missing legacy launch for replay")
    await advanceMachineJob(deps, replay)
    const running = await meta.getJob(job.id)
    expect(running?.machine_phase).toBe("running")
    expect(boat.calls.filter((call) => call.startsWith("launch"))).toEqual(["launch bx_1"])
    expect(boat.launches.size).toBe(1)
    const [operation] = boat.launches.keys()
    expect(operation).toMatch(/^[a-f0-9]{64}$/)
    expect(JSON.parse(running?.machine_json ?? "{}").process_id).toBe(`derive:${operation}`)
    expect(boat.boxes.get("bx_1")?.env?.RUNNER_TIMEOUT_MS).toBe(
      String(machine.launch_timeout_seconds * 1000),
    )
  })
})
