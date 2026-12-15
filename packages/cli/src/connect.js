import { execFile } from "node:child_process"
import { randomUUID } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { homedir, hostname } from "node:os"
import { dirname, join, resolve } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import lockfile from "proper-lockfile"
import { configDir, resolveServer } from "./config.js"
import { JobClient } from "./job-runner.js"
import { prepare, toolsReady } from "./ortam.js"

const run = promisify(execFile)
const unit = "derive-ortam.service"
const route = "/v1/ortam/connect"
const marker = "# Installed by derive connect\n"

function save(file, text) {
  const temp = `${file}.${randomUUID()}`
  writeFileSync(temp, text, { flag: "wx", mode: 0o600 })
  renameSync(temp, file)
}

async function pair(server, file, openBrowser) {
  let cfg = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : null
  let status
  if (cfg) {
    status = await new JobClient(cfg).req(route).catch((error) => {
      if (error.status !== 403) throw error
      console.log("The previous connection expired or was revoked.")
    })
    if (status && cfg.server !== server) {
      if (status.state === "pending")
        throw new Error(
          `Approval is pending on ${cfg.server}. To switch servers, retry after the code expires at ${cfg.expires_at}.`,
        )
      throw new Error(`Disconnect this machine at ${cfg.server}/settings/machines first.`)
    }
  }
  if (!status) {
    const response = await fetch(server + route, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: hostname() }),
      signal: AbortSignal.timeout(20000),
      redirect: "error",
    })
    if (!response.ok)
      throw new Error(`Could not request a connection code (HTTP ${response.status}).`)
    const { token, code, expires_at } = await response.json()
    if (
      !/^dkhost_[a-f0-9]{64}$/.test(token) ||
      !/^[A-F0-9]{12}$/.test(code) ||
      !Date.parse(expires_at)
    )
      throw new Error("Invalid connection response.")
    cfg = { server, token, code, expires_at, pin: cfg?.pin, installing: cfg?.installing }
    save(file, JSON.stringify(cfg))
    status = { state: "pending" }
  }
  if (status.state === "pending") {
    const url = `${server}/settings/machines`
    console.log(
      `Open ${url}, choose your workspace and enter ${cfg.code.match(/.{4}/g).join("-")}.`,
    )
    openBrowser(url)
    const client = new JobClient(cfg)
    while (status.state === "pending") {
      if (Date.now() >= Date.parse(cfg.expires_at))
        throw new Error("Code expired. Run derive connect again.")
      await delay(1500)
      status = await client.req(route).catch((error) => {
        if (error.status === 403) throw new Error("Connection expired. Run derive connect again.")
        throw error
      })
    }
  }
  const { workspace_id, creator_id, workspace_name } = status
  if (
    status.state !== "connected" ||
    !workspace_id ||
    !creator_id ||
    (cfg.workspaceId && (cfg.workspaceId !== workspace_id || cfg.creatorId !== creator_id))
  )
    throw new Error("Could not verify the connected workspace.")
  console.log(`Approved for ${workspace_name} (${workspace_id}).`)
  const connected = { server, token: cfg.token, workspaceId: workspace_id, creatorId: creator_id }
  let pin = cfg.pin
  if (!pin || !(await toolsReady(pin))) {
    pin = await prepare(cfg.installing, (installing) =>
      save(file, JSON.stringify({ ...connected, installing })),
    )
    if (!(await toolsReady(pin))) throw new Error("The new Ortam tools computer disappeared.")
  }
  save(file, JSON.stringify({ ...connected, pin }))
}

function service(file) {
  const args = [process.execPath, fileURLToPath(new URL("./host.js", import.meta.url)), file]
    .map((value) => JSON.stringify(value).replaceAll("%", "%%"))
    .join(" ")
  return `${marker}[Unit]
Description=Derive Ortam host

[Service]
Type=notify
NotifyAccess=all
ExecStart=:/bin/bash -lc 'exec "$@"' derive ${args}
KillMode=process
Restart=on-failure
RestartSec=10
RestartPreventExitStatus=1

[Install]
WantedBy=default.target
`
}

async function systemctl(...args) {
  try {
    const { stdout } = await run("systemctl", ["--user", ...args])
    return stdout.trim()
  } catch (error) {
    if (error.code === "ENOENT")
      throw new Error("Run derive connect on a Linux host with systemd and Ortam.")
    throw error
  }
}

export async function connect(flags, openBrowser) {
  if (flags.mock || process.env.RUNNER_MOCK === "1")
    throw new Error("Ortam runs real jobs. Remove --mock and RUNNER_MOCK.")
  const server = resolveServer(flags)
  const { origin, hostname: domain, protocol } = new URL(server)
  if (
    origin !== server ||
    (protocol !== "https:" &&
      (protocol !== "http:" || !["localhost", "127.0.0.1", "[::1]"].includes(domain)))
  )
    throw new Error("Use an HTTPS server URL or a local development server.")
  const path = join(
    process.env.XDG_CONFIG_HOME || join(homedir(), ".config"),
    "systemd",
    "user",
    unit,
  )
  mkdirSync(dirname(path), { recursive: true })
  const unlock = await lockfile.lock(path, { realpath: false })
  try {
    const loaded = await systemctl("show", "--property=FragmentPath", "--value", unit)
    if (
      (loaded && loaded !== path) ||
      (existsSync(path) && !readFileSync(path, "utf8").startsWith(marker))
    )
      throw new Error(`Stop and remove the existing ${unit} before running derive connect.`)
    const version = await run("ortam", ["--version"]).then(
      (r) => r.stdout.match(/^ortam (\d+)\.(\d+)\./),
      () => null,
    )
    if (!version || (Number(version[1]) === 0 && Number(version[2]) < 19))
      throw new Error("Install Ortam 0.19 or later on this host and check your PATH.")
    if (protocol === "http:")
      console.warn(
        "Local server. Jobs need a Derive server reachable from inside each Ortam computer.",
      )
    const root = resolve(configDir())
    mkdirSync(root, { recursive: true, mode: 0o700 })
    const file = join(root, "host.json")
    await pair(server, file, openBrowser)
    await run("loginctl", ["enable-linger"])
    const { stdout } = await run("loginctl", [
      "show-user",
      String(process.getuid()),
      "--property=Linger",
      "--value",
    ])
    if (stdout.trim() !== "yes")
      throw new Error(
        "Enable user lingering with loginctl enable-linger and run derive connect again.",
      )
    save(path, service(file))
    await systemctl("daemon-reload")
    await systemctl("enable", unit)
    await systemctl("restart", unit)
    await systemctl("is-enabled", "--quiet", unit)
    await systemctl("is-active", "--quiet", unit)
    console.log(`Connected. ${unit} is running. You can close this terminal.`)
  } finally {
    await unlock()
  }
}
