import { spawn } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { SESSION_TMUX } from "./conversation-format.js"

const sshKey = (value) =>
  typeof value === "string" &&
  !/[\r\n]/.test(value) &&
  /^(?:ssh-ed25519|ssh-rsa|ecdsa-sha2-nistp(?:256|384|521)) [A-Za-z0-9+/]+={0,2}(?: [^\r\n]+)?$/.test(
    value,
  )

export async function sessionShell(access, { key }) {
  const tmux = access.tmux_session ?? SESSION_TMUX
  if (!/^[A-Za-z0-9_-]+$/.test(tmux) || !/^[A-Za-z_][A-Za-z0-9_-]*$/.test(access.user ?? ""))
    throw new Error("invalid SSH session details")
  if (access.transport && access.transport !== "direct")
    throw new Error("unsupported SSH session transport")
  if (access.host_key && !sshKey(access.host_key)) throw new Error("invalid SSH host key")
  if (
    !/^[A-Za-z0-9:.-]+$/.test(access.host ?? "") ||
    !Number.isInteger(access.port) ||
    access.port < 1 ||
    access.port > 65535
  ) {
    throw new Error("invalid SSH address")
  }

  const dir = mkdtempSync(join(tmpdir(), "derive-session-"))
  const knownHosts = join(dir, "known_hosts")
  let child
  const close = () => rmSync(dir, { recursive: true, force: true })
  try {
    if (access.host_key)
      writeFileSync(knownHosts, `derive-session ${access.host_key}\n`, { mode: 0o600 })
    if (access.host_key) writeFileSync(join(dir, "identity"), readFileSync(key), { mode: 0o600 })
    const ssh = [
      ...(access.host_key ? ["-F", "/dev/null"] : []),
      "-i",
      access.host_key ? "identity" : key,
      "-o",
      "BatchMode=yes",
      "-o",
      "IdentitiesOnly=yes",
      ...(access.host_key
        ? [
            "-o",
            "UserKnownHostsFile=known_hosts",
            "-o",
            "GlobalKnownHostsFile=/dev/null",
            "-o",
            "HostKeyAlias=derive-session",
          ]
        : []),
      "-o",
      `StrictHostKeyChecking=${access.host_key ? "yes" : "accept-new"}`,
      "-o",
      "ServerAliveInterval=30",
    ]
    ssh.push("-p", String(access.port), `${access.user}@${access.host}`)
    return {
      tmux,
      async run(args, command) {
        const signal = (name) => child?.kill(name)
        let interrupted = false
        const interrupt = () => {
          interrupted = true
          signal("SIGINT")
        }
        const terminate = () => signal("SIGTERM")
        try {
          const result = await new Promise((resolve, reject) => {
            child = spawn("ssh", [...args, ...ssh, ...(command ? [command] : [])], {
              stdio: "inherit",
              ...(access.host_key ? { cwd: dir } : {}),
            })
            child.once("error", reject)
            child.once("exit", (code, stopped) => {
              resolve(interrupted || stopped === "SIGINT" ? 130 : (code ?? 1))
            })
            process.on("SIGINT", interrupt)
            process.on("SIGTERM", terminate)
          })
          return result
        } finally {
          process.off("SIGINT", interrupt)
          process.off("SIGTERM", terminate)
          close()
        }
      },
      close,
    }
  } catch (error) {
    close()
    throw error
  }
}
