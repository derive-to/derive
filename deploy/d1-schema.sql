-- Cloudflare D1 bootstrap schema for Derive.
-- GENERATED from packages/db/src/schema.ts (SCHEMA_STATEMENTS); do not edit by hand.
-- Regenerate after a schema change: `pnpm --filter @derive/db gen:d1-schema`.
-- Apply once: `wrangler d1 execute <db> --file=deploy/d1-schema.sql`.

CREATE TABLE IF NOT EXISTS artifact (
  id TEXT PRIMARY KEY,
  short_id TEXT NOT NULL UNIQUE,
  org_id TEXT NOT NULL DEFAULT 'local',
  slug TEXT,
  title TEXT,
  workspace_access TEXT NOT NULL DEFAULT 'none',
  link_role TEXT NOT NULL DEFAULT 'none',
  listed TEXT NOT NULL DEFAULT 'none',
  password_hash TEXT,
  kind TEXT NOT NULL,
  spa INTEGER NOT NULL DEFAULT 0,
  locked INTEGER NOT NULL DEFAULT 0,
  current_version INTEGER NOT NULL DEFAULT 0,
  current_content_type TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at TEXT,
  removed_at TEXT,
  archived_at TEXT,
  expires_at TEXT,
  first_foreign_view_at TEXT,
  public_history INTEGER,
  source_path TEXT,
  author_name TEXT,
  author_login TEXT,
  author_avatar TEXT,
  author_gh_id TEXT,
  author_id TEXT,
  derived_from TEXT,
  import_source TEXT
);

CREATE TABLE IF NOT EXISTS shared_state (
  id TEXT PRIMARY KEY,
  artifact_id TEXT NOT NULL,
  key TEXT NOT NULL,
  json TEXT NOT NULL,
  version INTEGER NOT NULL,
  updated_by_id TEXT NOT NULL,
  updated_by_name TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  UNIQUE (artifact_id, key),
  FOREIGN KEY (artifact_id) REFERENCES artifact(id)
);

CREATE TABLE IF NOT EXISTS shared_state_activity (
  id TEXT PRIMARY KEY,
  artifact_id TEXT NOT NULL,
  key TEXT NOT NULL,
  version INTEGER NOT NULL,
  action TEXT NOT NULL,
  item_id TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  actor_name TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  UNIQUE (artifact_id, key, version),
  FOREIGN KEY (artifact_id) REFERENCES artifact(id)
);

CREATE TABLE IF NOT EXISTS dynamic_revision (
  id TEXT PRIMARY KEY,
  artifact_id TEXT NOT NULL,
  n INTEGER NOT NULL,
  name TEXT NOT NULL,
  revision INTEGER NOT NULL,
  json TEXT NOT NULL,
  size_bytes INTEGER NOT NULL,
  actor_id TEXT NOT NULL,
  actor_name TEXT NOT NULL,
  note TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  UNIQUE (artifact_id, n, name, revision),
  FOREIGN KEY (artifact_id) REFERENCES artifact(id)
);

CREATE TABLE IF NOT EXISTS version (
  id TEXT PRIMARY KEY,
  artifact_id TEXT NOT NULL,
  n INTEGER NOT NULL,
  blob_key TEXT NOT NULL,
  content_type TEXT NOT NULL,
  size_bytes INTEGER NOT NULL DEFAULT 0,
  author TEXT NOT NULL,
  author_login TEXT,
  author_avatar TEXT,
  author_gh_id TEXT,
  author_id TEXT,
  agent_id TEXT,
  agent_name TEXT,
  source TEXT,
  message TEXT,
  name TEXT,
  preview_key TEXT,
  preview_status TEXT,
  preview_error TEXT,
  preview_full_key TEXT,
  preview_full_status TEXT,
  preview_full_error TEXT,
  preview_marked_key TEXT,
  preview_marked_status TEXT,
  preview_marked_error TEXT,
  summary TEXT,
  summary_src_hash TEXT,
  edit_session TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  UNIQUE (artifact_id, n),
  FOREIGN KEY (artifact_id) REFERENCES artifact(id)
);

CREATE TABLE IF NOT EXISTS version_data (
  id TEXT PRIMARY KEY,
  artifact_id TEXT NOT NULL,
  n INTEGER NOT NULL,
  slot TEXT NOT NULL,
  json TEXT NOT NULL,
  size_bytes INTEGER NOT NULL,
  gen INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  UNIQUE (artifact_id, n, slot),
  FOREIGN KEY (artifact_id) REFERENCES artifact(id)
);

CREATE TABLE IF NOT EXISTS comment (
  id TEXT PRIMARY KEY,
  artifact_id TEXT NOT NULL,
  thread_id TEXT NOT NULL,
  base_version INTEGER NOT NULL,
  path TEXT,
  anchor TEXT,
  body_md TEXT NOT NULL,
  author TEXT NOT NULL,
  author_id TEXT,
  state TEXT NOT NULL DEFAULT 'open',
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  meta TEXT,
  FOREIGN KEY (artifact_id) REFERENCES artifact(id)
);

CREATE TABLE IF NOT EXISTS webhook (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL DEFAULT 'default',
  artifact_id TEXT,
  url TEXT NOT NULL,
  secret TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'generic',
  events TEXT NOT NULL DEFAULT '*',
  label TEXT,
  active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  FOREIGN KEY (artifact_id) REFERENCES artifact(id)
);

CREATE TABLE IF NOT EXISTS webhook_delivery (
  id TEXT PRIMARY KEY,
  webhook_id TEXT NOT NULL,
  url TEXT NOT NULL,
  secret TEXT NOT NULL,
  kind TEXT NOT NULL,
  event_type TEXT NOT NULL,
  payload TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  next_attempt_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE TABLE IF NOT EXISTS render_job (
  id TEXT PRIMARY KEY,
  artifact_id TEXT NOT NULL,
  version_n INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  next_attempt_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE TABLE IF NOT EXISTS export_job (
  id TEXT PRIMARY KEY,
  artifact_id TEXT NOT NULL,
  version_n INTEGER NOT NULL,
  org_id TEXT NOT NULL,
  requested_by TEXT NOT NULL,
  kind TEXT NOT NULL,
  profile TEXT NOT NULL,
  renderer_scope TEXT NOT NULL DEFAULT '',
  options_json TEXT NOT NULL DEFAULT '{}',
  input_hash TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  error_class TEXT,
  next_attempt_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  output_key TEXT,
  output_type TEXT,
  output_bytes INTEGER,
  public_asset_hash TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  expires_at TEXT,
  UNIQUE (input_hash)
);

CREATE TABLE IF NOT EXISTS membership (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  role TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  UNIQUE (org_id, user_id)
);

CREATE TABLE IF NOT EXISTS workspace (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE TABLE IF NOT EXISTS artifact_member (
  id TEXT PRIMARY KEY,
  artifact_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  role TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  UNIQUE (artifact_id, user_id),
  FOREIGN KEY (artifact_id) REFERENCES artifact(id)
);

CREATE TABLE IF NOT EXISTS notification (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  actor TEXT NOT NULL,
  kind TEXT NOT NULL,
  artifact_id TEXT NOT NULL,
  artifact_short_id TEXT NOT NULL,
  artifact_title TEXT,
  thread_id TEXT NOT NULL,
  comment_id TEXT NOT NULL,
  preview TEXT NOT NULL,
  org_id TEXT,
  read INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE TABLE IF NOT EXISTS agent (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  name TEXT NOT NULL,
  token TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'commenter',
  created_by TEXT,
  managed INTEGER NOT NULL DEFAULT 0,
  description TEXT,
  instructions_artifact_id TEXT,
  machine TEXT NOT NULL DEFAULT 'owner',
  computer TEXT,
  ortam_host INTEGER NOT NULL DEFAULT 0,
  sandbox_id TEXT,
  sandbox_state_json TEXT,
  sandbox_phase TEXT,
  sandbox_rev INTEGER NOT NULL DEFAULT 0,
  account_id TEXT,
  connection_ids_json TEXT,
  repositories_json TEXT,
  environment_json TEXT,
  ask_policy TEXT NOT NULL DEFAULT 'workspace',
  askers_json TEXT,
  spend_policy TEXT NOT NULL DEFAULT 'asker',
  write_policy TEXT NOT NULL DEFAULT 'publish',
  paused_at TEXT,
  seen_at TEXT,
  max_run_ms INTEGER,
  max_concurrency INTEGER NOT NULL DEFAULT 1,
  provider TEXT NOT NULL DEFAULT 'claude-code',
  model TEXT,
  effort TEXT,
  sandbox_json TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  UNIQUE (token),
  UNIQUE (org_id, name)
);

CREATE TABLE IF NOT EXISTS agent_artifact_pin (
  agent_id TEXT NOT NULL,
  org_id TEXT NOT NULL,
  artifact_id TEXT NOT NULL,
  UNIQUE (agent_id, artifact_id),
  FOREIGN KEY (agent_id) REFERENCES agent(id) ON DELETE CASCADE,
  FOREIGN KEY (artifact_id) REFERENCES artifact(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS agent_member (
  agent_id TEXT NOT NULL,
  org_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  role TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  UNIQUE (agent_id, user_id),
  FOREIGN KEY (agent_id) REFERENCES agent(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS ortam_host (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  code_hash TEXT UNIQUE,
  expires_at TEXT,
  org_id TEXT,
  user_id TEXT,
  seen_at TEXT,
  UNIQUE (org_id, user_id),
  FOREIGN KEY (org_id, user_id) REFERENCES membership(org_id, user_id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS job (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  parent_id TEXT,
  node_id TEXT,
  trigger_id TEXT,
  asked_by TEXT,
  payer_id TEXT,
  attended INTEGER NOT NULL DEFAULT 0,
  instruction TEXT NOT NULL,
  subject_json TEXT,
  status TEXT NOT NULL DEFAULT 'queued',
  needs_json TEXT,
  scheduled_for TEXT,
  lease_until TEXT,
  attempt INTEGER NOT NULL DEFAULT 0,
  started_at TEXT,
  finished_at TEXT,
  cost_micro_usd INTEGER,
  dedupe_key TEXT,
  report_artifact_id TEXT,
  result_json TEXT,
  meta_json TEXT,
  machine_phase TEXT,
  machine_json TEXT,
  machine_rev INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE TABLE IF NOT EXISTS job_message (
  id TEXT PRIMARY KEY,
  job_id TEXT NOT NULL,
  author_kind TEXT NOT NULL,
  author_id TEXT NOT NULL,
  body_md TEXT NOT NULL,
  meta_json TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  FOREIGN KEY (job_id) REFERENCES job(id)
);

CREATE TABLE IF NOT EXISTS agent_trigger (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  cron TEXT,
  tz TEXT,
  on_event TEXT,
  instruction TEXT NOT NULL,
  subject_json TEXT,
  enabled INTEGER NOT NULL DEFAULT 1,
  revision INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE TABLE IF NOT EXISTS model_account (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  provider TEXT NOT NULL,
  kind TEXT NOT NULL,
  name TEXT,
  secret_enc TEXT,
  hint TEXT,
  status TEXT NOT NULL DEFAULT 'not_checked',
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE TABLE IF NOT EXISTS agent_mention (
  id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL,
  artifact_id TEXT NOT NULL,
  artifact_short_id TEXT NOT NULL,
  comment_id TEXT NOT NULL,
  thread_id TEXT NOT NULL,
  body TEXT NOT NULL,
  author TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'mention',
  state TEXT NOT NULL DEFAULT 'pending',
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE TABLE IF NOT EXISTS artifact_scan_event (
  id TEXT PRIMARY KEY,
  event_id TEXT NOT NULL,
  org_id TEXT NOT NULL,
  artifact_id TEXT NOT NULL,
  artifact_version INTEGER NOT NULL,
  scanned_by TEXT NOT NULL,
  client TEXT NOT NULL,
  action TEXT NOT NULL,
  evidence TEXT NOT NULL,
  opaque_session_id TEXT NOT NULL,
  occurred_at TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  UNIQUE (org_id, scanned_by, event_id),
  FOREIGN KEY (artifact_id) REFERENCES artifact(id)
);

CREATE TABLE IF NOT EXISTS artifact_scan_coverage (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  scanned_by TEXT NOT NULL,
  client TEXT NOT NULL,
  source_files INTEGER NOT NULL,
  sessions_scanned INTEGER NOT NULL,
  records_scanned INTEGER NOT NULL,
  parser_version INTEGER NOT NULL,
  scanned_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (org_id, scanned_by, client)
);

CREATE TABLE IF NOT EXISTS skill_relation (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  source_artifact_id TEXT NOT NULL,
  source_version INTEGER NOT NULL,
  target_artifact_id TEXT NOT NULL,
  target_version INTEGER NOT NULL,
  kind TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  UNIQUE (source_artifact_id, source_version, target_artifact_id, target_version, kind)
);

CREATE TABLE IF NOT EXISTS skill_installation (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  skill_artifact_id TEXT NOT NULL,
  skill_version INTEGER NOT NULL,
  scope_kind TEXT NOT NULL,
  opaque_scope_id TEXT NOT NULL,
  client TEXT NOT NULL,
  digest TEXT NOT NULL,
  policy TEXT NOT NULL DEFAULT 'pinned',
  installed_by TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at TEXT NOT NULL,
  removed_at TEXT,
  UNIQUE (org_id, skill_artifact_id, scope_kind, opaque_scope_id, client)
);

CREATE TABLE IF NOT EXISTS skill_scan_coverage (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  scanned_by TEXT NOT NULL,
  client TEXT NOT NULL,
  source_files INTEGER NOT NULL,
  sessions_scanned INTEGER NOT NULL,
  records_scanned INTEGER NOT NULL,
  parser_version INTEGER NOT NULL,
  scanned_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (org_id, scanned_by, client)
);

CREATE TABLE IF NOT EXISTS skill_use (
  id TEXT PRIMARY KEY,
  event_id TEXT NOT NULL,
  org_id TEXT NOT NULL,
  skill_artifact_id TEXT NOT NULL,
  skill_version INTEGER NOT NULL,
  used_by TEXT NOT NULL,
  client TEXT NOT NULL,
  stage TEXT NOT NULL DEFAULT 'completed',
  evidence TEXT NOT NULL DEFAULT 'claimed',
  skill_digest TEXT,
  opaque_session_id TEXT,
  useful INTEGER,
  occurred_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (org_id, skill_artifact_id, used_by, event_id)
);

CREATE TABLE IF NOT EXISTS artifact_skill_link (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  artifact_id TEXT NOT NULL,
  artifact_version INTEGER NOT NULL,
  skill_artifact_id TEXT NOT NULL,
  skill_version INTEGER NOT NULL,
  role TEXT NOT NULL,
  linked_by TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  UNIQUE (artifact_id, artifact_version, skill_artifact_id, skill_version, role)
);

CREATE TABLE IF NOT EXISTS plan (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  user_id TEXT,
  kind TEXT NOT NULL,
  provider TEXT NOT NULL,
  secret_enc TEXT NOT NULL,
  limits TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE TABLE IF NOT EXISTS connection (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  scope TEXT NOT NULL DEFAULT 'personal',
  kind TEXT NOT NULL DEFAULT 'oauth',
  secret_enc TEXT,
  base_url TEXT,
  broker TEXT NOT NULL,
  toolkit TEXT NOT NULL,
  broker_ref TEXT NOT NULL,
  scopes_label TEXT,
  status TEXT NOT NULL DEFAULT 'pending',
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE TABLE IF NOT EXISTS invitation (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  email TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'editor',
  token TEXT NOT NULL,
  invited_by TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  expires_at TEXT NOT NULL,
  accepted_at TEXT,
  UNIQUE (token)
);

CREATE TABLE IF NOT EXISTS artifact_invite (
  id TEXT PRIMARY KEY,
  artifact_id TEXT NOT NULL,
  email TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'commenter',
  token TEXT NOT NULL,
  invited_by TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  expires_at TEXT NOT NULL,
  accepted_at TEXT,
  UNIQUE (token)
);

CREATE TABLE IF NOT EXISTS collection_invite (
  id TEXT PRIMARY KEY,
  collection_id TEXT NOT NULL,
  email TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'commenter',
  token TEXT NOT NULL,
  invited_by TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  expires_at TEXT NOT NULL,
  accepted_at TEXT,
  UNIQUE (token)
);

CREATE TABLE IF NOT EXISTS workspace_join_link (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'editor',
  token TEXT NOT NULL,
  created_by TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  expires_at TEXT NOT NULL,
  join_count INTEGER NOT NULL DEFAULT 0,
  UNIQUE (org_id),
  UNIQUE (token)
);

CREATE TABLE IF NOT EXISTS signup_attribution (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  source_kind TEXT NOT NULL,
  source_artifact TEXT,
  landing_path TEXT,
  referrer TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  UNIQUE (user_id)
);

CREATE TABLE IF NOT EXISTS instance_operator (
  user_id TEXT PRIMARY KEY,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE TABLE IF NOT EXISTS oauth_client_workspace (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  client_id TEXT NOT NULL,
  org_id TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  UNIQUE (user_id, client_id, org_id)
);

CREATE TABLE IF NOT EXISTS artifact_favorite (
  id TEXT PRIMARY KEY,
  artifact_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  UNIQUE (artifact_id, user_id),
  FOREIGN KEY (artifact_id) REFERENCES artifact(id)
);

CREATE TABLE IF NOT EXISTS follow (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  target TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  UNIQUE (user_id, org_id, kind, target)
);

CREATE TABLE IF NOT EXISTS artifact_tag (
  id TEXT PRIMARY KEY,
  artifact_id TEXT NOT NULL,
  tag TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  UNIQUE (artifact_id, tag),
  FOREIGN KEY (artifact_id) REFERENCES artifact(id)
);

CREATE TABLE IF NOT EXISTS collection (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL DEFAULT 'local',
  title TEXT NOT NULL,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  workspace_access TEXT NOT NULL DEFAULT 'member',
  link_role TEXT NOT NULL DEFAULT 'none',
  password_hash TEXT,
  folder_id TEXT
);

CREATE TABLE IF NOT EXISTS collection_item (
  id TEXT PRIMARY KEY,
  collection_id TEXT NOT NULL,
  artifact_id TEXT NOT NULL,
  folder_id TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  UNIQUE (collection_id, artifact_id),
  FOREIGN KEY (collection_id) REFERENCES collection(id),
  FOREIGN KEY (artifact_id) REFERENCES artifact(id)
);

CREATE TABLE IF NOT EXISTS collection_member (
  id TEXT PRIMARY KEY,
  collection_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  role TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  UNIQUE (collection_id, user_id),
  FOREIGN KEY (collection_id) REFERENCES collection(id)
);

CREATE TABLE IF NOT EXISTS collection_favorite (
  id TEXT PRIMARY KEY,
  collection_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  UNIQUE (collection_id, user_id),
  FOREIGN KEY (collection_id) REFERENCES collection(id)
);

CREATE TABLE IF NOT EXISTS folder (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL DEFAULT 'local',
  collection_id TEXT,
  name TEXT NOT NULL,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE TABLE IF NOT EXISTS template_library (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  scope TEXT NOT NULL DEFAULT 'private',
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at TEXT,
  mutation_token TEXT,
  mutation_started_at TEXT
);

CREATE TABLE IF NOT EXISTS template_library_entry (
  id TEXT PRIMARY KEY,
  library_id TEXT NOT NULL,
  source_artifact_id TEXT NOT NULL,
  source_version INTEGER NOT NULL,
  source_blob_key TEXT NOT NULL,
  source_content_type TEXT NOT NULL,
  kind TEXT NOT NULL,
  category TEXT NOT NULL,
  format TEXT NOT NULL,
  title TEXT NOT NULL,
  description TEXT NOT NULL,
  outcome TEXT NOT NULL,
  sections_json TEXT NOT NULL DEFAULT '[]',
  inputs_json TEXT NOT NULL DEFAULT '[]',
  tags_json TEXT NOT NULL DEFAULT '[]',
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  FOREIGN KEY (library_id) REFERENCES template_library(id)
);

CREATE TABLE IF NOT EXISTS org_settings (
  org_id TEXT PRIMARY KEY,
  settings TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE TABLE IF NOT EXISTS subscription (
  org_id TEXT PRIMARY KEY,
  stripe_customer_id TEXT NOT NULL,
  stripe_subscription_id TEXT,
  tier TEXT NOT NULL,
  billing_interval TEXT NOT NULL,
  status TEXT NOT NULL,
  quantity INTEGER NOT NULL,
  current_period_end TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS slack_install (
  org_id TEXT PRIMARY KEY,
  team_id TEXT NOT NULL,
  team_name TEXT,
  bot_token TEXT NOT NULL,
  bot_user_id TEXT,
  needs_reauth INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE TABLE IF NOT EXISTS slack_thread_link (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  artifact_id TEXT NOT NULL,
  thread_id TEXT NOT NULL,
  channel TEXT NOT NULL,
  message_ts TEXT NOT NULL,
  surface TEXT NOT NULL DEFAULT 'channel_mirror',
  recipient_user_id TEXT,
  slack_user_id TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  UNIQUE (thread_id, channel),
  UNIQUE (channel, message_ts)
);

CREATE TABLE IF NOT EXISTS slack_user_link (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  team_id TEXT NOT NULL,
  slack_user_id TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  origin TEXT NOT NULL DEFAULT 'oauth',
  checked_at TEXT,
  UNIQUE (team_id, slack_user_id)
);

CREATE TABLE IF NOT EXISTS slack_subscription (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  channel_id TEXT NOT NULL,
  channel_name TEXT,
  scope_kind TEXT NOT NULL DEFAULT 'workspace',
  scope_id TEXT NOT NULL DEFAULT '',
  events TEXT NOT NULL DEFAULT '*',
  authors TEXT NOT NULL DEFAULT 'all',
  active INTEGER NOT NULL DEFAULT 1,
  created_by TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  UNIQUE (org_id, channel_id, scope_kind, scope_id)
);

CREATE TABLE IF NOT EXISTS user_notification_pref (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  prefs TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  UNIQUE (org_id, user_id)
);

CREATE TABLE IF NOT EXISTS activity_seen (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  scope TEXT NOT NULL,
  seen_at TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  UNIQUE (user_id, scope)
);

CREATE TABLE IF NOT EXISTS github_app (
  id TEXT PRIMARY KEY,
  app_id TEXT NOT NULL,
  slug TEXT NOT NULL,
  client_id TEXT NOT NULL,
  client_secret TEXT NOT NULL,
  private_key TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE TABLE IF NOT EXISTS domain (
  host TEXT PRIMARY KEY,
  artifact_id TEXT,
  org_id TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'subdomain',
  status TEXT NOT NULL DEFAULT 'active',
  cf_hostname_id TEXT,
  verification TEXT,
  redirect_to TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  FOREIGN KEY (artifact_id) REFERENCES artifact(id)
);

CREATE TABLE IF NOT EXISTS review_round (
  id TEXT PRIMARY KEY,
  artifact_id TEXT NOT NULL,
  version INTEGER NOT NULL,
  requested_by TEXT NOT NULL,
  requested_by_name TEXT,
  requested_for TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'pending',
  note TEXT,
  resolved_by TEXT,
  resolved_by_name TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  resolved_at TEXT,
  FOREIGN KEY (artifact_id) REFERENCES artifact(id)
);

CREATE TABLE IF NOT EXISTS context (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  name TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  manifest_artifact_id TEXT NOT NULL,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  runner_seen_at TEXT,
  ask_policy TEXT NOT NULL DEFAULT 'invited',
  max_run_ms INTEGER,
  max_concurrency INTEGER NOT NULL DEFAULT 1,
  connection_ids TEXT,
  environment_bindings TEXT,
  repository_bindings TEXT,
  repository_revision INTEGER NOT NULL DEFAULT 0,
  config TEXT,
  import_source TEXT,
  import_ref TEXT,
  code_url TEXT,
  analysis_artifact_id TEXT,
  UNIQUE (org_id, name),
  FOREIGN KEY (manifest_artifact_id) REFERENCES artifact(id)
);

CREATE TABLE IF NOT EXISTS context_asker (
  id TEXT PRIMARY KEY,
  context_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  added_by TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  UNIQUE (context_id, user_id),
  FOREIGN KEY (context_id) REFERENCES context(id)
);

CREATE TABLE IF NOT EXISTS import_job (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  context_id TEXT NOT NULL,
  requested_by TEXT NOT NULL,
  kind TEXT NOT NULL,
  ref TEXT NOT NULL,
  scope TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'pending',
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  lease_until TEXT,
  error_code TEXT,
  error_detail TEXT,
  paper_artifact_id TEXT,
  manifest_version INTEGER,
  resolved_version INTEGER,
  code_status TEXT,
  code_error TEXT,
  code_ref TEXT,
  code_commit TEXT,
  claim_token TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  UNIQUE (context_id),
  FOREIGN KEY (context_id) REFERENCES context(id)
);

CREATE TABLE IF NOT EXISTS import_lease (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  scope TEXT NOT NULL DEFAULT '',
  holder TEXT,
  lease_until TEXT,
  next_allowed_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE TABLE IF NOT EXISTS report (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL DEFAULT 'default',
  artifact_id TEXT NOT NULL,
  artifact_short_id TEXT NOT NULL,
  reason TEXT NOT NULL,
  detail TEXT,
  reporter TEXT,
  state TEXT NOT NULL DEFAULT 'open',
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE TABLE IF NOT EXISTS audit_log (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL DEFAULT 'default',
  action TEXT NOT NULL,
  artifact_id TEXT,
  actor TEXT NOT NULL,
  actor_id TEXT,
  detail TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE TABLE IF NOT EXISTS asset (
  hash TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  content_type TEXT NOT NULL,
  size_bytes INTEGER NOT NULL,
  width INTEGER,
  height INTEGER,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE TABLE IF NOT EXISTS view (
    id TEXT PRIMARY KEY,
    artifact_id TEXT NOT NULL REFERENCES artifact(id),
    version INTEGER NOT NULL,
    viewer TEXT NOT NULL,
    viewer_kind TEXT NOT NULL DEFAULT 'anon',
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
  );

CREATE TABLE IF NOT EXISTS view_read (
    artifact_id TEXT NOT NULL REFERENCES artifact(id),
    viewer TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    PRIMARY KEY (artifact_id, viewer)
  );

CREATE INDEX IF NOT EXISTS ortam_host_expiry ON ortam_host (expires_at);

CREATE INDEX IF NOT EXISTS job_agent_status ON job (agent_id, status, created_at);

CREATE INDEX IF NOT EXISTS job_org_created ON job (org_id, created_at);

CREATE INDEX IF NOT EXISTS job_parent ON job (parent_id);

CREATE INDEX IF NOT EXISTS job_status_lease ON job (status, lease_until);

CREATE INDEX IF NOT EXISTS job_message_job ON job_message (job_id, created_at);

CREATE INDEX IF NOT EXISTS agent_trigger_agent ON agent_trigger (agent_id);

CREATE INDEX IF NOT EXISTS agent_trigger_org ON agent_trigger (org_id);

CREATE INDEX IF NOT EXISTS model_account_org_user ON model_account (org_id, user_id);

CREATE INDEX IF NOT EXISTS artifact_scan_event_artifact ON artifact_scan_event (org_id, artifact_id, occurred_at);

CREATE INDEX IF NOT EXISTS artifact_scan_event_session ON artifact_scan_event (org_id, scanned_by, opaque_session_id, occurred_at);

CREATE INDEX IF NOT EXISTS artifact_scan_coverage_workspace ON artifact_scan_coverage (org_id, scanned_at);

CREATE INDEX IF NOT EXISTS skill_relation_incoming ON skill_relation (org_id, target_artifact_id, target_version);

CREATE INDEX IF NOT EXISTS skill_installation_skill ON skill_installation (org_id, skill_artifact_id, updated_at);

CREATE INDEX IF NOT EXISTS skill_scan_coverage_workspace ON skill_scan_coverage (org_id, scanned_at);

CREATE INDEX IF NOT EXISTS skill_use_skill ON skill_use (org_id, skill_artifact_id, occurred_at);

CREATE INDEX IF NOT EXISTS artifact_skill_link_skill ON artifact_skill_link (org_id, skill_artifact_id, created_at);

CREATE INDEX IF NOT EXISTS invitation_org_email ON invitation (org_id, email);

CREATE INDEX IF NOT EXISTS artifact_invite_artifact_email ON artifact_invite (artifact_id, email);

CREATE INDEX IF NOT EXISTS collection_invite_collection_email ON collection_invite (collection_id, email);

CREATE INDEX IF NOT EXISTS template_library_entry_library ON template_library_entry (library_id, created_at);

CREATE INDEX IF NOT EXISTS slack_user_link_user ON slack_user_link (team_id, user_id);

CREATE INDEX IF NOT EXISTS slack_subscription_org ON slack_subscription (org_id, active);

CREATE INDEX IF NOT EXISTS review_round_artifact ON review_round (artifact_id, requested_for);

CREATE INDEX IF NOT EXISTS asset_org ON asset (org_id);

CREATE UNIQUE INDEX IF NOT EXISTS job_trigger_window ON job (trigger_id, scheduled_for) WHERE trigger_id IS NOT NULL AND scheduled_for IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS job_dedupe_open ON job (agent_id, asked_by, dedupe_key) WHERE dedupe_key IS NOT NULL AND status IN ('queued', 'running', 'needs_you');

DROP INDEX IF EXISTS job_machine_holder;

CREATE INDEX IF NOT EXISTS job_report ON job (org_id, report_artifact_id) WHERE report_artifact_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS artifact_org_created ON artifact (org_id, created_at, id);

CREATE INDEX IF NOT EXISTS artifact_org_archived_created ON artifact (org_id, archived_at, created_at, id);

CREATE INDEX IF NOT EXISTS view_artifact_time ON view (artifact_id, created_at);

CREATE INDEX IF NOT EXISTS delivery_due ON webhook_delivery (status, next_attempt_at);

CREATE INDEX IF NOT EXISTS render_job_due ON render_job (status, next_attempt_at);

CREATE INDEX IF NOT EXISTS version_open_session ON version (created_at) WHERE edit_session IS NOT NULL;

CREATE INDEX IF NOT EXISTS export_job_due ON export_job (renderer_scope, status, next_attempt_at);

CREATE INDEX IF NOT EXISTS export_job_artifact ON export_job (artifact_id, created_at);

CREATE INDEX IF NOT EXISTS import_job_due ON import_job (scope, status, next_attempt_at);

CREATE INDEX IF NOT EXISTS context_import ON context (org_id, import_source, import_ref);

CREATE INDEX IF NOT EXISTS context_analysis ON context (analysis_artifact_id);

CREATE INDEX IF NOT EXISTS notification_user_time ON notification (user_id, created_at);

CREATE INDEX IF NOT EXISTS agent_mention_inbox ON agent_mention (agent_id, state, created_at);

CREATE INDEX IF NOT EXISTS favorite_user ON artifact_favorite (user_id);

CREATE INDEX IF NOT EXISTS collection_favorite_user_idx ON collection_favorite (user_id);

CREATE INDEX IF NOT EXISTS artifact_member_by_user ON artifact_member (user_id);

CREATE INDEX IF NOT EXISTS tag_name ON artifact_tag (tag);

CREATE INDEX IF NOT EXISTS collection_item_artifact ON collection_item (artifact_id);

CREATE INDEX IF NOT EXISTS collection_member_user ON collection_member (user_id);

CREATE INDEX IF NOT EXISTS template_library_org_scope ON template_library (org_id, scope, created_at);

CREATE INDEX IF NOT EXISTS template_library_scope_time ON template_library (scope, created_at, id);

CREATE INDEX IF NOT EXISTS template_library_owner ON template_library (created_by, created_at);

CREATE INDEX IF NOT EXISTS domain_artifact ON domain (artifact_id);

CREATE INDEX IF NOT EXISTS comment_artifact_state ON comment (artifact_id, state);

CREATE INDEX IF NOT EXISTS report_state ON report (state, created_at);

CREATE INDEX IF NOT EXISTS audit_workspace ON audit_log (org_id, created_at, id);

CREATE INDEX IF NOT EXISTS audit_artifact ON audit_log (artifact_id, created_at);

CREATE INDEX IF NOT EXISTS job_message_author_recent ON job_message (author_id, created_at);

CREATE VIRTUAL TABLE IF NOT EXISTS artifact_search USING fts5(text, artifact_id UNINDEXED, org_id UNINDEXED, tokenize='unicode61 remove_diacritics 0');
