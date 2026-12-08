export type AgentId = 'orchestrator' | 'adam' | 'bob' | 'cami' | 'zach' | string;

export type AgentStatus = 'online' | 'busy' | 'offline';
export type RunnerMode = 'cli' | 'api' | 'simulated';
export type RiskTier = 0 | 1 | 2;
export type EffortLevel = 'low' | 'medium' | 'high' | 'xhigh';
export type ReviewStatus = 'none' | 'recommended' | 'required' | 'passed' | 'blocked';
export type AppearanceMode = 'auto' | 'light' | 'dark';
export type ReviewPolicy = 'all' | 'normal_and_high' | 'high_only' | 'none';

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
  model: string;
  effort: EffortLevel;
  system_prompt: string;
  machine_name: string;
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
  risk_tier: RiskTier;
  team_overrides: string;
  brief: ProjectBrief | null;
  auto_advance: boolean;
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
  model_hint: string | null;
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

export type TurnStatus = 'running' | 'completed' | 'failed' | 'cancelled';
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

export interface HaceReviewComment {
  text: string;
  author: string;
  pin: { element: string } | { x: number; y: number; width?: number };
  version: string;
}

export interface HaceReviewRecord {
  id: string;
  project_id: string;
  stage_id: string;
  mode: 'real' | 'test';
  round_number: number;
  previous_review_id: string | null;
  status: 'uploading' | 'open' | 'completed' | 'expired' | 'canceled';
  decision: 'approved' | 'changes_requested' | null;
  reviewer_email: string | null;
  identity: string | null;
  summary: string | null;
  comments: HaceReviewComment[];
  links: HaceReviewLink[];
  needs_you_item_id: string | null;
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
  appearance: AppearanceMode;
  review_policy: ReviewPolicy;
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
