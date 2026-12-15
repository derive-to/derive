import { readFileSync } from "node:fs"
import { dirname } from "node:path"
import { host } from "./ortam.js"

const file = process.argv[2]
try {
  await host(JSON.parse(readFileSync(file, "utf8")), dirname(file))
} catch (error) {
  console.error(error.message)
  process.exit(error.status === 403 ? 1 : 2)
}
