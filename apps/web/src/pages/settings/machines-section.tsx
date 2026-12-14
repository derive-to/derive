import { useQuery } from "@tanstack/react-query"
import { Link } from "@tanstack/react-router"
import type { Agent } from "@/api"
import { LoadError } from "@/components/shared/load-error"
import { agentsQuery } from "@/lib/queries"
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
  const machines = ownerMachines(agents)
  const onDerive = agents.filter((a) => a.machine === "derive")
  return (
    <div className="flex flex-col gap-4">
      {machines.length + onDerive.length > 0 && (
        <Group testId="machines">
          {machines.map((machine) => (
            <div key={machine.key} data-testid={`machine-${machine.key}`} className={rowClass()}>
              <RowLine
                icon="machine"
                title={machineName(machine, names)}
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
      <p className="text-sm text-muted-foreground">
        To run an agent on your own machine, start a runner there. Its key is shown once, when the
        agent is created or the key is replaced on its Settings tab.
        {machines.some((m) => m.computer) &&
          " To reconnect Ortam, use the command shown with the replacement key. It includes the computer ID."}
      </p>
      <pre
        data-testid="machines-runner-command"
        className="rounded-lg bg-secondary px-3.5 py-3 font-mono text-sm break-all whitespace-pre-wrap text-foreground"
      >
        {runnerCommand("<agent id>", "<agent key>")}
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
