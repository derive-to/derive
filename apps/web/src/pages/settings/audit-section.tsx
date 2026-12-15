import { useQuery } from "@tanstack/react-query"
import { getRouteApi, Link } from "@tanstack/react-router"
import { useState } from "react"
import { api, type WorkspaceEvent } from "@/api"
import { ListRow } from "@/components/shared/list-row"
import { LoadError } from "@/components/shared/load-error"
import { SearchField } from "@/components/shared/search-field"
import { SettingsEmpty } from "@/components/shared/settings-empty"
import { SettingsGroup } from "@/components/shared/settings-group"
import { Avatar, AvatarFallback } from "@/components/ui/avatar"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { dashboardsAvailableQuery } from "@/lib/dashboards"
import { getInitials } from "@/lib/initials"
import { SettingsListSkeleton } from "./settings-list-skeleton"
import { SettingsSection } from "./settings-section"

const route = getRouteApi("/settings/$section")
const dateTime = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "medium" })

export function AuditSection({ workspaceId }: { workspaceId: string }) {
  const { id } = route.useSearch()
  const eventId = typeof id === "string" && id ? id : undefined
  const [filter, setFilter] = useState("")
  const { data: dashboards } = useQuery(dashboardsAvailableQuery())
  const { data, isError, refetch } = useQuery({
    queryKey: ["workspace", "audit", workspaceId, eventId],
    queryFn: () => api.workspaceAudit(eventId),
    meta: { persist: false },
    gcTime: 0,
    staleTime: 0,
  })
  const term = eventId ? "" : filter.trim().toLowerCase()
  const events = data?.events.filter((event) =>
    [event.actor, event.action, event.detail, event.category, event.id, event.actor_id].some(
      (value) => value?.toLowerCase().includes(term),
    ),
  )

  return (
    <SettingsSection
      title="Audit log"
      description={
        eventId
          ? "Workspace event details"
          : "The latest 200 access, workspace and moderation events. Only admins can see this log."
      }
      actions={
        dashboards && (
          <Button asChild variant="outline" size="sm" data-testid="audit-dashboard">
            <Link to="/dash/$id" params={{ id: "default:audit" }}>
              Open dashboard
            </Link>
          </Button>
        )
      }
    >
      <div className="flex flex-col gap-5">
        {eventId ? (
          <Button
            asChild
            variant="outline"
            size="sm"
            className="self-start"
            data-testid="audit-all"
          >
            <Link to="/settings/$section" params={{ section: "audit" }} search={{}}>
              All events
            </Link>
          </Button>
        ) : (
          <SearchField
            testId="audit-filter"
            aria-label="Filter audit log"
            placeholder="Filter by actor, action or details"
            value={filter}
            onValueChange={setFilter}
          />
        )}
        {isError ? (
          <LoadError
            title="Couldn’t load the audit log"
            testId="audit-retry"
            onRetry={() => void refetch()}
          />
        ) : !events ? (
          <SettingsListSkeleton />
        ) : events.length === 0 ? (
          <SettingsEmpty>
            {eventId
              ? "This event is not in this workspace."
              : term
                ? "No events match this filter."
                : "No workspace events yet."}
          </SettingsEmpty>
        ) : (
          <SettingsGroup>
            {events.map((event) => (
              <EventRow key={event.id} event={event} expanded={!!eventId} />
            ))}
          </SettingsGroup>
        )}
      </div>
    </SettingsSection>
  )
}

function EventRow({ event, expanded }: { event: WorkspaceEvent; expanded: boolean }) {
  return (
    <ListRow
      leading={
        <Avatar className="size-8">
          <AvatarFallback>{getInitials(event.actor)}</AvatarFallback>
        </Avatar>
      }
      title={
        <span className="flex flex-wrap items-center gap-2">
          {event.action}
          <Badge variant="outline">{event.category}</Badge>
        </span>
      }
      meta={
        <div className="mt-1 flex flex-col gap-1 break-words text-xs">
          <span className="text-foreground">
            {event.actor} · {event.detail}
          </span>
          <time dateTime={event.created_at}>{dateTime.format(new Date(event.created_at))}</time>
        </div>
      }
      actions={
        !expanded && (
          <Button asChild variant="ghost" size="sm" data-testid={`audit-event-${event.id}`}>
            <Link to="/settings/$section" params={{ section: "audit" }} search={{ id: event.id }}>
              Details
            </Link>
          </Button>
        )
      }
      below={
        expanded && (
          <dl className="grid grid-cols-[auto_1fr] gap-x-5 gap-y-2 rounded-lg bg-muted p-4 text-xs">
            <dt>Event ID</dt>
            <dd className="break-all font-mono">{event.id}</dd>
            {event.actor_id && (
              <>
                <dt>Actor ID</dt>
                <dd className="break-all font-mono">{event.actor_id}</dd>
              </>
            )}
            <dt>Time (UTC)</dt>
            <dd className="break-all font-mono">{event.created_at}</dd>
          </dl>
        )
      }
    />
  )
}
