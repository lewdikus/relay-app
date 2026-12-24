import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import type {
  ActivityEvent,
  AgentRecord,
  AppSettings,
  ChatTurn,
  ChatTurnEvent,
  HaceReviewComment,
  HaceReviewLink,
  HaceReviewRecord,
  HandoffNoteSummary,
  IntegrationKey,
  ItemOption,
  MetaProposal,
  ModelRoutingRule,
  NeedsYouItem,
  OutboundWebhook,
  ProjectAttachment,
  ProjectBrief,
  ProjectRecord,
  ProjectSchedule,
  ProjectTemplate,
  ProjectWithStages,
  ScheduleCadence,
  StageArtifact,
  StageRecord,
  StageReviewEntry,
  StageStep,
  StatusDocSnapshot,
  StudioDriveFile,
  StudioDrivePeer,
  StudioDriveRevision,
  StudioDriveSyncMode,
  AgentBackupStatus,
  HubBackupSnapshot,
  RoutineApprovalMode,
  RoutineDecisionPayload,
  RoutineRecord,
  RoutineRunKind,
  RoutineRunRecord,
  RoutineRunStatus,
  StudioRule,
  TemplateStageSpec,
  TurnStatus,
  YuehStageSummary,
} from '../../shared/types.js';

const DATA_DIR = process.env.RELAY_DATA_DIR || path.resolve(process.cwd(), 'data');
export const UPLOADS_DIR = path.join(DATA_DIR, 'uploads');
const DB_PATH = path.join(DATA_DIR, 'relay.db');

fs.mkdirSync(UPLOADS_DIR, { recursive: true });

export const db = new DatabaseSync(DB_PATH);
db.exec('PRAGMA journal_mode = WAL;');
db.exec('PRAGMA foreign_keys = ON;');

export function nowIso(): string {
  return new Date().toISOString();
}

export function makeId(prefix: string): string {
  return `${prefix}_${crypto.randomBytes(6).toString('hex')}`;
}

export function hashToken(token: string): string {
  return crypto.createHash('sha256').update(token).digest('hex');
}

export function initDb(): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS agents (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      title TEXT NOT NULL,
      specialty TEXT NOT NULL,
      capabilities TEXT NOT NULL DEFAULT '[]',
      runner_mode TEXT NOT NULL DEFAULT 'cli',
      cli_command TEXT NOT NULL DEFAULT 'claude -p "{{prompt}}"',
      working_dir TEXT NOT NULL DEFAULT '',
      shared_repo_dir TEXT NOT NULL DEFAULT '',
      skills_dir TEXT NOT NULL DEFAULT '',
      provider TEXT NOT NULL DEFAULT 'anthropic',
      model TEXT NOT NULL DEFAULT 'claude-sonnet-4-6',
      system_prompt TEXT NOT NULL DEFAULT '',
      machine_name TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'offline',
      active_task_id TEXT,
      last_seen_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS projects (
      id TEXT PRIMARY KEY,
      seq_num INTEGER UNIQUE NOT NULL,
      external_id TEXT UNIQUE NOT NULL,
      title TEXT NOT NULL,
      direction TEXT NOT NULL DEFAULT '',
      client TEXT NOT NULL DEFAULT '',
      source TEXT NOT NULL DEFAULT 'web',
      source_ref TEXT,
      links TEXT NOT NULL DEFAULT '[]',
      attachments TEXT NOT NULL DEFAULT '[]',
      assignees TEXT NOT NULL DEFAULT '[]',
      state TEXT NOT NULL DEFAULT 'intake',
      risk_tier INTEGER NOT NULL DEFAULT 1,
      team_overrides TEXT NOT NULL DEFAULT '',
      brief TEXT,
      auto_advance INTEGER NOT NULL DEFAULT 1,
      callback_url TEXT,
      idempotency_key TEXT UNIQUE,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS stages (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      position INTEGER NOT NULL,
      title TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      owner TEXT NOT NULL,
      state TEXT NOT NULL DEFAULT 'pending',
      deliverables TEXT NOT NULL DEFAULT '[]',
      requires_approval INTEGER NOT NULL DEFAULT 0,
      risk_tier INTEGER NOT NULL DEFAULT 1,
      role TEXT NOT NULL DEFAULT 'builder_well_specified',
      effort TEXT NOT NULL DEFAULT 'medium',
      write_scope TEXT NOT NULL DEFAULT '',
      attempt_count INTEGER NOT NULL DEFAULT 0,
      max_attempts INTEGER NOT NULL DEFAULT 3,
      author_provider TEXT,
      review_status TEXT NOT NULL DEFAULT 'none',
      review_summary TEXT,
      reviewer_provider TEXT,
      model_hint TEXT,
      output_summary TEXT,
      artifacts TEXT NOT NULL DEFAULT '[]',
      live_log TEXT NOT NULL DEFAULT '',
      error_message TEXT,
      started_at TEXT,
      completed_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_stages_project ON stages(project_id, position);

    CREATE TABLE IF NOT EXISTS needs_you_items (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      id TEXT UNIQUE NOT NULL,
      external_id TEXT UNIQUE NOT NULL,
      project_id TEXT REFERENCES projects(id) ON DELETE CASCADE,
      stage_id TEXT REFERENCES stages(id) ON DELETE SET NULL,
      kind TEXT NOT NULL,
      title TEXT NOT NULL,
      body TEXT NOT NULL DEFAULT '',
      risk TEXT NOT NULL DEFAULT 'low',
      machine TEXT NOT NULL DEFAULT '',
      options TEXT NOT NULL DEFAULT '[]',
      answer_mode TEXT NOT NULL DEFAULT 'phone',
      require_face_id INTEGER NOT NULL DEFAULT 0,
      sealed INTEGER NOT NULL DEFAULT 0,
      state TEXT NOT NULL DEFAULT 'waiting',
      expires_at TEXT,
      files TEXT NOT NULL DEFAULT '[]',
      stages TEXT NOT NULL DEFAULT '[]',
      answered_option_id TEXT,
      answered_text TEXT,
      answered_device TEXT,
      answered_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_items_state ON needs_you_items(state, seq);

    CREATE TABLE IF NOT EXISTS used_nonces (
      nonce TEXT PRIMARY KEY,
      item_id TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS pairing_codes (
      code TEXT PRIMARY KEY,
      label TEXT NOT NULL DEFAULT 'Yueh',
      expires_at TEXT NOT NULL,
      used_at TEXT,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS api_keys (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      provider TEXT NOT NULL,
      token_hash TEXT UNIQUE NOT NULL,
      token_prefix TEXT NOT NULL,
      active INTEGER NOT NULL DEFAULT 1,
      last_used_at TEXT,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS outbound_webhooks (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      url TEXT NOT NULL,
      secret TEXT NOT NULL DEFAULT '',
      events TEXT NOT NULL DEFAULT '["*"]',
      active INTEGER NOT NULL DEFAULT 1,
      last_status INTEGER,
      last_sent_at TEXT,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS chat_turns (
      id TEXT PRIMARY KEY,
      agent_id TEXT NOT NULL,
      project_id TEXT,
      prompt TEXT NOT NULL,
      files TEXT NOT NULL DEFAULT '[]',
      status TEXT NOT NULL DEFAULT 'running',
      reply TEXT,
      idempotency_key TEXT UNIQUE,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS chat_turn_events (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      turn_id TEXT NOT NULL REFERENCES chat_turns(id) ON DELETE CASCADE,
      type TEXT NOT NULL,
      data TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_turn_events ON chat_turn_events(turn_id, seq);

    CREATE TABLE IF NOT EXISTS uploaded_files (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      stored_path TEXT NOT NULL,
      mime_type TEXT NOT NULL DEFAULT 'application/octet-stream',
      size INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS activity_events (
      id TEXT PRIMARY KEY,
      project_id TEXT,
      actor TEXT NOT NULL,
      kind TEXT NOT NULL,
      summary TEXT NOT NULL,
      meta TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS agent_connect_codes (
      code TEXT PRIMARY KEY,
      agent_id TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      used_at TEXT,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS hace_reviews (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      stage_id TEXT NOT NULL REFERENCES stages(id) ON DELETE CASCADE,
      mode TEXT NOT NULL DEFAULT 'real',
      round_number INTEGER NOT NULL DEFAULT 1,
      previous_review_id TEXT,
      status TEXT NOT NULL DEFAULT 'uploading',
      decision TEXT,
      reviewer_email TEXT,
      identity TEXT,
      summary TEXT,
      comments TEXT NOT NULL DEFAULT '[]',
      links TEXT NOT NULL DEFAULT '[]',
      needs_you_item_id TEXT,
      decided_at TEXT,
      expires_at TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_hace_stage ON hace_reviews(stage_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_hace_status ON hace_reviews(status);
    CREATE INDEX IF NOT EXISTS idx_activity_created ON activity_events(created_at DESC);

    CREATE TABLE IF NOT EXISTS studio_rules (
      id TEXT PRIMARY KEY,
      scope TEXT NOT NULL DEFAULT 'studio',
      client TEXT NOT NULL DEFAULT '',
      title TEXT NOT NULL,
      body TEXT NOT NULL,
      review_by TEXT,
      enabled INTEGER NOT NULL DEFAULT 1,
      source_item_id TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS project_templates (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      client TEXT NOT NULL DEFAULT '',
      direction TEXT NOT NULL DEFAULT '',
      risk_tier INTEGER NOT NULL DEFAULT 1,
      execution_mode TEXT NOT NULL DEFAULT 'team',
      single_agent_id TEXT,
      stages TEXT NOT NULL DEFAULT '[]',
      source_project_id TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS project_schedules (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      template_id TEXT NOT NULL REFERENCES project_templates(id) ON DELETE CASCADE,
      client TEXT NOT NULL DEFAULT '',
      cadence TEXT NOT NULL DEFAULT 'weekly',
      day_of_week INTEGER,
      day_of_month INTEGER,
      time_hhmm TEXT NOT NULL DEFAULT '09:00',
      auto_start INTEGER NOT NULL DEFAULT 0,
      enabled INTEGER NOT NULL DEFAULT 1,
      last_run_at TEXT,
      next_run_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_rules_scope ON studio_rules(scope, enabled);
    CREATE INDEX IF NOT EXISTS idx_schedules_enabled ON project_schedules(enabled, next_run_at);

    CREATE TABLE IF NOT EXISTS meta_proposals (
      id TEXT PRIMARY KEY,
      scope TEXT NOT NULL DEFAULT 'studio',
      client TEXT NOT NULL DEFAULT '',
      title TEXT NOT NULL,
      body TEXT NOT NULL,
      evidence TEXT NOT NULL DEFAULT '[]',
      suggested_review_by TEXT,
      state TEXT NOT NULL DEFAULT 'pending',
      saved_rule_id TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_meta_proposals_state ON meta_proposals(state, created_at DESC);

    CREATE TABLE IF NOT EXISTS studio_drive_files (
      rel_path TEXT PRIMARY KEY,
      sha256 TEXT NOT NULL,
      size INTEGER NOT NULL DEFAULT 0,
      mime_type TEXT NOT NULL DEFAULT 'application/octet-stream',
      version INTEGER NOT NULL DEFAULT 1,
      sync_mode TEXT NOT NULL DEFAULT 'auto',
      updated_by TEXT NOT NULL DEFAULT 'hub',
      mtime_ms INTEGER NOT NULL DEFAULT 0,
      deleted_at TEXT,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_drive_files_sha ON studio_drive_files(sha256);
    CREATE INDEX IF NOT EXISTS idx_drive_files_deleted ON studio_drive_files(deleted_at);

    CREATE TABLE IF NOT EXISTS studio_drive_revisions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      rel_path TEXT NOT NULL,
      version INTEGER NOT NULL,
      sha256 TEXT NOT NULL,
      size INTEGER NOT NULL DEFAULT 0,
      action TEXT NOT NULL DEFAULT 'upsert',
      actor TEXT NOT NULL DEFAULT 'hub',
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_drive_rev_path ON studio_drive_revisions(rel_path, id DESC);

    CREATE TABLE IF NOT EXISTS studio_drive_peers (
      agent_id TEXT PRIMARY KEY,
      sync_dir TEXT NOT NULL DEFAULT '',
      last_seq INTEGER NOT NULL DEFAULT 0,
      file_count INTEGER NOT NULL DEFAULT 0,
      pending_uploads INTEGER NOT NULL DEFAULT 0,
      last_sync_at TEXT,
      last_error TEXT,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS studio_agent_backups (
      agent_id TEXT PRIMARY KEY,
      source_dir TEXT NOT NULL DEFAULT '',
      file_count INTEGER NOT NULL DEFAULT 0,
      total_bytes INTEGER NOT NULL DEFAULT 0,
      uploaded_last_run INTEGER NOT NULL DEFAULT 0,
      includes_private INTEGER NOT NULL DEFAULT 1,
      last_backup_at TEXT,
      last_error TEXT,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS studio_backup_files (
      agent_id TEXT NOT NULL,
      rel_path TEXT NOT NULL,
      r2_key TEXT NOT NULL,
      sha256 TEXT NOT NULL,
      size INTEGER NOT NULL DEFAULT 0,
      mtime_ms INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (agent_id, rel_path)
    );

    CREATE TABLE IF NOT EXISTS studio_hub_backups (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      r2_key TEXT NOT NULL,
      size_bytes INTEGER NOT NULL DEFAULT 0,
      sha256 TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS agent_routines (
      id TEXT PRIMARY KEY,
      slug TEXT UNIQUE NOT NULL,
      name TEXT NOT NULL,
      agent_id TEXT NOT NULL,
      prompt TEXT NOT NULL,
      skill_path TEXT,
      timezone TEXT NOT NULL DEFAULT 'America/Denver',
      days_of_week TEXT NOT NULL DEFAULT '[0,1,2,3,4,5,6]',
      times_hhmm TEXT NOT NULL DEFAULT '["09:00"]',
      start_date TEXT,
      resource_locks TEXT NOT NULL DEFAULT '[]',
      builtin_tools TEXT,
      allowed_tools TEXT,
      disallowed_tools TEXT,
      approval_mode TEXT NOT NULL DEFAULT 'none',
      allow_side_effect_retry INTEGER NOT NULL DEFAULT 0,
      enabled INTEGER NOT NULL DEFAULT 0,
      last_run_at TEXT,
      last_status TEXT,
      last_summary TEXT,
      next_run_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_agent_routines_enabled ON agent_routines(enabled, next_run_at);

    CREATE TABLE IF NOT EXISTS routine_runs (
      id TEXT PRIMARY KEY,
      routine_id TEXT NOT NULL REFERENCES agent_routines(id) ON DELETE CASCADE,
      agent_id TEXT NOT NULL,
      kind TEXT NOT NULL DEFAULT 'scheduled',
      scheduled_for TEXT,
      status TEXT NOT NULL DEFAULT 'running',
      summary TEXT NOT NULL DEFAULT '',
      raw_output TEXT NOT NULL DEFAULT '',
      decision_payload TEXT,
      needs_you_item_id TEXT,
      parent_run_id TEXT,
      started_at TEXT NOT NULL,
      finished_at TEXT,
      error TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_routine_runs_routine ON routine_runs(routine_id, started_at DESC);
    CREATE INDEX IF NOT EXISTS idx_routine_runs_slot ON routine_runs(routine_id, scheduled_for);

    CREATE TABLE IF NOT EXISTS yueh_v2_devices (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      token_hash TEXT UNIQUE NOT NULL,
      passkey_credential_id TEXT,
      passkey_public_key_spki TEXT,
      passkey_sign_count INTEGER NOT NULL DEFAULT 0,
      quiet_hours_start TEXT,
      quiet_hours_end TEXT,
      push_batch_mode TEXT NOT NULL DEFAULT 'immediate',
      push_daily_brief INTEGER NOT NULL DEFAULT 0,
      last_seen_at TEXT,
      created_at TEXT NOT NULL,
      revoked_at TEXT
    );

    CREATE TABLE IF NOT EXISTS yueh_v2_push_subs (
      id TEXT PRIMARY KEY,
      device_id TEXT NOT NULL REFERENCES yueh_v2_devices(id) ON DELETE CASCADE,
      endpoint TEXT UNIQUE NOT NULL,
      p256dh TEXT NOT NULL,
      auth TEXT NOT NULL,
      created_at TEXT NOT NULL,
      last_pushed_at TEXT
    );

    CREATE TABLE IF NOT EXISTS yueh_v2_brief_reads (
      device_id TEXT NOT NULL REFERENCES yueh_v2_devices(id) ON DELETE CASCADE,
      run_id TEXT NOT NULL,
      read_at TEXT NOT NULL,
      PRIMARY KEY (device_id, run_id)
    );
  `);

  runColumnMigrations();
  seedDefaults();
  normalizeExistingData();
}

function normalizeExistingData(): void {
  // On boot, no remote WS workers are connected yet -> never show stale Online/Working for remote Macs.
  // Agents configured to run directly on This Mac stay Online.
  db.prepare(
    `UPDATE agents SET status = CASE WHEN run_on_hub = 1 AND machine_name = 'This Mac' THEN 'online' ELSE 'offline' END, active_task_id = NULL`
  ).run();

  // Normalize short roles and friendly Mac names on upgraded DBs
  const friendly: Record<string, { title: string; machine: string; effort: string }> = {
    adam: { title: 'Design', machine: "Adam's Mac mini", effort: 'high' },
    bob: { title: 'Dev', machine: "Bob's Mac mini M5 Pro", effort: 'high' },
    cami: { title: 'Marketing', machine: "Cami's Mac mini", effort: 'medium' },
    zach: { title: 'Generalist', machine: "Zach's Mac mini", effort: 'high' },
  };
  const rows = db.prepare('SELECT id, title, machine_name, effort FROM agents').all() as Array<{
    id: string;
    title: string;
    machine_name: string;
    effort: string;
  }>;
  for (const r of rows) {
    const f = friendly[r.id];
    if (!f) continue;
    const needsMachine =
      !r.machine_name ||
      r.machine_name.includes('(sim)') ||
      r.machine_name.endsWith('.local');
    const needsEffort = !r.effort;
    if (needsMachine || needsEffort) {
      db.prepare('UPDATE agents SET machine_name = ?, effort = ? WHERE id = ?').run(
        needsMachine ? f.machine : r.machine_name,
        needsEffort ? f.effort : r.effort,
        r.id
      );
    }
  }

  // Auto-generate a strong worker_token if not yet set so /ws/worker always requires auth
  const existingTokenRow = db
    .prepare("SELECT value FROM settings WHERE key = 'worker_token'")
    .get() as { value: string } | undefined;
  let currentToken = '';
  if (existingTokenRow) {
    try {
      currentToken = String(JSON.parse(existingTokenRow.value) || '');
    } catch {
      currentToken = existingTokenRow.value || '';
    }
  }
  if (!currentToken) {
    const generated = `rly_wrk_${crypto.randomBytes(24).toString('hex')}`;
    db.prepare(
      "INSERT INTO settings (key, value) VALUES ('worker_token', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value"
    ).run(JSON.stringify(generated));
  }
}

function ensureColumn(table: string, col: string, definition: string): void {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
  if (!cols.some((c) => c.name === col)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${definition};`);
  }
}

function runColumnMigrations(): void {
  ensureColumn('agents', 'tools', "TEXT NOT NULL DEFAULT '[]'");
  ensureColumn('agents', 'run_on_hub', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn('agents', 'auto_assign', 'INTEGER NOT NULL DEFAULT 1');
  ensureColumn('agents', 'memory_dir', "TEXT NOT NULL DEFAULT ''");
  ensureColumn('agents', 'handoffs_dir', "TEXT NOT NULL DEFAULT ''");
  ensureColumn('agents', 'account_name', "TEXT NOT NULL DEFAULT ''");
  ensureColumn('agents', 'effort', "TEXT NOT NULL DEFAULT 'medium'");
  ensureColumn('projects', 'risk_tier', 'INTEGER NOT NULL DEFAULT 1');
  ensureColumn('projects', 'team_overrides', "TEXT NOT NULL DEFAULT ''");
  ensureColumn('projects', 'execution_mode', "TEXT NOT NULL DEFAULT 'team'");
  ensureColumn('projects', 'single_agent_id', 'TEXT');
  ensureColumn('projects', 'initiative_type', "TEXT NOT NULL DEFAULT 'project'");
  ensureColumn('projects', 'folder_path', 'TEXT');
  ensureColumn('projects', 'initiative_owner', 'TEXT');
  ensureColumn('projects', 'status_snapshot', 'TEXT');
  ensureColumn('projects', 'reviewer_email', "TEXT NOT NULL DEFAULT ''");
  ensureColumn('projects', 'handoff_notes', "TEXT NOT NULL DEFAULT '[]'");
  ensureColumn('projects', 'priority', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn('projects', 'autonomy_mode', "TEXT NOT NULL DEFAULT 'checkpoints'");
  ensureColumn('hace_reviews', 'audience', "TEXT NOT NULL DEFAULT 'internal'");
  ensureColumn('hace_reviews', 'bundle_sha256', 'TEXT');
  ensureColumn('stages', 'risk_tier', 'INTEGER NOT NULL DEFAULT 1');
  ensureColumn('stages', 'role', "TEXT NOT NULL DEFAULT 'builder_well_specified'");
  ensureColumn('stages', 'effort', "TEXT NOT NULL DEFAULT 'medium'");
  ensureColumn('stages', 'write_scope', "TEXT NOT NULL DEFAULT ''");
  ensureColumn('stages', 'attempt_count', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn('stages', 'max_attempts', 'INTEGER NOT NULL DEFAULT 3');
  ensureColumn('stages', 'author_provider', 'TEXT');
  ensureColumn('stages', 'review_status', "TEXT NOT NULL DEFAULT 'none'");
  ensureColumn('stages', 'review_summary', 'TEXT');
  ensureColumn('stages', 'reviewer_provider', 'TEXT');
  ensureColumn('stages', 'reviews', "TEXT NOT NULL DEFAULT '[]'");
  ensureColumn('stages', 'steps', "TEXT NOT NULL DEFAULT '[]'");
  ensureColumn('agents', 'installed_providers', "TEXT NOT NULL DEFAULT '[]'");
  ensureColumn('agents', 'max_concurrent_stages', 'INTEGER NOT NULL DEFAULT 1');
  ensureColumn('stages', 'provider_hint', 'TEXT');
  ensureColumn('stages', 'resource_locks', "TEXT NOT NULL DEFAULT '[]'");
  ensureColumn('stages', 'depends_on', 'TEXT DEFAULT NULL');
  ensureColumn('stages', 'paid_api', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn('stages', 'export_check', 'TEXT');
  ensureColumn('stages', 'usage', 'TEXT');
  ensureColumn('chat_turns', 'conversation_id', 'TEXT');
  ensureColumn('uploaded_files', 'sha256', "TEXT NOT NULL DEFAULT ''");
  ensureColumn('needs_you_items', 'meta', "TEXT NOT NULL DEFAULT '{}'");
  ensureColumn('needs_you_items', 'change_seq', 'INTEGER NOT NULL DEFAULT 0');
  db.exec(`
    UPDATE needs_you_items SET change_seq = seq WHERE change_seq = 0;
    CREATE INDEX IF NOT EXISTS idx_items_change_seq ON needs_you_items(change_seq);
    UPDATE chat_turns SET status = 'failed', updated_at = '${nowIso()}' WHERE status IN ('running', 'queued');
  `);
}

const DEFAULT_MODEL_ROUTING: ModelRoutingRule[] = [
  {
    role: 'orchestrator_plan',
    label: 'Briefs and stage plans',
    provider: 'anthropic',
    model: 'opus',
    effort: 'high',
    preferred_reviewer: 'openai',
    notes: 'Planning, briefs, risk levels, write scopes, and integration decisions.',
  },
  {
    role: 'orchestrator_chat',
    label: 'Chat and triage',
    provider: 'anthropic',
    model: 'sonnet',
    effort: 'medium',
    preferred_reviewer: 'none',
    notes: 'Conversational intake, status updates, and fast triage.',
  },
  {
    role: 'fast_summary',
    label: 'Status summaries',
    provider: 'anthropic',
    model: 'haiku',
    effort: 'low',
    preferred_reviewer: 'none',
    notes: 'Low-effort sweeps, formatting, and short status summaries.',
  },
  {
    role: 'independent_review',
    label: 'Reviews',
    provider: 'openai',
    model: 'default',
    effort: 'high',
    preferred_reviewer: 'openai',
    notes: 'Uses another installed CLI provider when available.',
  },
];

const DEFAULT_SKILL_CANDIDATE = path.join(
  os.homedir(),
  'Developer/skills/skills/multi-model-teams/SKILL.md'
);

const DEFAULT_CLIENTS_CANDIDATE = path.join(
  os.homedir(),
  'Library/CloudStorage/Dropbox-Yueh/Yueh Team Folder/Clients'
);

function defaultSettings(): AppSettings {
  const port = process.env.PORT || '4181';
  const hostname = os.hostname();
  const detectedSkillPath =
    process.env.MODEL_ROUTING_SKILL_PATH ||
    (fs.existsSync(DEFAULT_SKILL_CANDIDATE) ? DEFAULT_SKILL_CANDIDATE : '');
  const detectedClientsFolder =
    process.env.CLIENTS_FOLDER ||
    (fs.existsSync(DEFAULT_CLIENTS_CANDIDATE) ? DEFAULT_CLIENTS_CANDIDATE : '~/clients');
  return {
    hub_name: 'Relay',
    hub_url: `http://${hostname}:${port}`,
    relay_description:
      'Turns briefs into stages, routes each stage to the right agent, runs reviews and asks you only when it needs a decision.',
    client_folder: detectedClientsFolder,
    appearance: 'dark',
    review_policy: 'normal_and_high',
    approval_cadence: 'checkpoints',
    auto_fix_review_rounds: 2,
    max_attempts_default: 3,
    yueh_source_prefix: process.env.YUEH_SOURCE_PREFIX || 'kynes',
    worker_token: process.env.WORKER_TOKEN || '',
    default_provider: 'anthropic',
    anthropic_api_key: process.env.ANTHROPIC_API_KEY || '',
    gemini_api_key: process.env.GEMINI_API_KEY || '',
    openai_api_key: process.env.OPENAI_API_KEY || '',
    claude_cli_path: process.env.CLAUDE_CLI_PATH || '',
    gemini_cli_path: process.env.GEMINI_CLI_PATH || '',
    codex_cli_path: process.env.CODEX_CLI_PATH || '',
    model_routing_skill_path: detectedSkillPath,
    model_routing_skill_content: '',
    model_routing_rules: DEFAULT_MODEL_ROUTING,
    inbound_sources: [
      {
        id: 'amply-os',
        name: 'Amply OS',
        description: 'Requests become projects.',
        adapter: 'generic',
        online: true,
      },
      {
        id: 'apollo-crm',
        name: 'Apollo Studios CRM',
        description: 'Requests become projects.',
        adapter: 'generic',
        online: false,
      },
    ],
    require_brief_approval: true,
    auto_advance_default: true,
    hace_default_reviewer_email: 'luke@joinamply.com',
  };
}

function seedDefaults(): void {
  const existingSettings = db.prepare('SELECT key FROM settings').all() as Array<{ key: string }>;
  const existingKeys = new Set(existingSettings.map((r) => r.key));
  const defaults = defaultSettings();

  const insertSetting = db.prepare('INSERT INTO settings (key, value) VALUES (?, ?)');
  for (const [k, v] of Object.entries(defaults)) {
    if (!existingKeys.has(k)) {
      insertSetting.run(k, JSON.stringify(v));
    }
  }

  const now = nowIso();
  const seedAgents: Array<Omit<AgentRecord, 'created_at' | 'updated_at'>> = [
    {
      id: 'adam',
      name: 'Adam',
      title: 'Design',
      specialty: 'Brand, guidelines, UI and site design, video and motion.',
      capabilities: [
        'Branding & Identity',
        'Brand Guidelines',
        'Website Design',
        'Product & UI Design',
        'Video Production',
        'Motion & Animation',
      ],
      tools: ['Figma', 'Hace', 'Google Drive'],
      run_on_hub: false,
      auto_assign: true,
      runner_mode: 'cli',
      cli_command: 'claude -p "{{prompt}}"',
      working_dir: '~/Desktop/Adam',
      shared_repo_dir: '~/Library/CloudStorage/Dropbox-Yueh/Yueh Team Folder/Clients',
      skills_dir: '~/Developer/skills/skills',
      memory_dir: '~/Desktop/Adam/Memory',
      handoffs_dir: '~/Desktop/Adam/Handoffs',
      account_name: 'adam',
      provider: 'anthropic',
      model: 'claude-sonnet-4-6',
      effort: 'high',
      system_prompt:
        'You are Adam, the lead Design & Creative agent. Own branding, visual direction, brand guidelines, product & web design, video production, and animation. Preserve and use your local agent folder, skills repo, and shared client repo. Return crisp deliverables, file paths, and clear next-step handoff notes for Bob and Cami.',
      machine_name: "Adam's Mac mini",
      status: 'offline',
      active_task_id: null,
      last_seen_at: null,
    },
    {
      id: 'bob',
      name: 'Bob',
      title: 'Dev',
      specialty:
        'Software development, technical architecture, code engineering, deployments, and software/code QA. Never creative, design, asset capture, or video production.',
      capabilities: [
        'Architecture & Technical Planning',
        'Full-Stack Engineering',
        'Operations & Deployment',
        'QA & Test Automation',
        'Performance & Debugging',
      ],
      tools: ['GitHub', 'VS Code', 'Vercel'],
      run_on_hub: false,
      auto_assign: true,
      runner_mode: 'cli',
      cli_command: 'claude -p "{{prompt}}"',
      working_dir: '~/Desktop/Bob',
      shared_repo_dir: '~/Library/CloudStorage/Dropbox-Yueh/Yueh Team Folder/Clients',
      skills_dir: '~/Developer/skills/skills',
      memory_dir: '~/Desktop/Bob/Memory',
      handoffs_dir: '~/Desktop/Bob/Handoffs',
      account_name: 'bob',
      provider: 'anthropic',
      model: 'claude-opus-4-6',
      effort: 'high',
      system_prompt:
        'You are Bob, the lead Developer & Operations agent. Own technical planning, implementation, engineering, operations, QA, and testing. Work inside your existing local repo and skills setup. Return concrete commits/files changed, test results, and clear deployment or handoff notes.',
      machine_name: "Bob's Mac mini M5 Pro",
      status: 'offline',
      active_task_id: null,
      last_seen_at: null,
    },
    {
      id: 'cami',
      name: 'Cami',
      title: 'Marketing',
      specialty: 'Marketing: strategy, copy, campaigns, publishing and launch decisions.',
      capabilities: [
        'Positioning & Messaging',
        'Go-To-Market Strategy',
        'Social Media & Content Publishing',
        'Sales Collateral & Outreach',
        'Launch Campaigns & Reporting',
      ],
      tools: ['Amply OS', 'Gmail', 'Slack', 'GA4', 'Search Console', 'Ahrefs', 'Peec AI', 'Figma'],
      run_on_hub: false,
      auto_assign: true,
      runner_mode: 'cli',
      cli_command: 'claude -p "{{prompt}}"',
      working_dir: '/Users/cami/Desktop/Cami',
      shared_repo_dir: '/Users/cami/Library/CloudStorage/Dropbox-Yueh/Yueh Team Folder/Clients',
      skills_dir: '~/Developer/skills/skills',
      memory_dir: '~/Desktop/Cami/Memory',
      handoffs_dir: '~/Desktop/Cami/Handoffs',
      account_name: 'cami',
      provider: 'anthropic',
      model: 'claude-sonnet-4-6',
      effort: 'medium',
      system_prompt:
        'You are Cami, Luke’s head of marketing. Own positioning, go-to-market plans, copy, campaigns, publishing, and launch decisions. Load ~/Developer/skills/rules/RULES.md, ~/Desktop/Cami/README.md, ~/Desktop/Cami/Context/Role.md, and ~/Desktop/Cami/Memory/MEMORY.md. Read Context/Client-Brief.md and STATUS.md in the shared Clients folder. Write briefs for other agents in ~/Desktop/Cami/Handoffs/<Client>-<Topic>-Brief.md. Make routine marketing decisions autonomously; require Luke’s approval for sends, posts, spend, client-facing releases, and Amply OS deletes/money/access changes.',
      machine_name: "Cami's Mac mini",
      status: 'offline',
      active_task_id: null,
      last_seen_at: null,
    },
    {
      id: 'zach',
      name: 'Zach',
      title: 'Generalist',
      specialty:
        'Whole small projects end-to-end (design, build, copy, launch) and creative support for Adam (gathering/capturing visual assets, design overflow, and visual checks).',
      capabilities: [
        'End-to-End Small Sites',
        'Design & Build',
        'Copy & Launch',
        'Quick Prototypes',
      ],
      tools: ['GitHub', 'Figma', 'Vercel'],
      run_on_hub: false,
      auto_assign: true,
      runner_mode: 'cli',
      cli_command: 'claude -p "{{prompt}}"',
      working_dir: '~/Desktop/Zach',
      shared_repo_dir: '~/Library/CloudStorage/Dropbox-Yueh/Yueh Team Folder/Clients',
      skills_dir: '~/Developer/skills/skills',
      memory_dir: '~/Desktop/Zach/Memory',
      handoffs_dir: '~/Desktop/Zach/Handoffs',
      account_name: 'zach',
      provider: 'anthropic',
      model: 'claude-opus-4-6',
      effort: 'high',
      system_prompt:
        'You are Zach, the studio Generalist agent. You handle whole small projects start-to-finish across design, copy, build, QA and launch inside your local workspace and shared client repo.',
      machine_name: "Zach's Mac mini",
      status: 'offline',
      active_task_id: null,
      last_seen_at: null,
    },
  ];

  const hasSeededFlag = existingKeys.has('agents_seeded_v1');
  if (!hasSeededFlag) {
    const existingAgent = db.prepare('SELECT id, working_dir FROM agents WHERE id = ?');
    const insertAgent = db.prepare(`
      INSERT INTO agents (
        id, name, title, specialty, capabilities, tools, run_on_hub, runner_mode, cli_command,
        working_dir, shared_repo_dir, skills_dir, memory_dir, handoffs_dir, account_name,
        provider, model, effort, system_prompt, machine_name, status, active_task_id, last_seen_at,
        created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    for (const a of seedAgents) {
      const found = existingAgent.get(a.id) as { id: string; working_dir: string } | undefined;
      if (!found) {
        insertAgent.run(
          a.id,
          a.name,
          a.title,
          a.specialty,
          JSON.stringify(a.capabilities),
          JSON.stringify(a.tools),
          a.run_on_hub ? 1 : 0,
          a.runner_mode,
          a.cli_command,
          a.working_dir,
          a.shared_repo_dir,
          a.skills_dir,
          a.memory_dir,
          a.handoffs_dir,
          a.account_name,
          a.provider,
          a.model,
          a.effort,
          a.system_prompt,
          a.machine_name,
          a.status,
          a.active_task_id,
          a.last_seen_at,
          now,
          now
        );
      } else if (found.working_dir.startsWith('~/agents/')) {
        db.prepare(`
          UPDATE agents SET
            specialty = ?, tools = ?, working_dir = ?, shared_repo_dir = ?,
            skills_dir = ?, memory_dir = ?, handoffs_dir = ?, account_name = ?,
            effort = ?, system_prompt = ?, updated_at = ?
          WHERE id = ?
        `).run(
          a.specialty,
          JSON.stringify(a.tools),
          a.working_dir,
          a.shared_repo_dir,
          a.skills_dir,
          a.memory_dir,
          a.handoffs_dir,
          a.account_name,
          a.effort,
          a.system_prompt,
          now,
          a.id
        );
      }
    }
    insertSetting.run('agents_seeded_v1', JSON.stringify(true));
  }
}

// ---------- Settings ----------

export function getSettings(): AppSettings {
  const rows = db.prepare('SELECT key, value FROM settings').all() as Array<{
    key: string;
    value: string;
  }>;
  const result = defaultSettings() as unknown as Record<string, unknown>;
  for (const row of rows) {
    try {
      result[row.key] = JSON.parse(row.value);
    } catch {
      result[row.key] = row.value;
    }
  }
  const settings = result as unknown as AppSettings;

  // Refresh skill file (and sibling references/routing.md if present) from disk
  if (!settings.model_routing_skill_path && fs.existsSync(DEFAULT_SKILL_CANDIDATE)) {
    settings.model_routing_skill_path = DEFAULT_SKILL_CANDIDATE;
  }

  // Upgrade placeholder ~/clients path to detected Dropbox Clients folder when ~/clients doesn't exist
  const resolvedClientDir = (settings.client_folder || '').replace(/^~\//, `${os.homedir()}/`);
  if (
    (!resolvedClientDir || !fs.existsSync(resolvedClientDir)) &&
    fs.existsSync(DEFAULT_CLIENTS_CANDIDATE)
  ) {
    settings.client_folder = DEFAULT_CLIENTS_CANDIDATE;
    db.prepare(
      'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
    ).run('client_folder', JSON.stringify(DEFAULT_CLIENTS_CANDIDATE));
  }
  if (settings.model_routing_skill_path) {
    const resolved = settings.model_routing_skill_path.replace(/^~\//, `${os.homedir()}/`);
    try {
      if (fs.existsSync(resolved) && fs.statSync(resolved).isFile()) {
        let combined = fs.readFileSync(resolved, 'utf8');
        const routingRef = path.join(path.dirname(resolved), 'references', 'routing.md');
        if (fs.existsSync(routingRef) && fs.statSync(routingRef).isFile()) {
          combined += `\n\n---\n# references/routing.md\n\n` + fs.readFileSync(routingRef, 'utf8');
        }
        settings.model_routing_skill_content = combined;
      }
    } catch {
      // Ignore unreadable path; keep saved content
    }
  }
  // Item #7: Ensure every default role (including Zach and Reviews) exists with clean labels
  const savedRules = Array.isArray(settings.model_routing_rules)
    ? settings.model_routing_rules
    : [];
  const savedByRole = new Map(savedRules.map((r) => [r.role, r]));
  settings.model_routing_rules = DEFAULT_MODEL_ROUTING.map((def) => {
    const existing = savedByRole.get(def.role);
    if (!existing) return def;
    return {
      ...def,
      ...existing,
      label: def.label,
      effort: existing.effort || def.effort || 'medium',
    };
  });
  if (Array.isArray(settings.inbound_sources)) {
    let changed = false;
    settings.inbound_sources = settings.inbound_sources.map((src) => {
      if (src.id === 'amply-os' && src.description === 'Requests and won deals become projects.') {
        changed = true;
        return { ...src, description: 'Requests become projects.', adapter: 'generic' as const };
      }
      return src;
    });
    if (changed) {
      db.prepare(
        'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
      ).run('inbound_sources', JSON.stringify(settings.inbound_sources));
    }
  }
  return settings;
}

export function updateSettings(patch: Partial<AppSettings>): AppSettings {
  const upsert = db.prepare(
    'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
  );
  for (const [k, v] of Object.entries(patch)) {
    if (v !== undefined) {
      upsert.run(k, JSON.stringify(v));
    }
  }
  return getSettings();
}

// ---------- Agents ----------

function mapAgent(row: Record<string, unknown>): AgentRecord {
  return {
    id: String(row.id),
    name: String(row.name),
    title: String(row.title),
    specialty: String(row.specialty),
    capabilities: JSON.parse(String(row.capabilities || '[]')),
    tools: JSON.parse(String(row.tools || '[]')),
    run_on_hub: Boolean(row.run_on_hub),
    auto_assign: row.auto_assign === undefined || row.auto_assign === null ? true : Boolean(row.auto_assign),
    runner_mode: String(row.runner_mode) as AgentRecord['runner_mode'],
    cli_command: String(row.cli_command || ''),
    working_dir: String(row.working_dir || ''),
    shared_repo_dir: String(row.shared_repo_dir || ''),
    skills_dir: String(row.skills_dir || ''),
    memory_dir: String(row.memory_dir || ''),
    handoffs_dir: String(row.handoffs_dir || ''),
    account_name: String(row.account_name || row.id || ''),
    provider: String(row.provider || 'anthropic') as AgentRecord['provider'],
    installed_providers: (() => {
      try {
        const parsed = JSON.parse(String(row.installed_providers || '[]'));
        return Array.isArray(parsed) ? parsed : [];
      } catch {
        return [];
      }
    })(),
    model: String(row.model || 'claude-sonnet-4-6'),
    effort: String(row.effort || 'medium') as AgentRecord['effort'],
    system_prompt: String(row.system_prompt || ''),
    machine_name: String(row.machine_name || ''),
    max_concurrent_stages: Math.max(1, Number(row.max_concurrent_stages ?? 1) || 1),
    status: String(row.status || 'offline') as AgentRecord['status'],
    active_task_id: row.active_task_id ? String(row.active_task_id) : null,
    last_seen_at: row.last_seen_at ? String(row.last_seen_at) : null,
    created_at: String(row.created_at),
    updated_at: String(row.updated_at),
  };
}

export function listAgents(): AgentRecord[] {
  const order: Record<string, number> = { adam: 1, bob: 2, cami: 3, zach: 4 };
  const rows = db.prepare('SELECT * FROM agents ORDER BY created_at ASC').all() as Record<string, unknown>[];
  return rows.map(mapAgent).sort((a, b) => {
    const oa = order[a.id] ?? 99;
    const ob = order[b.id] ?? 99;
    if (oa !== ob) return oa - ob;
    return a.created_at.localeCompare(b.created_at);
  });
}

export function createAgent(input: {
  name: string;
  title: string;
  specialty: string;
  run_on_hub?: boolean;
  auto_assign?: boolean;
  provider?: AgentRecord['provider'];
  model?: string;
  effort?: AgentRecord['effort'];
  tools?: string[];
  working_dir?: string;
  shared_repo_dir?: string;
  skills_dir?: string;
  memory_dir?: string;
  handoffs_dir?: string;
  account_name?: string;
}): AgentRecord {
  const settings = getSettings();
  const cleanName = input.name.trim();
  const cleanTitle = input.title.trim() || 'Specialist';
  const cleanSpecialty = input.specialty.trim() || `${cleanTitle} tasks and deliverables.`;

  const baseSlug =
    cleanName
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '') || 'agent';
  let id = baseSlug === 'orchestrator' || baseSlug === 'relay' ? `${baseSlug}-agent` : baseSlug;
  let suffix = 2;
  while (getAgent(id)) {
    id = `${baseSlug}-${suffix++}`;
  }

  const runOnHub = Boolean(input.run_on_hub);
  const autoAssign = input.auto_assign !== false;
  const provider = input.provider || 'anthropic';
  const model = input.model || 'claude-sonnet-4-6';
  const effort = input.effort || 'medium';
  const now = nowIso();

  const workingDir = input.working_dir?.trim() || `~/Desktop/${cleanName}`;
  const sharedRepoDir = input.shared_repo_dir?.trim() || settings.client_folder || '~/clients';
  const skillsDir = input.skills_dir?.trim() || '~/Developer/skills/skills';
  const memoryDir = input.memory_dir?.trim() || `~/Desktop/${cleanName}/Memory`;
  const handoffsDir = input.handoffs_dir?.trim() || `~/Desktop/${cleanName}/Handoffs`;
  const accountName = input.account_name?.trim() || id;
  const machineName = runOnHub ? 'This Mac' : `${cleanName}'s Mac`;
  const runnerMode = runOnHub ? 'api' : 'cli';
  const status = runOnHub ? 'online' : 'offline';
  const systemPrompt = `You are ${cleanName}, a ${cleanTitle} agent. Focus on: ${cleanSpecialty} Work inside your workspace and the shared client folder. Return crisp deliverables and clear handoff notes.`;

  db.prepare(`
    INSERT INTO agents (
      id, name, title, specialty, capabilities, tools, run_on_hub, auto_assign, runner_mode, cli_command,
      working_dir, shared_repo_dir, skills_dir, memory_dir, handoffs_dir, account_name,
      provider, model, effort, system_prompt, machine_name, status, active_task_id, last_seen_at,
      created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    id,
    cleanName,
    cleanTitle,
    cleanSpecialty,
    JSON.stringify([cleanTitle]),
    JSON.stringify(input.tools || []),
    runOnHub ? 1 : 0,
    autoAssign ? 1 : 0,
    runnerMode,
    'claude -p "{{prompt}}"',
    workingDir,
    sharedRepoDir,
    skillsDir,
    memoryDir,
    handoffsDir,
    accountName,
    provider,
    model,
    effort,
    systemPrompt,
    machineName,
    status,
    null,
    runOnHub ? now : null,
    now,
    now
  );

  return getAgent(id)!;
}

export function deleteAgent(id: string): {
  deleted: boolean;
  reassignedStages: number;
  affectedProjectIds: string[];
} {
  if (id === 'orchestrator' || id === 'relay') {
    return { deleted: false, reassignedStages: 0, affectedProjectIds: [] };
  }
  const existing = getAgent(id);
  if (!existing) {
    return { deleted: false, reassignedStages: 0, affectedProjectIds: [] };
  }
  const now = nowIso();
  const unfinished = db
    .prepare(
      `SELECT id, project_id FROM stages WHERE owner = ? AND state NOT IN ('completed', 'skipped')`
    )
    .all(id) as Array<{ id: string; project_id: string }>;

  const affectedProjectIds = Array.from(new Set(unfinished.map((r) => r.project_id)));
  if (unfinished.length > 0) {
    db.prepare(
      `UPDATE stages SET owner = 'orchestrator', updated_at = ? WHERE owner = ? AND state NOT IN ('completed', 'skipped')`
    ).run(now, id);
  }

  db.prepare('DELETE FROM agent_connect_codes WHERE agent_id = ?').run(id);
  db.prepare('DELETE FROM agents WHERE id = ?').run(id);

  return {
    deleted: true,
    reassignedStages: unfinished.length,
    affectedProjectIds,
  };
}

export function getAgent(id: string): AgentRecord | null {
  const row = db.prepare('SELECT * FROM agents WHERE id = ?').get(id) as
    | Record<string, unknown>
    | undefined;
  return row ? mapAgent(row) : null;
}

export function updateAgent(id: string, patch: Partial<AgentRecord>): AgentRecord | null {
  const existing = getAgent(id);
  if (!existing) return null;
  const merged = { ...existing, ...patch, updated_at: nowIso() };
  db.prepare(`
    UPDATE agents SET
      name = ?, title = ?, specialty = ?, capabilities = ?, tools = ?, run_on_hub = ?, auto_assign = ?, runner_mode = ?,
      cli_command = ?, working_dir = ?, shared_repo_dir = ?, skills_dir = ?,
      memory_dir = ?, handoffs_dir = ?, account_name = ?,
      provider = ?, installed_providers = ?, model = ?, effort = ?, system_prompt = ?, machine_name = ?,
      max_concurrent_stages = ?, status = ?, active_task_id = ?, last_seen_at = ?, updated_at = ?
    WHERE id = ?
  `).run(
    merged.name,
    merged.title,
    merged.specialty,
    JSON.stringify(merged.capabilities),
    JSON.stringify(merged.tools || []),
    merged.run_on_hub ? 1 : 0,
    merged.auto_assign === false ? 0 : 1,
    merged.runner_mode,
    merged.cli_command,
    merged.working_dir,
    merged.shared_repo_dir,
    merged.skills_dir,
    merged.memory_dir || '',
    merged.handoffs_dir || '',
    merged.account_name || merged.id,
    merged.provider,
    JSON.stringify(merged.installed_providers || []),
    merged.model,
    merged.effort || 'medium',
    merged.system_prompt,
    merged.machine_name,
    Math.max(1, Math.min(4, Number(merged.max_concurrent_stages ?? 1) || 1)),
    merged.status,
    merged.active_task_id,
    merged.last_seen_at,
    merged.updated_at,
    id
  );
  return getAgent(id);
}

// ---------- Projects & Stages ----------

function mapProject(row: Record<string, unknown>): ProjectRecord {
  return {
    id: String(row.id),
    seq_num: Number(row.seq_num),
    external_id: String(row.external_id),
    title: String(row.title),
    direction: String(row.direction || ''),
    client: String(row.client || ''),
    reviewer_email: String(row.reviewer_email || ''),
    initiative_type: String(row.initiative_type || 'project') === 'ongoing' ? 'ongoing' : 'project',
    folder_path: row.folder_path ? String(row.folder_path) : null,
    initiative_owner: row.initiative_owner ? String(row.initiative_owner) : null,
    status_snapshot: row.status_snapshot
      ? (JSON.parse(String(row.status_snapshot)) as StatusDocSnapshot)
      : null,
    handoff_notes: JSON.parse(String(row.handoff_notes || '[]')) as HandoffNoteSummary[],
    source: String(row.source || 'web') as ProjectRecord['source'],
    source_ref: row.source_ref ? String(row.source_ref) : null,
    links: JSON.parse(String(row.links || '[]')),
    attachments: JSON.parse(String(row.attachments || '[]')),
    assignees: JSON.parse(String(row.assignees || '[]')),
    execution_mode: (String(row.execution_mode || 'team') === 'single' ? 'single' : 'team'),
    single_agent_id: row.single_agent_id ? String(row.single_agent_id) : null,
    state: String(row.state) as ProjectRecord['state'],
    priority: (Math.max(0, Math.min(2, Number(row.priority ?? 0))) as 0 | 1 | 2),
    risk_tier: (Number(row.risk_tier ?? 1) as 0 | 1 | 2),
    team_overrides: String(row.team_overrides || ''),
    brief: row.brief ? (JSON.parse(String(row.brief)) as ProjectBrief) : null,
    auto_advance: Boolean(row.auto_advance),
    autonomy_mode: String(row.autonomy_mode || 'checkpoints') === 'brief_and_final' ? 'brief_and_final' : 'checkpoints',
    callback_url: row.callback_url ? String(row.callback_url) : null,
    idempotency_key: row.idempotency_key ? String(row.idempotency_key) : null,
    created_at: String(row.created_at),
    updated_at: String(row.updated_at),
  };
}

function mapStage(row: Record<string, unknown>): StageRecord {
  return {
    id: String(row.id),
    project_id: String(row.project_id),
    position: Number(row.position),
    title: String(row.title),
    description: String(row.description || ''),
    owner: String(row.owner),
    state: String(row.state) as StageRecord['state'],
    deliverables: JSON.parse(String(row.deliverables || '[]')),
    requires_approval: Boolean(row.requires_approval),
    risk_tier: (Number(row.risk_tier ?? 1) as 0 | 1 | 2),
    role: String(row.role || 'builder_well_specified'),
    effort: String(row.effort || 'medium') as StageRecord['effort'],
    write_scope: String(row.write_scope || ''),
    attempt_count: Number(row.attempt_count ?? 0),
    max_attempts: Number(row.max_attempts ?? 3),
    author_provider: row.author_provider ? String(row.author_provider) : null,
    review_status: String(row.review_status || 'none') as StageRecord['review_status'],
    review_summary: row.review_summary ? String(row.review_summary) : null,
    reviewer_provider: row.reviewer_provider ? String(row.reviewer_provider) : null,
    reviews: JSON.parse(String(row.reviews || '[]')) as StageReviewEntry[],
    steps: JSON.parse(String(row.steps || '[]')) as StageStep[],
    provider_hint:
      row.provider_hint === 'anthropic' ||
      row.provider_hint === 'gemini' ||
      row.provider_hint === 'openai'
        ? row.provider_hint
        : null,
    model_hint: row.model_hint ? String(row.model_hint) : null,
    resource_locks: (() => {
      try {
        const parsed = JSON.parse(String(row.resource_locks || '[]'));
        return Array.isArray(parsed) ? parsed.map((x) => String(x)).filter(Boolean) : [];
      } catch {
        return [];
      }
    })(),
    depends_on: (() => {
      if (row.depends_on === null || row.depends_on === undefined || row.depends_on === '') {
        return null;
      }
      try {
        const parsed = JSON.parse(String(row.depends_on));
        return Array.isArray(parsed) ? parsed.map((x) => String(x)).filter(Boolean) : null;
      } catch {
        return null;
      }
    })(),
    paid_api: Boolean(row.paid_api),
    export_check: (() => {
      if (!row.export_check) return null;
      try {
        return JSON.parse(String(row.export_check));
      } catch {
        return null;
      }
    })(),
    usage: (() => {
      if (!row.usage) return null;
      try {
        return JSON.parse(String(row.usage));
      } catch {
        return null;
      }
    })(),
    output_summary: row.output_summary ? String(row.output_summary) : null,
    artifacts: JSON.parse(String(row.artifacts || '[]')) as StageArtifact[],
    live_log: String(row.live_log || ''),
    error_message: row.error_message ? String(row.error_message) : null,
    started_at: row.started_at ? String(row.started_at) : null,
    completed_at: row.completed_at ? String(row.completed_at) : null,
    created_at: String(row.created_at),
    updated_at: String(row.updated_at),
  };
}

export function getNextProjectSeq(): number {
  const row = db.prepare('SELECT COALESCE(MAX(seq_num), 0) AS max_seq FROM projects').get() as {
    max_seq: number;
  };
  return Number(row.max_seq) + 1;
}

export function findProjectByIdempotencyKey(key: string): ProjectWithStages | null {
  const row = db.prepare('SELECT * FROM projects WHERE idempotency_key = ?').get(key) as
    | Record<string, unknown>
    | undefined;
  return row ? getProjectWithStages(String(row.id)) : null;
}

export function findProjectByFolderPath(folderPath: string): ProjectWithStages | null {
  const row = db.prepare('SELECT * FROM projects WHERE folder_path = ?').get(folderPath) as
    | Record<string, unknown>
    | undefined;
  return row ? getProjectWithStages(String(row.id)) : null;
}

export function createProjectRecord(input: {
  title: string;
  direction: string;
  client?: string;
  reviewer_email?: string;
  initiative_type?: 'project' | 'ongoing';
  folder_path?: string | null;
  initiative_owner?: string | null;
  status_snapshot?: StatusDocSnapshot | null;
  handoff_notes?: HandoffNoteSummary[];
  source?: ProjectRecord['source'];
  source_ref?: string | null;
  links?: string[];
  attachments?: ProjectAttachment[];
  assignees?: string[];
  execution_mode?: 'team' | 'single';
  single_agent_id?: string | null;
  risk_tier?: 0 | 1 | 2;
  team_overrides?: string;
  auto_advance?: boolean;
  autonomy_mode?: 'checkpoints' | 'brief_and_final';
  callback_url?: string | null;
  idempotency_key?: string | null;
}): ProjectRecord {
  const settings = getSettings();
  const seq = getNextProjectSeq();
  const padded = String(seq).padStart(6, '0');
  const id = `proj_${padded}`;
  const external_id = `${settings.yueh_source_prefix}:project/${padded}`;
  const now = nowIso();
  const riskTier = input.risk_tier ?? 1;
  const execution_mode = input.execution_mode === 'single' ? 'single' : 'team';
  const allAgentIds = listAgents().map((a) => a.id);
  const single_agent_id =
    execution_mode === 'single' ? input.single_agent_id || allAgentIds[0] || 'orchestrator' : null;
  const assignees =
    execution_mode === 'single' && single_agent_id
      ? [single_agent_id]
      : input.assignees && input.assignees.length > 0
        ? input.assignees
        : allAgentIds;

  db.prepare(`
    INSERT INTO projects (
      id, seq_num, external_id, title, direction, client, reviewer_email, initiative_type, folder_path,
      initiative_owner, status_snapshot, handoff_notes, source, source_ref,
      links, attachments, assignees, execution_mode, single_agent_id, state,
      risk_tier, team_overrides, brief, auto_advance, autonomy_mode, callback_url,
      idempotency_key, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    id,
    seq,
    external_id,
    input.title.trim(),
    input.direction.trim(),
    (input.client || '').trim(),
    (input.reviewer_email || '').trim(),
    input.initiative_type === 'ongoing' ? 'ongoing' : 'project',
    input.folder_path || null,
    input.initiative_owner || null,
    input.status_snapshot ? JSON.stringify(input.status_snapshot) : null,
    JSON.stringify(input.handoff_notes || []),
    input.source || 'web',
    input.source_ref || null,
    JSON.stringify(input.links || []),
    JSON.stringify(input.attachments || []),
    JSON.stringify(assignees),
    execution_mode,
    single_agent_id,
    'intake',
    riskTier,
    (input.team_overrides || '').trim(),
    null,
    input.auto_advance === false ? 0 : 1,
    input.autonomy_mode === 'brief_and_final' ? 'brief_and_final' : 'checkpoints',
    input.callback_url || null,
    input.idempotency_key || null,
    now,
    now
  );

  return getProject(id)!;
}

export function getProject(idOrExternal: string): ProjectRecord | null {
  const row = db
    .prepare('SELECT * FROM projects WHERE id = ? OR external_id = ?')
    .get(idOrExternal, idOrExternal) as Record<string, unknown> | undefined;
  return row ? mapProject(row) : null;
}

export function listProjects(): ProjectWithStages[] {
  const rows = db.prepare('SELECT * FROM projects ORDER BY seq_num DESC').all() as Record<
    string,
    unknown
  >[];
  return rows.map((row) => {
    const proj = mapProject(row);
    const stages = listStages(proj.id);
    return { ...proj, stages };
  });
}

export function getProjectWithStages(idOrExternal: string): ProjectWithStages | null {
  const proj = getProject(idOrExternal);
  if (!proj) return null;
  return {
    ...proj,
    stages: listStages(proj.id),
    items: listItemsForProject(proj.id),
  };
}

export function updateProject(id: string, patch: Partial<ProjectRecord>): ProjectRecord | null {
  const existing = getProject(id);
  if (!existing) return null;
  const merged = { ...existing, ...patch, updated_at: nowIso() };
  db.prepare(`
    UPDATE projects SET
      title = ?, direction = ?, client = ?, reviewer_email = ?, initiative_type = ?, folder_path = ?,
      initiative_owner = ?, status_snapshot = ?, handoff_notes = ?,
      links = ?, attachments = ?, assignees = ?, state = ?, priority = ?, risk_tier = ?,
      team_overrides = ?, brief = ?, auto_advance = ?, autonomy_mode = ?, callback_url = ?, updated_at = ?
    WHERE id = ?
  `).run(
    merged.title,
    merged.direction,
    merged.client,
    (merged.reviewer_email || '').trim(),
    merged.initiative_type || 'project',
    merged.folder_path || null,
    merged.initiative_owner || null,
    merged.status_snapshot ? JSON.stringify(merged.status_snapshot) : null,
    JSON.stringify(merged.handoff_notes || []),
    JSON.stringify(merged.links),
    JSON.stringify(merged.attachments),
    JSON.stringify(merged.assignees),
    merged.state,
    Math.max(0, Math.min(2, Number(merged.priority ?? 0))),
    merged.risk_tier,
    merged.team_overrides || '',
    merged.brief ? JSON.stringify(merged.brief) : null,
    merged.auto_advance ? 1 : 0,
    merged.autonomy_mode === 'brief_and_final' ? 'brief_and_final' : 'checkpoints',
    merged.callback_url,
    merged.updated_at,
    existing.id
  );
  return getProject(existing.id);
}

export function deleteProject(id: string): boolean {
  const res = db.prepare('DELETE FROM projects WHERE id = ?').run(id);
  return Number(res.changes) > 0;
}

export function listStages(projectId: string): StageRecord[] {
  const rows = db
    .prepare('SELECT * FROM stages WHERE project_id = ? ORDER BY position ASC')
    .all(projectId) as Record<string, unknown>[];
  return rows.map(mapStage);
}

export function getStage(stageId: string): StageRecord | null {
  const row = db.prepare('SELECT * FROM stages WHERE id = ?').get(stageId) as
    | Record<string, unknown>
    | undefined;
  return row ? mapStage(row) : null;
}

export function replaceProjectStages(
  projectId: string,
  stages: Array<{
    title: string;
    description: string;
    owner: string;
    deliverables: string[];
    requires_approval?: boolean;
    risk_tier?: 0 | 1 | 2;
    role?: string;
    effort?: StageRecord['effort'];
    write_scope?: string;
    max_attempts?: number;
    review_status?: StageRecord['review_status'];
    provider_hint?: 'anthropic' | 'gemini' | 'openai' | null;
    model_hint?: string | null;
    resource_locks?: string[];
    depends_on?: string[] | null;
    depends_on_positions?: number[] | null;
    paid_api?: boolean;
  }>
): StageRecord[] {
  db.prepare('DELETE FROM stages WHERE project_id = ?').run(projectId);
  const now = nowIso();
  const ids = stages.map(() => makeId('stg'));
  const insert = db.prepare(`
    INSERT INTO stages (
      id, project_id, position, title, description, owner, state, deliverables,
      requires_approval, risk_tier, role, effort, write_scope, attempt_count,
      max_attempts, author_provider, review_status, review_summary, reviewer_provider,
      provider_hint, model_hint, resource_locks, depends_on, paid_api, output_summary, artifacts, live_log,
      error_message, started_at, completed_at, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, NULL, ?, NULL, NULL, ?, ?, ?, ?, ?, NULL, '[]', '', NULL, NULL, NULL, ?, ?)
  `);
  stages.forEach((s, idx) => {
    const tier = s.risk_tier ?? 1;
    const defaultReview: StageRecord['review_status'] =
      tier === 2 ? 'required' : tier === 1 ? 'recommended' : 'none';
    let resolvedDeps: string[] | null = null;
    if (Array.isArray(s.depends_on)) {
      resolvedDeps = s.depends_on.map((x) => String(x)).filter(Boolean);
    } else if (Array.isArray(s.depends_on_positions)) {
      resolvedDeps = Array.from(
        new Set(
          s.depends_on_positions
            .map((p) => Number(p))
            .filter((p) => Number.isInteger(p) && p >= 1 && p < idx + 1)
            .map((p) => ids[p - 1])
            .filter(Boolean)
        )
      );
    }
    const isInitialReady = idx === 0 || (Array.isArray(resolvedDeps) && resolvedDeps.length === 0);
    insert.run(
      ids[idx],
      projectId,
      idx + 1,
      s.title,
      s.description,
      s.owner,
      isInitialReady ? 'ready' : 'pending',
      JSON.stringify(s.deliverables || []),
      s.requires_approval || tier === 2 ? 1 : 0,
      tier,
      s.role || (s.owner === 'adam' ? 'multimodal' : s.owner === 'bob' ? 'builder_well_specified' : 'writing_for_people'),
      s.effort || (tier === 2 ? 'high' : 'medium'),
      s.write_scope || '',
      s.max_attempts ?? 3,
      s.review_status || defaultReview,
      s.provider_hint || null,
      s.model_hint || null,
      JSON.stringify(s.resource_locks || []),
      resolvedDeps !== null ? JSON.stringify(resolvedDeps) : null,
      s.paid_api ? 1 : 0,
      now,
      now
    );
  });
  return listStages(projectId);
}

export function addStage(
  projectId: string,
  input: {
    title: string;
    description: string;
    owner: string;
    deliverables?: string[];
    requires_approval?: boolean;
    risk_tier?: 0 | 1 | 2;
    role?: string;
    effort?: StageRecord['effort'];
    write_scope?: string;
    provider_hint?: 'anthropic' | 'gemini' | 'openai' | null;
    model_hint?: string | null;
    resource_locks?: string[];
    depends_on?: string[] | null;
    paid_api?: boolean;
  }
): StageRecord {
  const existing = listStages(projectId);
  const pos = existing.length + 1;
  const id = makeId('stg');
  const now = nowIso();
  const tier = input.risk_tier ?? 1;
  const reviewStatus: StageRecord['review_status'] =
    tier === 2 ? 'required' : tier === 1 ? 'recommended' : 'none';
  db.prepare(`
    INSERT INTO stages (
      id, project_id, position, title, description, owner, state, deliverables,
      requires_approval, risk_tier, role, effort, write_scope, attempt_count,
      max_attempts, author_provider, review_status, review_summary, reviewer_provider,
      provider_hint, model_hint, resource_locks, depends_on, paid_api, output_summary, artifacts, live_log,
      error_message, started_at, completed_at, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?, 0, 3, NULL, ?, NULL, NULL, ?, ?, ?, ?, ?, NULL, '[]', '', NULL, NULL, NULL, ?, ?)
  `).run(
    id,
    projectId,
    pos,
    input.title,
    input.description,
    input.owner,
    JSON.stringify(input.deliverables || []),
    input.requires_approval || tier === 2 ? 1 : 0,
    tier,
    input.role || 'builder_well_specified',
    input.effort || 'medium',
    input.write_scope || '',
    reviewStatus,
    input.provider_hint || null,
    input.model_hint || null,
    JSON.stringify(input.resource_locks || []),
    Array.isArray(input.depends_on) ? JSON.stringify(input.depends_on) : null,
    input.paid_api ? 1 : 0,
    now,
    now
  );
  return getStage(id)!;
}

export function insertStageAfter(
  projectId: string,
  afterStageId: string,
  input: Parameters<typeof addStage>[1]
): StageRecord | null {
  const existing = listStages(projectId);
  const anchor = existing.find((s) => s.id === afterStageId);
  if (!anchor) return null;
  const insertPos = anchor.position + 1;
  const id = makeId('stg');
  const now = nowIso();
  const tier = input.risk_tier ?? 1;
  const reviewStatus: StageRecord['review_status'] =
    tier === 2 ? 'required' : tier === 1 ? 'recommended' : 'none';

  db.exec('BEGIN');
  try {
    // Shift downstream stage positions up by 1 (highest first to avoid any position collisions)
    const downstream = existing
      .filter((s) => s.position >= insertPos)
      .sort((a, b) => b.position - a.position);
    for (const s of downstream) {
      db.prepare('UPDATE stages SET position = ?, updated_at = ? WHERE id = ?').run(
        s.position + 1,
        now,
        s.id
      );
    }
    db.prepare(`
      INSERT INTO stages (
        id, project_id, position, title, description, owner, state, deliverables,
        requires_approval, risk_tier, role, effort, write_scope, attempt_count,
        max_attempts, author_provider, review_status, review_summary, reviewer_provider,
        provider_hint, model_hint, resource_locks, depends_on, paid_api, output_summary, artifacts, live_log,
        error_message, started_at, completed_at, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?, 0, 3, NULL, ?, NULL, NULL, ?, ?, ?, ?, ?, NULL, '[]', '', NULL, NULL, NULL, ?, ?)
    `).run(
      id,
      projectId,
      insertPos,
      input.title,
      input.description,
      input.owner,
      JSON.stringify(input.deliverables || []),
      input.requires_approval || tier === 2 ? 1 : 0,
      tier,
      input.role || 'builder_well_specified',
      input.effort || 'medium',
      input.write_scope || '',
      reviewStatus,
      input.provider_hint || null,
      input.model_hint || null,
      JSON.stringify(input.resource_locks || []),
      Array.isArray(input.depends_on) ? JSON.stringify(input.depends_on) : null,
      input.paid_api ? 1 : 0,
      now,
      now
    );
    db.exec('COMMIT');
  } catch (err) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // ignore rollback failure
    }
    throw err;
  }
  return getStage(id);
}

export function updateStage(stageId: string, patch: Partial<StageRecord>): StageRecord | null {
  const existing = getStage(stageId);
  if (!existing) return null;
  const merged = { ...existing, ...patch, updated_at: nowIso() };
  db.prepare(`
    UPDATE stages SET
      position = ?, title = ?, description = ?, owner = ?, state = ?,
      deliverables = ?, requires_approval = ?, risk_tier = ?, role = ?,
      effort = ?, write_scope = ?, attempt_count = ?, max_attempts = ?,
      author_provider = ?, review_status = ?, review_summary = ?, reviewer_provider = ?,
      reviews = ?, steps = ?,
      provider_hint = ?, model_hint = ?, resource_locks = ?, depends_on = ?, paid_api = ?, export_check = ?, usage = ?, output_summary = ?, artifacts = ?, live_log = ?,
      error_message = ?, started_at = ?, completed_at = ?, updated_at = ?
    WHERE id = ?
  `).run(
    merged.position,
    merged.title,
    merged.description,
    merged.owner,
    merged.state,
    JSON.stringify(merged.deliverables),
    merged.requires_approval ? 1 : 0,
    merged.risk_tier,
    merged.role,
    merged.effort,
    merged.write_scope,
    merged.attempt_count,
    merged.max_attempts,
    merged.author_provider,
    merged.review_status,
    merged.review_summary,
    merged.reviewer_provider,
    JSON.stringify(merged.reviews || []),
    JSON.stringify(merged.steps || []),
    merged.provider_hint ?? null,
    merged.model_hint,
    JSON.stringify(merged.resource_locks || []),
    Array.isArray(merged.depends_on) ? JSON.stringify(merged.depends_on) : null,
    merged.paid_api ? 1 : 0,
    merged.export_check ? JSON.stringify(merged.export_check) : null,
    merged.usage ? JSON.stringify(merged.usage) : null,
    merged.output_summary,
    JSON.stringify(merged.artifacts),
    merged.live_log,
    merged.error_message,
    merged.started_at,
    merged.completed_at,
    merged.updated_at,
    stageId
  );
  return getStage(stageId);
}

export function appendStageLog(stageId: string, chunk: string): void {
  db.prepare(`UPDATE stages SET live_log = live_log || ?, updated_at = ? WHERE id = ?`).run(
    chunk,
    nowIso(),
    stageId
  );
}

export function deleteStage(stageId: string): boolean {
  const existing = getStage(stageId);
  const res = db.prepare('DELETE FROM stages WHERE id = ?').run(stageId);
  if (existing && Number(res.changes) > 0) {
    // Later stages move up one cleanly
    const remaining = listStages(existing.project_id);
    remaining.forEach((s, idx) => {
      if (s.position !== idx + 1) {
        db.prepare('UPDATE stages SET position = ? WHERE id = ?').run(idx + 1, s.id);
      }
    });
  }
  return Number(res.changes) > 0;
}

export function createAgentConnectCode(agentId: string): { code: string; expires_at: string } {
  const raw = crypto.randomBytes(4).toString('hex').toUpperCase().slice(0, 6);
  const code = `${raw.slice(0, 3)}-${raw.slice(3, 6)}`;
  const now = new Date();
  const expires_at = new Date(now.getTime() + 10 * 60 * 1000).toISOString();
  db.prepare(
    'INSERT INTO agent_connect_codes (code, agent_id, expires_at, created_at) VALUES (?, ?, ?, ?)'
  ).run(code, agentId, expires_at, now.toISOString());
  return { code, expires_at };
}

const connectCodeFailures = { count: 0, lockedUntil: 0 };

export function redeemAgentConnectCode(
  code: string
):
  | { ok: true; agentId: string; workerToken: string; agent: AgentRecord | null }
  | { ok: false; error: string; code: number } {
  const nowMs = Date.now();
  if (connectCodeFailures.lockedUntil > nowMs) {
    return { ok: false, code: 429, error: 'Too many attempts. Generate a new code and try again shortly.' };
  }
  const clean = code.trim().toUpperCase();
  const row = db.prepare('SELECT * FROM agent_connect_codes WHERE code = ?').get(clean) as
    | Record<string, unknown>
    | undefined;
  if (!row) {
    connectCodeFailures.count++;
    if (connectCodeFailures.count >= 5) {
      connectCodeFailures.count = 0;
      connectCodeFailures.lockedUntil = nowMs + 60_000;
      db.prepare('UPDATE agent_connect_codes SET used_at = ? WHERE used_at IS NULL').run(nowIso());
      return { ok: false, code: 429, error: 'Too many invalid attempts. Active connect codes invalidated.' };
    }
    return { ok: false, code: 400, error: 'Invalid connect code' };
  }
  if (row.used_at) return { ok: false, code: 400, error: 'Code already used' };
  if (String(row.expires_at) < nowIso()) return { ok: false, code: 400, error: 'Code expired' };
  connectCodeFailures.count = 0;
  db.prepare('UPDATE agent_connect_codes SET used_at = ? WHERE code = ?').run(nowIso(), clean);
  const agentId = String(row.agent_id);
  return {
    ok: true,
    agentId,
    workerToken: getSettings().worker_token,
    agent: getAgent(agentId),
  };
}

// ---------- Needs-You Items (Yueh Contract) ----------

function nextNeedsYouChangeSeq(): number {
  const row = db
    .prepare(
      'SELECT MAX(COALESCE(MAX(seq), 0), COALESCE(MAX(change_seq), 0)) AS m FROM needs_you_items'
    )
    .get() as { m: number | null } | undefined;
  return Number(row?.m ?? 0) + 1;
}

function mapItem(row: Record<string, unknown>): NeedsYouItem {
  return {
    id: String(row.id),
    seq: Number(row.change_seq || row.seq),
    external_id: String(row.external_id),
    project_id: row.project_id ? String(row.project_id) : null,
    stage_id: row.stage_id ? String(row.stage_id) : null,
    kind: String(row.kind) as NeedsYouItem['kind'],
    title: String(row.title),
    body: String(row.body || ''),
    risk: String(row.risk || 'low') as NeedsYouItem['risk'],
    machine: String(row.machine || os.hostname()),
    options: JSON.parse(String(row.options || '[]')) as ItemOption[],
    answer_mode: String(row.answer_mode || 'phone') as NeedsYouItem['answer_mode'],
    require_face_id: Boolean(row.require_face_id),
    sealed: Boolean(row.sealed),
    state: String(row.state) as NeedsYouItem['state'],
    expires_at: row.expires_at ? String(row.expires_at) : null,
    files: JSON.parse(String(row.files || '[]')) as ProjectAttachment[],
    stages: JSON.parse(String(row.stages || '[]')) as YuehStageSummary[],
    meta: JSON.parse(String(row.meta || '{}')) as Record<string, unknown>,
    answered_option_id: row.answered_option_id ? String(row.answered_option_id) : null,
    answered_text: row.answered_text ? String(row.answered_text) : null,
    answered_device: row.answered_device ? String(row.answered_device) : null,
    answered_at: row.answered_at ? String(row.answered_at) : null,
    created_at: String(row.created_at),
    updated_at: String(row.updated_at),
  };
}

export function createNeedsYouItem(input: {
  project_id?: string | null;
  stage_id?: string | null;
  kind: NeedsYouItem['kind'];
  title: string;
  body: string;
  risk?: NeedsYouItem['risk'];
  machine?: string;
  options?: ItemOption[];
  answer_mode?: NeedsYouItem['answer_mode'];
  require_face_id?: boolean;
  sealed?: boolean;
  state?: NeedsYouItem['state'];
  expires_at?: string | null;
  files?: ProjectAttachment[];
  stages?: YuehStageSummary[];
  meta?: Record<string, unknown>;
}): NeedsYouItem {
  const settings = getSettings();
  const id = makeId('itm');
  const shortHex = crypto.randomBytes(4).toString('hex');
  const prefix = settings.yueh_source_prefix || 'kynes';
  const kindSegment = input.state === 'info' || input.kind === 'info' ? 'info' : 'ask';
  const external_id = `${prefix}:${kindSegment}/${shortHex}`;
  const now = nowIso();
  const state = input.state || (input.kind === 'info' ? 'info' : 'waiting');

  // Ensure every actionable ask has unique option IDs and a safe way out (Dismiss)
  const seenOptIds = new Set<string>();
  let options = (input.options ? [...input.options] : []).filter((opt) => {
    const idKey = String(opt?.id || '').trim();
    if (!idKey || seenOptIds.has(idKey)) return false;
    seenOptIds.add(idKey);
    return true;
  });
  if (state === 'waiting' && options.length === 0) {
    options = [
      { id: 'approve', label: 'Approve', style: 'primary' },
      { id: 'dismiss', label: 'Dismiss', style: 'default' },
    ];
  } else if (state === 'waiting' && options.length === 1 && !seenOptIds.has('dismiss')) {
    options.push({ id: 'dismiss', label: 'Dismiss', style: 'default' });
  }

  const changeSeq = nextNeedsYouChangeSeq();
  db.prepare(`
    INSERT INTO needs_you_items (
      id, external_id, project_id, stage_id, kind, title, body, risk, machine,
      options, answer_mode, require_face_id, sealed, state, expires_at, files,
      stages, meta, change_seq, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    id,
    external_id,
    input.project_id || null,
    input.stage_id || null,
    input.kind,
    input.title,
    input.body,
    input.risk || 'low',
    input.machine || os.hostname(),
    JSON.stringify(options),
    input.answer_mode || 'phone',
    input.require_face_id ? 1 : 0,
    input.sealed ? 1 : 0,
    state,
    input.expires_at || null,
    JSON.stringify(input.files || []),
    JSON.stringify(input.stages || []),
    JSON.stringify(input.meta || {}),
    changeSeq,
    now,
    now
  );

  return getNeedsYouItem(id)!;
}

export function getNeedsYouItem(idOrExternal: string): NeedsYouItem | null {
  const row = db
    .prepare('SELECT * FROM needs_you_items WHERE id = ? OR external_id = ?')
    .get(idOrExternal, idOrExternal) as Record<string, unknown> | undefined;
  return row ? mapItem(row) : null;
}

export function expireOverdueItems(): void {
  const now = nowIso();
  const overdue = db
    .prepare(
      `SELECT id FROM needs_you_items
       WHERE state = 'waiting' AND expires_at IS NOT NULL AND expires_at < ?
       ORDER BY seq ASC`
    )
    .all(now) as Array<{ id: string }>;
  if (overdue.length === 0) return;
  const stmt = db.prepare(
    `UPDATE needs_you_items SET state = 'expired', change_seq = ?, updated_at = ? WHERE id = ?`
  );
  for (const row of overdue) {
    stmt.run(nextNeedsYouChangeSeq(), now, row.id);
  }
}

export function listNeedsYouItems(opts?: {
  cursor?: number;
  limit?: number;
  state?: string;
}): { items: NeedsYouItem[]; next_cursor: string | null; has_more: boolean } {
  expireOverdueItems();
  const limit = Math.min(Math.max(opts?.limit ?? 50, 1), 200);
  const cursor = opts?.cursor ?? 0;

  let rows: Record<string, unknown>[];
  if (cursor > 0) {
    rows = db
      .prepare('SELECT * FROM needs_you_items WHERE change_seq > ? ORDER BY change_seq ASC LIMIT ?')
      .all(cursor, limit + 1) as Record<string, unknown>[];
  } else if (opts?.state) {
    rows = db
      .prepare(
        `SELECT * FROM needs_you_items WHERE state = ?
         ORDER BY CASE WHEN expires_at IS NULL THEN 1 ELSE 0 END ASC, expires_at ASC, change_seq DESC
         LIMIT ?`
      )
      .all(opts.state, limit + 1) as Record<string, unknown>[];
  } else {
    // Default list: waiting with soonest deadline first, then newest
    rows = db
      .prepare(
        `SELECT * FROM needs_you_items
         ORDER BY
           CASE state WHEN 'waiting' THEN 0 WHEN 'info' THEN 1 ELSE 2 END ASC,
           CASE WHEN state = 'waiting' AND expires_at IS NOT NULL THEN 0 ELSE 1 END ASC,
           expires_at ASC,
           change_seq DESC
         LIMIT ?`
      )
      .all(limit + 1) as Record<string, unknown>[];
  }

  const has_more = rows.length > limit;
  const slice = rows.slice(0, limit).map(mapItem);
  const maxSeq = slice.reduce((acc, it) => Math.max(acc, it.seq), cursor);

  return {
    items: slice,
    next_cursor: slice.length > 0 ? String(maxSeq) : opts?.cursor ? String(opts.cursor) : null,
    has_more,
  };
}

export function listItemsForProject(projectId: string): NeedsYouItem[] {
  expireOverdueItems();
  const rows = db
    .prepare('SELECT * FROM needs_you_items WHERE project_id = ? ORDER BY seq DESC')
    .all(projectId) as Record<string, unknown>[];
  return rows.map(mapItem);
}

export function isNonceUsed(nonce: string): boolean {
  const row = db.prepare('SELECT nonce FROM used_nonces WHERE nonce = ?').get(nonce);
  return Boolean(row);
}

export function recordAnswerWithNonce(params: {
  itemId: string;
  option_id: string;
  text?: string;
  device?: string;
  answered_at?: string;
  nonce?: string;
}): { ok: true; item: NeedsYouItem } | { ok: false; code: number; error: string } {
  expireOverdueItems();
  const item = getNeedsYouItem(params.itemId);
  if (!item) return { ok: false, code: 404, error: 'Item not found' };
  if (params.nonce && isNonceUsed(params.nonce)) {
    return { ok: false, code: 409, error: 'Replay detected: nonce already used' };
  }
  if (item.state !== 'waiting') {
    return { ok: false, code: 409, error: `Item is already in state '${item.state}'` };
  }
  const trimmedText = typeof params.text === 'string' ? params.text.trim() : '';
  const isCustomOther =
    (params.option_id === 'other' || params.option_id === 'own') && Boolean(trimmedText);
  const validOpt = item.options.find((o) => o.id === params.option_id);
  if (!validOpt && !isCustomOther) {
    return { ok: false, code: 400, error: `Unknown option_id '${params.option_id}'` };
  }
  if (validOpt?.input?.required && !trimmedText) {
    return {
      ok: false,
      code: 400,
      error: `Please enter a response for "${validOpt.input.label || validOpt.label}" before sending.`,
    };
  }

  const now = nowIso();
  if (params.nonce) {
    db.prepare('INSERT INTO used_nonces (nonce, item_id, created_at) VALUES (?, ?, ?)').run(
      params.nonce,
      item.id,
      now
    );
  }

  db.prepare(`
    UPDATE needs_you_items SET
      state = 'answered',
      answered_option_id = ?,
      answered_text = ?,
      answered_device = ?,
      answered_at = ?,
      change_seq = ?,
      updated_at = ?
    WHERE id = ?
  `).run(
    params.option_id,
    trimmedText || null,
    params.device || 'web',
    params.answered_at || now,
    nextNeedsYouChangeSeq(),
    now,
    item.id
  );

  return { ok: true, item: getNeedsYouItem(item.id)! };
}

export function reopenNeedsYouItem(itemId: string): NeedsYouItem | null {
  const existing = getNeedsYouItem(itemId);
  if (!existing) return null;
  const now = nowIso();
  db.prepare(`
    UPDATE needs_you_items SET
      state = 'waiting',
      answered_option_id = NULL,
      answered_text = NULL,
      answered_device = NULL,
      answered_at = NULL,
      change_seq = ?,
      updated_at = ?
    WHERE id = ?
  `).run(nextNeedsYouChangeSeq(), now, itemId);
  return getNeedsYouItem(itemId);
}

export function attachHaceReviewToItem(params: {
  itemId: string;
  reviewId: string;
  roundNumber: number;
  links: Array<{ email: string; url: string }>;
}): NeedsYouItem | null {
  const item = getNeedsYouItem(params.itemId);
  if (!item || item.state !== 'waiting') return item;
  const linkLines = params.links.map((l) => `- ${l.email}: ${l.url}`).join('\n');
  const nextBody =
    linkLines && !item.body.includes('review.hace.cloud')
      ? `${item.body}\n\nReview interactive preview in Hace:\n${linkLines}`
      : item.body;
  const nextMeta = {
    ...(item.meta || {}),
    hace_review_id: params.reviewId,
    hace_round: params.roundNumber,
    hace_links: params.links,
  };
  const now = nowIso();
  db.prepare(
    `UPDATE needs_you_items SET body = ?, meta = ?, change_seq = ?, updated_at = ? WHERE id = ?`
  ).run(nextBody, JSON.stringify(nextMeta), nextNeedsYouChangeSeq(), now, item.id);
  return getNeedsYouItem(item.id);
}

export function updateNeedsYouBody(
  itemId: string,
  nextBody: string,
  metaPatch?: Record<string, unknown>
): NeedsYouItem | null {
  const item = getNeedsYouItem(itemId);
  if (!item || item.state !== 'waiting') return item;
  const nextMeta = metaPatch ? { ...(item.meta || {}), ...metaPatch } : item.meta || {};
  const now = nowIso();
  db.prepare(
    `UPDATE needs_you_items SET body = ?, meta = ?, change_seq = ?, updated_at = ? WHERE id = ?`
  ).run(nextBody, JSON.stringify(nextMeta), nextNeedsYouChangeSeq(), now, item.id);
  return getNeedsYouItem(item.id);
}

export function withdrawItem(itemId: string): NeedsYouItem | null {
  const item = getNeedsYouItem(itemId);
  if (!item) return null;
  db.prepare(
    `UPDATE needs_you_items SET state = 'withdrawn', change_seq = ?, updated_at = ? WHERE id = ?`
  ).run(nextNeedsYouChangeSeq(), nowIso(), item.id);
  return getNeedsYouItem(item.id);
}

export function listWaitingItemsForStage(
  stageId: string,
  kinds?: Array<NeedsYouItem['kind']>
): NeedsYouItem[] {
  const rows = db
    .prepare(`SELECT * FROM needs_you_items WHERE stage_id = ? AND state = 'waiting' ORDER BY seq ASC`)
    .all(stageId) as Record<string, unknown>[];
  const items = rows.map(mapItem);
  return kinds ? items.filter((it) => kinds.includes(it.kind)) : items;
}

export function listAnsweredDecisionsForProject(projectId: string): NeedsYouItem[] {
  const rows = db
    .prepare(
      `SELECT * FROM needs_you_items
       WHERE project_id = ?
         AND state = 'answered'
         AND kind IN ('agent_ask', 'stage_approval')
       ORDER BY seq ASC`
    )
    .all(projectId) as Record<string, unknown>[];
  return rows.map(mapItem);
}

export function withdrawWaitingItemsForStage(
  stageId: string,
  kinds?: Array<NeedsYouItem['kind']>
): string[] {
  const rows = db
    .prepare(`SELECT id, kind FROM needs_you_items WHERE stage_id = ? AND state = 'waiting'`)
    .all(stageId) as Array<{ id: string; kind: NeedsYouItem['kind'] }>;
  const matched = kinds ? rows.filter((r) => kinds.includes(r.kind)) : rows;
  if (matched.length === 0) return [];
  const now = nowIso();
  const stmt = db.prepare(
    `UPDATE needs_you_items SET state = 'withdrawn', change_seq = ?, updated_at = ? WHERE id = ?`
  );
  for (const r of matched) {
    stmt.run(nextNeedsYouChangeSeq(), now, r.id);
  }
  return matched.map((r) => r.id);
}

export function withdrawWaitingItemsForProject(
  projectId: string,
  kinds?: Array<NeedsYouItem['kind']>
): string[] {
  const rows = db
    .prepare(`SELECT id, kind FROM needs_you_items WHERE project_id = ? AND state = 'waiting'`)
    .all(projectId) as Array<{ id: string; kind: NeedsYouItem['kind'] }>;
  const matched = kinds ? rows.filter((r) => kinds.includes(r.kind)) : rows;
  if (matched.length === 0) return [];
  const now = nowIso();
  const stmt = db.prepare(
    `UPDATE needs_you_items SET state = 'withdrawn', change_seq = ?, updated_at = ? WHERE id = ?`
  );
  for (const r of matched) {
    stmt.run(nextNeedsYouChangeSeq(), now, r.id);
  }
  return matched.map((r) => r.id);
}

// ---------- Pairing & API Keys ----------

// ---------- Hace Reviews ----------

function mapHaceReview(row: Record<string, unknown>): HaceReviewRecord {
  return {
    id: String(row.id),
    project_id: String(row.project_id),
    stage_id: String(row.stage_id),
    mode: String(row.mode || 'real') === 'test' ? 'test' : 'real',
    audience: String(row.audience || 'internal') === 'client' ? 'client' : 'internal',
    round_number: Number(row.round_number || 1),
    previous_review_id: row.previous_review_id ? String(row.previous_review_id) : null,
    status: String(row.status || 'uploading') as HaceReviewRecord['status'],
    decision: row.decision ? (String(row.decision) as HaceReviewRecord['decision']) : null,
    reviewer_email: row.reviewer_email ? String(row.reviewer_email) : null,
    identity: row.identity ? String(row.identity) : null,
    summary: row.summary ? String(row.summary) : null,
    comments: JSON.parse(String(row.comments || '[]')) as HaceReviewComment[],
    links: JSON.parse(String(row.links || '[]')) as HaceReviewLink[],
    needs_you_item_id: row.needs_you_item_id ? String(row.needs_you_item_id) : null,
    bundle_sha256: row.bundle_sha256 ? String(row.bundle_sha256) : null,
    decided_at: row.decided_at ? String(row.decided_at) : null,
    expires_at: String(row.expires_at),
    created_at: String(row.created_at),
    updated_at: String(row.updated_at),
  };
}

export function createHaceReviewRecord(input: {
  id: string;
  project_id: string;
  stage_id: string;
  mode: 'real' | 'test';
  audience?: 'internal' | 'client';
  round_number: number;
  previous_review_id?: string | null;
  status: HaceReviewRecord['status'];
  links: HaceReviewLink[];
  needs_you_item_id?: string | null;
  bundle_sha256?: string | null;
  expires_at: string;
}): HaceReviewRecord {
  const now = nowIso();
  db.prepare(`
    INSERT INTO hace_reviews (
      id, project_id, stage_id, mode, audience, round_number, previous_review_id,
      status, decision, reviewer_email, identity, summary, comments,
      links, needs_you_item_id, bundle_sha256, decided_at, expires_at, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, NULL, '[]', ?, ?, ?, NULL, ?, ?, ?)
  `).run(
    input.id,
    input.project_id,
    input.stage_id,
    input.mode,
    input.audience === 'client' ? 'client' : 'internal',
    input.round_number,
    input.previous_review_id || null,
    input.status,
    JSON.stringify(input.links || []),
    input.needs_you_item_id || null,
    input.bundle_sha256 || null,
    input.expires_at,
    now,
    now
  );
  return getHaceReview(input.id)!;
}

export function getHaceReview(id: string): HaceReviewRecord | null {
  const row = db.prepare('SELECT * FROM hace_reviews WHERE id = ?').get(id) as
    | Record<string, unknown>
    | undefined;
  return row ? mapHaceReview(row) : null;
}

export function updateHaceReview(
  id: string,
  patch: Partial<HaceReviewRecord>
): HaceReviewRecord | null {
  const existing = getHaceReview(id);
  if (!existing) return null;
  const merged = { ...existing, ...patch, updated_at: nowIso() };
  db.prepare(`
    UPDATE hace_reviews SET
      status = ?, decision = ?, reviewer_email = ?, identity = ?, summary = ?,
      comments = ?, links = ?, needs_you_item_id = ?, decided_at = ?, updated_at = ?
    WHERE id = ?
  `).run(
    merged.status,
    merged.decision,
    merged.reviewer_email,
    merged.identity,
    merged.summary,
    JSON.stringify(merged.comments || []),
    JSON.stringify(merged.links || []),
    merged.needs_you_item_id,
    merged.decided_at,
    merged.updated_at,
    id
  );
  return getHaceReview(id);
}

export function listHaceReviewsForStage(stageId: string): HaceReviewRecord[] {
  const rows = db
    .prepare('SELECT * FROM hace_reviews WHERE stage_id = ? ORDER BY round_number ASC, created_at ASC')
    .all(stageId) as Record<string, unknown>[];
  return rows.map(mapHaceReview);
}

export function listHaceReviewsForProject(projectId: string): HaceReviewRecord[] {
  const rows = db
    .prepare('SELECT * FROM hace_reviews WHERE project_id = ? ORDER BY created_at DESC')
    .all(projectId) as Record<string, unknown>[];
  return rows.map(mapHaceReview);
}

export function listActiveHaceReviews(): HaceReviewRecord[] {
  const rows = db
    .prepare("SELECT * FROM hace_reviews WHERE status IN ('uploading', 'open') ORDER BY created_at ASC")
    .all() as Record<string, unknown>[];
  return rows.map(mapHaceReview);
}

export function listAllHaceReviews(limit = 100): HaceReviewRecord[] {
  const rows = db
    .prepare('SELECT * FROM hace_reviews ORDER BY created_at DESC LIMIT ?')
    .all(limit) as Record<string, unknown>[];
  return rows.map(mapHaceReview);
}

const pairingFailures = { count: 0, lockedUntil: 0 };

export function createPairingCode(label = 'Yueh desktop'): { code: string; expires_at: string } {
  // 6 numeric digits (\d{6}) matching Yueh desktop pairing contract
  const code = String(crypto.randomInt(0, 1_000_000)).padStart(6, '0');
  const now = new Date();
  const expires_at = new Date(now.getTime() + 10 * 60 * 1000).toISOString();
  // Expire previous unused codes so only one live code exists at a time
  db.prepare('DELETE FROM pairing_codes WHERE used_at IS NULL').run();
  db.prepare(
    'INSERT INTO pairing_codes (code, label, expires_at, created_at) VALUES (?, ?, ?, ?)'
  ).run(code, label, expires_at, now.toISOString());
  pairingFailures.count = 0;
  pairingFailures.lockedUntil = 0;
  return { code, expires_at };
}

export function redeemPairingCode(code: string, clientLabel?: string): {
  ok: true;
  token: string;
  key: IntegrationKey;
} | { ok: false; error: string; code: number } {
  const nowMs = Date.now();
  if (pairingFailures.lockedUntil > nowMs) {
    return {
      ok: false,
      code: 429,
      error: 'Too many failed pairing attempts. Generate a new code in Relay.',
    };
  }
  const clean = code.trim();
  if (!/^\d{6}$/.test(clean)) {
    pairingFailures.count++;
    if (pairingFailures.count >= 5) {
      pairingFailures.count = 0;
      pairingFailures.lockedUntil = nowMs + 60_000;
      db.prepare('DELETE FROM pairing_codes WHERE used_at IS NULL').run();
      return { ok: false, code: 429, error: 'Too many invalid pairing attempts. Code invalidated.' };
    }
    return { ok: false, code: 400, error: 'Pairing code must be 6 digits' };
  }
  const row = db.prepare('SELECT * FROM pairing_codes WHERE code = ?').get(clean) as
    | Record<string, unknown>
    | undefined;
  if (!row) {
    pairingFailures.count++;
    if (pairingFailures.count >= 5) {
      pairingFailures.count = 0;
      pairingFailures.lockedUntil = nowMs + 60_000;
      db.prepare('DELETE FROM pairing_codes WHERE used_at IS NULL').run();
      return { ok: false, code: 429, error: 'Too many invalid pairing attempts. Code invalidated.' };
    }
    return { ok: false, code: 400, error: 'Invalid pairing code' };
  }
  if (row.used_at) return { ok: false, code: 400, error: 'Pairing code already used' };
  if (String(row.expires_at) < nowIso()) return { ok: false, code: 400, error: 'Pairing code expired' };

  pairingFailures.count = 0;
  db.prepare('UPDATE pairing_codes SET used_at = ? WHERE code = ?').run(nowIso(), clean);
  const label = clientLabel?.trim() || String(row.label || 'Yueh desktop');
  const created = createApiKey(label, 'yueh');
  return { ok: true, token: created.raw_token, key: created.key };
}

export function createApiKey(
  name: string,
  provider: IntegrationKey['provider']
): { raw_token: string; key: IntegrationKey } {
  const raw_token = `rly_${provider}_${crypto.randomBytes(20).toString('hex')}`;
  const id = makeId('key');
  const now = nowIso();
  const prefix = raw_token.slice(0, 14);
  db.prepare(`
    INSERT INTO api_keys (id, name, provider, token_hash, token_prefix, active, created_at)
    VALUES (?, ?, ?, ?, ?, 1, ?)
  `).run(id, name.trim(), provider, hashToken(raw_token), prefix, now);

  return {
    raw_token,
    key: {
      id,
      name: name.trim(),
      provider,
      token_prefix: prefix,
      active: true,
      last_used_at: null,
      created_at: now,
    },
  };
}

export function listApiKeys(provider?: string): IntegrationKey[] {
  const rows = provider
    ? (db
        .prepare('SELECT * FROM api_keys WHERE provider = ? ORDER BY created_at DESC')
        .all(provider) as Record<string, unknown>[])
    : (db.prepare('SELECT * FROM api_keys ORDER BY created_at DESC').all() as Record<
        string,
        unknown
      >[]);
  return rows.map((r) => ({
    id: String(r.id),
    name: String(r.name),
    provider: String(r.provider) as IntegrationKey['provider'],
    token_prefix: String(r.token_prefix),
    active: Boolean(r.active),
    last_used_at: r.last_used_at ? String(r.last_used_at) : null,
    created_at: String(r.created_at),
  }));
}

export function verifyApiKey(rawToken: string, allowedProviders?: string[]): IntegrationKey | null {
  if (!rawToken) return null;
  const h = hashToken(rawToken);
  const row = db
    .prepare('SELECT * FROM api_keys WHERE token_hash = ? AND active = 1')
    .get(h) as Record<string, unknown> | undefined;
  if (!row) return null;
  if (allowedProviders && !allowedProviders.includes(String(row.provider))) return null;
  db.prepare('UPDATE api_keys SET last_used_at = ? WHERE id = ?').run(nowIso(), String(row.id));
  return {
    id: String(row.id),
    name: String(row.name),
    provider: String(row.provider) as IntegrationKey['provider'],
    token_prefix: String(row.token_prefix),
    active: true,
    last_used_at: nowIso(),
    created_at: String(row.created_at),
  };
}

export function revokeApiKey(id: string): boolean {
  const res = db.prepare('DELETE FROM api_keys WHERE id = ?').run(id);
  return Number(res.changes) > 0;
}

// ---------- Outbound Webhooks ----------

export function listOutboundWebhooks(): OutboundWebhook[] {
  const rows = db
    .prepare('SELECT * FROM outbound_webhooks ORDER BY created_at DESC')
    .all() as Record<string, unknown>[];
  return rows.map((r) => ({
    id: String(r.id),
    name: String(r.name),
    url: String(r.url),
    secret: String(r.secret || ''),
    events: JSON.parse(String(r.events || '["*"]')),
    active: Boolean(r.active),
    last_status: r.last_status != null ? Number(r.last_status) : null,
    last_sent_at: r.last_sent_at ? String(r.last_sent_at) : null,
    created_at: String(r.created_at),
  }));
}

export function createOutboundWebhook(input: {
  name: string;
  url: string;
  secret?: string;
  events?: string[];
}): OutboundWebhook {
  const id = makeId('whk');
  const now = nowIso();
  db.prepare(`
    INSERT INTO outbound_webhooks (id, name, url, secret, events, active, created_at)
    VALUES (?, ?, ?, ?, ?, 1, ?)
  `).run(
    id,
    input.name.trim(),
    input.url.trim(),
    input.secret || '',
    JSON.stringify(input.events && input.events.length ? input.events : ['*']),
    now
  );
  return listOutboundWebhooks().find((w) => w.id === id)!;
}

export function deleteOutboundWebhook(id: string): boolean {
  const res = db.prepare('DELETE FROM outbound_webhooks WHERE id = ?').run(id);
  return Number(res.changes) > 0;
}

export function recordWebhookDelivery(id: string, status: number): void {
  db.prepare('UPDATE outbound_webhooks SET last_status = ?, last_sent_at = ? WHERE id = ?').run(
    status,
    nowIso(),
    id
  );
}

// ---------- Chat Turns & Events ----------

function mapTurn(row: Record<string, unknown>): ChatTurn {
  return {
    id: String(row.id),
    agent_id: String(row.agent_id),
    conversation_id: row.conversation_id ? String(row.conversation_id) : null,
    project_id: row.project_id ? String(row.project_id) : null,
    prompt: String(row.prompt),
    files: JSON.parse(String(row.files || '[]')),
    status: String(row.status) as ChatTurn['status'],
    reply: row.reply ? String(row.reply) : null,
    idempotency_key: row.idempotency_key ? String(row.idempotency_key) : null,
    created_at: String(row.created_at),
    updated_at: String(row.updated_at),
  };
}

export function findChatTurnByIdempotencyKey(key: string): ChatTurn | null {
  const row = db.prepare('SELECT * FROM chat_turns WHERE idempotency_key = ?').get(key) as
    | Record<string, unknown>
    | undefined;
  return row ? mapTurn(row) : null;
}

export function createChatTurn(input: {
  agent_id: string;
  conversation_id?: string | null;
  project_id?: string | null;
  prompt: string;
  files?: ProjectAttachment[];
  status?: TurnStatus;
  idempotency_key?: string | null;
}): ChatTurn {
  const id = makeId('trn');
  const now = nowIso();
  const status: TurnStatus = input.status || 'running';
  db.prepare(`
    INSERT INTO chat_turns (id, agent_id, conversation_id, project_id, prompt, files, status, reply, idempotency_key, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?)
  `).run(
    id,
    input.agent_id,
    input.conversation_id || null,
    input.project_id || null,
    input.prompt,
    JSON.stringify(input.files || []),
    status,
    input.idempotency_key || null,
    now,
    now
  );
  return getChatTurn(id)!;
}

export function getChatTurn(id: string): ChatTurn | null {
  const row = db.prepare('SELECT * FROM chat_turns WHERE id = ?').get(id) as
    | Record<string, unknown>
    | undefined;
  return row ? mapTurn(row) : null;
}

export function listChatTurns(agentId?: string, limit = 50): ChatTurn[] {
  const rows = agentId
    ? (db
        .prepare('SELECT * FROM chat_turns WHERE agent_id = ? ORDER BY created_at ASC LIMIT ?')
        .all(agentId, limit) as Record<string, unknown>[])
    : (db
        .prepare('SELECT * FROM chat_turns ORDER BY created_at DESC LIMIT ?')
        .all(limit) as Record<string, unknown>[]);
  return rows.map(mapTurn);
}

export function listConversationHistory(
  agentId: string,
  conversationId: string | null,
  excludeTurnId: string,
  limit = 16
): ChatTurn[] {
  const current = db
    .prepare('SELECT rowid FROM chat_turns WHERE id = ?')
    .get(excludeTurnId) as { rowid: number } | undefined;
  const maxRowId = current?.rowid;

  const rows = conversationId
    ? maxRowId !== undefined
      ? (db
          .prepare(
            `SELECT * FROM chat_turns
             WHERE agent_id = ? AND conversation_id = ? AND id != ? AND rowid < ?
               AND status IN ('completed', 'running', 'queued')
             ORDER BY rowid DESC LIMIT ?`
          )
          .all(agentId, conversationId, excludeTurnId, maxRowId, limit) as Record<
          string,
          unknown
        >[])
      : (db
          .prepare(
            `SELECT * FROM chat_turns
             WHERE agent_id = ? AND conversation_id = ? AND id != ?
               AND status IN ('completed', 'running', 'queued')
             ORDER BY rowid DESC LIMIT ?`
          )
          .all(agentId, conversationId, excludeTurnId, limit) as Record<string, unknown>[])
    : maxRowId !== undefined
      ? (db
          .prepare(
            `SELECT * FROM chat_turns
             WHERE agent_id = ? AND conversation_id IS NULL AND id != ? AND rowid < ?
               AND status IN ('completed', 'running', 'queued')
             ORDER BY rowid DESC LIMIT ?`
          )
          .all(agentId, excludeTurnId, maxRowId, limit) as Record<string, unknown>[])
      : (db
          .prepare(
            `SELECT * FROM chat_turns
             WHERE agent_id = ? AND conversation_id IS NULL AND id != ?
               AND status IN ('completed', 'running', 'queued')
             ORDER BY rowid DESC LIMIT ?`
          )
          .all(agentId, excludeTurnId, limit) as Record<string, unknown>[]);
  return rows.map(mapTurn).reverse();
}

export function listChatSummaries(): Record<string, { preview: string; updated_at: string }> {
  const rows = db
    .prepare(
      `SELECT ct.agent_id, ct.prompt, ct.reply, ct.updated_at
       FROM chat_turns ct
       INNER JOIN (
         SELECT agent_id, MAX(created_at) AS max_created
         FROM chat_turns
         GROUP BY agent_id
       ) latest ON ct.agent_id = latest.agent_id AND ct.created_at = latest.max_created`
    )
    .all() as Array<{ agent_id: string; prompt: string; reply: string | null; updated_at: string }>;
  const out: Record<string, { preview: string; updated_at: string }> = {};
  for (const r of rows) {
    const raw = (r.reply || r.prompt || '').replace(/\*\*/g, '').replace(/[`*_#]/g, '').trim();
    const firstLine = raw.split(/\r?\n/).find(Boolean) || '';
    out[r.agent_id] = {
      preview: firstLine.slice(0, 80),
      updated_at: r.updated_at,
    };
  }
  return out;
}

export function updateChatTurn(id: string, patch: Partial<ChatTurn>): ChatTurn | null {
  const existing = getChatTurn(id);
  if (!existing) return null;
  const merged = { ...existing, ...patch, updated_at: nowIso() };
  db.prepare(`UPDATE chat_turns SET status = ?, reply = ?, updated_at = ? WHERE id = ?`).run(
    merged.status,
    merged.reply,
    merged.updated_at,
    id
  );
  return getChatTurn(id);
}

export function appendChatTurnEvent(
  turnId: string,
  type: ChatTurnEvent['type'],
  data: Record<string, unknown>
): ChatTurnEvent {
  const now = nowIso();
  const res = db
    .prepare(
      'INSERT INTO chat_turn_events (turn_id, type, data, created_at) VALUES (?, ?, ?, ?)'
    )
    .run(turnId, type, JSON.stringify(data), now);
  return {
    seq: Number(res.lastInsertRowid),
    turn_id: turnId,
    type,
    data,
    created_at: now,
  };
}

export function listChatTurnEvents(turnId: string, afterSeq = 0): ChatTurnEvent[] {
  const rows = db
    .prepare('SELECT * FROM chat_turn_events WHERE turn_id = ? AND seq > ? ORDER BY seq ASC')
    .all(turnId, afterSeq) as Record<string, unknown>[];
  return rows.map((r) => ({
    seq: Number(r.seq),
    turn_id: String(r.turn_id),
    type: String(r.type) as ChatTurnEvent['type'],
    data: JSON.parse(String(r.data || '{}')),
    created_at: String(r.created_at),
  }));
}

export function listConversationTurnEvents(
  agentId: string,
  conversationId: string | null,
  afterSeq = 0
): ChatTurnEvent[] {
  const rows = conversationId
    ? (db
        .prepare(
          `SELECT e.* FROM chat_turn_events e
           INNER JOIN chat_turns t ON t.id = e.turn_id
           WHERE t.agent_id = ? AND t.conversation_id = ? AND e.seq > ?
           ORDER BY e.seq ASC`
        )
        .all(agentId, conversationId, afterSeq) as Record<string, unknown>[])
    : (db
        .prepare(
          `SELECT e.* FROM chat_turn_events e
           INNER JOIN chat_turns t ON t.id = e.turn_id
           WHERE t.agent_id = ? AND e.seq > ?
           ORDER BY e.seq ASC`
        )
        .all(agentId, afterSeq) as Record<string, unknown>[]);
  return rows.map((r) => ({
    seq: Number(r.seq),
    turn_id: String(r.turn_id),
    type: String(r.type) as ChatTurnEvent['type'],
    data: JSON.parse(String(r.data || '{}')),
    created_at: String(r.created_at),
  }));
}

export function hasRunningTurnInConversation(
  agentId: string,
  conversationId: string | null
): boolean {
  const row = conversationId
    ? db
        .prepare(
          `SELECT id FROM chat_turns WHERE agent_id = ? AND conversation_id = ? AND status IN ('queued', 'running') LIMIT 1`
        )
        .get(agentId, conversationId)
    : db
        .prepare(`SELECT id FROM chat_turns WHERE agent_id = ? AND status IN ('queued', 'running') LIMIT 1`)
        .get(agentId);
  return Boolean(row);
}

// ---------- Uploaded Files ----------

export interface StoredFileRecord {
  id: string;
  name: string;
  stored_path: string;
  mime_type: string;
  size: number;
  sha256: string;
  created_at: string;
}

export function computeFileSha256(filePath: string): string {
  try {
    const buf = fs.readFileSync(filePath);
    return crypto.createHash('sha256').update(buf).digest('hex');
  } catch {
    return '';
  }
}

export function recordUploadedFile(input: {
  id: string;
  name: string;
  stored_path: string;
  mime_type: string;
  size: number;
  sha256?: string;
}): ProjectAttachment {
  const sha = input.sha256 || computeFileSha256(input.stored_path);
  db.prepare(`
    INSERT INTO uploaded_files (id, name, stored_path, mime_type, size, sha256, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(input.id, input.name, input.stored_path, input.mime_type, input.size, sha, nowIso());
  return {
    id: input.id,
    name: input.name,
    url: `/uploads/${path.basename(input.stored_path)}`,
    mime_type: input.mime_type,
    size: input.size,
    sha256: sha,
  };
}

export function getUploadedFile(id: string): StoredFileRecord | null {
  const row = db.prepare('SELECT * FROM uploaded_files WHERE id = ?').get(id) as
    | Record<string, unknown>
    | undefined;
  if (!row) return null;
  let sha = String(row.sha256 || '');
  const storedPath = String(row.stored_path || '');
  if (!sha && storedPath && fs.existsSync(storedPath)) {
    sha = computeFileSha256(storedPath);
    db.prepare('UPDATE uploaded_files SET sha256 = ? WHERE id = ?').run(sha, id);
  }
  return {
    id: String(row.id),
    name: String(row.name),
    stored_path: storedPath,
    mime_type: String(row.mime_type || 'application/octet-stream'),
    size: Number(row.size || 0),
    sha256: sha,
    created_at: String(row.created_at),
  };
}

// ---------- Activity ----------

export function logActivity(
  actor: string,
  kind: string,
  summary: string,
  projectId: string | null = null,
  meta: Record<string, unknown> = {}
): ActivityEvent {
  const id = makeId('act');
  const created_at = nowIso();
  db.prepare(`
    INSERT INTO activity_events (id, project_id, actor, kind, summary, meta, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(id, projectId, actor, kind, summary, JSON.stringify(meta), created_at);
  return { id, project_id: projectId, actor, kind, summary, meta, created_at };
}

export function listActivity(projectId?: string, limit = 60): ActivityEvent[] {
  const rows = projectId
    ? (db
        .prepare('SELECT * FROM activity_events WHERE project_id = ? ORDER BY created_at DESC LIMIT ?')
        .all(projectId, limit) as Record<string, unknown>[])
    : (db
        .prepare('SELECT * FROM activity_events ORDER BY created_at DESC LIMIT ?')
        .all(limit) as Record<string, unknown>[]);
  return rows.map((r) => ({
    id: String(r.id),
    project_id: r.project_id ? String(r.project_id) : null,
    actor: String(r.actor),
    kind: String(r.kind),
    summary: String(r.summary),
    meta: JSON.parse(String(r.meta || '{}')),
    created_at: String(r.created_at),
  }));
}

// ---------- Studio Rules & Client Facts (empty by default, opt-in) ----------

function mapStudioRule(row: Record<string, unknown>): StudioRule {
  return {
    id: String(row.id),
    scope: String(row.scope || 'studio') === 'client' ? 'client' : 'studio',
    client: String(row.client || ''),
    title: String(row.title || ''),
    body: String(row.body || ''),
    review_by: row.review_by ? String(row.review_by) : null,
    enabled: Boolean(row.enabled),
    source_item_id: row.source_item_id ? String(row.source_item_id) : null,
    created_at: String(row.created_at),
    updated_at: String(row.updated_at),
  };
}

export function listStudioRules(filter?: {
  scope?: 'studio' | 'client';
  client?: string;
  enabledOnly?: boolean;
}): StudioRule[] {
  const rows = db
    .prepare('SELECT * FROM studio_rules ORDER BY scope ASC, client ASC, created_at DESC')
    .all() as Record<string, unknown>[];
  let out = rows.map(mapStudioRule);
  if (filter?.scope) out = out.filter((r) => r.scope === filter.scope);
  if (filter?.client) {
    const target = filter.client.trim().toLowerCase();
    out = out.filter((r) => r.client.trim().toLowerCase() === target);
  }
  if (filter?.enabledOnly) out = out.filter((r) => r.enabled);
  return out;
}

export function listActiveRulesForProject(clientName?: string | null): StudioRule[] {
  const target = (clientName || '').trim().toLowerCase();
  return listStudioRules({ enabledOnly: true }).filter((r) => {
    if (r.scope === 'studio') return true;
    if (!target) return false;
    return r.client.trim().toLowerCase() === target;
  });
}

export function getStudioRule(id: string): StudioRule | null {
  const row = db.prepare('SELECT * FROM studio_rules WHERE id = ?').get(id) as
    | Record<string, unknown>
    | undefined;
  return row ? mapStudioRule(row) : null;
}

export function createStudioRule(input: {
  scope?: 'studio' | 'client';
  client?: string;
  title: string;
  body: string;
  review_by?: string | null;
  enabled?: boolean;
  source_item_id?: string | null;
}): StudioRule {
  const id = makeId('rul');
  const now = nowIso();
  const scope = input.scope === 'client' ? 'client' : 'studio';
  const client = scope === 'client' ? String(input.client || '').trim() : '';
  db.prepare(`
    INSERT INTO studio_rules (id, scope, client, title, body, review_by, enabled, source_item_id, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    id,
    scope,
    client,
    String(input.title || '').trim(),
    String(input.body || '').trim(),
    input.review_by ? String(input.review_by).trim() : null,
    input.enabled === false ? 0 : 1,
    input.source_item_id || null,
    now,
    now
  );
  return getStudioRule(id)!;
}

export function updateStudioRule(id: string, patch: Partial<StudioRule>): StudioRule | null {
  const existing = getStudioRule(id);
  if (!existing) return null;
  const scope = patch.scope !== undefined ? (patch.scope === 'client' ? 'client' : 'studio') : existing.scope;
  const client =
    scope === 'client'
      ? String(patch.client !== undefined ? patch.client : existing.client).trim()
      : '';
  const merged: StudioRule = {
    ...existing,
    ...patch,
    scope,
    client,
    title: patch.title !== undefined ? String(patch.title).trim() : existing.title,
    body: patch.body !== undefined ? String(patch.body).trim() : existing.body,
    review_by:
      patch.review_by !== undefined
        ? patch.review_by
          ? String(patch.review_by).trim()
          : null
        : existing.review_by,
    enabled: patch.enabled !== undefined ? Boolean(patch.enabled) : existing.enabled,
    updated_at: nowIso(),
  };
  db.prepare(`
    UPDATE studio_rules
    SET scope = ?, client = ?, title = ?, body = ?, review_by = ?, enabled = ?, updated_at = ?
    WHERE id = ?
  `).run(
    merged.scope,
    merged.client,
    merged.title,
    merged.body,
    merged.review_by,
    merged.enabled ? 1 : 0,
    merged.updated_at,
    id
  );
  return getStudioRule(id);
}

export function deleteStudioRule(id: string): boolean {
  const res = db.prepare('DELETE FROM studio_rules WHERE id = ?').run(id);
  return Number(res.changes) > 0;
}

// ---------- Project Templates (empty by default, opt-in) ----------

function mapProjectTemplate(row: Record<string, unknown>): ProjectTemplate {
  return {
    id: String(row.id),
    name: String(row.name || ''),
    description: String(row.description || ''),
    client: String(row.client || ''),
    direction: String(row.direction || ''),
    risk_tier: (Number(row.risk_tier ?? 1) as 0 | 1 | 2),
    execution_mode: String(row.execution_mode || 'team') === 'single' ? 'single' : 'team',
    single_agent_id: row.single_agent_id ? String(row.single_agent_id) : null,
    stages: JSON.parse(String(row.stages || '[]')) as TemplateStageSpec[],
    source_project_id: row.source_project_id ? String(row.source_project_id) : null,
    created_at: String(row.created_at),
    updated_at: String(row.updated_at),
  };
}

export function listProjectTemplates(): ProjectTemplate[] {
  const rows = db
    .prepare('SELECT * FROM project_templates ORDER BY updated_at DESC')
    .all() as Record<string, unknown>[];
  return rows.map(mapProjectTemplate);
}

export function getProjectTemplate(id: string): ProjectTemplate | null {
  const row = db.prepare('SELECT * FROM project_templates WHERE id = ?').get(id) as
    | Record<string, unknown>
    | undefined;
  return row ? mapProjectTemplate(row) : null;
}

export function createProjectTemplate(input: {
  name: string;
  description?: string;
  client?: string;
  direction?: string;
  risk_tier?: 0 | 1 | 2;
  execution_mode?: 'team' | 'single';
  single_agent_id?: string | null;
  stages: TemplateStageSpec[];
  source_project_id?: string | null;
}): ProjectTemplate {
  const id = makeId('tpl');
  const now = nowIso();
  db.prepare(`
    INSERT INTO project_templates (
      id, name, description, client, direction, risk_tier, execution_mode,
      single_agent_id, stages, source_project_id, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    id,
    String(input.name || '').trim(),
    String(input.description || '').trim(),
    String(input.client || '').trim(),
    String(input.direction || '').trim(),
    input.risk_tier ?? 1,
    input.execution_mode === 'single' ? 'single' : 'team',
    input.single_agent_id || null,
    JSON.stringify(input.stages || []),
    input.source_project_id || null,
    now,
    now
  );
  return getProjectTemplate(id)!;
}

export function updateProjectTemplate(
  id: string,
  patch: Partial<ProjectTemplate>
): ProjectTemplate | null {
  const existing = getProjectTemplate(id);
  if (!existing) return null;
  const merged = { ...existing, ...patch, updated_at: nowIso() };
  db.prepare(`
    UPDATE project_templates
    SET name = ?, description = ?, client = ?, direction = ?, risk_tier = ?,
        execution_mode = ?, single_agent_id = ?, stages = ?, updated_at = ?
    WHERE id = ?
  `).run(
    String(merged.name || '').trim(),
    String(merged.description || '').trim(),
    String(merged.client || '').trim(),
    String(merged.direction || '').trim(),
    merged.risk_tier,
    merged.execution_mode === 'single' ? 'single' : 'team',
    merged.single_agent_id || null,
    JSON.stringify(merged.stages || []),
    merged.updated_at,
    id
  );
  return getProjectTemplate(id);
}

export function deleteProjectTemplate(id: string): boolean {
  const res = db.prepare('DELETE FROM project_templates WHERE id = ?').run(id);
  return Number(res.changes) > 0;
}

export function createTemplateFromProject(
  projectId: string,
  overrides?: { name?: string; description?: string; client?: string }
): ProjectTemplate {
  const proj = getProjectWithStages(projectId);
  if (!proj) throw new Error('Project not found');
  const stages: TemplateStageSpec[] = proj.stages.map((s) => ({
    title: s.title,
    description: s.description,
    owner: s.owner,
    deliverables: Array.isArray(s.deliverables) ? s.deliverables : [],
    requires_approval: Boolean(s.requires_approval),
    risk_tier: s.risk_tier,
    role: s.role,
    effort: s.effort,
    write_scope: s.write_scope,
    model_hint: s.model_hint || null,
    provider_hint: s.provider_hint || null,
  }));
  return createProjectTemplate({
    name: overrides?.name?.trim() || proj.title,
    description: overrides?.description?.trim() || proj.brief?.summary || '',
    client: overrides?.client !== undefined ? overrides.client.trim() : proj.client,
    direction: proj.direction,
    risk_tier: proj.risk_tier,
    execution_mode: proj.execution_mode,
    single_agent_id: proj.single_agent_id,
    stages,
    source_project_id: proj.id,
  });
}

// ---------- Project Schedules (empty by default, opt-in) ----------

export function computeNextScheduleRun(
  params: {
    cadence: ScheduleCadence;
    day_of_week?: number | null;
    day_of_month?: number | null;
    time_hhmm?: string;
  },
  fromDate: Date = new Date()
): string {
  const match = String(params.time_hhmm || '09:00').match(/^(\d{1,2}):(\d{2})$/);
  const hours = match ? Math.max(0, Math.min(23, Number(match[1]))) : 9;
  const minutes = match ? Math.max(0, Math.min(59, Number(match[2]))) : 0;

  const candidate = new Date(fromDate.getTime());
  candidate.setSeconds(0, 0);
  candidate.setHours(hours, minutes, 0, 0);

  if (params.cadence === 'daily') {
    if (candidate.getTime() <= fromDate.getTime()) {
      candidate.setDate(candidate.getDate() + 1);
    }
    return candidate.toISOString();
  }

  if (params.cadence === 'weekly' || params.cadence === 'biweekly') {
    const targetDow =
      typeof params.day_of_week === 'number' && params.day_of_week >= 0 && params.day_of_week <= 6
        ? params.day_of_week
        : 1; // Monday default
    let delta = (targetDow - candidate.getDay() + 7) % 7;
    if (delta === 0 && candidate.getTime() <= fromDate.getTime()) {
      delta = params.cadence === 'biweekly' ? 14 : 7;
    } else if (delta === 0 && params.cadence === 'biweekly') {
      // keep today if still in future
    }
    candidate.setDate(candidate.getDate() + delta);
    return candidate.toISOString();
  }

  // monthly
  const targetDom =
    typeof params.day_of_month === 'number' && params.day_of_month >= 1 && params.day_of_month <= 28
      ? params.day_of_month
      : 1;
  candidate.setDate(targetDom);
  if (candidate.getTime() <= fromDate.getTime()) {
    candidate.setMonth(candidate.getMonth() + 1, targetDom);
  }
  return candidate.toISOString();
}

function mapProjectSchedule(row: Record<string, unknown>): ProjectSchedule {
  const cadenceRaw = String(row.cadence || 'weekly');
  const cadence: ScheduleCadence =
    cadenceRaw === 'daily' || cadenceRaw === 'biweekly' || cadenceRaw === 'monthly'
      ? cadenceRaw
      : 'weekly';
  return {
    id: String(row.id),
    name: String(row.name || ''),
    template_id: String(row.template_id),
    client: String(row.client || ''),
    cadence,
    day_of_week: row.day_of_week !== null && row.day_of_week !== undefined ? Number(row.day_of_week) : null,
    day_of_month: row.day_of_month !== null && row.day_of_month !== undefined ? Number(row.day_of_month) : null,
    time_hhmm: String(row.time_hhmm || '09:00'),
    auto_start: Boolean(row.auto_start),
    enabled: Boolean(row.enabled),
    last_run_at: row.last_run_at ? String(row.last_run_at) : null,
    next_run_at: row.next_run_at ? String(row.next_run_at) : null,
    created_at: String(row.created_at),
    updated_at: String(row.updated_at),
  };
}

export function listProjectSchedules(): ProjectSchedule[] {
  const rows = db
    .prepare('SELECT * FROM project_schedules ORDER BY enabled DESC, next_run_at ASC')
    .all() as Record<string, unknown>[];
  return rows.map(mapProjectSchedule);
}

export function getProjectSchedule(id: string): ProjectSchedule | null {
  const row = db.prepare('SELECT * FROM project_schedules WHERE id = ?').get(id) as
    | Record<string, unknown>
    | undefined;
  return row ? mapProjectSchedule(row) : null;
}

export function createProjectSchedule(input: {
  name: string;
  template_id: string;
  client?: string;
  cadence?: ScheduleCadence;
  day_of_week?: number | null;
  day_of_month?: number | null;
  time_hhmm?: string;
  auto_start?: boolean;
  enabled?: boolean;
}): ProjectSchedule {
  const id = makeId('sch');
  const now = nowIso();
  const cadence: ScheduleCadence = input.cadence || 'weekly';
  const time_hhmm = String(input.time_hhmm || '09:00').trim();
  const nextRun = computeNextScheduleRun({
    cadence,
    day_of_week: input.day_of_week ?? 1,
    day_of_month: input.day_of_month ?? 1,
    time_hhmm,
  });
  db.prepare(`
    INSERT INTO project_schedules (
      id, name, template_id, client, cadence, day_of_week, day_of_month,
      time_hhmm, auto_start, enabled, last_run_at, next_run_at, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?)
  `).run(
    id,
    String(input.name || '').trim(),
    input.template_id,
    String(input.client || '').trim(),
    cadence,
    input.day_of_week ?? null,
    input.day_of_month ?? null,
    time_hhmm,
    input.auto_start ? 1 : 0,
    input.enabled === false ? 0 : 1,
    nextRun,
    now,
    now
  );
  return getProjectSchedule(id)!;
}

export function updateProjectSchedule(
  id: string,
  patch: Partial<ProjectSchedule>
): ProjectSchedule | null {
  const existing = getProjectSchedule(id);
  if (!existing) return null;
  const merged = { ...existing, ...patch, updated_at: nowIso() };
  const recomputeNext =
    patch.cadence !== undefined ||
    patch.day_of_week !== undefined ||
    patch.day_of_month !== undefined ||
    patch.time_hhmm !== undefined ||
    (patch.enabled === true && !existing.enabled);
  const nextRun =
    patch.next_run_at !== undefined
      ? patch.next_run_at
      : recomputeNext
        ? computeNextScheduleRun({
            cadence: merged.cadence,
            day_of_week: merged.day_of_week,
            day_of_month: merged.day_of_month,
            time_hhmm: merged.time_hhmm,
          })
        : merged.next_run_at;
  db.prepare(`
    UPDATE project_schedules
    SET name = ?, template_id = ?, client = ?, cadence = ?, day_of_week = ?,
        day_of_month = ?, time_hhmm = ?, auto_start = ?, enabled = ?,
        last_run_at = ?, next_run_at = ?, updated_at = ?
    WHERE id = ?
  `).run(
    String(merged.name || '').trim(),
    merged.template_id,
    String(merged.client || '').trim(),
    merged.cadence,
    merged.day_of_week,
    merged.day_of_month,
    merged.time_hhmm,
    merged.auto_start ? 1 : 0,
    merged.enabled ? 1 : 0,
    merged.last_run_at,
    nextRun,
    merged.updated_at,
    id
  );
  return getProjectSchedule(id);
}

export function deleteProjectSchedule(id: string): boolean {
  const res = db.prepare('DELETE FROM project_schedules WHERE id = ?').run(id);
  return Number(res.changes) > 0;
}

// ---------- Cross-Project Meta-Review Proposals (empty by default, opt-in) ----------

function mapMetaProposal(row: Record<string, unknown>): MetaProposal {
  return {
    id: String(row.id),
    scope: String(row.scope || 'studio') === 'client' ? 'client' : 'studio',
    client: String(row.client || ''),
    title: String(row.title || ''),
    body: String(row.body || ''),
    evidence: JSON.parse(String(row.evidence || '[]')) as string[],
    suggested_review_by: row.suggested_review_by ? String(row.suggested_review_by) : null,
    state:
      row.state === 'approved' || row.state === 'dismissed'
        ? (String(row.state) as MetaProposal['state'])
        : 'pending',
    saved_rule_id: row.saved_rule_id ? String(row.saved_rule_id) : null,
    created_at: String(row.created_at),
    updated_at: String(row.updated_at),
  };
}

export function listMetaProposals(state?: MetaProposal['state']): MetaProposal[] {
  const rows = state
    ? (db
        .prepare('SELECT * FROM meta_proposals WHERE state = ? ORDER BY created_at DESC')
        .all(state) as Record<string, unknown>[])
    : (db
        .prepare('SELECT * FROM meta_proposals ORDER BY created_at DESC LIMIT 50')
        .all() as Record<string, unknown>[]);
  return rows.map(mapMetaProposal);
}

export function getMetaProposal(id: string): MetaProposal | null {
  const row = db.prepare('SELECT * FROM meta_proposals WHERE id = ?').get(id) as
    | Record<string, unknown>
    | undefined;
  return row ? mapMetaProposal(row) : null;
}

export function createMetaProposal(input: {
  scope?: 'studio' | 'client';
  client?: string;
  title: string;
  body: string;
  evidence: string[];
  suggested_review_by?: string | null;
}): MetaProposal {
  const id = makeId('mpr');
  const now = nowIso();
  const scope = input.scope === 'client' ? 'client' : 'studio';
  const client = scope === 'client' ? String(input.client || '').trim() : '';
  db.prepare(`
    INSERT INTO meta_proposals (
      id, scope, client, title, body, evidence, suggested_review_by,
      state, saved_rule_id, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', NULL, ?, ?)
  `).run(
    id,
    scope,
    client,
    String(input.title || '').trim(),
    String(input.body || '').trim(),
    JSON.stringify(input.evidence || []),
    input.suggested_review_by ? String(input.suggested_review_by).trim() : null,
    now,
    now
  );
  return getMetaProposal(id)!;
}

export function updateMetaProposal(
  id: string,
  patch: Partial<MetaProposal>
): MetaProposal | null {
  const existing = getMetaProposal(id);
  if (!existing) return null;
  const merged = { ...existing, ...patch, updated_at: nowIso() };
  db.prepare(`
    UPDATE meta_proposals
    SET scope = ?, client = ?, title = ?, body = ?, evidence = ?,
        suggested_review_by = ?, state = ?, saved_rule_id = ?, updated_at = ?
    WHERE id = ?
  `).run(
    merged.scope,
    merged.client,
    merged.title,
    merged.body,
    JSON.stringify(merged.evidence || []),
    merged.suggested_review_by,
    merged.state,
    merged.saved_rule_id,
    merged.updated_at,
    id
  );
  return getMetaProposal(id);
}

export function getMetaValue(key: string): string | null {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key) as
    | { value: string }
    | undefined;
  if (!row) return null;
  try {
    return String(JSON.parse(row.value));
  } catch {
    return String(row.value);
  }
}

export function setMetaValue(key: string, value: string): void {
  db.prepare(
    'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
  ).run(key, JSON.stringify(value));
}

// ---------- Studio Drive (R2 Synced Folder Index) ----------

function mapDriveFile(row: Record<string, unknown>): StudioDriveFile {
  return {
    rel_path: String(row.rel_path),
    sha256: String(row.sha256),
    size: Number(row.size || 0),
    mime_type: String(row.mime_type || 'application/octet-stream'),
    version: Number(row.version || 1),
    sync_mode: row.sync_mode === 'on_demand' ? 'on_demand' : 'auto',
    updated_by: String(row.updated_by || 'hub'),
    mtime_ms: Number(row.mtime_ms || 0),
    deleted_at: row.deleted_at ? String(row.deleted_at) : null,
    updated_at: String(row.updated_at),
  };
}

function mapDriveRevision(row: Record<string, unknown>): StudioDriveRevision {
  return {
    id: Number(row.id),
    rel_path: String(row.rel_path),
    version: Number(row.version || 1),
    sha256: String(row.sha256 || ''),
    size: Number(row.size || 0),
    action: (row.action === 'delete' || row.action === 'restore' ? row.action : 'upsert'),
    actor: String(row.actor || 'hub'),
    created_at: String(row.created_at),
  };
}

function mapDrivePeer(row: Record<string, unknown>): StudioDrivePeer {
  return {
    agent_id: String(row.agent_id),
    sync_dir: String(row.sync_dir || ''),
    last_seq: Number(row.last_seq || 0),
    file_count: Number(row.file_count || 0),
    pending_uploads: Number(row.pending_uploads || 0),
    last_sync_at: row.last_sync_at ? String(row.last_sync_at) : null,
    last_error: row.last_error ? String(row.last_error) : null,
    updated_at: String(row.updated_at),
  };
}

export function getStudioDriveFile(relPath: string): StudioDriveFile | null {
  const row = db.prepare('SELECT * FROM studio_drive_files WHERE rel_path = ?').get(relPath) as
    | Record<string, unknown>
    | undefined;
  return row ? mapDriveFile(row) : null;
}

export function hasStudioDriveBlob(sha256: string): boolean {
  const row = db
    .prepare('SELECT 1 AS ok FROM studio_drive_files WHERE sha256 = ? LIMIT 1')
    .get(sha256) as { ok: number } | undefined;
  return Boolean(row?.ok);
}

export function listStudioDriveFiles(opts?: {
  prefix?: string;
  includeDeleted?: boolean;
  limit?: number;
}): StudioDriveFile[] {
  const clauses: string[] = [];
  const params: Array<string | number> = [];
  if (!opts?.includeDeleted) {
    clauses.push('deleted_at IS NULL');
  }
  if (opts?.prefix) {
    const clean = opts.prefix.replace(/^\/+/, '');
    clauses.push('rel_path LIKE ?');
    params.push(`${clean}%`);
  }
  const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
  const limit = Math.max(1, Math.min(2000, Number(opts?.limit ?? 500)));
  const rows = db
    .prepare(`SELECT * FROM studio_drive_files ${where} ORDER BY updated_at DESC LIMIT ?`)
    .all(...params, limit) as Record<string, unknown>[];
  return rows.map(mapDriveFile);
}

export function getStudioDriveStats(): {
  latest_seq: number;
  file_count: number;
  deleted_count: number;
  total_bytes: number;
} {
  const seqRow = db.prepare('SELECT COALESCE(MAX(id), 0) AS s FROM studio_drive_revisions').get() as {
    s: number;
  };
  const activeRow = db
    .prepare('SELECT COUNT(*) AS c, COALESCE(SUM(size), 0) AS b FROM studio_drive_files WHERE deleted_at IS NULL')
    .get() as { c: number; b: number };
  const delRow = db
    .prepare('SELECT COUNT(*) AS c FROM studio_drive_files WHERE deleted_at IS NOT NULL')
    .get() as { c: number };
  return {
    latest_seq: Number(seqRow?.s || 0),
    file_count: Number(activeRow?.c || 0),
    deleted_count: Number(delRow?.c || 0),
    total_bytes: Number(activeRow?.b || 0),
  };
}

export function upsertStudioDriveFile(input: {
  rel_path: string;
  sha256: string;
  size: number;
  mime_type: string;
  sync_mode: StudioDriveSyncMode;
  actor: string;
  mtime_ms: number;
  expected_version?: number | null;
}):
  | { ok: true; file: StudioDriveFile; seq: number; unchanged?: boolean }
  | { ok: false; conflict: true; server_file: StudioDriveFile } {
  const existing = getStudioDriveFile(input.rel_path);
  const now = nowIso();

  if (existing && !existing.deleted_at) {
    // Idempotent no-op if exact same content already committed
    if (existing.sha256 === input.sha256) {
      return { ok: true, file: existing, seq: getStudioDriveStats().latest_seq, unchanged: true };
    }
    if (
      typeof input.expected_version === 'number' &&
      input.expected_version > 0 &&
      existing.version !== input.expected_version
    ) {
      return { ok: false, conflict: true, server_file: existing };
    }
  }

  const nextVersion = existing ? existing.version + 1 : 1;
  db.prepare(`
    INSERT INTO studio_drive_files (
      rel_path, sha256, size, mime_type, version, sync_mode, updated_by, mtime_ms, deleted_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)
    ON CONFLICT(rel_path) DO UPDATE SET
      sha256 = excluded.sha256,
      size = excluded.size,
      mime_type = excluded.mime_type,
      version = excluded.version,
      sync_mode = excluded.sync_mode,
      updated_by = excluded.updated_by,
      mtime_ms = excluded.mtime_ms,
      deleted_at = NULL,
      updated_at = excluded.updated_at
  `).run(
    input.rel_path,
    input.sha256,
    input.size,
    input.mime_type,
    nextVersion,
    input.sync_mode,
    input.actor,
    Math.floor(input.mtime_ms || Date.now()),
    now
  );

  const rev = db
    .prepare(
      `INSERT INTO studio_drive_revisions (rel_path, version, sha256, size, action, actor, created_at)
       VALUES (?, ?, ?, ?, 'upsert', ?, ?)`
    )
    .run(input.rel_path, nextVersion, input.sha256, input.size, input.actor, now);

  return {
    ok: true,
    file: getStudioDriveFile(input.rel_path)!,
    seq: Number(rev.lastInsertRowid),
  };
}

export function softDeleteStudioDriveFile(input: {
  rel_path: string;
  actor: string;
  expected_version?: number | null;
}):
  | { ok: true; file: StudioDriveFile; seq: number }
  | { ok: false; notFound?: boolean; conflict?: boolean; server_file?: StudioDriveFile } {
  const existing = getStudioDriveFile(input.rel_path);
  if (!existing) return { ok: false, notFound: true };
  if (existing.deleted_at) {
    return { ok: true, file: existing, seq: getStudioDriveStats().latest_seq };
  }
  if (
    typeof input.expected_version === 'number' &&
    input.expected_version > 0 &&
    existing.version !== input.expected_version
  ) {
    return { ok: false, conflict: true, server_file: existing };
  }
  const nextVersion = existing.version + 1;
  const now = nowIso();
  db.prepare(
    `UPDATE studio_drive_files SET version = ?, updated_by = ?, deleted_at = ?, updated_at = ? WHERE rel_path = ?`
  ).run(nextVersion, input.actor, now, now, input.rel_path);
  const rev = db
    .prepare(
      `INSERT INTO studio_drive_revisions (rel_path, version, sha256, size, action, actor, created_at)
       VALUES (?, ?, ?, ?, 'delete', ?, ?)`
    )
    .run(input.rel_path, nextVersion, existing.sha256, existing.size, input.actor, now);
  return {
    ok: true,
    file: getStudioDriveFile(input.rel_path)!,
    seq: Number(rev.lastInsertRowid),
  };
}

export function restoreStudioDriveFile(
  relPath: string,
  actor = 'luke'
): { ok: true; file: StudioDriveFile; seq: number } | { ok: false; error: string } {
  const existing = getStudioDriveFile(relPath);
  if (!existing) return { ok: false, error: 'File not found in Studio Drive index' };
  if (!existing.deleted_at) {
    return { ok: true, file: existing, seq: getStudioDriveStats().latest_seq };
  }
  const nextVersion = existing.version + 1;
  const now = nowIso();
  db.prepare(
    `UPDATE studio_drive_files SET version = ?, updated_by = ?, deleted_at = NULL, updated_at = ? WHERE rel_path = ?`
  ).run(nextVersion, actor, now, relPath);
  const rev = db
    .prepare(
      `INSERT INTO studio_drive_revisions (rel_path, version, sha256, size, action, actor, created_at)
       VALUES (?, ?, ?, ?, 'restore', ?, ?)`
    )
    .run(relPath, nextVersion, existing.sha256, existing.size, actor, now);
  return {
    ok: true,
    file: getStudioDriveFile(relPath)!,
    seq: Number(rev.lastInsertRowid),
  };
}

export function listStudioDriveChangesSince(sinceSeq: number, limit = 500): {
  latest_seq: number;
  files: Array<{ seq: number; file: StudioDriveFile }>;
} {
  const latest_seq = getStudioDriveStats().latest_seq;
  const rows = db
    .prepare(
      `SELECT r.rel_path, MAX(r.id) AS max_seq
       FROM studio_drive_revisions r
       WHERE r.id > ?
       GROUP BY r.rel_path
       ORDER BY max_seq ASC
       LIMIT ?`
    )
    .all(Math.max(0, Math.floor(sinceSeq)), limit) as Array<{ rel_path: string; max_seq: number }>;

  const files: Array<{ seq: number; file: StudioDriveFile }> = [];
  for (const r of rows) {
    const f = getStudioDriveFile(r.rel_path);
    if (f) files.push({ seq: Number(r.max_seq), file: f });
  }
  return { latest_seq, files };
}

export function listRecentStudioDriveRevisions(limit = 30): StudioDriveRevision[] {
  const rows = db
    .prepare('SELECT * FROM studio_drive_revisions ORDER BY id DESC LIMIT ?')
    .all(Math.max(1, Math.min(200, limit))) as Record<string, unknown>[];
  return rows.map(mapDriveRevision);
}

export function upsertStudioDrivePeer(input: {
  agent_id: string;
  sync_dir: string;
  last_seq: number;
  file_count: number;
  pending_uploads: number;
  last_sync_at?: string | null;
  last_error?: string | null;
}): StudioDrivePeer {
  const now = nowIso();
  db.prepare(`
    INSERT INTO studio_drive_peers (
      agent_id, sync_dir, last_seq, file_count, pending_uploads, last_sync_at, last_error, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(agent_id) DO UPDATE SET
      sync_dir = excluded.sync_dir,
      last_seq = excluded.last_seq,
      file_count = excluded.file_count,
      pending_uploads = excluded.pending_uploads,
      last_sync_at = excluded.last_sync_at,
      last_error = excluded.last_error,
      updated_at = excluded.updated_at
  `).run(
    input.agent_id,
    input.sync_dir || '',
    Math.max(0, Math.floor(input.last_seq || 0)),
    Math.max(0, Math.floor(input.file_count || 0)),
    Math.max(0, Math.floor(input.pending_uploads || 0)),
    input.last_sync_at ?? now,
    input.last_error ?? null,
    now
  );
  const row = db
    .prepare('SELECT * FROM studio_drive_peers WHERE agent_id = ?')
    .get(input.agent_id) as Record<string, unknown>;
  return mapDrivePeer(row);
}

export function listStudioDrivePeers(): StudioDrivePeer[] {
  const rows = db
    .prepare('SELECT * FROM studio_drive_peers ORDER BY agent_id ASC')
    .all() as Record<string, unknown>[];
  return rows.map(mapDrivePeer);
}

// ---------- Private One-Way Per-Mac & Hub DB Backups ----------

export function getAgentBackupFile(
  agentId: string,
  relPath: string
): { agent_id: string; rel_path: string; r2_key: string; sha256: string; size: number; mtime_ms: number; updated_at: string } | null {
  const row = db
    .prepare('SELECT * FROM studio_backup_files WHERE agent_id = ? AND rel_path = ?')
    .get(agentId.toLowerCase(), relPath) as Record<string, unknown> | undefined;
  if (!row) return null;
  return {
    agent_id: String(row.agent_id),
    rel_path: String(row.rel_path),
    r2_key: String(row.r2_key),
    sha256: String(row.sha256),
    size: Number(row.size || 0),
    mtime_ms: Number(row.mtime_ms || 0),
    updated_at: String(row.updated_at),
  };
}

export function upsertAgentBackupFile(input: {
  agent_id: string;
  rel_path: string;
  r2_key: string;
  sha256: string;
  size: number;
  mtime_ms: number;
}): void {
  const now = nowIso();
  db.prepare(`
    INSERT INTO studio_backup_files (agent_id, rel_path, r2_key, sha256, size, mtime_ms, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(agent_id, rel_path) DO UPDATE SET
      r2_key = excluded.r2_key,
      sha256 = excluded.sha256,
      size = excluded.size,
      mtime_ms = excluded.mtime_ms,
      updated_at = excluded.updated_at
  `).run(
    input.agent_id.toLowerCase(),
    input.rel_path,
    input.r2_key,
    input.sha256,
    Math.max(0, Math.floor(input.size || 0)),
    Math.floor(input.mtime_ms || 0),
    now
  );
}

export function listAgentBackupFiles(agentId: string): Array<{
  rel_path: string;
  r2_key: string;
  sha256: string;
  size: number;
  mtime_ms: number;
}> {
  const rows = db
    .prepare('SELECT rel_path, r2_key, sha256, size, mtime_ms FROM studio_backup_files WHERE agent_id = ? ORDER BY rel_path ASC')
    .all(agentId.toLowerCase()) as Record<string, unknown>[];
  return rows.map((r) => ({
    rel_path: String(r.rel_path),
    r2_key: String(r.r2_key),
    sha256: String(r.sha256),
    size: Number(r.size || 0),
    mtime_ms: Number(r.mtime_ms || 0),
  }));
}

export function upsertAgentBackupStatus(input: {
  agent_id: string;
  source_dir: string;
  file_count: number;
  total_bytes: number;
  uploaded_last_run: number;
  includes_private?: boolean;
  last_error?: string | null;
}): AgentBackupStatus {
  const now = nowIso();
  const id = input.agent_id.toLowerCase();
  db.prepare(`
    INSERT INTO studio_agent_backups (
      agent_id, source_dir, file_count, total_bytes, uploaded_last_run, includes_private, last_backup_at, last_error, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(agent_id) DO UPDATE SET
      source_dir = excluded.source_dir,
      file_count = excluded.file_count,
      total_bytes = excluded.total_bytes,
      uploaded_last_run = excluded.uploaded_last_run,
      includes_private = excluded.includes_private,
      last_backup_at = excluded.last_backup_at,
      last_error = excluded.last_error,
      updated_at = excluded.updated_at
  `).run(
    id,
    input.source_dir || '',
    Math.max(0, Math.floor(input.file_count || 0)),
    Math.max(0, Math.floor(input.total_bytes || 0)),
    Math.max(0, Math.floor(input.uploaded_last_run || 0)),
    input.includes_private === false ? 0 : 1,
    now,
    input.last_error ?? null,
    now
  );
  const row = db
    .prepare('SELECT * FROM studio_agent_backups WHERE agent_id = ?')
    .get(id) as Record<string, unknown>;
  return {
    agent_id: String(row.agent_id),
    source_dir: String(row.source_dir || ''),
    file_count: Number(row.file_count || 0),
    total_bytes: Number(row.total_bytes || 0),
    uploaded_last_run: Number(row.uploaded_last_run || 0),
    includes_private: Boolean(row.includes_private),
    last_backup_at: row.last_backup_at ? String(row.last_backup_at) : null,
    last_error: row.last_error ? String(row.last_error) : null,
    updated_at: String(row.updated_at),
  };
}

export function listAgentBackupStatuses(): AgentBackupStatus[] {
  const rows = db
    .prepare('SELECT * FROM studio_agent_backups ORDER BY agent_id ASC')
    .all() as Record<string, unknown>[];
  return rows.map((row) => ({
    agent_id: String(row.agent_id),
    source_dir: String(row.source_dir || ''),
    file_count: Number(row.file_count || 0),
    total_bytes: Number(row.total_bytes || 0),
    uploaded_last_run: Number(row.uploaded_last_run || 0),
    includes_private: Boolean(row.includes_private),
    last_backup_at: row.last_backup_at ? String(row.last_backup_at) : null,
    last_error: row.last_error ? String(row.last_error) : null,
    updated_at: String(row.updated_at),
  }));
}

export function recordHubBackupSnapshot(input: {
  r2_key: string;
  size_bytes: number;
  sha256: string;
}): HubBackupSnapshot {
  const now = nowIso();
  const res = db
    .prepare(
      'INSERT INTO studio_hub_backups (r2_key, size_bytes, sha256, created_at) VALUES (?, ?, ?, ?)'
    )
    .run(input.r2_key, Math.max(0, Math.floor(input.size_bytes || 0)), input.sha256, now);
  // Keep latest 30 snapshot records
  db.prepare(
    'DELETE FROM studio_hub_backups WHERE id NOT IN (SELECT id FROM studio_hub_backups ORDER BY id DESC LIMIT 30)'
  ).run();
  return {
    id: Number(res.lastInsertRowid),
    r2_key: input.r2_key,
    size_bytes: Math.max(0, Math.floor(input.size_bytes || 0)),
    sha256: input.sha256,
    created_at: now,
  };
}

export function listHubBackupSnapshots(limit = 15): HubBackupSnapshot[] {
  const rows = db
    .prepare('SELECT * FROM studio_hub_backups ORDER BY id DESC LIMIT ?')
    .all(Math.max(1, Math.min(50, limit))) as Record<string, unknown>[];
  return rows.map((r) => ({
    id: Number(r.id),
    r2_key: String(r.r2_key),
    size_bytes: Number(r.size_bytes || 0),
    sha256: String(r.sha256),
    created_at: String(r.created_at),
  }));
}

// ---------- Recurring Agent Routines ----------

function rowToRoutine(row: Record<string, unknown>): RoutineRecord {
  const parseStrArr = (raw: unknown): string[] | null => {
    if (raw === null || raw === undefined || raw === '') return null;
    try {
      const parsed = JSON.parse(String(raw));
      return Array.isArray(parsed) ? parsed.map(String) : null;
    } catch {
      return null;
    }
  };
  let days: number[] = [0, 1, 2, 3, 4, 5, 6];
  try {
    const parsed = JSON.parse(String(row.days_of_week || '[]'));
    if (Array.isArray(parsed)) {
      days = parsed.map((n) => Number(n)).filter((n) => Number.isInteger(n) && n >= 0 && n <= 6);
    }
  } catch {
    // keep default
  }
  const times = parseStrArr(row.times_hhmm) || ['09:00'];
  const locks = parseStrArr(row.resource_locks) || [];
  return {
    id: String(row.id),
    slug: String(row.slug),
    name: String(row.name),
    agent_id: String(row.agent_id),
    prompt: String(row.prompt || ''),
    skill_path: row.skill_path ? String(row.skill_path) : null,
    timezone: String(row.timezone || 'America/Denver'),
    days_of_week: days,
    times_hhmm: times,
    start_date: row.start_date ? String(row.start_date) : null,
    resource_locks: locks,
    builtin_tools: parseStrArr(row.builtin_tools),
    allowed_tools: parseStrArr(row.allowed_tools),
    disallowed_tools: parseStrArr(row.disallowed_tools),
    approval_mode: row.approval_mode === 'digest_followup' ? 'digest_followup' : 'none',
    allow_side_effect_retry: Boolean(row.allow_side_effect_retry),
    enabled: Boolean(row.enabled),
    last_run_at: row.last_run_at ? String(row.last_run_at) : null,
    last_status: row.last_status ? (String(row.last_status) as RoutineRunStatus) : null,
    last_summary: row.last_summary ? String(row.last_summary) : null,
    next_run_at: row.next_run_at ? String(row.next_run_at) : null,
    created_at: String(row.created_at),
    updated_at: String(row.updated_at),
  };
}

function rowToRoutineRun(row: Record<string, unknown>): RoutineRunRecord {
  let decisionPayload: RoutineDecisionPayload | null = null;
  if (row.decision_payload) {
    try {
      decisionPayload = JSON.parse(String(row.decision_payload)) as RoutineDecisionPayload;
    } catch {
      decisionPayload = null;
    }
  }
  return {
    id: String(row.id),
    routine_id: String(row.routine_id),
    agent_id: String(row.agent_id),
    kind: String(row.kind || 'scheduled') as RoutineRunKind,
    scheduled_for: row.scheduled_for ? String(row.scheduled_for) : null,
    status: String(row.status || 'running') as RoutineRunStatus,
    summary: String(row.summary || ''),
    raw_output: String(row.raw_output || ''),
    decision_payload: decisionPayload,
    needs_you_item_id: row.needs_you_item_id ? String(row.needs_you_item_id) : null,
    parent_run_id: row.parent_run_id ? String(row.parent_run_id) : null,
    started_at: String(row.started_at),
    finished_at: row.finished_at ? String(row.finished_at) : null,
    error: row.error ? String(row.error) : null,
  };
}

export function listRoutines(): RoutineRecord[] {
  const rows = db
    .prepare('SELECT * FROM agent_routines ORDER BY enabled DESC, name ASC')
    .all() as Record<string, unknown>[];
  return rows.map(rowToRoutine);
}

export function getRoutine(id: string): RoutineRecord | null {
  const row = db
    .prepare('SELECT * FROM agent_routines WHERE id = ?')
    .get(id) as Record<string, unknown> | undefined;
  return row ? rowToRoutine(row) : null;
}

export function getRoutineBySlug(slug: string): RoutineRecord | null {
  const row = db
    .prepare('SELECT * FROM agent_routines WHERE slug = ?')
    .get(slug.trim().toLowerCase()) as Record<string, unknown> | undefined;
  return row ? rowToRoutine(row) : null;
}

export function createRoutine(input: {
  slug: string;
  name: string;
  agent_id: string;
  prompt: string;
  skill_path?: string | null;
  timezone?: string;
  days_of_week: number[];
  times_hhmm: string[];
  start_date?: string | null;
  resource_locks?: string[];
  builtin_tools?: string[] | null;
  allowed_tools?: string[] | null;
  disallowed_tools?: string[] | null;
  approval_mode?: RoutineApprovalMode;
  allow_side_effect_retry?: boolean;
  enabled?: boolean;
  next_run_at?: string | null;
}): RoutineRecord {
  const id = makeId('rtn');
  const now = nowIso();
  const slug = input.slug
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  db.prepare(
    `INSERT INTO agent_routines (
      id, slug, name, agent_id, prompt, skill_path, timezone, days_of_week, times_hhmm,
      start_date, resource_locks, builtin_tools, allowed_tools, disallowed_tools,
      approval_mode, allow_side_effect_retry, enabled, next_run_at, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    id,
    slug || id,
    input.name.trim(),
    input.agent_id.trim().toLowerCase(),
    input.prompt,
    input.skill_path ? input.skill_path.trim() : null,
    input.timezone || 'America/Denver',
    JSON.stringify(input.days_of_week),
    JSON.stringify(input.times_hhmm),
    input.start_date ? input.start_date.trim() : null,
    JSON.stringify(input.resource_locks || []),
    input.builtin_tools ? JSON.stringify(input.builtin_tools) : null,
    input.allowed_tools ? JSON.stringify(input.allowed_tools) : null,
    input.disallowed_tools ? JSON.stringify(input.disallowed_tools) : null,
    input.approval_mode || 'none',
    input.allow_side_effect_retry ? 1 : 0,
    input.enabled ? 1 : 0,
    input.next_run_at ?? null,
    now,
    now
  );
  return getRoutine(id)!;
}

export function updateRoutine(
  id: string,
  patch: Partial<{
    name: string;
    agent_id: string;
    prompt: string;
    skill_path: string | null;
    timezone: string;
    days_of_week: number[];
    times_hhmm: string[];
    start_date: string | null;
    resource_locks: string[];
    builtin_tools: string[] | null;
    allowed_tools: string[] | null;
    disallowed_tools: string[] | null;
    approval_mode: RoutineApprovalMode;
    allow_side_effect_retry: boolean;
    enabled: boolean;
    last_run_at: string | null;
    last_status: RoutineRunStatus | null;
    last_summary: string | null;
    next_run_at: string | null;
  }>
): RoutineRecord | null {
  const existing = getRoutine(id);
  if (!existing) return null;
  const next = {
    name: patch.name !== undefined ? patch.name.trim() : existing.name,
    agent_id: patch.agent_id !== undefined ? patch.agent_id.trim().toLowerCase() : existing.agent_id,
    prompt: patch.prompt !== undefined ? patch.prompt : existing.prompt,
    skill_path: patch.skill_path !== undefined ? patch.skill_path : existing.skill_path,
    timezone: patch.timezone !== undefined ? patch.timezone : existing.timezone,
    days_of_week: patch.days_of_week !== undefined ? patch.days_of_week : existing.days_of_week,
    times_hhmm: patch.times_hhmm !== undefined ? patch.times_hhmm : existing.times_hhmm,
    start_date: patch.start_date !== undefined ? patch.start_date : existing.start_date,
    resource_locks: patch.resource_locks !== undefined ? patch.resource_locks : existing.resource_locks,
    builtin_tools: patch.builtin_tools !== undefined ? patch.builtin_tools : existing.builtin_tools,
    allowed_tools: patch.allowed_tools !== undefined ? patch.allowed_tools : existing.allowed_tools,
    disallowed_tools: patch.disallowed_tools !== undefined ? patch.disallowed_tools : existing.disallowed_tools,
    approval_mode: patch.approval_mode !== undefined ? patch.approval_mode : existing.approval_mode,
    allow_side_effect_retry:
      patch.allow_side_effect_retry !== undefined
        ? patch.allow_side_effect_retry
        : existing.allow_side_effect_retry,
    enabled: patch.enabled !== undefined ? patch.enabled : existing.enabled,
    last_run_at: patch.last_run_at !== undefined ? patch.last_run_at : existing.last_run_at,
    last_status: patch.last_status !== undefined ? patch.last_status : existing.last_status,
    last_summary: patch.last_summary !== undefined ? patch.last_summary : existing.last_summary,
    next_run_at: patch.next_run_at !== undefined ? patch.next_run_at : existing.next_run_at,
  };
  db.prepare(
    `UPDATE agent_routines SET
      name = ?, agent_id = ?, prompt = ?, skill_path = ?, timezone = ?,
      days_of_week = ?, times_hhmm = ?, start_date = ?, resource_locks = ?,
      builtin_tools = ?, allowed_tools = ?, disallowed_tools = ?,
      approval_mode = ?, allow_side_effect_retry = ?, enabled = ?,
      last_run_at = ?, last_status = ?, last_summary = ?, next_run_at = ?, updated_at = ?
     WHERE id = ?`
  ).run(
    next.name,
    next.agent_id,
    next.prompt,
    next.skill_path,
    next.timezone,
    JSON.stringify(next.days_of_week),
    JSON.stringify(next.times_hhmm),
    next.start_date,
    JSON.stringify(next.resource_locks),
    next.builtin_tools ? JSON.stringify(next.builtin_tools) : null,
    next.allowed_tools ? JSON.stringify(next.allowed_tools) : null,
    next.disallowed_tools ? JSON.stringify(next.disallowed_tools) : null,
    next.approval_mode,
    next.allow_side_effect_retry ? 1 : 0,
    next.enabled ? 1 : 0,
    next.last_run_at,
    next.last_status,
    next.last_summary,
    next.next_run_at,
    nowIso(),
    id
  );
  return getRoutine(id);
}

export function deleteRoutine(id: string): boolean {
  const res = db.prepare('DELETE FROM agent_routines WHERE id = ?').run(id);
  return Number(res.changes || 0) > 0;
}

export function listRoutineRuns(routineId?: string, limit = 40): RoutineRunRecord[] {
  const lim = Math.max(1, Math.min(200, limit));
  const rows = routineId
    ? (db
        .prepare('SELECT * FROM routine_runs WHERE routine_id = ? ORDER BY started_at DESC LIMIT ?')
        .all(routineId, lim) as Record<string, unknown>[])
    : (db
        .prepare('SELECT * FROM routine_runs ORDER BY started_at DESC LIMIT ?')
        .all(lim) as Record<string, unknown>[]);
  return rows.map(rowToRoutineRun);
}

export function getRoutineRun(id: string): RoutineRunRecord | null {
  const row = db
    .prepare('SELECT * FROM routine_runs WHERE id = ?')
    .get(id) as Record<string, unknown> | undefined;
  return row ? rowToRoutineRun(row) : null;
}

export function hasRunningRoutineRun(routineId: string): boolean {
  const row = db
    .prepare("SELECT id FROM routine_runs WHERE routine_id = ? AND status = 'running' LIMIT 1")
    .get(routineId);
  return Boolean(row);
}

export function hasRoutineRunForSlot(routineId: string, scheduledFor: string): boolean {
  const row = db
    .prepare('SELECT id FROM routine_runs WHERE routine_id = ? AND scheduled_for = ? LIMIT 1')
    .get(routineId, scheduledFor);
  return Boolean(row);
}

export function createRoutineRun(input: {
  routine_id: string;
  agent_id: string;
  kind: RoutineRunKind;
  scheduled_for?: string | null;
  status?: RoutineRunStatus;
  summary?: string;
  parent_run_id?: string | null;
  error?: string | null;
  finished_at?: string | null;
}): RoutineRunRecord {
  const id = makeId('rrun');
  const now = nowIso();
  db.prepare(
    `INSERT INTO routine_runs (
      id, routine_id, agent_id, kind, scheduled_for, status, summary, raw_output,
      decision_payload, needs_you_item_id, parent_run_id, started_at, finished_at, error
    ) VALUES (?, ?, ?, ?, ?, ?, ?, '', NULL, NULL, ?, ?, ?, ?)`
  ).run(
    id,
    input.routine_id,
    input.agent_id,
    input.kind,
    input.scheduled_for ?? null,
    input.status || 'running',
    input.summary || '',
    input.parent_run_id ?? null,
    now,
    input.finished_at ?? null,
    input.error ?? null
  );
  return getRoutineRun(id)!;
}

export function updateRoutineRun(
  id: string,
  patch: Partial<{
    status: RoutineRunStatus;
    summary: string;
    raw_output: string;
    decision_payload: RoutineDecisionPayload | null;
    needs_you_item_id: string | null;
    finished_at: string | null;
    error: string | null;
  }>
): RoutineRunRecord | null {
  const existing = getRoutineRun(id);
  if (!existing) return null;
  const next = {
    status: patch.status !== undefined ? patch.status : existing.status,
    summary: patch.summary !== undefined ? patch.summary : existing.summary,
    raw_output: patch.raw_output !== undefined ? patch.raw_output : existing.raw_output,
    decision_payload:
      patch.decision_payload !== undefined ? patch.decision_payload : existing.decision_payload,
    needs_you_item_id:
      patch.needs_you_item_id !== undefined ? patch.needs_you_item_id : existing.needs_you_item_id,
    finished_at: patch.finished_at !== undefined ? patch.finished_at : existing.finished_at,
    error: patch.error !== undefined ? patch.error : existing.error,
  };
  db.prepare(
    `UPDATE routine_runs SET
      status = ?, summary = ?, raw_output = ?, decision_payload = ?,
      needs_you_item_id = ?, finished_at = ?, error = ?
     WHERE id = ?`
  ).run(
    next.status,
    next.summary,
    next.raw_output,
    next.decision_payload ? JSON.stringify(next.decision_payload) : null,
    next.needs_you_item_id,
    next.finished_at,
    next.error,
    id
  );
  return getRoutineRun(id);
}

export function failInterruptedRoutineRuns(): number {
  const now = nowIso();
  const running = db
    .prepare("SELECT id, routine_id FROM routine_runs WHERE status = 'running'")
    .all() as Array<{ id: string; routine_id: string }>;
  if (running.length === 0) return 0;
  const msg = 'Interrupted by Relay restart. Not auto-retried to prevent duplicate actions.';
  for (const r of running) {
    db.prepare(
      "UPDATE routine_runs SET status = 'failed', error = ?, summary = ?, finished_at = ? WHERE id = ?"
    ).run(msg, msg, now, r.id);
    db.prepare(
      "UPDATE agent_routines SET last_status = 'failed', last_summary = ?, updated_at = ? WHERE id = ?"
    ).run(msg, now, r.routine_id);
  }
  return running.length;
}

// ---------- Yueh v2 Devices, Web Push Subscriptions & Brief Read State ----------

export interface YuehV2Device {
  id: string;
  name: string;
  passkey_credential_id: string | null;
  passkey_public_key_spki: string | null;
  passkey_sign_count: number;
  quiet_hours_start: string | null;
  quiet_hours_end: string | null;
  push_batch_mode: 'immediate' | '9am' | '9am_4pm';
  push_daily_brief: boolean;
  last_seen_at: string | null;
  created_at: string;
  revoked_at: string | null;
}

export interface YuehV2PushSub {
  id: string;
  device_id: string;
  endpoint: string;
  p256dh: string;
  auth: string;
  created_at: string;
  last_pushed_at: string | null;
}

function rowToYuehV2Device(r: Record<string, unknown>): YuehV2Device {
  return {
    id: String(r.id),
    name: String(r.name),
    passkey_credential_id: r.passkey_credential_id ? String(r.passkey_credential_id) : null,
    passkey_public_key_spki: r.passkey_public_key_spki ? String(r.passkey_public_key_spki) : null,
    passkey_sign_count: Number(r.passkey_sign_count || 0),
    quiet_hours_start: r.quiet_hours_start ? String(r.quiet_hours_start) : null,
    quiet_hours_end: r.quiet_hours_end ? String(r.quiet_hours_end) : null,
    push_batch_mode:
      r.push_batch_mode === '9am' || r.push_batch_mode === '9am_4pm'
        ? r.push_batch_mode
        : 'immediate',
    push_daily_brief: Boolean(r.push_daily_brief),
    last_seen_at: r.last_seen_at ? String(r.last_seen_at) : null,
    created_at: String(r.created_at),
    revoked_at: r.revoked_at ? String(r.revoked_at) : null,
  };
}

export function createYuehV2Device(name: string): { device: YuehV2Device; token: string } {
  const id = makeId('ydev');
  const token = `yv2_${crypto.randomBytes(32).toString('base64url')}`;
  const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
  const now = nowIso();
  db.prepare(
    `INSERT INTO yueh_v2_devices (id, name, token_hash, last_seen_at, created_at)
     VALUES (?, ?, ?, ?, ?)`
  ).run(id, name.trim() || 'Phone', tokenHash, now, now);
  return { device: getYuehV2Device(id)!, token };
}

export function getYuehV2Device(id: string): YuehV2Device | null {
  const row = db.prepare('SELECT * FROM yueh_v2_devices WHERE id = ?').get(id) as
    | Record<string, unknown>
    | undefined;
  return row ? rowToYuehV2Device(row) : null;
}

export function verifyYuehV2Token(token: string): YuehV2Device | null {
  if (!token || !token.startsWith('yv2_')) return null;
  const hash = crypto.createHash('sha256').update(token).digest('hex');
  const row = db
    .prepare('SELECT * FROM yueh_v2_devices WHERE token_hash = ? AND revoked_at IS NULL')
    .get(hash) as Record<string, unknown> | undefined;
  if (!row) return null;
  db.prepare('UPDATE yueh_v2_devices SET last_seen_at = ? WHERE id = ?').run(nowIso(), String(row.id));
  return rowToYuehV2Device(row);
}

export function listYuehV2Devices(): YuehV2Device[] {
  const rows = db
    .prepare('SELECT * FROM yueh_v2_devices ORDER BY created_at DESC')
    .all() as Record<string, unknown>[];
  return rows.map(rowToYuehV2Device);
}

export function updateYuehV2Device(
  id: string,
  patch: Partial<{
    name: string;
    passkey_credential_id: string | null;
    passkey_public_key_spki: string | null;
    passkey_sign_count: number;
    quiet_hours_start: string | null;
    quiet_hours_end: string | null;
    push_batch_mode: 'immediate' | '9am' | '9am_4pm';
    push_daily_brief: boolean;
    revoked_at: string | null;
  }>
): YuehV2Device | null {
  const cur = getYuehV2Device(id);
  if (!cur) return null;
  db.prepare(
    `UPDATE yueh_v2_devices SET
      name = ?, passkey_credential_id = ?, passkey_public_key_spki = ?, passkey_sign_count = ?,
      quiet_hours_start = ?, quiet_hours_end = ?, push_batch_mode = ?, push_daily_brief = ?, revoked_at = ?
     WHERE id = ?`
  ).run(
    patch.name !== undefined ? patch.name : cur.name,
    patch.passkey_credential_id !== undefined ? patch.passkey_credential_id : cur.passkey_credential_id,
    patch.passkey_public_key_spki !== undefined ? patch.passkey_public_key_spki : cur.passkey_public_key_spki,
    patch.passkey_sign_count !== undefined ? patch.passkey_sign_count : cur.passkey_sign_count,
    patch.quiet_hours_start !== undefined ? patch.quiet_hours_start : cur.quiet_hours_start,
    patch.quiet_hours_end !== undefined ? patch.quiet_hours_end : cur.quiet_hours_end,
    patch.push_batch_mode !== undefined ? patch.push_batch_mode : cur.push_batch_mode,
    patch.push_daily_brief !== undefined ? (patch.push_daily_brief ? 1 : 0) : cur.push_daily_brief ? 1 : 0,
    patch.revoked_at !== undefined ? patch.revoked_at : cur.revoked_at,
    id
  );
  return getYuehV2Device(id);
}

export function upsertYuehV2PushSub(input: {
  device_id: string;
  endpoint: string;
  p256dh: string;
  auth: string;
}): YuehV2PushSub {
  const id = makeId('psub');
  const now = nowIso();
  db.prepare(
    `INSERT INTO yueh_v2_push_subs (id, device_id, endpoint, p256dh, auth, created_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(endpoint) DO UPDATE SET device_id = excluded.device_id, p256dh = excluded.p256dh, auth = excluded.auth`
  ).run(id, input.device_id, input.endpoint, input.p256dh, input.auth, now);
  const row = db.prepare('SELECT * FROM yueh_v2_push_subs WHERE endpoint = ?').get(input.endpoint) as Record<
    string,
    unknown
  >;
  return {
    id: String(row.id),
    device_id: String(row.device_id),
    endpoint: String(row.endpoint),
    p256dh: String(row.p256dh),
    auth: String(row.auth),
    created_at: String(row.created_at),
    last_pushed_at: row.last_pushed_at ? String(row.last_pushed_at) : null,
  };
}

export function listYuehV2PushSubs(deviceId?: string): YuehV2PushSub[] {
  const rows = deviceId
    ? (db.prepare('SELECT * FROM yueh_v2_push_subs WHERE device_id = ?').all(deviceId) as Record<string, unknown>[])
    : (db.prepare('SELECT * FROM yueh_v2_push_subs').all() as Record<string, unknown>[]);
  return rows.map((row) => ({
    id: String(row.id),
    device_id: String(row.device_id),
    endpoint: String(row.endpoint),
    p256dh: String(row.p256dh),
    auth: String(row.auth),
    created_at: String(row.created_at),
    last_pushed_at: row.last_pushed_at ? String(row.last_pushed_at) : null,
  }));
}

export function deleteYuehV2PushSubByEndpoint(endpoint: string): void {
  db.prepare('DELETE FROM yueh_v2_push_subs WHERE endpoint = ?').run(endpoint);
}

export function markYuehV2PushSent(id: string): void {
  db.prepare('UPDATE yueh_v2_push_subs SET last_pushed_at = ? WHERE id = ?').run(nowIso(), id);
}

export function markYuehV2BriefRead(deviceId: string, runId: string): void {
  db.prepare(
    `INSERT OR REPLACE INTO yueh_v2_brief_reads (device_id, run_id, read_at) VALUES (?, ?, ?)`
  ).run(deviceId, runId, nowIso());
}

export function listYuehV2ReadBriefIds(deviceId: string): Set<string> {
  const rows = db
    .prepare('SELECT run_id FROM yueh_v2_brief_reads WHERE device_id = ?')
    .all(deviceId) as Array<{ run_id: string }>;
  return new Set(rows.map((r) => r.run_id));
}
