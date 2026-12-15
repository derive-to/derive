import { useQuery } from "@tanstack/react-query"
import { Link } from "@tanstack/react-router"
import { useState } from "react"
import { type Agent, API_BASE, api, type OrtamHost, workspaceDisplayName } from "@/api"
import { ConfirmDialog } from "@/components/shared/confirm-dialog"
import { LoadError } from "@/components/shared/load-error"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { useAuth } from "@/ctx"
import { agentsQuery, ortamHostQuery, workspacesQuery } from "@/lib/queries"
import { useApiMutation } from "@/lib/use-api-mutation"
import {
  machineName,
  ownerMachines,
  rosterOf,
  runnerCommand,
  runnerRecent,
  unavailableMachine,
  when,
} from "@/pages/agents/format"
import { Group, Machine, Meta, RowLine, rowClass } from "@/pages/agents/rows"
import { AgentRowsSkeleton } from "@/pages/agents/skeleton"
import { useMemberNames } from "@/pages/agents/use-member-names"
import { SettingsSection } from "./settings-section"

export function MachinesSection() {
  const agents = useQuery({ ...agentsQuery(), staleTime: 0 })
  const names = useMemberNames()
  return (
    <SettingsSection title="Machines">
      <OrtamSetup />
      {agents.isError ? (
        <LoadError
          title="Couldn’t load machines."
          testId="machines-retry"
          onRetry={() => void agents.refetch()}
        />
      ) : agents.isPending ? (
        <AgentRowsSkeleton rows={2} />
      ) : (
        <Machines agents={rosterOf(agents.data)} names={names} />
      )}
    </SettingsSection>
  )
}

function Machines({ agents, names }: { agents: Agent[]; names: Map<string, string> }) {
  const { me } = useAuth()
  const machines = ownerMachines(agents)
  const runners = machines.filter((m) => !m.ortam_host)
  const onDerive = agents.filter((a) => a.machine === "derive")
  return (
    <div className="flex flex-col gap-4">
      {machines.length + onDerive.length > 0 && (
        <Group testId="machines">
          {machines.map((machine) => (
            <div key={machine.key} data-testid={`machine-${machine.key}`} className={rowClass()}>
              <RowLine
                icon="machine"
                title={machineName(machine, names, me?.id)}
                detail={<AgentLinks agents={machine.agents} />}
              />
              <Meta>
                {!machine.ortam_managed && (
                  <Machine
                    mark={{
                      on: runnerRecent(machine.seenAt),
                      label: machine.seenAt
                        ? `Last seen ${when(machine.seenAt)}`
                        : machine.ortam_host
                          ? "Waiting for agent check-in"
                          : "Never connected",
                    }}
                  />
                )}
              </Meta>
            </div>
          ))}
          {onDerive.length > 0 && (
            <div data-testid="machine-derive" className={rowClass()}>
              <RowLine icon="cloud" title="Cloud" detail={<AgentLinks agents={onDerive} />} />
              <Meta>
                <span>Sandbox</span>
              </Meta>
            </div>
          )}
        </Group>
      )}
      {runners.length > 0 && (
        <>
          <p className="text-sm text-muted-foreground">
            To run an agent with its own runner key, use the command shown when you create the agent
            or replace its key on the Settings tab.
            {runners.some((m) => m.computer) &&
              " To reconnect a pinned runner, use the command with its computer ID."}
          </p>
          <pre
            data-testid="machines-runner-command"
            className="rounded-lg bg-secondary px-3.5 py-3 font-mono text-sm break-all whitespace-pre-wrap text-foreground"
          >
            {runnerCommand("<agent id>", "<agent key>")}
          </pre>
        </>
      )}
    </div>
  )
}

function OrtamSetup() {
  const workspaces = useQuery({ ...workspacesQuery(), staleTime: 0 })
  const workspace = workspaces.data?.workspaces.find((w) => w.id === workspaces.data.active)
  const connection = useQuery({
    ...ortamHostQuery(),
    refetchInterval: (query) => (query.state.data?.host ? 10_000 : false),
  })
  if (workspaces.isPending || connection.isPending) return <AgentRowsSkeleton rows={1} />
  if (
    workspaces.isError ||
    !workspace ||
    connection.isError ||
    connection.data.workspace_id !== workspace.id
  )
    return (
      <LoadError
        title="Couldn’t load your Ortam host."
        testId="machines-ortam-retry"
        onRetry={() => {
          void workspaces.refetch()
          void connection.refetch()
        }}
      />
    )
  if (connection.data.managed)
    return (
      <p className="text-sm text-muted-foreground">
        Your Ortam agents in{" "}
        <span data-testid="machines-ortam-workspace">{workspaceDisplayName(workspace)}</span> run on
        a managed host. You don’t need to connect a machine.
      </p>
    )
  const { host } = connection.data
  if (!host && workspace.role !== "editor" && workspace.role !== "owner")
    return (
      <p className="text-sm text-muted-foreground">
        Ask a workspace admin for Creator access to connect an Ortam host.
      </p>
    )
  return (
    <section className="flex flex-col gap-3 text-sm" key={workspace.id}>
      <h3 className="text-base font-medium wrap-anywhere">
        {host ? "Your Ortam host in " : "Connect an Ortam host to "}
        <span data-testid="machines-ortam-workspace">{workspaceDisplayName(workspace)}</span>
      </h3>
      {host ? (
        <ConnectedHost key={host.id} host={host} />
      ) : (
        <ConnectHost workspaceId={workspace.id} />
      )}
    </section>
  )
}

function ConnectHost({ workspaceId }: { workspaceId: string }) {
  const [input, setInput] = useState("")
  const code = input.replace(/[\s-]/g, "").toUpperCase()
  const valid = /^[A-F0-9]{12}$/.test(code)
  const connect = useApiMutation({
    mutationFn: () => api.connectOrtamHost(workspaceId, code),
    invalidate: [ortamHostQuery().queryKey, workspacesQuery().queryKey],
    errorToast: false,
  })
  const server = new URL(API_BASE || window.location.origin, window.location.origin).origin
  return (
    <>
      <p className="text-muted-foreground">
        Run this on a Linux machine you trust. It can run all your Ortam agents in this workspace
        and access their tasks and secrets.
      </p>
      <pre
        data-testid="machines-ortam-command"
        className="rounded-lg bg-secondary px-3.5 py-3 font-mono break-all whitespace-pre-wrap text-foreground"
      >
        {server === "https://derive.to" ? "derive connect" : `derive connect --server ${server}`}
      </pre>
      <form
        className="flex flex-col gap-2"
        onSubmit={(event) => {
          event.preventDefault()
          if (valid && !connect.isPending) connect.mutate()
        }}
      >
        <label htmlFor="ortam-code">Connection code</label>
        <div className="flex items-center gap-2">
          <Input
            id="ortam-code"
            data-testid="machines-ortam-code"
            className="max-w-52 font-mono"
            autoComplete="off"
            spellCheck={false}
            placeholder="ABCD-EF12-3456"
            value={input}
            disabled={connect.isPending}
            onChange={(e) => {
              setInput(e.target.value)
              if (connect.error) connect.reset()
            }}
          />
          <Button
            type="submit"
            data-testid="machines-ortam-connect"
            disabled={!valid}
            loading={connect.isPending}
          >
            Connect
          </Button>
        </div>
        <p className="text-muted-foreground">
          Only enter a code from your own terminal. Never use a code someone sent you.
        </p>
        {connect.error && (
          <p role="alert" className="text-destructive">
            {connect.error.message}
          </p>
        )}
      </form>
    </>
  )
}

function ConnectedHost({ host }: { host: OrtamHost }) {
  const [confirming, setConfirming] = useState(false)
  const disconnect = useApiMutation({
    mutationFn: () => api.disconnectOrtamHost(host.id),
    invalidate: [ortamHostQuery().queryKey],
  })
  return (
    <div
      data-testid="machines-ortam-host"
      className="flex flex-wrap items-center justify-between gap-3"
    >
      <div className="flex min-w-0 flex-col gap-1">
        <span className="font-medium wrap-anywhere">{host.name}</span>
        <Machine
          mark={{
            on: runnerRecent(host.seen_at),
            label: host.seen_at ? `Last seen ${when(host.seen_at)}` : "Waiting for first check-in",
          }}
        />
      </div>
      <Button
        variant="outline"
        size="sm"
        data-testid="machines-ortam-disconnect"
        loading={disconnect.isPending}
        onClick={() => setConfirming(true)}
      >
        Disconnect
      </Button>
      <ConfirmDialog
        open={confirming}
        onOpenChange={setConfirming}
        title={`Disconnect ${host.name}?`}
        description="This machine will lose access. Your Ortam agents will wait for a host to pick up new tasks."
        confirmLabel="Disconnect"
        confirmTestId="machines-ortam-confirm"
        onConfirm={() => disconnect.mutate()}
      />
    </div>
  )
}

function AgentLinks({ agents }: { agents: Agent[] }) {
  return (
    <>
      {agents.map((a, i) => (
        <span key={a.id}>
          {i > 0 && ", "}
          <Link
            to="/agents/$id"
            params={{ id: a.id }}
            search={{}}
            data-testid={`machine-agent-${a.id}`}
            className="hover:text-foreground"
          >
            {a.name}
            {unavailableMachine(a) ? " (unavailable)" : ""}
          </Link>
        </span>
      ))}
    </>
  )
}
