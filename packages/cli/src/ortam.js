import { execFile } from "node:child_process"
import { createHash, randomBytes } from "node:crypto"
import { readFileSync } from "node:fs"
import { setTimeout as delay } from "node:timers/promises"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import { RUNNER_PROTOCOL_VERSION } from "./conversation-format.js"
import { JobClient } from "./job-runner.js"

const run = promisify(execFile)
const namePattern = /^[a-z0-9_][a-z0-9_.-]{0,127}$/
const pinPattern = /^[a-z0-9_][a-z0-9_.-]{0,127}@[a-f0-9]{32}$/

async function call(op, body) {
  const env = { ...process.env }
  delete env.DERIVE_TOKEN
  delete env.DERIVE_TOKEN_FILE
  const result = run("ortam", ["api", op], { env, maxBuffer: 145 * 1024 * 1024 })
  let inputError
  result.child.stdin.on("error", (error) => {
    inputError = error
  })
  result.child.stdin.end(JSON.stringify(body))
  const { stdout, code, signal } = await result.catch((error) => error)
  if (inputError || signal || typeof code === "string" || !stdout)
    throw new Error(`ortam ${op} unconfirmed. Check your Ortam installation.`)
  let info
  try {
    info = JSON.parse(stdout)
  } catch {
    throw new Error(`ortam ${op} returned an incomplete response.`)
  }
  if (code || !info || info.error) {
    const hint = pinPattern.test(info?.computer)
      ? ` Check ortam inspect ${info.computer} --live before retrying.`
      : ""
    throw Object.assign(new Error(`ortam ${op} ${info?.error || "unconfirmed"}.${hint}`), {
      error: info?.error,
    })
  }
  return info
}

async function receipt(op, body) {
  const expected = body.name ?? body.computer
  const { computer } = await call(op, body)
  if (
    !pinPattern.test(computer) ||
    (expected.includes("@") ? computer : computer.split("@")[0]) !== expected
  )
    throw new Error("Ortam did not confirm the requested computer.")
  return computer
}

function checkToolsPin(pin) {
  if (!/^derive-tools-[a-f0-9]{16}@[a-f0-9]{32}$/.test(pin))
    throw new Error("Invalid Ortam tools computer.")
}

export async function prepare(installing, remember) {
  const { stdout: archive } = await run(
    "tar",
    ["--no-xattrs", "-czf", "-", "bin", "src", "skills", "package.json"],
    {
      cwd: fileURLToPath(new URL("../", import.meta.url)),
      env: { ...process.env, COPYFILE_DISABLE: "1" },
      encoding: "buffer",
      maxBuffer: 8 * 1024 * 1024,
    },
  )
  let pin
  if (installing?.includes("@") && !(await toolsState(installing))) installing = null
  if (installing?.includes("@")) {
    pin = await receipt("up", { computer: installing })
  } else {
    const name = installing ?? `derive-tools-${randomBytes(8).toString("hex")}`
    if (!/^derive-tools-[a-f0-9]{16}$/.test(name)) throw new Error("Invalid Ortam tools name.")
    remember(name)
    pin = await receipt("create", { name, memory: 4096, internet: true }).catch((error) => {
      throw new Error(
        `${error.message} Check ortam inspect ${name} --live before retrying. If you confirm it is this unfinished tools computer, run ortam stop NAME@ID and ortam delete NAME@ID using its full ID, then retry. Otherwise leave it alone.`,
      )
    })
  }
  console.log(`Installing tools on ${pin}`)
  const install = readFileSync(new URL("./ortam-tools.sh", import.meta.url), "utf8")
  try {
    remember(pin)
    const result = await call("exec", {
      computer: pin,
      argv: ["bash", "-ec", install],
      stdin: archive.toString("base64"),
      encoding: "base64",
    })
    if (result.code !== 0) {
      const detail = Buffer.from(result.stderr, "base64").toString().trim().slice(-2048)
      throw new Error(`Ortam tools install exited ${result.code}. ${detail}`)
    }
  } catch (error) {
    console.error(error.message)
    throw new Error(`Could not install tools on ${pin}.`)
  } finally {
    await call("stop", { computer: pin })
  }
  return pin
}

async function toolsState(pin) {
  checkToolsPin(pin)
  try {
    const source = await call("inspect", { computer: pin })
    if (source.computer !== pin || !source.state) throw new Error("Wrong Ortam computer.")
    return source.state
  } catch (e) {
    if (e.error === "missing") return null
    if (e.error === "replaced") return "replaced"
    throw e
  }
}

export async function toolsReady(pin) {
  const state = await toolsState(pin)
  if (state === null) return false
  if (state !== "stopped") throw new Error(`Expected the stopped Ortam tools computer ${pin}.`)
  return true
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
    await receipt("inspect", { computer: pin })
    return pin
  }
  if (!from) throw new Error("Choose --ortam NAME@ID or --ortam-from NAME.")
  const name = `derive-${agentId}`
  const parent = await receipt("inspect", { computer: from })
  return receipt("fork", { computer: parent, name })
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
    await receipt("up", { computer })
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
    const { code } = await call("exec", {
      computer,
      argv: ["bash", "-ec", launch, "derive", id, client.cfg.server],
      stdin: `${job_token}\n`,
    })
    if (code === 75)
      await reporter.report(job, {
        status: "failed",
        body_md: "The Ortam computer is busy. This job did not start.",
        retryable: false,
        protocol_version: RUNNER_PROTOCOL_VERSION,
      })
    else if (code !== 0) console.error(`ortam exec exited ${code}`)
  } catch (e) {
    console.error(e.message)
  }
  const jobs = client.cfg.creatorId ? "/v1/ortam/jobs" : "/v1/jobs"
  const state = await client.req(`${jobs}/${id}`).catch(() => null)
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
  const agents = client.cfg.creatorId ? "/v1/ortam/agents" : "/v1/agents"
  const { jobs } = await client.req(`${agents}/${client.cfg.agentId}/pull`, {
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

export async function host(cfg) {
  if (process.env.RUNNER_MOCK === "1") throw new Error("Ortam runs real jobs. Remove RUNNER_MOCK.")
  const { server, workspaceId, creatorId, pin } = cfg
  if (!workspaceId || !creatorId) throw new Error("Finish setup with derive connect.")
  const active = new Set()
  const scope = createHash("sha256")
    .update(JSON.stringify([server, workspaceId, creatorId]))
    .digest("hex")
  const pollMs = Math.max(500, Number(process.env.RUNNER_POLL_MS) || 5000)

  async function serve({ id, computer }) {
    const name = `derive-${id}`
    if (!/^ag_[a-z0-9]+$/.test(id)) throw new Error("Invalid agent ID.")
    if (!computer) {
      computer = await receipt("save", { computer: pin, name, request: scope })
      console.log(`${id} on ${computer}`)
    } else {
      if (!pinPattern.test(computer) || !computer.startsWith(`${name}@`))
        throw new Error("Unexpected Ortam computer.")
      await receipt("inspect", { computer })
    }
    return pull(new JobClient({ ...cfg, agentId: id }), computer)
  }

  const client = new JobClient(cfg)
  if ((await toolsState(pin)) !== "stopped")
    console.error("Tools computer unavailable. New agents need a stopped tools computer.")
  let ready = false
  for (;;) {
    const roster = await client.req("/v1/ortam/agents").catch((error) => {
      if (error.status === 401 || error.status === 403)
        throw Object.assign(new Error("Connection revoked. Run derive connect to reconnect."), {
          status: 403,
        })
      if (error.status && error.status < 500 && error.status !== 429) throw error
      console.error("Could not reach Derive. Reconnecting.")
    })
    if (roster && !Array.isArray(roster.agents)) throw new Error("Invalid Ortam agent list.")
    if (roster && !ready) {
      await run("systemd-notify", ["--ready"])
      ready = true
    }
    const agents = roster?.agents ?? []
    for (const agent of agents) {
      if (active.has(agent.id)) continue
      active.add(agent.id)
      serve(agent)
        .catch((e) => console.error(`${agent.id}: ${e.message}`))
        .finally(() => active.delete(agent.id))
    }
    await delay(pollMs)
  }
}
