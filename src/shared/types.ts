export type AgentId = 'orchestrator' | 'adam' | 'bob' | 'cami' | 'zach' | string;

export type AgentStatus = 'online' | 'busy' | 'offline';
export type RunnerMode = 'cli' | 'api' | 'simulated';
export type RiskTier = 0 | 1 | 2;
export type EffortLevel = 'low' | 'medium' | 'high' | 'xhigh';
export type ReviewStatus = 'none' | 'recommended' | 'required' | 'passed' | 'blocked';
export type AppearanceMode = 'auto' | 'light' | 'dark';
export type ReviewPolicy = 'all' | 'normal_and_high' | 'high_only' | 'none';
export type ApprovalCadence = 'checkpoints' | 'tier2_and_up' | 'every_stage';

export interface AgentRecord {
  id: string;
  name: string;
  title: string;
  specialty: string;
  capabilities: string[];
  tools: string[];
  run_on_hub: boolean;
  auto_assign: boolean;
  runner_mode: RunnerMode;
  cli_command: string;
  working_dir: string;
  shared_repo_dir: string;
  skills_dir: string;
  memory_dir: string;
  handoffs_dir: string;
  account_name: string;
  provider: 'anthropic' | 'gemini' | 'openai' | 'cli' | 'simulated';
  installed_providers?: Array<'anthropic' | 'gemini' | 'openai'>;
  model: string;
  effort: EffortLevel;
  system_prompt: string;
  machine_name: string;
  max_concurrent_stages?: number;
  status: AgentStatus;
  active_task_id: string | null;
  last_seen_at: string | null;
  created_at: string;
  updated_at: string;
}

export type ProjectState =
  | 'intake'
  | 'planning'
  | 'brief_review'
  | 'in_progress'
  | 'waiting_approval'
  | 'completed'
  | 'paused'
  | 'failed';

export type StageState =
  | 'pending'
  | 'ready'
  | 'queued'
  | 'running'
  | 'needs_approval'
  | 'completed'
  | 'failed'
  | 'skipped';

export interface ProjectAttachment {
  id: string;
  name: string;
  url: string;
  mime_type?: string;
  size?: number;
  sha256?: string;
}

export interface ProjectBrief {
  summary: string;
  goals: string[];
  requirements: string[];
  success_criteria: string[];
  deliverables: string[];
  out_of_scope: string[];
  notes: string;
  preflight_questions?: string[];
  preflight_answers?: string;
  requirements_html?: string;
  success_criteria_html?: string;
}

export interface HandoffNoteSummary {
  filename: string;
  date: string;
  author: string;
  title: string;
  path: string;
  excerpt: string;
}

export interface StatusDocSnapshot {
  kind: 'project' | 'ongoing';
  title: string;
  owner: string;
  deliverable_or_outcome: string;
  done_when_or_cadence: string;
  target: string;
  current_status: string;
  next_action: string;
  latest_verified_result: string;
  blocker_or_decision: string;
  current_handoffs: string[];
  operating_notes: string[];
  closeout: string;
  synced_at: string;
}

export interface ProjectRecord {
  id: string;
  seq_num: number;
  external_id: string;
  title: string;
  direction: string;
  client: string;
  reviewer_email: string;
  initiative_type: 'project' | 'ongoing';
  folder_path: string | null;
  initiative_owner: string | null;
  status_snapshot: StatusDocSnapshot | null;
  handoff_notes: HandoffNoteSummary[];
  source: 'web' | 'yueh' | 'linear' | 'hubspot' | 'notion' | 'zapier' | 'api' | 'chat' | 'clients';
  source_ref: string | null;
  links: string[];
  attachments: ProjectAttachment[];
  assignees: string[];
  execution_mode: 'team' | 'single';
  single_agent_id: string | null;
  state: ProjectState;
  priority: 0 | 1 | 2;
  risk_tier: RiskTier;
  team_overrides: string;
  brief: ProjectBrief | null;
  auto_advance: boolean;
  autonomy_mode?: 'checkpoints' | 'brief_and_final';
  callback_url: string | null;
  idempotency_key: string | null;
  created_at: string;
  updated_at: string;
}

export interface StageArtifact {
  name: string;
  path?: string;
  url?: string;
  kind: 'file' | 'link' | 'note';
  summary?: string;
}

export interface StageStep {
  time: string;
  text: string;
}

export interface StageReviewEntry {
  number: number;
  passed: boolean;
  summary: string;
  provider: string;
  created_at: string;
}

export interface StageUsageMetrics {
  provider: string;
  model: string;
  effort?: string;
  duration_ms?: number;
  input_tokens?: number | null;
  output_tokens?: number | null;
  cache_read_tokens?: number | null;
  cache_write_tokens?: number | null;
  cost_usd?: number | null;
  subagent_count?: number;
}

export interface StageExportCheck {
  ok: boolean;
  verified_at: string;
  file_name: string;
  rel_path: string;
  sha256: string;
  size_bytes: number;
  duration_sec: number | null;
  width: number | null;
  height: number | null;
  fps: number | null;
  video_codec: string | null;
  audio_codec: string | null;
  has_audio: boolean;
  issues: string[];
  review_frames?: {
    cut_pairs_path: string | null;
    cut_pairs_count: number;
    dense_strip_path: string | null;
    dense_fps: number;
    cuts_sec: number[];
  } | null;
}

export interface StageRecord {
  id: string;
  project_id: string;
  position: number;
  title: string;
  description: string;
  owner: string;
  state: StageState;
  deliverables: string[];
  requires_approval: boolean;
  risk_tier: RiskTier;
  role: string;
  effort: EffortLevel;
  write_scope: string;
  attempt_count: number;
  max_attempts: number;
  author_provider: string | null;
  review_status: ReviewStatus;
  review_summary: string | null;
  reviewer_provider: string | null;
  reviews: StageReviewEntry[];
  steps: StageStep[];
  provider_hint?: 'anthropic' | 'gemini' | 'openai' | null;
  model_hint: string | null;
  resource_locks?: string[];
  depends_on?: string[] | null;
  paid_api?: boolean;
  export_check?: StageExportCheck | null;
  usage?: StageUsageMetrics | null;
  output_summary: string | null;
  artifacts: StageArtifact[];
  live_log: string;
  error_message: string | null;
  started_at: string | null;
  completed_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface ProjectWithStages extends ProjectRecord {
  stages: StageRecord[];
  items?: NeedsYouItem[];
}

export type ItemState = 'waiting' | 'answered' | 'expired' | 'withdrawn' | 'info';
export type ItemRisk = 'low' | 'medium' | 'high';
export type ItemAnswerMode = 'phone' | 'phone_signed' | 'machine_only';
export type OptionStyle = 'primary' | 'default' | 'destructive';

export interface ItemOptionInput {
  type: 'text' | 'value' | 'level';
  label: string;
  required: boolean;
  choices?: string[];
}

export interface ItemOption {
  id: string;
  label: string;
  style: OptionStyle;
  input?: ItemOptionInput;
}

export interface YuehStageSummary {
  id: string;
  title: string;
  owner: string;
  state: StageState;
}

export interface NeedsYouItem {
  id: string;
  seq: number;
  external_id: string;
  project_id: string | null;
  stage_id: string | null;
  kind:
    | 'brief_approval'
    | 'stage_approval'
    | 'stage_failed'
    | 'agent_ask'
    | 'secret_ask'
    | 'account_ask'
    | 'info';
  title: string;
  body: string;
  risk: ItemRisk;
  machine: string;
  options: ItemOption[];
  answer_mode: ItemAnswerMode;
  require_face_id: boolean;
  sealed: boolean;
  state: ItemState;
  expires_at: string | null;
  files: ProjectAttachment[];
  stages: YuehStageSummary[];
  meta?: Record<string, unknown>;
  answered_option_id: string | null;
  answered_text: string | null;
  answered_device: string | null;
  answered_at: string | null;
  created_at: string;
  updated_at: string;
}

export type TurnStatus = 'queued' | 'running' | 'completed' | 'failed' | 'cancelled';
export type TurnEventType = 'started' | 'progress' | 'reply' | 'ask' | 'failed';

export interface ChatTurn {
  id: string;
  agent_id: string;
  conversation_id: string | null;
  project_id: string | null;
  prompt: string;
  files: ProjectAttachment[];
  status: TurnStatus;
  reply: string | null;
  idempotency_key: string | null;
  created_at: string;
  updated_at: string;
}

export interface ChatTurnEvent {
  seq: number;
  turn_id: string;
  type: TurnEventType;
  data: Record<string, unknown>;
  created_at: string;
}

export interface IntegrationKey {
  id: string;
  name: string;
  provider: 'yueh' | 'linear' | 'hubspot' | 'notion' | 'zapier' | 'generic';
  token_prefix: string;
  active: boolean;
  last_used_at: string | null;
  created_at: string;
}

export interface OutboundWebhook {
  id: string;
  name: string;
  url: string;
  secret: string;
  events: string[];
  active: boolean;
  last_status: number | null;
  last_sent_at: string | null;
  created_at: string;
}

export interface ModelRoutingRule {
  role: string;
  label: string;
  provider: 'anthropic' | 'gemini' | 'openai' | 'cli' | 'simulated';
  installed_providers?: Array<'anthropic' | 'gemini' | 'openai'>;
  model: string;
  effort: EffortLevel;
  preferred_reviewer?: string;
  notes: string;
}

export interface CliProviderStatus {
  id: 'anthropic' | 'gemini' | 'openai';
  label: string;
  cli_name: string;
  command: string;
  installed: boolean;
  version: string | null;
}

export interface InboundSource {
  id: string;
  name: string;
  description: string;
  adapter: 'linear' | 'hubspot' | 'notion' | 'zapier' | 'generic';
  online: boolean;
}

export interface HaceReviewLink {
  email: string;
  url: string;
}

export interface HaceVideoDrawingShape {
  tool: string;
  color?: string;
  points?: Array<{ x: number; y: number }>;
  from?: { x: number; y: number };
  to?: { x: number; y: number };
  rect?: { x: number; y: number; w: number; h: number };
  at?: { x: number; y: number };
  text?: string;
}

export interface HaceVideoCommentAnchor {
  frame: number;
  frameEnd?: number;
  fps: string;
  point?: { x: number; y: number };
  rect?: { x: number; y: number; w: number; h: number };
  drawing?: HaceVideoDrawingShape[];
}

export interface HaceCanvasSpec {
  page_id: string;
  page_title?: string;
  canvas_id: string;
  title: string;
  file: string;
  width: number;
  height?: number;
}

export interface HaceFileCheckMissing {
  path: string;
  used_by?: string[];
  kind?: 'missing' | 'case' | 'root' | 'outside' | string;
  blocking?: boolean;
  actual?: string;
}

export interface HaceFileCheckExternal {
  url: string;
  used_by?: string[];
}

export interface HaceFileCheck {
  missing?: HaceFileCheckMissing[];
  missing_count?: number;
  external?: HaceFileCheckExternal[];
  external_count?: number;
  same_as_previous?: boolean;
  unchecked?: string[];
  checked_files?: number;
}

export interface HaceCommentCanvasLocation {
  file: string;
  page_id?: string;
  canvas_id?: string;
}

export interface HaceReviewComment {
  id?: string;
  text: string;
  author: string;
  pin?: { element: string } | { x: number; y: number; width?: number };
  canvas?: HaceCommentCanvasLocation;
  viewport_width?: number;
  anchor?: HaceVideoCommentAnchor;
  version: string;
}

export interface HaceReviewRecord {
  id: string;
  project_id: string;
  stage_id: string;
  mode: 'real' | 'test';
  audience: 'internal' | 'client';
  round_number: number;
  previous_review_id: string | null;
  status: 'uploading' | 'needs_files' | 'open' | 'completed' | 'expired' | 'canceled';
  decision: 'approved' | 'approved_with_changes' | 'changes_requested' | null;
  reviewer_email: string | null;
  identity: string | null;
  summary: string | null;
  comments: HaceReviewComment[];
  links: HaceReviewLink[];
  needs_you_item_id: string | null;
  bundle_sha256?: string | null;
  decided_at: string | null;
  expires_at: string;
  created_at: string;
  updated_at: string;
}

export interface HaceStatusInfo {
  configured: boolean;
  base_url: string;
  project_id: string | null;
  project_name: string | null;
  test_configured: boolean;
  test_project_id: string | null;
  default_reviewer_email: string;
}

export interface AppSettings {
  hub_name: string;
  hub_url: string;
  relay_description: string;
  client_folder: string;
  dropbox_clients_backup?: string;
  appearance: AppearanceMode;
  review_policy: ReviewPolicy;
  approval_cadence: ApprovalCadence;
  auto_fix_review_rounds: number;
  max_attempts_default: number;
  yueh_source_prefix: string;
  worker_token: string;
  default_provider: 'anthropic' | 'gemini' | 'openai' | 'cli' | 'simulated';
  anthropic_api_key: string;
  gemini_api_key: string;
  openai_api_key: string;
  claude_cli_path: string;
  gemini_cli_path: string;
  codex_cli_path: string;
  model_routing_skill_path: string;
  model_routing_skill_content: string;
  model_routing_rules: ModelRoutingRule[];
  inbound_sources: InboundSource[];
  require_brief_approval: boolean;
  auto_advance_default: boolean;
  hace_default_reviewer_email: string;
}

export interface ActivityEvent {
  id: string;
  project_id: string | null;
  actor: string;
  kind: string;
  summary: string;
  meta: Record<string, unknown>;
  created_at: string;
}

export interface HelperComputerHealth {
  cpu_used_pct: number | null;
  mem_used_bytes: number | null;
  mem_total_bytes: number | null;
  disk_free_bytes: number | null;
  disk_total_bytes: number | null;
  helper: Record<string, unknown> | null;
  at: string;
}

export interface HelperComputerCheck {
  name?: string;
  status?: string;
  detail?: string;
  [key: string]: unknown;
}

export interface HelperComputerView {
  id: string;
  name: string;
  model?: string | null;
  os_version?: string | null;
  helper_version: string | null;
  state: 'pending' | 'enrolled' | 'revoked' | 'damaged' | string;
  online: boolean;
  last_contact: string | null;
  fingerprint?: string | null;
  key_thumbprint: string | null;
  pending_offs?: Array<{ switch: string; off_id: string }>;
  health: HelperComputerHealth | null;
  agents: Array<{
    id: string;
    state: string;
    fingerprint?: string | null;
    key_thumbprint: string | null;
  }>;
  switches: Record<string, boolean>;
  policy: {
    version: number | null;
    applied: boolean;
    offs: Array<{ switch: string; off_id: string }>;
  };
  checks: HelperComputerCheck[];
  versions: {
    helper: Record<string, unknown> | null;
    runtimes: Array<Record<string, unknown>>;
    workers: Array<{ agent_id: string; worker: Record<string, unknown> | null }>;
  } | null;
}

export interface HelperUsageRow {
  computer_id?: string;
  agent_id?: string;
  runs: number;
  run_seconds: number;
  tokens: {
    input: number;
    output: number;
    cache_write: number;
    cache_read: number;
  };
  cost_usd_estimated: number;
  unpriced_runs: number;
  sources: string[];
}

export interface HelperUsageSummary {
  per_computer: HelperUsageRow[];
  per_agent: HelperUsageRow[];
  plans: Array<Record<string, unknown>>;
  basis_note: string;
}

// ---------- Studio Rules & Client Facts (empty by default, opt-in) ----------

export interface StudioRule {
  id: string;
  scope: 'studio' | 'client';
  client: string;
  title: string;
  body: string;
  review_by: string | null;
  enabled: boolean;
  source_item_id: string | null;
  created_at: string;
  updated_at: string;
}

// ---------- Project Templates & Recurring Schedules (empty by default, opt-in) ----------

export interface TemplateStageSpec {
  title: string;
  description: string;
  owner: string;
  deliverables: string[];
  requires_approval: boolean;
  risk_tier: RiskTier;
  role: string;
  effort: EffortLevel;
  write_scope: string;
  model_hint?: string | null;
  provider_hint?: string | null;
}

export interface ProjectTemplate {
  id: string;
  name: string;
  description: string;
  client: string;
  direction: string;
  risk_tier: RiskTier;
  execution_mode: 'team' | 'single';
  single_agent_id: string | null;
  stages: TemplateStageSpec[];
  source_project_id: string | null;
  created_at: string;
  updated_at: string;
}

export type ScheduleCadence = 'daily' | 'weekly' | 'biweekly' | 'monthly';

export interface ProjectSchedule {
  id: string;
  name: string;
  template_id: string;
  client: string;
  cadence: ScheduleCadence;
  day_of_week: number | null;
  day_of_month: number | null;
  time_hhmm: string;
  auto_start: boolean;
  enabled: boolean;
  last_run_at: string | null;
  next_run_at: string | null;
  created_at: string;
  updated_at: string;
}

// ---------- Spend, Usage & Retry Analytics ----------

export interface UsageAnalyticsTotals {
  stages_total: number;
  stages_completed: number;
  stages_retried: number;
  total_attempts: number;
  review_rounds: number;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cost_usd: number;
}

export interface UsageBreakdownRow {
  key: string;
  label: string;
  sublabel?: string;
  stages: number;
  retried: number;
  attempts: number;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cost_usd: number;
}

export interface RetriedStageRow {
  project_id: string;
  project_title: string;
  stage_id: string;
  stage_title: string;
  owner: string;
  attempts: number;
  reviews: number;
  cost_usd: number;
  state: StageState;
}

export interface UsageAnalyticsReport {
  window: '7d' | '30d' | 'all';
  generated_at: string;
  totals: UsageAnalyticsTotals;
  by_project: UsageBreakdownRow[];
  by_agent: UsageBreakdownRow[];
  by_model: UsageBreakdownRow[];
  top_retried_stages: RetriedStageRow[];
}

// ---------- Studio Daily Digest ----------

export interface StudioDigest {
  generated_at: string;
  headline: string;
  waiting_on_luke: Array<{
    id: string;
    project_id: string | null;
    project_title: string | null;
    kind: string;
    title: string;
    created_at: string;
    hace_url?: string | null;
  }>;
  running_now: Array<{
    project_id: string;
    project_title: string;
    priority: 0 | 1 | 2;
    stage_id: string;
    stage_title: string;
    owner: string;
    state: StageState;
  }>;
  queued_next: Array<{
    project_id: string;
    project_title: string;
    priority: 0 | 1 | 2;
    stage_id: string;
    stage_title: string;
    owner: string;
  }>;
  shipped_last_24h: Array<{
    project_id: string;
    project_title: string;
    client: string;
    completed_at: string;
  }>;
  rules_due_for_review: Array<{
    id: string;
    scope: 'studio' | 'client';
    client: string;
    title: string;
    review_by: string;
  }>;
  agents: Array<{
    id: string;
    name: string;
    status: AgentStatus;
  }>;
  spend_7d_usd: number;
}

// ---------- Cross-Project Meta-Review Proposals (empty by default, opt-in) ----------

export interface MetaProposal {
  id: string;
  scope: 'studio' | 'client';
  client: string;
  title: string;
  body: string;
  evidence: string[];
  suggested_review_by: string | null;
  state: 'pending' | 'approved' | 'dismissed';
  saved_rule_id: string | null;
  created_at: string;
  updated_at: string;
}

// ---------- Studio Drive (Custom R2 Synced Folder) ----------

export type StudioDriveSyncMode = 'auto' | 'on_demand';

export interface StudioDriveFile {
  rel_path: string;
  sha256: string;
  size: number;
  mime_type: string;
  version: number;
  sync_mode: StudioDriveSyncMode;
  updated_by: string;
  mtime_ms: number;
  deleted_at: string | null;
  updated_at: string;
}

export interface StudioDriveRevision {
  id: number;
  rel_path: string;
  version: number;
  sha256: string;
  size: number;
  action: 'upsert' | 'delete' | 'restore';
  actor: string;
  created_at: string;
}

export interface StudioDrivePeer {
  agent_id: string;
  sync_dir: string;
  last_seq: number;
  file_count: number;
  pending_uploads: number;
  last_sync_at: string | null;
  last_error: string | null;
  updated_at: string;
}

export interface MacQuotaStatus {
  agent_id: string;
  agent_name: string;
  machine_name: string;
  connected: boolean;
  worker_runtime: 'node' | 'python' | null;
  weekly_pct: number | null;
  five_hour_pct: number | null;
  resets_at: string | null;
  status: string | null;
  updated_at: string | null;
  active_stages: number;
  max_concurrent_stages: number;
  disk_free_gb: number | null;
  disk_total_gb: number | null;
  disk_free_pct: number | null;
  ssd_wear_pct: number | null;
  ssd_tbw: number | null;
  claude_account?: string | null;
  codex_account?: string | null;
  gemini_account?: string | null;
}

export interface StudioDriveStatus {
  configured: boolean;
  enabled: boolean;
  account_id: string;
  bucket: string;
  endpoint_url: string;
  root_dir: string;
  max_auto_sync_mb: number;
  latest_seq: number;
  file_count: number;
  deleted_count: number;
  total_bytes: number;
  peers: StudioDrivePeer[];
  recent_revisions: StudioDriveRevision[];
  active_clients_dir?: string;
  using_studio_drive?: boolean;
  dropbox_backup_dir?: string;
}

export interface AgentBackupStatus {
  agent_id: string;
  source_dir: string;
  file_count: number;
  total_bytes: number;
  uploaded_last_run: number;
  includes_private: boolean;
  last_backup_at: string | null;
  last_error: string | null;
  updated_at: string;
}

export interface HubBackupSnapshot {
  id: number;
  r2_key: string;
  size_bytes: number;
  sha256: string;
  created_at: string;
}

export interface StudioBackupsStatus {
  configured: boolean;
  bucket: string;
  agents: AgentBackupStatus[];
  hub_snapshots: HubBackupSnapshot[];
}

// ---------- Recurring Agent Routines ----------

export type RoutineApprovalMode = 'none' | 'digest_followup';

export type RoutineRunKind = 'scheduled' | 'manual' | 'dry_run' | 'catchup' | 'followup';

export type RoutineRunStatus =
  | 'running'
  | 'awaiting_decision'
  | 'completed'
  | 'failed'
  | 'missed'
  | 'skipped';

export interface RoutineDecisionItem {
  number: number;
  title?: string;
  platform?: string;
  author?: string;
  link?: string;
  context?: string;
  suggested_action?: string;
  suggested_text?: string;
}

export interface RoutineDecisionPayload {
  summary: string;
  items: RoutineDecisionItem[];
  markdown?: string;
  notes?: string;
}

export interface RoutineRecord {
  id: string;
  slug: string;
  name: string;
  agent_id: string;
  prompt: string;
  skill_path: string | null;
  timezone: string;
  days_of_week: number[]; // 0=Sun..6=Sat
  times_hhmm: string[]; // ["09:40", "14:40"]
  start_date: string | null; // "YYYY-MM-DD" in timezone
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
  created_at: string;
  updated_at: string;
}

export interface RoutineRunRecord {
  id: string;
  routine_id: string;
  agent_id: string;
  kind: RoutineRunKind;
  scheduled_for: string | null;
  status: RoutineRunStatus;
  summary: string;
  raw_output: string;
  decision_payload: RoutineDecisionPayload | null;
  needs_you_item_id: string | null;
  parent_run_id: string | null;
  started_at: string;
  finished_at: string | null;
  error: string | null;
}
