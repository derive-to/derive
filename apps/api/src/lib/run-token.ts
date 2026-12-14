import { signCapabilityToken, verifyCapabilityToken } from "./capability-token"

/** What a capability token authorizes work on. `job` is a runner's: it acts as the agent on
 *  its one job's routes. `jobtool` is the model's, handed to it so it can call the job's source
 *  tools: it reaches `POST /v1/jobs/<job>/tool` and nothing else (agentFor enforces that). */
export type WorkKind = "job" | "jobtool"

const DOMAIN: Record<WorkKind, string> = {
  job: "derive-job-token:",
  jobtool: "derive-job-tool-token:",
}
const PREFIX: Record<WorkKind, string> = {
  job: "dkjob_",
  jobtool: "dkjtool_",
}

// A token's expiry belongs to the run lifecycle clock (run-lifecycle.ts tokenExpiryAfter): past the
// deadline so an honest job can still write its result, short of the reclaim lease so a
// requeued item's previous executor is provably powerless before a second one starts.

/** Which kind of work token this bearer is, or null when it is none (a registered agent
 *  token, an OAuth access token, the static operator bearer). */
export const workTokenKind = (bearer: string): WorkKind | null =>
  bearer.startsWith(PREFIX.job) ? "job" : bearer.startsWith(PREFIX.jobtool) ? "jobtool" : null

/** Sign a capability token for one (work item, agent, workspace). */
export const signWorkToken = async (
  kind: WorkKind,
  secret: string,
  id: string,
  agentId: string,
  orgId: string,
  expEpochMs: number,
): Promise<string> =>
  `${PREFIX[kind]}${await signCapabilityToken(DOMAIN[kind], secret, [id, agentId, orgId], expEpochMs)}`

/** Verify a capability token of a KNOWN kind: the (id, agent, workspace) it authorizes, or null
 *  (wrong kind, bad signature, malformed, expired). Never throws. */
export const verifyWorkToken = async (
  kind: WorkKind,
  secret: string,
  token: string,
  nowMs: number,
): Promise<{ id: string; agentId: string; orgId: string } | null> => {
  if (!token.startsWith(PREFIX[kind])) return null
  const claim = await verifyCapabilityToken(
    DOMAIN[kind],
    secret,
    token.slice(PREFIX[kind].length),
    nowMs,
  )
  if (!claim) return null
  // Payload: `<id>.<agentId>.<orgId>` — all three id kinds are dot-free.
  const parts = claim.rest.split(".")
  if (parts.length !== 3) return null
  const [id, agentId, orgId] = parts
  if (!id || !agentId || !orgId) return null
  return { id, agentId, orgId }
}
