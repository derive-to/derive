import { useQuery, useQueryClient } from "@tanstack/react-query"
import { getRouteApi, lazyRouteComponent } from "@tanstack/react-router"
import { Suspense } from "react"
import { PageShell } from "@/components/shared/page-shell"
import { Eyebrow } from "@/components/shared/section-eyebrow"
import { Badge } from "@/components/ui/badge"
import { useAuth } from "@/ctx"
import { billingQuery, modelLibraryQuery, reportsQuery, workspacesQuery } from "@/lib/queries"
import { useDocumentTitle } from "@/lib/use-document-title"
import { ProfileSection } from "./profile-section"
import { SettingsListSkeleton } from "./settings-list-skeleton"
import { SettingsNav, type SettingsNavGroup } from "./settings-nav"

// Load only the selected section. Profile opens without downloading every integration and
// account-management screen, while the navigation stays available during section loads.
const AccountsSection = lazyRouteComponent(() => import("./accounts-section"), "AccountsSection")
const AppearanceSection = lazyRouteComponent(
  () => import("./appearance-section"),
  "AppearanceSection",
)
const AuditSection = lazyRouteComponent(() => import("./audit-section"), "AuditSection")
const BillingSection = lazyRouteComponent(() => import("./billing-section"), "BillingSection")
const BrandprintSettings = lazyRouteComponent(
  () => import("./brandprint-settings"),
  "BrandprintSettings",
)
const CustomDomainsSection = lazyRouteComponent(
  () => import("./custom-domains-section"),
  "CustomDomainsSection",
)
const GeneralSection = lazyRouteComponent(() => import("./general-section"), "GeneralSection")
const MachinesSection = lazyRouteComponent(() => import("./machines-section"), "MachinesSection")
const MembersSection = lazyRouteComponent(() => import("./members-section"), "MembersSection")
const ModelsSection = lazyRouteComponent(() => import("./models-section"), "ModelsSection")
const NotificationsSection = lazyRouteComponent(
  () => import("./notifications-section"),
  "NotificationsSection",
)
const ReportsSection = lazyRouteComponent(() => import("./reports-section"), "ReportsSection")
const SecuritySection = lazyRouteComponent(() => import("./security-section"), "SecuritySection")
const SourcesSection = lazyRouteComponent(() => import("./sources-section"), "SourcesSection")
const WebhooksSection = lazyRouteComponent(() => import("./webhooks-section"), "WebhooksSection")

// The active section rides the URL path (/settings/$section); getRouteApi avoids a
// circular import back to routes/settings.$section.tsx while still giving typed
// useParams/useNavigate.
const route = getRouteApi("/settings/$section")

// THE section list — the nav rail's groups and the document-title map are both
// derived from it, so an id or label can't drift between the two. Order here is
// display order. Sources holds everything an agent can reach (GitHub, Slack, MCP servers,
// secrets). Billing, models, and reports are data-gated at render; they
// stay in this list unconditionally so a hidden tab keeps its title.
//
// Groups are SCOPE, and only scope: You (your account, follows you across
// workspaces), Workspace (this workspace's resources — webhooks, agents, and
// domains are workspace things, not a "developer" persona's), Operator (running
// the instance). Nothing enters this list to reclaim a nav row: a directory, a
// ledger, or a studio is a product surface, not a section.
const GROUP_ORDER = ["You", "Workspace", "Operator"] as const
const SECTIONS: { id: string; label: string; group: (typeof GROUP_ORDER)[number] }[] = [
  { id: "profile", label: "Profile", group: "You" },
  { id: "security", label: "Security", group: "You" },
  { id: "notifications", label: "Notifications", group: "You" },
  { id: "accounts", label: "Model accounts", group: "You" },
  { id: "appearance", label: "Appearance", group: "You" },
  { id: "general", label: "General", group: "Workspace" },
  { id: "members", label: "Members", group: "Workspace" },
  { id: "audit", label: "Audit log", group: "Workspace" },
  { id: "billing", label: "Billing", group: "Workspace" },
  { id: "machines", label: "Machines", group: "Workspace" },
  { id: "sources", label: "Sources", group: "Workspace" },
  { id: "webhooks", label: "Webhooks", group: "Workspace" },
  { id: "domains", label: "Domains", group: "Workspace" },
  { id: "brandprint", label: "Brandprint", group: "Workspace" },
  { id: "models", label: "Models", group: "Operator" },
  { id: "reports", label: "Reports", group: "Operator" },
]

const SECTION_TITLES: Record<string, string> = Object.fromEntries(
  SECTIONS.map((s) => [s.id, s.label]),
)

// Settings, reconceived as a scope-grouped two-pane: a sticky category rail
// (You · Workspace · Operator) beside a readable detail column,
// reflowing to a horizontal strip on a narrow pane. The active section is a path
// segment (/settings/$section) — deep-linkable, back-button-friendly, and a peer of
// the server's own integration setup pages. AppShell gates auth, so `me` is present
// whenever Settings renders.
export function Settings() {
  const { me } = useAuth()
  const qc = useQueryClient()
  const { data: reports } = useQuery({ ...reportsQuery(), enabled: !!me })
  // Operator-only, and the query IS the gate: it 403s for everyone who does not run this
  // instance. It also carries the catalog, so the tab appears only once there is a real choice —
  // one configured model is a fact about the deployment rather than a decision.
  // Operator-only, and the query IS the gate: it 403s for everyone who does not run this
  // instance. It used to also decide whether the section was WORTH showing, by requiring more
  // than one model to choose between — which, once an operator can ADD models, hid the only
  // surface that could ever create the second one.
  const { data: library } = useQuery({ ...modelLibraryQuery(), enabled: !!me })
  const { data: billing } = useQuery({ ...billingQuery(), enabled: !!me })
  const { data: workspaces, isPending: loadingWorkspace } = useQuery({
    ...workspacesQuery(),
    enabled: !!me,
  })
  const workspace = workspaces?.workspaces.find((w) => w.id === workspaces.active)
  const isOperator = !!library
  const { section } = route.useParams()
  const nav = route.useNavigate()

  // Before the early return (hooks). Titles come from the unconditional SECTIONS
  // list, so a data-gated tab keeps its title while hidden from the rail.
  useDocumentTitle(SECTION_TITLES[section] ? `${SECTION_TITLES[section]} · Settings` : "Settings")

  if (!me) return null

  const openReports = reports ?? []
  const hasReports = openReports.length > 0

  // The data-gated sections: Models appears only once the operator-only query confirms that the
  // caller runs this deployment; Reports is surfaced only while open
  // ones exist. Billing appears only when explicitly enabled by the deployment.
  const shown = (id: string) =>
    id === "audit"
      ? workspace?.role === "owner"
      : id === "billing"
        ? billing?.enabled === true
        : id === "models"
          ? isOperator
          : id === "reports"
            ? hasReports
            : true

  const groups: SettingsNavGroup[] = GROUP_ORDER.map((label) => ({
    label,
    items: SECTIONS.filter((s) => s.group === label && shown(s.id)).map((s) => ({
      id: s.id,
      label: s.label,
      testId: `settings-tab-${s.id}`,
      ...(s.id === "reports" && {
        badge: (
          <Badge variant="destructive" shape="pill">
            {openReports.length}
          </Badge>
        ),
      }),
    })),
  })).filter((g) => g.items.length > 0)

  // Guard the `$section` against unknown/stale values (e.g. `reports` after the last
  // report clears, or a hand-typed path) — fall back to Profile so the pane never
  // strands blank.
  const ids = groups.flatMap((g) => g.items.map((i) => i.id))
  const active =
    ids.includes(section) || (section === "audit" && loadingWorkspace) ? section : "profile"
  const select = (id: string) => nav({ to: "/settings/$section", params: { section: id } })

  return (
    <PageShell width="wide">
      <div className="@container">
        <div className="flex flex-col gap-5 @2xl:grid @2xl:grid-cols-[12rem_minmax(0,1fr)] @2xl:gap-8">
          {/* The rail: page identity as a quiet mono eyebrow (the loud voice title
              is the active section, not "Settings"), then the scope-grouped nav.
              Sticky beside a scrolling detail column on a wide pane. */}
          <div className="@2xl:sticky @2xl:top-8 @2xl:self-start">
            <Eyebrow as="div" className="mb-3 hidden px-2 @2xl:block">
              Settings
            </Eyebrow>
            <SettingsNav groups={groups} value={active} onSelect={select} />
          </div>

          <div className="min-w-0">
            <Suspense key={active} fallback={<SettingsListSkeleton />}>
              {active === "profile" && <ProfileSection />}
              {active === "security" && <SecuritySection />}
              {active === "notifications" && <NotificationsSection />}
              {active === "accounts" && <AccountsSection />}
              {active === "appearance" && <AppearanceSection />}
              {active === "general" && <GeneralSection />}
              {active === "machines" && <MachinesSection />}
              {active === "members" && <MembersSection meId={me.id} />}
              {active === "audit" &&
                (workspace ? (
                  <AuditSection workspaceId={workspace.id} />
                ) : (
                  <SettingsListSkeleton />
                ))}
              {active === "billing" && <BillingSection />}
              {active === "sources" && <SourcesSection />}
              {active === "brandprint" && <BrandprintSettings />}
              {active === "webhooks" && <WebhooksSection />}
              {active === "domains" && <CustomDomainsSection />}
              {active === "models" && <ModelsSection />}
              {active === "reports" && (
                <ReportsSection
                  reports={openReports}
                  reload={() => qc.invalidateQueries({ queryKey: reportsQuery().queryKey })}
                />
              )}
            </Suspense>
          </div>
        </div>
      </div>
    </PageShell>
  )
}
