import type { AgentRecord, ConnectionRecord, MetaStore } from "@derive/core"
import { BoatClient } from "./boat-client"
import { decryptSecret, sha256 } from "./crypto"
import type { RuntimeConfig } from "./runtime-setup"
import { runnerRunsJobs } from "./runtime-setup"

export const BOAT_API_URL = "https://boat.dev/api/v1"
export const runtimeConnectionId = (org: string) => `conn_boat_${sha256(org).slice(0, 32)}`

/** Compute credentials stay in the controller. They never become an agent tool or secret. */
export const runtimeConnection = async (meta: MetaStore, org: string) => {
  const cn = await meta.getConnection(runtimeConnectionId(org))
  return cn?.org_id === org && cn.scope === "workspace" && cn.kind === "runtime" ? cn : null
}

export const boatConnection = async (meta: MetaStore, org: string) => {
  const cn = await runtimeConnection(meta, org)
  return cn?.toolkit === "boat" && cn.base_url === BOAT_API_URL ? cn : null
}

const connectionKey = (cn: Pick<ConnectionRecord, "secret_enc">, key: string | undefined) => {
  if (!key || !cn.secret_enc) throw new Error("Sandbox connection is unavailable")
  const value = decryptSecret(cn.secret_enc, key)
  if (!cn.secret_enc.startsWith("v1.") || value === cn.secret_enc)
    throw new Error("Sandbox connection is unreadable")
  return value
}

export const boatClient = (
  cn: Pick<ConnectionRecord, "secret_enc">,
  key: string | undefined,
  fetcher?: typeof fetch,
) => new BoatClient(BOAT_API_URL, connectionKey(cn, key), fetcher)

export const retiredSandbox = (agent: AgentRecord) => {
  if (!agent.sandbox_state_json) return false
  const state = JSON.parse(agent.sandbox_state_json)
  return state?.provider !== "boat" && !!(state?.provider || state?.api_url || state?.identity)
}

export const cloudEnabled = async (
  meta: MetaStore,
  config: RuntimeConfig | undefined,
  org: string,
) => {
  if (!meta.jobExecution) return false
  if (!config || !runnerRunsJobs(config.runnerPath, config.runnerVersion)) return false
  return (await boatConnection(meta, org))?.status === "active"
}
