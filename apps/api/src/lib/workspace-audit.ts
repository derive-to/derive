import {
  type AuditAction,
  type MODERATION_ACTIONS,
  newId,
  type OrgSettings,
  type Role,
  type UserDir,
} from "@derive/core"
import type { Context } from "hono"
import type { AppContext } from "../context"
import { log } from "../log"

type WorkspaceAction = Exclude<AuditAction, (typeof MODERATION_ACTIONS)[number]>

export const auditEvents = {
  member_added: ["Access", "Member added"],
  role_changed: ["Access", "Role changed"],
  member_removed: ["Access", "Member removed"],
  invite_created: ["Access", "Invitation created"],
  invite_resent: ["Access", "Invitation renewed"],
  invite_revoked: ["Access", "Invitation revoked"],
  invite_accepted: ["Access", "Invitation accepted"],
  link_created: ["Access", "Join link issued"],
  link_revoked: ["Access", "Join link revoked"],
  link_joined: ["Access", "Joined via link"],
  workspace_created: ["Workspace", "Workspace created"],
  workspace_renamed: ["Workspace", "Workspace renamed"],
  settings_changed: ["Workspace", "Settings changed"],
  report: ["Moderation", "Report filed"],
  dismiss: ["Moderation", "Report dismissed"],
  takedown: ["Moderation", "Artifact taken down"],
  reinstate: ["Moderation", "Artifact reinstated"],
} as const satisfies Record<AuditAction, [string, string]>

const seats = { owner: "Admin", editor: "Creator", commenter: "Viewer", viewer: "Read only" }
export const seatDetail = (role: Role) => seats[role]
export const invitationDetail = (invitation: { id: string; role: Role }) =>
  `${seats[invitation.role]} · ${invitation.id}`

const settings = {
  emailNotifications: "Email notifications",
  defaultWorkspaceAccess: "Default workspace access",
  defaultLinkRole: "Default link access",
  defaultListed: "Default listing",
  whiteLabel: "Branding",
  chatSources: "Chat sources",
  agentWrites: "Agent writes",
  defaultAgentId: "Default agent",
  brandprint: "Brandprint",
} satisfies Partial<Record<keyof OrgSettings, string>>

/** Record which settings changed without copying connection ids or configuration. */
export const changedSettings = (before: OrgSettings, after: OrgSettings) =>
  (Object.keys(settings) as (keyof typeof settings)[])
    .filter((key) => JSON.stringify(before[key]) !== JSON.stringify(after[key]))
    .map((key) => settings[key])
    .join(", ")

/** Append after the write succeeds. A log outage must not make a committed change look retryable. */
export const workspaceAudit = ({ meta, actingUser }: AppContext) => {
  const record = async (c: Context, org: string, action: WorkspaceAction, detail: string) => {
    try {
      const actor = await actingUser(c)
      await meta.createAuditLog({
        id: newId("aud"),
        org_id: org,
        action,
        actor: actor?.name || "Workspace token",
        actor_id: actor?.id,
        detail,
      })
    } catch {
      log.error("Could not record workspace change", { org, action })
    }
  }

  const member = async (
    c: Context,
    org: string,
    subject: UserDir | string,
    before?: Role,
    after?: Role,
  ) => {
    if (before === after) return
    const userId = typeof subject === "string" ? subject : subject.id
    const user =
      typeof subject === "string" ? (await meta.getUsers([userId]).catch(() => []))[0] : subject
    const target = user?.username ? `@${user.username}` : user?.name || userId
    const action = !before ? "member_added" : !after ? "member_removed" : "role_changed"
    const roles = [before, after].flatMap((role) => (role ? [seats[role]] : []))
    await record(c, org, action, `${target} · ${roles.join(" → ")}`)
  }
  return { record, member }
}
