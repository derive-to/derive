import { createHmac } from "node:crypto"
import { DASHBOARD_ITEM_LINKS, type MetaStore, type Role, roleAllows } from "@derive/core"
import { deriveDashboards } from "derive-dashboards"
import type { Viewer } from "derive-dashboards/core"
import { trustedWebOrigins } from "../auth-config"
import { AGENTS } from "./agents"
import { AUDIT } from "./audit"
import { HEALTH } from "./health"
import { dashboardsModel } from "./model"
import { PUBLISHING } from "./publishing"
import { READING } from "./reading"

/** Where the dashboards' endpoints are mounted (the web client calls the same path). */
export const DASHBOARDS_PATH = "/v1/dashboards"

/**
 * The workspace's dashboards, on Postgres (`MetaStore.dashboards`); none on SQLite and D1.
 *
 * Derive decides who is asking (its session, workspace and seat), then hands the library a
 * viewer for that one request: the person, their workspace as the tenant, their seat as the
 * role, and the ids of the artifacts they can open. `viewerFor` keeps it beside the request,
 * so nothing the library does re-derives identity on its own.
 */
export const createDashboards = ({ meta, trustedOrigins, secret }: DashboardsHost) => {
  const backend = meta.dashboards
  if (!backend) return null
  const viewers = new WeakMap<Request, WorkspaceViewer>()
  const server = deriveDashboards({
    model: dashboardsModel,
    basePath: DASHBOARDS_PATH,
    trustedOrigins,
    // Drill links, records cursors and receipt hashes are sealed or keyed by this, so every
    // replica opens what another issued. Unset (tests), the kit makes one per process.
    ...(secret === undefined ? {} : { secret }),
    viewer: (request) => viewers.get(request) ?? null,
    access: {
      // Outside the audit log, members view, publishers edit and owners manage.
      can: (viewer, verb, resource) => {
        const role = viewer.roles?.[0] as Role | undefined
        if (!role) return false
        // Gate the data as well as the built-in. Free queries, copies and drills share this rule.
        if (
          (resource.kind === "dashboard" && resource.id === `default:${AUDIT.key}`) ||
          (resource.kind === "source" && resource.id === "audit") ||
          (resource.kind === "member" && resource.id.startsWith("audit.")) ||
          (resource.kind === "records" && resource.source === "audit")
        )
          return roleAllows(role, "manage")
        if (verb === "view") return true
        return roleAllows(role, verb === "manage" ? "manage" : "publish")
      },
      // Who read what (a reader's name) is for seats that may publish, as the artifact's
      // viewer list is; everyone else counts readers.
      sensitive: (viewer) => {
        const role = viewer.roles?.[0] as Role | undefined
        return role !== undefined && roleAllows(role, "publish")
      },
    },
    itemLinks: DASHBOARD_ITEM_LINKS,
    // Every mark opens what is behind it: a breakdown, the trend, or the items, each linked.
    drill: true,
    connections: { main: backend.connection },
    database: backend.store,
    dashboards: [PUBLISHING, READING, AGENTS, HEALTH, AUDIT],
  })
  return {
    server,
    /** Answers one request as this viewer. */
    handle: (request: Request, viewer: WorkspaceViewer) => {
      viewers.set(request, viewer)
      return server.handler(request)
    },
  }
}

export type Dashboards = NonNullable<ReturnType<typeof createDashboards>>

/** What the dashboards server needs from the app: its store and the web origins it trusts. */
type DashboardsHost = { meta: MetaStore; trustedOrigins: string[]; secret?: string }

/**
 * The key the dashboards server seals with, made from the deployment's shared auth secret, so
 * every replica has the same one. The library refuses a key under 32 bytes; this is 64
 * characters whatever the auth secret's length, and as hard to guess as that secret is (a
 * Postgres deployment must set one of 16 characters or more).
 */
export const dashboardsSecret = (authSecret: string): string =>
  createHmac("sha256", authSecret).update("derive dashboards").digest("hex")

const built = new WeakMap<MetaStore, Dashboards | null>()

/**
 * One dashboards server per store, shared by the routes and the MCP tools. The web app may
 * live on another origin than the API, so its POSTs are trusted by the same list as sign-in.
 */
export const dashboardsFor = (ctx: {
  meta: MetaStore
  deps: { baseUrl: string; encryptionKey?: string }
  allowOrigins: ReadonlySet<string>
}): Dashboards | null => {
  if (!built.has(ctx.meta)) {
    const trustedOrigins = trustedWebOrigins(ctx.deps.baseUrl, [...ctx.allowOrigins])
    const key = ctx.deps.encryptionKey
    const secret = key === undefined ? undefined : dashboardsSecret(key)
    built.set(ctx.meta, createDashboards({ meta: ctx.meta, trustedOrigins, secret }))
  }
  return built.get(ctx.meta) ?? null
}

/** A viewer in one workspace: the workspace is always its tenant. */
export type WorkspaceViewer = Viewer & { tenant: { org: string } }

/** The viewer a person is, in a workspace, for the library. */
export const dashboardsViewer = (a: {
  userId: string
  orgId: string
  role: Role
  artifacts: string[]
}): WorkspaceViewer => ({
  id: a.userId,
  tenant: { org: a.orgId },
  roles: [a.role],
  attributes: { artifacts: a.artifacts },
})
