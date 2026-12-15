import "derive-dashboards/react/theme.css"
import "derive-dashboards/charts-react/chart.css"
import "./dashboards.css"
import { Link, useNavigate, useRouter } from "@tanstack/react-router"
import { AreaTile, BarTile, LineTile, NumberTile, PartsTile } from "derive-dashboards/charts-react"
import { withView } from "derive-dashboards/core"
import { decodeView } from "derive-dashboards/core/schema"
import {
  createDashboardsClient,
  Dashboard,
  DashboardList,
  DashboardsProvider,
  type LinkProps,
} from "derive-dashboards/react"
import { RECHARTS_RENDERERS } from "derive-dashboards/recharts"
import { type ReactNode, useEffect, useState } from "react"
import { Icon } from "@/components/icons"
import { useAuth } from "@/ctx"
import { DASHBOARDS_BASE } from "@/lib/dashboards"

const builtInCharts = {
  area: AreaTile,
  bar: BarTile,
  line: LineTile,
  number: NumberTile,
  parts: PartsTile,
}

/** The dashboards client: the same cookies as every other API call. */
const dashboardsClient = createDashboardsClient({
  baseURL: DASHBOARDS_BASE,
  fetch: (input, init) => fetch(input, { ...init, credentials: "include" }),
})

/**
 * Every link the library draws (a list row, a drill item) goes through Derive's router: a plain
 * click navigates in place; a modified click, or a middle click, opens as a link always does.
 */
function RouterLink({ href, className, children, onClick }: LinkProps) {
  const router = useRouter()
  return (
    <a
      href={href}
      className={className}
      onClick={(event) => {
        onClick?.(event)
        const plain =
          event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey
        if (event.defaultPrevented || !plain) return
        event.preventDefault()
        router.history.push(href)
      }}
    >
      {children}
    </a>
  )
}

/** The library's components, on Derive's tokens (`--dd-*` in globals.css) and session. */
function DashboardsShell({ children, builtIn }: { children: ReactNode; builtIn?: boolean }) {
  const { me } = useAuth()
  return (
    <DashboardsProvider
      client={dashboardsClient}
      renderers={builtIn ? builtInCharts : RECHARTS_RENDERERS}
      link={RouterLink}
      viewerKey={me?.id ?? "signed-out"}
    >
      {children}
    </DashboardsProvider>
  )
}

/** Every dashboard this person can open: the built-in ones, the workspace's, their drafts. */
export function DashboardsIndex() {
  const navigate = useNavigate()
  return (
    <DashboardsShell>
      <DashboardList
        onOpen={(id) => void navigate({ to: "/dash/$id", params: { id } })}
        linkFor={(id) => `${window.location.origin}/dash/${encodeURIComponent(id)}`}
      />
    </DashboardsShell>
  )
}

/** A mark has a temporary path until the server answers. Keep it in React and put only
 * the library's shareable view in history. Back and Forward read that view again. */
function Board({ id }: { id: string }) {
  const { history } = useRouter()
  const [{ view, dropped }, setView] = useState(() =>
    decodeView(new URLSearchParams(history.location.search)),
  )
  useEffect(
    () =>
      history.subscribe(({ action, location }) => {
        if (action.type !== "PUSH" && action.type !== "REPLACE") {
          setView(decodeView(new URLSearchParams(location.search)))
        }
      }),
    [history],
  )

  return (
    <Dashboard
      id={id}
      tiles={id.startsWith("default:") ? "cards" : "sheet"}
      view={{ ...view, drill: view.drill }}
      linkDropped={dropped}
      onViewChange={(next, change) => {
        setView({ view: next, dropped: [] })
        const { pathname, search, hash } = history.location
        const query = withView(search, next).toString()
        history[change.history](pathname + (query ? `?${query}` : "") + hash)
      }}
    />
  )
}

export function DashboardView({ id }: { id: string }) {
  return (
    <DashboardsShell builtIn={id.startsWith("default:")}>
      <Link
        to="/dash"
        data-testid="dashboard-back"
        className="mb-4 inline-flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground"
      >
        <Icon name="chevron-left" size={14} />
        Dashboards
      </Link>
      <Board key={id} id={id} />
    </DashboardsShell>
  )
}
