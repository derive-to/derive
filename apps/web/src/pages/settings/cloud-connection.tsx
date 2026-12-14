import { useQuery } from "@tanstack/react-query"
import { useState } from "react"
import { api } from "@/api"
import { ConfirmDialog } from "@/components/shared/confirm-dialog"
import { ListRow } from "@/components/shared/list-row"
import { LoadError } from "@/components/shared/load-error"
import { SettingsGroup } from "@/components/shared/settings-group"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { useApiMutation } from "@/lib/use-api-mutation"
import { SettingsListSkeleton } from "./settings-list-skeleton"

export function CloudConnection() {
  const connection = useQuery({
    queryKey: ["compute-connection", "boat"],
    queryFn: api.computeConnection,
  })
  const [editing, setEditing] = useState(false)
  const [removing, setRemoving] = useState(false)
  const [value, setValue] = useState("")
  const [snapshot, setSnapshot] = useState<string | null>(null)
  const invalidate = [["compute-connection"], ["agents"]]
  const connect = useApiMutation({
    mutationFn: () => api.connectCompute(value.trim()),
    invalidate,
    onSuccess: () => {
      setValue("")
      setEditing(false)
    },
  })
  const disconnect = useApiMutation({ mutationFn: api.disconnectCompute, invalidate })
  const setup = useApiMutation({
    mutationFn: () => api.configureCompute(snapshot?.trim() || null),
    invalidate,
    onSuccess: () => setSnapshot(null),
  })
  if (connection.isPending || connection.isError)
    return (
      <SettingsGroup title="Cloud compute">
        {connection.isPending ? (
          <SettingsListSkeleton rows={1} />
        ) : (
          <LoadError
            layout="inline"
            title="Couldn't load cloud compute"
            testId="compute-retry"
            onRetry={() => void connection.refetch()}
          />
        )}
      </SettingsGroup>
    )
  const cn = connection.data
  const status = !cn.available
    ? "Cloud compute isn't enabled on this server yet."
    : cn.connected
      ? "Connected for everyone in this workspace."
      : cn.can_manage
        ? "Connect your Boat account to run cloud tasks for this workspace."
        : "Ask a workspace owner to connect Boat."
  return (
    <div data-testid="compute-connection">
      <SettingsGroup
        title="Cloud compute"
        description="Your workspace pays Boat directly for cloud tasks. Model accounts and API keys are separate."
      >
        <ListRow
          title="boat.dev"
          meta={status}
          stackActions
          actions={
            cn.available && cn.can_manage && !editing ? (
              <>
                <Button
                  type="button"
                  variant={cn.connected ? "ghost" : "outline"}
                  size="sm"
                  data-testid="compute-connect"
                  onClick={() => {
                    setEditing(true)
                    connect.reset()
                  }}
                >
                  {cn.connected ? "Replace key" : "Connect Boat"}
                </Button>
                {cn.connected && (
                  <Button
                    type="button"
                    variant="destructive-ghost"
                    size="sm"
                    data-testid="compute-disconnect"
                    onClick={() => setRemoving(true)}
                  >
                    Disconnect
                  </Button>
                )}
              </>
            ) : undefined
          }
          below={
            <>
              {cn.connected && (
                <details className="text-xs text-muted-foreground">
                  <summary className="cursor-pointer">Connection details</summary>
                  <p className="mt-2 break-all">boat.dev account: {cn.account_id}</p>
                  <p className="mt-1">Runner snapshot: {cn.snapshot ?? "Plain sandbox"}</p>
                </details>
              )}
              {cn.connected && cn.can_manage && (
                <details className="text-sm">
                  <summary className="cursor-pointer text-muted-foreground">Runner setup</summary>
                  <form
                    className="mt-3 max-w-xl space-y-3"
                    data-testid="compute-runner-form"
                    onSubmit={(event) => {
                      event.preventDefault()
                      setup.mutate()
                    }}
                  >
                    <Label htmlFor="boat-snapshot">Boat snapshot</Label>
                    <Input
                      id="boat-snapshot"
                      data-testid="compute-snapshot"
                      value={snapshot ?? cn.snapshot ?? ""}
                      onChange={(event) => {
                        setSnapshot(event.target.value)
                        setup.reset()
                      }}
                      disabled={setup.isPending}
                      placeholder="Leave blank for a plain sandbox"
                    />
                    <p className="text-xs text-muted-foreground">
                      Use your company’s snapshot to include its code and tools. New agents use this
                      setup. Existing agents keep their files. Use only a snapshot this workspace
                      may access.
                    </p>
                    {setup.error && (
                      <p role="alert" className="text-sm text-destructive">
                        {setup.error.message}
                      </p>
                    )}
                    <Button
                      type="submit"
                      size="sm"
                      data-testid="compute-runner-save"
                      loading={setup.isPending}
                      disabled={snapshot === null || setup.isPending}
                    >
                      Save setup
                    </Button>
                  </form>
                </details>
              )}
              {editing && cn.can_manage && (
                <form
                  className="max-w-xl space-y-3"
                  data-testid="compute-form"
                  onSubmit={(e) => {
                    e.preventDefault()
                    if (value.trim() && !connect.isPending) connect.mutate()
                  }}
                >
                  <div className="space-y-2">
                    <Label htmlFor="sandbox-api-key">boat.dev API key</Label>
                    <Input
                      id="sandbox-api-key"
                      data-testid="compute-api-key"
                      type="password"
                      autoComplete="off"
                      value={value}
                      onChange={(e) => setValue(e.target.value)}
                      placeholder="Paste your account API key"
                      disabled={connect.isPending}
                    />
                    <p className="text-xs text-muted-foreground">
                      Create a key in your{" "}
                      <a
                        href="https://boat.dev/dashboard"
                        target="_blank"
                        rel="noreferrer"
                        data-testid="compute-get-key"
                        className="underline"
                      >
                        boat.dev dashboard
                      </a>
                      . We check access and store it encrypted.
                    </p>
                  </div>
                  {connect.error && (
                    <p role="alert" className="text-sm text-destructive">
                      {connect.error.message}
                    </p>
                  )}
                  <div className="flex gap-2">
                    <Button
                      type="submit"
                      data-testid="compute-save"
                      loading={connect.isPending}
                      disabled={!value.trim() || connect.isPending}
                    >
                      {connect.isPending ? "Checking access…" : "Connect"}
                    </Button>
                    <Button
                      type="button"
                      variant="ghost"
                      data-testid="compute-cancel"
                      disabled={connect.isPending}
                      onClick={() => {
                        setValue("")
                        setEditing(false)
                        connect.reset()
                      }}
                    >
                      Cancel
                    </Button>
                  </div>
                </form>
              )}
              {disconnect.error && (
                <p role="alert" className="text-sm text-destructive">
                  {disconnect.error.message}
                </p>
              )}
            </>
          }
        />
      </SettingsGroup>
      <ConfirmDialog
        open={removing}
        onOpenChange={setRemoving}
        title="Disconnect boat.dev?"
        description="Active cloud work stops. Queued tasks wait for a connection. Boat sandboxes are archived."
        confirmLabel="Disconnect"
        contentTestId="compute-disconnect-dialog"
        onConfirm={async () => {
          await disconnect.mutateAsync()
          setRemoving(false)
        }}
      />
    </div>
  )
}
