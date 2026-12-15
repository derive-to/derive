import { useQuery } from "@tanstack/react-query"
import { getRouteApi, Link, useNavigate } from "@tanstack/react-router"
import { useRef, useState } from "react"
import { type Agent, type Artifact, api } from "@/api"
import { PageHeader } from "@/components/shared/page-header"
import { PageShell } from "@/components/shared/page-shell"
import { SecretReveal } from "@/components/shared/secret-reveal"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Textarea } from "@/components/ui/textarea"
import {
  accountsQuery,
  agentConnectionsQuery,
  agentRuntimeQuery,
  agentsQuery,
  artifactQuery,
  ortamHostQuery,
  pageAsksQuery,
  workspaceQuery,
} from "@/lib/queries"
import { skillBundleBytes } from "@/lib/skill-source"
import { useApiMutation } from "@/lib/use-api-mutation"
import { useDocumentTitle } from "@/lib/use-document-title"
import { AskPanel } from "@/pages/artifact/ask-panel"
import { AccountDialog, accountLabel, accountStatus } from "../settings/accounts-section"
import { accountUsable, modelChoices, runnerCommand, runnerRecent } from "./format"
import { Segmented } from "./rows"

const EXAMPLES = [
  {
    name: "Coding",
    brief:
      "Work in the task's repository like a careful engineer. Make the change, run the relevant tests, and open a pull request that says what changed and how you checked it.",
    daily: false,
    coding: true,
  },
  {
    name: "Daily cloud health",
    brief:
      "Check our public health endpoints live. Show the status and response time. Save a short report with the check time and source URLs.",
    daily: true,
  },
  {
    name: "Keep docs current",
    brief:
      "Compare the docs with recent code changes. Fix stale examples and open a pull request with a short explanation.",
    daily: false,
  },
  {
    name: "Check a release",
    brief:
      "Open the app and check its main flows. Save screenshots and report any failure with clear steps to repeat it.",
    daily: false,
  },
]
const skillFor = (name: string, brief: string) =>
  `---\nname: ${
    name
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 64)
      .replace(/-+$/, "") || "agent"
  }\ndescription: ${JSON.stringify((brief.trim().split("\n")[0] ?? "").slice(0, 1024))}\n---\n\n# ${name.trim()}\n\n${brief.trim()}\n\nUse live sources. Include results and source URLs in your final answer. The task keeps that answer inline. Create an artifact only when it is useful to inspect, keep, or share.\nSave evidence and state what you could not verify.\nUse only the connections and secrets assigned to this agent.\nAsk before you send a message or make an irreversible change.\n`

/** The skill is a versioned page. AI authoring uses the existing Chat panel. */
export function NewAgent() {
  useDocumentTitle("New agent")
  const navigate = useNavigate()
  const runtime = useQuery(agentRuntimeQuery())
  const workspace = useQuery(workspaceQuery())
  const accounts = useQuery(accountsQuery())
  const connections = useQuery(agentConnectionsQuery())
  const agents = useQuery(agentsQuery())
  const [customName, setName] = useState<string | null>(null)
  const search = getRouteApi("/agents/new").useSearch()
  const [brief, setBrief] = useState(search.brief ?? "")
  const title =
    brief
      .trim()
      .split(/\n/)[0]
      ?.replace(/https?:\/\//g, "")
      .split(/[.!?](?:\s|$)/)[0]
      ?.split(/\s+/)
      .slice(0, 7)
      .join(" ")
      .slice(0, 80) || "New agent"
  const usedNames = new Set((agents.data ?? []).map((a) => a.name.toLowerCase()))
  let suggestedName = title
  for (let suffix = 2; usedNames.has(suggestedName.toLowerCase()); suffix++)
    suggestedName = `${title} ${suffix}`
  const name = customName ?? suggestedName
  const [daily, setDaily] = useState(false)
  const [coding, setCoding] = useState(false)
  const [time, setTime] = useState("09:00")
  const [target, setTarget] = useState<Agent["machine"] | "ortam">("owner")
  const cloud = target === "derive"
  const ortam = target === "ortam"
  const host = useQuery({ ...ortamHostQuery(), enabled: ortam, refetchOnWindowFocus: true })
  const changedWorkspace =
    host.data && workspace.data && host.data.workspace_id !== workspace.data.id
  const connected = host.data?.host
  const online = connected && runnerRecent(connected.seen_at)
  const requiresAccount = cloud || ortam
  const [account, setAccount] = useState("")
  const [runner, setRunner] = useState<string | null>(null)
  const [connectingPlan, setConnectingPlan] = useState(false)
  const [model, setModel] = useState("")
  const [sources, setSources] = useState<string[]>([])
  const [chat, setChat] = useState(false)
  const [start, setStart] = useState(true)
  const skill = useRef<Artifact | null>(null)
  const created = useRef<Agent | null>(null)
  const [savedSkill, setSavedSkill] = useState<string | null>(null)
  const latestSkill = useQuery({ ...artifactQuery(savedSkill ?? ""), enabled: !!savedSkill })
  const skillChats = useQuery({
    ...pageAsksQuery(savedSkill ?? ""),
    enabled: !!savedSkill,
    refetchIntervalInBackground: true,
    refetchInterval: (query) =>
      query.state.data?.some((job) => ["queued", "running"].includes(job.status)) ? 2000 : false,
  })
  const writing =
    skillChats.data?.some((job) => ["queued", "running", "needs_you"].includes(job.status)) ?? false
  const firstTaskKey = useRef(crypto.randomUUID())
  const readyAccounts = (accounts.data ?? []).filter(accountUsable)
  const selected = account || readyAccounts[0]?.id || (requiresAccount ? "" : "codex")
  const chosen = readyAccounts.find((a) => a.id === selected)
  const provider = (chosen?.provider ?? selected) === "codex" ? "codex" : "claude-code"
  const duplicate =
    !created.current && agents.data?.some((a) => a.name.toLowerCase() === name.trim().toLowerCase())
  const ready =
    !changedWorkspace &&
    (!ortam || (!host.isPending && !!workspace.data)) &&
    (!cloud || runtime.data?.enabled) &&
    !agents.isPending &&
    !accounts.isPending &&
    (!!chosen || (!requiresAccount && (selected === "codex" || selected === "claude"))) &&
    name.trim() &&
    brief.trim() &&
    !duplicate &&
    !writing &&
    !connectingPlan

  function chooseTarget(next: string) {
    if (next !== "owner" && next !== "ortam" && next !== "derive") return
    setTarget(next)
    if (!chosen) {
      setAccount("")
      setModel("")
    }
  }

  const saveSkill = async () => {
    if (!skill.current) {
      const bundle = await skillBundleBytes(skillFor(name, brief))
      skill.current = await api.publish(
        new File([new Uint8Array(bundle)], "skill.zip", { type: "application/zip" }),
        {
          title: `${name.trim()} skill`,
          workspace_access: "member",
          link_role: "none",
          listed: "none",
        },
      )
      setSavedSkill(skill.current.short_id)
    }
    return skill.current
  }
  const draft = useApiMutation({
    mutationFn: async () => {
      const page = await saveSkill()
      await api.askAgent(
        "derive",
        `Help me write this skill. Keep it short and clear. The agent should do this: ${brief.trim()}. Update the skill on this page. Keep simple results in the final answer. Create an artifact only when it is useful to inspect, keep, or share. Use sensible defaults. Ask only when missing details block the work.`,
        { kind: "artifact", id: page.short_id },
      )
      setChat(true)
    },
    invalidate: [["jobs"]],
  })
  const create = useApiMutation({
    mutationFn: async () => {
      if (requiresAccount && !chosen) throw new Error("Connect a model account first")
      const [hour, minute] = time.split(":").map(Number)
      const schedule = daily
        ? {
            cron: `${minute} ${hour} * * *`,
            tz: Intl.DateTimeFormat().resolvedOptions().timeZone,
            instruction: brief.trim(),
          }
        : null
      if (!created.current) {
        const page = await saveSkill()
        const input = {
          name: name.trim(),
          description: brief.trim().slice(0, 280),
          instructions_short_id: page.short_id,
          machine: cloud ? "derive" : "owner",
          ...(ortam ? { ortam_host: true } : {}),
          provider,
          account_id: chosen?.id ?? null,
          model: model.trim() || null,
          connection_ids: sources,
          ...(coding && cloud
            ? { sandbox: { fresh: true }, max_run_ms: 3_600_000, max_concurrency: 10 }
            : { max_run_ms: 600_000, max_concurrency: 1 }),
          ...(schedule ? { schedule } : {}),
        } satisfies Parameters<typeof api.createAgent>[0]
        try {
          const { token, runner_command, ...agent } = await api.createAgent(input)
          created.current = agent
          if (!ortam && !agent.ortam_host && runner_command && token)
            setRunner(runnerCommand(agent.id, token))
        } catch (error) {
          // Recover a lost response only for this form's unique skill page.
          const found = (await api.listAgents()).agents.find(
            (a) => a.name === input.name && a.instructions_short_id === page.short_id,
          )
          if (!found) throw error
          created.current = found
        }
      }
      if (ortam && !created.current.ortam_host)
        throw new Error("This server did not register the agent for an Ortam host.")
      // Creation can persist before its schedule response fails. Read before repair,
      // including on retry, so a lost trigger response cannot add another schedule.
      if (schedule) {
        const detail = await api.getAgent(created.current.id)
        if (
          !detail.triggers.some(
            (t) =>
              t.cron === schedule.cron &&
              t.tz === schedule.tz &&
              t.instruction === schedule.instruction,
          )
        )
          await api.addTrigger(created.current.id, schedule)
      }
      if (start) {
        await api.askAgent(created.current.id, brief.trim(), undefined, {
          dedupe_key: firstTaskKey.current,
        })
      }
      return created.current.id
    },
    invalidate: [["agents"], ["jobs"]],
    onSuccess: (id) => {
      if (created.current?.machine !== "owner" || created.current.ortam_host) openAgent(id)
    },
  })
  function openAgent(id: string) {
    void navigate({ to: "/agents/$id", params: { id }, search: {} })
  }

  if (created.current && !create.isPending) {
    const agent = created.current
    return (
      <PageShell width="wide" className="flex flex-col gap-7">
        <PageHeader title={agent.name} />
        <div className="flex max-w-2xl flex-col gap-4">
          {create.error && (
            <p role="alert">Agent created. Check its schedule and first task on the agent page.</p>
          )}
          {runner ? (
            <SecretReveal
              title="Run this command on your machine. The private key is shown once. For a token file, save only the value after DERIVE_TOKEN=, up to the first space."
              secret={runner}
              copySuccess="Runner command copied"
              copyTestId="new-agent-runner-copy"
              doneTestId="new-agent-runner-done"
              secretTestId="new-agent-runner-command"
              onDone={() => openAgent(agent.id)}
            />
          ) : (
            <>
              {agent.machine === "owner" && !agent.ortam_host && !ortam && (
                <p>
                  Agent created. A workspace owner can replace the missing runner key in agent
                  settings.
                </p>
              )}
              <Button data-testid="new-agent-open" onClick={() => openAgent(agent.id)}>
                Open agent
              </Button>
            </>
          )}
        </div>
      </PageShell>
    )
  }

  return (
    <PageShell width="wide" className="flex flex-col gap-7">
      <PageHeader title="Let’s make an agent" />
      <div className={chat ? "grid gap-10 lg:grid-cols-[minmax(0,1fr)_24rem]" : "max-w-2xl"}>
        <form
          className="flex flex-col gap-6"
          onSubmit={(e) => {
            e.preventDefault()
            if (ready && !create.isPending) create.mutate()
          }}
        >
          <p className="text-base text-muted-foreground">
            Tell it what you need. We’ll save the skill so you can run it again.
          </p>
          <div className="flex flex-wrap gap-2">
            {EXAMPLES.map((example) => (
              <Button
                key={example.name}
                type="button"
                variant="outline"
                size="sm"
                data-testid={`new-agent-example-${example.name.toLowerCase().replaceAll(" ", "-")}`}
                disabled={!!savedSkill || create.isPending}
                onClick={() => {
                  setName(example.name)
                  setBrief(example.brief)
                  setDaily(example.daily)
                  setCoding(!!example.coding)
                  if (example.coding) setStart(false)
                }}
              >
                {example.name}
              </Button>
            ))}
          </div>
          <label className="flex flex-col gap-2 text-sm">
            What should it do?
            <Textarea
              data-testid="new-agent-brief"
              value={brief}
              required
              maxLength={20_000}
              disabled={!!savedSkill || create.isPending}
              onChange={(e) => setBrief(e.target.value)}
              placeholder="Tell it what a good result looks like…"
              className="min-h-32 text-base"
            />
          </label>
          <label className="flex flex-col gap-2 text-sm">
            Agent name
            <Input
              data-testid="new-agent-name"
              value={name}
              maxLength={160}
              disabled={!!savedSkill || create.isPending}
              onChange={(e) => setName(e.target.value)}
              placeholder="Daily cloud health"
            />
          </label>
          <div className="flex flex-wrap items-center gap-3 text-sm">
            <Button
              type="button"
              variant="outline"
              size="sm"
              data-testid="new-agent-draft"
              disabled={
                !workspace.data?.assistant || !name.trim() || !brief.trim() || create.isPending
              }
              loading={draft.isPending}
              onClick={() => (savedSkill ? setChat(true) : draft.mutate())}
            >
              {savedSkill ? "Keep writing with AI" : "Write the skill with AI"}
            </Button>
            {savedSkill ? (
              <Link
                to="/artifacts/$ref"
                params={{ ref: savedSkill }}
                data-testid="new-agent-skill-link"
                className="text-foreground underline-offset-4 hover:underline"
              >
                Open skill
              </Link>
            ) : (
              <span className="text-muted-foreground">
                {workspace.data?.assistant
                  ? "You can edit its skill anytime."
                  : "AI drafting requires workspace Chat."}
              </span>
            )}
          </div>
          <div className="flex flex-col gap-2 text-sm">
            <span>Machine</span>
            <Segmented
              testId="new-agent-machine"
              value={target}
              disabled={create.isPending}
              onChange={chooseTarget}
              options={[
                { value: "owner", label: "Your machine" },
                { value: "ortam", label: "Ortam" },
                { value: "derive", label: "boat.dev", disabled: !runtime.data?.enabled },
              ]}
            />
            {changedWorkspace ? (
              <p role="alert">Your workspace changed. Reload before creating an agent.</p>
            ) : ortam && workspace.isError && !workspace.data ? (
              <p role="alert">Couldn’t load your workspace. Reload before creating an agent.</p>
            ) : ortam && host.isSuccess && host.data.managed ? (
              <p data-testid="new-agent-host" className="text-muted-foreground">
                Tasks run on managed Ortam. No host setup needed.
              </p>
            ) : ortam ? (
              <p data-testid="new-agent-host" className="text-muted-foreground wrap-anywhere">
                {host.isPending
                  ? "Checking your Ortam host…"
                  : host.isError
                    ? "Couldn’t check your Ortam host."
                    : connected
                      ? online
                        ? `${connected.name} checked in recently. Tasks wait until the agent’s computer is ready.`
                        : `Tasks will wait for ${connected.name} to check in.`
                      : "Create the agent now. Tasks will wait until you connect a host."}{" "}
                <Link
                  to="/settings/$section"
                  params={{ section: "machines" }}
                  target="_blank"
                  rel="noopener"
                  data-testid="new-agent-host-settings"
                  className="underline"
                >
                  {connected || host.isPending || host.isError
                    ? "Manage host"
                    : "Connect an Ortam host"}
                </Link>
              </p>
            ) : cloud ? (
              <p className="text-muted-foreground">
                Boat manages the sandbox. Choose this for interactive sessions with{" "}
                <code>derive code</code>.
              </p>
            ) : (
              <p className="text-muted-foreground">
                After creating the agent, run its command on your computer to pick up tasks.
              </p>
            )}
            {target === "owner" && runtime.data && !runtime.data.enabled && (
              <p className="text-sm text-muted-foreground">
                <Link
                  to="/settings/$section"
                  params={{ section: "sources" }}
                  data-testid="new-agent-connect-compute"
                  className="underline"
                >
                  Connect boat.dev
                </Link>
              </p>
            )}
          </div>
          <div className="grid gap-4 sm:grid-cols-2">
            <label className="flex min-w-0 flex-col gap-2 text-sm">
              Model account
              <select
                data-testid="new-agent-account"
                value={selected}
                onChange={(e) => {
                  setAccount(e.target.value)
                  setModel("")
                }}
                disabled={create.isPending || accounts.isPending}
                className="h-9 rounded-md border border-input bg-background px-3 text-sm"
              >
                {requiresAccount && !readyAccounts.length && (
                  <option value="">Connect an account</option>
                )}
                {readyAccounts.map((a) => (
                  <option key={a.id} value={a.id}>
                    {accountLabel(a)}
                  </option>
                ))}
                {!requiresAccount && (
                  <>
                    <option value="codex">Codex · Default</option>
                    <option value="claude">Claude · Default</option>
                  </>
                )}
              </select>
            </label>
            <label className="flex flex-col gap-2 text-sm">
              Run
              <select
                data-testid="new-agent-cadence"
                value={daily ? "daily" : "asked"}
                disabled={create.isPending}
                onChange={(e) => setDaily(e.target.value === "daily")}
                className="h-9 rounded-md border border-input bg-background px-3 text-sm"
              >
                <option value="asked">When I ask</option>
                <option value="daily">Every day</option>
              </select>
            </label>
          </div>
          <div className="flex flex-col items-start gap-2 text-sm text-muted-foreground">
            {chosen && accountStatus(chosen)}
            {!chosen &&
              !requiresAccount &&
              "Uses your account, then a shared one, then the login on your machine."}
            <Button
              type="button"
              variant="outline"
              size="sm"
              data-testid={
                readyAccounts.length ? "new-agent-another-plan" : "new-agent-connect-plan"
              }
              onClick={() => setConnectingPlan(true)}
            >
              {readyAccounts.length ? "Connect another account" : "Connect a plan or API key"}
            </Button>
          </div>
          {daily && (
            <label className="flex flex-col gap-2 text-sm">
              Time · {Intl.DateTimeFormat().resolvedOptions().timeZone}
              <Input
                data-testid="new-agent-time"
                type="time"
                value={time}
                required
                onChange={(e) => setTime(e.target.value)}
                className="max-w-40"
              />
            </label>
          )}
          <details className="text-sm" data-testid="new-agent-options">
            <summary className="cursor-pointer text-muted-foreground">Model and access</summary>
            <div className="mt-4 flex flex-col gap-4">
              <label className="flex flex-col gap-2">
                Model
                <select
                  data-testid="new-agent-model"
                  value={model}
                  onChange={(e) => setModel(e.target.value)}
                  className="h-9 rounded-md border border-input bg-background px-3 text-sm"
                >
                  <option value="">Use the account’s default</option>
                  {modelChoices(provider).map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.label}
                    </option>
                  ))}
                </select>
              </label>
              <p className="text-muted-foreground">
                Connections give it access. The skill tells it how to use that access.
              </p>
              {(connections.data ?? [])
                .filter(
                  (c) => c.status === "active" && c.toolkit !== "secret" && c.kind !== "runtime",
                )
                .map((c) => (
                  <label key={c.id} className="flex items-center gap-2">
                    <input
                      type="checkbox"
                      data-testid={`new-agent-source-${c.id}`}
                      checked={sources.includes(c.id)}
                      onChange={(e) =>
                        setSources(
                          e.target.checked
                            ? [...sources, c.id]
                            : sources.filter((id) => id !== c.id),
                        )
                      }
                    />
                    {c.toolkit}
                  </label>
                ))}
              <Link
                to="/settings/$section"
                params={{ section: "sources" }}
                data-testid="new-agent-connect-source"
                className="underline-offset-4 hover:underline"
              >
                Connect a source
              </Link>
            </div>
          </details>
          <label className="flex items-center gap-2 text-sm">
            <input
              type="checkbox"
              data-testid="new-agent-start-now"
              checked={start}
              onChange={(e) => setStart(e.target.checked)}
            />
            {cloud ? "Run the first task now" : "Queue the first task"}
          </label>
          {(runtime.isError || accounts.isError || connections.isError) && (
            <p role="alert" className="text-sm text-destructive">
              Couldn’t load setup. Refresh to try again.
            </p>
          )}
          {accounts.data?.some((a) => !accountUsable(a)) && (
            <p className="text-sm text-muted-foreground">
              A model account needs attention.{" "}
              <Link
                to="/settings/$section"
                params={{ section: "accounts" }}
                data-testid="new-agent-connect-account"
                className="underline"
              >
                Manage accounts
              </Link>
            </p>
          )}
          {duplicate && (
            <p role="alert" className="text-sm text-warning">
              An agent has this name. Give this one a new name.
            </p>
          )}
          {writing && (
            <p role="status" className="text-sm text-muted-foreground">
              Finish writing the skill in Chat, then let’s go.
            </p>
          )}
          <div className="flex items-center gap-4">
            <Button
              type="submit"
              data-testid="new-agent-go"
              disabled={!ready || draft.isPending}
              loading={create.isPending}
            >
              {cloud && start ? "Let’s go" : "Create agent"}
            </Button>
            {ortam && (
              <span className="text-sm text-muted-foreground">
                You, workspace owners and people you invite can run tasks.
              </span>
            )}
          </div>
        </form>
        {connectingPlan && (
          <AccountDialog
            onDone={(id) => {
              setConnectingPlan(false)
              if (id) {
                setAccount(id)
                setModel("")
              }
            }}
          />
        )}
        {chat && savedSkill && (
          <aside className="min-h-96 rounded-xl border border-border" aria-label="Write your skill">
            <AskPanel
              shortId={savedSkill}
              currentVersion={latestSkill.data?.current_version ?? 1}
              onGoToVersion={() =>
                void navigate({ to: "/artifacts/$ref", params: { ref: savedSkill } })
              }
              onClose={() => setChat(false)}
            />
          </aside>
        )}
      </div>
    </PageShell>
  )
}
