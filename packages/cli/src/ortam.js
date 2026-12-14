import { execFileSync, spawn } from "node:child_process"
import { createHash } from "node:crypto"
import { existsSync, readFileSync, unlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { fileURLToPath } from "node:url"
import { configDir, freshToken, resolvePublish } from "./config.js"
import { RUNNER_PROTOCOL_VERSION } from "./conversation-format.js"
import { JobClient } from "./job-runner.js"

const namePattern = /^[a-z0-9_][a-z0-9_.-]{0,127}$/
const pinPattern = /^[a-z0-9_][a-z0-9_.-]{0,127}@[a-f0-9]{32}$/

function ortam(args, input) {
  const env = { ...process.env }
  delete env.DERIVE_TOKEN
  delete env.DERIVE_TOKEN_FILE
  return new Promise((resolve, reject) => {
    const child = spawn("ortam", args, {
      env,
      stdio: ["pipe", args[0] === "exec" ? "inherit" : "pipe", "inherit"],
    })
    let output = ""
    child.stdout?.on("data", (chunk) => {
      output += chunk
    })
    child.on("error", reject)
    child.on("close", (code) => {
      if (code !== 0)
        reject(
          Object.assign(
            new Error(`ortam ${args[0]} ${args[1]} exited ${code ?? "without a result"}`),
            { code, output },
          ),
        )
      else resolve(output)
    })
    child.stdin.on("error", reject)
    child.stdin.end(input)
  })
}

async function receipt(args, expected) {
  let failure
  const output = await ortam([...args, "--json"]).catch((error) => {
    if (!error.output) throw error
    failure = error
    return error.output
  })
  const { name, id, error } = JSON.parse(output)
  const pin = `${name}@${id}`
  if (!pinPattern.test(pin) || (expected.includes("@") ? pin : name) !== expected)
    throw new Error("Ortam did not confirm the requested computer.")
  if (failure || error)
    throw new Error(
      `Ortam operation unconfirmed. Check ortam inspect ${pin} --live before retrying.`,
    )
  return pin
}

export async function prepare(name) {
  if (!namePattern.test(name ?? "")) throw new Error("Choose a fresh computer name for --ortam.")
  const archive = execFileSync(
    "tar",
    ["--no-xattrs", "-czf", "-", "bin", "src", "skills", "package.json"],
    {
      cwd: fileURLToPath(new URL("../", import.meta.url)),
      env: { ...process.env, COPYFILE_DISABLE: "1" },
      maxBuffer: 8 * 1024 * 1024,
    },
  )
  const pin = await receipt(["up", name, "--new", "--memory", "4096", "--internet"], name)
  console.log(`Installing tools on ${pin}`)
  const install = readFileSync(new URL("./ortam-tools.sh", import.meta.url), "utf8")
  await ortam(["exec", pin, "--", "bash", "-ec", install], archive)
  await ortam(["stop", pin])
  console.log(`Ready. Use --ortam-from ${pin}`)
}

async function bind(client, flags) {
  const { agentId } = client.cfg
  if (!/^ag_[a-z0-9]+$/.test(agentId)) throw new Error("Use the agent ID from Derive.")
  const { agent } = await client.req("/v1/agent/inbox?limit=1")
  if (agent?.id !== agentId || agent.machine !== "owner" || !Object.hasOwn(agent, "computer"))
    throw new Error("An owner agent and a Derive server with Ortam support are required.")
  const from = flags["ortam-from"]
  if (from && !namePattern.test(from) && !pinPattern.test(from))
    throw new Error("Invalid Ortam source.")
  const pin = flags.ortam ?? agent.computer
  if (pin) {
    if (!pinPattern.test(pin)) throw new Error("Use --ortam NAME@ID from ortam inspect.")
    if (agent.computer && agent.computer !== pin)
      throw new Error("This agent is bound to another computer.")
    if (!agent.computer) await ortam(["inspect", pin])
    return pin
  }
  if (!from) throw new Error("Choose --ortam NAME@ID or --ortam-from NAME.")
  const name = `derive-${agentId}`
  return receipt(["fork", from, name], name)
}

const launch = `set -eu
read -r DERIVE_TOKEN
export DERIVE_TOKEN DERIVE_JOB_ID="$1" DERIVE_SERVER="$2"
export PATH="$HOME/.local/share/derive/runtime/bin:$PATH"
cd "$HOME/work"
exec flock -w 15 -E 75 -F "$HOME/.local/share/derive/job.lock" node "$HOME/.local/share/derive/cli/bin/derive.js" runner run`

async function dispatch(client, computer, job) {
  const { id, started_at, job_token } = job
  if (!id || !started_at || !job_token?.startsWith("dkjob_"))
    throw new Error("Incomplete job assignment.")
  const reporter = new JobClient({ server: client.cfg.server, token: job_token })
  try {
    await receipt(["up", computer], computer)
    await reporter.report(job, { status: "progress", protocol_version: RUNNER_PROTOCOL_VERSION })
  } catch (e) {
    await reporter.report(job, {
      status: "failed",
      body_md: "Could not start the assigned Ortam computer.",
      retryable: false,
      protocol_version: RUNNER_PROTOCOL_VERSION,
    })
    throw e
  }
  try {
    await ortam(
      ["exec", computer, "--", "bash", "-ec", launch, "derive", id, client.cfg.server],
      `${job_token}\n`,
    )
  } catch (e) {
    if (e.code === 75)
      await reporter.report(job, {
        status: "failed",
        body_md: "The Ortam computer is busy. This job did not start.",
        retryable: false,
        protocol_version: RUNNER_PROTOCOL_VERSION,
      })
    else console.error(e.message)
  }
  const state = await client.req(`/v1/jobs/${id}`).catch(() => null)
  if (
    state?.id !== id ||
    state.agent_id !== client.cfg.agentId ||
    state.started_at !== started_at ||
    !["succeeded", "needs_you", "failed", "cancelled"].includes(state.status)
  ) {
    console.error(
      `Job ${id} has no confirmed result for this attempt. Check Derive before retrying.`,
    )
    return 2
  }
  console.log(`${id} ${state.status}`)
  return ["succeeded", "needs_you"].includes(state.status) ? 0 : 1
}

async function pull(client, computer) {
  const { jobs } = await client.req(`/v1/agents/${client.cfg.agentId}/pull`, {
    method: "POST",
    body: { computer, limit: 1 },
  })
  return jobs.length ? dispatch(client, computer, jobs[0]) : 0
}

export async function runOnOrtam(cfg, flags, once) {
  if (cfg.mock) throw new Error("Ortam runs real jobs. Remove --mock.")
  const client = new JobClient(cfg)
  const computer = await bind(client, flags)
  console.log(`${cfg.agentId} on ${computer}`)
  for (;;) {
    const code = await pull(client, computer)
    if (once || code === 2) return code
    await delay(cfg.pollMs)
  }
}

export async function host(flags) {
  if (flags.mock || process.env.RUNNER_MOCK === "1")
    throw new Error("Ortam runs real jobs. Remove --mock and RUNNER_MOCK.")
  const from = flags["ortam-from"]
  if (!flags.workspace || !from || (!namePattern.test(from) && !pinPattern.test(from)))
    throw new Error("Use derive runner host --workspace NAME --ortam-from COMPUTER.")
  const { server, workspaceId, accountId } = resolvePublish(flags)
  if (!accountId || !workspaceId)
    throw new Error("Choose a workspace from derive login. Use --account for ambiguous names.")
  const source = JSON.parse(await ortam(["inspect", from]))
  const pin = `${source.name}@${source.id}`
  if (!pinPattern.test(pin) || (from !== source.name && from !== pin) || source.state !== "stopped")
    throw new Error("Choose a stopped Ortam computer prepared with derive runner prepare.")
  const active = new Set()
  const verified = new Set()
  const scope = createHash("sha256")
    .update(JSON.stringify([server, workspaceId, accountId]))
    .digest("hex")
  const pollMs = Math.max(500, Number(flags.poll) || 5000)

  async function serve(cfg, { id, computer }) {
    const name = `derive-${id}`
    if (!/^ag_[a-z0-9]+$/.test(id)) throw new Error("Invalid agent ID.")
    const pending = join(configDir(), `${scope}-${name}.pending`)
    if (!computer) {
      if (existsSync(pending)) computer = readFileSync(pending, "utf8").trim()
      else {
        try {
          computer = await receipt(["save", pin, name], name)
        } catch (e) {
          throw new Error(
            `${e.message} If the copy exists, verify it with ortam inspect ${name} --live before saving NAME@ID to ${pending}.`,
          )
        }
        writeFileSync(pending, computer, { flag: "wx", mode: 0o600 })
        console.log(`${id} on ${computer}`)
      }
    } else if (existsSync(pending)) unlinkSync(pending)
    if (!pinPattern.test(computer) || !computer.startsWith(`${name}@`))
      throw new Error("Unexpected Ortam computer.")
    if (!verified.has(computer)) {
      await ortam(["inspect", computer])
      verified.add(computer)
    }
    return pull(new JobClient({ ...cfg, agentId: id }), computer)
  }

  console.log(`Waiting for ${accountId}’s Ortam agents in ${workspaceId} on ${server}`)
  for (;;) {
    let token
    try {
      token = await freshToken(server, accountId, { requireFresh: true })
    } catch (error) {
      console.error("Could not refresh Derive login. Reconnecting.", error.message)
      await delay(pollMs)
      continue
    }
    if (!token) throw new Error("Run derive login to reconnect this host.")
    const cfg = { server, workspaceId, token }
    const { agents } = await new JobClient(cfg).req("/v1/ortam/agents").catch((error) => {
      if (error.status && error.status < 500 && error.status !== 429) throw error
      console.error("Could not reach Derive. Reconnecting.", error.message)
      return { agents: [] }
    })
    for (const agent of agents) {
      if (active.has(agent.id)) continue
      active.add(agent.id)
      serve(cfg, agent)
        .catch((e) => console.error(`${agent.id}: ${e.message}`))
        .finally(() => active.delete(agent.id))
    }
    await delay(pollMs)
  }
}
