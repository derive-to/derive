import {
  type AgentRecord,
  DERIVE_AGENT_ID,
  isJobOpen,
  JOB_SUMMARY_MAX,
  type JobNeeds,
  type JobOrigin,
  type JobRecord,
  type JobResult,
  type JobStatus,
  jobOriginOf,
  jobResult,
  jobSummaryOf,
  type MetaStore,
  newId,
  priceJobRun,
  questionHistory,
  type Selector,
  type TriggerRecord,
} from "@derive/core"
import { TASK_REPO, type TaskOptions, taskOptions } from "@derive-to/cli/conversation-format"
import { log } from "../log"
import { agentWritesOff } from "./agent-writes"
import { jobsOverBudget, OVER_BUDGET } from "./budget"
import { creatorLeft, jobPayer } from "./job-accounts"
import { commandJob, commandKey, JobCommandError } from "./job-command"
import { canAskAgent, canSteerJob, type JobDeps } from "./job-policy"
import { leaseUntilFor, RUN_MAX_ATTEMPTS } from "./run-lifecycle"
import { runtimeFailureReason } from "./runtime-diagnostics"
import { previousOccurrence } from "./schedule"

// THE JOB LIFECYCLE. Every unit of agent work is a job: someone asked, a trigger fired, or a
// graph job opened one of its nodes. One table, one state machine:
//
//   queued ──claim──▶ running ──report──▶ succeeded | failed | needs_you
//      ▲                 │                                   │
//      └──lease lapsed───┘ (attempt + 1, then lost)          └──answer──▶ queued
//   cancel from any open state ──▶ cancelled
//
// A follow-up on a settled job reopens it with its transcript intact; a follow-up while it is
// running is appended and the next turn sees it. The brake (`agentWrites`) binds every claim and
// every materialization, and fails closed on a settings error.

export const JOB_MAX_ATTEMPTS = RUN_MAX_ATTEMPTS

const iso = (ms = Date.now()) => new Date(ms).toISOString()
const usesCloudTurns = (agent: AgentRecord | null, job: JobRecord): agent is AgentRecord =>
  agent?.machine === "derive" && job.kind !== "graph" && job.attended === 0

const continuationAgent = async ({ meta }: JobDeps, job: JobRecord) => {
  const agent = await meta.getAgent(job.agent_id)
  if (agent?.machine === "owner" && (await meta.jobExecution?.turns(job.id, job.org_id))?.length)
    throw new JobCommandError(
      "This conversation ran in the cloud. Start a new task on your machine.",
      409,
    )
  return agent
}

const wake = (
  deps: JobDeps,
  channel: string | null,
  type: "job.queued" | "job.started" | "job.progress" | "job.settled",
  job: JobRecord,
) => {
  if (!channel || !deps.bus) return
  try {
    deps.bus.publish(`u:${channel}`, {
      type,
      job_id: job.id,
      status: job.status,
      agent_id: job.agent_id,
    })
  } catch {
    // A wake is best effort: waiters re-read the store.
  }
}

/** A job just reached needs_you or a final status: tell its people. Never fails the caller. */
export const announceJob = async (
  deps: JobDeps,
  job: JobRecord,
  actorId: string | null = null,
): Promise<void> => {
  if (!deps.announce) return
  try {
    await deps.announce(job, actorId)
  } catch (e) {
    log.warn("jobs: announce failed", { job: job.id, reason: runtimeFailureReason(e) })
  }
}

// ---- The monthly budget ------------------------------------------------------------------

/** Is the person this agent's work for `askedBy` would bill past their monthly limit? */
export const overBudgetFor = async (
  meta: MetaStore,
  agent: AgentRecord,
  askedBy: string | null,
): Promise<boolean> => jobsOverBudget(meta, agent.org_id, await jobPayer(meta, agent, askedBy))

/** Why a new ask must not open for budget, or null. Checked before anything is written, so a
 *  refused ask leaves no job behind, and shared by every door a person asks through so Slack
 *  refuses exactly what the app refuses. A dedupe key naming an open job still finds it: that
 *  work is already asked for. A Derive machine is judged at admission instead (commandJob),
 *  against the account the turn will really spend. */
export const askBudgetRefusal = async (
  meta: MetaStore,
  agent: AgentRecord,
  askedBy: string,
  dedupeKey: string | null,
): Promise<string | null> => {
  if (agent.machine === "derive") return null
  const open = dedupeKey ? await meta.findOpenJobByDedupe(agent.id, askedBy, dedupeKey) : null
  return !open && (await overBudgetFor(meta, agent, askedBy)) ? OVER_BUDGET : null
}

/** Is the person this job bills (its payer_id, fixed when it opened) past their limit? */
export const jobOverBudget = (meta: MetaStore, job: JobRecord): Promise<boolean> =>
  jobsOverBudget(meta, job.org_id, job.payer_id)

export const HELD_FOR_BUDGET =
  "Held: the monthly budget is used up. This job waits, and runs once the limit is raised or the month turns."

/** Say on a job, once, that it is waiting for budget rather than for a runner. A progress note,
 *  so the job stays queued and runs on its own when the budget allows. */
export const noteHeldForBudget = async (meta: MetaStore, job: JobRecord): Promise<void> => {
  const last = (await meta.listJobMessages(job.id)).at(-1)
  if (last?.meta_json && (JSON.parse(last.meta_json) as { held?: string }).held === "budget") return
  await meta.addJobMessage({
    id: newId("jm"),
    job_id: job.id,
    author_kind: "agent",
    author_id: job.agent_id,
    body_md: HELD_FOR_BUDGET,
    meta_json: JSON.stringify({ progress: true, held: "budget", server: true }),
  })
}

/** A note the server wrote about a job (held for budget, its agent's owner left), rather than
 *  something a person or the agent said. People watching the job see it; the model never
 *  reads it as part of the conversation. */
export const isServerNote = (m: { meta_json: string | null }): boolean => {
  if (!m.meta_json) return false
  try {
    const meta = JSON.parse(m.meta_json) as { server?: boolean; held?: string }
    return meta.server === true || meta.held !== undefined
  } catch {
    return false
  }
}

// ---- A person leaves ---------------------------------------------------------------------

export const OWNER_LEFT =
  "This agent's owner left the workspace, so it is paused and this job was cancelled. Ask another agent, or ask a workspace owner to take it over."

/** Someone left a workspace (removed, or their account deleted). Call it with their agents
 *  still attributed to them. The open jobs they asked are cancelled, and so are teammates'
 *  waiting jobs on the agents they created (paused by the store as the seat went), each with a
 *  short note, so every asker hears it rather than finding a job that never moves. */
export const standDownMember = async (
  deps: JobDeps,
  orgId: string,
  userId: string,
): Promise<void> => {
  const { meta } = deps
  /** Cancel every job a query finds, a page at a time, until none is left (or a page moves
   *  nothing, so a job that will not cancel cannot spin this forever). */
  const cancelAll = async (
    q: Omit<Parameters<MetaStore["listJobs"]>[0], "orgId">,
    before?: (job: JobRecord) => Promise<void>,
  ) => {
    for (;;) {
      const page = await meta.listJobs({ ...q, orgId, limit: 200 })
      let moved = 0
      for (const job of page) {
        await before?.(job)
        if ((await cancelJob(deps, job))?.status === "cancelled") moved++
      }
      if (page.length < 200 || moved === 0) return
    }
  }
  await cancelAll({ askedBy: userId, status: ["queued", "running", "needs_you"] })
  const theirs = (await meta.listAgents(orgId)).filter((a) => a.created_by === userId)
  for (const agent of theirs) {
    await meta.updateAgent(agent.id, orgId, { paused_at: agent.paused_at ?? iso() })
    // On their own machine even a running job stops: its runner's key no longer works, so it
    // would only lapse and requeue on a paused agent. A Derive machine's running job settles.
    const status: JobStatus[] =
      agent.machine === "owner" ? ["queued", "running", "needs_you"] : ["queued", "needs_you"]
    await cancelAll({ agentId: agent.id, status }, async (job) => {
      await meta.addJobMessage({
        id: newId("jm"),
        job_id: job.id,
        author_kind: "agent",
        author_id: agent.id,
        body_md: OWNER_LEFT,
        meta_json: JSON.stringify({ server: true }),
      })
    })
  }
}

/** The repository an agent's tasks work in when an ask names none ("owner/name"), or null. */
export const agentRepository = (agent: Pick<AgentRecord, "repositories_json">): string | null => {
  try {
    const list = JSON.parse(agent.repositories_json ?? "[]") as unknown
    const first = Array.isArray(list) ? list[0] : null
    return typeof first === "string" && TASK_REPO.test(first) ? first : null
  } catch {
    return null
  }
}

/** A task's options with the agent's repository filled in when the ask named none, unless the
 *  ask said no repository at all (a hand-off that named one the agent cannot check out: the
 *  agent's default would be a different codebase standing in for the one asked about). */
const withRepository = (
  agent: AgentRecord,
  task: TaskOptions | undefined,
  noDefault: boolean,
): TaskOptions => {
  const repo = task?.repo ?? (noDefault ? null : agentRepository(agent))
  return { ...(task ?? {}), ...(repo ? { repo } : {}) }
}

// ---- Asking ------------------------------------------------------------------------------

export interface AskInput {
  agent: AgentRecord
  askedBy: string
  instruction: string
  subject?: Selector | null
  dedupeKey?: string | null
  attended?: boolean
  parentId?: string | null
  nodeId?: string | null
  kind?: "ask" | "node" | "graph"
  /** How a Derive-machine task runs (interactive session, repository); kept for its life. */
  task?: TaskOptions
  /** Never stand the agent's default repository in for one the ask could not check out. */
  noDefaultRepository?: boolean
  /** The event trigger that started it. */
  triggerId?: string
  /** Where it was asked for, when that was outside Derive (a Slack thread, a GitHub event).
   *  Kept on the job as `meta_json.origin` so the outcome can go back there. */
  origin?: JobOrigin
}

/** Open a job for an agent. With a dedupe key that already names an open job, returns that
 *  job instead of opening a second one. The instruction is also the transcript's first
 *  message, so a follow-up reads as a conversation. */
export const askAgent = async (
  deps: JobDeps,
  input: AskInput,
): Promise<{ job: JobRecord; created: boolean }> => {
  const { meta } = deps
  const kind =
    input.kind ?? ((await deps.isGraph?.(input.agent).catch(() => false)) ? "graph" : "ask")
  const task = withRepository(input.agent, input.task, input.noDefaultRepository === true)
  // The task options are the top level of meta_json (the runner reads `repo` there); origin
  // rides beside them under its own key.
  const jobMeta = { ...task, ...(input.origin ? { origin: input.origin } : {}) }
  if (input.agent.machine === "derive" && !input.attended && kind !== "graph") {
    const out = await commandJob(deps, input.agent, input.askedBy, {
      intent: "start",
      source: "app",
      key: commandKey(input.dedupeKey),
      body: input.instruction,
      job: {
        id: newId("job"),
        org_id: input.agent.org_id,
        agent_id: input.agent.id,
        kind,
        instruction: input.instruction,
        asked_by: input.askedBy,
        payer_id: await jobPayer(meta, input.agent, input.askedBy),
        subject_json: input.subject ? JSON.stringify(input.subject) : null,
        parent_id: input.parentId ?? null,
        node_id: input.nodeId ?? null,
        trigger_id: input.triggerId ?? null,
        ...(Object.keys(jobMeta).length ? { meta_json: JSON.stringify(jobMeta) } : {}),
      },
    })
    wake(deps, input.agent.id, "job.queued", out.job)
    return out
  }
  if (input.dedupeKey) {
    const open = await meta.findOpenJobByDedupe(input.agent.id, input.askedBy, input.dedupeKey)
    if (open) return { job: open, created: false }
  }
  let job: JobRecord
  try {
    job = await meta.createJob({
      id: newId("job"),
      org_id: input.agent.org_id,
      agent_id: input.agent.id,
      kind,
      instruction: input.instruction,
      asked_by: input.askedBy,
      // Who it bills, fixed now: the budget reads this for the job's whole life.
      payer_id: await jobPayer(meta, input.agent, input.askedBy),
      attended: input.attended ? 1 : 0,
      subject_json: input.subject ? JSON.stringify(input.subject) : null,
      dedupe_key: input.dedupeKey ?? null,
      parent_id: input.parentId ?? null,
      node_id: input.nodeId ?? null,
      trigger_id: input.triggerId ?? null,
      ...(Object.keys(jobMeta).length ? { meta_json: JSON.stringify(jobMeta) } : {}),
    })
  } catch (error) {
    // Lost a race on the dedupe index: the winner is the job.
    if (input.dedupeKey) {
      const open = await meta.findOpenJobByDedupe(input.agent.id, input.askedBy, input.dedupeKey)
      if (open) return { job: open, created: false }
    }
    throw error
  }
  await meta.addJobMessage({
    id: newId("jm"),
    job_id: job.id,
    author_kind: "asker",
    author_id: input.askedBy,
    body_md: input.instruction,
  })
  wake(deps, input.agent.id, "job.queued", job)
  return { job, created: true }
}

/** A person writes to a job. Running: appended, and the next turn sees it. Otherwise the job
 *  reopens to `queued` with its transcript intact (a follow-up, or an answer to needs_you). */
export const followUpJob = async (
  deps: JobDeps,
  job: JobRecord,
  authorId: string,
  body: string,
  key?: string,
  interrupt = false,
): Promise<JobRecord> => {
  const { meta } = deps
  const agent = await continuationAgent(deps, job)
  if (usesCloudTurns(agent, job)) {
    const out = await commandJob(deps, agent, authorId, {
      intent: "follow_up",
      source: "app",
      key: commandKey(key),
      job_id: job.id,
      body,
      ...(interrupt ? { interrupt: true } : {}),
    })
    wake(deps, job.agent_id, "job.queued", out.job)
    return out.job
  }
  await meta.addJobMessage({
    id: newId("jm"),
    job_id: job.id,
    author_kind: "asker",
    author_id: authorId,
    body_md: body,
  })
  if (job.status === "running" || job.status === "queued") return job
  const reopened = await meta.updateJob(
    job.id,
    {
      status: "queued",
      needs_json: null,
      finished_at: null,
      lease_until: null,
      started_at: null,
      attempt: 0,
      result_json: JSON.stringify({
        ...jobResult(job),
        attempt_offset: (jobResult(job).attempt_offset ?? 0) + job.attempt + 1,
      }),
    },
    { status: job.status },
  )
  if (!reopened) return (await meta.getJob(job.id)) ?? job
  wake(deps, job.agent_id, "job.queued", reopened)
  return reopened
}

/** Answer a job that is waiting on a person: the answer is the next message, and the job
 *  reopens. `option` must be one of the authored options when the job offered some. */
export const answerJob = async (
  deps: JobDeps,
  job: JobRecord,
  authorId: string,
  answer: { text?: string; option?: string; question_id?: string; dedupe_key?: string },
): Promise<JobRecord | { error: string }> => {
  const needs = job.needs_json ? (JSON.parse(job.needs_json) as JobNeeds) : null
  if (
    job.status === "needs_you" &&
    (!needs?.question_id || needs.question_id === answer.question_id) &&
    answer.option &&
    needs?.options?.length &&
    !needs.options.includes(answer.option)
  )
    return { error: `option must be one of: ${needs.options.join(", ")}` }
  const body = [answer.option ? `Decision: ${answer.option}` : null, answer.text ?? null]
    .filter(Boolean)
    .join("\n\n")
  if (!body) return { error: "answer needs text or an option" }
  const agent = await deps.meta.getAgent(job.agent_id)
  if (usesCloudTurns(agent, job)) {
    const out = await commandJob(deps, agent, authorId, {
      intent: "answer",
      // An answer that names no question answers the one waiting now; one that names an older
      // question is still refused as stale.
      question_id: answer.question_id ?? needs?.question_id ?? null,
      source: "app",
      key: commandKey(answer.dedupe_key),
      job_id: job.id,
      body,
    })
    wake(deps, job.agent_id, "job.queued", out.job)
    return out.job
  }
  if (job.status !== "needs_you") return { error: "this job is not waiting on anyone" }
  return followUpJob(deps, job, authorId, body)
}

/** Cancel an open job and its children. `actorId` is who cancelled it (not told about it). */
export const cancelJob = async (
  deps: JobDeps,
  job: JobRecord,
  actorId: string | null = null,
  key?: string,
): Promise<JobRecord | null> => {
  if (job.agent_id === DERIVE_AGENT_ID && JSON.parse(job.meta_json ?? "{}").saving) return null
  const agent = await deps.meta.getAgent(job.agent_id)
  if (usesCloudTurns(agent, job) && deps.meta.jobExecution) {
    const out = await commandJob(deps, agent, actorId, {
      intent: "cancel",
      source: actorId ? "app" : "system",
      key: commandKey(key),
      job_id: job.id,
    })
    if (out.created) {
      wakeSettled(deps, out.job)
      await announceJob(deps, out.job, actorId)
    }
    // Stopping a task, even one that already finished, frees its parked sandbox now.
    if (out.job.machine_phase === "parked")
      await deps.meta.transitionJobMachine(out.job.id, out.job.machine_rev, { phase: "deleting" })
    return out.job
  }
  if (!isJobOpen(job.status)) return job
  const done = await deps.meta.updateJob(
    job.id,
    { status: "cancelled", finished_at: iso(), lease_until: null, dedupe_key: null },
    {
      status: ["queued", "running", "needs_you"],
      ...(job.agent_id === DERIVE_AGENT_ID
        ? { updated_at: job.updated_at, meta_json: job.meta_json }
        : {}),
    },
  )
  if (done) {
    wake(deps, done.asked_by, "job.settled", done)
    await announceJob(deps, done, actorId)
    // Children of a graph job stop with it.
    for (const child of await deps.meta.listJobs({
      orgId: done.org_id,
      parentId: done.id,
      status: ["queued", "running", "needs_you"],
      limit: 200,
    }))
      await cancelJob(deps, child)
  }
  return done
}

/** Run a failed or lost job again, as a fresh attempt with the same transcript. */
export const retryJob = async (
  deps: JobDeps,
  job: JobRecord,
  actorId?: string,
  key?: string,
): Promise<JobRecord | null> => {
  const agent = await continuationAgent(deps, job)
  if (usesCloudTurns(agent, job) && actorId) {
    const out = await commandJob(deps, agent, actorId, {
      intent: "retry",
      source: "app",
      key: commandKey(key),
      job_id: job.id,
      body: job.instruction,
    })
    wake(deps, job.agent_id, "job.queued", out.job)
    return out.job
  }
  if (job.status !== "failed" && job.status !== "lost") return null
  const previous = jobResult(job)
  const again = await deps.meta.updateJob(
    job.id,
    {
      status: "queued",
      attempt: 0,
      finished_at: null,
      started_at: null,
      lease_until: null,
      needs_json: null,
      result_json: JSON.stringify({
        ...previous,
        attempt_offset: (previous.attempt_offset ?? 0) + job.attempt + 1,
      }),
    },
    { status: job.status },
  )
  if (again) wake(deps, again.agent_id, "job.queued", again)
  return again
}

/** A runner that has not polled for this long is off: the two-minute window the web shows. */
export const RUNNER_ONLINE_MS = 120_000

/** Whose machine a new ask would wait for, or null when it would be picked up: an agent on its
 *  owner's machine whose runner is off (or has never polled). A Derive machine is always on. */
export const waitingFor = (
  agent: Pick<AgentRecord, "machine" | "seen_at" | "created_by">,
  now: Date = new Date(),
): { machine: "owner"; owner: string | null; seen_at: string | null } | null => {
  if (agent.machine !== "owner") return null
  // No creator means no account's runner may run it (pullJobs hands such a runner nothing).
  if (!agent.created_by) return { machine: "owner", owner: null, seen_at: agent.seen_at }
  if (agent.seen_at && now.getTime() - new Date(agent.seen_at).getTime() < RUNNER_ONLINE_MS)
    return null
  return { machine: "owner", owner: agent.created_by, seen_at: agent.seen_at }
}

// ---- The runner side -----------------------------------------------------------------------

/** A runner pulls work for its agent: due schedule windows are materialized first (the poll IS
 *  the tick for an owner machine), then up to `limit` queued jobs are claimed, within the agent's
 *  concurrency cap. Nothing is claimed while the agent is paused or agent writes are off. */
export const pullJobs = async (
  deps: JobDeps,
  agent: AgentRecord,
  opts: { limit?: number; now?: Date; computer?: string } = {},
): Promise<JobRecord[]> => {
  const { meta } = deps
  const now = opts.now ?? new Date()
  const stamp = now.toISOString()
  if (!agent.seen_at || now.getTime() - new Date(agent.seen_at).getTime() > 60_000)
    await meta.touchAgentSeen(agent.id, stamp).catch(() => {})
  if (agent.paused_at || (await agentWritesOff(meta, agent.org_id))) return []
  // A Derive machine's work is dispatched to its sandbox, never pulled by another runner.
  if (agent.machine === "derive") return []
  // Its creator has left the workspace: nobody's machine or key may run it any more.
  if (await creatorLeft(meta, agent)) return []
  await materializeTriggers(
    meta,
    now,
    { agentId: agent.id, orgId: agent.org_id },
    deps.isGraph,
  ).catch((e) => log.warn("jobs: materialize on pull failed", { reason: runtimeFailureReason(e) }))
  // A job whose payer is past their monthly budget waits, queued, and says why; the claim
  // skips it and takes the next one that can run.
  const queued = (
    await meta.listJobs({ orgId: agent.org_id, agentId: agent.id, status: ["queued"], limit: 50 })
  ).filter((j) => j.attended === 0 && j.kind !== "graph")
  const held: (string | null)[] = []
  for (const payer of new Set(queued.map((j) => j.payer_id)))
    if (await jobsOverBudget(meta, agent.org_id, payer)) held.push(payer)
  for (const j of queued.filter((x) => held.includes(x.payer_id)).slice(0, 10))
    await noteHeldForBudget(meta, j)
  const running = await meta.countRunningJobs(agent.id, stamp)
  const room = Math.max(0, agent.max_concurrency - running)
  if (room === 0) return []
  const claimed = await meta.claimJobs(
    agent.id,
    Math.min(room, opts.limit ?? 10),
    leaseUntilFor(agent.max_run_ms, now.getTime()),
    stamp,
    held,
    opts.computer,
  )
  for (const j of claimed) wakeClaimed(deps, j)
  return claimed
}

/** A job was claimed (queued to running): tell its asker's open pages, which re-read it, so a
 *  Ask panel stops saying it waits for a machine the moment one takes it. */
export const wakeClaimed = (deps: JobDeps, job: JobRecord): void =>
  wake(deps, job.asked_by, "job.started", job)

/** A job served in-process (the built-in Derive) settled: tell its asker's open pages, the same
 *  event a runner's report sends, so the Ask panel shows the reply without waiting on a poll. */
export const wakeSettled = (deps: JobDeps, job: JobRecord): void =>
  wake(deps, job.asked_by, "job.settled", job)

export interface JobReport {
  turn_id?: string
  session_id?: string | null
  checkpoint_enc?: string | null
  /** The claim's started_at, echoed back: proof this settle belongs to the claim it names. */
  started_at: string | null
  status: "succeeded" | "failed" | "needs_you" | "progress"
  body_md?: string | null
  result?: JobResult | null
  needs?: JobNeeds | null
  cost_micro_usd?: number | null
  retryable?: boolean
  meta?: Record<string, unknown> | null
  report_artifact_id?: string | null
}

/** A runner settles or ticks the job it holds. Fenced on status and on the claim's started_at,
 *  so a superseded claim's late answer lands nowhere. Returns the job, or an error string. */
/** The line a row shows for this run: the runner's own summary, else the report's first
 *  sentence. Always set, so a settle that says nothing clears an earlier attempt's line
 *  rather than wearing it. */
const summaryFor = (r: Pick<JobReport, "result" | "body_md">): { summary: string } => {
  const own = r.result?.summary?.replace(/\s+/g, " ").trim() ?? ""
  const summary = own
    ? own.length > JOB_SUMMARY_MAX
      ? `${own.slice(0, JOB_SUMMARY_MAX - 1).trimEnd()}…`
      : own
    : (jobSummaryOf(r.body_md) ?? "")
  return { summary }
}

/** The keys of a job's meta that only the ask and the thread reply write. */
const ORIGIN_KEYS = ["origin", "origin_replies"] as const

const withoutOrigin = (m: Record<string, unknown>): Record<string, unknown> => {
  const out = { ...m }
  for (const k of ORIGIN_KEYS) delete out[k]
  return out
}

const originOf = (metaJson: string | null): Record<string, unknown> => {
  try {
    const m = JSON.parse(metaJson ?? "{}") as Record<string, unknown>
    return Object.fromEntries(ORIGIN_KEYS.filter((k) => m[k] !== undefined).map((k) => [k, m[k]]))
  } catch {
    return {}
  }
}

export const reportJob = async (
  deps: JobDeps,
  agent: AgentRecord,
  jobId: string,
  r: JobReport,
): Promise<{ job: JobRecord } | { error: string; status: number }> => {
  const { meta } = deps
  const job = await meta.getJob(jobId)
  if (!job || job.agent_id !== agent.id || job.org_id !== agent.org_id)
    return { error: "not found", status: 404 }
  if (meta.jobExecution && job.status === "running" && r.started_at) {
    const turn = await meta.jobExecution.claimed(job.id, job.org_id, r.started_at)
    if (turn?.actor_id && !(await canSteerJob(meta, agent, job, turn.actor_id))) {
      await cancelJob(deps, job)
      if (r.status === "progress")
        return { error: "the turn actor no longer has access", status: 409 }
    }
  }
  if (meta.jobExecution && r.status !== "progress" && r.started_at) {
    const turn = await meta.jobExecution.claimed(job.id, job.org_id, r.started_at)
    if (turn && (!r.turn_id || turn.id === r.turn_id)) {
      const previousRuns = jobResult(job).runs ?? []
      const choice = JSON.parse(turn.execution_json) as import("@derive/core").JobExecution
      const receipts = r.result?.runs?.length
        ? r.result.runs
        : [
            {
              attempt: 0,
              provider: choice.provider,
              model: choice.model ?? "Unknown model",
              input_tokens: null,
              cached_input_tokens: null,
              output_tokens: null,
              model_cost_micro_usd: r.cost_micro_usd ?? null,
              duration_ms: Math.max(0, Date.now() - Date.parse(r.started_at)),
            },
          ]
      const result = {
        ...(r.result ?? {}),
        ...summaryFor(r),
        claim_ledger_version: jobResult(job).claim_ledger_version,
        ...(r.status === "failed"
          ? {
              failure: r.result?.failure ?? {
                reason: r.body_md || "This turn failed. Try again or start a fresh task.",
                retryable: r.retryable !== false,
              },
            }
          : {}),
        runs: receipts.map((run, i) =>
          priceJobRun({
            ...run,
            attempt:
              (turn.attempt_index ??
                Math.max(
                  jobResult(job).attempt_offset ?? -1,
                  ...previousRuns.map((r) => r.attempt),
                ) + 1) + i,
            provider: choice.provider,
            model: choice.model ?? run.model,
            turn_id: turn.id,
            actor_id: turn.actor_id,
          }),
        ),
      }
      const next = await meta.jobExecution.settle({
        job_id: job.id,
        org_id: job.org_id,
        turn_id: turn.id,
        started_at: r.started_at,
        status: r.status,
        body_md: r.body_md ?? null,
        result_json: JSON.stringify(result),
        needs_json:
          r.status === "needs_you"
            ? JSON.stringify({
                ...(r.needs ?? { kind: "escalation", question: r.body_md ?? "" }),
                question_id: turn.id,
              })
            : null,
        session_id: r.session_id ?? null,
        checkpoint_enc: r.checkpoint_enc ?? null,
        cost_micro_usd: r.cost_micro_usd ?? null,
        ...(r.report_artifact_id !== undefined ? { report_artifact_id: r.report_artifact_id } : {}),
      })
      if (!next) return { error: "this claim has been superseded", status: 409 }
      if (next.settled) {
        wakeSettled(deps, next.job)
        if (next.job.status !== "queued" && next.job.status !== "running")
          await announceJob(deps, next.job)
      }
      return { job: next.job }
    }
    if (r.turn_id) return { error: "this turn does not belong to the claim", status: 409 }
  }
  if (job.status !== "running" || r.started_at !== job.started_at) {
    // The answer lands nowhere, but the money a superseded or cancelled run spent is real:
    // count it, or the workspace's spend undercounts exactly the runs that went wrong.
    // Only when the run was stopped under it: a resent settling report finds the job settled
    // under its own claim, and its cost is already counted.
    if (r.cost_micro_usd && (job.status === "cancelled" || job.status === "lost"))
      await meta.addJobCost(job.id, r.cost_micro_usd).catch(() => null)
    return job.status !== "running"
      ? { error: "this job is not running", status: 409 }
      : { error: "this claim has been superseded", status: 409 }
  }
  const fence = { status: "running" as JobStatus, started_at: job.started_at }
  const now = iso()

  if (r.body_md?.trim())
    await meta.addJobMessage({
      id: newId("jm"),
      job_id: job.id,
      author_kind: "agent",
      author_id: agent.id,
      body_md: r.body_md,
      meta_json: r.status === "progress" ? JSON.stringify({ progress: true }) : null,
    })

  if (r.status === "progress") {
    // On a Derive machine the lease was set past the machine's own deadline; a progress tick
    // must not pull it in, or reclaim would race a machine that is still stopping.
    const renew = leaseUntilFor(agent.max_run_ms)
    const onMachine = job.machine_phase !== null && job.machine_phase !== "released"
    const renewed = await meta.updateJob(
      job.id,
      {
        lease_until:
          onMachine && job.lease_until && job.lease_until > renew ? job.lease_until : renew,
      },
      fence,
    )
    if (!renewed) return { error: "this claim has been superseded", status: 409 }
    if (agent.ortam_host && (!agent.seen_at || Date.now() - Date.parse(agent.seen_at) > 60_000))
      await meta.touchAgentSeen(agent.id, now).catch(() => {})
    wake(deps, job.asked_by, "job.progress", renewed)
    return { job: renewed }
  }

  // Cost accumulates across attempts: a run that burned three attempts still cost money.
  const cost =
    r.cost_micro_usd == null ? job.cost_micro_usd : (job.cost_micro_usd ?? 0) + r.cost_micro_usd
  const previous = jobResult(job)
  const result: JobResult = {
    ...previous,
    ...(r.result ?? {}),
    ...summaryFor(r),
    attempt_offset: previous.attempt_offset ?? 0,
  }
  if (r.result?.runs?.length)
    result.runs = [
      ...(previous.runs ?? []),
      ...r.result.runs.map((run) => ({
        ...run,
        attempt: (previous.attempt_offset ?? 0) + job.attempt,
      })),
    ].slice(-30)
  else if (previous.runs) result.runs = previous.runs
  // A failure's reason is read off the row, so a runner that only wrote it in the message
  // (a machine that would not start, a crashed run) still leaves one there.
  if (r.status === "failed" && !result.failure && r.body_md?.trim())
    result.failure = {
      reason: r.body_md.trim().split("\n")[0]?.trim() ?? "",
      retryable: r.retryable === true,
    }
  // A report's own meta never drops how the task runs (its repository, a session), nor where
  // it was asked from: the origin is a reply-to address fixed at the ask, and the replies
  // already sent there are what keep the next one from repeating. A runner can no more move
  // either than it can pick the Slack channel the bot posts in (docs/agent-dispatch.md §3.4).
  const meta_json = r.meta
    ? JSON.stringify({
        ...withoutOrigin(r.meta),
        ...taskOptions(job.meta_json),
        ...originOf(job.meta_json),
      })
    : job.meta_json
  const common = {
    cost_micro_usd: cost,
    result_json: JSON.stringify(result),
    meta_json,
    ...(r.report_artifact_id !== undefined ? { report_artifact_id: r.report_artifact_id } : {}),
  }

  let next: JobRecord | null
  if (
    r.status === "failed" &&
    r.retryable &&
    !agent.computer &&
    job.attempt + 1 < JOB_MAX_ATTEMPTS
  ) {
    next = await meta.updateJob(
      job.id,
      {
        ...common,
        status: "queued",
        attempt: job.attempt + 1,
        lease_until: null,
        started_at: null,
      },
      fence,
    )
  } else if (r.status === "needs_you") {
    const question: JobNeeds = r.needs ?? { kind: "escalation", question: r.body_md ?? "" }
    // A schedule that asks again closes what its earlier runs are still asking: one open
    // question per schedule, which says how long it has gone unanswered.
    const earlier = job.trigger_id
      ? (
          await meta.listJobs({
            orgId: job.org_id,
            agentId: job.agent_id,
            triggerId: job.trigger_id,
            status: ["needs_you"],
          })
        ).filter((j) => j.id !== job.id)
      : []
    const needs = questionHistory(question, earlier)
    for (const e of earlier) {
      await meta.updateJob(
        e.id,
        {
          status: "cancelled",
          finished_at: now,
          lease_until: null,
          dedupe_key: null,
          result_json: JSON.stringify({ ...jobResult(e), superseded_by: job.id }),
        },
        { status: "needs_you" },
      )
    }
    next = await meta.updateJob(
      job.id,
      {
        ...common,
        status: "needs_you",
        needs_json: JSON.stringify(needs),
        lease_until: null,
      },
      fence,
    )
  } else {
    next = await meta.updateJob(
      job.id,
      { ...common, status: r.status, finished_at: now, lease_until: null, dedupe_key: null },
      fence,
    )
  }
  if (!next) return { error: "this claim has been superseded", status: 409 }
  wake(
    deps,
    next.status === "queued" ? next.agent_id : next.asked_by,
    next.status === "queued" ? "job.queued" : "job.settled",
    next,
  )
  // A graph node settling wakes the graph's runner, which is waiting on its children.
  if (next.parent_id && next.status !== "queued") wake(deps, next.agent_id, "job.settled", next)
  // Requeued for another attempt is not news; waiting on a person or done is.
  if (next.status !== "queued") await announceJob(deps, next)
  return { job: next }
}

// ---- The tick --------------------------------------------------------------------------------

/** Turn due schedule windows into queued jobs, one per (trigger, window). Scoped to one agent
 *  (a runner's pull) or to a list of workspaces (the deployment tick). Paused agents and
 *  workspaces with agent writes off are skipped, failing closed on a settings error. */
export const materializeTriggers = async (
  meta: MetaStore,
  now: Date,
  scope: { agentId?: string; orgId?: string; orgIds?: readonly string[] } = {},
  isGraph?: JobDeps["isGraph"],
  cloudDeps?: JobDeps,
): Promise<number> => {
  const triggers: TriggerRecord[] = scope.orgId
    ? (await meta.listTriggers(scope.orgId, scope.agentId)).filter(
        (t) => t.enabled === 1 && t.kind === "schedule" && t.cron,
      )
    : await meta.listEnabledScheduleTriggers(scope.orgIds)
  const writesOn = new Map<string, boolean>()
  const overBudget = new Map<string, boolean>()
  const agents = new Map<string, AgentRecord | null>()
  let created = 0
  for (const t of triggers) {
    if (!t.cron) continue
    const due = previousOccurrence(t.cron, t.tz ?? undefined, now)
    if (!due) continue
    const window = due.toISOString()
    // Only windows that opened after the trigger existed: a new daily schedule does not fire for
    // this morning just because it was saved this afternoon.
    if (window < t.created_at) continue
    const last = await meta.latestJobForTrigger(t.id)
    if (last?.scheduled_for && last.scheduled_for >= window) continue
    // One waiting run per schedule: while the last one is still queued (its runner is offline),
    // later windows fold into it instead of piling up to replay all at once.
    if (last?.status === "queued") continue
    if (!writesOn.has(t.org_id)) writesOn.set(t.org_id, !(await agentWritesOff(meta, t.org_id)))
    if (!writesOn.get(t.org_id)) continue
    if (!agents.has(t.agent_id)) agents.set(t.agent_id, await meta.getAgent(t.agent_id))
    const agent = agents.get(t.agent_id)
    if (!agent || agent.org_id !== t.org_id || agent.paused_at) continue
    // Past its payer's monthly budget, the window still opens its job, which waits and says
    // why. The one-waiting-run rule above keeps a held schedule from piling up.
    const payer = await jobPayer(meta, agent, null)
    if (!overBudget.has(agent.id))
      overBudget.set(agent.id, await jobsOverBudget(meta, agent.org_id, payer))
    try {
      if (agent.machine === "derive" && cloudDeps && !(await isGraph?.(agent))) {
        const out = await commandJob(cloudDeps, agent, agent.created_by, {
          intent: "start",
          source: `schedule:${t.id}`,
          key: window,
          body: t.instruction,
          job: {
            id: newId("job"),
            org_id: t.org_id,
            agent_id: t.agent_id,
            kind: "scheduled",
            instruction: t.instruction,
            trigger_id: t.id,
            scheduled_for: window,
            asked_by: agent.created_by,
            subject_json: t.subject_json,
            payer_id: payer,
            ...(agentRepository(agent)
              ? { meta_json: JSON.stringify({ repo: agentRepository(agent) }) }
              : {}),
          },
        })
        created += out.created ? 1 : 0
        if (overBudget.get(agent.id)) await noteHeldForBudget(meta, out.job).catch(() => {})
        continue
      }
      const job = await meta.createJob({
        id: newId("job"),
        org_id: t.org_id,
        agent_id: t.agent_id,
        kind: (await isGraph?.(agent).catch(() => false)) ? "graph" : "scheduled",
        instruction: t.instruction,
        trigger_id: t.id,
        scheduled_for: window,
        subject_json: t.subject_json,
        payer_id: payer,
        ...(agentRepository(agent)
          ? { meta_json: JSON.stringify({ repo: agentRepository(agent) }) }
          : {}),
      })
      created += 1
      if (overBudget.get(agent.id)) await noteHeldForBudget(meta, job).catch(() => {})
    } catch {
      // Another tick won this window (the unique index): nothing to do.
    }
  }
  return created
}

/** The deployment tick: materialize due windows and reclaim lapsed leases. Platform neutral;
 *  worker.ts and node.ts call it on their own clocks. */
export const jobTick = async (
  deps: JobDeps,
  now: Date,
  orgIds?: readonly string[],
): Promise<{ materialized: number; requeued: number; lost: number }> => {
  const out = { materialized: 0, requeued: 0, lost: 0 }
  try {
    out.materialized = await materializeTriggers(deps.meta, now, { orgIds }, deps.isGraph, deps)
  } catch (e) {
    log.warn("jobs: materialize failed", { reason: runtimeFailureReason(e) })
  }
  try {
    const { requeued, lost } = await deps.meta.reclaimStaleJobs(
      now.toISOString(),
      JOB_MAX_ATTEMPTS,
      orgIds,
    )
    out.requeued = requeued.length
    out.lost = lost.length
    for (const j of requeued) wake(deps, j.agent_id, "job.queued", j)
    for (const j of lost) {
      wake(deps, j.asked_by, "job.settled", j)
      await announceJob(deps, j)
    }
  } catch (e) {
    log.warn("jobs: reclaim failed", { reason: runtimeFailureReason(e) })
  }
  return out
}

// ---- The wire shape ----------------------------------------------------------------------------

/** A job as the API returns it: JSON columns parsed, nothing internal. */
export const chatContext = (j: JobRecord) => {
  if (j.agent_id !== DERIVE_AGENT_ID) return null
  const m = JSON.parse(j.meta_json ?? "{}") as {
    via?: string
    selection?: string | null
    model_id?: string | null
  }
  return m.via === "page" || m.via === "chat"
    ? {
        selection: m.selection ?? null,
        model_id: m.model_id ?? null,
        saving: (m as { saving?: boolean }).saving === true,
      }
    : null
}

/** Why a task's machine is waiting to start, while it still is (job-machine.ts `waiting`). */
const machineWaiting = (j: JobRecord): string | null => {
  if (j.status !== "running" || !j.machine_json) return null
  try {
    const w = (JSON.parse(j.machine_json) as { waiting?: { reason: string; until: string } })
      .waiting
    return w && w.until > new Date().toISOString() ? w.reason : null
  } catch {
    return null
  }
}

export const jobJson = (j: JobRecord) => ({
  chat_context: chatContext(j),
  id: j.id,
  agent_id: j.agent_id,
  kind: j.kind,
  status: j.status,
  machine_phase: j.machine_phase,
  machine_waiting: machineWaiting(j),
  task: taskOptions(j.meta_json),
  instruction: j.instruction,
  asked_by: j.asked_by,
  attended: j.attended === 1,
  parent_id: j.parent_id,
  node_id: j.node_id,
  trigger_id: j.trigger_id,
  origin: jobOriginOf(j.meta_json),
  subject: j.subject_json ? (JSON.parse(j.subject_json) as Selector) : null,
  needs: j.needs_json ? (JSON.parse(j.needs_json) as JobNeeds) : null,
  result: jobResult(j),
  scheduled_for: j.scheduled_for,
  started_at: j.started_at,
  finished_at: j.finished_at,
  lease_until: j.lease_until,
  attempt: j.attempt,
  cost_micro_usd: j.cost_micro_usd,
  report_artifact_id: j.report_artifact_id,
  created_at: j.created_at,
  updated_at: j.updated_at,
})
