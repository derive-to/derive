export interface RuntimeConfig {
  /** Absolute path to a pinned CLI installation in the saved sandbox. */
  runnerPath: string
  /** The CLI version the sandbox installs; defaults to RUNNER_VERSION (lib/runtime-setup). */
  runnerVersion?: string
  runnerArchive?: { url: string; sha256: string }
  /** Machines that may hold compute at once, across the deploy and per workspace. */
  limits: { global: number; workspace: number }
}

export const RUNNER_VERSION = "0.8.13"

/** The pinned install must support job tokens and match a versioned runner path. */
export const runnerRunsJobs = (runnerPath: string, installs: string = RUNNER_VERSION): boolean => {
  const [major = 0, minor = 0] = installs.split(".").map(Number)
  const patch = Number(installs.split(".")[2] ?? 0)
  if (major === 0 && (minor < 8 || (minor === 8 && patch < 6))) return false
  const v = /derive-runtime\/(\d+\.\d+\.\d+)\//.exec(runnerPath)
  return !v || v[1] === installs
}

export const BOAT_DISK_ROOT = "/home/ortam"
const RUNNER_DIRECTORY = `${BOAT_DISK_ROOT}/derive-runtime/${RUNNER_VERSION}`

/** Install once per saved environment, then atomically expose a complete runner. */
export const INSTALL_RUNTIME_RUNNER = [
  "set -eu",
  `mkdir -p ${BOAT_DISK_ROOT}/derive-runtime ${BOAT_DISK_ROOT}/work`,
  `if [ ! -f ${RUNNER_DIRECTORY}/.ready ]; then`,
  `  test ! -e ${RUNNER_DIRECTORY}`, // Never overwrite an unknown or incomplete installation.
  `  stage=$(mktemp -d ${BOAT_DISK_ROOT}/derive-runtime/.install-${RUNNER_VERSION}-XXXXXX)`,
  `  trap 'rm -rf "$stage"' EXIT`,
  `  npm install --prefix "$stage" --omit=dev --ignore-scripts --no-audit --no-fund --save-exact @derive-to/cli@${RUNNER_VERSION}`,
  `  node "$stage/node_modules/@derive-to/cli/bin/derive.js" --help >/dev/null`,
  `  touch "$stage/.ready"`,
  `  mv "$stage" ${RUNNER_DIRECTORY}`,
  "  trap - EXIT",
  "fi",
].join("\n")

/** Self-hosts can install an immutable archive before its public CLI release. */
export const runtimeSetup = (archive?: { url: string; sha256: string }) => {
  // The harnesses this runner is verified against, and tmux for interactive sessions.
  const harness = [
    `export PATH="${BOAT_DISK_ROOT}/derive-harness/codex-0.162.1/bin:${BOAT_DISK_ROOT}/derive-harness/claude-2.1.309/bin:$PATH"`,
    `test "$(codex --version 2>/dev/null)" = "codex-cli 0.162.1" || npm install -g --prefix ${BOAT_DISK_ROOT}/derive-harness/codex-0.162.1 --no-audit --no-fund @openai/codex@0.162.1`,
    `test "$(claude --version 2>/dev/null)" = "2.1.309 (Claude Code)" || npm install -g --prefix ${BOAT_DISK_ROOT}/derive-harness/claude-2.1.309 --no-audit --no-fund --allow-scripts=@anthropic-ai/claude-code @anthropic-ai/claude-code@2.1.309`,
    'test "$(codex --version)" = "codex-cli 0.162.1"',
    'test "$(claude --version)" = "2.1.309 (Claude Code)"',
    "command -v tmux >/dev/null || (sudo apt-get update -qq && sudo DEBIAN_FRONTEND=noninteractive apt-get install -y -qq tmux)",
  ].join("\n")
  if (!archive) return [INSTALL_RUNTIME_RUNNER, harness].join("\n")
  const url = new URL(archive.url)
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    !/^[a-f0-9]{64}$/.test(archive.sha256)
  )
    throw new Error("Runner archives need HTTPS and a SHA-256 checksum")
  const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`
  return [
    `mkdir -p ${RUNNER_DIRECTORY}`,
    INSTALL_RUNTIME_RUNNER.replaceAll(RUNNER_DIRECTORY, `${RUNNER_DIRECTORY}/${archive.sha256}`)
      .replace(`@derive-to/cli@${RUNNER_VERSION}`, '"$stage/runner.tgz"')
      .replace(
        "  npm install",
        `  curl --fail --silent --show-error --location ${quote(archive.url)} --output "$stage/runner.tgz"\n  printf '%s  %s\\n' ${quote(archive.sha256)} "$stage/runner.tgz" | sha256sum --check --status\n  npm install`,
      ),
    harness,
  ].join("\n")
}

export const archiveRunnerPath = (sha: string) =>
  `${RUNNER_DIRECTORY}/${sha}/node_modules/@derive-to/cli/bin/derive.js`
