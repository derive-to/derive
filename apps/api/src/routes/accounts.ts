import { type AccountRecord, newId, WORKSPACE_ACCOUNT_OWNER } from "@derive/core"
import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi"
import type { BlankEnv } from "hono/types"
import type { AppContext } from "../context"
import { encryptSecret } from "../lib/crypto"
import { bail, fail, readJson } from "../lib/http"
import { credentialKind } from "../lib/job-accounts"

// MODEL ACCOUNTS: the credential a machine uses to call a model. A person owns theirs; a
// workspace owner may add a shared one for the whole workspace. Values are write-only: this API
// returns the last four characters and never the secret.

const Account = z
  .object({
    id: z.string(),
    provider: z.enum(["claude", "codex"]),
    kind: z.enum(["oauth", "api_key", "login"]),
    name: z.string().nullable().describe("What its owner calls it; null shows the provider."),
    shared: z.boolean().describe("A workspace account every agent may fall back to."),
    mine: z.boolean(),
    hint: z.string().nullable(),
    status: z.enum(["ready", "not_checked", "needs_attention"]),
    created_at: z.string(),
  })
  .openapi("ModelAccount")

// Blank clears the name, so the list falls back to the provider.
const AccountName = z
  .string()
  .trim()
  .max(80)
  .transform((v) => v || null)

export const accountRoutes = (ctx: AppContext) => {
  const { meta, deps } = ctx
  const app = new OpenAPIHono<BlankEnv>()

  const accountJson = (a: AccountRecord, me: string) => ({
    id: a.id,
    provider: a.provider,
    kind: a.kind,
    name: a.name,
    shared: a.user_id === WORKSPACE_ACCOUNT_OWNER,
    mine: a.user_id === me,
    hint: a.hint ?? (a.kind === "login" && a.status !== "connecting" ? "Login saved" : null),
    status: a.status === "connecting" ? ("needs_attention" as const) : a.status,
    created_at: a.created_at,
  })

  app.openapi(
    createRoute({
      method: "get",
      path: "/v1/accounts",
      tags: ["Accounts"],
      summary: "Your model accounts, and the workspace's shared ones.",
      responses: {
        200: {
          description: "Accounts.",
          content: { "application/json": { schema: z.object({ accounts: z.array(Account) }) } },
        },
      },
    }),
    async (c) => {
      const org = await ctx.requireWorkspace(c, "read")
      if (org instanceof Response) return bail(org)
      const who = await ctx.actingHuman(c)
      if (!who) return bail(fail(c, 401, "unauthenticated"))
      const accounts = await meta.listAccounts(org, who.id)
      return c.json({ accounts: accounts.map((a) => accountJson(a, who.id)) })
    },
  )

  app.openapi(
    createRoute({
      method: "post",
      path: "/v1/accounts",
      tags: ["Accounts"],
      summary: "Add a model account or replace its credentials in place.",
      request: {
        body: {
          required: true,
          content: {
            "application/json": {
              schema: z.object({
                account_id: z.string().min(1).optional(),
                provider: z.enum(["claude", "codex"]),
                kind: z.enum(["oauth", "api_key", "login"]),
                secret: z.string().trim().min(8).max(20_000),
                name: AccountName.optional(),
                shared: z.boolean().default(false),
              }),
            },
          },
        },
      },
      responses: {
        201: { description: "The account.", content: { "application/json": { schema: Account } } },
      },
    }),
    async (c) => {
      const org = await ctx.requireWorkspace(c, "publish")
      if (org instanceof Response) return bail(org)
      const who = await ctx.managementPrincipal(c)
      if (!who) return bail(fail(c, 403, "a signed-in person adds accounts"))
      const b = c.req.valid("json")
      if (b.provider === "codex" && b.kind === "oauth")
        return bail(fail(c, 400, "Use a Codex login file or API key"))
      if (b.provider === "claude" && b.kind === "login")
        return bail(fail(c, 400, "Use a Claude OAuth token or API key"))
      if (b.provider === "codex" && b.kind === "login") {
        try {
          z.object({ tokens: z.object({ access_token: z.string().min(8) }) }).parse(
            JSON.parse(b.secret),
          )
        } catch {
          return bail(fail(c, 400, "Choose the auth.json file from your Codex login"))
        }
      }
      if (b.shared && !(await ctx.workspaceCan(c, "manage")))
        return bail(fail(c, 403, "only a workspace owner adds a shared account"))
      if (!deps.encryptionKey) return bail(fail(c, 503, "Secret encryption is not configured"))
      const credential = {
        kind: credentialKind(b.provider, b.kind, b.secret),
        secret_enc: encryptSecret(b.secret, deps.encryptionKey),
        hint: b.kind === "login" ? "Login saved" : `…${b.secret.slice(-4)}`,
      }
      if (b.account_id) {
        const existing = await manageable(c, org, who, b.account_id)
        if (!existing) return bail(fail(c, 404, "account not found"))
        if (b.shared !== (existing.user_id === WORKSPACE_ACCOUNT_OWNER))
          return bail(fail(c, 409, "Account sharing changed. Open the account again."))
        if (existing.provider !== b.provider)
          return bail(fail(c, 400, "Reconnect with the same model provider"))
        const updated = await meta.updateAccount(
          existing.id,
          org,
          { ...credential, status: "not_checked" },
          existing.secret_enc,
          existing.user_id,
        )
        if (!updated) return bail(fail(c, 409, "This account changed. Open it again."))
        return c.json(accountJson(updated, who), 201)
      }
      const a = await meta.createAccount({
        id: newId("acct"),
        org_id: org,
        user_id: b.shared ? WORKSPACE_ACCOUNT_OWNER : who,
        provider: b.provider,
        name: b.name ?? null,
        ...credential,
      })
      return c.json(accountJson(a, who), 201)
    },
  )

  /** Yours, or a shared one if you own the workspace: the same rule as disconnecting. */
  const manageable = async (
    c: Parameters<typeof ctx.workspaceCan>[0],
    org: string,
    who: string,
    id = c.req.param("id") ?? "",
  ) => {
    const a = await meta.getAccount(id)
    const allowed =
      a &&
      a.org_id === org &&
      (a.user_id === who ||
        (a.user_id === WORKSPACE_ACCOUNT_OWNER && (await ctx.workspaceCan(c, "manage"))))
    return allowed ? a : null
  }

  app.openapi(
    createRoute({
      method: "patch",
      path: "/v1/accounts/{id}",
      tags: ["Accounts"],
      summary:
        "Rename an account, or share yours with the workspace (owners). Yours, or a shared one if you own the workspace.",
      request: { params: z.object({ id: z.string() }) },
      responses: {
        200: { description: "The account.", content: { "application/json": { schema: Account } } },
      },
    }),
    async (c) => {
      const org = await ctx.requireWorkspace(c, "read")
      if (org instanceof Response) return bail(org)
      const who = await ctx.managementPrincipal(c)
      if (!who) return bail(fail(c, 403, "forbidden"))
      const b = await readJson(
        c,
        z.object({
          name: AccountName.nullable().optional(),
          shared: z
            .boolean()
            .optional()
            .describe("Share your account with the workspace, or take a shared one back as yours."),
        }),
      )
      if (b instanceof Response) return bail(b)
      const a = await manageable(c, org, who)
      if (!a) return bail(fail(c, 404, "account not found"))
      // Sharing moves the account to the workspace pool every teammate's tasks may fall back to,
      // so only an owner does it; taking one back makes it the owner's own.
      const sharedNow = a.user_id === WORKSPACE_ACCOUNT_OWNER
      if (
        b.shared !== undefined &&
        b.shared !== sharedNow &&
        !(await ctx.workspaceCan(c, "manage"))
      )
        return bail(fail(c, 403, "only a workspace owner shares an account"))
      const updated = await meta.updateAccount(a.id, org, {
        name: b.name,
        ...(b.shared === undefined || b.shared === sharedNow
          ? {}
          : { user_id: b.shared ? WORKSPACE_ACCOUNT_OWNER : who }),
      })
      if (!updated) return bail(fail(c, 404, "account not found"))
      return c.json(accountJson(updated, who))
    },
  )

  app.openapi(
    createRoute({
      method: "delete",
      path: "/v1/accounts/{id}",
      tags: ["Accounts"],
      summary: "Disconnect an account. Yours, or a shared one if you own the workspace.",
      request: { params: z.object({ id: z.string() }) },
      responses: { 204: { description: "Disconnected." } },
    }),
    async (c) => {
      const org = await ctx.requireWorkspace(c, "read")
      if (org instanceof Response) return bail(org)
      const who = await ctx.managementPrincipal(c)
      if (!who) return bail(fail(c, 403, "forbidden"))
      const a = await manageable(c, org, who)
      if (!a) return bail(fail(c, 404, "account not found"))
      await meta.deleteAccount(a.id, org)
      // An agent assigned this account falls back to the asker's and the pool's.
      for (const ag of await meta.listAgents(org))
        if (ag.account_id === a.id) await meta.updateAgent(ag.id, org, { account_id: null })
      return c.body(null, 204)
    },
  )

  return app
}
