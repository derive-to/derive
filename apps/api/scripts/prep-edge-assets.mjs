// Prepare the SPA build output (apps/web/dist/client) for Cloudflare Workers Static
// Assets, so the worker can serve the whole app same-origin with the API:
//
//  - copy `_shell.html` to `index.html` so the Worker can request "/" for client routes.
//  - drop the Pages catch-all. Missing assets must return 404, never the shell.
//  - copy KaTeX (the typesetter rendered LaTeX pages load through
//    `/raw/vendor/katex/<version>/`) into `vendor/katex/<version>/`, where the worker's
//    `vendorAsset` reads it from static assets. Only the two bundles and the woff2 fonts:
//    every browser the app supports prefers woff2, so the woff/ttf fallbacks are dead
//    weight on the edge.
//  - write security and vendor headers. The Worker sets the cache policy for
//    /assets/* because _headers matches missing files as well as successful responses.
//
// Run via `pnpm --filter @derive/api build:web` (which builds apps/web first). Idempotent.
import { copyFileSync, existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { createRequire } from "node:module"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

const dist = join(dirname(fileURLToPath(import.meta.url)), "../../web/dist/client")
const shell = join(dist, "_shell.html")
if (!existsSync(shell)) {
  process.stderr.write(`missing ${shell} — run the web build first\n`)
  process.exit(1)
}
copyFileSync(shell, join(dist, "index.html"))
const redirects = join(dist, "_redirects")
if (existsSync(redirects)) rmSync(redirects)
// KaTeX under the version the package reports: the route only serves the version core
// pins, and a test keeps the two equal, so the path here is the path pages request.
const require = createRequire(import.meta.url)
const katexPkg = require("katex/package.json")
const katexDist = join(dirname(require.resolve("katex/package.json")), "dist")
const vendor = join(dist, "vendor", "katex", katexPkg.version)
mkdirSync(join(vendor, "fonts"), { recursive: true })
for (const f of ["katex.min.js", "katex.min.css"]) copyFileSync(join(katexDist, f), join(vendor, f))
for (const f of readdirSync(join(katexDist, "fonts")).filter((f) => f.endsWith(".woff2")))
  copyFileSync(join(katexDist, "fonts", f), join(vendor, "fonts", f))
// Mermaid's minified ESM entry loads diagram-specific chunks on demand. Copy just
// that build (no duplicate bundles, source maps, or declarations).
const mermaidPkg = require("mermaid/package.json")
const mermaidDist = join(dirname(require.resolve("mermaid/package.json")), "dist")
const mermaidVendor = join(dist, "vendor", "mermaid", mermaidPkg.version)
const mermaidChunks = "chunks/mermaid.esm.min"
mkdirSync(join(mermaidVendor, mermaidChunks), { recursive: true })
copyFileSync(join(mermaidDist, "mermaid.esm.min.mjs"), join(mermaidVendor, "mermaid.esm.min.mjs"))
for (const f of readdirSync(join(mermaidDist, mermaidChunks)).filter((f) => f.endsWith(".mjs")))
  copyFileSync(join(mermaidDist, mermaidChunks, f), join(mermaidVendor, mermaidChunks, f))
// `_headers` for everything the static layer serves (the SPA shell + /assets/*).
// The worker sets these on its own routes (/v1, /api, /raw, /a, …), but the SPA
// shell and assets are served directly by Static Assets and bypass that middleware
// — so without this the app at `/`, `/login`, `/settings`, … shipped no security
// headers and was framable (clickjacking). We set only clickjacking + sniffing +
// transport hardening; deliberately NO script-src/default-src CSP, so the SPA's
// module scripts, inline theme-boot, and Google Fonts keep working untouched.
writeFileSync(
  join(dist, "_headers"),
  [
    "/*",
    "  X-Frame-Options: DENY",
    "  Content-Security-Policy: frame-ancestors 'none'",
    "  X-Content-Type-Options: nosniff",
    "  Strict-Transport-Security: max-age=63072000; includeSubDomains; preload",
    "  Referrer-Policy: strict-origin-when-cross-origin",
    "",
    "/vendor/*",
    "  Cache-Control: public, max-age=31536000, immutable",
    "",
  ].join("\n"),
)
process.stdout.write(
  `prepped edge assets in ${dist} (index.html written, _redirects removed, _headers written, katex ${katexPkg.version} vendored)\n`,
)
