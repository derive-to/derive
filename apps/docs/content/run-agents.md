An agent is a named worker in a Derive workspace. It has standing instructions (a page), the
sources it may use, a model account, and a machine to run on. Every piece of work it does is a
**job**: one ask, one scheduled run, or one run of a workflow. A job has a transcript, ends
`succeeded`, `failed`, `cancelled`, or `lost`, or stops at `needs_you` when it needs a person.

This page covers making an agent, running it, giving it work, and following that work.

## Make an agent

The quickest start is **Agents → New agent** in Derive.

1. Describe its work. Derive suggests a name you can edit.
2. Choose [where the agent runs](#choose-a-machine). For a persistent computer on your server, select **Ortam**.
3. Pick a model account or use the login on your machine. Choose when to run.
4. Select **Create agent**. For Ortam, follow **Settings → Machines** once per host. For a local runner, save the command and start it on your computer. Derive shows its key once.

Use **Write the skill with AI** to draft the instructions. Edit the skill anytime.
The skill describes the work. Connections and secrets control its access.

A coding agent connected over MCP can also create and update agents.
If yours is not connected, follow [Connect your coding agent](/agents/connect/) first.

You can also ask for it in your own words. A create call looks like this:

```text
agents({ action: "create", name: "Weekly churn digest", instructions: "<short_id>",
         machine: "owner",
         schedule: { cron: "0 9 * * 1", tz: "America/New_York",
                     instruction: "Write this week's digest." } })
```

The reply carries the agent's key once. For an agent on your own machine it also carries
`runner_command`, the one line that starts it. When a step needs a person in a browser, the
reply lists it under `needs_browser` with a link. Today that is one case: an agent on a Derive
machine with no model account yet, which needs one connected under Settings, Accounts.

Making an agent needs a seat that can publish. The agent's role defaults to `editor`, so its
jobs can publish their reports; pass `role: "commenter"` for one that should only comment. Its
role can never be higher than your own seat.

Everything else can change later, with `agents({ action: "update" })` or on the agent's
**Settings** tab in Derive: its instructions page, schedule, model account, sources, who may ask
it, whether it publishes directly or asks for review first, and whether it is paused. Deleting
an agent cancels its open jobs and removes its schedules. Its pages and reports stay.

## Choose a machine

| Machine | Where work runs | What you need |
|---|---|---|
| **Your machine** | On the computer where you start the agent’s runner | A saved model account or a local Codex or Claude Code login |
| **[Ortam](#run-an-owner-agent-on-ortam)** | In a persistent computer on your Linux server | A connected host and a saved model account |
| **boat.dev** | In a managed cloud sandbox | A workspace Boat connection and a saved model account |

Choose **Ortam** to give the agent its own persistent computer. You can create the agent before connecting a host. A recent check-in means the host is online. Tasks wait until the computer is ready.

Use `derive run` to send a task to any of the three. For interactive sessions with `derive code`, `derive attach` and `derive forward`, choose **boat.dev**. To join an Ortam computer, run the command in the agent’s **Settings** on the host.

## Connect company compute

A workspace owner can choose **Connect Boat** in **Settings → Connections**.
Derive verifies and encrypts the boat.dev API key. Tasks never receive it.
Boat bills the connected account. Disconnecting stops work and archives its sandboxes.

You can add a model account in **Settings → Accounts** without connecting Boat.
Reconnect it there to keep existing agent assignments.

The first sandbox can take a few minutes. Tasks show **Getting ready** during setup.
The first task uses the running sandbox directly, without an extra stop and resume.
Boat receives each task's environment through a private file. The runner removes it before
starting the task. Credentials do not appear in Boat command history.
After a task finishes, Derive stops compute and collects its receipt.
A missing model charge stays **Unknown**. API estimates do not price a subscription plan.

## Repeat a task

Open a completed task and select **Run again** to start the same work.
Select **Run every day**, choose a time, then select **Save schedule**.
Derive uses your browser time zone. Manage the schedule on the agent’s **Settings** tab.

The **Usage** tab shows **API estimate / success**. It includes failed tasks and retries.
If any settled task lacks a complete estimate, cost per success stays **Unknown**.
This measure helps compare AI use. It does not show the charge for a subscription plan.

## Give it secrets

A job reads secrets, such as a database URL or an API key, as environment variables. Save the
value once, then bind it to a variable name on the agent:

```bash
derive secrets put INTEGRITY_DB_URL --agent ag_... < db-url.txt
```

The value comes from stdin, or from a prompt that does not echo when you run it in a terminal,
so it never lands in a chat, a transcript or shell history. If you already saved that exact
value, Derive hands back the existing secret instead of storing a copy; pass `--new` to store
another anyway. `--agent` binds it under the secret's name, or under `--as VAR` when the name
is not a valid variable name; the agent's other variables are left alone. `--shared` saves it
for the whole workspace (managers only). `derive secrets list` shows what is saved, never the
values.

From a coding session connected over MCP, ask it to save the secret: it calls
`stage({ target: "secret", name: "INTEGRITY_DB_URL", agent: "ag_..." })` and sends the file
with `curl --data-binary @file` to the link it gets back. The value goes from the file to
Derive without passing through the model. The link lasts ten minutes and can only save your
own secret and set that one variable.

You can also do it on the agent's **Settings** tab (Environment) after saving the value under
Settings, Sources, Secrets.

## Run the runner

For an `owner` agent, the agent's page and the `agents` tool give you the command to start it:

```bash
DERIVE_TOKEN=dk_agt_... npx -y @derive-to/cli runner serve --agent ag_... --server https://derive.to
```

The runner polls Derive for the agent's jobs, does each one in `--cwd` (default: the current
directory) with the agent's instructions and model, and reports the result. It keeps a
long job's claim alive while it works. If it loses the claim, Derive rejects its answer. Check for changes the job already made before you retry.

| Command | What it does |
|---|---|
| `derive runner serve --agent <id>` | Work the agent's jobs until you stop it |
| `derive runner once --agent <id>` | Take one pull of the agent's jobs (as many as its concurrency allows, one by default), work them, then exit (for cron or CI) |
| `derive runner run <dkjob_ token>` | Run the one job a Derive machine was handed, then exit. Derive machines use this; you do not need it. |

The key is read from `--token`, `DERIVE_TOKEN`, or a file with `--token-file <path>` (or
`DERIVE_TOKEN_FILE`). A file keeps the key out of your shell history and the process list. The
runner never passes the key on to the model.

`serve` and `once` take these flags:

| Flag | What it sets |
|---|---|
| `--agent <id>` | The agent to work (or `DERIVE_AGENT`) |
| `--token <key>`, `--token-file <path>` | The agent's key (or `DERIVE_TOKEN`, `DERIVE_TOKEN_FILE`) |
| `--server <url>` | The Derive instance (or `DERIVE_SERVER`; default `https://derive.to`) |
| `--cwd <dir>` | Where jobs run (or `RUNNER_CWD`; default the current directory) |
| `--model <id>`, `--provider claude-code\|codex` | Override the agent's own model and provider |
| `--poll <ms>` | How often to ask for work (default 5000) |
| `--timeout <ms>` | The most one job may take (default 600000) |
| `--claude-bin <path>`, `--agent-bin <path>` | The coding agent binary to run |
| `--no-local-login` | Never use this machine's own login (or `RUNNER_LOCAL_LOGIN=0`) |
| `--mock` | Check the wiring without calling a model |

The key belongs to the agent. Its creator or a workspace owner can replace it on the agent's
Settings tab; the old key stops working at once, and you get a new runner command to start it
again.

### Model accounts and your own login

A job runs on a model account. Accounts live under **Settings, Accounts**: your own Claude or
Codex account (an API key, an OAuth token, or a pasted login file), or a shared one for the
workspace. An agent can be assigned one account. When it has none, a job on an owner machine
uses its creator's own account, then the workspace's shared one.

When no account is stored at all, a local runner uses whatever Claude Code or
Codex login that computer already has, or a key in its environment. So a runner on your own
laptop works with the login you already use. Pass `--no-local-login`, or set
`RUNNER_LOCAL_LOGIN=0`, to require a stored account instead.

A stored account that cannot be read never falls back to the machine's own login. Derive may
try the next stored account in line (the creator's or asker's own, then the shared one), and
if none can be read, the job fails with an error.

### Who may ask, and whose account it spends

**Share** on the agent's page says who may ask it, the same way you share a page or a
collection. `Workspace` lets every member ask. `Invited` lets its creator, the workspace owners
and the people it is shared with ask. Share it with someone as an editor and they can ask it for
work; as an owner they can also change its settings and who it is shared with. Only members of
the workspace can be added.

On boat.dev, each job normally runs on the asker's own model account (or the shared
one), and only on secrets that are the asker's or the workspace's. A teammate without an
account cannot use your agent, and your personal secrets stay yours.

**Runs on**, on the Settings tab, changes that. Set it to your account and every job, whoever asks, runs on your
model account and the personal secrets you bound to the agent, and bills you. Askers never see
the secret values, but the agent's commands can use them, so lend only to people you would
trust with what those secrets reach. Only the creator can turn lending on. While it is on, a
workspace owner can still pause the agent or turn lending off, and nothing else changes except
by the creator.

### Run an owner agent on Ortam

Each Ortam agent gets its own persistent Linux computer. Choose **Ortam** in **New agent**. If Derive says the host is managed, choose a saved model account and you're ready. Otherwise, connect your own server once per workspace.

Use a trusted Linux server with [Ortam](https://github.com/mertozgun/nano-ortam/releases) 0.21 or later, a Debian base image, Derive CLI 0.11 or later and systemd user services. Run this as the user who runs Ortam.

```bash
derive connect
```

Open **Settings → Machines** in the workspace you want. Enter the code from your terminal and click **Connect**. The code expires after ten minutes. Only approve a server you control. It can run your agents and access their work.

The CLI prepares a clean computer with Git, Node, Derive, Claude Code and Codex. It starts a background service called `derive-ortam.service` and enables it to run after logout. You can pair the server before creating any agents. For self-hosted Derive, use `derive connect --server https://derive.example.com` with an address both the host and its guests can reach.

In **New agent**, select **Ortam** and choose a saved model account. The host gives it a stopped copy with internet access and 4 GiB of RAM. Its first task starts it. Later tasks wake the same computer when needed. By default, you, workspace owners and people you invite can ask it to work.

Ask one agent to write `hello.txt` without selecting a repository. In its **Settings**, copy the computer's full `NAME@ID`. From the host, run

```bash
ortam up NAME@ID
ortam read NAME@ID work/hello.txt
ortam exec NAME@ID
```

Closing your shell leaves the computer running. To release memory, pause the agent, wait for work to finish, run `ortam suspend NAME@ID`, then resume the agent in Derive. Nothing suspends it automatically.

**Disconnecting.** In **Settings → Machines**, choose **Disconnect** to stop new work. This leaves existing computers intact. A task already running may finish. To reconnect, run `derive connect` on a host with access to the same Ortam storage and approve it in the same workspace.

The connector calls the Ortam API locally. You don’t need an HTTP listener or an API token.

Finish any pending agent setup with CLI 0.9 before upgrading. The new host cannot recover a copy made without a request key.

**If host installation stops**, run `derive connect` again. If it reports a tools computer without a confirmed ID, use `ortam inspect NAME --live`. Only if you can verify it was the unfinished installation, stop and delete that exact `NAME@ID`, then rerun setup.

**If agent enrollment stops**, let the host retry. If necessary, restart it with `systemctl --user restart derive-ortam.service`. Keep the original host configuration and storage. Ortam can recover the copy ID even if the tools computer disappeared. Running `derive connect` again can create a different tools computer or reject a replacement. A different source ID, a conflicting copy or a retired name blocks recovery.

If a task has no confirmed result, check the task and files before retrying. An external action may have succeeded.

Use this for trusted work. Anyone you invite can direct the agent. Files, tools and background processes can outlive a task. Deleting the agent doesn't delete its computer. A replacement with the same name won't reconnect. Existing agents with individual keys still use `runner serve`. Interactive `derive code` sessions require **boat.dev**.

#### Send jobs directly to Ortam

If you operate both services, Derive can start work over HTTPS. You can skip pairing and the polling service. Use a dedicated [Ortam API](https://github.com/mertozgun/nano-ortam/blob/main/docs/api.md) behind HTTPS. Its token controls every computer on that deployment. Keep it in the Derive server's secret store, out of guests, browsers and previews.

1. Prepare a stopped tools computer. Reuse the full ID printed during `derive connect`, or run the CLI 0.11 installer on the Ortam server from a Derive checkout with CLI dependencies installed.

   ```bash
   node --input-type=module -e '
     import { prepare } from "./packages/cli/src/ortam.js"
     console.log(await prepare(null, console.log))
   '
   ```

2. Set `BASE_URL` to Derive’s public HTTPS origin. Set `DERIVE_ORTAM` on every API and scheduler instance to one JSON secret. Use the workspace ID and the user ID of the person who creates the agents.

   ```json
   {
     "workspaceId": "WORKSPACE_ID",
     "creatorId": "USER_ID",
     "endpoint": "https://ortam.example.com",
     "tools": "NAME@ID",
     "token": "ORTAM_API_TOKEN"
   }
   ```

3. When switching an existing host, finish running jobs and pending enrollments first. Keep the same storage and computer IDs. Stop the old poller with `systemctl --user disable --now derive-ortam.service`. Restart Derive and check **Settings → Machines**.

Only that person's Ortam agents in that workspace use the endpoint. Other people can still pair their own hosts. Derive makes a stopped copy for a managed agent when its first task arrives. Keep the tools computer stopped. A missing launch reply leaves the job running until the runner reports or its lease expires. Inspect the work before retrying. To roll back, remove the secret and restart Derive before re-enabling a previously paired host.

### Keep a runner running

`runner serve` runs in the foreground. To keep it running across logouts and restarts, put it
under a service manager. Keep the key in a file only you can read:

```bash
mkdir -p ~/.config/derive && umask 077
printf '%s\n' 'dk_agt_...' > ~/.config/derive/weekly-digest.key
```

**macOS (launchd).** Save this as `~/Library/LaunchAgents/to.derive.runner.weekly-digest.plist`,
with your own paths, agent id, and working directory. A LaunchAgent runs as you, so it can use
your Claude Code or Codex login. Set `PATH` so the runner can find `npx` and your coding agent
(Claude Code's installer puts it in `~/.local/bin`). Use the `npx` path that `command -v npx`
prints.

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>to.derive.runner.weekly-digest</string>
  <key>ProgramArguments</key>
  <array>
    <string>/opt/homebrew/bin/npx</string>
    <string>-y</string>
    <string>@derive-to/cli</string>
    <string>runner</string>
    <string>serve</string>
    <string>--agent</string><string>ag_...</string>
    <string>--server</string><string>https://derive.to</string>
    <string>--token-file</string><string>/Users/you/.config/derive/weekly-digest.key</string>
    <string>--cwd</string><string>/Users/you/agents/weekly-digest</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key><string>/Users/you/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin</string>
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string>/Users/you/Library/Logs/derive-weekly-digest.log</string>
  <key>StandardErrorPath</key><string>/Users/you/Library/Logs/derive-weekly-digest.log</string>
</dict>
</plist>
```

```bash
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/to.derive.runner.weekly-digest.plist
```

**Linux (systemd).** Save this as `~/.config/systemd/user/derive-weekly-digest.service`. Put
the path `command -v npx` prints in `ExecStart`. A user service does not read your shell
profile, so set `PATH` to include `~/.local/bin` (where Claude Code installs) and the directory
holding `npx`. With nvm, that is the version's own `bin` directory, such as
`~/.nvm/versions/node/v22.11.0/bin`; it changes when you switch Node versions.

```ini
[Unit]
Description=Derive runner for weekly-digest

[Service]
Environment=PATH=%h/.local/bin:/usr/local/bin:/usr/bin:/bin
ExecStart=/usr/bin/npx -y @derive-to/cli runner serve --agent ag_... --server https://derive.to --token-file %h/.config/derive/weekly-digest.key --cwd %h/agents/weekly-digest
Restart=always
RestartSec=10

[Install]
WantedBy=default.target
```

```bash
systemctl --user daemon-reload
systemctl --user enable --now derive-weekly-digest
loginctl enable-linger "$USER"   # keep it running while you are logged out
```

**Docker Compose.** [`deploy/runner.compose.example.yml`](../../../deploy/runner.compose.example.yml)
runs one runner service per agent, built from `deploy/runner.Dockerfile`, with a volume for the
agent's working directory. Its build context is the repository root (`..`), so keep your copy in
`deploy/` and run it from there. Copy it, rename the service, and set `DERIVE_AGENT`. Its env file
holds the agent's key (`DERIVE_TOKEN`) and the model credential (`ANTHROPIC_API_KEY`, or
`CLAUDE_CODE_OAUTH_TOKEN` from `claude setup-token`), plus `GH_TOKEN` when the agent needs
private repositories. A container has no login of its own, so give it one of those or assign
the agent a stored account.

```bash
cd deploy
docker compose -f runner.compose.example.yml up -d analytics
```

## Give it work

Anyone the agent lets ask can give it work. **Who can ask**, on its Settings tab, is either
everyone in the workspace or only the agent's maker and workspace owners.

- **Ask over MCP.** `ask({ agent: "ag_...", instruction: "Summarize yesterday's cancellations" })`
  opens a job and waits up to `wait` seconds (25 by default) for it to settle. If it is still
  open, check it later with `jobs`. To follow up in the same thread, pass `job_id` with a new
  instruction; a settled job reopens. `dedupe_key` makes an ask idempotent: while a job with
  that key is open, asking again returns it.
- **Ask from a page.** Any page's activity panel starts with an Ask box. Pick an agent, and the
  job it opens is about that page.
- **Put it on a schedule.** A schedule is a cron expression, a time zone, and what to do each
  time. Set it when you create the agent, or on its Settings tab. Each time it fires, it opens a
  job. While the runner is offline, a schedule keeps one job queued rather than piling up one per
  window.

## Follow its jobs

`jobs()` lists recent jobs in the workspace, `jobs({ agent })` one agent's, and
`jobs({ job_id })` one job with its transcript. The agent's **Jobs** tab in Derive shows the same
list. Cancel an open job with `action: "cancel"`, and run a failed or lost one again with
`action: "retry"`.

**Results.** The CLI runner keeps the answer and usage receipt on the task. It publishes a
separate artifact only when the agent produces useful work to inspect, keep, or share.
Missing access, credentials, or tools stops the task at `needs_you`, with a specific next step.
Existing report pages stay available. Comments on them still reopen their tasks.
An unstructured model reply also stops at `needs_you`; it cannot confirm task completion.

**Your runner setup.** In Settings → Connections → Cloud compute, open **Runner setup** to
choose a Boat snapshot. New agents start with the code and tools in that snapshot.
Existing agents keep their saved sandboxes. Leave the field blank to start a plain sandbox.
Use a snapshot owned by your company and approved for this workspace. Boat checks snapshot
access with the workspace's compute credential. Derive does not inherit the Boat account's
environment. Bind task secrets through the agent's existing environment settings.

**When a job needs you.** An agent can stop a job at `needs_you` with a question, and maybe a
few options. Answer it with `jobs({ job_id, action: "answer", option })` (or `text`), or in
Derive. The job continues from there.

**Inbox.** The Inbox in the sidebar lists the jobs waiting on you: the ones you asked, and the
ones on agents you manage. Answer each in place, or open the page when it asks for a review.
Below them are the pages agents published in the workspace today.

**Notifications.** When a job needs you or finishes, the person who asked hears about it (the
agent's creator, for a scheduled job), and the agent's manager hears when it needs someone. You
are never told about your own action.

- The bell, always.
- Email, when your workspace sends email and you turn on "Email me review requests and agent
  jobs" under Settings, Notifications.
- A Slack direct message, when the workspace has Slack connected and your Slack account is
  linked.
- Workspace webhooks, subscribed to `job.needs_you` or `job.finished` by name.

Email and Slack only fire for work someone asked for, or for a job that needs someone. A
scheduled job that finishes rings the bell only.

## Run it from your coding session

You do not need a separate runner to work an owner agent. From a coding session connected to
Derive, `pull({ agent })` claims the agent's queued jobs and returns each with its instruction,
transcript, instructions page, and tools. Do the work, then report each one:

```text
pull({ report: { job_id, started_at, status: "succeeded", body_md: "What I did." } })
```

Echo `started_at` exactly as the pull returned it. Report `progress` now and then on long work to
keep the claim, `needs_you` with a question to stop and ask a person, or `failed` with
`retryable: true` to have the job tried again.

## Workflows are agents too

A workflow is an agent whose instructions page holds a `derive.workflow/v1` definition. Asking
it, or its schedule firing, opens one graph job that Derive walks on the server:

- Each step asks the agent it names, as a child job on that agent's own machine.
- A human step stops the graph at `needs_you` with the options it was written with, and waits in
  the Inbox.
- A step with a choice of next step picks one with a line `ROUTE: <step>` anywhere in its
  reply. A missing or unknown route takes the fallback route, or the first route when there is
  no fallback.
- A loop that reaches its `max_attempts` fails the graph.

`derive init --template workflow` starts a page with the definition, and
`derive://skills/workflows` covers writing and running one.

## Pause agent work

Each workspace has one switch for agent work, **Agents can write**, which a workspace owner
finds under Settings, Machines. Turn it off and agents stop writing: no job is claimed,
dispatched, or started by a schedule, and their jobs wait until it is back on. Pausing a
single agent on its Settings tab does the same for that agent.
