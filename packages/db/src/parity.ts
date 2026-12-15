// Schema parity spec — shared by every dialect (sqlite/d1 via repos.ts, pg via
// pg.ts). It does two things at compile time:
//
//   1. EXHAUSTIVENESS — every drizzle table must be CLASSIFIED, either as a
//      typed table (mapped to its @derive/core Record in `TypedTables`) or as a
//      junction table (named in `JunctionTable`). Add a `sqliteTable`/`pgTable`
//      without classifying it and `Exhaustive<typeof schema>` stops being
//      `true`, so the guard in the driver fails to compile. No more "added a
//      table, forgot the parity check."
//
//   2. SHAPE — each typed table's inferred row (`$inferSelect`) must EXACTLY
//      match its core Record type. Drift a column and `Shapes<typeof schema>`
//      flags exactly which table broke.

import type {
  AgentMentionRecord,
  AgentRecord,
  ArtifactInviteRecord,
  ArtifactMemberRecord,
  ArtifactRecord,
  ArtifactScanCoverageRecord,
  ArtifactScanEventRecord,
  ArtifactSkillLinkRecord,
  AssetRecord,
  AuditLogRecord,
  CollectionMemberRecord,
  CollectionRecord,
  CommentRecord,
  ConnectionRecord,
  ContextAskerRecord,
  ContextRecord,
  DeliveryRecord,
  DomainRecord,
  DynamicRevisionRecord,
  ExportJobRecord,
  FolderRecord,
  FollowRecord,
  GitHubAppRecord,
  ImportJobRecord,
  ImportLeaseRecord,
  InvitationRecord,
  JoinLinkRecord,
  MembershipRecord,
  NotificationRecord,
  PlanRecord,
  RenderJobRecord,
  ReportRecord,
  ReviewRoundRecord,
  SharedStateActivityRecord,
  SharedStateRecord,
  SignupAttributionRecord,
  SkillInstallationRecord,
  SkillRelationRecord,
  SkillScanCoverageRecord,
  SkillUseRecord,
  SubscriptionRecord,
  TemplateLibraryEntryRecord,
  TemplateLibraryRecord,
  VersionDataRecord,
  VersionRecord,
  WebhookRecord,
  WorkspaceRecord,
} from "@derive/core"

/** A is structurally identical to B (assignable both ways). */
export type Exact<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false

/** Drizzle tables that mirror a core Record type — their shape is parity-checked. */
export interface TypedTables {
  artifact: ArtifactRecord
  sharedState: SharedStateRecord
  sharedStateActivity: SharedStateActivityRecord
  dynamicRevision: DynamicRevisionRecord
  version: VersionRecord
  versionData: VersionDataRecord
  comment: CommentRecord
  webhook: WebhookRecord
  webhookDelivery: DeliveryRecord
  renderJob: RenderJobRecord
  exportJob: ExportJobRecord
  importJob: ImportJobRecord
  importLease: ImportLeaseRecord
  membership: MembershipRecord
  workspace: WorkspaceRecord
  artifactMember: ArtifactMemberRecord
  notification: NotificationRecord
  follow: FollowRecord
  reviewRound: ReviewRoundRecord
  agentArtifactPin: { agent_id: string; org_id: string; artifact_id: string }
  agentMember: import("@derive/core").AgentMemberRecord
  ortamHost: import("@derive/core").OrtamHost & {
    token_hash: string
    code_hash: string | null
    expires_at: string | null
  }
  agent: AgentRecord
  job: import("@derive/core").JobRecord
  jobMessage: import("@derive/core").JobMessageRecord
  agentTrigger: import("@derive/core").TriggerRecord
  modelAccount: import("@derive/core").AccountRecord
  agentMention: AgentMentionRecord
  artifactScanEvent: ArtifactScanEventRecord
  artifactScanCoverage: ArtifactScanCoverageRecord
  skillRelation: SkillRelationRecord
  skillInstallation: SkillInstallationRecord
  skillUse: SkillUseRecord
  skillScanCoverage: SkillScanCoverageRecord
  artifactSkillLink: ArtifactSkillLinkRecord
  plan: PlanRecord
  connection: ConnectionRecord
  artifactInvite: ArtifactInviteRecord
  invitation: InvitationRecord
  workspaceJoinLink: JoinLinkRecord
  signupAttribution: SignupAttributionRecord
  subscription: SubscriptionRecord
  context: ContextRecord
  contextAsker: ContextAskerRecord
  collection: CollectionRecord
  collectionMember: CollectionMemberRecord
  folder: FolderRecord
  templateLibrary: TemplateLibraryRecord
  templateLibraryEntry: TemplateLibraryEntryRecord
  githubApp: GitHubAppRecord
  domain: DomainRecord
  report: ReportRecord
  auditLog: AuditLogRecord
  asset: AssetRecord
}

/**
 * Junction tables with no dedicated core Record (simple link rows whose shape
 * isn't mirrored in @derive/core). Naming a table here is a deliberate opt-out of
 * shape parity — but it still has to be named, so it can't be forgotten.
 */
export type JunctionTable =
  | "artifactFavorite"
  | "collectionFavorite"
  | "artifactTag"
  | "collectionItem"
  | "oauthClientWorkspace"
  | "instanceOperator"

export interface PgExecutionTables {
  jobCommand: import("@derive/core").JobCommandReceipt
  jobEvent: import("@derive/core").JobEventRecord
  jobTurn: import("@derive/core").JobTurnRecord
  jobTurnReceipt: {
    turn_id: string
    started_at: string
    result_json: string
    cost_micro_usd: number | null
    reported: number
    attempt_index: number | null
  }
}

type ClassifiedKey = keyof TypedTables | JunctionTable

/** Existing support rows are decoded by shared SQL owners rather than mirrored as core Records. */
export type PgSupportTable =
  | "collectionInvite"
  | "orgSettings"
  | "slackInstall"
  | "slackThreadLink"
  | "slackUserLink"
  | "slackSubscription"
  | "userNotificationPref"
  | "activitySeen"

/** `true` iff the schema's table keys are exactly the classified keys. */
export type Exhaustive<Schema, Extra = Record<never, never>, Support extends string = never> = [
  Exclude<keyof Schema, ClassifiedKey | keyof Extra | Support>,
] extends [never]
  ? [Exclude<ClassifiedKey | keyof Extra | Support, keyof Schema>] extends [never]
    ? true
    : false
  : false

/** Per-typed-table shape parity for a given dialect's `schema` object. */
export type Shapes<Schema, Extra = Record<never, never>> = {
  [K in keyof (TypedTables & Extra)]: K extends keyof Schema
    ? Schema[K] extends { $inferSelect: infer Row }
      ? Exact<Row, (TypedTables & Extra)[K]>
      : false
    : false
}
