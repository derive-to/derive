/** Creation was refused before allocation; transport failures are not this error. */
export class SandboxCreateRejected extends Error {}
/** The provider is out of starts for now (a plan's hourly or daily limit). Nothing was
 *  started; try again after `retryAfterSeconds`. `message` is the provider's own sentence. */
export class SandboxRateLimited extends Error {
  constructor(
    message: string,
    readonly retryAfterSeconds: number,
  ) {
    super(message)
  }
}

/** The provider will not start a machine for this account at all (billing, permission): a
 *  person has to fix it there, so the task fails plainly instead of retrying. `message` says
 *  what the provider said. */
export class SandboxRefused extends Error {}

/** Provider adapters own API translation. The controller owns jobs, claims, and
 * retries. A stopped sandbox must mean compute is off and its files are saved. */
type Identity = { organization_id: string; user_id: string }
export type SandboxSshAccess = {
  host: string
  port: number
  user: string
  host_key: string | null
}
type Operation = {
  id: string
  sandbox_id: string
  kind: string
  state: "queued" | "running" | "succeeded" | "failed"
}
type Sandbox = {
  id: string
  state: string
  current_operation_id: string | null
  /** Time remaining until Boat archives the machine, zero if no deadline was returned. */
  auto_stop_after_seconds: number
}
type Process = {
  id: string
  status: "starting" | "running" | "exited" | "failed" | "timed_out" | "stopped" | "interrupted"
  /** How a finished process ended, when the provider reports it. */
  exit_code?: number
  signal?: string
  reason?: string
  /** Bounded log tails, as many bytes as the read asked for; absent once the provider no
   *  longer holds the record. */
  stdout?: string
  stderr?: string
}
export interface SandboxCreate {
  name: string
  size?: "small" | "medium" | "default" | "large" | "xlarge"
  auto_stop_after_seconds: number
  setup_script: string
  snapshot?: string
  /** A provider environment to attach. Absent: the machine gets none of the account's secrets. */
  environment?: string
}
/** Settings for a resumed machine. */
export interface SandboxMachine {
  size?: SandboxCreate["size"]
  environment?: string
  /** Provider stop timer for the resumed turn. */
  ttl_seconds?: number
}
export interface SandboxLaunch {
  argv: string[]
  cwd: string
  env: Record<string, string>
  timeout_seconds: number
}
export interface SandboxClient {
  authenticate(): Promise<Identity>
  create(
    body: SandboxCreate,
    key: string,
    identity: Identity,
  ): Promise<{ sandbox: Sandbox; operation: Operation }>
  sandbox(id: string, identity: Identity): Promise<Sandbox>
  operation(
    id: string,
    sandboxId: string,
    kind: "create" | "resume" | "stop" | "delete",
    identity: Identity,
  ): Promise<Operation>
  lifecycle(
    id: string,
    action: "resume" | "stop",
    key: string,
    identity: Identity,
    machine?: SandboxMachine,
  ): Promise<Operation>
  launch(id: string, body: SandboxLaunch, key: string, identity: Identity): Promise<Process>
  /** `tailBytes` asks for that much recent output per stream; the default reads status only. */
  process(sandboxId: string, id: string, identity: Identity, tailBytes?: number): Promise<Process>
  deleteSandbox(id: string, key: string, identity: Identity): Promise<Operation>
  isSandboxDeleted(id: string, identity: Identity): Promise<boolean>
  /** Authorize an OpenSSH public key on a running sandbox; where to connect, and the host key
   *  to pin. */
  sshKey(id: string, publicKey: string, identity: Identity): Promise<SandboxSshAccess>
  usage(
    id: string,
    since: string,
    until: string,
    identity: Identity,
  ): Promise<{ billable_seconds: number; cost_micro_usd: number }>
}
