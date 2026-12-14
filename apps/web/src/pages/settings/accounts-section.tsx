import { useQuery } from "@tanstack/react-query"
import { type FormEvent, useState } from "react"
import { api, type ModelAccount, type NewModelAccount } from "@/api"
import { ConfirmDialog } from "@/components/shared/confirm-dialog"
import { LoadError } from "@/components/shared/load-error"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { accountsQuery, agentsQuery, workspaceQuery } from "@/lib/queries"
import { useApiMutation } from "@/lib/use-api-mutation"
import { Group, Meta, RowLine, rowClass } from "@/pages/agents/rows"
import { AgentRowsSkeleton } from "@/pages/agents/skeleton"
import { SettingsSection } from "./settings-section"

const PROVIDER: Record<ModelAccount["provider"], string> = { claude: "Claude", codex: "Codex" }
const KIND: Record<ModelAccount["kind"], string> = {
  api_key: "API key",
  oauth: "OAuth token",
  login: "Plan",
}

/** "Your Claude", "Shared Codex": whose account and which provider. */
export const accountLabel = (a: ModelAccount): string =>
  a.name
    ? `${a.name}${a.shared ? " (shared)" : ""}`
    : `${a.shared ? "Shared" : a.mine ? "Your" : "A teammate's"} ${PROVIDER[a.provider]}`

// Settings › Model accounts: the model accounts agents call a model with. Yours, and the
// workspace's shared ones. A key is pasted once and never shown again; only its last four
// characters come back.
export function AccountsSection() {
  const accounts = useQuery(accountsQuery())
  const agents = useQuery(agentsQuery())
  const workspace = useQuery(workspaceQuery())
  const isOwner = workspace.data?.role === "owner"
  // Adding an account needs publish rights (Admin or Creator); viewers and commenters can't.
  const canAdd = workspace.data?.role === "owner" || workspace.data?.role === "editor"
  const [editing, setEditing] = useState<ModelAccount | "new" | null>(null)
  const [removing, setRemoving] = useState<ModelAccount | null>(null)
  const [renaming, setRenaming] = useState<{ id: string; name: string } | null>(null)
  const [sharing, setSharing] = useState<ModelAccount | null>(null)
  const share = useApiMutation({
    mutationFn: (a: ModelAccount) => api.shareAccount(a.id),
    invalidate: [["accounts"], ["agents"]],
  })
  const rename = useApiMutation({
    mutationFn: (r: { id: string; name: string }) => api.renameAccount(r.id, r.name.trim() || null),
    invalidate: [["accounts"], ["agents"]],
    onSuccess: () => setRenaming(null),
  })
  const disconnect = useApiMutation({
    mutationFn: (a: ModelAccount) => api.deleteAccount(a.id),
    invalidate: [["accounts"], ["agents"]],
  })
  const usedBy = (a: ModelAccount) =>
    (agents.data ?? []).filter((g) => g.account_id === a.id).map((g) => g.name)

  return (
    <SettingsSection title="Model accounts">
      {accounts.isError ? (
        <LoadError
          title="Couldn’t load accounts."
          testId="accounts-retry"
          onRetry={() => void accounts.refetch()}
        />
      ) : accounts.isPending ? (
        <AgentRowsSkeleton rows={2} />
      ) : (
        <div className="flex flex-col gap-4">
          {accounts.data.length > 0 && (
            <Group testId="accounts">
              {accounts.data.map((a) => {
                const used = usedBy(a)
                const canEdit = a.mine || (a.shared && isOwner)
                if (renaming?.id === a.id)
                  return (
                    <form
                      key={a.id}
                      data-testid={`account-rename-form-${a.id}`}
                      className={rowClass()}
                      onSubmit={(e: FormEvent) => {
                        e.preventDefault()
                        rename.mutate(renaming)
                      }}
                    >
                      <Input
                        autoFocus
                        aria-label="Account name"
                        data-testid={`account-rename-input-${a.id}`}
                        placeholder={`${PROVIDER[a.provider]} (blank uses this)`}
                        value={renaming.name}
                        onChange={(e) => setRenaming({ id: a.id, name: e.target.value })}
                        className="max-w-xs"
                      />
                      <Meta>
                        <Button
                          type="submit"
                          size="xs"
                          data-testid={`account-rename-save-${a.id}`}
                          loading={rename.isPending}
                        >
                          Save
                        </Button>
                        <Button
                          type="button"
                          variant="ghost"
                          size="xs"
                          data-testid={`account-rename-cancel-${a.id}`}
                          onClick={() => setRenaming(null)}
                          className="text-muted-foreground"
                        >
                          Cancel
                        </Button>
                      </Meta>
                    </form>
                  )
                return (
                  <div
                    key={a.id}
                    data-testid={`account-${a.id}`}
                    className={`${rowClass()} max-sm:flex-wrap`}
                  >
                    <RowLine
                      icon={a.shared ? "workspace" : "user"}
                      title={accountLabel(a)}
                      detail={[
                        a.name ? PROVIDER[a.provider] : null,
                        KIND[a.kind],
                        a.hint,
                        accountStatus(a),
                        used.length ? `used by ${used.join(", ")}` : null,
                      ]
                        .filter(Boolean)
                        .join(" · ")}
                    />
                    <div className="contents max-sm:block max-sm:w-full max-sm:pl-7">
                      <Meta>
                        {canEdit && canAdd && (
                          <Button
                            type="button"
                            variant="ghost"
                            size="xs"
                            data-testid={`account-reconnect-${a.id}`}
                            onClick={() => setEditing(a)}
                          >
                            Reconnect
                          </Button>
                        )}
                        {isOwner && a.mine && !a.shared && (
                          <Button
                            type="button"
                            variant="ghost"
                            size="xs"
                            data-testid={`account-share-${a.id}`}
                            onClick={() => setSharing(a)}
                            className="text-muted-foreground"
                          >
                            Share with workspace
                          </Button>
                        )}
                        {canEdit && (
                          <Button
                            type="button"
                            variant="ghost"
                            size="xs"
                            data-testid={`account-rename-${a.id}`}
                            onClick={() => setRenaming({ id: a.id, name: a.name ?? "" })}
                            className="text-muted-foreground"
                          >
                            Rename
                          </Button>
                        )}
                        {canEdit && (
                          <Button
                            type="button"
                            variant="ghost"
                            size="xs"
                            data-testid={`account-disconnect-${a.id}`}
                            onClick={() => setRemoving(a)}
                            className="text-muted-foreground"
                          >
                            Disconnect
                          </Button>
                        )}
                      </Meta>
                    </div>
                  </div>
                )
              })}
            </Group>
          )}
          <p className="text-sm text-muted-foreground">
            Connect your plan or an API key. Choose an account in each agent’s settings.
          </p>
          {workspace.isError && (
            <LoadError
              layout="inline"
              title="Couldn’t load your role in this workspace."
              testId="accounts-workspace-retry"
              onRetry={() => void workspace.refetch()}
            />
          )}
          {editing && (
            <AccountDialog
              account={editing === "new" ? undefined : editing}
              canShare={isOwner}
              onDone={() => setEditing(null)}
            />
          )}
          {canAdd && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              data-testid="account-connect"
              onClick={() => setEditing("new")}
              className="self-start"
            >
              Connect a plan or API key
            </Button>
          )}
        </div>
      )}
      <ConfirmDialog
        open={!!sharing}
        onOpenChange={(open) => !open && setSharing(null)}
        title="Share this account with the workspace?"
        description="Every teammate’s tasks can then run on it, including agents that use the workspace default. Its usage counts against this plan. You can disconnect it at any time."
        confirmLabel="Share"
        tone="default"
        confirmTestId="account-share-confirm"
        onConfirm={async () => {
          if (sharing) await share.mutateAsync(sharing)
          setSharing(null)
        }}
      />
      <ConfirmDialog
        open={!!removing}
        onOpenChange={(o) => !o && setRemoving(null)}
        title={removing ? `Disconnect ${accountLabel(removing)}?` : ""}
        description="Agents assigned to it fall back to their creator’s own account, then a shared one."
        confirmLabel="Disconnect"
        confirmTestId="account-disconnect-confirm"
        onConfirm={() =>
          removing ? disconnect.mutateAsync(removing).then(() => setRemoving(null)) : undefined
        }
      />
    </SettingsSection>
  )
}

export const accountUsable = (account: ModelAccount) =>
  (account.mine || account.shared) &&
  (account.status === "ready" || account.status === "not_checked")

export const accountStatus = (account: ModelAccount) =>
  account.status === "not_checked"
    ? "Access not checked yet"
    : account.status === "ready"
      ? null
      : "Reconnect to continue"

export function AccountDialog({
  account,
  canShare = false,
  onDone,
}: {
  account?: ModelAccount
  canShare?: boolean
  onDone: (accountId?: string) => void
}) {
  const [provider, setProvider] = useState<NewModelAccount["provider"]>(
    account?.provider ?? "codex",
  )
  const [kind, setKind] = useState<NewModelAccount["kind"]>(account?.kind ?? "login")
  const [file, setFile] = useState<File | null>(null)
  const [secret, setSecret] = useState("")
  const [name, setName] = useState("")
  const [shared, setShared] = useState(false)
  const add = useApiMutation({
    mutationFn: async () =>
      api.addAccount({
        provider,
        kind,
        secret: kind === "login" ? ((await file?.text())?.trim() ?? "") : secret.trim(),
        ...(account
          ? { account_id: account.id, shared: account.shared }
          : { name: name.trim(), shared }),
      }),
    invalidate: [["accounts"]],
    onSuccess: (result) => onDone(result.id),
    errorToast: false,
  })
  const tooLarge = file && file.size > 20_000
  const valid = kind === "login" ? file && !tooLarge : secret.trim().length >= 8
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !add.isPending) onDone()
      }}
    >
      <DialogContent className="sm:max-w-md" showCloseButton={!add.isPending}>
        <DialogTitle>
          {account ? `Reconnect ${accountLabel(account)}` : "Connect a model account"}
        </DialogTitle>
        <DialogDescription>
          {account ? "This replaces the credentials for all agents using this account. " : ""}
          Credentials are encrypted when saved. Saving doesn’t check provider access.
        </DialogDescription>
        <form
          data-testid="account-form"
          onSubmit={(event) => {
            event.preventDefault()
            if (valid && !add.isPending) add.mutate()
          }}
          className="flex flex-col gap-3"
        >
          <div className="flex flex-wrap gap-2">
            <Select
              disabled={!!account || add.isPending}
              value={provider}
              onValueChange={(v) => {
                setProvider(v as typeof provider)
                setKind(v === "codex" ? "login" : "api_key")
                setSecret("")
                setFile(null)
                add.reset()
              }}
            >
              <SelectTrigger data-testid="account-provider" aria-label="Provider" className="w-32">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="claude">Claude</SelectItem>
                <SelectItem value="codex">Codex</SelectItem>
              </SelectContent>
            </Select>
            <Select
              disabled={add.isPending}
              value={kind}
              onValueChange={(v) => {
                setKind(v as typeof kind)
                setSecret("")
                setFile(null)
                add.reset()
              }}
            >
              <SelectTrigger data-testid="account-kind" aria-label="Kind" className="w-40">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="api_key">API key</SelectItem>
                {provider === "claude" && <SelectItem value="oauth">OAuth token</SelectItem>}
                {provider === "codex" && <SelectItem value="login">My Codex plan</SelectItem>}
              </SelectContent>
            </Select>
          </div>
          {!account && (
            <Input
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="Name it (optional), e.g. Work Max plan"
              aria-label="Name"
              data-testid="account-name"
              maxLength={80}
            />
          )}
          {kind === "login" ? (
            <label className="flex flex-col gap-3 text-sm">
              <span>
                Sign in with <code>codex login</code>, then choose <code>~/.codex/auth.json</code>.
              </span>
              <Input
                type="file"
                accept=".json,application/json"
                aria-label="Codex login file"
                data-testid="account-login-file"
                onChange={(e) => {
                  setFile(e.target.files?.[0] ?? null)
                  add.reset()
                }}
              />
              {tooLarge && (
                <span role="alert" className="text-destructive">
                  Choose your Codex auth.json file.
                </span>
              )}
            </label>
          ) : (
            <Input
              type="password"
              value={secret}
              onChange={(e) => setSecret(e.target.value)}
              placeholder={`Paste the ${KIND[kind]}`}
              aria-label="Secret"
              data-testid="account-secret"
              className="font-mono"
              autoComplete="off"
              spellCheck={false}
            />
          )}
          {!account && canShare && (
            <Label className="flex items-center gap-2 text-sm font-normal">
              <Checkbox
                checked={shared}
                onCheckedChange={(v) => setShared(v === true)}
                data-testid="account-shared"
              />
              Share with the workspace
            </Label>
          )}
          {add.error && (
            <p role="alert" className="text-sm text-destructive">
              {add.error.message}
            </p>
          )}
          <div className="flex items-center gap-2">
            <Button
              type="submit"
              size="sm"
              data-testid="account-save"
              disabled={!valid}
              loading={add.isPending}
            >
              {account ? "Reconnect" : "Save account"}
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              data-testid="account-cancel"
              disabled={add.isPending}
              onClick={() => onDone()}
            >
              Cancel
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  )
}
