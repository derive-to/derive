import { execSync, spawn, spawnSync } from "node:child_process"
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { basename, join } from "node:path"
import { describe, expect, it } from "vitest"
import { loadJobRunnerConfig } from "../src/job-runner.js"
import { claudeCode } from "../src/providers/claude-code.js"
import { gitReadEnv, prepareRepo, pullRequestFor } from "../src/repo.js"
import { OUTPUT_CONTRACT, parseAnswer, resolveArtifactHtml, runAgent } from "../src/runner.js"
import { runSession } from "../src/session.js"
import { sessionCommand } from "../src/sessions.js"
import { materializeSkills, skillDigest, skillSlug, writeSkill } from "../src/skills.js"

describe("parseAnswer", () => {
  it("rejects a missing block, bad JSON, and an empty body", () => {
    expect(parseAnswer("no block here").error).toMatch(/no <answer>/)
    expect(parseAnswer("<answer>{nope}</answer>").error).toMatch(/parse/)
    expect(parseAnswer('<answer>{"body_md":"  "}</answer>').error).toMatch(/body_md/)
  })

  it("carries the escalation's options as short labels, and none when there are none", () => {
    const asked = parseAnswer(
      '<answer>{"body_md":"x","escalate":true,"escalation_reason":"Ban R?","escalation_options":["Ban 14 days"," Watch ",7,""]}</answer>',
    )
    expect(asked.answer.escalation_options).toEqual(["Ban 14 days", "Watch"])
    expect(parseAnswer('<answer>{"body_md":"x"}</answer>').answer.escalation_options).toEqual([])
  })

  it("accepts a well-formed artifact; malformed/oversized/blank ones demote to null", () => {
    const ok = parseAnswer(
      '<answer>{"body_md":"chart below","artifact":{"title":"Orgs by provider","html":"<!doctype html><svg></svg>"}}</answer>',
    )
    expect(ok.answer.artifact).toMatchObject({ title: "Orgs by provider" })
    expect(
      parseAnswer('<answer>{"body_md":"x","artifact":{"title":"t"}}</answer>').answer.artifact,
    ).toBeNull()
    expect(
      parseAnswer('<answer>{"body_md":"x","artifact":{"title":" ","html":"<p>"}}</answer>').answer
        .artifact,
    ).toBeNull()
    const huge = JSON.stringify({
      body_md: "x",
      artifact: { title: "t", html: "a".repeat(2_000_001) },
    })
    expect(parseAnswer(`<answer>${huge}</answer>`).answer.artifact).toBeNull()
    // Model-generated titles are clamped to card width.
    const long = JSON.stringify({
      body_md: "x",
      artifact: { title: "t".repeat(300), html: "<p>x</p>" },
    })
    expect(parseAnswer(`<answer>${long}</answer>`).answer.artifact.title).toHaveLength(120)
  })
})

describe("artifact file channel", () => {
  it("parseAnswer accepts a path artifact, and inline html still wins", () => {
    const byPath = parseAnswer(
      '<answer>{"body_md":"page below","artifact":{"title":"Companion","path":"companion.html"}}</answer>',
    )
    expect(byPath.answer.artifact).toEqual({ title: "Companion", path: "companion.html" })
    const inline = parseAnswer(
      '<answer>{"body_md":"x","artifact":{"title":"t","html":"<p>hi</p>","path":"x.html"}}</answer>',
    )
    expect(inline.answer.artifact).toMatchObject({ html: "<p>hi</p>" })
    // Neither channel filled is still nothing to publish.
    expect(
      parseAnswer('<answer>{"body_md":"x","artifact":{"title":"t","path":"  "}}</answer>').answer
        .artifact,
    ).toBeNull()
    // Oversized inline WITH a path falls back to the file — the exact case that
    // made a 107KB companion page unrecoverable.
    const both = JSON.stringify({
      body_md: "x",
      artifact: { title: "t", html: "a".repeat(2_000_001), path: "big.html" },
    })
    expect(parseAnswer(`<answer>${both}</answer>`).answer.artifact).toEqual({
      title: "t",
      path: "big.html",
    })
  })

  it("resolves a relative path under cwd and refuses to leave it", () => {
    const cwd = mkdtempSync(join(tmpdir(), "runner-art-"))
    mkdirSync(join(cwd, "out"))
    writeFileSync(join(cwd, "out", "page.html"), "<!doctype html><p>hi</p>")
    expect(resolveArtifactHtml({ title: "t", path: "out/page.html" }, cwd).html).toContain(
      "<p>hi</p>",
    )
    // Inline artifacts pass straight through — no filesystem involved.
    expect(resolveArtifactHtml({ title: "t", html: "<b>x</b>" }, cwd).html).toBe("<b>x</b>")
    // Escapes and misses report, never publish. Publishing an arbitrary host
    // file into a workspace artifact would be a real leak.
    const elsewhere = mkdtempSync(join(tmpdir(), "runner-elsewhere-"))
    writeFileSync(join(elsewhere, "secret.html"), "<p>not yours</p>")
    expect(
      resolveArtifactHtml({ title: "t", path: join(elsewhere, "secret.html") }, cwd).error,
    ).toMatch(/outside/)
    expect(
      resolveArtifactHtml({ title: "t", path: `../${basename(elsewhere)}/secret.html` }, cwd).error,
    ).toMatch(/outside/)
    // A symlink the model itself plants inside cwd is still an escape.
    symlinkSync(join(elsewhere, "secret.html"), join(cwd, "link.html"))
    expect(resolveArtifactHtml({ title: "t", path: "link.html" }, cwd).error).toMatch(/outside/)
    expect(resolveArtifactHtml({ title: "t", path: "missing.html" }, cwd).error).toMatch(/read/i)
    writeFileSync(join(cwd, "empty.html"), "   ")
    expect(resolveArtifactHtml({ title: "t", path: "empty.html" }, cwd).error).toMatch(/empty/)
    writeFileSync(join(cwd, "huge.html"), "a".repeat(2_000_001))
    expect(resolveArtifactHtml({ title: "t", path: "huge.html" }, cwd).error).toMatch(/cap/)
  })

  it("only publishes a regular .html file — a FIFO would wedge the poll loop forever", () => {
    const cwd = mkdtempSync(join(tmpdir(), "runner-art-guard-"))
    // The path names the PAGE the model built. This is not a confidentiality
    // boundary — a model with shell in cwd can `cp .env page.html` — but it
    // stops the zero-effort form, where one innocuous-looking field points
    // straight at the runner's own credentials (cwd/.env on the prod host).
    writeFileSync(join(cwd, ".env"), "DERIVE_TOKEN=dk_secret\nMONGO_URI=mongodb://x")
    expect(resolveArtifactHtml({ title: "t", path: ".env" }, cwd).error).toMatch(/\.html/)
    mkdirSync(join(cwd, "dir.html"))
    expect(resolveArtifactHtml({ title: "t", path: "dir.html" }, cwd).error).toBeTruthy()
    // readFileSync on a FIFO blocks the event loop with no timeout: the daemon
    // stays "up" under restart:unless-stopped while answering nothing, ever.
    execSync(`mkfifo ${join(cwd, "pipe.html")}`)
    expect(resolveArtifactHtml({ title: "t", path: "pipe.html" }, cwd).error).toMatch(
      /not a regular file/,
    )
  })
})

describe("runAgent transient-failure retry (Claude Code)", () => {
  /** A stub `claude` that records each invocation's argv and replays canned
   *  stream-json. `script` is sh run per invocation with $n = attempt number. */
  const fakeClaude = (body) => {
    const dir = mkdtempSync(join(tmpdir(), "runner-fake-claude-"))
    const bin = join(dir, "claude")
    writeFileSync(
      bin,
      `#!/bin/sh
d="${dir}"
n=$(cat "$d/count" 2>/dev/null || echo 0)
n=$((n+1))
echo $n > "$d/count"
printf '%s\\n' "$@" > "$d/args.$n"
${body}
`,
    )
    chmodSync(bin, 0o755)
    return {
      bin,
      attempts: () => Number(readFileSync(join(dir, "count"), "utf8").trim()),
      args: (n) => readFileSync(join(dir, `args.${n}`), "utf8"),
    }
  }
  const opts = (bin) => ({
    bin,
    cwd: tmpdir(),
    model: "sonnet",
    timeoutMs: 30_000,
    systemPrompt: "you are a runner",
    prompt: "how many orgs?",
    retryDelayMs: 0,
  })

  // The shape below is COPIED FROM THE REAL CLI (v2.1.216): an API failure is a
  // `result` event with is_error + api_error_status and a POPULATED `result`
  // string. Assuming it exited silently is exactly the mistake that made the
  // first cut of this retry inert for the failure it was written for.
  const apiError = (status, msg) =>
    `echo '{"type":"result","subtype":"success","is_error":true,"api_error_status":${status},"result":"${msg}","session_id":"sess-abc"}'\nexit 1`

  it("does not repeat a single-job prompt when the provider lost the session", async () => {
    const fake = fakeClaude(
      apiError(529, "API Error: 529 Overloaded").replace(',"session_id":"sess-abc"', ""),
    )
    const out = await runAgent(claudeCode, { ...opts(fake.bin), requireSessionForRetry: true })
    expect(out.ok).toBe(false)
    expect(fake.attempts()).toBe(1)
  })

  it("resumes the session after a transient API error instead of losing the run", async () => {
    // The field failure: `API Error: 529 Overloaded` five minutes into a review.
    const fake = fakeClaude(`
if [ "$n" = 1 ]; then
  echo '{"type":"system","session_id":"sess-abc"}'
  ${apiError(529, "API Error: 529 Overloaded")}
fi
echo '{"type":"result","result":"<answer>{\\"body_md\\":\\"32%\\"}</answer>"}'
`)
    const out = await runAgent(claudeCode, opts(fake.bin))
    expect(out.ok).toBe(true)
    expect(out.answer.body_md).toBe("32%")
    expect(fake.attempts()).toBe(2)
    // Resumed, not restarted: the five minutes of work already done survives.
    expect(fake.args(2)).toContain("--resume")
    expect(fake.args(2)).toContain("sess-abc")
  }, 30_000)

  it("does NOT retry a 4xx — a wrong model name fails identically twice", async () => {
    // Real capture: `--model bogus-model-xyz` → api_error_status 404, exit 1.
    const fake = fakeClaude(
      apiError(404, "There is an issue with the selected model (bogus-model-xyz)."),
    )
    const out = await runAgent(claudeCode, opts(fake.bin))
    expect(out.ok).toBe(false)
    expect(out.error).toMatch(/selected model/)
    expect(fake.attempts()).toBe(1) // no sleep, no second spawn
  }, 30_000)

  it("does NOT retry a spawn failure — a missing binary is not a busy service", async () => {
    const out = await runAgent(claudeCode, opts("/nonexistent/claude"))
    expect(out.ok).toBe(false)
    expect(out.error).toMatch(/ENOENT/)
  }, 30_000)

  it("an error run is never salvaged — the asker must not get 'API Error: 529' as an answer", async () => {
    const fake = fakeClaude(apiError(529, "API Error: 529 Overloaded"))
    const out = await runAgent(claudeCode, opts(fake.bin))
    expect(out.ok).toBe(false)
    expect(out.error).toContain("529")
    expect(fake.attempts()).toBe(2) // bounded at one retry
  }, 30_000)

  it("takes a valid block even when the process exits nonzero after emitting it", async () => {
    const fake = fakeClaude(`
echo '{"type":"result","result":"<answer>{\\"body_md\\":\\"the work got done\\"}</answer>"}'
exit 1
`)
    const out = await runAgent(claudeCode, opts(fake.bin))
    expect(out.ok).toBe(true)
    expect(out.answer.body_md).toBe("the work got done")
  }, 30_000)

  it("does NOT retry a timeout — that's the owner's signal, not a busy service", async () => {
    // `exec`, so the SIGTERM the runner sends on timeout reaches the sleeper itself. Without
    // it the signal killed `sh` and the orphaned `sleep` kept stdout open, so the run only
    // ended when sleep did — ten seconds for a test about a half-second timeout.
    const fake = fakeClaude(`exec sleep 10`)
    const out = await runAgent(claudeCode, { ...opts(fake.bin), timeoutMs: 500 })
    expect(out.ok).toBe(false)
    expect(out.error).toBe("timed out")
    expect(fake.attempts()).toBe(1)
  }, 30_000)

  it("re-sends the system prompt on every resume — --resume does not carry it", async () => {
    // Verified against the real CLI: a turn started with --resume runs WITHOUT
    // the original --append-system-prompt. Without this, the retry and the nudge
    // both judge the model against a contract it can no longer see.
    const fake = fakeClaude(`
if [ "$n" = 1 ]; then
  echo '{"type":"system","session_id":"sess-abc"}'
  ${apiError(529, "API Error: 529 Overloaded")}
fi
echo '{"type":"result","result":"<answer>{\\"body_md\\":\\"ok\\"}</answer>"}'
`)
    await runAgent(claudeCode, opts(fake.bin))
    expect(fake.args(2)).toContain("--resume")
    expect(fake.args(2)).toContain("--append-system-prompt")
    expect(fake.args(2)).toContain("you are a runner") // the manifest
    expect(fake.args(2)).toContain("<answer>") // and the output contract
  }, 30_000)

  it("the nudge carries the system prompt too", async () => {
    const fake = fakeClaude(`
echo '{"type":"system","session_id":"sess-x"}'
echo '{"type":"result","result":"prose, no block"}'
`)
    await runAgent(claudeCode, opts(fake.bin))
    expect(fake.args(2)).toContain("--resume")
    expect(fake.args(2)).toContain("--append-system-prompt")
  }, 30_000)

  it("retries from scratch when the run died before a session id existed", async () => {
    const fake = fakeClaude(`
if [ "$n" = 1 ]; then exit 1; fi
echo '{"type":"result","result":"<answer>{\\"body_md\\":\\"ok\\"}</answer>"}'
`)
    const out = await runAgent(claudeCode, opts(fake.bin))
    expect(out.ok).toBe(true)
    expect(fake.args(2)).not.toContain("--resume")
    expect(fake.args(2)).toContain("how many orgs?")
  }, 30_000)

  it("does NOT retry a run that produced output — that's the nudge/salvage path", async () => {
    const fake = fakeClaude(`
echo '{"type":"system","session_id":"sess-x"}'
echo '{"type":"result","result":"here is prose but no block"}'
`)
    const out = await runAgent(claudeCode, opts(fake.bin))
    expect(out.ok).toBe(true) // salvaged
    expect(out.answer.body_md).toBe("here is prose but no block")
    expect(fake.attempts()).toBe(2) // the original run + the nudge, not a retry
    expect(fake.args(2)).toContain("--resume")
  }, 30_000)
})

describe("output contract", () => {
  it("the contract still demands the block, and no longer forbids the file channel", () => {
    // Weak by nature — it greps a prompt — so it asserts only the two things a
    // future edit could silently invert. The block is still mandatory...
    expect(OUTPUT_CONTRACT).toMatch(/FINAL message MUST END/i)
    // ...and the old "do NOT write it to a file" rule is GONE: it was what made
    // a 107KB page unrecoverable, since re-emitting it inline never fit.
    expect(OUTPUT_CONTRACT).not.toMatch(/do NOT write it to a file/i)
    expect(
      parseAnswer('<answer>{"body_md":"x","artifact":{"title":"t","path":"p.html"}}</answer>')
        .answer.artifact,
    ).toEqual({ title: "t", path: "p.html" })
  })
})

// A mock of the three-fetcher `api` contract, backed by an in-memory catalog of
// { [id]: { [version]: { entry, files: {path: bytes} } } } for bundles and
// { [id]: { [version]: "source" } } for single-file notes.
describe("skills", () => {
  const mockApi = (bundles = {}, notes = {}) => ({
    outline: async (id, version) => {
      const v = bundles[id]?.[version]
      if (!v) throw new Error("no version")
      return {
        entry: v.entry,
        pages: Object.keys(v.files).map((path) => ({ path, type: "text/plain" })),
      }
    },
    file: async (id, path, version) => bundles[id][version].files[path],
    content: async (id, version) => {
      const s = notes[id]?.[version]
      if (s == null) throw new Error("no note")
      return s
    },
  })

  describe("skillNameFrom + skillSlug", () => {
    it("slugs to a filesystem-safe stem, null when nothing survives", () => {
      expect(skillSlug("Chart Style!")).toBe("Chart-Style")
      expect(skillSlug("a/../b")).toBe("a-..-b")
      expect(skillSlug("***")).toBeNull()
    })
  })

  describe("materializeSkills", () => {
    it("a failed skill is non-fatal: ok:false, the rest still materialize", async () => {
      const api = mockApi({
        ok1: { 1: { entry: "SKILL.md", files: { "SKILL.md": "---\nname: good\n---\n" } } },
      })
      const root = mkdtempSync(join(tmpdir(), "skills-"))
      const cat = await materializeSkills(
        api,
        [
          { id: "missing", version: 9 },
          { id: "ok1", version: 1 },
        ],
        root,
      )
      expect(cat[0]).toMatchObject({ id: "missing", ok: false })
      expect(cat[1]).toMatchObject({ id: "ok1", dir: "good", ok: true })
    })

    it("rejects a claimed Skill bundle that omits its root SKILL.md", async () => {
      const api = mockApi({
        bad: { 1: { entry: "SKILL.md", files: { "references/only.md": "not a skill" } } },
      })
      const root = mkdtempSync(join(tmpdir(), "skills-"))
      const [result] = await materializeSkills(api, [{ id: "bad", version: 1 }], root)
      expect(result).toMatchObject({ id: "bad", ok: false })
      expect(existsSync(join(root, "bad"))).toBe(false)
    })

    it("atomically replaces a skill and rejects paths outside its directory", () => {
      const root = mkdtempSync(join(tmpdir(), "skills-"))
      writeSkill(root, "safe", new Map([["SKILL.md", "old"]]))
      expect(() =>
        writeSkill(
          root,
          "safe",
          new Map([
            ["SKILL.md", "new"],
            ["../escape", "bad"],
          ]),
        ),
      ).toThrow(/unsafe skill path/)
      expect(readFileSync(join(root, "safe", "SKILL.md"), "utf8")).toBe("old")

      const next = new Map([
        ["references/readme.md", "ref"],
        ["SKILL.md", "new"],
      ])
      expect(writeSkill(root, "safe", next)).toBe(skillDigest(next))
      expect(readFileSync(join(root, "safe", "SKILL.md"), "utf8")).toBe("new")
    })
  })
})

describe("the runner command", () => {
  const bin = join(import.meta.dirname, "..", "bin", "derive.js")
  const run = (...args) =>
    spawnSync(process.execPath, [bin, ...args], {
      encoding: "utf8",
      env: { ...process.env, DERIVE_TOKEN: "" },
    })

  it("points every retired Context form at the agent runner in one line", () => {
    for (const args of [
      ["runner", "serve", "ctx_abc"],
      ["runner", "serve", "--context", "ctx_abc"],
      ["runner", "run", "dkrun_abc"],
      ["runner", "run", "dksess_abc"],
      ["runner", "doctor"],
      ["runner", "install"],
      ["context", "push"],
      ["agent", "dev"],
      ["workflow", "run"],
    ]) {
      const out = run(...args)
      expect(out.status, args.join(" ")).toBe(1)
      expect(out.stderr.trim().split("\n"), args.join(" ")).toHaveLength(1)
      expect(out.stderr).toContain("derive runner serve --agent <id>")
    }
  })

  it.each([
    "MISSING",
    "REPLACED",
  ])("derive connect provisions two computers without starting idle guests, then recovers with %s tools", {
    timeout: 45000,
  }, async (condition) => {
    const dir = mkdtempSync(join(tmpdir(), "derive-host-"))
    const trace = join(dir, "calls")
    const env = { HOME: dir, PATH: `${dir}:${process.env.PATH}`, TRACE: trace }
    const command = (name, script) =>
      writeFileSync(
        join(dir, name),
        `#!/bin/sh
set -eu
echo "${name} $*" >> "$TRACE"
${script}
`,
        { mode: 0o755 },
      )
    command("open", "")
    command("xdg-open", "")
    command("loginctl", "echo yes")
    command("systemctl", `if test "$2" = is-active; then test -z "\${INACTIVE-}"; fi`)
    command("systemd-notify", "")
    writeFileSync(join(dir, "ortam"), readFileSync(new URL("./ortam.cjs", import.meta.url)), {
      mode: 0o755,
    })
    const agents = [
      { id: "ag_a", computer: null },
      { id: "ag_b", computer: null },
      { id: "ag_c", computer: `derive-ag_c@${"c".repeat(32)}` },
    ]
    const job = { id: "job_x", agent_id: "ag_b", started_at: "2026-01-02T03:04:05.000Z" }
    const requests = []
    let scans = 0,
      pairings = 0,
      polls = 0,
      revoked = false,
      reports = 0
    const hostToken = () => `dkhost_${String(pairings).repeat(64)}`
    const server = createServer(async (req, res) => {
      let raw = ""
      for await (const chunk of req) raw += chunk
      res.setHeader("content-type", "application/json")
      if (req.url === "/v1/ortam/connect") {
        if (req.method === "POST" && !req.headers.authorization && JSON.parse(raw).name) {
          pairings++
          revoked = false
          return res.writeHead(201).end(
            JSON.stringify({
              token: hostToken(),
              code: "ABCDEF123456",
              expires_at: new Date(Date.now() + 60000).toISOString(),
            }),
          )
        }
        if (revoked || req.headers.authorization !== `Bearer ${hostToken()}`)
          return res.writeHead(403).end()
        return res.end(
          JSON.stringify(
            ++polls === 1
              ? { state: "pending" }
              : {
                  state: "connected",
                  id: "h",
                  workspace_id: "ws",
                  workspace_name: "Lab",
                  creator_id: "me",
                },
          ),
        )
      }
      if (req.url.endsWith("/report") && req.headers.authorization === "Bearer dkjob_fixture") {
        reports++
        return res.end("{}")
      }
      if (
        req.headers.authorization !== `Bearer ${hostToken()}` ||
        req.headers["x-derive-workspace"] !== "ws"
      )
        return res.writeHead(401).end()
      if (req.url === "/v1/ortam/agents") {
        if (++scans === 1) return res.writeHead(503).end()
        if (scans === 3 || scans > 5) {
          revoked = true
          return res.writeHead(403).end()
        }
        return res.end(JSON.stringify({ agents }))
      }
      const agent = agents.find((a) => req.url === `/v1/ortam/agents/${a.id}/pull`)
      if (agent) {
        const { computer } = JSON.parse(raw)
        if (scans === 2) return res.writeHead(503).end()
        requests.push(computer)
        agent.computer = computer
        const work = agent.id === "ag_b" && scans === 5
        return res.end(
          JSON.stringify({ jobs: work ? [{ ...job, job_token: "dkjob_fixture" }] : [] }),
        )
      }
      if (req.url === "/v1/ortam/jobs/job_x")
        return res.end(JSON.stringify({ ...job, status: "succeeded" }))
      res.writeHead(404).end()
    })
    let expired = false
    const previous = createServer((req, res) => {
      if (req.headers.authorization !== `Bearer ${hostToken()}`) return res.writeHead(401).end()
      if (expired) return res.writeHead(403).end()
      res.end(JSON.stringify({ state: "pending" }))
    })
    await new Promise((resolve) => previous.listen(0, "127.0.0.1", resolve))
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
    try {
      const url = `http://127.0.0.1:${server.address().port}`
      const args = [bin, "connect", "--server", url]
      for (const [extra, mock] of [
        [["--mock"], "0"],
        [[], "1"],
      ]) {
        const result = spawnSync(process.execPath, [...args, ...extra], {
          env: { ...env, RUNNER_MOCK: mock },
          encoding: "utf8",
          timeout: 2000,
        })
        expect(result.stderr).toContain("real jobs")
      }
      const execute = (args, extra = {}) =>
        new Promise((resolve) => {
          const proc = spawn(process.execPath, args, {
            env: { ...env, RUNNER_POLL_MS: "500", ...extra },
            timeout: 12000,
          })
          let output = ""
          for (const stream of [proc.stdout, proc.stderr])
            stream.on("data", (chunk) => {
              output += chunk
            })
          proc.on("close", (status) => resolve({ status, output }))
        })
      const file = join(dir, ".config", "derive", "host.json")
      const unit = join(dir, ".config", "systemd", "user", "derive-ortam.service")
      mkdirSync(join(dir, ".config", "systemd", "user"), { recursive: true })
      writeFileSync(unit, "[Service]\nExecStart=/usr/bin/true")
      expect((await execute(args)).status).toBe(1)
      expect(readFileSync(unit, "utf8")).toContain("/usr/bin/true")
      expect(pairings).toBe(0)
      rmSync(unit)
      const outdated = await execute(args, { ORTAM_TEST_VERSION: "0.18.0" })
      expect(outdated.status).toBe(1)
      expect(outdated.output).toContain("Ortam 0.21")
      expect(pairings).toBe(0)
      const other = `http://127.0.0.1:${previous.address().port}`
      const expires_at = new Date(Date.now() + 60000).toISOString()
      mkdirSync(join(dir, ".config", "derive"))
      writeFileSync(
        file,
        JSON.stringify({ server: other, token: hostToken(), code: "0011AA223344", expires_at }),
        { mode: 0o600 },
      )
      const pending = await execute(args)
      expect(pending.status).toBe(1)
      expect(pending.output).toContain("pending")
      expect(pending.output).toContain(expires_at)
      expect(pending.output).toContain(other)
      expect(pending.output).not.toContain("0011-AA22-3344")
      expect(pairings).toBe(0)
      expired = true
      const first = await execute(args, { INTERRUPT: "1" })
      expect(first.output).toContain(`${url}/settings/machines`)
      expect(first.output).toContain("ABCD-EF12-3456")
      expect(first.output).not.toContain(hostToken())
      expect(first.status, first.output).toBe(1)
      expect(first.output).toContain("ortam exec")
      const inactive = await execute(args, { INACTIVE: "1" })
      expect(inactive.status).toBe(1)
      expect(inactive.output).toContain("is-active")
      expect(statSync(file).mode & 0o777).toBe(0o600)
      expect(readFileSync(file, "utf8")).toContain(hostToken())
      expect((await execute(args, { WRONG_ID: "c".repeat(32) })).status).toBe(1)
      const rerun = await execute(args)
      expect(rerun.status, rerun.output).toBe(0)
      expect(rerun.output).toContain("Lab")
      expect(rerun.output).not.toContain("ABCD-EF12-3456")
      expect(pairings).toBe(1)
      const service = readFileSync(unit, "utf8")
      expect(service).toContain("KillMode=process")
      expect(service).toContain("/bin/bash -lc")
      expect(service).toContain("Type=notify")
      expect(service).not.toContain(hostToken())
      const runHost = (extra) => execute([join(import.meta.dirname, "../src/host.js"), file], extra)
      const wrongStorage = await runHost({ WRONG_ID: "c".repeat(32) })
      expect(wrongStorage.status).toBe(2)
      expect(readFileSync(trace, "utf8")).not.toContain("systemd-notify --ready")
      const stopped = await runHost()
      expect(stopped.status, stopped.output).toBe(1)
      expect(stopped.output).toContain("derive connect")
      expect(scans).toBe(3)
      expect((await execute(args)).status).toBe(0)
      expect(pairings).toBe(2)
      const original = JSON.parse(readFileSync(file, "utf8")).pin
      const second = await runHost({ [condition]: original })
      expect(second.status, second.output).toBe(1)
      expect(second.output).toContain("job_x succeeded")
      expect(scans).toBe(6)
      expect(requests).toHaveLength(4)
      expect(requests.some((p) => p.startsWith("derive-ag_c@"))).toBe(false)
      expect(reports).toBe(1)
      for (const { id } of agents.slice(0, 2))
        expect(requests.filter((p) => p === `derive-${id}@${"a".repeat(32)}`)).toHaveLength(2)
      const calls = readFileSync(trace, "utf8")
      expect(calls.match(/save derive-tools-[a-f0-9]+@b{32}/g)).toHaveLength(4)
      expect(calls.match(/created derive-ag_a/g)).toHaveLength(1)
      expect(calls.match(/created derive-ag_b/g)).toHaveLength(1)
      expect(calls.match(/create derive-tools-[a-f0-9]+/g)).toHaveLength(1)
      expect(calls.match(/up derive-tools-[a-f0-9]+@b{32}/g)).toHaveLength(1)
      expect(calls).toContain("loginctl enable-linger")
      expect(calls).toContain("systemctl --user enable derive-ortam.service")
      expect(calls).toContain("systemctl --user is-active")
      expect(calls).toContain("systemd-notify --ready")
      expect(calls).not.toContain("dkhost_")
      expect(calls.match(/up derive-ag/g)).toHaveLength(1)
      expect(calls).toContain("up derive-ag_b@")
      expect(calls).toContain("work")
      const lost = await execute(args, { MISSING: original, NO_RECEIPT: "1" })
      const attempted = /ortam inspect (derive-tools-[a-f0-9]+) --live/.exec(lost.output)?.[1]
      expect(attempted, lost.output).toMatch(/^derive-tools-/)
      expect(original).not.toContain(attempted)
      const conflict = await execute(args)
      expect(conflict.status).toBe(1)
      expect(conflict.output).toContain(`ortam inspect ${attempted} --live`)
      expect(conflict.output).toContain("ortam delete")
      rmSync(join(dir, attempted))
      expect((await execute(args)).status).toBe(0)
      expect(JSON.parse(readFileSync(file, "utf8")).pin).toBe(`${attempted}@${"b".repeat(32)}`)
      const retry = readFileSync(trace, "utf8").slice(calls.length)
      expect(retry.match(/create derive-tools-[a-f0-9]+/g)).toEqual(
        Array(3).fill(`create ${attempted}`),
      )
      const removed = JSON.parse(readFileSync(file, "utf8")).pin
      const interrupted = await execute(args, { MISSING: removed, INTERRUPT: "1" })
      expect(interrupted.status).toBe(1)
      const installing = JSON.parse(readFileSync(file, "utf8")).installing
      expect(installing).toContain("@")
      const rebuilt = await execute(args, { MISSING: installing })
      expect(rebuilt.status, rebuilt.output).toBe(0)
      expect(JSON.parse(readFileSync(file, "utf8")).pin).not.toBe(installing)
      const installed = JSON.parse(readFileSync(file, "utf8")).pin
      const failed = await execute(args, { MISSING: installed, DIAGNOSTIC: "1" })
      expect(failed.status).toBe(1)
      expect(failed.output).toContain("no space left on device")
      const both = await execute(args, { DIAGNOSTIC: "1", STOP_FAIL: "1" })
      expect(both.status).toBe(1)
      expect(both.output).toContain("no space left on device")
      expect(both.output).toContain("ortam stop unconfirmed")
    } finally {
      previous.close()
      server.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("binds once, wakes the same computer, and requires a confirmed job outcome", async () => {
    const dir = mkdtempSync(join(tmpdir(), "derive-ortam-"))
    const ref = `derive-ag_1@${"1".repeat(32)}`
    const trace = join(dir, "trace")
    const fake = join(dir, "ortam")
    writeFileSync(fake, readFileSync(new URL("./ortam.cjs", import.meta.url)), { mode: 0o755 })
    let computer = null
    let done = true
    let failure
    const pulls = []
    const server = createServer(async (req, res) => {
      let raw = ""
      for await (const part of req) raw += part
      const body = raw ? JSON.parse(raw) : null
      const job = { id: "job_x", agent_id: "ag_1", started_at: "2026-01-02T03:04:05.000Z" }
      res.setHeader("content-type", "application/json")
      if (req.url.startsWith("/v1/agent/inbox"))
        return res.end(JSON.stringify({ agent: { id: "ag_1", machine: "owner", computer } }))
      if (req.url.endsWith("/pull")) {
        pulls.push(body)
        computer = body.computer
        return res.end(
          JSON.stringify({ jobs: computer ? [{ ...job, job_token: "dkjob_fixture" }] : [] }),
        )
      }
      if (req.url.endsWith("/report")) {
        if (body.status === "failed") failure = body
        return res.end(JSON.stringify({ job: { ...job, status: failure ? "failed" : "running" } }))
      }
      if (req.url === "/v1/jobs/job_x")
        return res.end(
          JSON.stringify({ ...job, status: failure ? "failed" : done ? "succeeded" : "running" }),
        )
      res.writeHead(404).end()
    })
    await new Promise((r) => server.listen(0, "127.0.0.1", r))
    let errors = ""
    const once = (mode = "") =>
      new Promise((resolve) => {
        const proc = spawn(
          process.execPath,
          [
            bin,
            "runner",
            "once",
            "--agent",
            "ag_1",
            "--ortam-from",
            "tools",
            "--server",
            `http://127.0.0.1:${server.address().port}`,
          ],
          {
            env: {
              PATH: `${dir}:${process.env.PATH}`,
              HOME: dir,
              TRACE: trace,
              MODE: mode,
              REF: ref,
              DERIVE_TOKEN: "controller-only",
            },
          },
        )
        proc.stderr.on("data", (chunk) => {
          errors += chunk
        })
        proc.on("close", resolve)
      })
    try {
      expect(await once()).toBe(0)
      expect(pulls).toEqual([{ computer: ref, limit: 1 }])
      expect(await once("old")).toBe(1)
      expect(pulls).toHaveLength(1)
      done = false
      expect(await once()).toBe(2)
      const calls = readFileSync(trace, "utf8")
      expect(calls.match(/fork tools@b{32}/g)).toHaveLength(1)
      expect(calls.match(/dispatched/g)).toHaveLength(2)
      expect(calls).toContain(`up ${ref}`)
      expect(await once("busy")).toBe(1)
      expect(failure).toMatchObject({ retryable: false, body_md: expect.stringMatching(/busy/) })
      computer = null
      errors = ""
      expect(await once("partial")).toBe(1)
      expect(errors).toContain(`ortam inspect ${ref} --live`)
      expect(computer).toBeNull()
    } finally {
      server.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("--no-local-login is a switch: last on the line, or before another flag", async () => {
    // A server with one job and no stored model account: an opted-out runner must fail the
    // job plainly instead of spending this machine's own model login.
    const reports = []
    const harness = join(mkdtempSync(join(tmpdir(), "runner-version-")), "claude")
    writeFileSync(harness, "#!/bin/sh\nprintf '1.0.0\\n'\n")
    chmodSync(harness, 0o755)
    const server = createServer((req, res) => {
      let body = ""
      req.on("data", (c) => {
        body += c
      })
      req.on("end", () => {
        res.setHeader("content-type", "application/json")
        if (req.url.endsWith("/pull"))
          return res.end(
            JSON.stringify({
              jobs: [{ id: "job_1", started_at: "2026-01-01T00:00:00.000Z", messages: [] }],
            }),
          )
        if (req.url.includes("/account")) return res.end(JSON.stringify({ credential: null }))
        if (req.url.endsWith("/report")) reports.push(JSON.parse(body))
        res.end("{}")
      })
    })
    await new Promise((r) => server.listen(0, "127.0.0.1", r))
    const url = `http://127.0.0.1:${server.address().port}`
    const once = (...extra) =>
      new Promise((resolve) => {
        const p = spawn(
          process.execPath,
          [bin, "runner", "once", "--agent", "ag_1", "--token", "dk_agt_x", "--server", url]
            .concat(["--claude-bin", harness])
            .concat(extra),
          { env: { ...process.env, DERIVE_TOKEN: "", RUNNER_LOCAL_LOGIN: "" } },
        )
        p.on("exit", resolve)
      })
    try {
      for (const extra of [["--no-local-login"], ["--no-local-login", "--cwd", tmpdir()]]) {
        reports.length = 0
        expect(await once(...extra)).toBe(1)
        expect(reports.at(-1), extra.join(" ")).toMatchObject({ status: "failed" })
        expect(reports.at(-1).body_md, extra.join(" ")).toMatch(/no claude-code account/)
      }
    } finally {
      server.close()
    }
  })

  it("reads the agent key from --token-file, flags first, keeping it out of the process list", () => {
    const d = mkdtempSync(join(tmpdir(), "runner-token-"))
    const file = join(d, "key")
    writeFileSync(file, "dk_agt_from_file\n")
    expect(loadJobRunnerConfig({}, { agent: "ag_1", "token-file": file }).token).toBe(
      "dk_agt_from_file",
    )
    expect(
      loadJobRunnerConfig({ DERIVE_TOKEN: "dk_agt_env" }, { agent: "ag_1", "token-file": file })
        .token,
    ).toBe("dk_agt_from_file")
    expect(() => loadJobRunnerConfig({}, { agent: "ag_1", "token-file": join(d, "none") })).toThrow(
      /--token-file/,
    )
  })
})

describe("cloud sessions", () => {
  it("--here pushes this branch and hands the cloud task the repository at it", async () => {
    const root = mkdtempSync(join(tmpdir(), "derive-here-"))
    const bare = join(root, "origin.git")
    const work = join(root, "widgets")
    const git = (cwd, ...args) => execSync(`git ${args.join(" ")}`, { cwd, stdio: "pipe" })
    git(root, "init", "-q", "--bare", bare)
    git(root, "init", "-q", "-b", "main", work)
    // The checkout's origin is on GitHub; pushes land in a local bare repository instead.
    git(work, "remote", "add", "origin", "https://github.com/acme-dev/widgets.git")
    git(work, "config", `url.${bare}.pushInsteadOf`, "https://github.com/acme-dev/widgets.git")
    git(
      work,
      "-c",
      "user.email=a@b",
      "-c",
      "user.name=a",
      "commit",
      "-q",
      "--allow-empty",
      "-m",
      "x",
    )
    git(work, "checkout", "-q", "-b", "fix-copy")
    const sent = []
    const api = async (path, { body } = {}) => {
      if (path === "/v1/agents")
        return { agents: [{ id: "ag_1", name: "Coding", machine: "derive", provider: "codex" }] }
      sent.push(body)
      return { id: "job_abcdef123456" }
    }
    const cwd = process.cwd()
    process.chdir(work)
    try {
      writeFileSync(join(work, "README"), "x")
      git(work, "add", "README")
      // Work not yet committed stays on the laptop, and the command says so.
      await expect(
        sessionCommand("run", ["Coding", "Fix the copy"], { here: "true" }, api, { log: () => {} }),
      ).rejects.toThrow(/commit your changes first/)
      git(work, "-c", "user.email=a@b", "-c", "user.name=a", "commit", "-q", "-m", "wip")
      const log = console.log
      console.log = () => {}
      try {
        await sessionCommand("run", ["Coding", "Fix the copy"], { here: "true" }, api, {
          log: () => {},
        })
      } finally {
        console.log = log
      }
    } finally {
      process.chdir(cwd)
    }
    expect(sent).toEqual([
      { agent_id: "ag_1", instruction: "Fix the copy", repo: "acme-dev/widgets@fix-copy" },
    ])
    expect(git(bare, "rev-parse", "fix-copy").toString().trim()).toBe(
      git(work, "rev-parse", "HEAD").toString().trim(),
    )
  })

  it("a session's harness command rides the private env file, so a long instructions page never reaches tmux", async () => {
    // Observed on a Derive machine: a 20 KB --append-system-prompt made tmux refuse the
    // session with "command too long", and the task failed before the harness started.
    const systemPrompt = "x".repeat(40_000)
    let newSession = null
    let envFile = null
    const tmux = (cmd, ...args) => {
      if (cmd === "new-session") {
        newSession = args
        envFile = readFileSync(args[args.length - 1], "utf8")
        return { status: 0, stdout: "", stderr: "" }
      }
      if (cmd === "has-session") return { status: 1, stdout: "" }
      return { status: 0, stdout: "", stderr: "" }
    }
    const ended = await runSession(
      {
        bin: "claude",
        args: ["--append-system-prompt", systemPrompt, "it's a 'quoted' prompt"],
        cwd: tmpdir(),
        env: { CLAUDE_CODE_OAUTH_TOKEN: "tok" },
      },
      { pollMs: 1, tmux },
    )
    expect(ended).toBe("exited")
    expect(newSession.join(" ").length).toBeLessThan(1_000)
    expect(newSession.join(" ")).not.toContain(systemPrompt)
    expect(envFile).toContain("export CLAUDE_CODE_OAUTH_TOKEN='tok'")
    expect(envFile).toContain("DERIVE_SESSION_COMMAND=")
    expect(envFile).not.toMatch(/export DERIVE_SESSION_COMMAND/)
    // The command the wrapper evals reproduces the exact argv, quoting included.
    const line = envFile.split("\n").find((l) => l.startsWith("DERIVE_SESSION_COMMAND="))
    const argv = execSync(`${line}; eval "printf '%s\\0' $DERIVE_SESSION_COMMAND"`, {
      shell: "/bin/sh",
    })
      .toString()
      .split("\0")
      .slice(0, -1)
    expect(argv).toEqual([
      "claude",
      "--append-system-prompt",
      systemPrompt,
      "it's a 'quoted' prompt",
    ])
  })

  it("a session parks once nobody types and its screen stops changing, even with a dropped client listed", async () => {
    let clock = 1_000_000
    let screen = "working 1s"
    const tmux = (cmd, ...args) => {
      if (cmd === "has-session") return { status: 0, stdout: "" }
      // A connection that dropped an hour ago is still listed, with its last keystroke then.
      if (cmd === "list-clients") return { status: 0, stdout: `${(clock - 3_600_000) / 1000}\n` }
      if (cmd === "capture-pane") return { status: 0, stdout: screen }
      return { status: 0, stdout: "", stderr: "", args }
    }
    const ticks = []
    const ended = runSession(
      { bin: "codex", args: [], cwd: tmpdir(), env: {} },
      {
        idleMs: 60_000,
        pollMs: 1,
        tmux,
        now: () => {
          clock += 10_000
          ticks.push(clock)
          // The harness works (the screen changes) for the first few polls, then waits.
          if (ticks.length < 6) screen = `working ${ticks.length}s`
          return clock
        },
      },
    )
    expect(await ended).toBe("idle")
    // Idle counts from the last change on screen, not from the dropped client's listing.
    expect(ticks.length).toBeGreaterThan(6)
  })

  it("a task's checkout reaches GitHub with the renewed token, through git and gh alike", () => {
    const root = mkdtempSync(join(tmpdir(), "derive-repo-"))
    const bare = join(root, "origin.git")
    execSync(`git init -q --bare ${bare}`)
    const seed = join(root, "seed")
    execSync(`git init -q -b main ${seed}`)
    execSync(`git -C ${seed} -c user.email=a@b -c user.name=a commit -q --allow-empty -m first`)
    execSync(`git -C ${seed} push -q ${bare} main`)
    // GitHub, as this test reaches it: the bare repository stands in for the remote.
    const config = join(root, "gitconfig")
    writeFileSync(
      config,
      `[url "${bare}"]\n\tinsteadOf = https://github.com/acme-dev/widgets.git\n`,
    )
    const tools = join(root, "tools")
    mkdirSync(tools)
    writeFileSync(join(tools, "gh"), '#!/bin/sh\necho "gh sees $GH_TOKEN"\n', { mode: 0o755 })
    const before = { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL }
    process.env.PATH = `${tools}:${process.env.PATH}`
    process.env.GIT_CONFIG_GLOBAL = config
    try {
      const secrets = mkdtempSync(join(tmpdir(), "derive-git-"))
      const tokenFile = join(secrets, "token")
      const { dir, env } = prepareRepo(
        { repo: "acme-dev/widgets", ref: "main", token: "first-token" },
        { cwd: root, firstTurn: true, tokenFile },
      )
      expect(existsSync(join(dir, ".git"))).toBe(true)
      const gh = () =>
        execSync("gh auth status", { env: { ...process.env, ...env }, encoding: "utf8" }).trim()
      expect(gh()).toBe("gh sees first-token")
      // Git asks the checkout's helper first for any github.com URL; it answers only for the
      // task's repository and leaves the rest to the git.read helper.
      const fill = (path) =>
        execSync("git credential fill", {
          cwd: dir,
          env: { ...process.env, ...env, GIT_TERMINAL_PROMPT: "0" },
          input: `protocol=https\nhost=github.com\npath=${path}\n\n`,
          encoding: "utf8",
          stdio: ["pipe", "pipe", "ignore"],
        })
      expect(fill("acme-dev/widgets.git")).toContain("password=first-token")
      expect(() => fill("acme-dev/other.git")).toThrow()
      // The runner renews the token in place; the harness's gh picks it up without a restart.
      writeFileSync(tokenFile, "renewed-token")
      expect(gh()).toBe("gh sees renewed-token")
      // An agent whose environment binds its own GH_TOKEN keeps posting from that account:
      // git still checks out with the task's token, but gh is left to the bound one.
      const own = prepareRepo(
        { repo: "acme-dev/widgets", ref: "main", token: "task-token" },
        { cwd: root, firstTurn: false, tokenFile, ownGhToken: true },
      )
      expect(own.env.PATH).toBeUndefined()
      expect(
        execSync("gh auth status", {
          env: { ...process.env, ...own.env, GH_TOKEN: "own-token" },
          encoding: "utf8",
        }).trim(),
      ).toBe("gh sees own-token")
    } finally {
      process.env.PATH = before.PATH
      if (before.GIT_CONFIG_GLOBAL === undefined) delete process.env.GIT_CONFIG_GLOBAL
      else process.env.GIT_CONFIG_GLOBAL = before.GIT_CONFIG_GLOBAL
    }
  })

  it("on a shared box, each task works in its own worktree and keeps it for follow-ups", () => {
    const root = mkdtempSync(join(tmpdir(), "derive-box-"))
    const bare = join(root, "origin.git")
    execSync(`git init -q --bare ${bare}`)
    const seed = join(root, "seed")
    execSync(`git init -q -b main ${seed}`)
    execSync(`git -C ${seed} -c user.email=a@b -c user.name=a commit -q --allow-empty -m first`)
    execSync(`git -C ${seed} push -q ${bare} main`)
    const config = join(root, "gitconfig")
    writeFileSync(
      config,
      `[url "${bare}"]\n\tinsteadOf = https://github.com/acme-dev/widgets.git\n`,
    )
    const before = process.env.GIT_CONFIG_GLOBAL
    process.env.GIT_CONFIG_GLOBAL = config
    try {
      const work = join(root, "work")
      mkdirSync(work)
      const checkout = (task) =>
        prepareRepo(
          { repo: "acme-dev/widgets", ref: "main", token: "t" },
          {
            cwd: work,
            firstTurn: true,
            tokenFile: join(mkdtempSync(join(tmpdir(), "g-")), "t"),
            task,
          },
        ).dir
      const a = checkout("job_a")
      writeFileSync(join(a, "draft.txt"), "draft")
      utimesSync(a, 0, 0)
      writeFileSync(join(a, "draft.txt"), "edited")
      const b = checkout("job_b")
      expect(readFileSync(join(a, "draft.txt"), "utf8")).toBe("edited")
      // Two tasks at once, two folders: one task's edits never reach the other.
      expect(a).not.toBe(b)
      writeFileSync(join(a, "change.txt"), "task a")
      expect(existsSync(join(b, "change.txt"))).toBe(false)
      // A follow-up on task a returns to its own folder with the work in progress.
      expect(checkout("job_a")).toBe(a)
      expect(readFileSync(join(a, "change.txt"), "utf8")).toBe("task a")
    } finally {
      if (before === undefined) delete process.env.GIT_CONFIG_GLOBAL
      else process.env.GIT_CONFIG_GLOBAL = before
    }
  })

  it("checks out the task's branch with the token, since a partial clone fetches blobs then", () => {
    const root = mkdtempSync(join(tmpdir(), "derive-checkout-"))
    const bare = join(root, "origin.git")
    execSync(`git init -q --bare ${bare}`)
    const seed = join(root, "seed")
    execSync(`git init -q -b main ${seed}`)
    execSync(`git -C ${seed} -c user.email=a@b -c user.name=a commit -q --allow-empty -m first`)
    execSync(`git -C ${seed} push -q ${bare} main`)
    // A hook stands in for the credential helper: it records what a checkout's git can see.
    const hooks = join(root, "hooks")
    mkdirSync(hooks)
    const seen = join(root, "seen")
    writeFileSync(
      join(hooks, "post-checkout"),
      `#!/bin/sh\necho "\${DERIVE_GIT_TOKEN_FILE:-none}" >> ${seen}\n`,
      { mode: 0o755 },
    )
    const config = join(root, "gitconfig")
    writeFileSync(
      config,
      `[url "${bare}"]\n\tinsteadOf = https://github.com/acme-dev/widgets.git\n[core]\n\thooksPath = ${hooks}\n`,
    )
    const before = process.env.GIT_CONFIG_GLOBAL
    process.env.GIT_CONFIG_GLOBAL = config
    try {
      const tokenFile = join(mkdtempSync(join(tmpdir(), "g-")), "t")
      const turn = () =>
        prepareRepo(
          { repo: "acme-dev/widgets", ref: "main", token: "t" },
          { cwd: root, firstTurn: true, tokenFile },
        )
      turn() // clones
      writeFileSync(seen, "")
      turn() // reuses the clone and moves it to the task's ref
      const lines = readFileSync(seen, "utf8").trim().split("\n")
      expect(lines).toEqual([tokenFile])
    } finally {
      if (before === undefined) delete process.env.GIT_CONFIG_GLOBAL
      else process.env.GIT_CONFIG_GLOBAL = before
    }
  })

  it("reports no pull request for a turn that stayed on the default branch", async () => {
    const root = mkdtempSync(join(tmpdir(), "derive-pr-"))
    const bare = join(root, "origin.git")
    execSync(`git init -q --bare ${bare}`)
    execSync(`git -C ${bare} symbolic-ref HEAD refs/heads/main`)
    const seed = join(root, "seed")
    execSync(`git init -q -b main ${seed}`)
    execSync(`git -C ${seed} -c user.email=a@b -c user.name=a commit -q --allow-empty -m first`)
    execSync(`git -C ${seed} push -q ${bare} main`)
    const config = join(root, "gitconfig")
    writeFileSync(
      config,
      `[url "${bare}"]\n\tinsteadOf = https://github.com/acme-dev/widgets.git\n`,
    )
    const before = process.env.GIT_CONFIG_GLOBAL
    process.env.GIT_CONFIG_GLOBAL = config
    try {
      const { dir } = prepareRepo(
        { repo: "acme-dev/widgets", ref: "main", token: "t" },
        { cwd: root, firstTurn: true, tokenFile: join(mkdtempSync(join(tmpdir(), "g-")), "t") },
      )
      const asked = []
      const github = async (url) => {
        asked.push(url)
        return {
          ok: true,
          json: async () => [
            {
              number: 7,
              title: "Add the widget",
              html_url: "https://github.com/acme-dev/widgets/pull/7",
            },
          ],
        }
      }
      // main has a pull request of its own (a release into another branch). A review that
      // worked from main did not open it, so the task reports none and never asks GitHub.
      const git = { repo: "acme-dev/widgets", token: "t" }
      expect(await pullRequestFor(git, dir, github)).toBeNull()
      expect(asked).toEqual([])
      // A turn that moved to its own branch reports that branch's pull request.
      execSync(`git -C ${dir} checkout -q -b feature/widget`)
      expect(await pullRequestFor(git, dir, github)).toEqual({
        kind: "pr",
        label: "Add the widget",
        ref: "acme-dev/widgets#7",
        url: "https://github.com/acme-dev/widgets/pull/7",
      })
      expect(asked).toEqual([
        "https://api.github.com/repos/acme-dev/widgets/pulls?state=all&head=acme-dev%3Afeature%2Fwidget",
      ])
    } finally {
      if (before === undefined) delete process.env.GIT_CONFIG_GLOBAL
      else process.env.GIT_CONFIG_GLOBAL = before
    }
  })
})

describe("cloud session SSH transport", () => {
  const bin = join(import.meta.dirname, "..", "bin", "derive.js")
  const fixture = async ({
    access = {},
    hold = false,
    specialPaths = false,
    specialIdentity = false,
  } = {}) => {
    const dir = mkdtempSync(join(tmpdir(), "derive-ssh-test-"))
    const sessionTmp = specialPaths
      ? join(dir, 'private spaces "quote" \\slash %tokens ${UNSET_SSH_VARIABLE}')
      : dir
    mkdirSync(sessionTmp, { recursive: true })
    const configDir = specialIdentity
      ? join(dir, 'identity spaces "quote" \\slash %tokens ${UNSET_SSH_VARIABLE}')
      : dir
    mkdirSync(configDir, { recursive: true })
    const key = join(configDir, "session_ed25519")
    for (const file of [key, join(dir, "ca")]) {
      const made = spawnSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", file])
      expect(made.status).toBe(0)
    }
    const hostKey = readFileSync(join(dir, "ca.pub"), "utf8").trim()
    const knownHosts = join(dir, "known_hosts")
    writeFileSync(knownHosts, "existing-host sentinel\n")
    const record = join(dir, "ssh-record.json")
    const executable = join(dir, "ssh")
    writeFileSync(
      executable,
      `#!${process.execPath}
import { writeFileSync, readFileSync, statSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { resolve } from 'node:path'
const args = process.argv.slice(2)
const option = prefix => args.find(a => a.startsWith(prefix))?.slice(prefix.length)
const configuration = spawnSync('/usr/bin/ssh', ['-G', ...args], {encoding:'utf8'})
if (configuration.status !== 0) { process.stderr.write(configuration.stderr); process.exit(configuration.status ?? 1) }
const knownOption = option('UserKnownHostsFile=')
const certificateOption = option('CertificateFile=')
const known = knownOption && resolve(knownOption)
const certificate = certificateOption && resolve(certificateOption)
const identity = resolve(args[args.indexOf('-i') + 1])
const identityKey = spawnSync('ssh-keygen', ['-y', '-f', identity], {encoding:'utf8'})
if (identityKey.status !== 0) { process.stderr.write(identityKey.stderr); process.exit(identityKey.status ?? 1) }
writeFileSync(process.env.SSH_RECORD, JSON.stringify({ args, known, certificate, identity, identityPublicKey: identityKey.stdout.trim(), identityMode: statSync(identity).mode & 511, hostKey: known && readFileSync(known, 'utf8'), cert: certificate && readFileSync(certificate, 'utf8'), mode: known && (statSync(known).mode & 511), certMode: certificate && (statSync(certificate).mode & 511), dirMode: known && (statSync(known.slice(0, known.lastIndexOf('/'))).mode & 511) }))
if (process.env.SSH_HOLD === '1') { process.stdout.write('SSH_READY\\n'); setInterval(() => {}, 1000) }
`,
    )
    chmodSync(executable, 0o755)
    const upgradeRequests = []
    const publicKeys = []
    const server = createServer((req, res) => {
      let body = ""
      req.on("data", (chunk) => {
        body += chunk
      })
      req.on("end", () => {
        res.setHeader("content-type", "application/json")
        const task = {
          id: "job_session",
          agent_id: "ag_1",
          machine_phase: "running",
          status: "running",
        }
        if (req.url === "/v1/agents")
          return res.end(JSON.stringify({ agents: [{ id: "ag_1", machine: "derive" }] }))
        if (req.url.startsWith("/v1/jobs?")) return res.end(JSON.stringify({ jobs: [task] }))
        if (req.url === "/v1/jobs/job_session/attach") {
          publicKeys.push(JSON.parse(body).public_key)
          return res.end(
            JSON.stringify({
              host: "127.0.0.1",
              port: 2222,
              user: "root",
              host_key: hostKey,
              tmux_session: "derive",
              ...access,
            }),
          )
        }
        res.end(JSON.stringify(task))
      })
    })
    server.on("upgrade", (req, socket) => {
      upgradeRequests.push(req.url)
      socket.destroy()
    })
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
    const url = `http://127.0.0.1:${server.address().port}`
    writeFileSync(
      join(configDir, "credentials.json"),
      JSON.stringify({
        [url]: {
          defaultAccount: "test",
          accounts: {
            test: { defaultWorkspace: "org_cli", workspaces: { org_cli: { name: "CLI" } } },
          },
        },
      }),
    )
    const run = (command = "attach") => {
      const child = spawn(
        process.execPath,
        [
          bin,
          command,
          "job_session",
          ...(command === "forward" ? ["3000:3333"] : []),
          "--server",
          url,
          "--token",
          "test-session-token",
        ],
        {
          cwd: dir,
          env: {
            ...process.env,
            DERIVE_CONFIG_DIR: configDir,
            DERIVE_SERVER: url,
            PATH: `${dir}:${process.env.PATH}`,
            SSH_RECORD: record,
            TMPDIR: sessionTmp,
            SSH_HOLD: hold ? "1" : "",
          },
        },
      )
      let stdout = "",
        stderr = ""
      child.stdout.on("data", (data) => {
        stdout += data
      })
      child.stderr.on("data", (data) => {
        stderr += data
      })
      const done = new Promise((resolve, reject) => {
        const timeout = setTimeout(() => {
          child.kill("SIGKILL")
          reject(new Error(`CLI timed out: ${stderr}`))
        }, 10_000)
        child.on("error", reject)
        child.on("exit", (code) => {
          clearTimeout(timeout)
          resolve({ code, stdout, stderr })
        })
      })
      return { child, done }
    }
    return {
      dir,
      record,
      key,
      hostKey,
      upgradeRequests,
      publicKeys,
      run,
      async close() {
        server.closeAllConnections()
        await new Promise((resolve) => server.close(resolve))
        rmSync(dir, { recursive: true, force: true })
      },
    }
  }

  it("attaches and forwards through OpenSSH, cleaning private files", async () => {
    const f = await fixture()
    try {
      const paths = []
      for (const command of ["attach", "forward"]) {
        const result = await f.run(command).done
        expect(result.code, result.stderr).toBe(0)
        const record = JSON.parse(readFileSync(f.record, "utf8"))
        paths.push(record.known)
        expect(record.mode).toBe(0o600)
        expect(record.dirMode).toBe(0o700)
        expect(record.hostKey).toBe(`derive-session ${f.hostKey}\n`)
        expect(record.args).toContain("StrictHostKeyChecking=yes")
        expect(record.args).toContain("IdentitiesOnly=yes")
        expect(record.identityPublicKey.split(/\s+/).slice(0, 2)).toEqual(
          f.publicKeys[0].split(/\s+/).slice(0, 2),
        )
        expect(record.identityMode).toBe(0o600)
        expect(existsSync(record.identity)).toBe(false)
        expect(existsSync(f.key)).toBe(true)
        expect(record.args).not.toContain("test-session-token")
        expect(existsSync(record.known)).toBe(false)
        if (command === "attach") expect(record.args.at(-1)).toContain("tmux attach -t derive")
        else expect(record.args).toContain("3333:127.0.0.1:3000")
      }
      expect(paths[0]).not.toBe(paths[1])
      expect(readFileSync(join(f.dir, "known_hosts"), "utf8")).toBe("existing-host sentinel\n")
      expect(f.publicKeys).toEqual([
        readFileSync(`${f.key}.pub`, "utf8").trim(),
        readFileSync(`${f.key}.pub`, "utf8").trim(),
      ])
      expect(f.upgradeRequests).toHaveLength(0)
    } finally {
      await f.close()
    }
  })

  it("uses literal private paths containing spaces, quotes, backslashes and SSH expansion tokens", async () => {
    const f = await fixture({ specialPaths: true })
    try {
      const result = await f.run().done
      expect(result.code, result.stderr).toBe(0)
      const record = JSON.parse(readFileSync(f.record, "utf8"))
      expect(record.hostKey).toBe(`derive-session ${f.hostKey}\n`)
      expect(record.known).toContain('private spaces "quote" \\slash %tokens ${UNSET_SSH_VARIABLE}')
      expect(existsSync(record.known)).toBe(false)
    } finally {
      await f.close()
    }
  })

  it("uses the correct private key from a literal config path and removes only its temporary copy", async () => {
    const f = await fixture({ specialIdentity: true })
    try {
      const result = await f.run().done
      expect(result.code, result.stderr).toBe(0)
      const record = JSON.parse(readFileSync(f.record, "utf8"))
      expect(record.identityPublicKey.split(/\s+/).slice(0, 2)).toEqual(
        f.publicKeys[0].split(/\s+/).slice(0, 2),
      )
      expect(record.identityMode).toBe(0o600)
      expect(existsSync(record.identity)).toBe(false)
      expect(existsSync(f.key)).toBe(true)
    } finally {
      await f.close()
    }
  })

  it.each([
    { transport: "websocket" },
    { host: "bad host" },
    { port: 65536 },
    { user: "" },
    { host_key: "ssh-ed25519 key\ninjected" },
    { tmux_session: "derive; malicious" },
  ])("rejects invalid attachment details before invoking SSH (%j)", async (access) => {
    const f = await fixture({ access })
    try {
      const result = await f.run().done
      expect(result.code).toBe(1)
      expect(existsSync(f.record)).toBe(false)
      expect(f.upgradeRequests).toHaveLength(0)
    } finally {
      await f.close()
    }
  })

  it("keeps the direct Boat response working with a separate pinned-host file", async () => {
    const f = await fixture()
    try {
      const result = await f.run().done
      expect(result.code, result.stderr).toBe(0)
      const record = JSON.parse(readFileSync(f.record, "utf8"))
      expect(record.args).toContain("root@127.0.0.1")
      expect(record.args[record.args.indexOf("-p") + 1]).toBe("2222")
      expect(record.certificate).toBeUndefined()
      expect(existsSync(record.known)).toBe(false)
      expect(f.upgradeRequests).toHaveLength(0)
    } finally {
      await f.close()
    }
  })

  it("keeps OpenSSH's persistent host trust when Boat returns no host key", async () => {
    const f = await fixture({ access: { host_key: null } })
    try {
      const result = await f.run().done
      expect(result.code, result.stderr).toBe(0)
      const record = JSON.parse(readFileSync(f.record, "utf8"))
      expect(record.args).toContain("StrictHostKeyChecking=accept-new")
      expect(record.args).not.toContain("-F")
      expect(
        record.args.some((arg) =>
          /^(?:UserKnownHostsFile|GlobalKnownHostsFile|HostKeyAlias)=/.test(arg),
        ),
      ).toBe(false)
      expect(readFileSync(join(f.dir, "known_hosts"), "utf8")).toBe("existing-host sentinel\n")
      expect(f.upgradeRequests).toHaveLength(0)
    } finally {
      await f.close()
    }
  })

  it("interrupts a forwarded session and removes temporary files", async () => {
    const f = await fixture({ hold: true })
    const run = f.run("forward")
    try {
      await new Promise((resolve, reject) => {
        run.child.stdout.on("data", (data) => {
          if (data.toString().includes("SSH_READY")) resolve()
        })
        run.done.then(() => reject(new Error("SSH ended before the interruption")), reject)
      })
      run.child.kill("SIGINT")
      const result = await run.done
      expect(result.code).toBe(130)
      const record = JSON.parse(readFileSync(f.record, "utf8"))
      expect(existsSync(record.known)).toBe(false)
    } finally {
      run.child.kill("SIGKILL")
      await f.close()
    }
  })
})

describe("reading other repositories", () => {
  it("logs git in to any github.com repository through the job's tool route, and only there", async () => {
    const calls = []
    const server = createServer((req, res) => {
      let body = ""
      req.on("data", (chunk) => {
        body += chunk
      })
      req.on("end", () => {
        calls.push({
          url: req.url,
          auth: req.headers.authorization,
          claim: req.headers["x-derive-claim"],
          body: JSON.parse(body),
        })
        const { args } = JSON.parse(body)
        if (args.repo === "acme-dev/secret") {
          res.writeHead(409).end('{"error":"GitHub refused a token"}')
          return
        }
        res.writeHead(200, { "content-type": "application/json" })
        res.end(JSON.stringify({ result: { repo: args.repo, token: `read-${args.repo}` } }))
      })
    })
    await new Promise((r) => server.listen(0, "127.0.0.1", r))
    const dir = mkdtempSync(join(tmpdir(), "derive-git-"))
    try {
      const env = {
        ...process.env,
        GIT_CONFIG_NOSYSTEM: "1",
        HOME: dir,
        DERIVE_SERVER: `http://127.0.0.1:${server.address().port}`,
        DERIVE_JOB_ID: "job_1",
        DERIVE_JOB_CLAIM: "2026-11-17T00:00:00.000Z",
        DERIVE_TOOL_TOKEN: "dkjtool_x",
      }
      Object.assign(env, gitReadEnv(dir, env))
      const fill = (input) =>
        new Promise((resolve) => {
          const p = spawn("git", ["credential", "fill"], {
            env: { ...env, GIT_TERMINAL_PROMPT: "0" },
            cwd: dir,
          })
          let out = ""
          p.stdout.on("data", (d) => {
            out += d
          })
          p.on("close", () => resolve(out))
          p.stdin.end(input)
        })
      expect(
        await fill("protocol=https\nhost=github.com\npath=acme-dev/widgets.git\n\n"),
      ).toContain("password=read-acme-dev/widgets")
      expect(calls.at(-1)).toEqual({
        url: "/v1/jobs/job_1/tool",
        auth: "Bearer dkjtool_x",
        claim: "2026-11-17T00:00:00.000Z",
        body: { tool: "git.read", args: { repo: "acme-dev/widgets" } },
      })
      // A refusal leaves git without a login, so it reports GitHub's own answer.
      expect(
        await fill("protocol=https\nhost=github.com\npath=acme-dev/secret.git\n\n"),
      ).not.toContain("password=")
      // Other hosts never reach Derive.
      const before = calls.length
      await fill("protocol=https\nhost=gitlab.com\npath=acme-dev/widgets.git\n\n")
      expect(calls.length).toBe(before)
    } finally {
      server.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
