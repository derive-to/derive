import { type AgentRecord, roleAllows } from "@derive/core"
import { Ortam, OrtamError } from "ortam"
import { log } from "../log"
import { agentWritesOff } from "./agent-writes"
import { sha256 } from "./crypto"
import { type JobDeps, managedByOrtam } from "./job-policy"
import { pullJobs, reportJob } from "./jobs"
import { MAX_RUN_CEILING_MS } from "./run-lifecycle"
import { signWorkToken } from "./run-token"

export async function claimComputer(
  deps: JobDeps,
  agent: AgentRecord,
  computer: string,
  secret: string,
) {
  const bound = agent.computer
    ? agent
    : await deps.meta.bindAgentComputer(agent.id, agent.org_id, computer)
  if (!bound || bound.computer !== computer) return null
  const [job] = await pullJobs(deps, bound, { limit: 1, computer })
  if (!job?.started_at) return []
  const start = Date.parse(job.started_at)
  const job_token = await signWorkToken(
    "job",
    secret,
    `${job.id}~${start}~computer`,
    bound.id,
    bound.org_id,
    start + MAX_RUN_CEILING_MS,
  )
  return [{ id: job.id, started_at: job.started_at, job_token }]
}

const launch = `set -eu
read -r DERIVE_TOKEN
export DERIVE_TOKEN DERIVE_JOB_ID="$1" DERIVE_SERVER="$2"
export PATH="$HOME/.local/share/derive/runtime/bin:$PATH"
cd "$HOME/work"
exec 9>"$HOME/.local/share/derive/job.lock"
flock -w 15 -E 75 9
setsid -f node "$HOME/.local/share/derive/cli/bin/derive.js" runner run </dev/null >/dev/null 2>&1`

export async function ortamPass(
  deps: JobDeps,
  server: string | undefined,
  fetcher: typeof fetch = fetch,
  only?: AgentRecord,
) {
  const host = deps.ortam
  const secret = deps.cloud?.secret
  if (!host || !server || !secret) return
  const deadline = only ? AbortSignal.timeout(22000) : undefined
  const { meta } = deps
  const { workspaceId, creatorId, endpoint, token, tools } = host
  const allowed = async () => {
    const member = await meta.getMembership(workspaceId, creatorId)
    return member && roleAllows(member.role, "publish")
  }
  if (!(await allowed()) || (await agentWritesOff(meta, workspaceId))) return

  const api = new Ortam({
    endpoint,
    token,
    fetch: (url, init) => fetcher(url, { ...init, signal: deadline ?? AbortSignal.timeout(25000) }),
  })
  const request = sha256(JSON.stringify([server, workspaceId, creatorId]))

  const dispatch = async (id: string) => {
    const agent = only ?? (await meta.getAgent(id))
    if (
      !agent?.ortam_host ||
      agent.paused_at ||
      agent.machine !== "owner" ||
      !managedByOrtam(host, agent.org_id, agent.created_by)
    )
      return
    const name = `derive-${id}`
    const computer = agent.computer
      ? api.computer(agent.computer)
      : await api.computer(tools).save(name, request)
    if (computer.name !== name) throw Error("Wrong Ortam computer")
    if (!(await allowed()) || deadline?.aborted) return
    const [job] = (await claimComputer(deps, agent, computer.pin, secret)) ?? []
    if (!job) return
    const fail = (body_md: string) =>
      reportJob(deps, agent, job.id, {
        status: "failed",
        started_at: job.started_at,
        retryable: false,
        body_md,
      })
    try {
      await computer.up()
      if (!(await allowed())) return fail("The agent creator no longer has permission to run jobs.")
    } catch {
      return fail("Could not start the assigned Ortam computer.")
    }
    if (deadline?.aborted) return fail("Ortam took too long to start. Try again.")
    try {
      const result = await computer.exec(
        ["bash", "-ec", launch, "derive", job.id, server],
        `${job.job_token}\n`,
      )
      if (result.code === 75)
        return fail("Another task still holds this computer. Try again when it finishes.")
      if (result.code !== 0) throw Error("Unconfirmed launch")
    } catch (error) {
      if (error instanceof OrtamError && error.reason === "busy")
        return fail("Ortam is busy. The job did not start. Try again.")
      throw error
    }
  }
  const work = only
    ? [only]
    : await meta.listOrtamWork(workspaceId, creatorId, new Date().toISOString(), true, "queued")
  for (let i = 0; i < work.length; i += 6) {
    await Promise.all(
      work
        .slice(i, i + 6)
        .map(({ id }) =>
          dispatch(id).catch(() => log.warn("Ortam dispatch unconfirmed", { agent: id })),
        ),
    )
  }
}
