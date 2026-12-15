import { randomBytes } from "node:crypto"
import { type AgentRecord, newId, type OrtamHost, roleAllows } from "@derive/core"
import { OpenAPIHono, z } from "@hono/zod-openapi"
import type { Context } from "hono"
import type { BlankEnv } from "hono/types"
import type { AppContext } from "../context"
import { agentWritesOff } from "../lib/agent-writes"
import { mintToken, sha256 } from "../lib/crypto"
import { fail, readJson } from "../lib/http"
import { managedByOrtam } from "../lib/job-policy"
import { needsScheduledJob, scheduleWindows } from "../lib/schedule"

const publicHost = (host: OrtamHost | null) =>
  host && { id: host.id, name: host.name, seen_at: host.seen_at }

type Connected = OrtamHost & { org_id: string; user_id: string }

function owns(host: Connected, agent: AgentRecord) {
  return (
    agent.ortam_host &&
    agent.machine === "owner" &&
    agent.org_id === host.org_id &&
    agent.created_by === host.user_id
  )
}

export function ortamRoutes(
  ctx: AppContext,
  pull: (c: Context, agent: AgentRecord) => Promise<Response>,
) {
  const app = new OpenAPIHono<BlankEnv>()
  const { meta, requireDirectHuman, requireWorkspace } = ctx

  app.use("*", async (c, next) => {
    c.header("Cache-Control", "no-store")
    await next()
  })

  // authz-exempt: a rate-limited pairing request grants no access until a human approves it.
  app.post("/connect", async (c) => {
    const limited = await ctx.limited(c, ctx.unlockLimiter)
    if (limited) return limited
    const input = await readJson(c, z.object({ name: z.string().regex(/^[A-Za-z0-9._-]{1,253}$/) }))
    if (input instanceof Response) return input
    const token = mintToken("dkhost")
    const code = randomBytes(6).toString("hex").toUpperCase()
    const expires_at = new Date(Date.now() + 10 * 60_000).toISOString()
    await meta.createOrtamHost(
      {
        id: newId("host"),
        name: input.name,
        token_hash: sha256(token),
        code_hash: sha256(code),
        expires_at,
      },
      new Date().toISOString(),
    )
    return c.json({ token, code, expires_at }, 201)
  })

  app.get("/host", async (c) => {
    const human = await requireDirectHuman(c)
    if (human instanceof Response) return human
    const org = await requireWorkspace(c, "read")
    if (org instanceof Response) return org
    if (managedByOrtam(ctx.deps.ortam, org, human.id))
      return c.json({ workspace_id: org, host: null, managed: true })
    return c.json({ workspace_id: org, host: publicHost(await meta.getOrtamHost(org, human.id)) })
  })

  app.post("/host", async (c) => {
    const human = await requireDirectHuman(c)
    if (human instanceof Response) return human
    const org = await requireWorkspace(c, "publish")
    if (org instanceof Response) return org
    const limited = await ctx.limited(c, ctx.unlockLimiter)
    if (limited) return limited
    const input = await readJson(
      c,
      z.object({ workspace_id: z.string(), code: z.string().regex(/^[A-F0-9]{12}$/) }),
    )
    if (input instanceof Response) return input
    if (org !== input.workspace_id)
      return fail(c, 409, "Your workspace changed. Check the workspace and try again.")
    if (managedByOrtam(ctx.deps.ortam, org, human.id))
      return fail(c, 409, "Derive manages this Ortam connection.")
    const host = await meta.approveOrtamHost(
      sha256(input.code),
      org,
      human.id,
      new Date().toISOString(),
    )
    if (!host)
      return fail(
        c,
        409,
        "Check the code or run derive connect again. Disconnect any existing host first.",
      )
    return c.json({ workspace_id: org, host: publicHost(host) })
  })

  app.delete("/host/:id", async (c) => {
    const human = await requireDirectHuman(c)
    if (human instanceof Response) return human
    const org = await requireWorkspace(c, "read")
    if (org instanceof Response) return org
    if (!(await meta.revokeOrtamHost(c.req.param("id"), org, human.id)))
      return fail(c, 404, "Host no longer connected.")
    return c.json({ workspace_id: org, host: null })
  })

  const requireOrtamHost = async (c: Context, pairing = false): Promise<Connected | Response> => {
    const token = c.req.header("authorization")?.match(/^Bearer (dkhost_[a-f0-9]{64})$/)?.[1]
    const host = token && (await meta.findOrtamHost(sha256(token), new Date().toISOString()))
    if (!host) return fail(c, 403, "Run derive connect to connect this host.")
    const { org_id, user_id } = host
    if (!org_id || !user_id)
      return pairing
        ? c.json({ state: "pending" })
        : fail(c, 403, "Approve this host in Settings → Machines.")
    const org = c.req.header("x-derive-workspace")
    const member = await meta.getMembership(org_id, user_id)
    if (
      managedByOrtam(ctx.deps.ortam, org_id, user_id) ||
      (org !== undefined && org !== org_id) ||
      !member ||
      !roleAllows(member.role, "publish")
    )
      return fail(c, 403, "Host access denied.")
    return { ...host, org_id, user_id }
  }

  app.get("/connect", async (c) => {
    const host = await requireOrtamHost(c, true)
    if (host instanceof Response) return host
    const workspace = await meta.getWorkspace(host.org_id)
    if (!workspace) return fail(c, 403, "Workspace unavailable.")
    return c.json({
      state: "connected",
      id: host.id,
      workspace_id: workspace.id,
      workspace_name: workspace.name,
      creator_id: host.user_id,
    })
  })

  app.get("/agents", async (c) => {
    const host = await requireOrtamHost(c)
    if (host instanceof Response) return host
    const now = new Date()
    if (!host.seen_at || now.getTime() - Date.parse(host.seen_at) > 60_000)
      await meta.touchOrtamHost(host.id, now.toISOString())
    const work = await meta.listOrtamWork(
      host.org_id,
      host.user_id,
      now.toISOString(),
      !(await agentWritesOff(meta, host.org_id)),
    )
    const agents = new Map<string, { id: string; computer: string | null }>()
    const scheduleWindow = scheduleWindows(now)
    for (const row of work) {
      if (agents.has(row.id)) continue
      if (row.cron !== null) {
        const window = scheduleWindow(row)
        if (!window || !needsScheduledJob(window, row)) continue
      }
      agents.set(row.id, { id: row.id, computer: row.computer })
    }
    return c.json({ agents: [...agents.values()] })
  })

  app.post("/agents/:id/pull", async (c) => {
    const host = await requireOrtamHost(c)
    if (host instanceof Response) return host
    const agent = await meta.getAgent(c.req.param("id"))
    if (!agent || !owns(host, agent)) return fail(c, 403, "This agent does not run on this host.")
    return pull(c, agent)
  })

  app.get("/jobs/:id", async (c) => {
    const host = await requireOrtamHost(c)
    if (host instanceof Response) return host
    const job = await meta.getJob(c.req.param("id"))
    const agent = job && job.org_id === host.org_id && (await meta.getAgent(job.agent_id))
    if (!job || !agent || !owns(host, agent)) return fail(c, 404, "Job not found.")
    const { id, agent_id, status, started_at } = job
    return c.json({ id, agent_id, status, started_at })
  })
  return app
}
