import { randomUUID } from "node:crypto"
import {
  type AgentRecord,
  type AgentSandbox,
  type ConnectionRecord,
  capRole,
  EXECUTION_EFFORTS,
  JOB_OPEN_STATUSES,
  newId,
  normalizeSelectors,
  parseAgentSandbox,
  type Role,
  SANDBOX_SIZES,
  type TriggerRecord,
} from "@derive/core"
import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi"
import type { BlankEnv } from "hono/types"
import type { AppContext } from "../context"
import { connectionBindError, parseConnectionIds } from "../lib/broker"
import { EnvironmentBindings, readEnvironmentBindings } from "../lib/context-environment"
import { sha256 } from "../lib/crypto"
import { GithubOn, githubEventsSetup, parseOn } from "../lib/github-events"
import { bail, fail, readJson } from "../lib/http"
import { machineDepsFrom, replaceIdleSandbox, retireSandbox } from "../lib/job-machine"
import { agentAccess, agentGrant, managedByOrtam } from "../lib/job-policy"
import { agentRepository, cancelJob } from "../lib/jobs"
import { cloudEnabled, retiredSandbox } from "../lib/runtime-connection"
import { previousOccurrence } from "../lib/schedule"
import { agentArtifactRoutes } from "./agent-artifacts"
import { agentMemberRoutes } from "./agent-members"

/** The machine an agent's Derive jobs run on (core AgentSandbox). */
const AgentSandboxSchema = z
  .object({
    snapshot: z
      .string()
      .trim()
      .regex(/^[A-Za-z0-9._-]{1,120}$/)
      .optional()
      .describe("A prepared provider image, such as a Boat named snapshot."),
    environment: z
      .string()
      .trim()
      .regex(/^[A-Za-z0-9._-]{1,120}$/)
      .optional()
      .describe(
        "A provider environment to attach, with its repositories and secrets. Absent: none of the account's secrets.",
      ),
    size: z.enum(SANDBOX_SIZES).optional().describe("Machine size."),
    fresh: z
      .boolean()
      .optional()
      .describe("Build a new machine from the snapshot for every task instead of resuming."),
    check: z
      .string()
      .max(2_000)
      .optional()
      .describe(
        "Shell command run before the harness starts. A nonzero exit ends the task with its output and spends no model tokens.",
      ),
  })
  .openapi("AgentSandbox")

/** Store a machine spec; an empty one clears it. Undefined leaves it untouched. */
const sandboxJson = (spec: AgentSandbox | undefined) => {
  if (spec === undefined) return undefined
  const clean = parseAgentSandbox(JSON.stringify(spec))
  return Object.keys(clean).length ? JSON.stringify(clean) : null
}

/** Agent registry (Admin-managed) + the agent's pull inbox of @mentions. The Agent +
 *  ConnectedAgent response schemas are the single source for the web client's types
 *  (generated from the OpenAPI spec). The agent inbox endpoints (bearer-authed, consumed
 *  by agents not the web UI) stay plain routes. */
export const agentRoutes = (ctx: AppContext) => {
  const { meta, deps, agentFor, privateOwnerId, requireUser, requireWorkspace } = ctx
  const app = new OpenAPIHono<BlankEnv>()
  app.route("/", agentArtifactRoutes(ctx))
  app.route("/", agentMemberRoutes(ctx))

  app.openapi(
    createRoute({
      method: "get",
      path: "/v1/agents/runtime",
      tags: ["Agents"],
      summary: "Cloud runtime available to this workspace.",
      responses: {
        200: {
          description: "Runtime availability, without credentials.",
          content: {
            "application/json": {
              schema: z.object({
                enabled: z.boolean(),
                provider: z.literal("boat").nullable(),
              }),
            },
          },
        },
      },
    }),
    async (c) => {
      const org = await requireWorkspace(c, "read")
      if (org instanceof Response) return bail(org)
      const enabled = await cloudEnabled(meta, deps.runtime, org)
      return c.json({
        enabled,
        provider: enabled ? ("boat" as const) : null,
      })
    },
  )

  const parseIds = (raw: string | null): string[] => {
    try {
      const v = raw ? (JSON.parse(raw) as unknown) : []
      return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []
    } catch {
      return []
    }
  }
  // One bound source or secret, by name. Never a value, never a credential.
  const sourceJson = (cn: ConnectionRecord) => ({
    id: cn.id,
    name:
      cn.kind === "mcp" && cn.base_url
        ? cn.base_url.replace(/^https?:\/\//, "")
        : cn.scopes_label?.trim() || (cn.kind === "secret" ? "Stored secret" : cn.toolkit),
    kind: cn.kind,
    scope: cn.scope,
    status: cn.status,
  })
  type AgentSourceJson = ReturnType<typeof sourceJson>
  const boundIds = (a: AgentRecord): string[] => [
    ...new Set([
      ...parseIds(a.connection_ids_json),
      ...Object.values(readEnvironmentBindings(a.environment_json)),
    ]),
  ]
  // What these agents are bound to, by name: their sources and the secrets behind their
  // environment variables. A viewer who cannot list a teammate's personal secret still sees
  // what the agent reads, so a row is never a bare id. One query for any number of agents;
  // a row that no longer exists is simply absent.
  const sourcesOf = async (list: AgentRecord[]): Promise<Map<string, AgentSourceJson[]>> => {
    const ids = [...new Set(list.flatMap(boundIds))]
    const rows = ids.length ? await meta.getConnectionsByIds(ids).catch(() => []) : []
    const byId = new Map(rows.map((cn) => [cn.id, cn]))
    return new Map(
      list.map((a) => [
        a.id,
        boundIds(a).flatMap((id) => {
          const cn = byId.get(id)
          return cn && cn.org_id === a.org_id ? [sourceJson(cn)] : []
        }),
      ]),
    )
  }
  const sourcesOfOne = async (a: AgentRecord) => (await sourcesOf([a])).get(a.id) ?? []
  const agentJson = async (
    a: AgentRecord,
    extra: {
      instructions_short_id?: string | null
      sources?: AgentSourceJson[]
    } = {},
  ) => {
    const environment = readEnvironmentBindings(a.environment_json)
    const sandboxState =
      a.machine === "derive" && deps.runtime && a.sandbox_state_json
        ? JSON.parse(a.sandbox_state_json)
        : null
    const sandbox = parseAgentSandbox(a.sandbox_json)
    return {
      id: a.id,
      name: a.name,
      role: a.role,
      managed: a.managed === 1,
      created_by: a.created_by,
      created_at: a.created_at,
      description: a.description,
      instructions_short_id: extra.instructions_short_id ?? null,
      machine: a.machine,
      computer: a.computer,
      ortam_host: a.ortam_host === 1,
      ...(a.ortam_host && managedByOrtam(deps.ortam, a.org_id, a.created_by)
        ? { ortam_managed: true }
        : {}),
      runtime:
        a.machine === "derive" && deps.runtime && !retiredSandbox(a)
          ? {
              provider: "boat" as const,
              // A fresh agent's tasks each get their own machine. A shared sandbox left from
              // before it went fresh is not what its tasks wait on, so its phase is not shown.
              phase: sandbox.fresh ? null : a.sandbox_phase,
              reason: sandbox.fresh ? null : (sandboxState?.create_problem ?? null),
            }
          : null,
      provider: a.provider,
      model: a.model,
      effort: a.effort,
      sandbox,
      ask_policy: a.ask_policy,
      spend_policy: a.spend_policy,
      write_policy: a.write_policy,
      paused: a.paused_at !== null,
      seen_at: a.seen_at,
      max_run_ms: a.max_run_ms,
      max_concurrency: a.max_concurrency,
      connection_ids: parseIds(a.connection_ids_json),
      repository: agentRepository(a),
      environment,
      environment_names: Object.keys(environment),
      sources: extra.sources ?? [],
      account_id: a.account_id,
    }
  }

  const triggerJson = (t: TriggerRecord) => ({
    id: t.id,
    agent_id: t.agent_id,
    kind: t.kind,
    cron: t.cron,
    tz: t.tz,
    on_event: t.on_event,
    on: t.kind === "event" ? parseOn(t.on_event) : null,
    instruction: t.instruction,
    subject: t.subject_json ? (JSON.parse(t.subject_json) as unknown as object) : null,
    enabled: t.enabled === 1,
    revision: t.revision,
    created_at: t.created_at,
  })

  /** The short id of an agent's instructions artifact, for the wire. */
  const instructionsShortId = async (a: AgentRecord): Promise<string | null> =>
    a.instructions_artifact_id
      ? ((await meta.getArtifactById(a.instructions_artifact_id).catch(() => null))?.short_id ??
        null)
      : null

  // A workspace-registered agent, without its token hash.
  const AgentSource = z
    .object({
      id: z.string(),
      name: z.string().describe("The source's name, or a secret's label. Never a value."),
      kind: z.enum(["oauth", "secret", "github_app", "slack", "mcp", "runtime"]),
      scope: z.enum(["personal", "workspace"]),
      status: z.enum(["active", "pending", "revoked"]),
    })
    .openapi("AgentSource")

  const Agent = z
    .object({
      id: z.string(),
      name: z.string(),
      role: z
        .enum(["viewer", "commenter", "editor", "owner"])
        .describe(
          "Permission level; commenter comments only, editor can write, owner never allowed. Defaults to editor, capped at the creator's seat.",
        ),
      managed: z
        .boolean()
        .describe(
          "Made automatically for one imported paper, not named by a person. Never listed over MCP, asked, or used as a workflow step.",
        ),
      created_by: z
        .string()
        .nullable()
        .describe("The user who registered the agent — who it publishes and bills on behalf of."),
      created_at: z.string(),
      description: z.string().nullable().describe("One line: what this agent does."),
      instructions_short_id: z
        .string()
        .nullable()
        .describe("The artifact it reads before every job. Null for a connected tool."),
      machine: z
        .enum(["owner", "derive"])
        .describe("Where its jobs run: the owner's runner or MCP session, or a Derive sandbox."),
      ortam_managed: z.boolean().optional().describe("Derive starts jobs directly through Ortam."),
      ortam_host: z.boolean().describe("This agent runs on its creator's Ortam host."),
      computer: z
        .string()
        .nullable()
        .optional()
        .describe("The computer pinned to this owner runner."),
      provider: z.enum(["claude-code", "codex"]).describe("Which coding agent runs its jobs."),
      runtime: z
        .object({
          provider: z.literal("boat"),
          reason: z.string().nullable().optional(),
          phase: z
            .enum(["creating", "provisioning", "stopping", "ready", "busy", "deleting", "failed"])
            .nullable(),
        })
        .nullable()
        .optional()
        .describe("Cloud sandbox availability and progress. No credentials."),
      model: z.string().nullable(),
      effort: z.string().nullable().describe("Harness reasoning level. Null is its default."),
      sandbox: AgentSandboxSchema.describe(
        "The machine its Derive jobs run on. Empty uses the workspace default.",
      ),
      ask_policy: z.enum(["workspace", "invited"]),
      spend_policy: z
        .enum(["asker", "creator"])
        .describe(
          "asker: each job runs on its asker's model account and secrets. creator: on its creator's, lent to everyone who may ask.",
        ),
      write_policy: z
        .enum(["publish", "review"])
        .describe(
          "publish: its writes go live like a person's. review: they still go live, and every new version it writes to an existing page opens a review round for the person it acts for.",
        ),
      paused: z.boolean(),
      seen_at: z.string().nullable().describe("When its runner last pulled work."),
      max_run_ms: z.number().nullable(),
      max_concurrency: z.number(),
      connection_ids: z.array(z.string()).describe("Sources it can reach."),
      repository: z
        .string()
        .nullable()
        .describe("Where its tasks work when an ask names no repository."),
      environment: z
        .record(z.string(), z.string())
        .describe(
          "Environment variables its jobs get: NAME → the id of a saved secret. Never values.",
        ),
      environment_names: z
        .array(z.string())
        .describe("Environment variable names bound to credentials. Never values."),
      sources: z
        .array(AgentSource)
        .describe(
          "Every source and secret it is bound to, by name: connection_ids and the secrets behind environment. Never values.",
        ),
      account_id: z.string().nullable(),
    })
    .openapi("Agent")

  const Trigger = z
    .object({
      id: z.string(),
      agent_id: z.string(),
      kind: z.enum(["schedule", "event"]),
      cron: z.string().nullable(),
      tz: z.string().nullable(),
      on_event: z.string().nullable(),
      on: GithubOn.nullable().describe("An event trigger: what starts it."),
      notice: z
        .string()
        .nullable()
        .optional()
        .describe("Set up still needed before events arrive, on save."),
      instruction: z.string(),
      subject: z
        .union([
          z.object({ kind: z.literal("artifact"), id: z.string() }),
          z.object({ kind: z.literal("collection"), id: z.string() }),
          z.object({ kind: z.literal("tag"), tag: z.string() }),
        ])
        .nullable(),
      enabled: z.boolean(),
      revision: z.number(),
      created_at: z.string(),
    })
    .openapi("AgentTrigger")

  // An OAuth agent the signed-in user authorized to act on their behalf.
  const ConnectedAgent = z
    .object({
      clientId: z
        .string()
        .describe("OAuth client id of the authorized agent (e.g. an MCP client like Claude)"),
      clientName: z.string(),
      scopes: z.array(z.string()).describe("The OAuth scopes this agent was granted"),
      grantedAt: z.string(),
    })
    .openapi("ConnectedAgent")

  app.openapi(
    createRoute({
      method: "get",
      path: "/v1/agents",
      tags: ["Agents"],
      summary: "List the workspace's agents. Every member sees them, like the work they do.",
      responses: {
        200: {
          description: "The workspace's agents.",
          content: {
            "application/json": {
              schema: z.object({
                agents: z.array(
                  Agent.extend({
                    triggers: z.array(Trigger),
                    last_job_at: z
                      .string()
                      .nullable()
                      .describe("When it last had work, among the workspace's recent jobs."),
                    can_ask: z.boolean(),
                    can_manage: z.boolean(),
                  }),
                ),
              }),
            },
          },
        },
      },
    }),
    async (c) => {
      const org = await requireWorkspace(c, "read")
      if (org instanceof Response) return bail(org)
      const agents = await meta.listAgents(org)
      const who = await ctx.actingHuman(c)
      const member = who ? await meta.getMembership(org, who.id) : null
      const caller = await ctx.agentFor(c)
      const grants = new Map(
        who ? (await meta.listAgentGrants(org, who.id)).map((g) => [g.agent_id, g.role]) : [],
      )
      // What the Agents screen groups by, in two queries rather than one per agent: each
      // agent's schedules, and when it last had work.
      const triggers = await meta.listTriggers(org)
      // viewer "" leaves out the built-in Derive's jobs (no agent row to date), so a busy
      // Slack thread cannot crowd real agents out of the window.
      const recent = await meta.listJobs({ orgId: org, viewer: "", limit: 200 })
      const lastJob = new Map<string, string>()
      for (const j of recent) if (!lastJob.has(j.agent_id)) lastJob.set(j.agent_id, j.created_at)
      // Every agent's instructions page, in one lookup rather than one per agent.
      const pageIds = [
        ...new Set(agents.map((a) => a.instructions_artifact_id).filter((x): x is string => !!x)),
      ]
      const pages = pageIds.length ? await meta.getArtifactsByIds(pageIds).catch(() => []) : []
      const shortOf = new Map(pages.map((p) => [p.id, p.short_id]))
      const sources = await sourcesOf(agents)
      return c.json({
        agents: await Promise.all(
          agents.map(async (a) => ({
            ...(await agentJson(a, {
              sources: sources.get(a.id),
              instructions_short_id: a.instructions_artifact_id
                ? (shortOf.get(a.instructions_artifact_id) ?? null)
                : null,
            })),
            triggers: triggers.filter((t) => t.agent_id === a.id).map(triggerJson),
            last_job_at: lastJob.get(a.id) ?? null,
            ...agentAccess(a, member, caller, grants.get(a.id)),
          })),
        ),
      })
    },
  )

  /** Who is managing `agent` in this request, or null. A signed-in person or an owner-scope
   *  grant manages what canManageAgent allows (their own agents, or any as workspace owner). A
   *  narrower grant, such as the publish grant a coding session creates agents with, manages
   *  only the agents its person created. */
  const managerOf = async (
    c: Parameters<typeof requireUser>[0],
    agent: AgentRecord | null | undefined,
  ): Promise<string | null> => {
    if (!agent) return null
    const who = await ctx.actingHuman(c)
    if (!who) return null
    return agentAccess(
      agent,
      await meta.getMembership(agent.org_id, who.id),
      await ctx.agentFor(c),
      await agentGrant(meta, agent, who.id),
    ).can_manage
      ? who.id
      : null
  }

  /** Refuse a definition the manager could not grant: a role above their own seat, or
   *  connections they may not attach (a teammate's personal ones; workspace ones without
   *  manage). The agent acts with these, so they are checked where they are set. */
  const definitionError = async (
    c: Parameters<typeof requireUser>[0],
    org: string,
    manager: string | null,
    b: {
      role?: unknown
      connection_ids?: string[]
      environment?: Record<string, string>
      sandbox?: AgentSandbox
    },
  ): Promise<string | null> => {
    // A snapshot or environment carries the company's code, tools, and secrets into the agent's
    // machine, so the workspace owner chooses it, like the sandbox connection itself.
    if ((b.sandbox?.snapshot || b.sandbox?.environment) && !(await ctx.workspaceCan(c, "manage")))
      return "only a workspace owner can choose an agent's machine snapshot or environment"
    if (typeof b.role === "string" && manager) {
      const seat = (await meta.getMembership(org, manager).catch(() => null))?.role
      if (!seat || capRole(b.role as Role, seat) !== b.role)
        return "an agent's role cannot be above your own"
    }
    // Environment variables bind saved secrets, under the same ownership rule as sources.
    const secretIds = [...new Set(Object.values(b.environment ?? {}))]
    if (secretIds.length) {
      const found = await meta.getConnectionsByIds(secretIds)
      if (found.length !== secretIds.length || found.some((cn) => cn.kind !== "secret"))
        return "environment variables must name saved secrets"
    }
    const bound = [...(b.connection_ids ?? []), ...secretIds]
    if (!bound.length) return null
    return connectionBindError(
      meta,
      org,
      { userId: manager, canManage: await ctx.workspaceCan(c, "manage") },
      bound,
    )
  }

  /** A default repository works only through a GitHub source for its owner the agent holds. */
  const repositoryError = async (
    repository: string | null | undefined,
    connectionIds: string[],
  ): Promise<string | null> => {
    if (!repository) return null
    const owner = repository.split("/")[0]?.toLowerCase()
    const found = connectionIds.length ? await meta.getConnectionsByIds(connectionIds) : []
    return found.some(
      (cn) =>
        cn.kind === "github_app" &&
        cn.status === "active" &&
        cn.scopes_label?.toLowerCase() === owner,
    )
      ? null
      : `Give this agent a GitHub source for ${repository.split("/")[0]} before choosing ${repository}`
  }

  const openJobs = (orgId: string, agentId: string) =>
    meta.listJobs({ orgId, agentId, status: [...JOB_OPEN_STATUSES], limit: 200 })

  // What an agent's definition may say, on create and on edit. Everything optional on edit.
  const AgentFields = z.object({
    name: z.string().trim().min(1).max(80),
    role: z.enum(["viewer", "commenter", "editor"]),
    description: z.string().trim().max(280).nullable(),
    instructions_short_id: z.string().min(1).max(64).nullable(),
    machine: z.enum(["owner", "derive"]),
    provider: z.enum(["claude-code", "codex"]),
    model: z.string().trim().min(1).max(120).nullable(),
    effort: z.enum(EXECUTION_EFFORTS).nullable(),
    sandbox: AgentSandboxSchema,
    ask_policy: z.enum(["workspace", "invited"]),
    spend_policy: z
      .enum(["asker", "creator"])
      .describe(
        "creator: everyone who may ask runs on your model account and your secrets bound to it. Only the creator sets it.",
      ),
    write_policy: z.enum(["publish", "review"]),
    connection_ids: z.array(z.string().min(1).max(64)).max(20),
    repository: z
      .string()
      .trim()
      .regex(/^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/, "owner/name")
      .nullable()
      .describe("Where its tasks work when an ask names no repository. Needs its GitHub source."),
    environment: EnvironmentBindings,
    max_run_ms: z
      .number()
      .int()
      .min(30_000)
      .max(6 * 60 * 60_000)
      .nullable(),
    max_concurrency: z.number().int().min(1).max(10),
  })
  const ScheduleInput = z.object({
    cron: z.string().trim().min(1).max(120),
    tz: z.string().trim().min(1).max(64).default("UTC"),
    instruction: z.string().trim().min(1).max(20_000),
    subject: z.unknown().optional(),
  })
  const EventInput = z.object({
    on: GithubOn,
    instruction: z.string().trim().min(1).max(20_000),
    subject: z.unknown().optional(),
  })
  /** An event trigger only fires through a GitHub source the agent holds. */
  const holdsGithub = async (agent: AgentRecord) => {
    const ids = parseConnectionIds(agent.connection_ids_json)
    const connections = ids.length ? await meta.getConnectionsByIds(ids) : []
    return connections.some((cn) => cn.kind === "github_app" && cn.status === "active")
  }

  /** The artifact an agent's instructions live in, if the caller may read it and it is in this
   *  workspace. */
  const instructionsFor = async (
    c: Parameters<typeof requireUser>[0],
    org: string,
    shortId: string,
  ) => {
    const art = await ctx.requireArtifact(c, "read", { shortId })
    if (art instanceof Response) return null
    return art.org_id === org ? art : null
  }
  const validCron = (cron: string, tz: string) => {
    try {
      previousOccurrence(cron, tz, new Date())
      return previousOccurrence(cron, tz, new Date()) !== null
    } catch {
      return false
    }
  }

  const CreateAgentInput = AgentFields.partial().extend({
    name: z
      .string()
      .min(1)
      .max(160)
      .refine((s) => s.trim() !== "", "name required"),
    role: z.enum(["viewer", "commenter", "editor"]).optional(),
    schedule: ScheduleInput.optional(),
    ortam_host: z.boolean().optional().describe("Use your Ortam host with a saved model account."),
    account_id: z.string().min(1).max(64).nullable().optional(),
  })

  // Create an agent. Its key is returned ONCE here; only its SHA-256 hash is stored, so a
  // database leak cannot expose usable credentials. An agent on the owner's machine also gets the
  // one command that starts its runner. Any publishing member may create an agent; it acts on
  // their behalf. Owner is never allowed as an agent's role.
  app.openapi(
    createRoute({
      method: "post",
      path: "/v1/agents",
      tags: ["Agents"],
      summary: "Create an agent. Ortam agents run on your connected host.",
      request: {
        body: { required: true, content: { "application/json": { schema: CreateAgentInput } } },
      },
      responses: {
        201: {
          description:
            "The created agent, its one-time key (empty for Ortam hosts), and how to run it.",
          content: {
            "application/json": {
              schema: Agent.extend({
                token: z.string(),
                runner_command: z.string().nullable(),
                trigger: Trigger.nullable(),
              }),
            },
          },
        },
      },
    }),
    async (c) => {
      const org = await requireWorkspace(c, "publish")
      if (org instanceof Response) return bail(org)
      const b = await readJson(c, CreateAgentInput)
      if (b instanceof Response) return bail(b)
      if (b.ortam_host) {
        const human = await ctx.requireDirectHuman(c)
        if (human instanceof Response) return bail(human)
        if (b.machine === "derive" || !b.account_id)
          return bail(fail(c, 400, "An Ortam host needs an owner agent and a saved model account."))
      }
      const name = b.name.trim()
      const asked: Role | null =
        b.role === "viewer" || b.role === "commenter" || b.role === "editor" ? b.role : null
      let instructionsId: string | null = null
      if (b.instructions_short_id) {
        const art = await instructionsFor(c, org, b.instructions_short_id)
        if (!art)
          return bail(fail(c, 400, "instructions must be a page in this workspace you can read"))
        instructionsId = art.id
      }
      const creator = (await privateOwnerId(c)) ?? null
      const refused =
        (await definitionError(c, org, creator, b)) ??
        (await repositoryError(b.repository, b.connection_ids ?? [])) ??
        (b.spend_policy === "creator" && !creator
          ? "only a person can lend their model account and secrets"
          : null)
      if (refused) return bail(fail(c, 400, refused))
      // No role named: an editor, so it can publish the reports its jobs produce, capped at its
      // creator's own seat (a commenter's agent comments). A role named above that seat was
      // refused just above. Nobody to cap by: a commenter.
      const seat = creator
        ? (await meta.getMembership(org, creator).catch(() => null))?.role
        : undefined
      const role: Role = asked ?? (seat ? capRole("editor", seat) : "commenter")
      if (b.machine === "derive" && !(await cloudEnabled(meta, deps.runtime, org)))
        return bail(
          fail(c, 400, "Connect boat.dev in Settings → Connections before using cloud agents"),
        )
      if (b.schedule && !validCron(b.schedule.cron, b.schedule.tz))
        return bail(fail(c, 400, "schedule.cron is not a valid cron expression for that timezone"))
      if (b.account_id) {
        const account = await meta.getAccount(b.account_id)
        if (
          !account ||
          account.status === "connecting" ||
          account.status === "needs_attention" ||
          account.org_id !== org ||
          (account.user_id !== creator && account.user_id !== "__workspace__") ||
          account.provider !== (b.provider === "codex" ? "codex" : "claude")
        )
          return bail(fail(c, 400, "Choose an available model account for this provider"))
      }
      const token = `dk_agt_${randomUUID().replace(/-/g, "")}${randomUUID().replace(/-/g, "")}`
      let agent: AgentRecord
      try {
        agent = await meta.createAgent({
          id: newId("ag"),
          org_id: org,
          name,
          token: sha256(token),
          role,
          // The agent acts on behalf of whoever created it: their id keys attribution
          // (author_id) and ownership at publish. privateOwnerId so a creation from an OAuth
          // session attributes to the GRANTOR, not to nobody.
          created_by: creator,
          description: b.description ?? null,
          instructions_artifact_id: instructionsId,
          machine: b.machine ?? "owner",
          ortam_host: b.ortam_host ? 1 : 0,
          provider: b.provider ?? "claude-code",
          model: b.model ?? null,
          effort: b.effort ?? null,
          sandbox_json: sandboxJson(b.sandbox) ?? null,
          ask_policy: b.ask_policy ?? (b.ortam_host ? "invited" : "workspace"),
          spend_policy: b.spend_policy ?? "asker",
          write_policy: b.write_policy ?? "publish",
          connection_ids_json: b.connection_ids?.length ? JSON.stringify(b.connection_ids) : null,
          repositories_json: b.repository ? JSON.stringify([b.repository]) : null,
          environment_json:
            b.environment && Object.keys(b.environment).length
              ? JSON.stringify(b.environment)
              : null,
          max_run_ms: b.max_run_ms ?? null,
          max_concurrency: b.max_concurrency ?? 1,
          account_id: b.account_id ?? null,
        })
      } catch {
        return bail(fail(c, 409, "an agent with that name already exists"))
      }
      const trigger = b.schedule
        ? await meta.createTrigger({
            id: newId("trg"),
            org_id: org,
            agent_id: agent.id,
            kind: "schedule",
            cron: b.schedule.cron,
            tz: b.schedule.tz,
            instruction: b.schedule.instruction,
            subject_json: b.schedule.subject
              ? JSON.stringify(normalizeSelectors([b.schedule.subject])[0] ?? null)
              : null,
          })
        : null
      const server = deps.baseUrl?.replace(/\/+$/, "") ?? "https://derive.to"
      const runner_command =
        agent.machine === "owner" && !agent.ortam_host
          ? `DERIVE_TOKEN=${token} npx -y @derive-to/cli runner serve --agent ${agent.id} --server ${server}`
          : null
      // The only place the raw key is ever exposed.
      return c.json(
        {
          ...(await agentJson(agent, {
            instructions_short_id: b.instructions_short_id ?? null,
            sources: await sourcesOfOne(agent),
          })),
          token: agent.ortam_host ? "" : token,
          runner_command,
          trigger: trigger ? triggerJson(trigger) : null,
        },
        201,
      )
    },
  )

  app.openapi(
    createRoute({
      method: "get",
      path: "/v1/agents/{id}",
      tags: ["Agents"],
      summary: "One agent, with its schedules. Any member of its workspace can read it.",
      request: { params: z.object({ id: z.string() }) },
      responses: {
        200: {
          description: "The agent.",
          content: {
            "application/json": {
              schema: Agent.extend({
                triggers: z.array(Trigger),
                can_ask: z.boolean(),
                can_manage: z.boolean(),
              }),
            },
          },
        },
      },
    }),
    async (c) => {
      const who = await ctx.actingHuman(c)
      if (!who) return bail(fail(c, 401, "unauthenticated"))
      const org = await requireWorkspace(c, "read")
      if (org instanceof Response) return bail(org)
      const agent = await meta.getAgent(c.req.param("id"))
      const member = await meta.getMembership(org, who.id)
      if (!agent || agent.org_id !== org || !member) return bail(fail(c, 404, "agent not found"))
      return c.json({
        ...(await agentJson(agent, {
          instructions_short_id: await instructionsShortId(agent),
          sources: await sourcesOfOne(agent),
        })),
        triggers: (await meta.listTriggers(agent.org_id, agent.id)).map(triggerJson),
        ...agentAccess(agent, member, await ctx.agentFor(c), await agentGrant(meta, agent, who.id)),
      })
    },
  )

  // Edit an agent: its creator or a workspace owner.
  app.openapi(
    createRoute({
      method: "patch",
      path: "/v1/agents/{id}",
      tags: ["Agents"],
      summary: "Edit an agent (its creator or a workspace owner).",
      request: { params: z.object({ id: z.string() }) },
      responses: {
        200: {
          description: "The updated agent.",
          content: { "application/json": { schema: Agent } },
        },
      },
    }),
    async (c) => {
      const agent = await meta.getAgent(c.req.param("id"))
      const who = await managerOf(c, agent)
      if (!agent || !who) return bail(fail(c, 404, "agent not found"))
      const org = agent.org_id
      const b = await readJson(
        c,
        AgentFields.partial().extend({
          paused: z.boolean().optional(),
          account_id: z.string().min(1).max(64).nullable().optional(),
        }),
      )
      if (b instanceof Response) return bail(b)
      // An agent that lends its creator's account and secrets changes only by their hand:
      // anyone else managing it may pause it or stop the lending, nothing more.
      if (who !== agent.created_by) {
        if (b.spend_policy === "creator")
          return bail(fail(c, 403, "only an agent's creator can lend their account and secrets"))
        const lending = agent.spend_policy === "creator" && b.spend_policy !== "asker"
        const edits = Object.keys(b).filter(
          (k) => k !== "paused" && k !== "spend_policy" && b[k as keyof typeof b] !== undefined,
        )
        if (lending && edits.length)
          return bail(
            fail(c, 403, "this agent runs on its creator's account: only they can change it"),
          )
      }
      let instructions_artifact_id: string | null | undefined
      if (b.instructions_short_id !== undefined) {
        if (b.instructions_short_id === null) instructions_artifact_id = null
        else {
          const art = await instructionsFor(c, org, b.instructions_short_id)
          if (!art)
            return bail(fail(c, 400, "instructions must be a page in this workspace you can read"))
          instructions_artifact_id = art.id
        }
      }
      const refused =
        (await definitionError(c, org, who, b)) ??
        (await repositoryError(
          b.repository,
          b.connection_ids ?? parseConnectionIds(agent.connection_ids_json),
        ))
      if (refused) return bail(fail(c, 400, refused))
      if (agent.ortam_host && b.account_id === null)
        return bail(fail(c, 400, "An Ortam host needs a saved model account."))
      if (b.machine === "derive" && (agent.computer || agent.ortam_host))
        return bail(
          fail(
            c,
            409,
            "This agent is pinned to a computer. Create a separate agent to run on Derive.",
          ),
        )
      if (b.machine === "derive" && !(await cloudEnabled(meta, deps.runtime, org)))
        return bail(
          fail(c, 400, "Connect boat.dev in Settings → Connections before using cloud agents"),
        )
      if (b.machine && b.machine !== agent.machine && (await openJobs(org, agent.id)).length)
        return bail(fail(c, 409, "Finish or cancel open tasks before changing machines."))
      // An agent may run on its manager's own account or a shared one, never a teammate's.
      const accountId = b.account_id ?? (agent.ortam_host && b.provider ? agent.account_id : null)
      if (accountId) {
        const acct = await meta.getAccount(accountId)
        if (
          agent.ortam_host &&
          (who !== agent.created_by ||
            acct?.provider !== ((b.provider ?? agent.provider) === "codex" ? "codex" : "claude"))
        )
          return bail(fail(c, 400, "The host owner must choose a matching model account."))
        if (
          !acct ||
          acct.status === "connecting" ||
          acct.status === "needs_attention" ||
          acct.org_id !== org ||
          (acct.user_id !== who && acct.user_id !== "__workspace__")
        )
          return bail(fail(c, 400, "account must be yours or a shared workspace account"))
      }
      let updated: AgentRecord | null
      try {
        updated = await meta.updateAgent(agent.id, org, {
          name: b.name,
          role: b.role,
          description: b.description,
          instructions_artifact_id,
          machine: b.machine,
          provider: b.provider,
          model: b.model,
          effort: b.effort,
          sandbox_json: sandboxJson(b.sandbox),
          ask_policy: b.ask_policy,
          spend_policy: b.spend_policy,
          write_policy: b.write_policy,
          connection_ids_json:
            b.connection_ids === undefined
              ? undefined
              : b.connection_ids.length
                ? JSON.stringify(b.connection_ids)
                : null,
          repositories_json:
            b.repository === undefined
              ? undefined
              : b.repository
                ? JSON.stringify([b.repository])
                : null,
          environment_json:
            b.environment === undefined
              ? undefined
              : Object.keys(b.environment).length
                ? JSON.stringify(b.environment)
                : null,
          max_run_ms: b.max_run_ms,
          max_concurrency: b.max_concurrency,
          account_id: b.account_id,
          paused_at:
            b.paused === undefined ? undefined : b.paused ? new Date().toISOString() : null,
        })
      } catch {
        return bail(fail(c, 409, "an agent with that name already exists"))
      }
      if (!updated) return bail(fail(c, 404, "agent not found"))
      if (updated.sandbox_json !== agent.sandbox_json) await replaceIdleSandbox(meta, updated)
      return c.json(
        await agentJson(updated, {
          instructions_short_id: await instructionsShortId(updated),
          sources: await sourcesOfOne(updated),
        }),
      )
    },
  )

  // ---- Schedules and events ---------------------------------------------------------------

  app.openapi(
    createRoute({
      method: "post",
      path: "/v1/agents/{id}/triggers",
      tags: ["Agents"],
      summary: "Add a schedule, or a GitHub event that starts the agent, to an agent.",
      request: { params: z.object({ id: z.string() }) },
      responses: {
        201: { description: "The trigger.", content: { "application/json": { schema: Trigger } } },
      },
    }),
    async (c) => {
      const agent = await meta.getAgent(c.req.param("id"))
      const who = await managerOf(c, agent)
      if (!agent || !who) return bail(fail(c, 404, "agent not found"))
      // `on` says which of the two it is; each is then read with its own schema and errors.
      const sniff = await readJson(c, z.object({ on: z.unknown() }).partial())
      if (sniff instanceof Response) return bail(sniff)
      if (sniff.on !== undefined) {
        const e = await readJson(c, EventInput)
        if (e instanceof Response) return bail(e)
        if (!(await holdsGithub(agent)))
          return bail(fail(c, 400, "Give this agent a GitHub source before it can run on events"))
        const t = await meta.createTrigger({
          id: newId("trg"),
          org_id: agent.org_id,
          agent_id: agent.id,
          kind: "event",
          on_event: JSON.stringify(e.on),
          instruction: e.instruction,
          subject_json: e.subject
            ? JSON.stringify(normalizeSelectors([e.subject])[0] ?? null)
            : null,
        })
        const notice = await githubEventsSetup(
          meta,
          deps.encryptionKey,
          deps.baseUrl,
          e.on.github.event,
        )
        return c.json({ ...triggerJson(t), notice }, 201)
      }
      const b = await readJson(c, ScheduleInput)
      if (b instanceof Response) return bail(b)
      if (!validCron(b.cron, b.tz))
        return bail(fail(c, 400, "cron is not a valid cron expression for that timezone"))
      const t = await meta.createTrigger({
        id: newId("trg"),
        org_id: agent.org_id,
        agent_id: agent.id,
        kind: "schedule",
        cron: b.cron,
        tz: b.tz,
        instruction: b.instruction,
        subject_json: b.subject ? JSON.stringify(normalizeSelectors([b.subject])[0] ?? null) : null,
      })
      return c.json(triggerJson(t), 201)
    },
  )

  const triggerOwner = async (c: Parameters<typeof requireUser>[0]) => {
    const t = await meta.getTrigger(c.req.param("id") ?? "")
    const agent = t ? await meta.getAgent(t.agent_id) : null
    if (!t || !agent || !(await managerOf(c, agent))) return fail(c, 404, "schedule not found")
    return t
  }

  app.openapi(
    createRoute({
      method: "patch",
      path: "/v1/triggers/{id}",
      tags: ["Agents"],
      summary: "Change or pause a schedule or event trigger.",
      request: { params: z.object({ id: z.string() }) },
      responses: {
        200: { description: "The schedule.", content: { "application/json": { schema: Trigger } } },
      },
    }),
    async (c) => {
      const t = await triggerOwner(c)
      if (t instanceof Response) return bail(t)
      const b = await readJson(
        c,
        ScheduleInput.partial().extend({
          tz: z.string().trim().min(1).max(64).optional(),
          enabled: z.boolean().optional(),
          on: GithubOn.optional(),
        }),
      )
      if (b instanceof Response) return bail(b)
      if (t.kind === "event" ? b.cron || b.tz : b.on)
        return bail(fail(c, 400, "A schedule has a cron; an event trigger has `on`"))
      const cron = b.cron ?? t.cron ?? ""
      const tz = b.tz ?? t.tz ?? "UTC"
      if ((b.cron || b.tz) && !validCron(cron, tz))
        return bail(fail(c, 400, "cron is not a valid cron expression for that timezone"))
      const updated = await meta.updateTrigger(t.id, t.org_id, {
        on_event: b.on ? JSON.stringify(b.on) : undefined,
        cron: b.cron,
        tz: b.tz,
        instruction: b.instruction,
        subject_json:
          b.subject === undefined
            ? undefined
            : JSON.stringify(normalizeSelectors([b.subject])[0] ?? null),
        enabled: b.enabled === undefined ? undefined : b.enabled ? 1 : 0,
      })
      if (!updated) return bail(fail(c, 404, "schedule not found"))
      return c.json(triggerJson(updated))
    },
  )

  app.openapi(
    createRoute({
      method: "delete",
      path: "/v1/triggers/{id}",
      tags: ["Agents"],
      summary: "Remove a schedule or event trigger.",
      request: { params: z.object({ id: z.string() }) },
      responses: { 204: { description: "Removed." } },
    }),
    async (c) => {
      const t = await triggerOwner(c)
      if (t instanceof Response) return bail(t)
      await meta.deleteTrigger(t.id, t.org_id)
      return c.body(null, 204)
    },
  )

  app.openapi(
    createRoute({
      method: "post",
      path: "/v1/agents/{id}/rotate",
      tags: ["Agents"],
      summary:
        "Replace an agent's key (its creator or a workspace owner); the old one dies at once.",
      request: { params: z.object({ id: z.string() }) },
      responses: {
        200: {
          description: "The agent, plus its NEW bearer token (shown only here).",
          content: { "application/json": { schema: Agent.extend({ token: z.string() }) } },
        },
      },
    }),
    async (c) => {
      const target = await meta.getAgent(c.req.param("id"))
      if (!target || !(await managerOf(c, target))) return bail(fail(c, 404, "agent not found"))
      if (target.ortam_host) return bail(fail(c, 409, "Manage this host in Settings → Machines."))
      const org = target.org_id
      // Same mint shape as registration; only the hash is stored. Identity, role,
      // hosting, and attribution are untouched — rotation is a credential event,
      // never an identity event.
      const token = `dk_agt_${randomUUID().replace(/-/g, "")}${randomUUID().replace(/-/g, "")}`
      const rotated = await meta.rotateAgentToken(c.req.param("id"), org, sha256(token))
      if (!rotated) return bail(fail(c, 404, "agent not found"))
      return c.json({
        ...(await agentJson(rotated, {
          sources: await sourcesOfOne(rotated),
          instructions_short_id: await instructionsShortId(rotated),
        })),
        token,
      })
    },
  )

  app.openapi(
    createRoute({
      method: "delete",
      path: "/v1/agents/{id}",
      tags: ["Agents"],
      summary: "Delete an agent (its creator or a workspace owner).",
      request: { params: z.object({ id: z.string() }) },
      responses: { 204: { description: "The agent was deleted." } },
    }),
    async (c) => {
      const target = await meta.getAgent(c.req.param("id"))
      if (!target || !(await managerOf(c, target))) return bail(fail(c, 404, "agent not found"))
      const org = target.org_id
      const id = target.id
      if (
        (retiredSandbox(target) &&
          !(
            (target.sandbox_phase === "failed" || target.sandbox_phase === null) &&
            JSON.parse(target.sandbox_state_json ?? "{}").retired_at
          )) ||
        (await meta.jobExecution?.hasRetiredMachine(org, id))
      )
        return bail(
          fail(
            c,
            409,
            "This agent has a machine on a retired provider. Ask an operator to confirm cleanup before deleting it.",
          ),
        )
      await meta.updateAgent(id, org, { paused_at: new Date().toISOString() })
      await meta.rotateAgentToken(id, org, newId("revoked"))
      for (let open = await openJobs(org, id); open.length; open = await openJobs(org, id)) {
        let moved = 0
        for (const job of open)
          if (
            await cancelJob(
              {
                meta,
                bus: ctx.backplane,
                cloud: { secret: deps.encryptionKey, config: deps.runtime },
              },
              job,
            )
          )
            moved++
        if (!moved) break
      }
      const retired = await retireSandbox(
        machineDepsFrom(meta, {
          secret: deps.encryptionKey,
          server: deps.baseUrl,
          config: deps.runtime,
          fetcher: deps.runtimeFetch,
        }),
        (await meta.getAgent(id)) ?? target,
      )
      if (!retired)
        return bail(
          fail(
            c,
            409,
            "The agent is paused. Its sandbox is stopping before deletion. Try again shortly.",
          ),
        )
      await meta.deleteAgent(id, org)
      for (const t of await meta.listTriggers(org, id)) await meta.deleteTrigger(t.id, org)
      // Drop it from the owner-lend list so stale ids don't accumulate in org settings.
      const settings = await meta.getOrgSettings(org)
      if (settings.ownerLendAgents?.includes(id))
        await meta.setOrgSettings(org, {
          ...settings,
          ownerLendAgents: settings.ownerLendAgents.filter((a) => a !== id),
        })
      return c.body(null, 204)
    },
  )

  // ---- Connected agents (delegation provenance + revocation) --------------
  // The OAuth agents the SIGNED-IN USER has authorized to act on their behalf (MCP clients
  // like Claude that went through the browser consent) — distinct from workspace-registered
  // agents above. Listing + one-tap revocation make delegation legible and reversible: the
  // human can always see what may act as them and cut it off. Scoped to the caller's own
  // grants, never another user's.
  app.openapi(
    createRoute({
      method: "get",
      path: "/v1/me/connected-agents",
      tags: ["Agents"],
      summary: "List the OAuth agents the signed-in user authorized to act on their behalf.",
      responses: {
        200: {
          description: "The caller's connected agents.",
          content: {
            "application/json": { schema: z.object({ agents: z.array(ConnectedAgent) }) },
          },
        },
      },
    }),
    async (c) => {
      const me = await requireUser(c)
      if (me instanceof Response) return bail(me)
      return c.json({ agents: await meta.listUserGrants(me.id) })
    },
  )

  app.openapi(
    createRoute({
      method: "delete",
      path: "/v1/me/connected-agents/{clientId}",
      tags: ["Agents"],
      summary: "Revoke a connected agent's authorization.",
      request: { params: z.object({ clientId: z.string() }) },
      responses: { 204: { description: "The grant was revoked (idempotent)." } },
    }),
    async (c) => {
      const me = await requireUser(c)
      if (me instanceof Response) return bail(me)
      await meta.revokeUserGrant(me.id, c.req.param("clientId"))
      return c.body(null, 204)
    },
  )

  // The agent's pull inbox: mentions awaiting a response. Auth = the agent's own bearer
  // token; consumed by agents, not the web UI — plain routes (not in the spec).
  app.get("/v1/agent/inbox", async (c) => {
    const agent = await agentFor(c)
    if (!agent) return fail(c, 401, "agent token required")
    const limit = Math.min(50, Math.max(1, Number(c.req.query("limit")) || 20))
    const mentions = await meta.listPendingAgentMentions(agent.id, limit)
    return c.json({
      agent: await agentJson(agent, { sources: await sourcesOfOne(agent) }),
      mentions: mentions.map((m) => ({
        id: m.id,
        artifact: m.artifact_short_id,
        comment_id: m.comment_id,
        thread_id: m.thread_id,
        body: m.body,
        author: m.author,
        created_at: m.created_at,
      })),
    })
  })

  app.post("/v1/agent/mentions/:id/ack", async (c) => {
    const agent = await agentFor(c)
    if (!agent) return fail(c, 401, "agent token required")
    const ok = await meta.ackAgentMention(agent.id, c.req.param("id"))
    return ok ? c.json({ ok: true }) : fail(c, 404, "not found")
  })

  return app
}
