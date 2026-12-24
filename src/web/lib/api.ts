import type {
  ActivityEvent,
  AgentRecord,
  AppSettings,
  ChatTurn,
  CliProviderStatus,
  HaceReviewRecord,
  HaceStatusInfo,
  HelperComputerView,
  HelperUsageSummary,
  IntegrationKey,
  MetaProposal,
  NeedsYouItem,
  OutboundWebhook,
  ProjectAttachment,
  ProjectBrief,
  ProjectSchedule,
  ProjectTemplate,
  ProjectWithStages,
  RoutineApprovalMode,
  RoutineRecord,
  RoutineRunRecord,
  ScheduleCadence,
  StageRecord,
  StudioDigest,
  StudioDriveFile,
  StudioDriveStatus,
  StudioBackupsStatus,
  MacQuotaStatus,
  StudioRule,
  UsageAnalyticsReport,
} from '@shared/types';

export interface UiSettings extends AppSettings {
  anthropic_api_key_set: boolean;
  gemini_api_key_set: boolean;
  openai_api_key_set: boolean;
}

export interface BootstrapPayload {
  settings: UiSettings;
  cliProviders: CliProviderStatus[];
  agents: AgentRecord[];
  projects: ProjectWithStages[];
  items: NeedsYouItem[];
  activity: ActivityEvent[];
  chatSummaries: Record<string, { preview: string; updated_at: string }>;
  apiKeys: IntegrationKey[];
  webhooks: OutboundWebhook[];
  haceStatus?: HaceStatusInfo;
  haceReviews?: HaceReviewRecord[];
  rules?: StudioRule[];
  metaProposals?: MetaProposal[];
  templates?: ProjectTemplate[];
  schedules?: ProjectSchedule[];
  simulatedAgents: string[];
  hubHost: string;
  hubPort: number;
  networkAddresses: string[];
}

async function req<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    ...init,
    headers: {
      ...(init?.body instanceof FormData ? {} : { 'content-type': 'application/json' }),
      ...(init?.headers || {}),
    },
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.error || `Request failed (${res.status})`);
  }
  return data as T;
}

export type DeliverableFileKind =
  | 'image'
  | 'svg'
  | 'video'
  | 'pdf'
  | 'markdown'
  | 'html'
  | 'code'
  | 'folder'
  | 'file';

export interface DeliverableFile {
  name: string;
  relPath: string;
  kind: DeliverableFileKind;
  size: number | null;
  mtime: string | null;
  previewUrl: string;
  downloadUrl: string;
}

export interface AgentMessageRecord {
  seq: number;
  msg_id: string;
  from: { agent_id: string; computer_id: string };
  to: { agent_id: string };
  thread_id: string;
  reply_to: string | null;
  body: string;
  created_at: string;
  state: string;
  state_at: string;
  reason: string | null;
}

export interface AgentMessageThread {
  thread_id: string;
  participants: string[];
  message_count: number;
  last_message_at: string;
  first_message_at: string;
  latest_from: string;
  latest_to: string;
  latest_state: string;
  preview: string;
  paused: boolean;
  messages: AgentMessageRecord[];
}

export interface ClientsDirListing {
  relPath: string;
  parentRelPath: string | null;
  entries: DeliverableFile[];
}

export const api = {
  bootstrap: () => req<BootstrapPayload>('/api/bootstrap'),

  listClientNames: () =>
    req<{ root: string; exists: boolean; clients: string[] }>('/api/clients'),

  // Projects
  createProject: (body: {
    title: string;
    direction: string;
    client?: string;
    reviewer_email?: string;
    links?: string[];
    attachments?: ProjectAttachment[];
    assignees?: string[];
    execution_mode?: 'team' | 'single';
    single_agent_id?: string | null;
    risk_tier?: 0 | 1 | 2;
    team_overrides?: string;
    auto_advance?: boolean;
    autonomy_mode?: 'checkpoints' | 'brief_and_final';
  }) => req<{ project: ProjectWithStages }>('/api/projects', { method: 'POST', body: JSON.stringify(body) }),

  getProject: (id: string) =>
    req<{ project: ProjectWithStages; activity: ActivityEvent[] }>(`/api/projects/${id}`),

  updateProject: (id: string, body: Partial<ProjectWithStages>) =>
    req<{ project: ProjectWithStages }>(`/api/projects/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(body),
    }),

  deleteProject: (id: string) =>
    req<{ deleted: boolean }>(`/api/projects/${id}`, { method: 'DELETE' }),

  copyProject: (id: string) =>
    req<{ project: ProjectWithStages }>(`/api/projects/${id}/copy`, { method: 'POST' }),

  replanProject: (id: string, feedback?: string) =>
    req<{
      project: ProjectWithStages;
      previousBrief: ProjectBrief | null;
      previousStages: StageRecord[];
    }>(`/api/projects/${id}/replan`, {
      method: 'POST',
      body: JSON.stringify({ feedback }),
    }),

  restoreBrief: (id: string, body: { brief: ProjectBrief | null; stages: StageRecord[] }) =>
    req<{ project: ProjectWithStages }>(`/api/projects/${id}/restore-brief`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),

  startProject: (id: string) =>
    req<{ project: ProjectWithStages }>(`/api/projects/${id}/start`, { method: 'POST' }),

  pauseProject: (id: string) =>
    req<{ project: ProjectWithStages }>(`/api/projects/${id}/pause`, { method: 'POST' }),

  addStage: (
    projectId: string,
    body: {
      title: string;
      description: string;
      owner: string;
      deliverables?: string[];
      requires_approval?: boolean;
    }
  ) =>
    req<{ stage: StageRecord; project: ProjectWithStages }>(`/api/projects/${projectId}/stages`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),

  updateStage: (projectId: string, stageId: string, body: Partial<StageRecord>) =>
    req<{ stage: StageRecord; project: ProjectWithStages }>(
      `/api/projects/${projectId}/stages/${stageId}`,
      { method: 'PATCH', body: JSON.stringify(body) }
    ),

  deleteStage: (projectId: string, stageId: string) =>
    req<{ project: ProjectWithStages }>(`/api/projects/${projectId}/stages/${stageId}`, {
      method: 'DELETE',
    }),

  runStage: (projectId: string, stageId: string, feedback?: string) =>
    req<{ stage: StageRecord; project: ProjectWithStages }>(
      `/api/projects/${projectId}/stages/${stageId}/run`,
      { method: 'POST', body: JSON.stringify({ feedback }) }
    ),

  stopStage: (projectId: string, stageId: string) =>
    req<{ project: ProjectWithStages }>(
      `/api/projects/${projectId}/stages/${stageId}/stop`,
      { method: 'POST' }
    ),

  moveStageAgent: (projectId: string, stageId: string, owner: string) =>
    req<{ project: ProjectWithStages; previousOwner: string }>(
      `/api/projects/${projectId}/stages/${stageId}/move-agent`,
      { method: 'POST', body: JSON.stringify({ owner }) }
    ),

  approveStage: (projectId: string, stageId: string) =>
    req<{ project: ProjectWithStages }>(`/api/projects/${projectId}/stages/${stageId}/approve`, {
      method: 'POST',
    }),

  skipStage: (projectId: string, stageId: string) =>
    req<{ project: ProjectWithStages }>(`/api/projects/${projectId}/stages/${stageId}/skip`, {
      method: 'POST',
    }),

  reviewStage: (projectId: string, stageId: string) =>
    req<{ project: ProjectWithStages }>(`/api/projects/${projectId}/stages/${stageId}/review`, {
      method: 'POST',
    }),

  handoffStage: (projectId: string, stageId: string, note?: string) =>
    req<{ stage: StageRecord; project: ProjectWithStages }>(
      `/api/projects/${projectId}/stages/${stageId}/handoff`,
      { method: 'POST', body: JSON.stringify({ note }) }
    ),

  getProjectFiles: (projectId: string) =>
    req<{ files: DeliverableFile[] }>(`/api/projects/${projectId}/files`),
  openProjectFolder: (projectId: string) =>
    req<{ ok: boolean; path?: string }>(`/api/projects/${projectId}/open-folder`, {
      method: 'POST',
    }),

  getStageFiles: (projectId: string, stageId: string) =>
    req<{ files: DeliverableFile[] }>(`/api/projects/${projectId}/stages/${stageId}/files`),

  // Hace hosted reviews
  pingHace: (mode: 'real' | 'test' = 'real') =>
    req<{ ok: boolean; project?: string; error?: string }>('/api/hace/ping', {
      method: 'POST',
      body: JSON.stringify({ mode }),
    }),

  sendStageToHace: (
    projectId: string,
    stageId: string,
    body?: { reviewers?: string | string[]; mode?: 'real' | 'test' }
  ) =>
    req<{ review: HaceReviewRecord; project: ProjectWithStages }>(
      `/api/projects/${projectId}/stages/${stageId}/hace-review`,
      { method: 'POST', body: JSON.stringify(body || {}) }
    ),

  pollHaceReview: (reviewId: string) =>
    req<{ review: HaceReviewRecord; changed: boolean; project: ProjectWithStages | null }>(
      `/api/hace/reviews/${reviewId}/poll`,
      { method: 'POST' }
    ),

  cancelHaceReview: (reviewId: string, reason?: string) =>
    req<{ review: HaceReviewRecord; project: ProjectWithStages | null }>(
      `/api/hace/reviews/${reviewId}/cancel`,
      { method: 'POST', body: JSON.stringify(reason ? { reason } : {}) }
    ),

  listClientsDir: (relPath: string) =>
    req<ClientsDirListing>(`/api/clients-dir?path=${encodeURIComponent(relPath)}`),

  // Needs you
  answerItem: (
    itemId: string,
    body: {
      option_id: string;
      text?: string;
      save_rule?: {
        scope?: 'studio' | 'client';
        client?: string;
        title?: string;
        body?: string;
        review_by?: string | null;
      };
    }
  ) =>
    req<{ ok: true; item: NeedsYouItem; project: ProjectWithStages | null }>(
      `/api/items/${itemId}/answer`,
      { method: 'POST', body: JSON.stringify(body) }
    ),

  // Priority & Client-facing Hace
  setProjectPriority: (projectId: string, priority: 0 | 1 | 2) =>
    req<{ project: ProjectWithStages }>(`/api/projects/${projectId}/priority`, {
      method: 'POST',
      body: JSON.stringify({ priority }),
    }),

  sendStageToClientHace: (projectId: string, stageId: string, email: string) =>
    req<{ review: HaceReviewRecord; project: ProjectWithStages | null }>(
      `/api/projects/${projectId}/stages/${stageId}/hace-client-review`,
      { method: 'POST', body: JSON.stringify({ email }) }
    ),

  // Studio Rules & Client Facts
  listRules: () => req<{ rules: StudioRule[] }>('/api/rules'),

  // Studio Drive (Custom R2 Synced Folder)
  getDriveStatus: () => req<{ drive: StudioDriveStatus }>('/api/drive/status'),

  testDriveConnection: (body?: {
    account_id?: string;
    bucket?: string;
    access_key_id?: string;
    secret_access_key?: string;
    endpoint_url?: string;
  }) =>
    req<{ ok: boolean; status: number; error?: string }>('/api/drive/test', {
      method: 'POST',
      body: JSON.stringify(body || {}),
    }),

  saveDriveConfig: (body: {
    enabled?: boolean;
    account_id?: string;
    bucket?: string;
    access_key_id?: string;
    secret_access_key?: string;
    endpoint_url?: string;
    root_dir?: string;
    max_auto_sync_mb?: number;
  }) =>
    req<{ drive: StudioDriveStatus; connection: { ok: boolean; status: number; error?: string } }>(
      '/api/drive/config',
      { method: 'POST', body: JSON.stringify(body) }
    ),

  toggleDrive: (enabled: boolean) =>
    req<{ drive: StudioDriveStatus }>('/api/drive/toggle', {
      method: 'POST',
      body: JSON.stringify({ enabled }),
    }),

  listDriveFiles: (opts?: { prefix?: string; includeDeleted?: boolean; limit?: number }) => {
    const q = new URLSearchParams();
    if (opts?.prefix) q.set('prefix', opts.prefix);
    if (opts?.includeDeleted) q.set('include_deleted', '1');
    if (opts?.limit) q.set('limit', String(opts.limit));
    return req<{ files: StudioDriveFile[] }>(`/api/drive/files${q.toString() ? `?${q}` : ''}`);
  },

  createDriveShareLink: (rel_path: string, expires_hours = 168) =>
    req<{ ok: true; url: string; file: StudioDriveFile; expires_at: string }>(
      '/api/drive/files/share-link',
      { method: 'POST', body: JSON.stringify({ rel_path, expires_hours }) }
    ),

  restoreDriveFile: (rel_path: string) =>
    req<{ ok: true; file: StudioDriveFile; seq: number }>('/api/drive/files/restore', {
      method: 'POST',
      body: JSON.stringify({ rel_path }),
    }),

  seedDriveFromDropbox: (prefix?: string) =>
    req<{
      result: {
        ok: boolean;
        uploaded: number;
        skippedExisting: number;
        skippedExcluded: number;
        failed: number;
        errors: string[];
      };
      drive: StudioDriveStatus;
    }>('/api/drive/seed-from-dropbox', {
      method: 'POST',
      body: JSON.stringify(prefix ? { prefix } : {}),
    }),

  switchDriveRoot: (target: 'studio_drive' | 'dropbox') =>
    req<{
      switched_to: 'studio_drive' | 'dropbox';
      active_clients_dir: string;
      sync_result?: { uploaded: number; skippedExisting: number; skippedExcluded: number; errors: string[] } | null;
      drive: StudioDriveStatus;
    }>('/api/drive/switch-root', {
      method: 'POST',
      body: JSON.stringify({ target }),
    }),

  getBackupsStatus: () => req<{ backups: StudioBackupsStatus }>('/api/backups/status'),

  runHubBackup: () =>
    req<{ ok: boolean; backups: StudioBackupsStatus }>('/api/backups/run-hub', {
      method: 'POST',
    }),

  triggerAgentBackups: () =>
    req<{ ok: boolean; triggered: boolean }>('/api/backups/trigger-agents', {
      method: 'POST',
    }),

  getLatestHubBackupDownload: () =>
    req<{ ok: boolean; downloadUrl: string; snapshot: { r2_key: string; size_bytes: number; created_at: string } }>(
      '/api/backups/hub-download'
    ),

  createRule: (body: {
    scope: 'studio' | 'client';
    client?: string;
    title: string;
    body: string;
    review_by?: string | null;
  }) =>
    req<{ rule: StudioRule }>('/api/rules', {
      method: 'POST',
      body: JSON.stringify(body),
    }),

  updateRule: (id: string, body: Partial<StudioRule>) =>
    req<{ rule: StudioRule }>(`/api/rules/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(body),
    }),

  deleteRule: (id: string) => req<{ ok: boolean }>(`/api/rules/${id}`, { method: 'DELETE' }),

  // Templates & Recurring Schedules
  listTemplates: () => req<{ templates: ProjectTemplate[] }>('/api/templates'),

  saveProjectAsTemplate: (
    projectId: string,
    body?: { name?: string; description?: string; client?: string }
  ) =>
    req<{ template: ProjectTemplate }>(`/api/projects/${projectId}/save-template`, {
      method: 'POST',
      body: JSON.stringify(body || {}),
    }),

  deleteTemplate: (id: string) =>
    req<{ ok: boolean }>(`/api/templates/${id}`, { method: 'DELETE' }),

  launchTemplate: (
    id: string,
    body?: {
      title?: string;
      client?: string;
      direction?: string;
      priority?: 0 | 1 | 2;
      auto_start?: boolean;
    }
  ) =>
    req<{ project: ProjectWithStages }>(`/api/templates/${id}/launch`, {
      method: 'POST',
      body: JSON.stringify(body || {}),
    }),

  listSchedules: () => req<{ schedules: ProjectSchedule[] }>('/api/schedules'),

  createSchedule: (body: {
    name: string;
    template_id: string;
    client?: string;
    cadence: ScheduleCadence;
    day_of_week?: number | null;
    day_of_month?: number | null;
    time_hhmm: string;
    auto_start: boolean;
  }) =>
    req<{ schedule: ProjectSchedule }>('/api/schedules', {
      method: 'POST',
      body: JSON.stringify(body),
    }),

  updateSchedule: (id: string, body: Partial<ProjectSchedule>) =>
    req<{ schedule: ProjectSchedule }>(`/api/schedules/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(body),
    }),

  deleteSchedule: (id: string) =>
    req<{ ok: boolean }>(`/api/schedules/${id}`, { method: 'DELETE' }),

  // Recurring Agent Routines
  listAgents: () => req<{ agents: AgentRecord[] }>('/api/agents'),

  listRoutines: () =>
    req<{ routines: RoutineRecord[]; recent_runs: RoutineRunRecord[] }>('/api/routines'),

  createRoutine: (body: {
    slug?: string;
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
    enabled?: boolean;
  }) =>
    req<{ routine: RoutineRecord }>('/api/routines', {
      method: 'POST',
      body: JSON.stringify(body),
    }),

  updateRoutine: (id: string, body: Partial<RoutineRecord>) =>
    req<{ routine: RoutineRecord }>(`/api/routines/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(body),
    }),

  deleteRoutine: (id: string) =>
    req<{ ok: boolean }>(`/api/routines/${id}`, { method: 'DELETE' }),

  listRoutineRuns: (id: string, limit = 40) =>
    req<{ runs: RoutineRunRecord[] }>(`/api/routines/${id}/runs?limit=${limit}`),

  runRoutineNow: (id: string, body?: { dry_run?: boolean }) =>
    req<{ run: RoutineRunRecord }>(`/api/routines/${id}/run`, {
      method: 'POST',
      body: JSON.stringify(body || {}),
    }),

  // Usage Analytics & Studio Digest
  getUsageAnalytics: (window: '7d' | '30d' | 'all' = '30d') =>
    req<{ analytics: UsageAnalyticsReport; helper_usage: HelperUsageSummary; mac_quotas?: MacQuotaStatus[] }>(
      `/api/analytics/usage?window=${window}`
    ),

  getStudioDigest: () => req<{ digest: StudioDigest }>('/api/digest'),

  // Cross-Project Meta-Review Proposals
  runMetaReview: (lookbackDays = 14) =>
    req<{ proposals: MetaProposal[]; scannedProjects: number; skippedReason?: string }>(
      '/api/meta-review/run',
      { method: 'POST', body: JSON.stringify({ lookback_days: lookbackDays }) }
    ),

  approveMetaProposal: (
    id: string,
    body?: { scope?: 'studio' | 'client'; client?: string; title?: string; body?: string; review_by?: string | null }
  ) =>
    req<{ proposal: MetaProposal; rule: StudioRule }>(`/api/meta-proposals/${id}/approve`, {
      method: 'POST',
      body: JSON.stringify(body || {}),
    }),

  dismissMetaProposal: (id: string) =>
    req<{ proposal: MetaProposal }>(`/api/meta-proposals/${id}/dismiss`, {
      method: 'POST',
    }),

  withdrawItem: (itemId: string) =>
    req<{ item: NeedsYouItem }>(`/api/items/${itemId}/withdraw`, { method: 'POST' }),

  // Agents
  createAgent: (body: {
    name: string;
    title: string;
    specialty: string;
    run_on_hub: boolean;
    auto_assign?: boolean;
    provider: AgentRecord['provider'];
    model: string;
    effort: AgentRecord['effort'];
  }) =>
    req<{ agent: AgentRecord }>('/api/agents', {
      method: 'POST',
      body: JSON.stringify(body),
    }),

  updateAgent: (id: string, body: Partial<AgentRecord>) =>
    req<{ agent: AgentRecord }>(`/api/agents/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(body),
    }),

  deleteAgent: (id: string) =>
    req<{ deleted: boolean; reassignedStages: number; affectedProjectIds: string[] }>(
      `/api/agents/${id}`,
      { method: 'DELETE' }
    ),

  pauseAll: () => req<{ ok: boolean }>('/api/agents/pause-all', { method: 'POST' }),

  createAgentConnectCode: (id: string) =>
    req<{ code: string; expires_at: string }>(`/api/agents/${id}/connect-code`, { method: 'POST' }),

  disconnectAgent: (id: string) =>
    req<{ agents: AgentRecord[] }>(`/api/agents/${id}/disconnect`, { method: 'POST' }),

  setSimulateAgent: (id: string, enabled: boolean) =>
    req<{ agents: AgentRecord[]; simulatedAgents: string[] }>(`/api/agents/${id}/simulate`, {
      method: 'POST',
      body: JSON.stringify({ enabled }),
    }),

  setSimulateAll: (enabled: boolean) =>
    req<{ agents: AgentRecord[]; simulatedAgents: string[] }>('/api/agents/simulate-all', {
      method: 'POST',
      body: JSON.stringify({ enabled }),
    }),

  // Agent-to-agent messages (HelperHub)
  listAgentMessages: (params?: { agent?: string; q?: string; limit?: number }) => {
    const qs = new URLSearchParams();
    if (params?.agent) qs.set('agent', params.agent);
    if (params?.q) qs.set('q', params.q);
    if (params?.limit) qs.set('limit', String(params.limit));
    const suffix = qs.toString() ? `?${qs.toString()}` : '';
    return req<{ threads: AgentMessageThread[]; total_messages: number }>(`/api/agent-messages${suffix}`);
  },

  // Chat
  listChatTurns: (agentId: string) =>
    req<{ turns: ChatTurn[] }>(`/api/chat/${agentId}/turns`),

  sendChatTurn: (
    agentId: string,
    body: { prompt: string; project_id?: string | null; files?: ProjectAttachment[] }
  ) =>
    req<{ turn: ChatTurn }>(`/api/chat/${agentId}/turns`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),

  cancelChatTurn: (turnId: string) =>
    req<{ turn: ChatTurn }>(`/api/chat/turns/${turnId}/cancel`, { method: 'POST' }),

  uploadFile: async (file: File): Promise<ProjectAttachment> => {
    const fd = new FormData();
    fd.append('file', file);
    return req<ProjectAttachment>('/api/uploads', { method: 'POST', body: fd });
  },

  // Yueh, Keys, Webhooks, Settings
  createPairingCode: (label = 'Yueh') =>
    req<{ code: string; expires_at: string }>('/api/yueh/pairing-code', {
      method: 'POST',
      body: JSON.stringify({ label }),
    }),

  createApiKey: (name: string, provider: IntegrationKey['provider']) =>
    req<{ raw_token: string; key: IntegrationKey }>('/api/keys', {
      method: 'POST',
      body: JSON.stringify({ name, provider }),
    }),

  revokeApiKey: (id: string) =>
    req<{ deleted: boolean }>(`/api/keys/${id}`, { method: 'DELETE' }),

  createWebhook: (body: { name: string; url: string; secret?: string; events?: string[] }) =>
    req<{ webhook: OutboundWebhook }>('/api/webhooks', {
      method: 'POST',
      body: JSON.stringify(body),
    }),

  deleteWebhook: (id: string) =>
    req<{ deleted: boolean }>(`/api/webhooks/${id}`, { method: 'DELETE' }),

  testWebhook: (id: string) =>
    req<{ webhooks: OutboundWebhook[] }>(`/api/webhooks/${id}/test`, { method: 'POST' }),

  updateSettings: (body: Partial<AppSettings>) =>
    req<{ settings: UiSettings; cliProviders?: CliProviderStatus[] }>('/api/settings', {
      method: 'PATCH',
      body: JSON.stringify(body),
    }),

  checkCliProviders: () =>
    req<{ cliProviders: CliProviderStatus[] }>('/api/providers/check', { method: 'POST' }),

  testCliProvider: (id: 'anthropic' | 'gemini' | 'openai') =>
    req<{ ok: boolean; provider: CliProviderStatus; reply?: string; error?: string }>(
      `/api/providers/${id}/test`,
      { method: 'POST' }
    ),

  // Agent Computer Helpers (HelperHub)
  getComputers: () =>
    req<{
      computers: HelperComputerView[];
      usage_summary: HelperUsageSummary | null;
      status: {
        ready: boolean;
        ws_url: string;
        authority_keys_count: number;
        computer_count: number;
        online_count: number;
      };
    }>('/api/computers'),

  getComputer: (id: string) =>
    req<{ computer: HelperComputerView & { audit: Array<Record<string, unknown>> } }>(
      `/api/computers/${id}`
    ),

  createComputerEnrollmentCode: () =>
    req<{ code: string; expires_at: string; ws_url: string }>(
      '/api/computers/enrollment-codes',
      { method: 'POST' }
    ),

  approveComputer: (id: string, fingerprint: string) =>
    req<Record<string, unknown>>(`/api/computers/${id}/approve`, {
      method: 'POST',
      body: JSON.stringify({ fingerprint }),
    }),

  approveComputerAgent: (id: string, agentId: string, fingerprint: string) =>
    req<Record<string, unknown>>(`/api/computers/${id}/agents/approve`, {
      method: 'POST',
      body: JSON.stringify({ agent_id: agentId, fingerprint }),
    }),

  turnOffComputerSwitches: (id: string, switches: string[]) =>
    req<{ switches: string[]; delivered: boolean }>(`/api/computers/${id}/switches/off`, {
      method: 'POST',
      body: JSON.stringify({ switches }),
    }),

  // Cloud Relay Gateway (Amply OS / Apollo OS / Native OS)
  getGatewayStatus: () =>
    req<{
      gateway: {
        configured: boolean;
        enabled: boolean;
        gateway_url: string;
        poll_interval_ms: number;
        last_poll_at: string | null;
        last_poll_error: string | null;
        claimed_count: number;
      };
      agencies: Array<{
        id: string;
        name: string;
        api_key_prefix: string;
        webhook_url: string | null;
        active: number | boolean;
        created_at: string;
        updated_at: string;
      }>;
      requests: Array<{
        id: string;
        agency_id: string;
        external_ref: string | null;
        kind: string;
        task_type: string;
        title: string;
        client: string;
        status: string;
        relay_project_id: string | null;
        progress_text: string | null;
        hace_links: Array<{ label?: string; url: string; round?: number }>;
        deliverables: Array<{ label: string; url?: string; rel_path?: string }>;
        created_at: string;
        updated_at: string;
      }>;
      remote_error?: string | null;
    }>('/api/gateway/status'),

  upsertGatewayAgency: (body: {
    id: string;
    name: string;
    webhook_url?: string | null;
    rotate_key?: boolean;
    rotate_webhook_secret?: boolean;
    active?: boolean;
  }) =>
    req<{
      ok: boolean;
      created?: boolean;
      agency?: { id: string; name: string; api_key_prefix: string; webhook_url: string | null; active: boolean };
      api_key?: string;
      webhook_secret?: string;
      error?: string;
    }>('/api/gateway/agencies', {
      method: 'POST',
      body: JSON.stringify(body),
    }),

  pollGatewayNow: () =>
    req<{ polled: boolean; claimed: number; events: number; error?: string }>('/api/gateway/poll', {
      method: 'POST',
    }),
};
