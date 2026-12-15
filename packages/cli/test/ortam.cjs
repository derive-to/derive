#!/usr/bin/env node
const assert = require("node:assert/strict")
const { execFileSync } = require("node:child_process")
const { appendFileSync, existsSync, readFileSync, writeFileSync } = require("node:fs")
const { join } = require("node:path")
const env = process.env
assert.ok(!env.DERIVE_TOKEN && !env.DERIVE_TOKEN_FILE)
const trace = (line) => appendFileSync(env.TRACE, line + "\n")
const [command, op] = process.argv.slice(2)
if (command === "--version") {
  console.log("ortam " + (env.ORTAM_TEST_VERSION || "0.21.0"))
  process.exit()
}
assert.equal(command, "api")
assert.equal(process.argv.length, 4)
const { computer, name, request, cpus, memory, internet, argv, stdin, encoding } = JSON.parse(
  readFileSync(0, "utf8"),
)
trace(op + " " + (computer || name))
function reply(body) {
  console.log(JSON.stringify(body))
  if (body.error) process.exitCode = 1
}
const tools = "b".repeat(32)
if (env.MODE === "old") process.exit(1)
switch (op) {
  case "inspect":
    if (computer === env.MISSING) reply({ error: "missing" })
    else if (computer === env.REPLACED || computer.startsWith("derive-ag_c@"))
      reply({ error: "replaced" })
    else if (computer === "tools") reply({ computer: "tools@" + tools, state: "stopped" })
    else if (computer.startsWith("derive-ag_")) reply({ computer, state: "stopped" })
    else {
      assert.match(computer, /^derive-tools-.*@/)
      reply({ computer: computer.split("@")[0] + "@" + (env.WRONG_ID || tools), state: "stopped" })
    }
    break
  case "save": {
    assert.match(request, /^[a-f0-9]{64}$/)
    const file = join(env.HOME, name)
    const identity = computer + " " + request
    if (!existsSync(file)) {
      writeFileSync(file, identity, { flag: "wx" })
      trace("created " + name)
      if (name === "derive-ag_a") process.exit(1)
    }
    assert.equal(readFileSync(file, "utf8"), identity)
    reply({ computer: name + "@" + "a".repeat(32) })
    break
  }
  case "create": {
    assert.equal(memory, 4096)
    assert.equal(cpus, undefined)
    assert.equal(internet, true)
    assert.match(name, /^derive-tools-[a-f0-9]{16}$/)
    const file = join(env.HOME, name)
    assert.ok(!existsSync(file))
    if (env.NO_RECEIPT) {
      writeFileSync(file, "")
      process.exit(1)
    }
    reply({ computer: name + "@" + tools })
    break
  }
  case "fork":
    assert.equal(computer, "tools@" + tools)
    assert.equal(name, "derive-ag_1")
    reply(
      env.MODE === "partial" ? { computer: env.REF, error: "unconfirmed" } : { computer: env.REF },
    )
    break
  case "up":
    if (!computer.startsWith("derive-tools-"))
      assert.equal(computer, env.REF || "derive-ag_b@" + "a".repeat(32))
    reply({ computer })
    break
  case "exec":
    assert.equal(argv[0], "bash")
    if (computer.startsWith("derive-tools-")) {
      assert.equal(encoding, "base64")
      const files = execFileSync("tar", ["-tzf", "-"], {
        input: Buffer.from(stdin, "base64"),
        encoding: "utf8",
      }).split("\n")
      assert.ok(files.includes("bin/derive.js") && files.includes("src/ortam.js"))
      if (env.INTERRUPT) process.exit(1)
      if (env.DIAGNOSTIC) {
        reply({
          code: 1,
          stdout: "",
          stderr: Buffer.from("no space left on device").toString("base64"),
        })
        break
      }
    } else {
      assert.equal(computer, env.REF || "derive-ag_b@" + "a".repeat(32))
      assert.equal(stdin, "dkjob_fixture\n")
      if (env.MODE !== "busy") trace(env.REF ? "dispatched" : "work")
    }
    reply({ code: env.MODE === "busy" ? 75 : 0, stdout: "", stderr: "" })
    break
  case "stop":
    reply(env.STOP_FAIL ? { error: "unconfirmed" } : {})
    break
  default:
    assert.fail(op)
}
