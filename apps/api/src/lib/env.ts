import { z } from "zod"
import { archiveRunnerPath } from "./runtime-setup"

// Runtime-neutral env parsing shared by the Node (config.ts) and Cloudflare Worker
// (worker.ts) entries. config.ts itself can't be imported on the edge — it pulls in
// node:crypto/fs/path — but these three transforms need no Node builtins, so they live
// here where both entries can reach them (the same pattern as customDomainsFromEnv).

/** Comma-separated operator (super-admin) emails → a lowercased, de-blanked list. */
export const superAdminsFromEnv = (env: { DERIVE_SUPERADMIN_EMAILS?: string }): string[] =>
  (env.DERIVE_SUPERADMIN_EMAILS ?? "")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean)

/** The Derive-machine runtime config, or undefined when no runner is configured. One
 *  builder for the Node entry and both Worker uses (the app and the scheduled tick). */
export const runtimeFromEnv = (env: {
  DERIVE_RUNNER_PATH?: string
  DERIVE_RUNNER_ARCHIVE_URL?: string
  DERIVE_RUNNER_ARCHIVE_SHA256?: string
  DERIVE_MACHINE_LIMIT?: string
  DERIVE_WORKSPACE_MACHINE_LIMIT?: string
}) => {
  if (!!env.DERIVE_RUNNER_ARCHIVE_URL !== !!env.DERIVE_RUNNER_ARCHIVE_SHA256)
    throw new Error("Set both runner archive URL and SHA-256, or leave both unset")
  const runnerPath = env.DERIVE_RUNNER_ARCHIVE_SHA256
    ? archiveRunnerPath(env.DERIVE_RUNNER_ARCHIVE_SHA256)
    : env.DERIVE_RUNNER_PATH
  return runnerPath
    ? {
        runnerPath,
        ...(env.DERIVE_RUNNER_ARCHIVE_URL && env.DERIVE_RUNNER_ARCHIVE_SHA256
          ? {
              runnerArchive: {
                url: env.DERIVE_RUNNER_ARCHIVE_URL,
                sha256: env.DERIVE_RUNNER_ARCHIVE_SHA256,
              },
            }
          : {}),
        limits: {
          global: limitFromEnv(env.DERIVE_MACHINE_LIMIT, 100),
          workspace: limitFromEnv(env.DERIVE_WORKSPACE_MACHINE_LIMIT, 20),
        },
      }
    : undefined
}

const limitFromEnv = (raw: string | undefined, fallback: number) => {
  if (raw === undefined || raw === "") return fallback
  const n = Number(raw)
  if (!Number.isInteger(n) || n < 1) throw new Error("Machine limits must be positive integers")
  return n
}

/** The Slack App credentials — only when all three are set (else Slack stays off). */
export const slackFromEnv = (env: {
  SLACK_CLIENT_ID?: string
  SLACK_CLIENT_SECRET?: string
  SLACK_SIGNING_SECRET?: string
}): { clientId: string; clientSecret: string; signingSecret: string } | undefined =>
  env.SLACK_CLIENT_ID && env.SLACK_CLIENT_SECRET && env.SLACK_SIGNING_SECRET
    ? {
        clientId: env.SLACK_CLIENT_ID,
        clientSecret: env.SLACK_CLIENT_SECRET,
        signingSecret: env.SLACK_SIGNING_SECRET,
      }
    : undefined

/** The vanity-subdomain base host, lowercased with leading/trailing dots stripped. */
export const subdomainBaseFromEnv = (env: { DERIVE_SUBDOMAIN_BASE?: string }): string | undefined =>
  env.DERIVE_SUBDOMAIN_BASE?.toLowerCase().replace(/^\.+|\.+$/g, "") || undefined

const origin = z
  .string()
  .url()
  .refine((value) => {
    const url = new URL(value)
    return url.protocol === "https:" && value === url.origin
  })
export const ortamPin = z.string().regex(/^[a-z0-9_][a-z0-9_.-]{0,127}@[a-f0-9]{32}$/)
const ortamConfig = z
  .object({
    endpoint: origin,
    token: z.string().regex(/^[a-f0-9]{64}$/i),
    tools: ortamPin,
    workspaceId: z.string().min(1),
    creatorId: z.string().min(1),
  })
  .strict()
export type Ortam = z.infer<typeof ortamConfig>

export function ortamFromEnv(raw?: string, server?: string): Ortam | undefined {
  if (!raw) return
  try {
    if (origin.parse(server) !== server) throw Error("Invalid Derive origin")
    return ortamConfig.parse(JSON.parse(raw))
  } catch {
    throw new Error("Check DERIVE_ORTAM and the Derive HTTPS base URL.")
  }
}
