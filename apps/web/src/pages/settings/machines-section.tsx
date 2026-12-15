import { useQuery } from "@tanstack/react-query"
import { Link } from "@tanstack/react-router"
import { type Agent, API_BASE } from "@/api"
import { LoadError } from "@/components/shared/load-error"
import { useAuth } from "@/ctx"
import { agentsQuery, workspaceQuery } from "@/lib/queries"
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
  const host = machines.some((m) => m.ortam_host && m.created_by === me?.id)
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
                <Machine
                  mark={{
                    on: runnerRecent(machine.seenAt),
                    label: machine.seenAt ? `Last seen ${when(machine.seenAt)}` : "Never connected",
                  }}
                />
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
      {host && me && <OrtamSetup account={me.id} />}
      {(runners.length > 0 || !machines.length) && (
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

function OrtamSetup({ account }: { account: string }) {
  const workspace = useQuery(workspaceQuery())
  if (workspace.isError)
    return (
      <LoadError
        title="Couldn’t load Ortam setup."
        testId="machines-ortam-retry"
        onRetry={() => void workspace.refetch()}
      />
    )
  if (!workspace.data) return null
  const { id } = workspace.data
  const server = new URL(API_BASE || window.location.origin, window.location.origin).origin
  const quote = (id: string) =>
    /^[a-zA-Z0-9_-]+$/.test(id) ? id : `'${id.replaceAll("'", "'\\''")}'`
  return (
    <div className="flex flex-col gap-2 text-sm">
      <h3 className="font-medium">Your Ortam host</h3>
      <p className="text-muted-foreground">
        Run these commands on a trusted host for this workspace. Sign in as yourself and prepare
        tools once. Keep the last command running for all your Ortam agents.
      </p>
      <pre
        data-testid="machines-ortam-command"
        className="rounded-lg bg-secondary px-3.5 py-3 font-mono break-all whitespace-pre-wrap text-foreground"
      >
        {`derive login --server ${server}
derive runner prepare --ortam tools
derive runner host --workspace ${quote(id)} --ortam-from tools --account ${quote(account)} --server ${server}`}
      </pre>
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
