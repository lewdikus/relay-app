import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  expireRoutineDecisionCards,
  handleRoutineNeedsYouAnswer,
  initRoutineRunner,
  sweepDueRoutines,
} from './routines.js';
import {
  appendChatTurnEvent,
  appendStageLog,
  attachHaceReviewToItem,
  computeNextScheduleRun,
  createChatTurn,
  createMetaProposal,
  createNeedsYouItem,
  createProjectRecord,
  createStudioRule,
  findChatTurnByIdempotencyKey,
  findProjectByIdempotencyKey,
  getAgent,
  getChatTurn,
  getMetaProposal,
  getMetaValue,
  getNeedsYouItem,
  getProject,
  getProjectTemplate,
  getProjectWithStages,
  getSettings,
  getStage,
  insertStageAfter,
  listActiveHaceReviews,
  listActiveRulesForProject,
  listAgents,
  listAllHaceReviews,
  listAnsweredDecisionsForProject,
  listConversationHistory,
  listHaceReviewsForStage,
  listMetaProposals,
  listNeedsYouItems,
  listProjectSchedules,
  listProjects,
  listStages,
  listStudioRules,
  listWaitingItemsForStage,
  logActivity,
  makeId,
  nowIso,
  recordAnswerWithNonce,
  recordUploadedFile,
  replaceProjectStages,
  setMetaValue,
  UPLOADS_DIR,
  updateChatTurn,
  updateHaceReview,
  updateMetaProposal,
  updateNeedsYouBody,
  updateProject,
  updateProjectSchedule,
  updateStage,
  withdrawItem,
  withdrawWaitingItemsForProject,
  withdrawWaitingItemsForStage,
} from '../db/index.js';
import type {
  AgentRecord,
  ChatTurn,
  ItemOption,
  ItemOptionInput,
  MetaProposal,
  NeedsYouItem,
  ProjectAttachment,
  ProjectBrief,
  ProjectRecord,
  ProjectWithStages,
  RetriedStageRow,
  StageArtifact,
  StageRecord,
  StageUsageMetrics,
  StudioDigest,
  UsageAnalyticsReport,
  UsageBreakdownRow,
  YuehStageSummary,
} from '../../shared/types.js';
import {
  generateCompletion,
  pickIndependentReviewerProvider,
  resolveModelForRole,
} from './ai.js';
import { eventBus } from './event-bus.js';
import { dispatchWebhookEvent } from './webhooks.js';
import { workerHub, type WorkerUploadedFile } from './worker-hub.js';
import { helperHubService } from './helper-hub-service.js';
import {
  ensureClientAndProjectWorkspace,
  extractClientFolderFromProjectPath,
  resolveClientsRoot,
} from './clients-sync.js';
import {
  mirrorRelayRulesToSkillsRepo,
  writeProjectCloseoutToRecord,
} from './github-sync.js';
import { formatExportCheckSummary, verifyStageVideoExports } from './export-qa.js';
import { isRelayUsingStudioDrive, listDeliveryLinksForProject } from './studio-drive.js';
import {
  extractGatewayRequestId,
  pollCloudGatewayOnce,
  publishGatewayProjectUpdate,
  resolveGatewayAgencyFolderName,
  startCloudGatewayPoller,
  type GatewayRequestRecord,
  type GatewayStageSnapshot,
} from './cloud-gateway.js';
import {
  ensureDownloadedIfNeeded,
  extractStageArtifactsFromSummary,
  getMimeType,
  resolveSafeClientsPath,
  resolveStageDeliverables,
} from './dropbox-preview.js';
import {
  cancelHaceReview,
  fetchHaceReviewStatus,
  formatHaceChangesFeedback,
  HaceBuildCheckError,
  hasVisualHaceDeliverables,
  isHaceConfigured,
  openHaceReviewForStage,
  stageHasOwnOutputFiles,
  type HaceMode,
} from './hace.js';
import type { HaceReviewRecord } from '../../shared/types.js';

export function pickStageRoute(params: {
  role: string;
  riskTier: 0 | 1 | 2;
  title: string;
  agent: AgentRecord | null;
  teamOverrides?: string;
  weeklyQuotaPct?: number | null;
}): {
  provider: 'anthropic' | 'gemini' | 'openai';
  model: string;
  effort: StageRecord['effort'];
} {
  const role = (params.role || '').toLowerCase();
  const title = (params.title || '').toLowerCase();
  const overrides = (params.teamOverrides || '').toLowerCase();
  const tier = params.riskTier;

  // 1. Project-level creative model overrides (New Project picker or Team Overrides)
  const wantsCreativeAstra =
    /\b(creative:astra|use\s+astra(?:\s*6\.3)?|astra\s*6\.3\s+for\s+(?:creative|taste|direction))\b/.test(overrides);
  const wantsAllAstra = /\ball:astra\b/.test(overrides);
  const wantsCreativeFable =
    /\b(creative:fable|use\s+fable|fable\s+for\s+direction|flagship\s+fable)\b/.test(overrides);
  const wantsCreativeOpus = /\bcreative:opus\b/.test(overrides);
  const wantsCreativeGemini =
    /\b(creative:gemini|use\s+gemini\s+neon)\b/.test(overrides);
  const isNativeVideoOrVisualQa =
    /(animatic|blind\s+story|video\s+qa|visual\s+qa|motion\s+graphics|character\s+animation|watch\s+the\s+video|render\s+the\s+reel)/.test(
      title
    );
  const isInitialCreativeOrIdeation =
    !isNativeVideoOrVisualQa &&
    /(ideation|creative\s+direction|brand\s+identity|visual\s+direction|mood\s*board|concept\s+round|direction\s+ideation|styleframe|brand\s+look|storyboard\s+direction)/.test(
      title
    );
  const isStrategyOrTaste =
    !isNativeVideoOrVisualQa &&
    (role === 'architect' ||
      isInitialCreativeOrIdeation ||
      /(design\s+system|architecture|positioning|strategy)/.test(title));
  const isCreativeStage =
    isStrategyOrTaste ||
    role === 'multimodal' ||
    /(creative|storyboard|animatic|motion|design|brand|visual|grade|stinger|video|styleframe|mood\s*board|concept|layout|illustration|artwork)/.test(
      title
    );
  const isCopyOrRoutine =
    role === 'writing_for_people' ||
    /(copy|wording|setup\s+guide|docs|documentation|readme|messaging|retrospective|skill\b|microcopy)/.test(
      title
    );
  const isSingleShotMechanical =
    tier === 0 && (role === 'mechanical' || /(rename|format|cleanup|tidy|check\s+links|smoke\s+check)/.test(title));
  const isWebOrMultimodal =
    isNativeVideoOrVisualQa ||
    role === 'multimodal' ||
    role === 'builder_broad_context' ||
    role === 'test_qa' ||
    /(website|landing\s+page|frontend|ui\b|qa\b|accessibility|integration\s+test|smoke\s+test)/.test(title);

  // Studio 6-lane delineation:
  // - Claude Fable (fable): Default for initial creative ideation, creative direction, mood boards, and early concept rounds
  // - Claude Opus (opus): Strategy, architecture, design systems & non-ideation taste work
  // - Claude Sonnet (sonnet): Tier 1 client copy, docs, specs, retrospectives, routine writing
  // - Claude Haiku (haiku): Short single-shot Tier 0 mechanical tasks (never long loops)
  // - Gemini via agy (gemini-4-neon-* / gemini-4-carbon-*): Native video+audio watching, visual QA, web/UI builds, broad-context dev
  // - Codex / OpenAI (gpt-6.3-astra / default): Hard backend/systems builds, render pipelines, deploys, security, unit tests, or opt-in Astra 6.3 creative runs
  let preferred: { provider: 'anthropic' | 'gemini' | 'openai'; model: string; effort: StageRecord['effort'] };
  if (wantsAllAstra && !isSingleShotMechanical) {
    preferred = { provider: 'openai', model: 'gpt-6.3-astra', effort: 'high' };
  } else if (isCreativeStage && wantsCreativeAstra) {
    preferred = { provider: 'openai', model: 'gpt-6.3-astra', effort: 'high' };
  } else if (isCreativeStage && wantsCreativeFable) {
    preferred = { provider: 'anthropic', model: 'fable', effort: 'high' };
  } else if (isCreativeStage && wantsCreativeOpus) {
    preferred = { provider: 'anthropic', model: 'opus', effort: 'high' };
  } else if (isCreativeStage && wantsCreativeGemini) {
    preferred = { provider: 'gemini', model: 'gemini-4-neon-medium', effort: 'high' };
  } else if (isInitialCreativeOrIdeation) {
    preferred = { provider: 'anthropic', model: 'fable', effort: 'high' };
  } else if (isStrategyOrTaste) {
    preferred = { provider: 'anthropic', model: 'opus', effort: 'high' };
  } else if (isSingleShotMechanical) {
    preferred = { provider: 'gemini', model: 'gemini-4-carbon-low', effort: 'low' };
  } else if (isCopyOrRoutine) {
    preferred = { provider: 'anthropic', model: 'sonnet', effort: tier === 0 ? 'low' : 'medium' };
  } else if (isWebOrMultimodal) {
    preferred = {
      provider: 'gemini',
      model: tier === 0 ? 'gemini-4-carbon-low' : 'gemini-4-neon-medium',
      effort: tier === 0 ? 'low' : 'medium',
    };
  } else {
    preferred = {
      provider: 'openai',
      model: 'default',
      effort: tier === 2 ? 'high' : 'medium',
    };
  }

  // Quota guard: if this Mac's Anthropic weekly plan is >= 90%, step down Fable -> Opus -> Sonnet
  if (
    preferred.provider === 'anthropic' &&
    typeof params.weeklyQuotaPct === 'number' &&
    params.weeklyQuotaPct >= 90
  ) {
    if (preferred.model === 'fable') preferred = { ...preferred, model: 'opus', effort: 'medium' };
    else if (preferred.model === 'opus' && tier < 2) preferred = { ...preferred, model: 'sonnet', effort: 'medium' };
  }

  // Respect explicit project Team Overrides
  if (overrides.includes('no codex') && preferred.provider === 'openai') {
    preferred = { provider: 'anthropic', model: tier === 2 ? 'opus' : 'sonnet', effort: preferred.effort };
  }
  if (overrides.includes('no gemini') && preferred.provider === 'gemini') {
    preferred = { provider: 'anthropic', model: tier === 0 ? 'haiku' : 'sonnet', effort: preferred.effort };
  }
  if (overrides.includes('all building on gemini') && !isStrategyOrTaste && !isCopyOrRoutine) {
    preferred = { provider: 'gemini', model: 'gemini-4-neon-medium', effort: preferred.effort };
  }

  // Intersect with CLIs actually installed on the agent's Mac (when reported)
  const installed = params.agent?.installed_providers || [];
  if (installed.length > 0 && !installed.includes(preferred.provider)) {
    const fallbackProvider =
      (params.agent?.provider === 'anthropic' ||
        params.agent?.provider === 'gemini' ||
        params.agent?.provider === 'openai') &&
      installed.includes(params.agent.provider)
        ? params.agent.provider
        : installed[0];

    if (fallbackProvider === 'anthropic') {
      return {
        provider: 'anthropic',
        model: isStrategyOrTaste ? 'opus' : isSingleShotMechanical ? 'haiku' : 'sonnet',
        effort: preferred.effort,
      };
    }
    if (fallbackProvider === 'gemini') {
      return {
        provider: 'gemini',
        model: tier === 0 ? 'gemini-4-carbon-low' : 'gemini-4-neon-medium',
        effort: preferred.effort,
      };
    }
    return {
      provider: 'openai',
      model: 'default',
      effort: preferred.effort,
    };
  }

  return preferred;
}

function stagesToYuehSummary(stages: StageRecord[]): YuehStageSummary[] {
  return stages.map((s) => ({
    id: s.id,
    title: s.title,
    owner: s.owner,
    state: s.state,
  }));
}

function hoursFromNowIso(hours: number): string {
  return new Date(Date.now() + hours * 60 * 60 * 1000).toISOString();
}

export async function intakeProject(input: {
  title: string;
  direction: string;
  client?: string;
  client_parent_folder?: string | null;
  reviewer_email?: string;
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
  skip_planning?: boolean;
  async_planning?: boolean;
  skip_brief_approval?: boolean;
}): Promise<{ project: ProjectWithStages; deduplicated: boolean }> {
  if (input.idempotency_key) {
    const existing = findProjectByIdempotencyKey(input.idempotency_key);
    if (existing) {
      return { project: existing, deduplicated: true };
    }
  }

  const settings = getSettings();
  const normalizedAssignees = normalizeAssignees(input.assignees);
  let project = createProjectRecord({
    ...input,
    assignees: normalizedAssignees,
    auto_advance: input.auto_advance ?? settings.auto_advance_default,
  });

  // Auto-scaffold new client folder from _Client-Template + project/ongoing folder + copy attachments into Dropbox Context/
  if (project.client?.trim()) {
    const ws = ensureClientAndProjectWorkspace({
      client: project.client,
      parentFolder: input.client_parent_folder,
      projectTitle: project.title,
      projectId: project.id,
      initiativeType: project.initiative_type === 'ongoing' ? 'ongoing' : 'project',
      attachments: project.attachments,
      direction: project.direction,
    });
    const stagedBlock =
      ws.stagedLocalReferences.length > 0
        ? `\n\nSynced reference files in Studio Drive (available on every agent Mac):\n${ws.stagedLocalReferences
            .map((p) => `- ~/Studio/${p}`)
            .join('\n')}`
        : '';
    if (ws.folderPath || ws.clientName !== project.client || stagedBlock) {
      project =
        updateProject(project.id, {
          client: ws.clientName,
          ...(ws.folderPath ? { folder_path: ws.folderPath } : {}),
          ...(stagedBlock ? { direction: `${project.direction}${stagedBlock}` } : {}),
        }) || project;
    }
  }

  logActivity(
    input.source || 'web',
    'project.created',
    `Started ${project.title}.`,
    project.id
  );
  eventBus.publish({ type: 'project.updated', projectId: project.id });
  void dispatchWebhookEvent('project.created', { project }, project.callback_url);

  if (!input.skip_planning) {
    if (input.async_planning) {
      updateProject(project.id, { state: 'planning' });
      eventBus.publish({ type: 'project.updated', projectId: project.id });
      setImmediate(() => {
        void planProject(project.id, undefined, {
          skipBriefApproval: Boolean(input.skip_brief_approval),
        }).catch((err) => {
          const msg = (err as Error)?.message || String(err);
          console.error(`[orchestrator] async planProject failed for ${project.id}:`, err);
          logActivity(
            'orchestrator',
            'project.plan_failed',
            `Planning failed: ${msg}`,
            project.id
          );
          updateProject(project.id, { state: 'failed' });
          eventBus.publish({ type: 'project.updated', projectId: project.id });
        });
      });
    } else {
      await planProject(project.id, undefined, {
        skipBriefApproval: Boolean(input.skip_brief_approval),
      });
    }
  }

  return {
    project: getProjectWithStages(project.id)!,
    deduplicated: false,
  };
}

function normalizeAssignees(raw?: string[]): string[] {
  const allAgents = listAgents();
  const activeIds = allAgents.map((a) => a.id);
  if (activeIds.length === 0) return [];
  const autoIds = allAgents.filter((a) => a.auto_assign !== false).map((a) => a.id);
  const defaultTeamIds = autoIds.length > 0 ? autoIds : activeIds;
  if (!raw || raw.length === 0) return defaultTeamIds;
  const lower = raw.map((s) => s.toLowerCase().trim());
  if (lower.some((s) => s === 'kynes' || s === 'team' || s === 'all' || s === 'relay')) {
    return defaultTeamIds;
  }
  const activeSet = new Set(activeIds);
  const valid = lower.filter((s) => activeSet.has(s));
  return valid.length > 0 ? Array.from(new Set(valid)) : defaultTeamIds;
}

function agentDisplayName(ownerId: string): string {
  if (ownerId === 'orchestrator' || ownerId === 'relay') return 'Relay';
  return getAgent(ownerId)?.name || capitalize(ownerId);
}

interface PlanOutput {
  risk_tier?: 0 | 1 | 2;
  brief: ProjectBrief;
  stages: Array<{
    title: string;
    description: string;
    owner: string;
    deliverables: string[];
    requires_approval: boolean;
    risk_tier?: 0 | 1 | 2;
    role?: string;
    effort?: StageRecord['effort'];
    write_scope?: string;
    model_hint?: string | null;
    depends_on?: number[] | null;
  }>;
}

function normalizeStageWriteScope(
  project: Pick<ProjectRecord, 'folder_path'>,
  rawScope: string | null | undefined,
  position: number,
  fallbackSubdir: string
): string {
  const trimmed = String(rawScope || '').trim();
  const folder = String(project.folder_path || '').replace(/^clients\//i, '').replace(/^\/+|\/+$/g, '');
  if (!folder) return trimmed || fallbackSubdir;
  const expectedPrefix = `Clients/${folder}/`;
  if (trimmed.toLowerCase().startsWith(expectedPrefix.toLowerCase())) {
    return trimmed;
  }
  const tail = trimmed
    .replace(/^clients\//i, '')
    .replace(/^projects\/[^/]+\//i, '')
    .replace(/^\/+|\/+$/g, '')
    .split('/')
    .pop();
  const sub = slugify(tail || fallbackSubdir || 'stage') || 'stage';
  const prefix = String(Math.max(1, position)).padStart(2, '0');
  return `${expectedPrefix}Output/${prefix}-${sub}/`;
}

export async function planProject(
  projectId: string,
  revisionNote?: string,
  options?: { skipBriefApproval?: boolean }
): Promise<ProjectWithStages> {
  const project = getProject(projectId);
  if (!project) throw new Error('Project not found');

  updateProject(project.id, { state: 'planning' });
  eventBus.publish({ type: 'project.updated', projectId: project.id });

  const agents = listAgents();
  const requestedAgents = agents.filter((a) => project.assignees.includes(a.id));
  const poolAgents =
    project.execution_mode === 'single'
      ? requestedAgents
      : requestedAgents.filter((a) => a.auto_assign !== false);
  const effectivePool = poolAgents.length > 0 ? poolAgents : requestedAgents;
  const onlineRequested = effectivePool.filter((a) => a.status !== 'offline' || a.run_on_hub);
  // In team mode, only assign to online (or hub-enabled) auto-assignable agents when at least one is available
  const eligibleAgents =
    project.execution_mode === 'single'
      ? requestedAgents
      : onlineRequested.length > 0
        ? onlineRequested
        : effectivePool;
  const eligibleIds = eligibleAgents.map((a) => a.id);
  const offlineNames = effectivePool
    .filter((a) => a.status === 'offline' && !a.run_on_hub)
    .map((a) => `${a.name} (${a.title})`);

  const teamDesc = eligibleAgents
    .map((a) => `- ${a.id} (${a.name}, ${a.title}): ${a.specialty}`)
    .join('\n');

  const offlineNote =
    project.execution_mode !== 'single' && onlineRequested.length > 0 && offlineNames.length > 0
      ? `\nCurrently offline (do NOT assign stages to them): ${offlineNames.join(', ')}. Cover their domain using the online agents above (for example a Generalist or the closest specialist).`
      : '';

  const systemPrompt = `You are Relay, the studio orchestrator coordinating specialist agents:
${teamDesc}${offlineNote}

Your job is to intake a project request and produce a crisp, practical Project Brief and ordered Stage Plan following the studio's Multi-Provider Teams policy.
Rules:
1. Focus on requirements, what success looks like (acceptance checks), clear deliverables, explicit non-overlapping write scopes inside the shared client repo, and clean handoffs between agents.
2. Leave execution craft up to each specialist agent — they are experts with their own skills and repos. Do NOT micromanage how they do their craft.
3. Only assign stages to these available agents: ${eligibleIds.join(', ')}. Any Blender, DaVinci Resolve, 3D, or video render, edit, grade, or mix stage must always be assigned to adam (when available), never bob. Bob is strictly for software development, code, deployments, and code QA — never assign bob to creative, design, asset capture, or video projects; if adam needs parallel help on creative or video work, assign zach instead.
4. Assign a risk_tier to the project and each stage:
   - 0 (trivial): internal tweaks, formatting, docs, non-security config.
   - 1 (normal): features, refactors, bug fixes, or ANY client-facing output.
   - 2 (high-stakes): auth, payments, data loss, sandboxing, secrets, or anything public/irreversible.
5. Split stages cleanly into **Verifiable** vs. **Taste / Creative** checkpoints:
   - **Verifiable work** (code, tests, builds, signing, SEO audits, migrations, repo scaffolds): set requires_approval: false so Relay runs tests + independent review and auto-advances without interrupting Luke.
   - **Taste / creative milestones** (creative direction, mood boards, homepage concepts, design systems, storyboards, animatics, production proofs, rough cuts, final grade/mix/master) and **irreversible public actions** (launch, deploy, DNS cutover, paid spend, client handoff): set requires_approval: true so Luke always reviews them in Hace before downstream polish begins.
   - Do NOT create a separate "Independent review" stage or standalone video "Technical QA" stage — Relay already runs automated export QA and cross-provider review after stages.
6. Assign a role and effort (low | medium | high | xhigh) per stage, keeping the lightest process that keeps risk acceptable.
7. Write all stage titles in plain sentence case (e.g. "Brand identity and visual direction", "Build and launch the site"), never Title Case.
8. Include "preflight_questions": an array of 0 to 4 ultra-concise questions ONLY for genuinely missing blocking inputs (missing URLs, Figma links, logins, brand constraints, or assets) that are NOT already answered in the direction, links, attachments, or saved studio/client rules below. Return [] if nothing is missing.
9. Parallel tracks: When independent stages owned by different agents can run concurrently (for example creative direction alongside an SEO/content audit and an architecture plan), set "depends_on" on each stage to the 1-based stage numbers it waits on (e.g. [] for parallel opening stages, [1, 2, 3] for the convergence stage, [4] for stages that branch after stage 4). Omit "depends_on" for standard sequential stages. Never claim tracks run in parallel in the brief unless you set "depends_on" on those stages.
10. Return ONLY valid JSON matching this exact schema (no markdown fences):
{
  "risk_tier": 1,
  "brief": {
    "summary": "string",
    "goals": ["string"],
    "requirements": ["string"],
    "success_criteria": ["string"],
    "deliverables": ["string"],
    "out_of_scope": ["string"],
    "notes": "string",
    "preflight_questions": ["string"]
  },
  "stages": [
    {
      "title": "string",
      "description": "string",
      "owner": "${eligibleIds.join(' | ') || 'orchestrator'}",
      "risk_tier": 1,
      "role": "multimodal | builder_well_specified | builder_hard_logic | architect | writing_for_people | test_qa",
      "effort": "low | medium | high | xhigh",
      "write_scope": "e.g. clients/project/design/",
      "deliverables": ["string"],
      "requires_approval": false,
      "depends_on": [1]
    }
  ]
}`;

  const activeRules = listActiveRulesForProject(project.client);
  const rulesBlock =
    activeRules.length > 0
      ? `\n\nSaved Studio & Client Rules (already known — honor these and do NOT ask Luke for them again):\n${activeRules
          .map((r) => `- [${r.scope === 'client' ? `Client: ${r.client}` : 'Studio'}] ${r.title}: ${r.body}`)
          .join('\n')}`
      : '';

  const userPrompt = `Project Title: ${project.title}
Client: ${project.client || 'Internal'}
Requested Risk Tier: Tier ${project.risk_tier}
Direction: ${project.direction || '(No additional direction provided)'}
Links: ${project.links.length ? project.links.join(', ') : 'None'}
Attachments: ${project.attachments.length ? project.attachments.map((a) => a.name).join(', ') : 'None'}
Available Agents: ${eligibleIds.join(', ')}${
    project.team_overrides ? `\nTeam Overrides:\n${project.team_overrides}` : ''
  }${rulesBlock}${revisionNote ? `\n\nRevision requested by Luke:\n${revisionNote}` : ''}`;

  let plan: PlanOutput | null = null;
  const completion = await generateCompletion({
    role: 'orchestrator_plan',
    system: systemPrompt,
    prompt: userPrompt,
    jsonMode: true,
    maxTokens: 2400,
  });

  if (completion?.text) {
    plan = parsePlanJson(completion.text, eligibleIds, project);
  }
  if (!plan) {
    plan = buildFallbackPlan({ ...project, assignees: eligibleIds }, revisionNote);
  }

  // Enforce: client-facing work is at least Tier 1; Tier 2 always gets approval + required review
  const minTier: 0 | 1 | 2 = project.client?.trim()
    ? (Math.max(1, project.risk_tier) as 1 | 2)
    : project.risk_tier;
  const projectTier = (Math.max(minTier, plan.risk_tier ?? minTier) as 0 | 1 | 2);

  // Route provider, model, and effort per stage by role + risk tier (not blindly the agent's max model)
  const slug = slugify(project.title);
  const singleOwner =
    project.execution_mode === 'single' && project.single_agent_id ? project.single_agent_id : null;
  const planSettings = getSettings();
  const planCadence = planSettings.approval_cadence || 'checkpoints';
  const totalPlannedStages = plan.stages.length;
  const stagesWithHints = plan.stages.map((s, idx) => {
    const owner = singleOwner || s.owner;
    const ownerAgent = getAgent(owner);
    const stageTier = (Math.max(minTier, s.risk_tier ?? projectTier) as 0 | 1 | 2);
    const scopeFolder = slugify(ownerAgent?.title || owner || 'work');
    const defaultScope = project.folder_path
      ? `Clients/${project.folder_path}/Output/${String(idx + 1).padStart(2, '0')}-${scopeFolder}/`
      : `clients/${slug}/${scopeFolder}/`;
    const normalizedWriteScope = normalizeStageWriteScope(
      project,
      s.write_scope,
      idx + 1,
      scopeFolder
    );
    const stageRole = s.role || scopeFolder;
    const routed = pickStageRoute({
      role: stageRole,
      riskTier: stageTier,
      title: s.title,
      agent: ownerAgent,
      teamOverrides: project.team_overrides,
    });
    const isCheckpoint =
      idx === 0 ||
      idx === totalPlannedStages - 1 ||
      /(architecture|scope|decision|concept|direction|design|brief|rollout|launch|deploy|publish|release|pilot|security review|client review|proof|rough\s+cut|animatic|storyboard|style\s*frame|mood\s*board|homepage|grade|mix|master|cut|preview|visual)/i.test(
        s.title
      );
    const requiresApproval =
      planCadence === 'every_stage'
        ? true
        : planCadence === 'tier2_and_up'
          ? Boolean(s.requires_approval || stageTier === 2)
          : Boolean(s.requires_approval && isCheckpoint) || (stageTier === 2 && isCheckpoint);
    return {
      ...s,
      owner,
      risk_tier: stageTier,
      requires_approval: requiresApproval,
      role: stageRole,
      effort:
        s.effort === 'xhigh'
          ? 'high'
          : s.effort || routed.effort,
      write_scope: normalizedWriteScope || defaultScope,
      max_attempts: getSettings().max_attempts_default || 3,
      review_status: (stageTier === 2
        ? 'required'
        : stageTier === 1
          ? 'recommended'
          : 'none') as StageRecord['review_status'],
      provider_hint: routed.provider,
      model_hint: s.model_hint || routed.model,
      depends_on: undefined,
      depends_on_positions: Array.isArray(s.depends_on) ? s.depends_on : null,
    };
  });

  updateProject(project.id, { brief: plan.brief, risk_tier: projectTier });
  const savedStages = replaceProjectStages(project.id, stagesWithHints);

  const settings = getSettings();
  const requireBriefApproval =
    settings.require_brief_approval && !(options?.skipBriefApproval && projectTier <= 1);
  if (requireBriefApproval) {
    updateProject(project.id, { state: 'brief_review' });

    const stageListText = savedStages
      .map((s, i) => `${i + 1}. ${s.title} (${agentDisplayName(s.owner)})`)
      .join('\n');
    const preflightList = Array.isArray(plan.brief.preflight_questions)
      ? plan.brief.preflight_questions.map((q) => String(q || '').trim()).filter(Boolean).slice(0, 4)
      : [];
    const preflightSection =
      preflightList.length > 0
        ? `\n\nPre-flight questions (optional — drop links/answers now to avoid mid-project pauses):\n${preflightList.map((q) => `• ${q}`).join('\n')}`
        : '';

    const item = createNeedsYouItem({
      project_id: project.id,
      kind: 'brief_approval',
      title: `Approve brief: ${project.title}`,
      body: `${plan.brief.summary}\n\nPlanned stages:\n${stageListText}${preflightSection}`,
      risk: 'low',
      machine: os.hostname(),
      options: [
        preflightList.length > 0
          ? {
              id: 'approve',
              label: 'Approve & Start',
              style: 'primary',
              input: {
                type: 'text',
                label: 'Pre-flight links or answers (optional)',
                required: false,
              },
            }
          : { id: 'approve', label: 'Approve & Start', style: 'primary' },
        {
          id: 'revise',
          label: 'Revise Brief',
          style: 'default',
          input: { type: 'text', label: 'What should change in the brief?', required: true },
        },
        { id: 'pause', label: 'Hold Project', style: 'destructive' },
      ],
      answer_mode: 'phone',
      meta: preflightList.length > 0 ? { preflight_questions: preflightList } : {},
      require_face_id: false,
      expires_at: hoursFromNowIso(24),
      files: project.attachments,
      stages: stagesToYuehSummary(savedStages),
    });

    logActivity(
      'orchestrator',
      'brief.ready',
      `Drafted the brief and ${savedStages.length} stages.`,
      project.id
    );
    eventBus.publish({ type: 'item.updated', itemId: item.id });
    eventBus.publish({ type: 'project.updated', projectId: project.id });
    void dispatchWebhookEvent(
      'brief.ready',
      { project: getProjectWithStages(project.id), approval_item: item },
      project.callback_url
    );
    notifyGatewayForProject(project, {
      status: 'waiting_approval',
      event_type: 'request.waiting_approval',
      progress_text: `Waiting for Luke to approve and start (${savedStages.length} stages planned).`,
    });
  } else {
    updateProject(project.id, { state: 'in_progress' });
    createProjectInfoItem(
      project.id,
      `Brief created: ${project.title}`,
      `${plan.brief.summary} — starting ${savedStages.length} stages automatically.`
    );
    logActivity(
      'orchestrator',
      'brief.ready',
      `Brief generated (${savedStages.length} stages); auto-starting pipeline`,
      project.id
    );
    eventBus.publish({ type: 'project.updated', projectId: project.id });
    notifyGatewayForProject(project, {
      status: 'in_progress',
      event_type: 'request.in_progress',
      progress_text: `Planned ${savedStages.length} stages; starting work.`,
    });
    advanceProjectPipeline(project.id);
  }

  return getProjectWithStages(project.id)!;
}

interface PendingPlanSyncResult {
  changed: boolean;
  change_summary?: string;
  brief?: {
    summary?: string;
    requirements?: string[];
    success_criteria?: string[];
    out_of_scope?: string[];
  } | null;
  stage_updates?: Array<{
    id: string;
    title?: string;
    description?: string;
    deliverables?: string[];
    write_scope?: string;
  }>;
  insert_after?: Array<{
    after_stage_id: string;
    title: string;
    description: string;
    owner?: string;
    deliverables?: string[];
    write_scope?: string;
    requires_approval?: boolean;
  }>;
}

export async function syncPendingPlanFromFeedback(
  projectId: string,
  feedback: string,
  sourceTitle: string,
  options?: { includeStageId?: string }
): Promise<{ changed: boolean; updatedStageCount: number; briefUpdated: boolean }> {
  const cleanFeedback = feedback.trim();
  if (!cleanFeedback) {
    return { changed: false, updatedStageCount: 0, briefUpdated: false };
  }

  const project = getProject(projectId);
  if (!project) {
    return { changed: false, updatedStageCount: 0, briefUpdated: false };
  }

  const allStages = listStages(projectId);
  const editableStages = allStages.filter(
    (s) =>
      s.state === 'pending' ||
      (options?.includeStageId &&
        s.id === options.includeStageId &&
        (s.state === 'needs_approval' || s.state === 'failed'))
  );

  if (!project.brief && editableStages.length === 0) {
    return { changed: false, updatedStageCount: 0, briefUpdated: false };
  }

  const editableIds = new Set(editableStages.map((s) => s.id));
  const completedContext = allStages
    .filter((s) => !editableIds.has(s.id))
    .map((s) => `- Stage ${s.position} [${s.state}] (${s.owner}): ${s.title}`)
    .join('\n');

  const editablePayload = editableStages.map((s) => ({
    id: s.id,
    position: s.position,
    owner: s.owner,
    title: s.title,
    description: s.description,
    deliverables: s.deliverables,
    write_scope: s.write_scope,
  }));

  const systemPrompt = `You are Relay, the studio orchestrator.
Luke just gave direction or feedback on an in-flight project. Your job is to keep the project brief and ONLY the remaining unstarted stages visibly aligned with Luke's new direction so the project page reflects what changed.

Rules:
1. Only update fields that are actually affected by Luke's direction (scope, target system/app, naming, architecture, constraints, or deliverables).
2. If Luke's reply is a routine approval or small note that does NOT change the brief or any remaining stage titles/descriptions, return {"changed":false}.
3. NEVER drop stages or touch stages not listed in "Editable stages". Only insert a follow-up stage (via "insert_after", max 1) when Luke's direction narrows an editable stage to a proof or test pass (for example "2 hero proof shots first" or "half-res draft first") so the remaining full production runs as its own stage before final grade, mix, or master.
4. Write any updated stage titles in plain sentence case (not Title Case). Keep descriptions concise and clear.
5. Return ONLY valid JSON (no markdown fences) matching:
{
  "changed": true,
  "change_summary": "One short plain-English sentence summarizing the adjustment.",
  "brief": {
    "summary": "string",
    "requirements": ["string"],
    "success_criteria": ["string"],
    "out_of_scope": ["string"]
  },
  "stage_updates": [
    {
      "id": "existing stage id from Editable stages",
      "title": "updated sentence-case title",
      "description": "updated concise goal and handoff",
      "deliverables": ["string"],
      "write_scope": "optional updated write scope"
    }
  ],
  "insert_after": [
    {
      "after_stage_id": "existing editable stage id narrowed to a proof/test pass",
      "title": "follow-up full production stage title in sentence case",
      "description": "what full production does once the proof passes",
      "owner": "same agent id",
      "deliverables": ["string"],
      "write_scope": "distinct write scope folder for full production",
      "requires_approval": true
    }
  ]
}
Omit "brief" (or set null) if the brief does not need changes. Omit "insert_after" unless a stage is being split into proof + full production. Include in "stage_updates" ONLY stages that actually changed.`;

  const userPrompt = `Project: ${project.title} (Client: ${project.client || 'Internal'})
Decision / Review card: ${sourceTitle}
Luke's direction:
${cleanFeedback}

Current brief:
${JSON.stringify(
    project.brief
      ? {
          summary: project.brief.summary,
          requirements: project.brief.requirements,
          success_criteria: project.brief.success_criteria,
          out_of_scope: project.brief.out_of_scope,
        }
      : null,
    null,
    2
  )}

Completed / active stages (read-only — do NOT modify):
${completedContext || '(none)'}

Editable stages:
${JSON.stringify(editablePayload, null, 2)}`;

  try {
    const completion = await generateCompletion({
      role: 'orchestrator_plan',
      overrideProvider: 'anthropic',
      overrideModel: 'sonnet',
      effort: 'low',
      timeoutMs: 25_000,
      system: systemPrompt,
      prompt: userPrompt,
      jsonMode: true,
      maxTokens: 2000,
    });
    if (!completion?.text) {
      return { changed: false, updatedStageCount: 0, briefUpdated: false };
    }

    const cleaned = completion.text
      .trim()
      .replace(/^```json\s*/i, '')
      .replace(/^```\s*/i, '')
      .replace(/```$/i, '')
      .trim();
    const start = cleaned.indexOf('{');
    const end = cleaned.lastIndexOf('}');
    if (start === -1 || end === -1) {
      return { changed: false, updatedStageCount: 0, briefUpdated: false };
    }

    const parsed = JSON.parse(cleaned.slice(start, end + 1)) as Partial<PendingPlanSyncResult>;
    if (!parsed || !parsed.changed) {
      return { changed: false, updatedStageCount: 0, briefUpdated: false };
    }

    let briefUpdated = false;
    if (parsed.brief && typeof parsed.brief === 'object' && project.brief) {
      const nextBrief: ProjectBrief = {
        ...project.brief,
        summary:
          typeof parsed.brief.summary === 'string' && parsed.brief.summary.trim()
            ? parsed.brief.summary.trim()
            : project.brief.summary,
        requirements: Array.isArray(parsed.brief.requirements)
          ? parsed.brief.requirements.map((x) => String(x).trim()).filter(Boolean)
          : project.brief.requirements,
        success_criteria: Array.isArray(parsed.brief.success_criteria)
          ? parsed.brief.success_criteria.map((x) => String(x).trim()).filter(Boolean)
          : project.brief.success_criteria,
        out_of_scope: Array.isArray(parsed.brief.out_of_scope)
          ? parsed.brief.out_of_scope.map((x) => String(x).trim()).filter(Boolean)
          : project.brief.out_of_scope,
        // Clear cached rich HTML when bullets are updated programmatically so UI displays fresh text
        requirements_html: undefined,
        success_criteria_html: undefined,
      };
      updateProject(project.id, { brief: nextBrief });
      briefUpdated = true;
    }

    let updatedStageCount = 0;
    if (Array.isArray(parsed.stage_updates)) {
      for (const u of parsed.stage_updates) {
        if (!u || typeof u.id !== 'string' || !editableIds.has(u.id)) continue;
        // Re-check live state so we never overwrite a stage that started running or completed
        const live = getStage(u.id);
        if (!live) continue;
        const stillEditable =
          live.state === 'pending' ||
          (options?.includeStageId === live.id &&
            (live.state === 'needs_approval' || live.state === 'failed'));
        if (!stillEditable) continue;

        const patch: Partial<StageRecord> = {};
        if (typeof u.title === 'string' && u.title.trim()) {
          patch.title = toSentenceCase(u.title.trim());
        }
        if (typeof u.description === 'string' && u.description.trim()) {
          patch.description = u.description.trim();
        }
        if (Array.isArray(u.deliverables) && u.deliverables.length > 0) {
          patch.deliverables = u.deliverables.map((d) => String(d).trim()).filter(Boolean);
        }
        if (typeof u.write_scope === 'string' && u.write_scope.trim()) {
          patch.write_scope = u.write_scope.trim();
        }
        if (Object.keys(patch).length > 0) {
          updateStage(live.id, patch);
          updatedStageCount += 1;
        }
      }
    }

    let insertedStageCount = 0;
    if (Array.isArray(parsed.insert_after) && parsed.insert_after.length > 0) {
      const existingTitles = new Set(
        listStages(project.id).map((s) => s.title.trim().toLowerCase())
      );
      for (const ins of parsed.insert_after.slice(0, 1)) {
        if (!ins || typeof ins.after_stage_id !== 'string' || !editableIds.has(ins.after_stage_id)) {
          continue;
        }
        const anchor = getStage(ins.after_stage_id);
        const title = toSentenceCase(String(ins.title || '').trim());
        const description = String(ins.description || '').trim();
        if (!anchor || !title || !description || existingTitles.has(title.toLowerCase())) continue;
        const owner =
          typeof ins.owner === 'string' && ins.owner.trim()
            ? ins.owner.trim().toLowerCase()
            : anchor.owner;
        const inserted = insertStageAfter(project.id, anchor.id, {
          title,
          description,
          owner,
          deliverables: Array.isArray(ins.deliverables)
            ? ins.deliverables.map((d) => String(d).trim()).filter(Boolean)
            : [],
          write_scope: normalizeStageWriteScope(
            project,
            typeof ins.write_scope === 'string' ? ins.write_scope : '',
            anchor.position + 1,
            slugify(title)
          ),
          requires_approval: ins.requires_approval !== false,
          risk_tier: anchor.risk_tier,
          role: anchor.role,
          effort: anchor.effort,
        });
        if (inserted) {
          insertedStageCount += 1;
          existingTitles.add(title.toLowerCase());
        }
      }
    }

    if (briefUpdated || updatedStageCount > 0 || insertedStageCount > 0) {
      const parts: string[] = [];
      if (briefUpdated) parts.push('brief');
      if (updatedStageCount > 0) {
        parts.push(`${updatedStageCount} pending stage${updatedStageCount === 1 ? '' : 's'}`);
      }
      if (insertedStageCount > 0) {
        parts.push(`inserted ${insertedStageCount} follow-up stage`);
      }
      const note =
        typeof parsed.change_summary === 'string' && parsed.change_summary.trim()
          ? ` — ${parsed.change_summary.trim()}`
          : '';
      logActivity(
        'orchestrator',
        'plan.synced',
        `Updated ${parts.join(' and ')} from Luke's direction${note}`,
        project.id,
        { updatedStageCount, insertedStageCount, briefUpdated }
      );
      eventBus.publish({ type: 'project.updated', projectId: project.id });
      return { changed: true, updatedStageCount: updatedStageCount + insertedStageCount, briefUpdated };
    }
    return { changed: false, updatedStageCount: 0, briefUpdated: false };
  } catch (err) {
    console.warn(`[orchestrator] syncPendingPlanFromFeedback skipped for ${projectId}:`, err);
    return { changed: false, updatedStageCount: 0, briefUpdated: false };
  }
}

function parsePlanJson(
  text: string,
  allowedOwners: string[],
  project: ProjectRecord
): PlanOutput | null {
  try {
    const cleaned = text
      .trim()
      .replace(/^```json\s*/i, '')
      .replace(/^```\s*/i, '')
      .replace(/```$/i, '')
      .trim();
    const start = cleaned.indexOf('{');
    const end = cleaned.lastIndexOf('}');
    if (start === -1 || end === -1) return null;
    const parsed = JSON.parse(cleaned.slice(start, end + 1)) as Partial<PlanOutput>;
    if (!parsed.brief || !Array.isArray(parsed.stages) || parsed.stages.length === 0) return null;

    const fallbackOwner = allowedOwners[0] || 'bob';
    const clampTier = (v: unknown): 0 | 1 | 2 => (v === 0 || v === 2 ? v : 1);
    const clampEffort = (v: unknown): StageRecord['effort'] =>
      v === 'low' || v === 'medium' || v === 'high' || v === 'xhigh' ? v : 'medium';

    const adamAvailable = allowedOwners.includes('adam');
    const requiresAdamMediaEngine = (title: string, desc: string, deliverables: string[]): boolean => {
      const hay = `${title}\n${desc}\n${deliverables.join(' ')}`;
      return /\b(blender|davinci|resolve|fairlight|adam-media|3d\s+render|final\s+render|video\s+render|film\s+render|color\s+grade|final\s+grade|audio\s+mix|sound\s+mix|video\s+edit|rough\s+cut|animatic)\b/i.test(
        hay
      );
    };
    const requiresCreativeMilestoneApproval = (title: string, desc: string): boolean => {
      const hay = `${title}\n${desc}`;
      return /\b(creative\s+direction|mood\s*board|styleframe|storyboard|animatic|look\s+proof|production\s+proof|visual\s+proof|hero\s+proof|rough\s+cut|final\s+grade|color\s+grade|final\s+mix|audio\s+mix|final\s+master|design\s+system|homepage\s+concept|page\s+designs)\b/i.test(
        hay
      );
    };

    const stages = parsed.stages.map((s, idx) => {
      const title = toSentenceCase(String(s.title || 'Project stage'));
      const description = String(s.description || '');
      const deliverables = Array.isArray(s.deliverables) ? s.deliverables.map(String) : [];
      const rawOwner = allowedOwners.includes(String(s.owner || '').toLowerCase())
        ? String(s.owner).toLowerCase()
        : fallbackOwner;
      const owner =
        adamAvailable && requiresAdamMediaEngine(title, description, deliverables)
          ? 'adam'
          : rawOwner;
      return {
        title,
        description,
        owner,
        risk_tier: clampTier(s.risk_tier ?? parsed.risk_tier ?? project.risk_tier),
        role: s.role ? String(s.role) : undefined,
        effort: clampEffort(s.effort),
        write_scope: s.write_scope ? String(s.write_scope) : undefined,
        deliverables,
        requires_approval:
          Boolean(s.requires_approval) || requiresCreativeMilestoneApproval(title, description),
        depends_on: Array.isArray(s.depends_on)
          ? Array.from(
              new Set(
                s.depends_on
                  .map((n) => Number(n))
                  .filter((n) => Number.isInteger(n) && n >= 1 && n < idx + 1)
              )
            )
          : null,
      };
    });

    return {
      risk_tier: clampTier(parsed.risk_tier ?? project.risk_tier),
      brief: {
        summary: String(parsed.brief.summary || ''),
        goals: Array.isArray(parsed.brief.goals) ? parsed.brief.goals.map(String) : [],
        requirements: Array.isArray(parsed.brief.requirements)
          ? parsed.brief.requirements.map(String)
          : [],
        success_criteria: Array.isArray(parsed.brief.success_criteria)
          ? parsed.brief.success_criteria.map(String)
          : [],
        deliverables: Array.isArray(parsed.brief.deliverables)
          ? parsed.brief.deliverables.map(String)
          : [],
        out_of_scope: Array.isArray(parsed.brief.out_of_scope)
          ? parsed.brief.out_of_scope.map(String)
          : [],
        notes: String(parsed.brief.notes || ''),
      },
      stages,
    };
  } catch {
    return null;
  }
}

function toSentenceCase(title: string): string {
  const clean = title.trim().replace(/\s*&\s*/g, ' and ');
  if (!clean) return clean;
  // Preserve known acronyms/proper nouns while lowercasing Title Case words
  const keep = new Set([
    'UI',
    'UX',
    'QA',
    'SEO',
    'API',
    'CRM',
    'GTM',
    'SVG',
    'GA4',
    'PDF',
    'CMS',
    'HTML',
    'CSS',
    'iOS',
    'Mac',
    'Google',
    'LinkedIn',
    'YouTube',
    'Instagram',
    'TikTok',
    'Figma',
    'HubSpot',
    'Linear',
    'Notion',
    'Slack',
    'Yueh',
    'Amply',
    'Hace',
    'Apollo',
  ]);
  const words = clean.split(/\s+/);
  return words
    .map((w, idx) => {
      if (keep.has(w)) return w;
      if (idx === 0) return w.charAt(0).toUpperCase() + w.slice(1).toLowerCase();
      if (/^[A-Z]{2,4}$/.test(w)) return w;
      return w.toLowerCase();
    })
    .join(' ');
}

function slugify(s: string): string {
  return (
    s
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '') || 'project'
  );
}

function buildFallbackPlan(project: ProjectRecord, revisionNote?: string): PlanOutput {
  const clientLabel = project.client ? ` for ${project.client}` : '';
  const dirText =
    project.direction || `Deliver ${project.title}${clientLabel} cleanly across your agents.`;

  const stages: PlanOutput['stages'] = [];
  const allAgents = listAgents();
  const assignees =
    project.assignees.length > 0 ? project.assignees : allAgents.map((a) => a.id);

  if (project.execution_mode === 'single' && project.single_agent_id) {
    const sole = project.single_agent_id;
    stages.push(
      {
        title: 'Direction and plan',
        description: `Define direction, structure, and scope for "${project.title}"${clientLabel}.`,
        owner: sole,
        deliverables: ['Brief notes', 'Structure and plan'],
        requires_approval: false,
      },
      {
        title: 'Design and build',
        description: `Create and build the deliverables for "${project.title}"${clientLabel} inside the client folder.`,
        owner: sole,
        deliverables: ['Finished deliverables', 'Client folder'],
        requires_approval: false,
      },
      {
        title: 'Review and launch',
        description: `Test everything end-to-end and prepare final hand-off for "${project.title}"${clientLabel}.`,
        owner: sole,
        deliverables: ['Check results', 'Hand-off notes'],
        requires_approval: true,
      }
    );
  } else {
    const assignedAgents = assignees
      .map((id) => allAgents.find((a) => a.id === id))
      .filter((a): a is NonNullable<typeof a> => Boolean(a));

    const specialists = assignedAgents.filter(
      (a) => !a.title.toLowerCase().includes('generalist')
    );
    const chosen = specialists.length > 0 ? specialists : assignedAgents;

    for (let idx = 0; idx < chosen.length; idx++) {
      const a = chosen[idx];
      const roleLower = `${a.title} ${a.specialty}`.toLowerCase();
      if (roleLower.includes('design') || roleLower.includes('brand')) {
        stages.push({
          title: 'Brand identity and visual direction',
          description: `Establish visual direction, layout specs, and creative deliverables for "${project.title}"${clientLabel}. Leave finished design specs and assets in the shared client folder ready for downstream handoff.`,
          owner: a.id,
          deliverables: ['Brand direction', 'Page screens', 'Design folder'],
          requires_approval: chosen.length > 1,
        });
      } else if (
        roleLower.includes('dev') ||
        roleLower.includes('engineer') ||
        roleLower.includes('code')
      ) {
        stages.push({
          title: 'Build and test',
          description: `Plan architecture, implement the build for "${project.title}"${clientLabel}, and run full QA testing against requirements and upstream handoffs.`,
          owner: a.id,
          deliverables: ['Working build', 'Test notes'],
          requires_approval: false,
        });
      } else if (
        roleLower.includes('market') ||
        roleLower.includes('copy') ||
        roleLower.includes('launch')
      ) {
        stages.push({
          title: 'Copy, positioning and launch plan',
          description: `Craft positioning, core messaging, social rollout, and outreach collateral for "${project.title}"${clientLabel} aligned with the final design and build.`,
          owner: a.id,
          deliverables: ['Copy and messaging', 'Launch plan'],
          requires_approval: true,
        });
      } else {
        stages.push({
          title: toSentenceCase(`${a.title} deliverables`),
          description: `Deliver the ${a.title.toLowerCase()} work for "${project.title}"${clientLabel} (${a.specialty}) and save handoff assets in the shared client folder.`,
          owner: a.id,
          deliverables: [`${a.title} deliverables`, 'Hand-off notes'],
          requires_approval: idx === chosen.length - 1,
        });
      }
    }

    if (stages.length === 0) {
      stages.push({
        title: 'Plan and deliver',
        description: `Deliver "${project.title}"${clientLabel}.`,
        owner: assignees[0] || 'orchestrator',
        deliverables: ['Deliverable summary', 'Client folder'],
        requires_approval: true,
      });
    }
  }

  // Ensure final stage always has sign-off if none marked
  if (stages.length > 0 && !stages.some((s) => s.requires_approval)) {
    stages[stages.length - 1].requires_approval = true;
  }

  return {
    brief: {
      summary: `${dirText}${revisionNote ? ` (Updated per feedback: ${revisionNote})` : ''}`,
      goals: [
        `Deliver "${project.title}"${clientLabel} end-to-end with crisp coordination across ${assignees
          .map(agentDisplayName)
          .join(', ')}.`,
        'Keep every deliverable inside the shared client repository with clear stage handoffs.',
      ],
      requirements: [
        dirText,
        ...(project.links.length ? [`Reference links reviewed: ${project.links.join(', ')}`] : []),
        ...(revisionNote ? [`Revision note: ${revisionNote}`] : []),
      ],
      success_criteria: [
        'All assigned stages completed with verifiable deliverables in the shared workspace.',
        'Consistent quality and messaging across all outputs.',
        'Luke signs off on final delivery.',
      ],
      deliverables: stages.flatMap((s) => s.deliverables),
      out_of_scope: [
        'Unrequested scope expansions outside the stated direction without sign-off.',
      ],
      notes:
        'Each agent owns the execution method in their domain using their local workspace, skills repo, and shared client repo.',
    },
    stages,
  };
}

export function createProjectInfoItem(
  projectId: string,
  title: string,
  body: string,
  meta?: Record<string, unknown>,
  stageId?: string | null
): NeedsYouItem {
  const project = getProject(projectId);
  const stages = listStages(projectId);
  const item = createNeedsYouItem({
    project_id: projectId,
    stage_id: stageId || null,
    kind: 'info',
    state: 'info',
    title,
    body,
    risk: 'low',
    machine: os.hostname(),
    options: [],
    stages: stagesToYuehSummary(stages),
    files: project?.attachments || [],
    meta: meta || {},
  });
  eventBus.publish({ type: 'item.updated', itemId: item.id });
  return item;
}

export function createStageDecisionInfoItem(
  projectId: string,
  stage: StageRecord,
  outcome: 'approved' | 'sent_back',
  via = 'relay'
): NeedsYouItem {
  const title =
    outcome === 'approved'
      ? `Approved: ${stage.title}`
      : `Sent back: ${stage.title}`;
  const body =
    outcome === 'approved'
      ? `${stage.title} was approved in Relay.`
      : `${stage.title} was sent back for changes in Relay.`;
  return createProjectInfoItem(
    projectId,
    title,
    body,
    {
      info_type: 'stage_decision',
      outcome,
      stage_id: stage.id,
      stage_name: stage.title,
      via,
    },
    stage.id
  );
}

/**
 * Returns the predecessor stages that must finish (`completed` or `skipped`) before `stage` can start.
 * - When `stage.depends_on` is an explicit array (`string[]`), only those stage IDs gate this stage
 *   (`[]` means no dependencies, so parallel opening tracks start concurrently).
 * - When `stage.depends_on` is null/undefined (legacy/default sequential), every earlier-position stage
 *   must finish first, and no later-position stage may be actively running or awaiting approval.
 */
export function getUnmetStageDependencies(
  stage: StageRecord,
  allStages: StageRecord[]
): StageRecord[] {
  if (Array.isArray(stage.depends_on)) {
    const byId = new Map(allStages.map((s) => [s.id, s]));
    const unmet: StageRecord[] = [];
    for (const depId of stage.depends_on) {
      if (depId === stage.id) continue;
      const dep = byId.get(depId);
      if (!dep) continue;
      if (dep.state !== 'completed' && dep.state !== 'skipped') {
        unmet.push(dep);
      }
    }
    return unmet;
  }
  return allStages.filter((s) => {
    if (s.id === stage.id) return false;
    if (s.position < stage.position) {
      return s.state !== 'completed' && s.state !== 'skipped';
    }
    return s.state === 'running' || s.state === 'needs_approval';
  });
}

export async function startProjectPipeline(projectId: string): Promise<ProjectWithStages> {
  const project = getProject(projectId);
  if (!project) throw new Error('Project not found');
  const stages = listStages(project.id);
  if (stages.length === 0) {
    return planProject(project.id);
  }

  updateProject(project.id, { state: 'in_progress' });
  for (const wid of withdrawWaitingItemsForProject(project.id, ['brief_approval'])) {
    eventBus.publish({ type: 'item.updated', itemId: wid });
  }
  eventBus.publish({ type: 'project.updated', projectId: project.id });

  const runnable = stages.filter(
    (s) =>
      (s.state === 'ready' || s.state === 'pending' || s.state === 'failed') &&
      getUnmetStageDependencies(s, stages).length === 0
  );

  if (runnable.length > 0) {
    for (const st of runnable) {
      void runStage(project.id, st.id);
    }
  } else if (stages.every((s) => s.state === 'completed' || s.state === 'skipped')) {
    completeProject(project.id);
  }

  return getProjectWithStages(project.id)!;
}

const queuedStageFeedback = new Map<string, string>();
const transientStageRetryCounts = new Map<
  string,
  { busy75: number; resume130: number; runnerError: number; reconnect: number }
>();

export function isAgentPreWorkBlocker(summary: string | null | undefined): boolean {
  const text = String(summary || '');
  return /\bstage\s+\d+\s+is\s+blocked\b|\bblocked\s+(?:and\s+paused\s+)?(?:on|for)\s+luke\b|\bcannot\s+start\b|\bno\s+files\s+were\s+written\b|\bawaiting\s+approval\s+before\b/i.test(
    text
  );
}

export function isMultiChoiceAskItem(item: NeedsYouItem | null | undefined): boolean {
  if (!item || item.kind !== 'agent_ask') return false;
  const nonDecisionIds = new Set([
    'revise',
    'changes',
    'ask_changes',
    'cancel',
    'pause',
    'dismiss',
    'decline',
    'other',
    'something_else',
    'retry',
  ]);
  const substantiveChoices = (item.options || []).filter((opt) => {
    const id = String(opt.id || '').trim().toLowerCase();
    const label = String(opt.label || '').trim().toLowerCase();
    if (nonDecisionIds.has(id)) return false;
    if (/^(ask for changes|request changes|something else|pause|cancel|decline|dismiss)\b/i.test(label)) {
      return false;
    }
    return true;
  });
  return substantiveChoices.length >= 2;
}
const stageAutoFixCycleCounts = new Map<string, number>();

const inFlightOrchestratorStages = new Set<string>();
const alertedSilentTaskIds = new Set<string>();
const deferredStageAsks = new Map<string, ParsedAgentAsk[]>();
const stageProgressLineBuffers = new Map<string, { pending: string; hasStreamingStep: boolean }>();

// eslint-disable-next-line no-control-regex
const STAGE_ANSI_RE = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;

function cleanStageStepLine(raw: string): string {
  const cleaned = raw
    .replace(STAGE_ANSI_RE, '')
    .replace(/^\[[^\]]+\]\s*/, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return '';
  if (/^[-=_*#•·~.\s`]+$/.test(cleaned)) return '';
  if (cleaned.length <= 220) return cleaned;
  const slice = cleaned.slice(0, 220);
  const lastSpace = slice.lastIndexOf(' ');
  const cut = lastSpace >= 130 ? slice.slice(0, lastSpace) : slice;
  return `${cut.replace(/[,;:\-]+$/, '').trim()}…`;
}

function appendStageProgressStepChunk(stageId: string, chunk: string): void {
  const normalized = chunk.replace(/\r\n?/g, '\n');
  const buf = stageProgressLineBuffers.get(stageId) || { pending: '', hasStreamingStep: false };
  const combined = buf.pending + normalized;
  const parts = combined.split('\n');
  const completeLines = parts.slice(0, -1);
  buf.pending = parts[parts.length - 1] || '';

  const cur = getStage(stageId);
  if (!cur) {
    stageProgressLineBuffers.set(stageId, buf);
    return;
  }

  const steps = [...(cur.steps || [])];
  let changed = false;

  for (const rawLine of completeLines) {
    const text = cleanStageStepLine(rawLine);
    if (text) {
      if (buf.hasStreamingStep && steps.length > 0) {
        steps[steps.length - 1] = { ...steps[steps.length - 1], text };
        buf.hasStreamingStep = false;
      } else {
        steps.push({ time: shortClock(), text });
      }
      changed = true;
    } else if (buf.hasStreamingStep) {
      buf.hasStreamingStep = false;
    }
  }

  const tailText = cleanStageStepLine(buf.pending);
  if (tailText) {
    if (buf.hasStreamingStep && steps.length > 0) {
      if (steps[steps.length - 1].text !== tailText) {
        steps[steps.length - 1] = { ...steps[steps.length - 1], text: tailText };
        changed = true;
      }
    } else {
      steps.push({ time: shortClock(), text: tailText });
      buf.hasStreamingStep = true;
      changed = true;
    }
  }

  stageProgressLineBuffers.set(stageId, buf);
  if (changed) {
    updateStage(stageId, { steps: steps.slice(-20) });
  }
}

function clearStageProgressBuffer(stageId: string): void {
  stageProgressLineBuffers.delete(stageId);
}

function customAnswerApprovesStage(text: string): boolean {
  const t = text.trim();
  if (!t) return false;
  if (t.includes('?')) return false;
  if (
    /\b(hace|preview|review\s+link|don'?t\s+see|where\s+is|is\s+there|need\s+a\s+link|fix|change|revise|redo|update|wait|hold|stop|before\s+we)\b/i.test(
      t
    )
  ) {
    return false;
  }
  return /\b(approve|approved|looks\s+good|lgtm|go\s+ahead|move\s+ahead|move\s+on|proceed|ship\s+it|continue|next\s+stage|sounds\s+good)\b/i.test(
    t
  );
}

const MIN_CONCURRENT_RAM_MB = 8192;

function normalizeLockName(raw: string): string {
  return String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, '_')
    .replace(/[^a-z0-9_]/g, '')
    .replace(/^_+|_+$/g, '')
    .slice(0, 40);
}

const CHROME_TASK_RE =
  /\b(in\s+chrome|real\s+chrome|claude\s+in\s+chrome|chrome\s+browser|chrome\s+extension|use\s+chrome|open\s+chrome|post\s+(?:to|on)\s+linkedin|comment\s+on\s+linkedin|linkedin\s+comment|browser\s+automation)\b/i;

export function inferStageResourceLocks(stage: Pick<StageRecord, 'title' | 'description' | 'deliverables' | 'resource_locks'>): string[] {
  const locks = new Set<string>(
    (Array.isArray(stage.resource_locks) ? stage.resource_locks : [])
      .map((x) => normalizeLockName(String(x || '')))
      .filter(Boolean)
  );
  const text = `${stage.title || ''}\n${stage.description || ''}\n${(stage.deliverables || []).join('\n')}`;
  if (/\b(davinci\s*resolve|resolve\s+studio|fairlight|resolve\s+edit|edit,\s*color,\s*mix|in\s+resolve)\b/i.test(text)) {
    locks.add('davinci_resolve');
  }
  if (/\b(desktop[\s_-]*control|gui\s+automation|screen\s+recording|osascript|click\s+through\s+app|peekaboo)\b/i.test(text)) {
    locks.add('desktop_control');
  }
  if (locks.has('chrome') || CHROME_TASK_RE.test(text)) {
    locks.add('chrome');
    locks.add('desktop_control');
  }
  return Array.from(locks).sort();
}

export function isPaidGenerationStage(stage: Pick<StageRecord, 'title' | 'description' | 'deliverables' | 'paid_api'>): boolean {
  if (stage.paid_api) return true;
  const text = `${stage.title || ''}\n${stage.description || ''}\n${(stage.deliverables || []).join('\n')}`;
  return /\b(elevenlabs|kling(?:\s*\d+(?:\.\d+)?)?|runway\s+gen|veo\s*\d|sora|midjourney|artlist\s+(?:ai|video|footage|generat)|generate\s+(?:voiceover|vo|live[- ]action\s+footage|ai\s+footage|video\s+clips)|produce\s+voiceover)\b/i.test(
    text
  );
}

function findRunningStagesOnAgent(
  agentId: string,
  excludeStageId?: string
): Array<{ project: ProjectRecord; stage: StageRecord; locks: string[] }> {
  const target = agentId.toLowerCase();
  const active: Array<{ project: ProjectRecord; stage: StageRecord; locks: string[] }> = [];
  for (const proj of listProjects()) {
    if (proj.state === 'completed' || proj.state === 'paused') continue;
    for (const st of listStages(proj.id)) {
      if (excludeStageId && st.id === excludeStageId) continue;
      if (st.owner.toLowerCase() !== target) continue;
      if (
        st.state === 'running' &&
        (workerHub.hasActiveTaskForStage(st.id) || inFlightOrchestratorStages.has(st.id))
      ) {
        active.push({ project: proj, stage: st, locks: inferStageResourceLocks(st) });
      }
    }
  }
  return active;
}

function findStageDispatchBlocker(
  agent: AgentRecord,
  stage: StageRecord,
  runningOnAgent: Array<{ project: ProjectRecord; stage: StageRecord; locks: string[] }>
): { reason: string; waitingForStageId?: string } | null {
  const maxSlots = Math.max(1, Number(agent.max_concurrent_stages ?? 1) || 1);
  if (runningOnAgent.length >= maxSlots) {
    const holder = runningOnAgent[0];
    return {
      reason: `In queue on ${agent.name} (${runningOnAgent.length}/${maxSlots} slots active) behind "${holder.stage.title}" (${holder.project.title})`,
      waitingForStageId: holder.stage.id,
    };
  }

  const neededLocks = inferStageResourceLocks(stage);
  if (neededLocks.length > 0) {
    for (const active of runningOnAgent) {
      const conflict = neededLocks.find((l) => active.locks.includes(l));
      if (conflict) {
        return {
          reason: `In queue on ${agent.name} waiting for ${conflict} lock held by "${active.stage.title}" (${active.project.title})`,
          waitingForStageId: active.stage.id,
        };
      }
    }
    const workerLocks = workerHub.getActiveLocksForAgent(agent.id);
    const workerConflict = neededLocks.find((l) => workerLocks.includes(l));
    if (workerConflict) {
      return {
        reason: `In queue on ${agent.name} waiting for local ${workerConflict} lock to release`,
      };
    }
  }

  if (runningOnAgent.length >= 1) {
    const telemetry = workerHub.getAgentTelemetry(agent.id);
    if (
      telemetry &&
      telemetry.availableRamMb !== null &&
      telemetry.availableRamMb < MIN_CONCURRENT_RAM_MB
    ) {
      return {
        reason: `In queue on ${agent.name} waiting for available RAM (${telemetry.availableRamMb} MB free, need ${MIN_CONCURRENT_RAM_MB} MB for a 2nd concurrent job)`,
        waitingForStageId: runningOnAgent[0]?.stage.id,
      };
    }
  }

  return null;
}

export function drainQueuedStagesForAgent(agentId: string): boolean {
  const target = agentId.toLowerCase();
  const agent = getAgent(target);
  if (!agent) return false;
  const maxSlots = Math.max(1, Number(agent.max_concurrent_stages ?? 1) || 1);
  const runningOnAgent = findRunningStagesOnAgent(target);
  if (runningOnAgent.length >= maxSlots) return false;
  if (workerHub.getActiveStageCountForAgent(target) >= maxSlots) return false;

  const candidates: Array<{ project: ProjectRecord; stage: StageRecord; ts: number }> = [];
  for (const proj of listProjects()) {
    if (proj.state === 'completed' || proj.state === 'paused') continue;
    const stages = listStages(proj.id);
    for (const st of stages) {
      if (st.owner.toLowerCase() !== target) continue;
      if (st.state !== 'queued') continue;
      if (getUnmetStageDependencies(st, stages).length > 0) continue;
      candidates.push({
        project: proj,
        stage: st,
        ts: st.updated_at ? new Date(st.updated_at).getTime() : 0,
      });
    }
  }
  if (candidates.length === 0) return false;
  // Higher project priority runs first (Urgent=2 > High=1 > Normal=0); FIFO within same priority
  candidates.sort(
    (a, b) => (b.project.priority ?? 0) - (a.project.priority ?? 0) || a.ts - b.ts
  );

  let startedAny = false;
  const virtualRunning = [...runningOnAgent];
  const startedProjects = new Set<string>();

  for (const next of candidates) {
    if (virtualRunning.length >= maxSlots) break;
    if (startedProjects.has(next.project.id)) continue;
    if (findStageDispatchBlocker(agent, next.stage, virtualRunning)) continue;

    startedProjects.add(next.project.id);
    virtualRunning.push({
      project: next.project,
      stage: next.stage,
      locks: inferStageResourceLocks(next.stage),
    });
    startedAny = true;
    logActivity(
      'orchestrator',
      'stage.dequeued',
      `Starting queued stage "${next.stage.title}" on ${agentId}.`,
      next.project.id,
      { stageId: next.stage.id, agentId }
    );
    void runStage(next.project.id, next.stage.id);
  }
  return startedAny;
}

export function isOverflowEligibleStage(stage: StageRecord): boolean {
  const locks = inferStageResourceLocks(stage);
  if (locks.length > 0) return false; // Never overflow Resolve or desktop-control stages
  const hay = `${stage.title}\n${stage.description}\n${(stage.deliverables || []).join('\n')}`;
  if (/\b(adam-media|davinci|resolve|fairlight|blender|screen\s+studio|record\s+screen)\b/i.test(hay)) {
    return false;
  }
  return /\b(render\.mjs|html\s+animation|browser\s+render|visual\s+qa|qa\b|audit|screenshot|capture|blind\s+(?:story|test)|review\s+frames|motion\s+graphics|frontend|web\s+preview)\b/i.test(
    hay
  );
}

export function findIdleOverflowAgent(primaryAgentId: string, stage: StageRecord): AgentRecord | null {
  if (!isOverflowEligibleStage(stage)) return null;
  const primary = primaryAgentId.toLowerCase();
  // Prefer Zach's Mac mini as the studio catch-all overflow Mac when online and completely idle
  const candidates = listAgents()
    .filter((a) => a.id.toLowerCase() !== primary && a.id.toLowerCase() !== 'lucy')
    .sort((a, b) => (a.id.toLowerCase() === 'zach' ? -1 : b.id.toLowerCase() === 'zach' ? 1 : 0));

  for (const cand of candidates) {
    if (!workerHub.isConnected(cand.id) && !workerHub.isSimulated(cand.id)) continue;
    const running = findRunningStagesOnAgent(cand.id, stage.id);
    if (running.length > 0) continue;
    if (findStageDispatchBlocker(cand, stage, running)) continue;
    const tel = workerHub.getAgentTelemetry(cand.id);
    if (tel?.planUsage?.weeklyPct !== null && tel?.planUsage?.weeklyPct !== undefined && tel.planUsage.weeklyPct >= 90) {
      continue;
    }
    return cand;
  }
  return null;
}

export async function runStage(
  projectId: string,
  stageId: string,
  extraFeedback?: string
): Promise<StageRecord> {
  const project = getProject(projectId);
  const stage = getStage(stageId);
  if (!project || !stage) throw new Error('Project or stage not found');

  const agent = getAgent(stage.owner);
  if (!agent) throw new Error(`Assigned agent '${stage.owner}' does not exist`);

  const allStages = listStages(project.id);
  if (
    stage.state === 'running' &&
    (workerHub.hasActiveTaskForStage(stage.id) || inFlightOrchestratorStages.has(stage.id))
  ) {
    return stage;
  }

  // Queue cleanly behind unmet predecessor stages (sequential by default, or explicit depends_on DAG)
  const unmetDeps = getUnmetStageDependencies(stage, allStages);
  if (unmetDeps.length > 0) {
    const waitingLabels = unmetDeps.map((u) => `"${u.title}"`).join(', ');
    if (extraFeedback?.trim()) {
      queuedStageFeedback.set(stage.id, extraFeedback.trim());
    }
    updateStage(stage.id, {
      state: 'queued',
      steps: [{ time: shortClock(), text: `In queue behind ${waitingLabels}` }],
    });
    logActivity(
      'orchestrator',
      'stage.queued',
      `Queued ${stage.title.toLowerCase()} to start once ${waitingLabels} finish.`,
      project.id,
      { stageId: stage.id, waitingForStageId: unmetDeps[0].id }
    );
    eventBus.publish({ type: 'project.updated', projectId: project.id });
    return getStage(stage.id)!;
  }

  // Enforce per-Mac concurrency limit, exclusive app locks (Resolve, desktop control), and RAM floor
  let dispatchAgent = agent;
  let overflowNotice: string | null = null;
  const runningOnAgent = findRunningStagesOnAgent(agent.id, stage.id);
  const blocker = findStageDispatchBlocker(agent, stage, runningOnAgent);
  if (blocker) {
    const overflow = findIdleOverflowAgent(agent.id, stage);
    if (overflow) {
      dispatchAgent = overflow;
      overflowNotice = `Overflowed to ${overflow.name} (${overflow.machine_name || overflow.id}) while ${agent.name} was busy (${blocker.reason})`;
      logActivity('orchestrator', 'stage.overflow', overflowNotice, project.id, {
        stageId: stage.id,
        fromAgent: agent.id,
        toAgent: overflow.id,
      });
    } else {
      if (extraFeedback?.trim()) {
        queuedStageFeedback.set(stage.id, extraFeedback.trim());
      }
      updateProject(project.id, { state: 'in_progress' });
      updateStage(stage.id, {
        state: 'queued',
        steps: [{ time: shortClock(), text: blocker.reason }],
        live_log: `[hub] ${blocker.reason}...\n`,
      });
      logActivity(
        'orchestrator',
        'stage.queued',
        `Queued "${stage.title}" on ${agent.name}: ${blocker.reason}.`,
        project.id,
        {
          stageId: stage.id,
          agentId: agent.id,
          ...(blocker.waitingForStageId ? { waitingForStageId: blocker.waitingForStageId } : {}),
        }
      );
      eventBus.publish({ type: 'project.updated', projectId: project.id });
      return getStage(stage.id)!;
    }
  }

  const effectiveFeedback = extraFeedback?.trim() || queuedStageFeedback.get(stage.id) || undefined;
  queuedStageFeedback.delete(stage.id);

  const priorStages = allStages.filter(
    (s) => s.position < stage.position && (s.state === 'completed' || s.output_summary)
  );

  const nextAttempt = stage.attempt_count + 1;
  const dispatchTelemetry = workerHub.getAgentTelemetry(dispatchAgent.id);
  const computedRoute = pickStageRoute({
    role: stage.role,
    riskTier: stage.risk_tier,
    title: stage.title,
    agent: dispatchAgent,
    teamOverrides: project.team_overrides,
    weeklyQuotaPct: dispatchTelemetry?.planUsage?.weeklyPct ?? null,
  });
  const effectiveProvider: 'anthropic' | 'gemini' | 'openai' =
    stage.provider_hint ||
    computedRoute.provider ||
    (dispatchAgent.runner_mode === 'cli'
      ? dispatchAgent.cli_command.startsWith('gemini') || dispatchAgent.cli_command.startsWith('agy')
        ? 'gemini'
        : dispatchAgent.cli_command.startsWith('codex')
          ? 'openai'
          : 'anthropic'
      : dispatchAgent.provider === 'gemini' || dispatchAgent.provider === 'openai'
        ? dispatchAgent.provider
        : 'anthropic');
  const modelMatchesProvider = (
    provider: 'anthropic' | 'gemini' | 'openai',
    model: string | null | undefined
  ): boolean => {
    const m = String(model || '').trim().toLowerCase();
    if (!m || m === 'default') return true;
    const isAnthropicAlias =
      m.includes('claude') || /^(opus|sonnet|haiku|fable)(\b|[-_0-9.])/.test(m);
    const isGeminiModel = m.includes('gemini');
    const isOpenAiModel = /^(gpt|o1|o3|o4|codex)(\b|[-_0-9.])/.test(m);
    if (provider === 'gemini') return isGeminiModel;
    if (provider === 'openai') return !isAnthropicAlias && !isGeminiModel;
    return !isGeminiModel && !isOpenAiModel;
  };
  const stageModelHint = modelMatchesProvider(effectiveProvider, stage.model_hint)
    ? stage.model_hint
    : null;
  const routeModelHint = modelMatchesProvider(effectiveProvider, computedRoute.model)
    ? computedRoute.model
    : null;
  const agentModelHint = modelMatchesProvider(effectiveProvider, dispatchAgent.model)
    ? dispatchAgent.model
    : null;
  const providerFallbackModel =
    effectiveProvider === 'gemini'
      ? 'gemini-4-neon-medium'
      : effectiveProvider === 'openai'
        ? 'default'
        : 'sonnet';
  const effectiveModel = stageModelHint || routeModelHint || agentModelHint || providerFallbackModel;
  const authorProvider = effectiveProvider;

  const taskId = makeId('tsk');
  const startStep = {
    time: shortClock(),
    text: overflowNotice || `Started ${stage.title.toLowerCase()}`,
  };
  // Automatically clear any stale waiting asks (e.g. previous stage_failed, stage_approval, agent_ask, secret_ask, account_ask) for this stage
  for (const wid of withdrawWaitingItemsForStage(stage.id, [
    'stage_failed',
    'stage_approval',
    'agent_ask',
    'secret_ask',
    'account_ask',
  ])) {
    eventBus.publish({ type: 'item.updated', itemId: wid });
  }
  updateProject(project.id, { state: 'in_progress' });
  notifyGatewayForProject(project, {
    status: 'in_progress',
    event_type: 'request.in_progress',
    relay_stage_id: stage.id,
    progress_text: `Running "${stage.title}" on ${agentDisplayName(stage.owner)}.`,
  });
  updateStage(stage.id, {
    state: 'running',
    attempt_count: nextAttempt,
    author_provider: authorProvider,
    provider_hint: effectiveProvider,
    model_hint: effectiveModel,
    error_message: null,
    started_at: nowIso(),
    completed_at: null,
    steps: [startStep],
    live_log: `[hub] Dispatching "${stage.title}" (Tier ${stage.risk_tier}, ${effectiveProvider}/${effectiveModel}, effort=${stage.effort}, attempt ${nextAttempt}/${stage.max_attempts}) to ${dispatchAgent.name} (${dispatchAgent.machine_name || dispatchAgent.id})${overflowNotice ? ' [overflow]' : ''}...\n`,
  });
  const freshStage = getStage(stage.id)!;

  eventBus.publish({ type: 'project.updated', projectId: project.id });
  void dispatchWebhookEvent(
    'stage.started',
    { project, stage: freshStage, agent: dispatchAgent.id },
    project.callback_url
  );

  const prompt = buildStageHandoffPrompt(project, freshStage, priorStages, effectiveFeedback);

  const callbacks = {
    onProgress: (chunk: string) => {
      appendStageLog(stage.id, chunk);
      appendStageProgressStepChunk(stage.id, chunk);
      eventBus.publish({ type: 'stage.log', projectId: project.id, stageId: stage.id, chunk });
    },
    onAsk: (ask: ParsedAgentAsk) => {
      // Credential/login asks genuinely block the agent mid-run and should surface immediately.
      // Normal decision/approval asks wait until stage completion so review + Hace preview links
      // are already attached when the card first appears in Luke's inbox.
      if (ask.kind === 'secret' || ask.kind === 'account') {
        createAgentAskItem(project.id, stage.id, dispatchAgent, ask);
      } else {
        const list = deferredStageAsks.get(stage.id) || [];
        list.push(ask);
        deferredStageAsks.set(stage.id, list);
      }
    },
    onComplete: (result: {
      summary: string;
      artifacts: StageArtifact[];
      rawOutput?: string;
      usage?: StageUsageMetrics | null;
      reviewEvidence?: string;
    }) => {
      finishStageExecution(project.id, stage.id, result);
    },
    onError: (errMsg: string, exitCode?: number | null) => {
      deferredStageAsks.delete(stage.id);
      clearStageProgressBuffer(stage.id);
      failStageExecution(project.id, stage.id, errMsg, exitCode);
    },
  };

  deferredStageAsks.delete(stage.id);
  clearStageProgressBuffer(stage.id);

  const stageResourceLocks = inferStageResourceLocks(freshStage);
  const useChrome = stageResourceLocks.includes('chrome');
  const finalProvider = useChrome ? 'anthropic' : effectiveProvider;
  const finalModel =
    useChrome && effectiveProvider !== 'anthropic'
      ? dispatchAgent.model || 'sonnet'
      : effectiveModel;
  const dispatched = workerHub.dispatch(
    {
      taskId,
      kind: 'stage',
      agentId: dispatchAgent.id,
      projectId: project.id,
      stageId: stage.id,
      prompt,
      providerHint: finalProvider,
      modelHint: finalModel,
      resourceLocks: stageResourceLocks,
      context: {
        projectId: project.id,
        projectTitle: project.title,
        client: project.client,
        folderPath: project.folder_path,
        initiativeType: project.initiative_type,
        initiativeOwner: project.initiative_owner,
        stageId: stage.id,
        stageTitle: stage.title,
        deliverables: stage.deliverables,
        riskTier: freshStage.risk_tier,
        role: freshStage.role,
        effort: freshStage.effort,
        writeScope: freshStage.write_scope,
        attempt: freshStage.attempt_count,
        maxAttempts: freshStage.max_attempts,
        useChrome,
        memoryDir: dispatchAgent.memory_dir,
        handoffsDir: dispatchAgent.handoffs_dir,
        accountName: dispatchAgent.account_name,
      },
    },
    callbacks
  );

  if (!dispatched) {
    // If agent is configured for direct API mode OR "Run on this Mac" fallback is enabled
    if (agent.runner_mode === 'api' || agent.run_on_hub) {
      void runStageViaApi(project, freshStage, agent.id, prompt, callbacks);
    } else {
      failStageExecution(
        project.id,
        stage.id,
        `${agent.name}'s Mac (${agent.machine_name || agent.id}) is offline. Connect it under Agents or turn on "Run on this Mac" in Settings.`
      );
    }
  }

  return getStage(stage.id)!;
}

async function runStageViaApi(
  project: ProjectRecord,
  stage: StageRecord,
  agentId: string,
  prompt: string,
  callbacks: {
    onProgress: (chunk: string) => void;
    onComplete: (result: { summary: string; artifacts: StageArtifact[] }) => void;
    onError: (err: string) => void;
  }
): Promise<void> {
  const agent = getAgent(agentId);
  if (!agent) return callbacks.onError('Agent not found');
  inFlightOrchestratorStages.add(stage.id);
  try {
    callbacks.onProgress(`[hub-cli] Running ${agent.name} via ${agent.provider} CLI (${agent.model})...\n`);
    const res = await generateCompletion({
      role: 'orchestrator_plan',
      system: agent.system_prompt,
      prompt,
      effort: agent.effort,
      overrideProvider: agent.provider,
      overrideModel: agent.model,
      maxTokens: 3000,
    });

    if (!res) {
      return callbacks.onError(
        `No CLI provider available on this Mac for ${agent.name}. Check Settings › Models or connect ${agent.name}'s Mac.`
      );
    }
    callbacks.onProgress(res.text + '\n');
    callbacks.onComplete({
      summary: res.text,
      artifacts: [],
    });
  } finally {
    inFlightOrchestratorStages.delete(stage.id);
  }
}

interface ParsedAgentAsk {
  kind?: 'question' | 'secret' | 'account';
  title: string;
  body: string;
  steps?: string[];
  options?: Array<{
    id: string;
    label: string;
    style?: 'primary' | 'default' | 'destructive';
    input?: ItemOptionInput;
  }>;
}

function sanitizeOptionInput(raw: unknown): ItemOptionInput | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const obj = raw as Record<string, unknown>;
  const type = obj.type === 'text' || obj.type === 'value' || obj.type === 'level' ? obj.type : null;
  if (!type) return undefined;
  const label = String(obj.label || 'Your answer').trim().slice(0, 80) || 'Your answer';
  const required = obj.required !== false;
  if (type === 'level') {
    const choices = Array.isArray(obj.choices)
      ? obj.choices.map((c) => String(c).trim().slice(0, 40)).filter(Boolean).slice(0, 12)
      : [];
    if (choices.length === 0) return { type: 'text', label, required };
    return { type: 'level', label, required, choices };
  }
  return { type, label, required };
}

function shouldInferTextInput(id: string, label: string): boolean {
  const cleanId = id.trim().toLowerCase();
  const cleanLabel = label.trim().toLowerCase();
  if (/^(pause|skip|dismiss|cancel|hold|approve|approve_as_proposed|confirm)$/.test(cleanId)) {
    return false;
  }
  if (
    /^(revise|changes|send_changes|request_changes|reply|feedback|edit|custom|comment|adjust|modify|with_changes|answer)/.test(
      cleanId
    )
  ) {
    return true;
  }
  if (
    /(\bchanges\b|i['’]ll\s+(reply|send|write|answer|share|provide)|send\s+my\b|\brevise\b|ask for changes|\bfeedback\b|with notes|add a note|tell me\b|\bspecify\b)/.test(
      cleanLabel
    )
  ) {
    return true;
  }
  return false;
}

function normalizeAskOption(
  o: {
    id?: string;
    label: string;
    style?: 'primary' | 'default' | 'destructive';
    input?: unknown;
  },
  idx: number
): ItemOption {
  const id = String(o.id || `opt_${idx + 1}`).trim();
  const label = String(o.label).trim();
  const style: ItemOption['style'] =
    o.style === 'primary' || o.style === 'destructive' ? o.style : 'default';
  const explicitInput = sanitizeOptionInput(o.input);
  const inferredInput: ItemOptionInput | undefined =
    !explicitInput && shouldInferTextInput(id, label)
      ? { type: 'text', label: 'Write your changes or answer', required: true }
      : undefined;
  const input = explicitInput || inferredInput;
  return input ? { id, label, style, input } : { id, label, style };
}

function finalizeAgentAskOptions(
  rawOptions: ParsedAgentAsk['options'],
  fallback: ItemOption[]
): ItemOption[] {
  const normalized: ItemOption[] =
    Array.isArray(rawOptions) && rawOptions.length > 0
      ? rawOptions
          .filter((o) => o && typeof o.label === 'string' && o.label.trim())
          .map((o, idx) => normalizeAskOption(o, idx))
      : fallback;

  // Never trap Luke in "Approve with changes" without a real "Ask for changes" (revise) option.
  const seenRevise = { found: false };
  const fixedOpts: ItemOption[] = [];
  for (const o of normalized) {
    const isApproveWithChanges =
      o.id === 'changes' ||
      /\bapprove\s+with\s+(?:minor\s+)?(?:changes|edits|revisions|tweaks)\b/i.test(o.label.trim());
    if (isApproveWithChanges) {
      if (seenRevise.found) continue;
      seenRevise.found = true;
      fixedOpts.push({
        ...o,
        id: 'revise',
        label: 'Ask for changes',
        style: 'default',
        input: o.input || {
          type: 'text',
          label: 'What should change?',
          required: true,
        },
      });
    } else {
      if (o.id === 'revise') seenRevise.found = true;
      fixedOpts.push(o);
    }
  }

  const hasRevise = fixedOpts.some(
    (o) =>
      o.id === 'revise' ||
      /\b(ask for changes|request changes|revise|redo|rework)\b/i.test(o.label)
  );
  if (!hasRevise) {
    const stopIdx = fixedOpts.findIndex(
      (o) => o.id === 'pause' || o.id === 'dismiss' || o.style === 'destructive'
    );
    const reviseOpt: ItemOption = {
      id: 'revise',
      label: 'Ask for changes',
      style: 'default',
      input: { type: 'text', label: 'What should change?', required: true },
    };
    if (stopIdx >= 0) fixedOpts.splice(stopIdx, 0, reviseOpt);
    else fixedOpts.push(reviseOpt);
  }
  return fixedOpts;
}

function createAgentAskItem(
  projectId: string,
  stageId: string,
  agent: { id: string; name: string; machine_name: string | null },
  ask: ParsedAgentAsk,
  options?: { deferPublish?: boolean }
): NeedsYouItem {
  const isCredentialAsk = ask.kind === 'secret' || ask.kind === 'account';
  const itemKind: NeedsYouItem['kind'] =
    ask.kind === 'secret'
      ? 'secret_ask'
      : ask.kind === 'account'
        ? 'account_ask'
        : 'agent_ask';

  const cleanTitle = String(
    ask.title || (isCredentialAsk ? 'Credential needed on machine' : 'Decision needed')
  ).trim();
  const fullTitle =
    isCredentialAsk || cleanTitle.toLowerCase().startsWith(`${agent.name.toLowerCase()} asks:`)
      ? cleanTitle
      : `${agent.name} asks: ${cleanTitle}`;

  const existing = listWaitingItemsForStage(stageId, ['agent_ask', 'secret_ask', 'account_ask']).find(
    (it) => it.title.trim().toLowerCase() === fullTitle.toLowerCase()
  );
  if (existing) return existing;

  const cleanSteps = Array.isArray(ask.steps)
    ? ask.steps.map((s) => String(s).trim()).filter(Boolean)
    : [];

  const normalizedOptions = isCredentialAsk
    ? [
        {
          id: 'ready_resume',
          label:
            ask.kind === 'account'
              ? 'Signed in — retry stage'
              : 'Credential added — retry stage',
          style: 'primary' as const,
        },
        { id: 'pause', label: 'Pause project', style: 'destructive' as const },
      ]
    : finalizeAgentAskOptions(ask.options, [
        { id: 'confirm', label: 'Confirm and continue', style: 'primary' },
        { id: 'pause', label: 'Pause project', style: 'destructive' },
      ]);

  const targetMachine = agent.machine_name || agent.name;
  const bodyBase = String(ask.body || '').trim() || cleanTitle;
  const body =
    isCredentialAsk && cleanSteps.length > 0 && !bodyBase.includes(cleanSteps[0])
      ? `${bodyBase}\n\n${cleanSteps.map((s, i) => `${i + 1}. ${s}`).join('\n')}`
      : bodyBase;

  const item = createNeedsYouItem({
    project_id: projectId,
    stage_id: stageId,
    kind: itemKind,
    title: fullTitle,
    body,
    risk: isCredentialAsk ? 'medium' : 'low',
    machine: targetMachine,
    options: normalizedOptions,
    answer_mode: isCredentialAsk ? 'machine_only' : 'phone',
    require_face_id: false,
    expires_at: hoursFromNowIso(24),
    stages: stagesToYuehSummary(listStages(projectId)),
    meta: isCredentialAsk
      ? {
          steps: cleanSteps,
          target_machine: targetMachine,
          credential_kind: ask.kind,
        }
      : {},
  });
  if (!options?.deferPublish) {
    eventBus.publish({ type: 'item.updated', itemId: item.id });
    if (!isCredentialAsk) {
      void rewriteAskCardToPlainEnglish(item.id);
    }
  }
  return item;
}

function needsPlainEnglishRewrite(body: string): boolean {
  const text = (body || '').trim();
  if (!text) return false;
  if (text.length > 180) return true;
  if (/\b(?:option\s+[a-c]|[a-c]\s*\(recommended\)|npm\s+|brew\s+|~\/|\/Users\/|\.[a-z]{2,4}\b)/i.test(text)) {
    return true;
  }
  return false;
}

export async function rewriteAskCardToPlainEnglish(itemId: string): Promise<void> {
  const item = getNeedsYouItem(itemId);
  if (!item || item.state !== 'waiting') return;
  if (item.kind === 'secret_ask' || item.kind === 'account_ask') return;
  const rawBody = (item.body || '').trim();
  if (!needsPlainEnglishRewrite(rawBody)) return;

  const optionLabels = (item.options || [])
    .map((o) => `- ${o.label}`)
    .join('\n');

  const systemPrompt = `You rewrite dense or technical agent questions into a super-scannable plain-English summary for Luke's Needs-you inbox (read on his phone in 5 seconds).

Rules:
- Plain text only: NO markdown bold (**), NO code backticks, NO file paths, NO CLI commands (like npm/brew/rm) — those stay tucked inside "View full technical details".
- Keep the total under 560 characters so nothing ever truncates on Luke's phone.
- Use clean blank lines and short bullets so Luke can hold the choices in his head effortlessly:
  1. Start with 1 short plain sentence explaining what decision is needed and why.
  2. If there are multiple choices (A/B/C or distinct paths), put each choice on its own bullet line (e.g. "• Option A (recommended): plain-English outcome and effort.").
  3. End with a 1-line "Why:" giving the bottom-line reason for the recommendation in plain words.
- Never invent facts, options, or recommendations not present in the original text.`;

  const userPrompt = `Title: ${item.title}
Buttons Luke can tap:
${optionLabels || '(default)'}

Agent's original technical text:
${rawBody.slice(0, 3500)}`;

  try {
    const res = await generateCompletion({
      role: 'fast_summary',
      system: systemPrompt,
      prompt: userPrompt,
      maxTokens: 260,
    });
    const clean = res?.text
      ?.replace(/\*\*/g, '')
      .replace(/`/g, '')
      .trim();
    if (!clean || clean.length < 30) return;

    // Preserve any Hace preview links if already attached while rewriting
    const latest = getNeedsYouItem(itemId);
    if (!latest || latest.state !== 'waiting') return;
    const haceBlockMatch = latest.body.match(/\n\nReview interactive preview in Hace:[\s\S]*$/i);
    const suffix = haceBlockMatch ? haceBlockMatch[0] : '';
    const proseBudget = suffix ? Math.max(200, 580 - suffix.length) : 580;
    const finalBody = `${clean.length > proseBudget ? clean.slice(0, proseBudget - 1).trimEnd() + '…' : clean}${suffix}`;
    updateNeedsYouBody(itemId, finalBody, { raw_body: rawBody });
    eventBus.publish({ type: 'item.updated', itemId });
  } catch (err) {
    console.warn('[orchestrator] rewriteAskCardToPlainEnglish fallback:', err);
  }
}

function extractInlineAsks(text: string): { cleaned: string; asks: ParsedAgentAsk[] } {
  const asks: ParsedAgentAsk[] = [];
  const keptLines: string[] = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    const unwrapped = trimmed
      .replace(/^[-*]\s+/, '')
      .replace(/^`+/, '')
      .replace(/`+$/, '')
      .trim();
    if (unwrapped.startsWith('RELAY_ASK_JSON:')) {
      const payload = unwrapped.slice('RELAY_ASK_JSON:'.length).trim();
      try {
        const parsed = JSON.parse(payload) as Partial<ParsedAgentAsk>;
        if (parsed && typeof parsed === 'object' && (parsed.title || parsed.body)) {
          const rawKind = String(parsed.kind || '').toLowerCase();
          const kind =
            rawKind === 'secret' || rawKind === 'account' ? rawKind : 'question';
          asks.push({
            kind,
            title: String(parsed.title || 'Decision needed'),
            body: String(parsed.body || ''),
            steps: Array.isArray(parsed.steps)
              ? parsed.steps.map(String).filter(Boolean)
              : undefined,
            options: Array.isArray(parsed.options) ? parsed.options : undefined,
          });
          continue;
        }
      } catch {
        // Keep unparseable line so nothing is silently lost
      }
    }
    keptLines.push(rawLine);
  }
  return { cleaned: keptLines.join('\n').trim(), asks };
}

function finishStageExecution(
  projectId: string,
  stageId: string,
  result: {
    summary: string;
    artifacts: StageArtifact[];
    rawOutput?: string;
    usage?: StageUsageMetrics | null;
    reviewEvidence?: string;
  }
): void {
  const ownerId = getStage(stageId)?.owner || null;
  inFlightOrchestratorStages.add(stageId);
  void finishStageExecutionAsync(projectId, stageId, result).finally(() => {
    inFlightOrchestratorStages.delete(stageId);
    if (ownerId) drainQueuedStagesForAgent(ownerId);
  });
}

async function summarizeForDecisionCard(
  project: ProjectRecord,
  stage: StageRecord,
  rawSummary: string,
  reviewSummary?: string | null
): Promise<string> {
  const cleanRaw = rawSummary.trim();
  if (!cleanRaw) {
    return `${stage.title} finished and is ready for your sign-off.`;
  }
  // If already short and plain, keep it as-is
  if (cleanRaw.length <= 280 && !cleanRaw.includes('|---') && !cleanRaw.includes('## ')) {
    return cleanRaw;
  }

  const systemPrompt = `You write brief, plain-English decision summaries for Luke's Needs-you inbox (read on his phone in 5 seconds).
Convert the agent's technical stage report into a clean, scannable layout — plain text only (NO markdown bold **, NO backticks, NO CLI commands or file paths, under 560 characters total):

What's done: 1 short plain sentence on what was built and verified.

Open items:
• 1-2 short plain bullets ONLY if there are unresolved caveats, skipped checks, or choices (or "None — all checks passed.").

Recommendation: 1 plain sentence stating what Luke is approving and why.`;

  const userPrompt = `Project: ${project.title}
Stage ${stage.position}: ${stage.title} (${capitalize(stage.owner)})
${reviewSummary ? `Independent review note: ${reviewSummary}\n` : ''}
Agent report (most recent section is at the end):
${cleanRaw.length > 6000 ? `${cleanRaw.slice(0, 1500)}\n...\n${cleanRaw.slice(-4500)}` : cleanRaw}`;

  try {
    const res = await generateCompletion({
      role: 'fast_summary',
      system: systemPrompt,
      prompt: userPrompt,
      maxTokens: 280,
    });
    const text = res?.text
      ?.replace(/\*\*/g, '')
      .replace(/`/g, '')
      .trim();
    if (text && text.length >= 40) {
      return text.slice(0, 580);
    }
  } catch (err) {
    console.warn('[orchestrator] summarizeForDecisionCard fallback:', err);
  }

  // Fallback: prefer the end of the report (where final status & recommendation live) rather than early progress logs
  return cleanRaw.length > 900 ? `…${cleanRaw.slice(-880).trim()}` : cleanRaw;
}

async function finishStageExecutionAsync(
  projectId: string,
  stageId: string,
  result: {
    summary: string;
    artifacts: StageArtifact[];
    rawOutput?: string;
    usage?: StageUsageMetrics | null;
    reviewEvidence?: string;
  }
): Promise<void> {
  const project = getProject(projectId);
  const stage = getStage(stageId);
  if (!project || !stage) return;

  transientStageRetryCounts.delete(stage.id);
  // Withdraw any earlier false-alarm silent/failed alerts now that the stage finished cleanly
  for (const wid of withdrawWaitingItemsForStage(stage.id, ['stage_failed'])) {
    eventBus.publish({ type: 'item.updated', itemId: wid });
  }

  const rawExtracted = extractInlineAsks(result.rawOutput || result.summary || '');
  const summaryExtracted = extractInlineAsks(result.summary || '');
  const allInlineAsks = rawExtracted.asks.length > 0 ? rawExtracted.asks : summaryExtracted.asks;
  const bufferedAsks = deferredStageAsks.get(stage.id) || [];
  deferredStageAsks.delete(stage.id);
  clearStageProgressBuffer(stage.id);
  const pendingAsksToCreate: ParsedAgentAsk[] = [...bufferedAsks, ...allInlineAsks];

  const summary = summaryExtracted.cleaned || `Finished ${stage.title.toLowerCase()}.`;
  const steps = [
    ...(stage.steps || []),
    { time: shortClock(), text: `Finished ${stage.title.toLowerCase()}` },
  ];

  const autoArtifacts =
    result.artifacts && result.artifacts.length > 0
      ? result.artifacts
      : extractStageArtifactsFromSummary(project, { ...stage, output_summary: summary });

  updateStage(stage.id, {
    output_summary: summary,
    artifacts: autoArtifacts,
    steps,
    usage: result.usage ?? stage.usage ?? null,
    author_provider: result.usage?.provider || stage.author_provider,
    completed_at: nowIso(),
  });

  // Item #5: Run automatic review after each stage according to Settings review_policy,
  // skipping wasted reviews when the agent intentionally stopped at a pre-work blocker or missing credential.
  const hasBlockingCredentialAsk = pendingAsksToCreate.some(
    (a) => a.kind === 'secret' || a.kind === 'account'
  );
  const agentReportedPreWorkBlocker = isAgentPreWorkBlocker(summary);
  const settings = getSettings();
  const policy = settings.review_policy || 'normal_and_high';
  const shouldAutoReview =
    !hasBlockingCredentialAsk &&
    !agentReportedPreWorkBlocker &&
    (policy === 'all' ||
      (policy === 'normal_and_high' && stage.risk_tier >= 1) ||
      (policy === 'high_only' && stage.risk_tier === 2));

  if (shouldAutoReview) {
    try {
      await runIndependentReview(project.id, stage.id, result.reviewEvidence);
    } catch {
      // Non-fatal; review can always be re-run from the stage panel
    }
  }

  const reviewedStage = getStage(stage.id) || stage;
  const allStagesEarly = listStages(project.id);
  const reviewNeedsChangesEarly = reviewedStage.review_status === 'blocked';
  const missingSecondProviderEarly =
    reviewNeedsChangesEarly &&
    /no second provider/i.test(reviewedStage.review_summary || '');
  const latestProjectEarly = getProject(project.id);
  const autoFixRoundsEarly = Math.max(0, Math.min(5, settings.auto_fix_review_rounds ?? 2));
  const usedAutoFixesEarly = stageAutoFixCycleCounts.get(stage.id) || 0;
  const hardAttemptCeilingEarly = Math.max(reviewedStage.max_attempts || 3, 10);
  const paidStageEarly = isPaidGenerationStage(reviewedStage);
  if (
    reviewNeedsChangesEarly &&
    !missingSecondProviderEarly &&
    !paidStageEarly &&
    !hasBlockingCredentialAsk &&
    !agentReportedPreWorkBlocker &&
    latestProjectEarly?.state !== 'paused' &&
    usedAutoFixesEarly < autoFixRoundsEarly &&
    reviewedStage.attempt_count < hardAttemptCeilingEarly
  ) {
    // Run the Must-Fix auto-fix cycle BEFORE opening Hace or paging Luke with a checkpoint ask.
    const fixRound = usedAutoFixesEarly + 1;
    stageAutoFixCycleCounts.set(stage.id, fixRound);
    const conciseReview = (reviewedStage.review_summary || 'Independent review requested changes.')
      .replace(/\s*VERDICT:\s*CHANGES_REQUESTED\s*$/i, '')
      .trim()
      .slice(0, 2200);
    const autoFeedback = `Independent review did not pass yet (auto-fix round ${fixRound}/${autoFixRoundsEarly}). Fix ONLY the must-fix issues in this stage's scope, re-run verification checks, and re-submit cleanly (including any decision ask once fixed):\n\n${conciseReview}`;

    updateStage(stage.id, { state: 'pending' });
    logActivity(
      'orchestrator',
      'stage.auto_fix',
      `Auto-sending ${stage.title.toLowerCase()} back to ${agentDisplayName(stage.owner)} to fix review findings before paging Luke (round ${fixRound}/${autoFixRoundsEarly}).`,
      project.id,
      { stageId: stage.id, round: fixRound, maxRounds: autoFixRoundsEarly, deferredAskCount: pendingAsksToCreate.length }
    );
    eventBus.publish({ type: 'project.updated', projectId: project.id });
    void runStage(project.id, stage.id, autoFeedback);
    return;
  }

  // Upload any visual Hace preview BEFORE creating the Needs-you row so neither SSE nor polling
  // can ever render a decision card before its "Open in Hace" link is attached.
  const existingWaitingAsks = listWaitingItemsForStage(stage.id, [
    'agent_ask',
    'secret_ask',
    'account_ask',
  ]);
  const willHaveAgentAsk =
    existingWaitingAsks.length > 0
      ? existingWaitingAsks[0].kind === 'agent_ask'
      : pendingAsksToCreate.some((a) => a.kind !== 'secret' && a.kind !== 'account');

  let openedHaceReview: HaceReviewRecord | null = null;
  if (
    willHaveAgentAsk &&
    !agentReportedPreWorkBlocker &&
    !hasBlockingCredentialAsk &&
    isHaceConfigured('real') &&
    hasVisualHaceDeliverables(project, reviewedStage)
  ) {
    try {
      openedHaceReview = await openHaceReviewForStage({
        projectId: project.id,
        stageId: reviewedStage.id,
        mode: 'real',
      });
    } catch (err) {
      logActivity(
        'orchestrator',
        'hace.error',
        `Hace preview attach skipped for ${stage.title}: ${(err as Error).message}.`,
        project.id,
        { stageId: stage.id }
      );
    }
  }

  // Materialize deferred / inline asks AFTER review + Hace upload.
  const newlyCreatedAsks: NeedsYouItem[] = [];
  if (pendingAsksToCreate.length > 0) {
    const ownerAgent = getAgent(stage.owner) || {
      id: stage.owner,
      name: agentDisplayName(stage.owner),
      machine_name: null,
    };
    const seenIds = new Set<string>();
    for (const ask of pendingAsksToCreate) {
      const created = createAgentAskItem(project.id, stage.id, ownerAgent, ask, {
        deferPublish: true,
      });
      if (!seenIds.has(created.id)) {
        seenIds.add(created.id);
        newlyCreatedAsks.push(created);
      }
    }
  }

  const waitingAsks = listWaitingItemsForStage(stage.id, [
    'agent_ask',
    'secret_ask',
    'account_ask',
  ]);

  if (waitingAsks.length > 0) {
    updateStage(stage.id, { state: 'needs_approval' });
    const hasOtherActiveStage = listStages(project.id).some(
      (s) => s.id !== stage.id && (s.state === 'running' || s.state === 'queued')
    );
    if (!hasOtherActiveStage) {
      updateProject(project.id, { state: 'waiting_approval' });
    }

    const primaryAsk = waitingAsks[0];
    if (openedHaceReview && primaryAsk.kind === 'agent_ask') {
      updateHaceReview(openedHaceReview.id, { needs_you_item_id: primaryAsk.id });
      attachHaceReviewToItem({
        itemId: primaryAsk.id,
        reviewId: openedHaceReview.id,
        roundNumber: openedHaceReview.round_number,
        links: openedHaceReview.links,
      });
      notifyGatewayForProject(project, {
        status: 'review_ready',
        event_type: 'request.review_ready',
        relay_stage_id: stage.id,
        progress_text: `Round ${openedHaceReview.round_number} ready for review in Hace (${stage.title}).`,
        hace_links: openedHaceReview.links.map((l) => ({
          label: stage.title,
          email: l.email,
          url: l.url,
          round: openedHaceReview!.round_number,
          status: openedHaceReview!.status,
        })),
      });
      logActivity(
        'orchestrator',
        'hace.opened',
        `Opened Hace preview Round ${openedHaceReview.round_number} alongside ${stage.title.toLowerCase()} decision card.`,
        project.id,
        { stageId: stage.id, reviewId: openedHaceReview.id, itemId: primaryAsk.id }
      );
    }

    // Rewrite newly created decision asks cleanly while preserving any attached Hace link
    for (const created of newlyCreatedAsks) {
      if (created.kind === 'agent_ask') {
        await rewriteAskCardToPlainEnglish(created.id);
      }
      eventBus.publish({ type: 'item.updated', itemId: created.id });
    }
    if (!newlyCreatedAsks.some((c) => c.id === primaryAsk.id)) {
      eventBus.publish({ type: 'item.updated', itemId: primaryAsk.id });
    }

    logActivity(
      stage.owner,
      'stage.needs_approval',
      `Finished ${stage.title.toLowerCase()}, waiting for your answer.`,
      project.id,
      { stageId: stage.id, itemId: primaryAsk.id }
    );
    eventBus.publish({ type: 'project.updated', projectId: project.id });
    void dispatchWebhookEvent(
      'approval.requested',
      {
        project: getProjectWithStages(project.id),
        stage: getStage(stage.id),
        item: getNeedsYouItem(primaryAsk.id) || primaryAsk,
      },
      project.callback_url
    );
    return;
  }

  const allStages = listStages(project.id);
  const reviewNeedsChanges = reviewedStage.review_status === 'blocked';
  const missingSecondProvider =
    reviewNeedsChanges &&
    /no second provider/i.test(reviewedStage.review_summary || '');

  // Auto-fix loop: when independent review asks for changes and auto-fix rounds remain in the
  // current cycle, send findings straight back to the agent instead of interrupting Luke.
  const latestProject = getProject(project.id);
  const autoFixRounds = Math.max(0, Math.min(5, settings.auto_fix_review_rounds ?? 2));
  const usedAutoFixesThisCycle = stageAutoFixCycleCounts.get(stage.id) || 0;
  const hardAttemptCeiling = Math.max(reviewedStage.max_attempts || 3, 10);
  const paidStage = isPaidGenerationStage(reviewedStage);
  if (
    reviewNeedsChanges &&
    !missingSecondProvider &&
    !paidStage &&
    latestProject?.state !== 'paused' &&
    usedAutoFixesThisCycle < autoFixRounds &&
    reviewedStage.attempt_count < hardAttemptCeiling
  ) {
    const fixRound = usedAutoFixesThisCycle + 1;
    stageAutoFixCycleCounts.set(stage.id, fixRound);
    const conciseReview = (reviewedStage.review_summary || 'Independent review requested changes.')
      .replace(/\s*VERDICT:\s*CHANGES_REQUESTED\s*$/i, '')
      .trim()
      .slice(0, 2200);
    const autoFeedback = `Independent review did not pass yet (auto-fix round ${fixRound}/${autoFixRounds}). Address ONLY the must-fix issues in this stage's scope, re-run verification checks, and report the exact results:\n\n${conciseReview}`;

    updateStage(stage.id, { state: 'pending' });
    logActivity(
      'orchestrator',
      'review.auto_retry',
      `Review asked for changes on ${stage.title.toLowerCase()} — auto-retrying with ${agentDisplayName(stage.owner)} (fix round ${fixRound}/${autoFixRounds}).`,
      project.id,
      { stageId: stage.id, fixRound, autoFixRounds }
    );
    eventBus.publish({ type: 'project.updated', projectId: project.id });
    void runStage(project.id, stage.id, autoFeedback).catch((err) => {
      logActivity(
        'orchestrator',
        'stage.error',
        `Auto-retry failed to start for ${stage.title}: ${(err as Error).message}`,
        project.id,
        { stageId: stage.id }
      );
    });
    return;
  }

  // Clear per-cycle counter once review passes or escalates to Luke
  stageAutoFixCycleCounts.delete(stage.id);

  // Decide whether this stage actually requires Luke's sign-off under Settings.approval_cadence
  const hasVisualDeliverables =
    hasVisualHaceDeliverables(project, reviewedStage) ||
    listHaceReviewsForStage(reviewedStage.id).length > 0;
  const maxPosition = allStages.reduce((m, s) => Math.max(m, s.position), 0);
  const isHumanCheckpoint =
    reviewedStage.position === 1 ||
    reviewedStage.position === maxPosition ||
    /(architecture|scope|decision|concept|direction|design|brief|rollout|launch|deploy|publish|release|pilot|security review|client review|proof|rough\s+cut|animatic|storyboard|style\s*frame|mood\s*board|homepage|grade|mix|master|cut|preview|visual)/i.test(
      reviewedStage.title
    );
  const autonomyMode = (latestProject?.autonomy_mode || project.autonomy_mode || 'checkpoints') as
    | 'checkpoints'
    | 'brief_and_final';
  const isFinalStage = reviewedStage.position >= maxPosition;
  const cadence = settings.approval_cadence || 'checkpoints';
  const needsHumanSignOff =
    autonomyMode === 'brief_and_final'
      ? reviewNeedsChanges || (isFinalStage && (hasVisualDeliverables || reviewedStage.requires_approval))
      : reviewNeedsChanges ||
        cadence === 'every_stage' ||
        (cadence === 'tier2_and_up' &&
          (reviewedStage.requires_approval || reviewedStage.risk_tier === 2)) ||
        (cadence === 'checkpoints' && reviewedStage.requires_approval && (isHumanCheckpoint || hasVisualDeliverables));

  if (needsHumanSignOff) {
    // Auto-open a Hace review ONLY when the stage has visual/previewable deliverables (raster images or HTML) or an existing Hace review chain
    if (isHaceConfigured('real') && hasVisualDeliverables) {
      try {
        await sendStageToHace({ projectId: project.id, stageId: reviewedStage.id });
        return;
      } catch (err) {
        if (err instanceof HaceBuildCheckError) {
          const cycleCount = stageAutoFixCycleCounts.get(stage.id) || 0;
          if (cycleCount < 2) {
            stageAutoFixCycleCounts.set(stage.id, cycleCount + 1);
            const fixFeedback = [
              `Hace pre-open file_check blocked Round upload (${err.reviewId}, canceled so Luke never sees a broken preview):`,
              ...err.problems.map((p) => `- ${p}`),
              '',
              'Fix every issue above (bundle missing files, replace /root or ../outside paths with relative paths, remove external CDN/font/image URLs, or rebuild changed files) and re-verify before replying.',
            ].join('\n');
            logActivity(
              'orchestrator',
              'hace.file_check_retry',
              `Hace file_check blocked ${stage.title}; auto-returning to ${capitalize(stage.owner)} to fix (${cycleCount + 1}/2).`,
              project.id,
              { stageId: stage.id, problems: err.problems }
            );
            void runStage(project.id, stage.id, fixFeedback);
            return;
          }
        }
        logActivity(
          'orchestrator',
          'hace.error',
          `Hace review open failed for ${stage.title}: ${(err as Error).message}. Falling back to Needs you sign-off.`,
          project.id,
          { stageId: stage.id }
        );
      }
    }

    updateStage(stage.id, { state: 'needs_approval' });
    const hasOtherActiveStage = listStages(project.id).some(
      (s) => s.id !== stage.id && (s.state === 'running' || s.state === 'queued')
    );
    if (!hasOtherActiveStage) {
      updateProject(project.id, { state: 'waiting_approval' });
    }

    const cardBody = await summarizeForDecisionCard(
      project,
      reviewedStage,
      summary,
      reviewedStage.review_summary
    );
    const signOffOptions: ItemOption[] = reviewNeedsChanges
      ? [
          {
            id: 'revise',
            label: 'Send back to finish / fix',
            style: 'primary',
            input: { type: 'text', label: 'Extra direction (optional)', required: false },
          },
          { id: 'approve', label: 'Approve anyway', style: 'default' },
          { id: 'pause', label: 'Pause project', style: 'destructive' },
        ]
      : [
          { id: 'approve', label: 'Approve and continue', style: 'primary' },
          {
            id: 'revise',
            label: 'Ask for changes',
            style: 'default',
            input: { type: 'text', label: 'What should change?', required: true },
          },
          { id: 'pause', label: 'Pause project', style: 'destructive' },
        ];

    const item = createNeedsYouItem({
      project_id: project.id,
      stage_id: stage.id,
      kind: 'stage_approval',
      title: `Sign off: ${stage.title}`,
      body: cardBody,
      risk: stage.risk_tier === 2 ? 'high' : 'low',
      machine: getAgent(stage.owner)?.machine_name || os.hostname(),
      options: signOffOptions,
      answer_mode: 'phone',
      expires_at: hoursFromNowIso(24),
      stages: stagesToYuehSummary(allStages),
    });

    logActivity(
      stage.owner,
      'stage.needs_approval',
      `Finished ${stage.title.toLowerCase()}, waiting for sign-off.`,
      project.id,
      { stageId: stage.id, itemId: item.id }
    );
    eventBus.publish({ type: 'item.updated', itemId: item.id });
    eventBus.publish({ type: 'project.updated', projectId: project.id });
    void dispatchWebhookEvent(
      'approval.requested',
      { project: getProjectWithStages(project.id), stage: getStage(stage.id), item },
      project.callback_url
    );
    return;
  }

  updateStage(stage.id, { state: 'completed' });

  createProjectInfoItem(
    project.id,
    `${agentDisplayName(stage.owner)} finished ${stage.title.toLowerCase()}`,
    cleanPlainSummary(summary, 280)
  );
  logActivity(
    stage.owner,
    'stage.completed',
    `Finished ${stage.title.toLowerCase()}.`,
    project.id,
    { stageId: stage.id }
  );
  eventBus.publish({ type: 'project.updated', projectId: project.id });
  void dispatchWebhookEvent(
    'stage.completed',
    { project: getProjectWithStages(project.id), stage: getStage(stage.id) },
    project.callback_url
  );
  notifyGatewayForProject(project, {
    status: 'in_progress',
    event_type: 'request.in_progress',
    relay_stage_id: stage.id,
    progress_text: `Finished "${stage.title}" (${agentDisplayName(stage.owner)}).`,
  });

  advanceProjectPipeline(project.id);
}

function failStageExecution(
  projectId: string,
  stageId: string,
  errMsg: string,
  exitCode?: number | null
): void {
  const project = getProject(projectId);
  const stage = getStage(stageId);
  if (!project || !stage) return;

  const isBusy75 =
    exitCode === 75 ||
    /\bexit(?:ed with)?\s+code\s+75\b|same output is already (?:being )?render/i.test(errMsg);
  const isStopped130 =
    exitCode === 130 ||
    /\bexit(?:ed with)?\s+code\s+130\b|Stopped\.\s*Run the same command again to continue/i.test(errMsg);
  const isTransientRunnerStartupError =
    /backend returned an empty conversation id|failed to start conversation|ECONNRESET|ETIMEDOUT|socket hang up|worker disconnected/i.test(
      errMsg
    );

  if (
    project.state !== 'paused' &&
    (isBusy75 ||
      (isStopped130 && !isPaidGenerationStage(stage)) ||
      (isTransientRunnerStartupError && !stageHasOwnOutputFiles(project, stage)))
  ) {
    const counts = transientStageRetryCounts.get(stage.id) || {
      busy75: 0,
      resume130: 0,
      runnerError: 0,
      reconnect: 0,
    };
    if (isTransientRunnerStartupError && counts.runnerError < 2) {
      counts.runnerError += 1;
      transientStageRetryCounts.set(stage.id, counts);
      const note = `Transient runner startup error (retry ${counts.runnerError}/2) — retrying in 10s without using an attempt`;
      appendStageLog(stage.id, `\n[hub] ${note}: ${errMsg}\n`);
      updateStage(stage.id, {
        state: 'queued',
        error_message: null,
        attempt_count: Math.max(0, stage.attempt_count - 1),
        steps: [...(stage.steps || []), { time: shortClock(), text: note }].slice(-20),
      });
      logActivity('orchestrator', 'stage.retry_later', note, project.id, {
        stageId: stage.id,
        retry: counts.runnerError,
        transient: true,
      });
      eventBus.publish({ type: 'project.updated', projectId: project.id });
      setTimeout(() => {
        const curProj = getProject(project.id);
        const curStage = getStage(stage.id);
        if (curProj && curProj.state !== 'paused' && curStage?.state === 'queued') {
          drainQueuedStagesForAgent(curStage.owner);
        }
      }, 10_000);
      return;
    }
    if (isBusy75 && counts.busy75 < 5) {
      counts.busy75 += 1;
      transientStageRetryCounts.set(stage.id, counts);
      const delayMs = 20_000;
      const note = `Output or lock busy (exit 75, retry ${counts.busy75}/5) — retrying in 20s`;
      appendStageLog(stage.id, `\n[hub] ${note}: ${errMsg}\n`);
      updateStage(stage.id, {
        state: 'queued',
        error_message: null,
        attempt_count: Math.max(0, stage.attempt_count - 1),
        steps: [...(stage.steps || []), { time: shortClock(), text: note }].slice(-20),
      });
      logActivity('orchestrator', 'stage.retry_later', note, project.id, {
        stageId: stage.id,
        exitCode: 75,
        retry: counts.busy75,
      });
      eventBus.publish({ type: 'project.updated', projectId: project.id });
      setTimeout(() => {
        const curProj = getProject(project.id);
        const curStage = getStage(stage.id);
        if (curProj && curProj.state !== 'paused' && curStage?.state === 'queued') {
          drainQueuedStagesForAgent(curStage.owner);
        }
      }, delayMs);
      return;
    }

    if (isStopped130 && counts.resume130 < 3) {
      counts.resume130 += 1;
      transientStageRetryCounts.set(stage.id, counts);
      const note = `Stopped cleanly (exit 130, resume ${counts.resume130}/3) — resuming from finished frames`;
      appendStageLog(stage.id, `\n[hub] ${note}: ${errMsg}\n`);
      updateStage(stage.id, {
        state: 'queued',
        error_message: null,
        attempt_count: Math.max(0, stage.attempt_count - 1),
        steps: [...(stage.steps || []), { time: shortClock(), text: note }].slice(-20),
      });
      logActivity('orchestrator', 'stage.resuming', note, project.id, {
        stageId: stage.id,
        exitCode: 130,
        resume: counts.resume130,
      });
      eventBus.publish({ type: 'project.updated', projectId: project.id });
      setTimeout(() => {
        const curProj = getProject(project.id);
        const curStage = getStage(stage.id);
        if (curProj && curProj.state !== 'paused' && curStage?.state === 'queued') {
          drainQueuedStagesForAgent(curStage.owner);
        }
      }, 3_000);
      return;
    }
  }

  transientStageRetryCounts.delete(stage.id);
  appendStageLog(stage.id, `\n[error] ${errMsg}\n`);
  updateStage(stage.id, {
    state: 'failed',
    error_message: errMsg,
  });
  updateProject(project.id, { state: 'failed' });

  const paidStage = isPaidGenerationStage(stage);
  const existingPaidFiles = paidStage
    ? resolveStageDeliverables(project, stage)
        .filter((d) => d.kind !== 'folder')
        .map((d) => {
          const resolved = resolveSafeClientsPath(d.relPath);
          return resolved && !resolved.stat.isDirectory() && resolved.stat.size > 0
            ? `Clients/${d.relPath} (${Math.round(resolved.stat.size / 1024)} KB)`
            : null;
        })
        .filter((x): x is string => Boolean(x))
        .slice(0, 8)
    : [];

  const paidGuardNote = paidStage
    ? `\n\nPaid external API safety: Relay did not auto-retry this stage so you are not double-billed for voiceover, music, or video generation.${
        existingPaidFiles.length > 0
          ? `\nFiles already saved on disk:\n${existingPaidFiles.map((f) => `- ${f}`).join('\n')}`
          : ''
      }`
    : '';

  const budgetReached = stage.attempt_count >= stage.max_attempts;
  const escalationHint = paidStage
    ? `Attempt ${stage.attempt_count}/${stage.max_attempts} stopped on a paid-generation stage. Review existing files before retrying.`
    : budgetReached
      ? `Attempt budget reached (${stage.attempt_count}/${stage.max_attempts}). Stopping for your decision.`
      : stage.attempt_count >= 2
        ? `Attempt ${stage.attempt_count}/${stage.max_attempts} failed. Per multi-model-teams policy, consider handing off to an alternate provider with the raw error evidence.`
        : `Attempt ${stage.attempt_count}/${stage.max_attempts} failed. Retry with adjusted approach or inspect the worker log.`;

  const options = [
    ...(stage.attempt_count >= 2 && !paidStage
      ? [{ id: 'handoff_provider', label: 'Try another model', style: 'primary' as const }]
      : []),
    {
      id: 'retry',
      label: paidStage ? 'Retry (reuse existing files)' : 'Retry stage',
      style: stage.attempt_count >= 2 && !paidStage ? ('default' as const) : ('primary' as const),
      input: { type: 'text' as const, label: 'Extra guidance (optional)', required: false },
    },
    { id: 'skip', label: 'Skip and continue', style: 'default' as const },
    { id: 'pause', label: 'Pause project', style: 'destructive' as const },
  ];

  const item = createNeedsYouItem({
    project_id: project.id,
    stage_id: stage.id,
    kind: 'stage_failed',
    title: `Stage blocked: ${stage.title} (${project.title})`,
    body: `${agentDisplayName(stage.owner)} could not finish "${stage.title}".\n\n${escalationHint}\n\nReason: ${errMsg}${paidGuardNote}`,
    risk: stage.risk_tier === 2 || paidStage ? 'high' : 'medium',
    machine: getAgent(stage.owner)?.machine_name || os.hostname(),
    options,
    answer_mode: 'phone',
    expires_at: hoursFromNowIso(24),
    stages: stagesToYuehSummary(listStages(project.id)),
  });

  logActivity(
    stage.owner,
    'stage.failed',
    `Stage "${stage.title}" blocked: ${errMsg}`,
    project.id,
    { stageId: stage.id }
  );
  eventBus.publish({ type: 'item.updated', itemId: item.id });
  eventBus.publish({ type: 'project.updated', projectId: project.id });
  void dispatchWebhookEvent(
    'stage.failed',
    { project: getProjectWithStages(project.id), stage: getStage(stage.id), error: errMsg },
    project.callback_url
  );
  notifyGatewayForProject(project, {
    status: 'failed',
    event_type: 'request.failed',
    relay_stage_id: stage.id,
    progress_text: `Blocked on "${stage.title}": ${errMsg}`,
    error_message: errMsg,
  });
  drainQueuedStagesForAgent(stage.owner);
}

export function advanceProjectPipeline(projectId: string): void {
  const project = getProject(projectId);
  if (!project) return;
  const stages = listStages(project.id);

  // Find every ready/pending/queued stage whose dependencies are all completed or skipped.
  const runnable = stages.filter(
    (s) =>
      (s.state === 'ready' || s.state === 'pending' || s.state === 'queued') &&
      getUnmetStageDependencies(s, stages).length === 0
  );

  if (runnable.length === 0) {
    if (stages.every((s) => s.state === 'completed' || s.state === 'skipped')) {
      completeProject(project.id);
      return;
    }
    if (
      !stages.some((s) => s.state === 'running' || s.state === 'queued') &&
      stages.some((s) => s.state === 'needs_approval')
    ) {
      updateProject(project.id, { state: 'waiting_approval' });
    }
    eventBus.publish({ type: 'project.updated', projectId: project.id });
    return;
  }

  for (const next of runnable) {
    if (next.state === 'pending') {
      updateStage(next.id, { state: 'ready' });
    }
    if (project.auto_advance && project.state !== 'paused') {
      void runStage(project.id, next.id);
    }
  }
  if (!project.auto_advance || project.state === 'paused') {
    eventBus.publish({ type: 'project.updated', projectId: project.id });
  }
}

function buildDropboxFolderWebUrl(folderPath: string | null | undefined): string | null {
  const clean = String(folderPath || '')
    .replace(/^clients\//i, '')
    .replace(/^\/+|\/+$/g, '');
  if (!clean) return null;
  const encoded = clean
    .split('/')
    .map((seg) => encodeURIComponent(seg))
    .join('/');
  return `https://www.dropbox.com/home/Yueh%20Team%20Folder/Clients/${encoded}`;
}

function buildProjectDeliveryPackage(
  project: ProjectRecord,
  stages: StageRecord[]
): {
  body: string;
  rawBody: string;
  folderPath: string | null;
  dropboxUrl: string | null;
  liveLinks: Array<{ label: string; url: string }>;
  haceLinks: Array<{ email: string; url: string }>;
} {
  const seenFiles = new Map<string, ReturnType<typeof resolveStageDeliverables>[number]>();
  const seenUrls = new Set<string>();
  const liveLinks: Array<{ label: string; url: string }> = [];
  const haceLinks: Array<{ email: string; url: string }> = [];
  const seenHace = new Set<string>();
  const verifiedExports: string[] = [];
  const shortExportSpecs = new Map<string, string>();

  const isStagingOrDeliverableHost = (url: string): boolean => {
    try {
      const host = new URL(url).hostname.toLowerCase();
      return /(vercel\.app|netlify\.app|webflow\.io|pages\.dev|figma\.com|docs\.google\.com|drive\.google\.com|loom\.com|github\.com|framer\.website)$/.test(
        host
      );
    } catch {
      return false;
    }
  };

  for (let i = stages.length - 1; i >= 0; i--) {
    const st = stages[i];
    if (st.export_check) {
      verifiedExports.push(formatExportCheckSummary(st.export_check));
      const ec = st.export_check;
      const specParts: string[] = [];
      if (ec.width && ec.height) specParts.push(`${ec.width}×${ec.height}`);
      if (ec.fps) specParts.push(`${Math.round(ec.fps)}fps`);
      if (ec.duration_sec) specParts.push(`${Math.round(ec.duration_sec)}s`);
      if (ec.file_name && specParts.length > 0 && !shortExportSpecs.has(ec.file_name)) {
        shortExportSpecs.set(ec.file_name, specParts.join(' · '));
      }
    }
    for (const f of resolveStageDeliverables(project, st)) {
      if (f.kind === 'folder') continue;
      if (!seenFiles.has(f.relPath)) seenFiles.set(f.relPath, f);
    }
    for (const art of st.artifacts || []) {
      const url = art.url?.trim();
      if (url && /^https?:\/\//i.test(url) && !/localhost|127\.0\.0\.1/i.test(url) && !seenUrls.has(url)) {
        seenUrls.add(url);
        liveLinks.push({ label: art.name || url, url });
      }
    }
    const summaryUrls = String(st.output_summary || '').match(/https?:\/\/[^\s<>"')\]]+/gi) || [];
    for (const raw of summaryUrls) {
      const url = raw.replace(/[.,);:]+$/, '');
      if (
        !/localhost|127\.0\.0\.1|review\.hace\.cloud/i.test(url) &&
        isStagingOrDeliverableHost(url) &&
        !seenUrls.has(url) &&
        liveLinks.length < 6
      ) {
        seenUrls.add(url);
        try {
          const host = new URL(url).hostname.replace(/^www\./, '');
          liveLinks.push({ label: host, url });
        } catch {
          liveLinks.push({ label: url, url });
        }
      }
    }
    // Keep only the latest stage that has a Hace review (most recent round first)
    if (haceLinks.length === 0) {
      const stageRevs = listHaceReviewsForStage(st.id);
      const latestRev = stageRevs[0];
      if (latestRev) {
        for (const l of latestRev.links || []) {
          if (l.url && !seenHace.has(l.url) && haceLinks.length < 2) {
            seenHace.add(l.url);
            haceLinks.push({ email: l.email || 'Hace', url: l.url });
          }
        }
      }
    }
  }

  const folderPath = project.folder_path || null;
  const usingStudioDrive = isRelayUsingStudioDrive();
  const dropboxUrl = usingStudioDrive ? null : buildDropboxFolderWebUrl(folderPath);
  const driveLinks = listDeliveryLinksForProject(folderPath, 8);
  const hasFinalNonAnimaticVideo = driveLinks.some(
    (d) => /\.(mp4|mov|webm)$/i.test(d.name) && !/animatic|rough|draft/i.test(d.name)
  );
  const isIntermediateStageHtml = (name: string): boolean =>
    /^(?:stage|animatic-stage|styleframes|board|reference)\.html$/i.test(name);
  for (const dl of driveLinks) {
    if (hasFinalNonAnimaticVideo && isIntermediateStageHtml(dl.name)) continue;
    if (hasFinalNonAnimaticVideo && /animatic|rough|draft/i.test(dl.name) && /\.(mp4|mov|webm)$/i.test(dl.name)) {
      continue;
    }
    if (hasFinalNonAnimaticVideo && /^index\.html$/i.test(dl.name) && /\/0[1-3]-/i.test(dl.rel_path)) {
      continue;
    }
    if (!seenUrls.has(dl.url) && liveLinks.length < 8) {
      seenUrls.add(dl.url);
      liveLinks.push({ label: dl.name, url: dl.url });
    }
  }

  const isClientDeliverable = (relPath: string, name: string): boolean => {
    const p = relPath.toLowerCase();
    const base = name.toLowerCase();
    if (/(^|\/)(qa|review-frames|frames|screenshots|source|_working|_archive|tmp)(\/|$)/.test(p)) {
      return false;
    }
    if (
      /^(hace\.json|status\.md|report\.md|direction\.md|brief\.md|asset-inventory\.md|beat-sheet\.md|storyboard\.md|stage\.html|animatic-stage\.html|styleframes\.html|board\.html|reference\.html|dense-strip\..*|sheet\.jpg|strip-.*\.jpg|frame-.*\.png)$/.test(
        base
      )
    ) {
      return false;
    }
    if (hasFinalNonAnimaticVideo && /animatic|rough|draft/.test(base) && /\.(mp4|mov|webm)$/.test(base)) {
      return false;
    }
    if (hasFinalNonAnimaticVideo && /^index\.html$/.test(base) && /\/0[1-3]-/.test(p)) {
      return false;
    }
    return true;
  };

  // Surface final media, copy, PDFs, and key docs first
  const priorityScore = (name: string): number => {
    const ext = path.extname(name).toLowerCase();
    if (['.mp4', '.mov', '.webm'].includes(ext)) return 0;
    if (['.pdf', '.pptx', '.docx', '.xlsx'].includes(ext)) return 1;
    if (ext === '.md' && /copy|caption|script|final|post/i.test(name)) return 2;
    if (['.html', '.htm'].includes(ext)) return 3;
    if (['.png', '.jpg', '.jpeg', '.webp', '.svg'].includes(ext)) return 4;
    if (/^(skill|status|readme)\.md$/i.test(name)) return 5;
    return 6;
  };
  const allRankedFiles = [...seenFiles.values()].sort((a, b) => priorityScore(a.name) - priorityScore(b.name));
  const clientFiles = allRankedFiles
    .filter((f) => isClientDeliverable(f.relPath, f.name))
    .slice(0, 6);

  // Clean, human-first body (used by both Relay desktop and Yueh on phone)
  const cleanLines: string[] = [
    `All ${stages.length} stage${stages.length === 1 ? '' : 's'} are complete.`,
  ];
  if (clientFiles.length > 0) {
    cleanLines.push(
      '',
      'Final deliverables:',
      ...clientFiles.map((f) => {
        const spec = shortExportSpecs.get(f.name);
        return spec ? `- ${f.name} (${spec})` : `- ${f.name}`;
      })
    );
  }
  const shortPublicLinks = liveLinks.filter(
    (l) => !/r2\.cloudflarestorage\.com|X-Amz-Signature=/i.test(l.url)
  );
  if (shortPublicLinks.length > 0) {
    cleanLines.push('', 'Links:', ...shortPublicLinks.map((l) => `- ${l.label}: ${l.url}`));
  }

  // Full technical details tucked behind "View full technical details"
  const rawLines: string[] = [
    `All ${stages.length} stage${stages.length === 1 ? '' : 's'} are approved and complete.`,
  ];
  if (usingStudioDrive && folderPath) {
    rawLines.push('', `Studio Drive folder: ~/Studio/Clients/${folderPath}`);
  } else if (dropboxUrl && folderPath) {
    rawLines.push('', `Dropbox folder: Clients/${folderPath}`, dropboxUrl);
  } else if (folderPath) {
    rawLines.push('', `Dropbox folder: Clients/${folderPath}`);
  }
  if (verifiedExports.length > 0) {
    rawLines.push('', 'Verified exports:', ...verifiedExports.slice(0, 4).map((x) => `- ${x}`));
  }
  if (allRankedFiles.length > 0) {
    rawLines.push(
      '',
      `All project files (${seenFiles.size} total):`,
      ...allRankedFiles.slice(0, 20).map((f) => `- Clients/${f.relPath}`)
    );
  }

  return {
    body: cleanLines.join('\n'),
    rawBody: rawLines.join('\n'),
    folderPath,
    dropboxUrl,
    liveLinks,
    haceLinks,
  };
}

export function completeProject(projectId: string): void {
  const project = getProject(projectId);
  if (!project) return;
  for (const wid of withdrawWaitingItemsForProject(project.id)) {
    eventBus.publish({ type: 'item.updated', itemId: wid });
  }
  updateProject(project.id, { state: 'completed' });
  const stages = listStages(project.id);
  const delivery = buildProjectDeliveryPackage(project, stages);

  const deliveryItem = createNeedsYouItem({
    project_id: project.id,
    stage_id: null,
    kind: 'agent_ask',
    title: `Delivered: ${project.title}`,
    body: delivery.body,
    risk: 'low',
    machine: os.hostname(),
    options: [{ id: 'dismiss', label: 'Done', style: 'primary' }],
    answer_mode: 'phone',
    expires_at: hoursFromNowIso(168),
    meta: {
      delivery_summary: true,
      wake_agent: false,
      raw_body: delivery.rawBody,
      folder_path: delivery.folderPath,
      dropbox_url: delivery.dropboxUrl,
      live_links: delivery.liveLinks,
      hace_links: delivery.haceLinks,
    },
    stages: stagesToYuehSummary(stages),
  });
  eventBus.publish({ type: 'item.updated', itemId: deliveryItem.id });

  logActivity('orchestrator', 'project.completed', 'Finished the project and delivered final assets to Needs you.', project.id);
  eventBus.publish({ type: 'project.updated', projectId: project.id });
  const completedProject = getProjectWithStages(project.id);
  if (completedProject) {
    try {
      writeProjectCloseoutToRecord(completedProject);
    } catch (err) {
      console.warn('[github-sync] project-record closeout skipped:', (err as Error).message);
    }
  }
  void dispatchWebhookEvent(
    'project.completed',
    { project: completedProject, delivery_item: deliveryItem },
    project.callback_url
  );
  notifyGatewayForProject(project, {
    status: 'completed',
    event_type: 'request.completed',
    progress_text: `Completed "${project.title}".`,
    hace_links: delivery.haceLinks.map((h) => ({ email: h.email, url: h.url, status: 'approved' })),
    deliverables: [
      ...delivery.liveLinks.map((l) => ({
        label: l.label,
        kind: /r2\.cloudflarestorage\.com|X-Amz-Signature=/i.test(l.url) ? 'download' : 'link',
        url: l.url,
      })),
      ...(delivery.folderPath
        ? [{ label: 'Studio Drive folder', kind: 'folder', rel_path: `Clients/${delivery.folderPath}` }]
        : []),
    ],
  });
}

export function approveStageManually(projectId: string, stageId: string): ProjectWithStages {
  const stage = getStage(stageId);
  if (!stage) throw new Error('Stage not found');
  for (const wid of withdrawWaitingItemsForStage(stage.id)) {
    eventBus.publish({ type: 'item.updated', itemId: wid });
  }
  updateStage(stage.id, { state: 'completed', completed_at: stage.completed_at || nowIso() });
  void closeOpenHaceReviewsForStage(stage.id, 'Approved directly in Relay');
  createStageDecisionInfoItem(projectId, stage, 'approved', 'relay');
  logActivity('luke', 'stage.approved', `Approved ${stage.title.toLowerCase()}.`, projectId);
  eventBus.publish({ type: 'project.updated', projectId });
  notifyGatewayForProject(getProject(projectId), {
    status: 'in_progress',
    event_type: 'request.in_progress',
    relay_stage_id: stage.id,
    progress_text: `Approved "${stage.title}".`,
  });
  advanceProjectPipeline(projectId);
  return getProjectWithStages(projectId)!;
}

export function skipStageManually(projectId: string, stageId: string): ProjectWithStages {
  const stage = getStage(stageId);
  if (!stage) throw new Error('Stage not found');
  for (const wid of withdrawWaitingItemsForStage(stage.id)) {
    eventBus.publish({ type: 'item.updated', itemId: wid });
  }
  updateStage(stage.id, { state: 'skipped', completed_at: nowIso() });
  void closeOpenHaceReviewsForStage(stage.id, 'Skipped in Relay');
  logActivity('luke', 'stage.skipped', `Skipped ${stage.title.toLowerCase()}.`, projectId);
  eventBus.publish({ type: 'project.updated', projectId });
  advanceProjectPipeline(projectId);
  return getProjectWithStages(projectId)!;
}

export async function handleNeedsYouAnswer(params: {
  itemId: string;
  option_id: string;
  text?: string;
  device?: string;
  answered_at?: string;
  nonce?: string;
  save_rule?: {
    scope?: 'studio' | 'client';
    client?: string;
    title?: string;
    body?: string;
    review_by?: string | null;
  };
}): Promise<
  | { ok: true; item: NeedsYouItem; project: ProjectWithStages | null }
  | { ok: false; code: number; error: string }
> {
  const recorded = recordAnswerWithNonce(params);
  if (!recorded.ok) return recorded;

  const item = recorded.item;
  logActivity(
    params.device === 'relay-web' || !params.device ? 'luke' : params.device,
    'approval.answered',
    item.kind === 'brief_approval' && params.option_id === 'approve'
      ? 'Approved the brief.'
      : `Answered ${item.title.toLowerCase()}.`,
    item.project_id,
    { itemId: item.id, option_id: params.option_id }
  );
  eventBus.publish({ type: 'item.updated', itemId: item.id });

  const project = item.project_id ? getProject(item.project_id) : null;

  // Optional opt-in rule promotion ("Save as studio rule" toggle on Needs You answer)
  if (params.save_rule && (params.save_rule.body?.trim() || params.text?.trim())) {
    const ruleBody = (params.save_rule.body || params.text || '').trim();
    const ruleScope = params.save_rule.scope === 'client' ? 'client' : 'studio';
    const ruleClient =
      ruleScope === 'client'
        ? (params.save_rule.client || project?.client || '').trim()
        : '';
    const ruleTitle =
      (params.save_rule.title || '').trim() ||
      (ruleBody.length > 64 ? `${ruleBody.slice(0, 61).trimEnd()}…` : ruleBody);
    const createdRule = createStudioRule({
      scope: ruleScope,
      client: ruleClient,
      title: ruleTitle,
      body: ruleBody,
      review_by: params.save_rule.review_by || null,
      source_item_id: item.id,
    });
    logActivity(
      'luke',
      'rule.created',
      `Saved ${createdRule.scope === 'client' ? `${createdRule.client} client` : 'studio'} rule: ${createdRule.title}`,
      item.project_id,
      { ruleId: createdRule.id, itemId: item.id }
    );
    try {
      mirrorRelayRulesToSkillsRepo(listStudioRules());
    } catch {
      // Non-fatal
    }
  }

  void dispatchWebhookEvent(
    'approval.answered',
    { item, option_id: params.option_id, text: params.text || null },
    project?.callback_url
  );

  const isCustomOption = params.option_id === 'other' || params.option_id === 'own';
  const trimmedAnswerText = params.text?.trim() || '';

  if (project) {
    if (item.kind === 'brief_approval') {
      if (params.option_id === 'approve') {
        if (trimmedAnswerText) {
          const updatedBrief: ProjectBrief | null = project.brief
            ? {
                ...project.brief,
                preflight_answers: trimmedAnswerText,
                notes: project.brief.notes
                  ? `${project.brief.notes}\n\nPre-flight answers from Luke:\n${trimmedAnswerText}`
                  : `Pre-flight answers from Luke:\n${trimmedAnswerText}`,
              }
            : null;
          if (updatedBrief) {
            updateProject(project.id, { brief: updatedBrief });
          }
          const firstStage = listStages(project.id).find(
            (s) => s.state === 'pending' || s.state === 'ready'
          );
          if (firstStage) {
            queuedStageFeedback.set(
              firstStage.id,
              `Pre-flight inputs from Luke before Stage 1:\n${trimmedAnswerText}`
            );
          }
          updateProject(project.id, { state: 'in_progress' });
          void (async () => {
            await syncPendingPlanFromFeedback(project.id, trimmedAnswerText, 'Pre-flight answers');
            await startProjectPipeline(project.id);
          })().catch((err) => {
            console.error(`[orchestrator] startProjectPipeline failed for ${project.id}:`, err);
          });
        } else {
          updateProject(project.id, { state: 'in_progress' });
          void startProjectPipeline(project.id).catch((err) => {
            console.error(`[orchestrator] startProjectPipeline failed for ${project.id}:`, err);
          });
        }
      } else if (params.option_id === 'revise' || (isCustomOption && trimmedAnswerText)) {
        updateProject(project.id, { state: 'planning' });
        void planProject(
          project.id,
          trimmedAnswerText || 'Please refine the brief and stages.'
        ).catch((err) => {
          console.error(`[orchestrator] planProject failed for ${project.id}:`, err);
        });
      } else {
        updateProject(project.id, { state: 'paused' });
      }
    } else if (item.kind === 'stage_approval' && item.stage_id) {
      const targetStageId = item.stage_id;
      if (params.option_id === 'approve') {
        for (const wid of withdrawWaitingItemsForStage(targetStageId)) {
          eventBus.publish({ type: 'item.updated', itemId: wid });
        }
        updateStage(targetStageId, { state: 'completed', completed_at: nowIso() });
        void closeOpenHaceReviewsForStage(targetStageId, 'Approved directly in Relay');
        updateProject(project.id, { state: 'in_progress' });
        if (trimmedAnswerText) {
          void (async () => {
            await syncPendingPlanFromFeedback(project.id, trimmedAnswerText, item.title);
            advanceProjectPipeline(project.id);
          })();
        } else {
          advanceProjectPipeline(project.id);
        }
      } else if (params.option_id === 'revise' || (isCustomOption && trimmedAnswerText)) {
        const targetStage = getStage(targetStageId);
        const reviewNote = targetStage?.review_summary?.trim() || '';
        const itemMeta = (item.meta || {}) as {
          client_hace_feedback?: unknown;
          hace_feedback?: unknown;
        };
        const clientHaceFeedback =
          typeof itemMeta.client_hace_feedback === 'string'
            ? itemMeta.client_hace_feedback.trim()
            : '';
        const storedHaceFeedback =
          typeof itemMeta.hace_feedback === 'string'
            ? itemMeta.hace_feedback.trim()
            : /^Hace review reached \d+ rounds:/i.test(item.title) && item.body?.trim()
              ? item.body.trim()
              : '';
        const effectiveHaceFeedback = storedHaceFeedback || clientHaceFeedback;
        // Fresh auto-fix budget for this manual revision cycle so Relay resolves minor reviewer follow-ups before paging Luke again
        stageAutoFixCycleCounts.delete(targetStageId);
        const baseRevisionParts: string[] = [];
        if (trimmedAnswerText) baseRevisionParts.push(`Luke's direction:\n${trimmedAnswerText}`);
        if (storedHaceFeedback) {
          baseRevisionParts.push(`Feedback from Hace to address:\n${storedHaceFeedback}`);
        } else if (clientHaceFeedback) {
          baseRevisionParts.push(`Approved client feedback from Hace to address:\n${clientHaceFeedback}`);
        } else if (reviewNote) {
          baseRevisionParts.push(`Independent review findings to address:\n${reviewNote}`);
        }
        const revisionText =
          baseRevisionParts.length > 0
            ? baseRevisionParts.join('\n\n')
            : 'Luke requested revisions.';
        if (trimmedAnswerText || effectiveHaceFeedback) {
          void (async () => {
            try {
              await syncPendingPlanFromFeedback(
                project.id,
                [trimmedAnswerText, effectiveHaceFeedback].filter(Boolean).join('\n\n'),
                item.title,
                {
                  includeStageId: targetStageId,
                }
              );
            } catch (err) {
              console.warn('[orchestrator] syncPendingPlanFromFeedback failed before redo:', (err as Error).message);
            }
            await runStage(project.id, targetStageId, revisionText);
          })();
        } else {
          void runStage(project.id, targetStageId, revisionText);
        }
      } else {
        updateProject(project.id, { state: 'paused' });
      }
    } else if (item.kind === 'stage_failed' && item.stage_id) {
      const targetStageId = item.stage_id;
      if (params.option_id === 'retry' || (isCustomOption && trimmedAnswerText)) {
        // Cancel any hung live task still registered for this stage so runStage cleanly re-dispatches
        if (workerHub.cancelStageTasks(targetStageId) > 0) {
          updateStage(targetStageId, { state: 'ready' });
        }
        if (trimmedAnswerText) {
          void (async () => {
            await syncPendingPlanFromFeedback(project.id, trimmedAnswerText, item.title, {
              includeStageId: targetStageId,
            });
            await runStage(project.id, targetStageId, trimmedAnswerText);
          })();
        } else {
          void runStage(project.id, targetStageId, undefined);
        }
      } else if (params.option_id === 'handoff_provider') {
        void runStageAlternateProvider(project.id, targetStageId, trimmedAnswerText || undefined);
      } else if (params.option_id === 'skip') {
        skipStageManually(project.id, targetStageId);
      } else {
        updateProject(project.id, { state: 'paused' });
      }
    } else if (item.kind === 'secret_ask' || item.kind === 'account_ask') {
      const stage = item.stage_id ? getStage(item.stage_id) : null;
      if (params.option_id === 'pause') {
        updateProject(project.id, { state: 'paused' });
      } else if (stage) {
        if (workerHub.cancelStageTasks(stage.id) > 0) {
          updateStage(stage.id, { state: 'ready' });
        }
        const feedback = trimmedAnswerText
          ? `Luke's reply to "${item.title}":\n${trimmedAnswerText}\n\nFollow Luke's direction above and continue this stage.`
          : `Luke completed the on-machine ${
              item.kind === 'account_ask' ? 'account sign-in' : 'credential setup'
            } for "${item.title}". Retry and complete this stage.`;
        void runStage(project.id, stage.id, feedback);
      } else {
        updateProject(project.id, { state: 'in_progress' });
        advanceProjectPipeline(project.id);
      }
    } else if (item.kind === 'agent_ask') {
      const itemMeta = (item.meta || {}) as { delivery_summary?: boolean };
      if (itemMeta.delivery_summary === true) {
        // Final delivery acknowledgment card: project is already completed; never re-open or re-run it
        return {
          ok: true,
          item,
          project: getProjectWithStages(project.id),
        };
      }
      const chosenOption = item.options.find((o) => o.id === params.option_id);
      const chosenLabel = isCustomOption
        ? trimmedAnswerText || 'Custom answer'
        : chosenOption?.label || params.option_id;
      const decisionFeedback = isCustomOption
        ? `Luke answered "${item.title}": ${chosenLabel}`
        : `Luke answered "${item.title}": ${chosenLabel}${trimmedAnswerText ? ` — ${trimmedAnswerText}` : ''}`;
      const stage = item.stage_id ? getStage(item.stage_id) : null;

      const isCustomHoldOrQuestion =
        isCustomOption && !customAnswerApprovesStage(trimmedAnswerText);

      const optionLabelAsksForChanges = /\b(ask for changes|request changes|with changes|revise|revision|redo|rework)\b/i.test(
        chosenOption?.label || ''
      );

      const shouldRerunStage =
        Boolean(stage) &&
        (params.option_id === 'revise' ||
          params.option_id === 'changes' ||
          params.option_id === 'redo' ||
          params.option_id === 'provide' ||
          params.option_id === 'retry' ||
          params.option_id === 'fix' ||
          params.option_id === 'rework' ||
          optionLabelAsksForChanges ||
          isCustomHoldOrQuestion ||
          stage?.review_status === 'blocked');

      if (params.option_id === 'pause') {
        updateProject(project.id, { state: 'paused' });
      } else if (shouldRerunStage && stage) {
        if (trimmedAnswerText) {
          void (async () => {
            await syncPendingPlanFromFeedback(project.id, trimmedAnswerText, item.title, {
              includeStageId: stage.id,
            });
            await runStage(project.id, stage.id, decisionFeedback);
          })();
        } else {
          void runStage(project.id, stage.id, decisionFeedback);
        }
      } else {
        const remainingAsks = stage
          ? listWaitingItemsForStage(stage.id, [
              'agent_ask',
              'secret_ask',
              'account_ask',
              'stage_approval',
            ])
          : [];
        if (remainingAsks.length === 0) {
          if (stage && stage.state === 'needs_approval') {
            updateStage(stage.id, { state: 'completed' });
          }
          if (!stage || stage.state !== 'running') {
            updateProject(project.id, { state: 'in_progress' });
            if (trimmedAnswerText) {
              void (async () => {
                await syncPendingPlanFromFeedback(project.id, trimmedAnswerText, item.title);
                advanceProjectPipeline(project.id);
              })();
            } else {
              advanceProjectPipeline(project.id);
            }
          }
        }
      }
    }
    eventBus.publish({ type: 'project.updated', projectId: project.id });
  }

  // Routine card answered from Needs you (Relay or Yueh): decision digest, failed, or missed
  if (
    handleRoutineNeedsYouAnswer(item, {
      option_id: params.option_id,
      answer_text: trimmedAnswerText,
    })
  ) {
    return {
      ok: true,
      item: getNeedsYouItem(item.id)!,
      project: item.project_id ? getProjectWithStages(item.project_id) : null,
    };
  }

  // Weekly Meta-Review card answered from Needs you (Relay or Yueh)
  const metaReview = (item.meta || {}) as { meta_review_proposal_ids?: string[] };
  if (Array.isArray(metaReview.meta_review_proposal_ids) && metaReview.meta_review_proposal_ids.length > 0) {
    if (params.option_id === 'approve_all') {
      for (const pid of metaReview.meta_review_proposal_ids) {
        approveMetaProposal(pid);
      }
    } else if (params.option_id === 'dismiss_all') {
      for (const pid of metaReview.meta_review_proposal_ids) {
        dismissMetaProposal(pid);
      }
    }
    return {
      ok: true,
      item: getNeedsYouItem(item.id)!,
      project: item.project_id ? getProjectWithStages(item.project_id) : null,
    };
  }

  // Helper computer / agent enrollment approval from Needs you (Relay or Yueh)
  const helperMeta = (item.meta || {}) as {
    helper_enroll_type?: 'computer' | 'agent';
    computer_id?: string;
    agent_id?: string;
    fingerprint?: string;
  };
  if (helperMeta.helper_enroll_type && helperMeta.computer_id && helperMeta.fingerprint) {
    if (params.option_id === 'approve') {
      if (helperMeta.helper_enroll_type === 'computer') {
        helperHubService.approveComputer(helperMeta.computer_id, helperMeta.fingerprint);
      } else if (helperMeta.helper_enroll_type === 'agent' && helperMeta.agent_id) {
        helperHubService.approveAgent(
          helperMeta.computer_id,
          helperMeta.agent_id,
          helperMeta.fingerprint
        );
      }
    }
    return {
      ok: true,
      item: getNeedsYouItem(item.id)!,
      project: item.project_id ? getProjectWithStages(item.project_id) : null,
    };
  }

  // Peer-to-peer delegation ask: Luke approved (or declined) an action request from one agent to another
  const delMeta = (item.meta || {}) as {
    delegation?: boolean;
    from_agent?: string;
    to_agent?: string;
    task_title?: string;
    task_prompt?: string;
    notify_sender?: boolean;
  };
  if (delMeta.delegation && delMeta.to_agent) {
    const toId = String(delMeta.to_agent).toLowerCase();
    const fromId = String(delMeta.from_agent || 'agent').toLowerCase();
    const fromName = getAgent(fromId)?.name || capitalize(fromId);
    const toName = getAgent(toId)?.name || capitalize(toId);
    const taskTitle = String(delMeta.task_title || item.title).trim();

    if (
      params.option_id === 'approve' ||
      params.option_id === 'approve_with_note' ||
      isCustomOption
    ) {
      const extraNote = trimmedAnswerText
        ? `\n\nAdditional direction from Luke:\n${trimmedAnswerText}`
        : '';
      const pingLine =
        delMeta.notify_sender !== false && fromId && fromId !== toId && getAgent(fromId)
          ? `\n\nWhen finished (or if blocked), send a short status summary back to ${fromName} via:\n  ~/.local/bin/yueh-helper msg send --to ${fromId} "<concise result>"`
          : '';
      const delegatedPrompt = `Delegated task requested by ${fromName} and approved by Luke:\nTitle: ${taskTitle}\n\n${
        String(delMeta.task_prompt || item.body).trim()
      }${extraNote}${pingLine}`;

      logActivity(
        'luke',
        'delegation.approved',
        `Approved ${fromName}'s delegation to ${toName}: ${taskTitle}.`,
        item.project_id || null
      );

      void startChatTurn({
        agent_id: toId,
        conversation_id: null,
        project_id: item.project_id || null,
        prompt: delegatedPrompt,
      });
    } else {
      logActivity(
        'luke',
        'delegation.declined',
        `Declined ${fromName}'s delegation to ${toName}: ${taskTitle}.`,
        item.project_id || null
      );
    }

    return {
      ok: true,
      item: getNeedsYouItem(item.id)!,
      project: item.project_id ? getProjectWithStages(item.project_id) : null,
    };
  }

  // Chat-originated or standalone-routine Needs-you ask: wake the agent with Luke's answer
  const meta = (item.meta || {}) as {
    agent_id?: string;
    conversation_id?: string | null;
    wake_agent?: boolean;
    source_turn_id?: string;
  };
  if (!item.stage_id && meta.agent_id && meta.wake_agent !== false) {
    if (params.option_id !== 'pause' && params.option_id !== 'dismiss') {
      const chosenOption = item.options.find((o) => o.id === params.option_id);
      const chosenLabel = isCustomOption
        ? trimmedAnswerText || 'Custom answer'
        : chosenOption?.label || params.option_id;
      const note = !isCustomOption && trimmedAnswerText ? ` — ${trimmedAnswerText}` : '';
      const followUpPrompt =
        item.kind === 'secret_ask' || item.kind === 'account_ask'
          ? `Luke completed the on-machine ${
              item.kind === 'account_ask' ? 'account sign-in' : 'credential setup'
            } for "${item.title}". Continue where you left off.`
          : `Luke answered "${item.title}": ${chosenLabel}${note}\n\nProceed with his decision.`;
      void startChatTurn({
        agent_id: meta.agent_id,
        conversation_id: meta.conversation_id || null,
        project_id: item.project_id || null,
        prompt: followUpPrompt,
      });
    }
  }

  return {
    ok: true,
    item: getNeedsYouItem(item.id)!,
    project: item.project_id ? getProjectWithStages(item.project_id) : null,
  };
}

function buildStageHandoffPrompt(
  project: ProjectRecord,
  stage: StageRecord,
  priorStages: StageRecord[],
  extraFeedback?: string
): string {
  const brief = project.brief;
  const agent = getAgent(stage.owner);
  const isOwnerOfInitiative =
    !project.initiative_owner || project.initiative_owner.toLowerCase() === stage.owner.toLowerCase();

  const parts: string[] = [
    `# Studio Stage Brief`,
    `Project: ${project.title} · Client: ${project.client || 'Internal'} · Type: ${project.initiative_type || 'project'}`,
    `Stage ${stage.position}: ${stage.title}`,
    `Risk Tier: Tier ${stage.risk_tier} · Role: ${stage.role} · Effort: ${stage.effort} · Attempt: ${stage.attempt_count}/${stage.max_attempts}`,
  ];

  if (project.folder_path || project.client) {
    const clientFolderRel = extractClientFolderFromProjectPath(project.folder_path, project.client);
    parts.push(
      ``,
      `## Shared Clients Workspace`,
      `- Client folder: ${clientFolderRel} (read Clients/${clientFolderRel}/Context/Client-Brief.md before starting)`,
      ...(project.folder_path
        ? [`- Initiative path: ${project.folder_path}/ (read STATUS.md and dated notes in Context/)`]
        : []),
      `- Single-owner rule: ${
        isOwnerOfInitiative
          ? `You are the initiative owner — update STATUS.md when state or next action changes.`
          : `${capitalize(project.initiative_owner || 'the owner')} owns STATUS.md. Do NOT edit STATUS.md directly; leave a dated handoff note in Context/ (e.g. YYYY-MM-DD-${capitalize(stage.owner)}-<topic>.md).`
      }`,
      ...(agent?.memory_dir ? [`- Your permanent memory: ${agent.memory_dir}/ (MEMORY.md is the index).`] : []),
      ...(agent?.handoffs_dir
        ? [`- Briefs for other agents go in: ${agent.handoffs_dir}/<Client>-<Topic>-Brief.md (never outbox/).`]
        : [])
    );
  }

  const effectiveWriteScope = normalizeStageWriteScope(
    project,
    stage.write_scope,
    stage.position,
    slugify(stage.title || stage.owner || 'stage')
  );
  const usingStudioDrive = isRelayUsingStudioDrive();
  parts.push(
    ``,
    `## 1. Goal`,
    stage.description,
    ``,
    `## 2. Write Scope`,
    usingStudioDrive
      ? effectiveWriteScope
        ? `Primary write scope: ${effectiveWriteScope} (inside your synced Studio Drive Clients folder at $RELAY_CLIENTS_DIR — ~/Studio/Clients. Write ONLY inside $RELAY_CLIENTS_DIR and NEVER to Dropbox; keep changes scoped cleanly and skip any folder starting with "_").`
        : `Work inside your synced Studio Drive Clients folder ($RELAY_CLIENTS_DIR — ~/Studio/Clients) in your domain scope. Never save deliverables to Dropbox, and skip any folder starting with "_".`
      : effectiveWriteScope
        ? `Primary write scope: ${effectiveWriteScope} (inside your synced Dropbox Clients folder at $RELAY_CLIENTS_DIR — keep changes scoped cleanly and skip any folder starting with "_").`
        : `Work inside the shared Dropbox Clients folder ($RELAY_CLIENTS_DIR) in your domain scope (skip any folder starting with "_").`,
    ...(project.folder_path
      ? [
          usingStudioDrive
            ? `- Review & final deliverables in Studio Drive: Save ONLY review round packages (Hace HTML boards with web-sized assets, review MP4 cuts, screenshots, docs) and final deliverables inside $RELAY_CLIENTS_DIR under ${effectiveWriteScope} (NEVER in Dropbox), and list their Clients/... paths in your summary so Relay can verify and publish them to Hace. Keep heavy working media (raw footage, ProRes intermediates, frame PNG sequences, Blender caches, and raw multitrack WAV stems) on local storage (such as Adam-Media), never in Studio Drive.`
            : `- Review & final deliverables in Dropbox: Save ONLY review round packages (Hace HTML boards with web-sized assets, review MP4 cuts, screenshots, docs) and final deliverables inside Dropbox under ${effectiveWriteScope}, and list their Clients/... paths in your summary so Relay can verify and publish them to Hace. Keep heavy working media (raw footage, ProRes intermediates, frame PNG sequences, Blender caches, and raw multitrack WAV stems) on local storage (such as Adam-Media), never in Dropbox.`,
        ]
      : []),
    ``,
    `## 3. Deliverables & Acceptance Checks`,
    ...(stage.deliverables.length
      ? stage.deliverables.map((d) => `- ${d}`)
      : ['- Complete the stage deliverables in the shared Clients folder.'])
  );

  if (brief) {
    parts.push(
      ``,
      `### Project Requirements`,
      ...brief.requirements.map((r) => `- ${r}`),
      ``,
      `### What Success Looks Like`,
      ...brief.success_criteria.map((c) => `- ${c}`)
    );
    if (brief.preflight_answers?.trim()) {
      parts.push(``, `### Pre-Flight Inputs from Luke`, brief.preflight_answers.trim());
    }
  } else if (project.direction) {
    parts.push(``, `### Original Direction`, project.direction);
  }

  const activeRules = listActiveRulesForProject(project.client);
  if (activeRules.length > 0) {
    parts.push(
      ``,
      `### Studio & Client Rules (Always Honor)`,
      ...activeRules.map(
        (r) => `- [${r.scope === 'client' ? `Client: ${r.client}` : 'Studio'}] ${r.title}: ${r.body}`
      )
    );
  }

  parts.push(
    ``,
    `### Feedback Scope & Memory Hygiene`,
    `- Scope feedback locally: Treat revision notes, Hace comments, and Luke's replies on this project as specific to THIS deliverable — never overcorrect or generalize a one-off tweak into a universal law unless it is explicitly listed under Studio & Client Rules above.`,
    `- Keep permanent memory clean: Log project decisions in this project's STATUS.md / Context/ folder. Only write verified environment, path, or tool/CLI facts to MEMORY.md — never write one-off creative or project-specific feedback into MEMORY.md.`,
    `- Principles over rigidity: When writing or applying a reusable skill, use clear pass/fail exit criteria and note exceptions — never hardcode project-specific names, temporary paths, or padded review round counts from a single run.`
  );

  if (
    /\b(concept|direction|storyboard|animatic|proof|rough\s+cut|wireframe|prototype|sketch|mood\s*board)\b/i.test(
      `${stage.title}\n${stage.description}`
    )
  ) {
    parts.push(
      ``,
      `### Creative Draft Speed vs. Final Polish`,
      `- Get a watchable/viewable draft in front of Luke quickly (~15 to 30 minutes) before sinking hours into final-quality polish.`,
      `- For animatics, proofs, and rough cuts: use fast preview rendering (Blender EEVEE/Workbench, low-sample/half-res proxy, or \`render.mjs --draft\`). Skip full Cycles batch renders, ProRes proxy encodes, and DaVinci Resolve conforms until the final master stage after Luke approves the rough cut (exception: one short look-dev still or clip when shader/lighting look-dev is the explicit goal).`,
      `- Cap internal pre-delivery self-checks to at most 1 quick pass (fix obvious broken frames, crashes, or continuity jumps), then let Luke review in Hace. Do NOT run 3 internal multi-model re-render loops before Luke has reacted.`
    );
  }

  if (
    /\b(render|motion|animation|video|explainer|reel|storyboard|animatic|screenshot|capture)\b/i.test(
      `${stage.title}\n${stage.description}\n${(stage.deliverables || []).join('\n')}`
    )
  ) {
    parts.push(
      ``,
      `### Shared Video Renderer (Use Instead of Writing a New Renderer)`,
      `- Call: \`node ~/Developer/skills/skills/video-production/scripts/render.mjs <page.html> --out <file> --job "$RELAY_TASK_ID" --log <file.jsonl>\` (respects \`STUDIO_RENDER_WORKERS\` automatically).`,
      `- Exit \`75\` means the same output is already rendering: wait 20 seconds and retry (do not treat as a failure).`,
      `- Exit \`130\` means stopped cleanly: re-run the exact same command to resume from finished frames.`,
      `- Exit \`2\` means bad options, missing tool, or sandbox block: stop and report the exact error.`
    );
  }

  if (isPaidGenerationStage(stage)) {
    parts.push(
      ``,
      `### Paid External API Safety (Required)`,
      `- Before calling any paid external API (ElevenLabs, Kling, Artlist, Runway, etc.), check whether the target output file already exists and is non-empty on disk.`,
      `- Reuse existing valid generated files instead of regenerating them, unless Luke explicitly asked to replace a specific clip or voiceover take.`
    );
  }

  if (project.team_overrides) {
    parts.push(``, `## Team Overrides`, project.team_overrides);
  }

  if (project.links.length > 0) {
    parts.push(``, `## Reference Links`, ...project.links.map((l) => `- ${l}`));
  }

  if (project.attachments && project.attachments.length > 0) {
    parts.push(
      ``,
      `## Context Files`,
      ...project.attachments.map((att) =>
        project.folder_path
          ? `- Clients/${project.folder_path}/Context/${att.name}`
          : `- ${att.name}`
      )
    );
  }

  if (priorStages.length > 0) {
    parts.push(
      ``,
      `## 4. Upstream Dependencies (Completed)`,
      `(Compact handoffs — read the listed artifact files directly when you need full detail. Every prior stage marked "Independent review: PASSED" is already verified by Relay's independent reviewer; trust that verdict, do NOT re-audit completed stages, and do NOT block on stale markdown notes written before Relay's review ran.)`
    );
    for (const ps of priorStages) {
      const reviewTag =
        ps.review_status === 'passed'
          ? ` — Independent review: PASSED${ps.reviewer_provider ? ` (${ps.reviewer_provider})` : ''}`
          : ps.review_status === 'blocked'
            ? ' — Independent review: CHANGES REQUESTED'
            : '';
      parts.push(`### ${ps.position}. ${ps.title} (${capitalize(ps.owner)}${reviewTag})`);
      parts.push(compactUpstreamSummary(ps.output_summary));
      if (ps.review_status === 'passed' && ps.review_summary) {
        const firstLine = ps.review_summary.split('\n').map((l) => l.trim()).find(Boolean) || '';
        if (firstLine) {
          parts.push(`Relay reviewer verdict: ${firstLine.slice(0, 220)}`);
        }
      }
      if (ps.artifacts.length > 0) {
        parts.push(
          'Artifacts: ' +
            ps.artifacts.map((a) => `${a.name}${a.path ? ` (${a.path})` : ''}`).join(', ')
        );
      }
    }
  }

  const priorDecisions = listAnsweredDecisionsForProject(project.id);
  if (priorDecisions.length > 0) {
    parts.push(``, `## Decisions from Luke`);
    for (const decision of priorDecisions) {
      if (decision.answered_option_id === 'other' || decision.answered_option_id === 'own') {
        parts.push(`- ${decision.title}: **${decision.answered_text || 'Custom answer'}**`);
      } else {
        const optLabel =
          decision.options.find((o) => o.id === decision.answered_option_id)?.label ||
          decision.answered_option_id ||
          'Answered';
        const note = decision.answered_text ? ` — Note: ${decision.answered_text}` : '';
        parts.push(`- ${decision.title}: **${optLabel}**${note}`);
      }
    }
  }

  if (extraFeedback) {
    parts.push(``, `## Feedback / Raw Evidence for This Attempt`, extraFeedback);
  }

  const hubPort = Number(process.env.PORT || 4181);
  const hubTailscaleUrl = helperHubService.getTailscaleBaseUrl();
  const helperWsUrl = helperHubService.getWsUrl(hubPort);
  const onlineList = listAgents()
    .filter((a) => a.status !== 'offline' || a.run_on_hub)
    .map((a) => `${a.name} (${a.title}${a.machine_name ? `, ${a.machine_name}` : ''})`)
    .join(', ');

  const allProjectStages = listStages(project.id);
  const isFinalProjectStage =
    allProjectStages.length > 0 &&
    stage.position >= allProjectStages.reduce((m, s) => Math.max(m, s.position), 0);
  const isHumanReviewStage = Boolean(stage.requires_approval || isFinalProjectStage);
  const isVisualStage =
    isHumanReviewStage &&
    (stage.owner === 'adam' ||
      stage.role === 'multimodal' ||
      /(design|concept|ui|page|site|website|landing|brand|demo|prototype|visual|banner|layout|video|film|animatic|rough\s+cut|storyboard|mood\s*board|motion|animation|brief|audit|research)/i.test(
        `${stage.title} ${stage.description}`
      ));

  parts.push(
    ``,
    `## Studio Hub Facts (live)`,
    ...(hubTailscaleUrl ? [`- Relay Tailscale HTTPS URL: ${hubTailscaleUrl}`] : []),
    `- Helper WebSocket endpoint: ${helperWsUrl} (mounted alongside /v0/computers, /v0/revocations, /v0/keys, /v0/usage)`,
    `- Live hub info JSON: GET /worker/hub-info (with your worker bearer token)`,
    ...(onlineList ? [`- Online agents: ${onlineList}`] : []),
    ...(!isHumanReviewStage
      ? [
          ``,
          `## Internal Handoff Stage (No Hace Review)`,
          `- This is an internal stage feeding the next agent (\`requires_approval: false\`). Write clean Markdown, data, or code files in your write scope for the next stage.`,
          `- Do NOT create a Hace review HTML page or \`hace.json\` unless this stage's deliverables explicitly require an HTML file.`,
        ]
      : []),
    ...(isVisualStage
      ? [
          ``,
          `## Building Visual Work for Hace Review (Path B — https://hace.cloud/docs/api)`,
          `- Pick the right shape and declare it in \`hace.json\` inside your stage output folder:`,
          `  - Website / landing page / clickable prototype (leave \`canvases\` out): \`{"type":"web","entry":"index.html","exclude":["_archive","source"]}\` — one responsive HTML file per page, relative links (\`about.html\`, never \`/about\`), no server-rewrite router. Hace shows it in a 1440×900 / 390×844 browser window.`,
          `  - Separate pieces to compare (mood boards, app screens, ad sizes, social posts): \`{"type":"web","entry":"boards/01.html","canvases":[{"page_id":"boards","page_title":"Mood boards","canvas_id":"01","title":"Direction 01","file":"boards/01.html","width":1440}]}\` — one HTML file per board with its real width (and height if fixed). Hace shows all boards side by side with zoom.`,
          `  - One video or animation (up to 50 GB, no HTML page): \`{"type":"video","file":"your-cut.mp4"}\`.`,
          `  - Document (brief, spec, audit, research): clean, plain HTML page (light paper default, readable type, simple jump links, straight into headings/tables/images) or PDF/DOCX attachment.`,
          `- Do not build your own gallery, page switcher, device frame, fake browser window, dark showcase portal, hero banner, KPI stat cards, or "Switch to Light" topbar — Hace provides the review chrome.`,
          `- Self-contained builds only: local files and relative \`fetch()\` (e.g. local JSON) are allowed; all external URLs (CDN scripts, Google Fonts, remote images, embeds, external APIs), form submits, iframes, \`eval\`, and WebAssembly are blocked. External \`<a href>\` links are fine. Relay enforces \`on_missing: "block"\` and rejects broken builds automatically.`,
          `- Between rounds, keep filenames, board ids (\`page_id\`, \`canvas_id\`), class names, and element IDs unchanged so pinned comments stay anchored. Keep web preview files <= 25 MB each and <= 50 MB total.`,
          `- Full guide: ~/Developer/skills/skills/hace-for-relay/SKILL.md.`,
        ]
      : []),
    ``,
    `## 5. Limits, Approvals & Reply Format`,
    `- Use your own domain expertise, local agent folder, skills repo (~/Developer/skills/skills/), standing rules (~/Developer/skills/rules/RULES.md), and shared Clients folder.`,
    `- Approvals: routine decisions inside the brief, permissions and budget are yours. Sends, posts, spend, anything a client sees, and Amply OS deletes/money/access changes require Luke's approval first.`,
    `- Asking Luke for a blocking decision (pauses the pipeline before the next stage runs): ONLY emit \`RELAY_ASK_JSON:\` for (1) real taste/creative choices (picking a direction, approving rough cut or visual proof), (2) missing credentials/access or paid external spend, or (3) irreversible public actions (production deploy, DNS switch, client delivery). NEVER interrupt Luke for local engineering or process choices you can safely solve yourself (such as working from a clean local scratch copy when a folder has no git repo, picking a temp folder, or asking to re-check a prior stage Relay already marked PASSED). Format as a single line starting with \`RELAY_ASK_JSON:\`:`,
    `  RELAY_ASK_JSON:{"title":"Short decision title","body":"Concise context, recommendation, and trade-offs.","options":[{"id":"confirm","label":"Confirm recommendation","style":"primary"},{"id":"revise","label":"Ask for changes","style":"default","input":{"type":"text","label":"What should change?","required":true}},{"id":"pause","label":"Pause project","style":"destructive"}]}`,
    `  Include \`"input":{"type":"text","label":"...","required":true}\` on any option where Luke needs to write changes or a reply. Relay will hold the next stage, send the question to Luke's Needs you inbox (and Yueh), and pass his decision and text into the next stage automatically. Only emit \`RELAY_ASK_JSON:\` when a real decision from Luke is needed before the next stage runs.`,
    `- Requesting a missing credential, API key, or account sign-in (NEVER ask Luke to paste a secret or token into chat or Needs you): emit \`RELAY_ASK_JSON:\` with \`"kind":"secret"\` (for API keys/tokens) or \`"kind":"account"\` (for CLI/OAuth logins like \`gh auth login\` or \`vercel login\`) and numbered \`"steps"\` explaining where to place it on your Mac:`,
    `  RELAY_ASK_JSON:{"kind":"secret","title":"Add Vercel token on ${agent?.machine_name || capitalize(stage.owner)}","body":"Needed to deploy staging previews.","steps":["Screen Share or SSH into ${agent?.machine_name || capitalize(stage.owner)}","Run: vercel login (or place VERCEL_TOKEN in a chmod 600 .env file outside Dropbox)"]}`,
    `- Asking another studio agent (\`bob\`, \`cami\`, \`adam\`, \`zach\`, \`lucy\`): for read-only questions, reviews, or status checks, run \`~/.local/bin/yueh-helper msg send --to <agent_id> "Concise question with project/file context"\` and read their reply via \`~/.relay-worker/relay-ask thread <thread_id> --wait 45\`. Check prior sent/received messages with \`~/.relay-worker/relay-ask messages --with <agent_id>\` before saying no record exists. NEVER ask an agent to do work via \`msg send\`. To hand off real work (video exports, edits, copy, builds, deploys), run \`~/.relay-worker/relay-ask delegate --to <agent_id> --title "Short title" --prompt "Full instructions"\` — low-risk internal studio work inside ~/Studio/Clients auto-starts immediately on the target agent and pings you back when done; external publishing, deploys, paid API spend, or credential/system changes automatically route to Luke for 1-tap phone approval. Never run \`msg take\` manually, and never send secrets. Guide: ~/Developer/skills/skills/agent-messaging/SKILL.md.`,
    `  Relay will pause the stage, show Luke an on-machine checklist with no secret text box, and automatically retry this stage once he confirms it is in place.`,
    `- Do not touch files outside your write scope, edit template folders starting with "_", or commit secrets.`,
    `- Conserve credits: Relay is the orchestrator for this project. Implement this stage directly yourself. Do NOT spawn Opus subagents, do NOT run multi-round internal review loops (Relay handles cross-provider review), and if you ever spawn a helper for an independent non-overlapping task, wait for ALL background work to finish and merge before sending your final reply.`,
    `- Stop and report a blocker if requirements or authorization are missing.`,
    stage.risk_tier === 2
      ? `- Reply with: summary, exact test/check commands and their actual results, checks not run, shortcuts taken, file paths/artifacts, and remaining risks.`
      : `- Reply with: concise summary, verification results, shortcuts taken (if any), and file paths/handoff notes for the next agent.`
  );

  return parts.join('\n');
}

// Section 5 Escalation: hand off failed stage to an alternate provider with raw error evidence
export async function runStageAlternateProvider(
  projectId: string,
  stageId: string,
  note?: string
): Promise<StageRecord> {
  const project = getProject(projectId);
  const stage = getStage(stageId);
  if (!project || !stage) throw new Error('Project or stage not found');

  const alt = pickIndependentReviewerProvider(stage.author_provider);
  if (!alt) {
    return runStage(
      projectId,
      stageId,
      `${note ? note + '\n' : ''}No alternate provider API key configured; retrying with fresh attempt.`
    );
  }

  const nextAttempt = stage.attempt_count + 1;
  updateProject(project.id, { state: 'in_progress' });
  notifyGatewayForProject(project, {
    status: 'in_progress',
    event_type: 'request.in_progress',
    relay_stage_id: stage.id,
    progress_text: `Running "${stage.title}" on ${agentDisplayName(stage.owner)}.`,
  });
  updateStage(stage.id, {
    state: 'running',
    attempt_count: nextAttempt,
    author_provider: alt.provider,
    error_message: null,
    started_at: nowIso(),
    live_log:
      stage.live_log +
      `\n[escalation] Handing off to alternate provider ${alt.provider} (${alt.model}) with raw error evidence...\n`,
  });
  eventBus.publish({ type: 'project.updated', projectId: project.id });

  const priorStages = listStages(project.id).filter(
    (s) => s.position < stage.position && (s.state === 'completed' || s.output_summary)
  );
  const rawEvidence = `Previous provider (${stage.author_provider || 'unknown'}) failed with:\n${
    stage.error_message || 'Unknown error'
  }${note ? `\nLuke's note: ${note}` : ''}`;

  const prompt = buildStageHandoffPrompt(project, getStage(stage.id)!, priorStages, rawEvidence);
  const agent = getAgent(stage.owner);

  const res = await generateCompletion({
    role: stage.role || 'orchestrator_plan',
    system:
      agent?.system_prompt ||
      'You are taking over a failed stage from another provider. Inspect the raw evidence, fix the root issue, and deliver clean output.',
    prompt,
    overrideProvider: alt.provider,
    overrideModel: alt.model,
    maxTokens: 3000,
  });

  if (!res) {
    failStageExecution(project.id, stage.id, `Alternate provider ${alt.provider} returned no output.`);
    return getStage(stage.id)!;
  }

  appendStageLog(stage.id, res.text + '\n');
  finishStageExecution(project.id, stage.id, { summary: res.text, artifacts: [] });
  return getStage(stage.id)!;
}

function compactUpstreamSummary(raw: string | null | undefined, maxChars = 650): string {
  const text = String(raw || '').trim();
  if (!text) return '(Completed)';
  if (text.length <= maxChars) return text;
  // Prefer the final conclusion section over early progress chatter
  const tail = text.slice(-maxChars).trim();
  const nl = tail.indexOf('\n');
  return '…' + (nl > 0 && nl < 120 ? tail.slice(nl + 1).trim() : tail);
}

const REVIEW_TEXT_EXTS = new Set([
  '.md',
  '.txt',
  '.ts',
  '.tsx',
  '.js',
  '.mjs',
  '.cjs',
  '.swift',
  '.py',
  '.json',
  '.html',
  '.htm',
  '.css',
  '.sh',
  '.yml',
  '.yaml',
  '.toml',
]);

const REVIEW_TRANSCRIPT_FILE_RE = /(?:review|critique|audit|codex|claude|gemini|blind|verdict).*\.md$/i;
const BLOCKING_VERDICT_RE =
  /\bREVISE\s+BEFORE\s+LUKE\b|\bVERDICT\s*:\s*(?:REVISE|CHANGES_REQUESTED|BLOCK(?:ED)?|FAIL(?:ED)?)\b|\bSTATUS\s*:\s*(?:REVISE\s+BEFORE\s+LUKE|CHANGES_REQUESTED|BLOCKED)\b/i;
const RECHECK_PASSED_RE =
  /\b(?:re-?check|rev\s*[2-9]|round\s*[2-9]|verification)[^.\n]{0,80}\b(?:pass(?:ed)?|approved|clear(?:ed)?|resolved|verified)\b|\ball\s+must[- ]fix(?:es)?[^.\n]{0,60}\b(?:resolved|fixed|gone|cleared|verified)\b|\bVERDICT\s*:\s*(?:PASS|APPROVED|READY\s+FOR\s+LUKE)\b/i;
const DEFERRED_MUST_FIX_RE =
  /\b(?:defer(?:red|ring)?|push(?:ed|ing)?|postpon(?:ed|ing)?|mov(?:ed|ing)?|punted?)\b[^.\n]{0,90}\b(?:must[- ]fix|revise\s+before\s+luke|blocking\s+(?:visual|audio|continuity|defect|issue))\b[^.\n]{0,70}\bstage\s*\d+\b/i;

export function checkUnresolvedReviewerMustFixes(
  project: ProjectRecord,
  stage: StageRecord
): string[] {
  const issues: string[] = [];
  const summary = String(stage.output_summary || '');
  const lukeApprovedDeferral = /\bluke\s+(?:explicitly\s+)?approved\s+deferr/i.test(summary);

  if (!lukeApprovedDeferral && DEFERRED_MUST_FIX_RE.test(summary)) {
    issues.push(
      'Stage summary defers a reviewer Must-Fix / blocking defect to a later stage without Luke approval. Fix it in this stage and run a re-check with the same reviewer first.'
    );
  }

  const deliverables = resolveStageDeliverables(project, stage).filter(
    (d) =>
      d.kind !== 'folder' &&
      REVIEW_TRANSCRIPT_FILE_RE.test(d.name) &&
      !/^(?:status|readme)\.md$/i.test(d.name)
  );
  if (deliverables.length === 0) return issues;

  const transcripts: Array<{ relPath: string; name: string; mtimeMs: number; text: string }> = [];
  for (const d of deliverables.slice(0, 20)) {
    const resolved = resolveSafeClientsPath(d.relPath);
    if (!resolved || resolved.stat.isDirectory() || resolved.stat.size <= 0) continue;
    try {
      ensureDownloadedIfNeeded(resolved.absPath);
      const text = fs.readFileSync(resolved.absPath, 'utf8');
      transcripts.push({
        relPath: d.relPath,
        name: d.name,
        mtimeMs: resolved.stat.mtimeMs,
        text,
      });
    } catch {
      // skip unreadable file
    }
  }

  if (transcripts.length === 0) return issues;

  // Check if any transcript has a blocking REVISE / CHANGES_REQUESTED verdict with no matching re-check pass
  const recheckConfirmedGlobally =
    transcripts.some((t) => RECHECK_PASSED_RE.test(t.text) && !BLOCKING_VERDICT_RE.test(t.text.slice(-1500))) ||
    /\bre-?check[^.\n]{0,80}\b(?:pass(?:ed)?|confirmed|resolved|cleared|ready\s+for\s+luke)\b/i.test(summary);

  for (const t of transcripts) {
    if (!BLOCKING_VERDICT_RE.test(t.text)) continue;
    const hasLaterPassInSameFile = RECHECK_PASSED_RE.test(t.text.slice(-1500)) && !BLOCKING_VERDICT_RE.test(t.text.slice(-600));
    const hasNewerRecheckFile = transcripts.some(
      (other) =>
        other.relPath !== t.relPath &&
        other.mtimeMs >= t.mtimeMs &&
        RECHECK_PASSED_RE.test(other.text)
    );
    if (!hasLaterPassInSameFile && !hasNewerRecheckFile && !recheckConfirmedGlobally && !lukeApprovedDeferral) {
      issues.push(
        `Reviewer transcript Clients/${t.relPath} has an unresolved REVISE / Must-Fix verdict with no confirmed same-reviewer re-check pass. Fix all Must-Fix items and re-verify before handing off to Hace or Luke.`
      );
    }
  }

  return issues;
}

function isVideoOrAnimationStage(stage: StageRecord, hasExportCheck: boolean): boolean {
  if (hasExportCheck) return true;
  const hay = `${stage.title}\n${stage.description}\n${(stage.deliverables || []).join('\n')}`;
  return /\b(video|animatic|animation|storyboard|motion|resolve|cut|reel|footage|blender|three\.js|mp4|mov)\b/i.test(
    hay
  );
}

function runMechanicalPreChecks(
  project: ProjectRecord,
  stage: StageRecord
): { ok: true } | { ok: false; issues: string[] } {
  const issues: string[] = [];
  if (!stage.output_summary?.trim()) {
    issues.push('Stage produced an empty output summary.');
  }

  for (const art of stage.artifacts || []) {
    if (art.kind === 'link' || art.kind === 'note' || !art.path) continue;
    const rawPath = art.path.trim();
    if (!/^clients\//i.test(rawPath)) continue;
    const rel = rawPath.replace(/^clients\//i, '');
    const resolved = resolveSafeClientsPath(rel);
    if (!resolved) {
      issues.push(`Declared artifact missing on disk: ${rawPath}`);
    } else if (!resolved.stat.isDirectory() && resolved.stat.size <= 0) {
      issues.push(`Declared artifact is empty (0 bytes): ${rawPath}`);
    }
  }

  issues.push(...checkUnresolvedReviewerMustFixes(project, stage));

  return issues.length > 0 ? { ok: false, issues } : { ok: true };
}

function buildDeliverableEvidenceForReview(
  project: ProjectRecord,
  stage: StageRecord,
  workerEvidence?: string
): string {
  const sections: string[] = [];
  if (workerEvidence?.trim()) {
    sections.push(workerEvidence.trim());
  }

  const deliverables = resolveStageDeliverables(project, stage).filter((d) => d.kind !== 'folder');
  if (deliverables.length > 0) {
    const isSkillStage = isSkillAuthoringStage(stage);
    const fileList: string[] = [];
    const excerpts: string[] = [];
    let excerptBytes = 0;
    const MAX_EXCERPT_BYTES = isSkillStage ? 22000 : 12000;
    const PER_FILE_BUDGET = isSkillStage ? 4000 : 2500;

    // Prioritize SKILL.md and markdown docs first so multi-file skill reviews see all key docs on Round 1
    const orderedDeliverables = [...deliverables].sort((a, b) => {
      const score = (name: string) =>
        /^skill\.md$/i.test(name) ? 0 : /\.md$/i.test(name) ? 1 : 2;
      return score(a.name) - score(b.name);
    });

    for (const d of orderedDeliverables.slice(0, 25)) {
      const resolved = resolveSafeClientsPath(d.relPath);
      if (!resolved || resolved.stat.isDirectory()) continue;
      fileList.push(`- Clients/${d.relPath} (${resolved.stat.size} bytes)`);
      const ext = path.extname(d.name).toLowerCase();
      if (REVIEW_TEXT_EXTS.has(ext) && resolved.stat.size > 0 && excerptBytes < MAX_EXCERPT_BYTES) {
        try {
          ensureDownloadedIfNeeded(resolved.absPath);
          const content = fs.readFileSync(resolved.absPath, 'utf8');
          const budget = Math.min(PER_FILE_BUDGET, MAX_EXCERPT_BYTES - excerptBytes);
          const snippet = content.length > budget ? `${content.slice(0, budget)}\n...[truncated]` : content;
          excerpts.push(`#### Clients/${d.relPath}\n${snippet}`);
          excerptBytes += snippet.length;
        } catch {
          // skip unreadable file
        }
      }
    }
    if (fileList.length > 0) {
      sections.push(`### Verified deliverable files on disk\n${fileList.join('\n')}`);
    }
    if (excerpts.length > 0) {
      sections.push(`### Deliverable excerpts\n${excerpts.join('\n\n')}`);
    }
  }

  return sections.join('\n\n').slice(0, 28000);
}

// Section 4: Independent Cross-Provider Review (scaled to Risk Tier)
export async function runIndependentReview(
  projectId: string,
  stageId: string,
  workerReviewEvidence?: string
): Promise<ProjectWithStages> {
  const project = getProject(projectId);
  const stage = getStage(stageId);
  if (!project || !stage) throw new Error('Project or stage not found');

  // Zero-token mechanical pre-check gate (catches empty summaries, missing/0-byte declared files,
  // and corrupt/invalid video exports via ffprobe + SHA-256 before spending LLM tokens)
  const preCheck = runMechanicalPreChecks(project, stage);
  const preIssues: string[] = preCheck.ok ? [] : [...preCheck.issues];
  let exportCheck = null as Awaited<ReturnType<typeof verifyStageVideoExports>>;
  try {
    exportCheck = await verifyStageVideoExports(project, stage);
    if (exportCheck) {
      updateStage(stage.id, { export_check: exportCheck });
      if (!exportCheck.ok) {
        preIssues.push(...exportCheck.issues);
      }
    }
  } catch {
    // non-fatal; proceed with available checks
  }

  if (preIssues.length > 0) {
    const existingReviews = stage.reviews || [];
    const nextNum = existingReviews.length + 1;
    const summaryText = `Mechanical pre-check failed before LLM review:\n${preIssues
      .map((x) => `- ${x}`)
      .join('\n')}\n\nVERDICT: CHANGES_REQUESTED`;
    const oneLine = preIssues[0] || 'Mechanical pre-check failed.';
    updateStage(stage.id, {
      review_status: 'blocked',
      reviewer_provider: 'relay-check',
      review_summary: summaryText,
      reviews: [
        ...existingReviews,
        {
          number: nextNum,
          passed: false,
          summary: oneLine,
          provider: 'relay-check (0 tokens)',
          created_at: nowIso(),
        },
      ],
    });
    logActivity(
      'orchestrator',
      'review.blocked',
      `Pre-check caught issues on ${stage.title.toLowerCase()} (0 tokens): ${oneLine}`,
      project.id,
      { stageId: stage.id }
    );
    eventBus.publish({ type: 'project.updated', projectId: project.id });
    return getProjectWithStages(project.id)!;
  }

  const isSkillStage = isSkillAuthoringStage(stage);
  if (stage.risk_tier === 0 && !isSkillStage) {
    updateStage(stage.id, {
      review_status: 'passed',
      reviewer_provider: 'self',
      review_summary: 'Tier 0 (trivial): builder self-check only; no independent review required.',
    });
    eventBus.publish({ type: 'project.updated', projectId: project.id });
    return getProjectWithStages(project.id)!;
  }

  const priorReviewCount = (stage.reviews || []).length;
  const priorBlockedSummary =
    priorReviewCount > 0 && stage.review_status === 'blocked' && stage.review_summary
      ? stage.review_summary
          .replace(/\s*VERDICT:\s*CHANGES_REQUESTED\s*$/i, '')
          .trim()
          .slice(0, 2200)
      : '';

  const followUpDirective = priorBlockedSummary
    ? `\n\nFOLLOW-UP REVIEW RULE (Review #${priorReviewCount + 1} — DO NOT MOVE THE GOALPOSTS): A previous review already audited this stage and listed specific must-fix items. Your primary job now is to verify whether those previous must-fix items were fixed and check for severe new regressions (broken files, factual errors, data loss). Do NOT fail this follow-up review over brand-new minor wording, polish, rounding, or secondary style nitpicks that were not raised in the previous review. If the previous must-fix items are fixed cleanly and no severe regression was introduced, return VERDICT: PASS.`
    : '';

  const skillAuditDirective = isSkillStage
    ? `\n\nSKILL GENERALIZATION AUDIT (this stage writes or updates a reusable skill): Check for real generalization blockers only: (1) run-specific accidents or padded review round counts baked into the process instead of clear pass/fail exit criteria, (2) hardcoded client/project names, one-off filenames, specific music tracks, or temporary folder quirks in reusable instructions, (3) rigid "always/never" absolutes with no exception or skip guidance, or (4) bloated run-transcript storytelling instead of a reusable playbook. Ignore trivial phrasing or rounding nitpicks once these real blockers are clean.`
    : '';

  const videoAuditDirective = isVideoOrAnimationStage(stage, Boolean(exportCheck))
    ? `\n\nVIDEO / ANIMATION QA PROTOCOL: Check three things cleanly: (1) Hard Must-Fix Gate — if any sub-reviewer logged a Must-Fix or REVISE BEFORE LUKE item that was deferred to a later stage without Luke's explicit approval, or lacks a confirmed re-check pass from that same reviewer, return VERDICT: CHANGES_REQUESTED. (2) Visual Sampling & Continuity — verify the producer used cut pairs (last frame of shot A beside first frame of shot B) and a 4-6 fps dense motion strip rather than 1 fps sampling alone, and for scenes with hands, characters, or physical props verify a 3-ratio proportion table was checked before opinions (pure 2D UI/typography clips skip the proportion table). (3) Brief Compliance — check explicit creative constraints from the brief one by one.`
    : '';

  const baseEvidence = buildDeliverableEvidenceForReview(project, stage, workerReviewEvidence);
  const reviewFramesBlock = exportCheck?.review_frames
    ? `\n- Cut-pair contact sheet (${exportCheck.review_frames.cut_pairs_count} cuts): ${exportCheck.review_frames.cut_pairs_path ? `Clients/${exportCheck.review_frames.cut_pairs_path}` : 'none (single continuous shot)'}\n- Dense motion strip (${exportCheck.review_frames.dense_fps} fps): ${exportCheck.review_frames.dense_strip_path ? `Clients/${exportCheck.review_frames.dense_strip_path}` : 'not generated'}`
    : '';
  const evidenceBlock = exportCheck
    ? `${baseEvidence}\n\n### Automated Video Export Verification (ffprobe + SHA-256 + Review Frames)\n- ${formatExportCheckSummary(exportCheck)}\n- Full SHA-256: ${exportCheck.sha256}${reviewFramesBlock}`.trim()
    : baseEvidence;

  const alt = pickIndependentReviewerProvider(stage.author_provider);
  const reviewEffort: StageRecord['effort'] = stage.risk_tier === 2 ? 'high' : 'medium';
  const allProjectStages = listStages(project.id);
  const roadmapBlock = allProjectStages
    .map((s) => {
      const tag =
        s.id === stage.id
          ? 'CURRENT STAGE UNDER REVIEW'
          : s.state === 'completed' || s.state === 'skipped'
            ? `${s.state}${s.review_status === 'passed' ? ' · independent review PASSED' : ''}`
            : 'upcoming later stage';
      return `- Stage ${s.position}: ${s.title} [${tag}]`;
    })
    .join('\n');

  if (!alt) {
    if (stage.risk_tier === 2) {
      // Firm Tier 2 rule: never skip quietly when no second provider is available!
      const msg = `Tier 2 review BLOCKED: stage was authored on ${stage.author_provider || 'default provider'} and no second provider API key is configured. Add a Gemini or OpenAI key in Settings, or explicitly approve an exception.`;
      updateStage(stage.id, {
        review_status: 'blocked',
        review_summary: msg,
      });
      const item = createNeedsYouItem({
        project_id: project.id,
        stage_id: stage.id,
        kind: 'stage_approval',
        title: `Tier 2 review blocked: ${stage.title}`,
        body: msg,
        risk: 'high',
        machine: os.hostname(),
        options: [
          { id: 'approve', label: 'Grant Human Exception & Approve', style: 'destructive' },
          { id: 'pause', label: 'Hold Until 2nd Provider Configured', style: 'default' },
        ],
        expires_at: hoursFromNowIso(24),
        stages: stagesToYuehSummary(listStages(project.id)),
      });
      logActivity('orchestrator', 'review.blocked', msg, project.id, { stageId: stage.id });
      eventBus.publish({ type: 'item.updated', itemId: item.id });
      eventBus.publish({ type: 'project.updated', projectId: project.id });
      return getProjectWithStages(project.id)!;
    }

    const fallbackRes = await generateCompletion({
      role: 'independent_review',
      system: `You are running an independent review of a completed stage. Check requirements, missing edge cases, clarity, and handoff readiness concisely.${skillAuditDirective}${videoAuditDirective}${followUpDirective} Start your first line with a single plain-English sentence summarizing the result (e.g. "No changes needed." or "One small note on button contrast."). End with VERDICT: PASS or VERDICT: CHANGES_REQUESTED.`,
      prompt: `Project: ${project.title}\nStage: ${stage.title} (${stage.owner})\nWrite Scope: ${stage.write_scope}\nDeliverables: ${stage.deliverables.join(', ')}${priorBlockedSummary ? `\n\nPrevious Review Must-Fix Items to Verify:\n${priorBlockedSummary}` : ''}\n\nStage Output:\n${stage.output_summary || stage.live_log.slice(-2500)}${evidenceBlock ? `\n\nActual Diff & Deliverable Evidence:\n${evidenceBlock}` : ''}`,
      maxTokens: 1200,
    });

    const existingReviews = stage.reviews || [];
    const nextNum = existingReviews.length + 1;
    const passed = fallbackRes ? !/VERDICT:\s*CHANGES_REQUESTED/i.test(fallbackRes.text) : true;
    const oneLine = fallbackRes
      ? extractReviewOneLiner(fallbackRes.text, passed)
      : 'No changes needed.';

    updateStage(stage.id, {
      review_status: passed ? 'passed' : 'blocked',
      reviewer_provider: fallbackRes ? fallbackRes.provider : 'self',
      review_summary: fallbackRes?.text || oneLine,
      reviews: [
        ...existingReviews,
        {
          number: nextNum,
          passed,
          summary: oneLine,
          provider: fallbackRes ? fallbackRes.provider : 'self',
          created_at: nowIso(),
        },
      ],
    });
    logActivity(
      'orchestrator',
      'review.completed',
      passed
        ? `Review ${nextNum} passed for ${stage.title.toLowerCase()}.`
        : `Review ${nextNum} asked for changes on ${stage.title.toLowerCase()}.`,
      project.id
    );
    eventBus.publish({ type: 'project.updated', projectId: project.id });
    return getProjectWithStages(project.id)!;
  }

  const reviewSystem =
    (stage.risk_tier === 2
      ? `You are performing an adversarial review from a different provider than the author. Try to break it: hunt for security flaws, data-loss risks, irreversible mistakes, missing tests, broken contracts, and unstated shortcuts inside THIS stage's scope. Rules: (1) Do NOT fail a mid-project stage for work explicitly scheduled in upcoming stages (such as live production deployment, rollout, 24-hour soak tests, or full integration testing). (2) Do NOT re-open or demand re-checks for prior stages already marked "independent review PASSED" in the roadmap — those are already verified even if an earlier markdown note says "pending". (3) Do NOT block a stage over cosmetic bookkeeping (such as an unfilled STATUS.md template) when all functional tests, builds, signing, and deliverables pass. (4) If the author ran on a remote Mac whose local files aren't mounted here, judge the provided git diff evidence, stage summary, and actual test outputs — do NOT fail solely because remote source paths are unreadable from the hub.`
      : `You are performing an independent review from a different provider than the author. Check deliverable completeness, quality, acceptance criteria, and clean handoff inside THIS stage's scope. Rules: (1) Do NOT fail a mid-project stage for work scheduled in upcoming stages. (2) Do NOT re-open or demand re-checks for prior stages already marked "independent review PASSED" in the roadmap. (3) Do NOT block a stage over cosmetic bookkeeping (such as an unfilled STATUS.md template) when all functional deliverables and tests pass. (4) Do NOT fail solely because remote machine files aren't mounted locally when diff evidence and test results are present.`) +
    `${skillAuditDirective}${videoAuditDirective}${followUpDirective} Start your first line with a single plain-English sentence summarizing the result (e.g. "No changes needed."). End with VERDICT: PASS or VERDICT: CHANGES_REQUESTED.`;

  const reviewPrompt = `Project: ${project.title} (${project.client || 'Internal'})
Stage Roadmap (judge ONLY the current stage; do not demand work assigned to upcoming stages):
${roadmapBlock}

Stage Under Review: ${stage.position}. ${stage.title} (Owner: ${stage.owner}, Author provider: ${stage.author_provider || 'unknown'})
Write Scope: ${stage.write_scope || 'n/a'}
Expected Deliverables: ${stage.deliverables.join('; ')}${
    priorBlockedSummary ? `\n\nPrevious Review Must-Fix Items to Verify:\n${priorBlockedSummary}` : ''
  }

Stage Output & Summary:
${stage.output_summary || '(No output summary)'}

Artifacts:
${stage.artifacts.map((a) => `- ${a.name} (${a.path || a.url || a.kind})`).join('\n') || 'None listed'}${
    evidenceBlock ? `\n\nActual Diff & Deliverable Evidence:\n${evidenceBlock}` : ''
  }`;

  const res = await generateCompletion({
    role: 'independent_review',
    system: reviewSystem,
    prompt: reviewPrompt,
    effort: reviewEffort,
    overrideProvider: alt.provider,
    overrideModel: alt.model,
    maxTokens: 1500,
  });

  const existingReviews = stage.reviews || [];
  const nextNum = existingReviews.length + 1;

  if (!res) {
    updateStage(stage.id, {
      review_status: stage.risk_tier === 2 ? 'blocked' : 'recommended',
      review_summary: `Independent reviewer (${alt.provider}) could not be reached.`,
    });
  } else {
    const failedVerdict = /VERDICT:\s*CHANGES_REQUESTED/i.test(res.text);
    const oneLine = extractReviewOneLiner(res.text, !failedVerdict);
    const entry = {
      number: nextNum,
      passed: !failedVerdict,
      summary: oneLine,
      provider: `${res.provider}/${res.model}`,
      created_at: nowIso(),
    };
    updateStage(stage.id, {
      review_status: failedVerdict ? 'blocked' : 'passed',
      reviewer_provider: `${res.provider}/${res.model}`,
      review_summary: res.text,
      reviews: [...existingReviews, entry],
    });
    logActivity(
      'orchestrator',
      'review.completed',
      failedVerdict
        ? `Review ${nextNum} asked for changes on ${stage.title.toLowerCase()}.`
        : `Review ${nextNum} passed for ${stage.title.toLowerCase()}.`,
      project.id,
      { stageId: stage.id }
    );
  }

  eventBus.publish({ type: 'project.updated', projectId: project.id });
  return getProjectWithStages(project.id)!;
}

export function stopStageExecution(projectId: string, stageId: string): ProjectWithStages {
  const stage = getStage(stageId);
  if (!stage) throw new Error('Stage not found');
  // Guard against stale tabs (e.g. waking iPad Safari) clicking Stop on an already-finished stage
  if (stage.state !== 'running' && stage.state !== 'queued') {
    eventBus.publish({ type: 'project.updated', projectId });
    return getProjectWithStages(projectId)!;
  }
  const wasQueued = stage.state === 'queued';
  workerHub.cancelByStage(stageId);
  const steps = [...(stage.steps || []), { time: shortClock(), text: 'Stopped by Luke' }];
  updateStage(stage.id, {
    state: wasQueued ? 'pending' : 'failed',
    error_message: wasQueued ? null : 'Stopped.',
    steps,
  });
  updateProject(projectId, { state: 'paused' });
  logActivity('luke', 'stage.stopped', `Stopped ${stage.title}`, projectId);
  eventBus.publish({ type: 'project.updated', projectId });
  if (!wasQueued && stage.owner && stage.owner !== 'orchestrator') {
    drainQueuedStagesForAgent(stage.owner);
  }
  return getProjectWithStages(projectId)!;
}

export function moveStageAgent(
  projectId: string,
  stageId: string,
  newOwner: string
): { project: ProjectWithStages; previousOwner: string } {
  const stage = getStage(stageId);
  if (!stage) throw new Error('Stage not found');
  const previousOwner = stage.owner;
  updateStage(stage.id, { owner: newOwner.toLowerCase() });
  logActivity(
    'luke',
    'stage.moved',
    `Moved stage ${stage.position} (${stage.title}) to ${capitalize(newOwner)}`,
    projectId
  );
  eventBus.publish({ type: 'project.updated', projectId });
  return { project: getProjectWithStages(projectId)!, previousOwner };
}

export async function copyProject(projectId: string): Promise<ProjectWithStages> {
  const src = getProjectWithStages(projectId);
  if (!src) throw new Error('Project not found');
  const created = createProjectRecord({
    title: `${src.title} (copy)`,
    direction: src.direction,
    client: src.client,
    source: 'web',
    links: src.links,
    attachments: src.attachments,
    assignees: src.assignees,
    execution_mode: src.execution_mode,
    single_agent_id: src.single_agent_id,
    risk_tier: src.risk_tier,
    team_overrides: src.team_overrides,
    auto_advance: src.auto_advance,
  });
  if (src.brief) {
    updateProject(created.id, { brief: src.brief, state: 'brief_review' });
  }
  if (src.stages.length > 0) {
    replaceProjectStages(
      created.id,
      src.stages.map((s) => ({
        title: s.title,
        description: s.description,
        owner: s.owner,
        deliverables: s.deliverables,
        requires_approval: s.requires_approval,
        risk_tier: s.risk_tier,
        role: s.role,
        effort: s.effort,
        write_scope: s.write_scope,
        model_hint: s.model_hint,
      }))
    );
  }
  logActivity('luke', 'project.copied', `Copied "${src.title}"`, created.id);
  eventBus.publish({ type: 'project.updated', projectId: created.id });
  return getProjectWithStages(created.id)!;
}

export function pauseAllProjects(): void {
  const projects = listProjects();
  for (const p of projects) {
    if (p.state === 'in_progress') {
      updateProject(p.id, { state: 'paused' });
      eventBus.publish({ type: 'project.updated', projectId: p.id });
    }
  }
  logActivity('luke', 'studio.paused', 'Paused all running projects');
}

function cleanPlainSummary(text: string, maxLen = 180): string {
  const plain = text
    .replace(/```[\s\S]*?```/g, '')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/[*_`~]/g, '')
    .replace(/[⚠️✅❌🔴🟢🟡]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (plain.length <= maxLen) return plain;
  const cut = plain.slice(0, maxLen).replace(/\s+\S*$/, '');
  return `${cut}…`;
}

function extractReviewOneLiner(text: string, passed: boolean): string {
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(
      (l) =>
        l &&
        !l.startsWith('#') &&
        !l.startsWith('|') &&
        !l.startsWith('---') &&
        !/^\[Same-provider/i.test(l) &&
        !/^VERDICT:/i.test(l)
    );
  const first = lines[0] ? cleanPlainSummary(lines[0], 110) : '';
  if (!first || first.length < 4) {
    return passed ? 'No changes needed.' : 'Changes requested.';
  }
  return first;
}

function shortClock(): string {
  const d = new Date();
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

// ---------- Chat Orchestration (Web UI + Yueh Long-Poll) ----------

function publishTurnEvent(turn: ChatTurn, ev: ReturnType<typeof appendChatTurnEvent>): void {
  eventBus.publish({
    type: 'turn.event',
    turnId: turn.id,
    agentId: turn.agent_id,
    conversationId: turn.conversation_id,
    event: ev,
  });
}

const activeConversationTurn = new Map<string, string>();
const queuedConversationTurns = new Map<string, string[]>();

function conversationQueueKey(agentId: string, conversationId: string | null): string {
  return `${agentId}::${conversationId || '__default__'}`;
}

function beginChatTurnExecution(turn: ChatTurn): void {
  const queueKey = conversationQueueKey(turn.agent_id, turn.conversation_id);
  activeConversationTurn.set(queueKey, turn.id);
  const runningTurn =
    turn.status === 'running'
      ? turn
      : updateChatTurn(turn.id, { status: 'running' }) || { ...turn, status: 'running' as const };

  const startedEv = appendChatTurnEvent(runningTurn.id, 'started', {
    agent_id: runningTurn.agent_id,
    turn_id: runningTurn.id,
  });
  publishTurnEvent(runningTurn, startedEv);

  if (runningTurn.agent_id === 'orchestrator') {
    void executeOrchestratorChatTurn(runningTurn);
  } else {
    void executeAgentChatTurn(runningTurn);
  }
}

function finishChatTurnAndDrainQueue(
  agentId: string,
  conversationId: string | null,
  turnId: string
): void {
  const queueKey = conversationQueueKey(agentId, conversationId);
  if (activeConversationTurn.get(queueKey) !== turnId) return;
  activeConversationTurn.delete(queueKey);

  const queue = queuedConversationTurns.get(queueKey);
  if (!queue || queue.length === 0) return;

  while (queue.length > 0) {
    const nextId = queue.shift()!;
    if (queue.length === 0) queuedConversationTurns.delete(queueKey);
    const nextTurn = getChatTurn(nextId);
    if (nextTurn && nextTurn.status === 'queued') {
      beginChatTurnExecution(nextTurn);
      return;
    }
  }
}

export async function startChatTurn(input: {
  agent_id: string;
  conversation_id?: string | null;
  prompt: string;
  project_id?: string | null;
  files?: ProjectAttachment[];
  idempotency_key?: string | null;
}): Promise<{ turn: ChatTurn; deduplicated: boolean }> {
  if (input.idempotency_key) {
    const existing = findChatTurnByIdempotencyKey(input.idempotency_key);
    if (existing) return { turn: existing, deduplicated: true };
  }

  const normalizedAgent =
    input.agent_id === 'kynes' || input.agent_id === 'relay'
      ? 'orchestrator'
      : input.agent_id.toLowerCase();

  const conversationId = input.conversation_id || null;
  const queueKey = conversationQueueKey(normalizedAgent, conversationId);
  const isBusy = activeConversationTurn.has(queueKey);

  const turn = createChatTurn({
    agent_id: normalizedAgent,
    conversation_id: conversationId,
    project_id: input.project_id || null,
    prompt: input.prompt,
    files: input.files || [],
    status: isBusy ? 'queued' : 'running',
    idempotency_key: input.idempotency_key || null,
  });

  if (isBusy) {
    const queue = queuedConversationTurns.get(queueKey) || [];
    queue.push(turn.id);
    queuedConversationTurns.set(queueKey, queue);
    return { turn, deduplicated: false };
  }

  beginChatTurnExecution(turn);
  return { turn, deduplicated: false };
}

export function cancelChatTurn(turnId: string): ChatTurn | null {
  const existing = getChatTurn(turnId);
  if (!existing) return null;
  if (
    existing.status === 'completed' ||
    existing.status === 'failed' ||
    existing.status === 'cancelled'
  ) {
    return existing;
  }

  const queueKey = conversationQueueKey(existing.agent_id, existing.conversation_id);
  const queue = queuedConversationTurns.get(queueKey);
  if (queue) {
    const idx = queue.indexOf(turnId);
    if (idx >= 0) queue.splice(idx, 1);
    if (queue.length === 0) queuedConversationTurns.delete(queueKey);
  }

  const turn = updateChatTurn(turnId, { status: 'cancelled' })!;
  workerHub.cancel(turnId);
  const ev = appendChatTurnEvent(turnId, 'failed', {
    reason: 'cancelled',
    message: 'Turn cancelled by user.',
  });
  publishTurnEvent(turn, ev);
  finishChatTurnAndDrainQueue(existing.agent_id, existing.conversation_id, existing.id);
  return turn;
}

async function executeOrchestratorChatTurn(turn: ChatTurn): Promise<void> {
  try {
    const promptTrim = turn.prompt.trim();

    // Quick slash-command / direct project creation support from chat & Yueh!
    const createMatch = promptTrim.match(/^\/(?:new|project)\s+(.+)/i);
    if (createMatch) {
      const prog = appendChatTurnEvent(turn.id, 'progress', {
        text: 'Creating project and drafting brief...',
      });
      publishTurnEvent(turn, prog);

      const raw = createMatch[1].trim();
      const [titlePart, ...rest] = raw.split(/\s*[:—-]\s*/);
      const { project } = await intakeProject({
        title: titlePart.trim(),
        direction: rest.join(' — ').trim() || raw,
        source: 'chat',
        attachments: turn.files,
      });

      const replyText = `Created project **${project.title}** (\`${project.external_id}\`).\n\n**State:** ${project.state}\n**Planned stages:**\n${project.stages
        .map((s, i) => `${i + 1}. ${s.title} — ${capitalize(s.owner)} (${s.state})`)
        .join('\n')}\n\n${
        project.state === 'brief_review'
          ? 'A brief approval card is waiting in **Needs You** (and Yueh) so you can approve and kick off Stage 1.'
          : 'Stage 1 is already underway.'
      }`;

      updateChatTurn(turn.id, { status: 'completed', reply: replyText });
      const ev = appendChatTurnEvent(turn.id, 'reply', {
        text: replyText,
        project_id: project.id,
      });
      publishTurnEvent(turn, ev);
      return;
    }

    const projects = listProjects().slice(0, 10);
    const waiting = listNeedsYouItems({ state: 'waiting', limit: 10 }).items;
    const agents = listAgents();

    const contextSummary = `Live Studio State:
Agents:
${agents.map((a) => `- ${a.name} (${a.id}): ${a.status} on ${a.machine_name || 'unassigned'} — ${a.specialty}`).join('\n')}

Active Projects (${projects.length}):
${
  projects.length
    ? projects
        .map(
          (p) =>
            `- ${p.external_id} "${p.title}" (${p.client || 'Internal'}) [${p.state}]: ${p.stages
              .map((s) => `${s.title}(${s.owner}:${s.state})`)
              .join(' -> ')}`
        )
        .join('\n')
    : '- No projects yet.'
}

Waiting Approvals (${waiting.length}):
${waiting.length ? waiting.map((w) => `- ${w.external_id}: ${w.title}`).join('\n') : '- None.'}`;

    const progEv = appendChatTurnEvent(turn.id, 'progress', {
      text: 'Relay is working on it',
    });
    publishTurnEvent(turn, progEv);

    const history = listConversationHistory(turn.agent_id, turn.conversation_id, turn.id, 12);
    const promptWithHistory = buildChatPromptWithHistory('Relay', turn, history, false);

    const completion = await generateCompletion({
      role: 'orchestrator_chat',
      system: `You are Relay, Luke's calm, direct project orchestrator coordinating your studio agents. Be concise, practical, and action-oriented. Tell Luke he can start a project directly from chat using "/project <Title>: <Direction>".\n\n${contextSummary}`,
      prompt: promptWithHistory,
      maxTokens: 1200,
    });

    const replyText =
      completion?.text ||
      buildLocalOrchestratorReply(turn.prompt, projects, waiting, agents);

    if (getChatTurn(turn.id)?.status === 'cancelled') return;
    updateChatTurn(turn.id, { status: 'completed', reply: replyText });
    const replyEv = appendChatTurnEvent(turn.id, 'reply', { text: replyText, files: [] });
    publishTurnEvent(turn, replyEv);
  } catch (err) {
    if (getChatTurn(turn.id)?.status === 'cancelled') return;
    const msg = (err as Error).message || 'Orchestrator chat error';
    updateChatTurn(turn.id, { status: 'failed' });
    const ev = appendChatTurnEvent(turn.id, 'failed', { message: msg });
    publishTurnEvent(turn, ev);
  } finally {
    finishChatTurnAndDrainQueue(turn.agent_id, turn.conversation_id, turn.id);
  }
}

function buildLocalOrchestratorReply(
  prompt: string,
  projects: ProjectWithStages[],
  waiting: NeedsYouItem[],
  agents: ReturnType<typeof listAgents>
): string {
  const lower = prompt.toLowerCase();
  if (lower.includes('status') || lower.includes('update') || lower.includes('what')) {
    const online = agents.filter((a) => a.status !== 'offline').map((a) => a.name);
    const lines = [
      `**Studio Snapshot**`,
      `- **Projects:** ${projects.length} total (${projects.filter((p) => p.state === 'in_progress').length} in progress, ${projects.filter((p) => p.state === 'completed').length} completed)`,
      `- **Needs You:** ${waiting.length} waiting item(s)`,
      `- **Agents online:** ${online.length ? online.join(', ') : 'None connected yet (you can toggle Local Simulator on the Agents screen)'}`,
    ];
    if (projects[0]) {
      lines.push(
        ``,
        `**Latest project:** ${projects[0].title} (\`${projects[0].state}\`)`
      );
    }
    return lines.join('\n');
  }
  return `Got it: "${prompt}".\n\nHere's what I can do right now:\n- Run \`/project <Title>: <Direction>\` to intake a project, build a brief, and assign stages across Adam, Bob, and Cami.\n- Ask for \`status\` anytime for a live snapshot of projects, stages, and approvals.\n- Add a Claude, Gemini, or OpenAI key in **Integrations & Settings** for full conversational reasoning.`;
}

function buildChatPromptWithHistory(
  agentName: string,
  turn: ChatTurn,
  history: ChatTurn[],
  includeFileHint = true
): string {
  const parts: string[] = [];

  if (history.length > 0) {
    const lines: string[] = [];
    let budget = 16_000;
    for (let i = history.length - 1; i >= 0; i--) {
      const h = history[i];
      const userText = (h.prompt || '').trim().slice(0, 1800);
      const replyText = (h.reply || '').trim().slice(0, 1800);
      const assistantLine = replyText
        ? `${agentName}: ${replyText}`
        : h.status === 'running' || h.status === 'queued'
          ? `${agentName}: (still in progress)`
          : '';
      const block = [`Luke: ${userText}`, assistantLine]
        .filter(Boolean)
        .join('\n');
      if (budget - block.length < 0 && lines.length > 0) break;
      budget -= block.length;
      lines.unshift(block);
    }
    if (lines.length > 0) {
      parts.push('## Conversation so far', lines.join('\n\n'), '');
    }
  }

  parts.push('## New message from Luke', turn.prompt);

  if (turn.files && turn.files.length > 0) {
    parts.push(
      '',
      '## Attached files from Luke',
      ...turn.files.map((f) =>
        f.id
          ? `- ${f.name} (authenticated download: GET /worker/files/${f.id} using your Relay worker Bearer token from ~/.relay-worker/config.json)`
          : `- ${f.name}`
      )
    );
  }

  if (includeFileHint) {
    parts.push(
      '',
      '## Sending files & asking Luke for approval',
      '- If you create or fetch an image, document, or other file for Luke, save it inside the directory in $RELAY_OUT_DIR (or include a single line `RELAY_FILES_JSON:["/full/path/to/file"]` at the end of your reply) so Relay attaches the file directly to your chat reply.',
      '- If you need Luke to approve or pick from choices on his phone (Needs you / Yueh), include a single line `RELAY_ASK_JSON:{"title":"Short title","body":"Concise context","options":[{"id":"approve","label":"Approve","style":"primary"},{"id":"revise","label":"Ask for changes","style":"default","input":{"type":"text","label":"What should change?","required":true}},{"id":"decline","label":"Not now","style":"default"}]}` (or `"kind":"secret"`/`"kind":"account"` with `"steps":[...]` for on-machine credentials). Relay will push a real Needs you card to Luke and automatically follow up with you once he answers.'
    );
  }

  return parts.join('\n');
}

export function createStandaloneAgentAsk(params: {
  agentId: string;
  ask: ParsedAgentAsk;
  conversationId?: string | null;
  projectId?: string | null;
  sourceTurnId?: string | null;
  wakeAgent?: boolean;
  expiresHours?: number;
}): NeedsYouItem {
  const agent = getAgent(params.agentId);
  const agentName = agent?.name || capitalize(params.agentId);
  const machineName = agent?.machine_name || agentName;
  const ask = params.ask;

  const isCredentialAsk = ask.kind === 'secret' || ask.kind === 'account';
  const itemKind: NeedsYouItem['kind'] =
    ask.kind === 'secret'
      ? 'secret_ask'
      : ask.kind === 'account'
        ? 'account_ask'
        : 'agent_ask';

  const cleanTitle = String(
    ask.title || (isCredentialAsk ? 'Credential needed on machine' : 'Decision needed')
  ).trim();
  const fullTitle =
    isCredentialAsk || cleanTitle.toLowerCase().startsWith(`${agentName.toLowerCase()} asks:`)
      ? cleanTitle
      : `${agentName} asks: ${cleanTitle}`;

  // Deduplicate within the same chat turn if both streaming onAsk and onComplete see the same ask
  if (params.sourceTurnId) {
    const existingWaiting = listNeedsYouItems({ state: 'waiting', limit: 50 }).items.find((it) => {
      const m = (it.meta || {}) as { source_turn_id?: string };
      return (
        m.source_turn_id === params.sourceTurnId &&
        it.title.trim().toLowerCase() === fullTitle.toLowerCase()
      );
    });
    if (existingWaiting) return existingWaiting;
  }

  const cleanSteps = Array.isArray(ask.steps)
    ? ask.steps.map((s) => String(s).trim()).filter(Boolean)
    : [];

  const normalizedOptions = isCredentialAsk
    ? [
        {
          id: 'ready_resume',
          label:
            ask.kind === 'account'
              ? 'Signed in — continue'
              : 'Credential added — continue',
          style: 'primary' as const,
        },
        { id: 'pause', label: 'Dismiss', style: 'default' as const },
      ]
    : finalizeAgentAskOptions(ask.options, [
        { id: 'approve', label: 'Approve', style: 'primary' },
        { id: 'dismiss', label: 'Not now', style: 'default' },
      ]);

  const bodyBase = String(ask.body || '').trim() || cleanTitle;
  const body =
    isCredentialAsk && cleanSteps.length > 0 && !bodyBase.includes(cleanSteps[0])
      ? `${bodyBase}\n\n${cleanSteps.map((s, i) => `${i + 1}. ${s}`).join('\n')}`
      : bodyBase;

  const expiresHours = Math.min(Math.max(Number(params.expiresHours) || 24, 1), 168);

  const item = createNeedsYouItem({
    project_id: params.projectId || null,
    stage_id: null,
    kind: itemKind,
    title: fullTitle,
    body,
    risk: isCredentialAsk ? 'medium' : 'low',
    machine: machineName,
    options: normalizedOptions,
    answer_mode: isCredentialAsk ? 'machine_only' : 'phone',
    require_face_id: false,
    expires_at: hoursFromNowIso(expiresHours),
    stages: params.projectId ? stagesToYuehSummary(listStages(params.projectId)) : [],
    meta: {
      agent_id: agent?.id || params.agentId.toLowerCase(),
      agent_name: agentName,
      conversation_id: params.conversationId || null,
      source_turn_id: params.sourceTurnId || null,
      wake_agent: params.wakeAgent !== false,
      ...(isCredentialAsk
        ? { steps: cleanSteps, target_machine: machineName, credential_kind: ask.kind }
        : {}),
    },
  });
  eventBus.publish({ type: 'item.updated', itemId: item.id });
  if (!isCredentialAsk) {
    void rewriteAskCardToPlainEnglish(item.id);
  }
  return item;
}

export function classifyDelegationRisk(params: {
  title: string;
  body?: string;
  prompt: string;
  requireApproval?: boolean;
}): { autoApprove: boolean; risk: 'low' | 'medium' | 'high'; reasons: string[] } {
  const reasons: string[] = [];
  if (params.requireApproval) {
    reasons.push('sender requested Luke approval');
  }
  const text = `${params.title || ''}\n${params.body || ''}\n${params.prompt || ''}`;

  // Strip benign negative phrases like "no paid generation", "nothing publishes", "no deploy"
  // so routine safety disclaimers don't falsely trigger external-risk flags.
  const sanitized = text.replace(
    /\b(?:no|not|without|never|don't|do not|nothing|zero|skip(?:ping)?)\s+(?:new\s+)?(?:paid(?:\s+generation|\s+api|\s+credits|\s+spend)?|publish(?:ing|es|ed)?|deploy(?:ing|s|ed|ment)?|external\s+send|email(?:ing|s)?|post(?:ing|s)?|spend(?:ing)?|delet(?:e|ing)|remov(?:e|ing)|credits?)\b/gi,
    ' '
  );

  const checks: Array<{ re: RegExp; reason: string; high?: boolean }> = [
    {
      re: /\b(?:publish\s+to|post\s+to|upload\s+to\s+(?:youtube|tiktok|linkedin|instagram)|schedule\s+(?:a\s+|the\s+)?(?:post|tweet|newsletter|email)|send\s+(?:an?\s+|the\s+)?(?:email|newsletter|slack|dm|client\s+message)|email\s+(?:the\s+)?client|go\s+live\s+on)\b/i,
      reason: 'external publishing or client messaging',
      high: true,
    },
    {
      re: /\b(?:deploy\b|redeploy|cloudflare|wrangler|vercel|convex\s+deploy|dns\s+record|git\s+push|merge\s+pr|open\s+pr|production\s+db|prod\s+env|launchctl|brew\s+install|sudo\b|rm\s+-rf|drop\s+table)\b/i,
      reason: 'production deploy, git push, or system change',
      high: true,
    },
    {
      re: /\b(?:elevenlabs|kling\b|runway\b|artlist|veo\b|heygen|midjourney|paid\s+api|buy\s+credits|spend\s+\$|invoice|stripe|billing|purchase)\b/i,
      reason: 'paid API credits or billing',
      high: true,
    },
    {
      re: /\b(?:api[_\s-]?key|secret\s+key|webhook[_\s-]?secret|password|oauth|sign\s+in\s+to|log\s+in\s+to|credential|vault-token|rotat(?:e|ing)\s+(?:key|token|secret))\b/i,
      reason: 'credentials, tokens, or account sign-in',
      high: true,
    },
    {
      re: /(?:~\/\.claude|~\/\.relay-worker|\/etc\/|~\/Library\/LaunchAgents|Desktop\/(?:Cami|Bob|Adam|Zach|Lucy)\/CLAUDE\.md)/i,
      reason: 'agent or system configuration outside Studio Drive',
    },
  ];

  let hasHigh = false;
  for (const c of checks) {
    if (c.re.test(sanitized)) {
      reasons.push(c.reason);
      if (c.high) hasHigh = true;
    }
  }

  if (reasons.length > 0) {
    return { autoApprove: false, risk: hasHigh ? 'high' : 'medium', reasons };
  }
  return { autoApprove: true, risk: 'low', reasons: [] };
}

export async function createAgentDelegationAsk(params: {
  fromAgentId: string;
  toAgentId: string;
  title: string;
  body?: string;
  prompt: string;
  projectId?: string | null;
  notifySender?: boolean;
  expiresHours?: number;
  requireApproval?: boolean;
}): Promise<{
  item: NeedsYouItem;
  autoApproved: boolean;
  turnId: string | null;
  riskReasons: string[];
}> {
  const fromAgent = getAgent(params.fromAgentId);
  const toAgent = getAgent(params.toAgentId);
  if (!toAgent) {
    throw new Error(`Unknown target agent '${params.toAgentId}'`);
  }
  const fromId = fromAgent?.id || params.fromAgentId.toLowerCase();
  const fromName = fromAgent?.name || capitalize(fromId);
  const toName = toAgent.name || capitalize(toAgent.id);
  const cleanTitle = String(params.title || '').trim().slice(0, 140);
  const cleanPrompt = String(params.prompt || '').trim();
  const cleanBody = String(params.body || '').trim() || cleanPrompt.slice(0, 500);
  const expiresHours = Math.min(Math.max(Number(params.expiresHours) || 24, 1), 168);

  const riskEval = classifyDelegationRisk({
    title: cleanTitle,
    body: cleanBody,
    prompt: cleanPrompt,
    requireApproval: params.requireApproval,
  });

  if (riskEval.autoApprove) {
    const pingLine =
      params.notifySender !== false && fromId && fromId !== toAgent.id && getAgent(fromId)
        ? `\n\nWhen finished (or if blocked), send a short status summary back to ${fromName} via:\n  ~/.local/bin/yueh-helper msg send --to ${fromId} "<concise result with output paths>"`
        : '';
    const safetyFence =
      `\n\n[Auto-approved internal studio handoff scope: work inside ~/Studio/Clients and local project working folders only. Do NOT publish externally, deploy to production, push to git remotes, spend paid API credits, or delete existing approved source files. If any step requires those, stop and raise a ~/.relay-worker/relay-ask card to Luke.]`;
    const delegatedPrompt = `Delegated task requested by ${fromName} (auto-started as low-risk internal studio work):\nTitle: ${cleanTitle}\n\n${cleanPrompt}${safetyFence}${pingLine}`;

    const started = await startChatTurn({
      agent_id: toAgent.id,
      conversation_id: null,
      project_id: params.projectId || null,
      prompt: delegatedPrompt,
    });

    logActivity(
      'relay',
      'delegation.auto_started',
      `Auto-started ${fromName}'s internal handoff to ${toName}: ${cleanTitle} (turn ${started.turn.id}).`,
      params.projectId || null
    );

    const infoItem = createNeedsYouItem({
      project_id: params.projectId || null,
      stage_id: null,
      kind: 'info',
      title: `Handoff started: ${fromName} → ${toName} (${cleanTitle})`,
      body: `${cleanBody}\n\nAuto-started as internal studio work (no publishing, deploys, or paid spend). ${toName} will message ${fromName} when done.`,
      risk: 'low',
      machine: toAgent.machine_name || toName,
      options: [],
      answer_mode: 'phone',
      require_face_id: false,
      expires_at: hoursFromNowIso(72),
      meta: {
        delegation: true,
        auto_approved: true,
        turn_id: started.turn.id,
        from_agent: fromId,
        to_agent: toAgent.id,
        agent_id: fromId,
        agent_name: fromName,
        task_title: cleanTitle,
        notify_sender: params.notifySender !== false,
        wake_agent: false,
      },
    });
    eventBus.publish({ type: 'item.updated', itemId: infoItem.id });

    return {
      item: infoItem,
      autoApproved: true,
      turnId: started.turn.id,
      riskReasons: [],
    };
  }

  const item = createNeedsYouItem({
    project_id: params.projectId || null,
    stage_id: null,
    kind: 'agent_ask',
    title: `${fromName} wants ${toName} to: ${cleanTitle}`,
    body: `${cleanBody}\n\nNeeds your approval because: ${riskEval.reasons.join(', ')}.`,
    risk: riskEval.risk,
    machine: toAgent.machine_name || toName,
    options: [
      { id: 'approve', label: `Approve & run on ${toName}`, style: 'primary' },
      {
        id: 'approve_with_note',
        label: 'Approve with note',
        style: 'default',
        input: { type: 'text', label: `Extra direction for ${toName}`, required: true },
      },
      { id: 'decline', label: 'Decline', style: 'destructive' },
    ],
    answer_mode: 'phone',
    require_face_id: false,
    expires_at: hoursFromNowIso(expiresHours),
    meta: {
      delegation: true,
      auto_approved: false,
      risk_reasons: riskEval.reasons,
      from_agent: fromId,
      to_agent: toAgent.id,
      agent_id: fromId,
      agent_name: fromName,
      task_title: cleanTitle,
      task_prompt: cleanPrompt,
      notify_sender: params.notifySender !== false,
      wake_agent: false,
    },
  });
  eventBus.publish({ type: 'item.updated', itemId: item.id });
  void rewriteAskCardToPlainEnglish(item.id);
  return {
    item,
    autoApproved: false,
    turnId: null,
    riskReasons: riskEval.reasons,
  };
}

const MAX_YUEH_REPLY_FILE_BYTES = 25 * 1024 * 1024;
const VALID_YUEH_FILE_ID = /^[A-Za-z0-9._:-]{1,100}$/;
const VALID_SHA256 = /^[a-f0-9]{64}$/;

function collectReplyFilesForYueh(
  summary: string,
  workerFiles?: WorkerUploadedFile[]
): Array<{ file_id: string; name: string; size: number; sha256: string }> {
  const result: Array<{ file_id: string; name: string; size: number; sha256: string }> = [];
  const seenIds = new Set<string>();
  const seenShas = new Set<string>();

  for (const wf of workerFiles || []) {
    if (result.length >= 10) break;
    const id = String(wf?.file_id || '').trim();
    const name = path.basename(String(wf?.name || '')).slice(0, 80);
    const size = Number(wf?.size);
    const sha256 = String(wf?.sha256 || '').trim().toLowerCase();
    if (
      !VALID_YUEH_FILE_ID.test(id) ||
      !name ||
      !Number.isInteger(size) ||
      size <= 0 ||
      size > MAX_YUEH_REPLY_FILE_BYTES ||
      !VALID_SHA256.test(sha256)
    ) {
      continue;
    }
    if (seenIds.has(id) || seenShas.has(sha256)) continue;
    seenIds.add(id);
    seenShas.add(sha256);
    result.push({ file_id: id, name, size, sha256 });
  }

  // Also check if the reply mentions real files in the shared Dropbox Clients/ folder on this hub
  if (summary && result.length < 10) {
    const candidates = new Set<string>();
    const backtickRe = /`([^`\n]{3,260})`/g;
    let m: RegExpExecArray | null;
    while ((m = backtickRe.exec(summary)) !== null) {
      const tok = m[1].trim();
      if (tok.toLowerCase().includes('clients/')) candidates.add(tok);
    }
    const bareRe = /\bClients\/[A-Za-z0-9._\-\/ ]+?(?=[,;:)\n]|$)/g;
    while ((m = bareRe.exec(summary)) !== null) {
      candidates.add(m[0].trim());
    }

    for (const raw of candidates) {
      if (result.length >= 10) break;
      const resolved = resolveSafeClientsPath(raw);
      if (!resolved || resolved.stat.isDirectory()) continue;
      if (resolved.stat.size <= 0 || resolved.stat.size > MAX_YUEH_REPLY_FILE_BYTES) continue;
      try {
        ensureDownloadedIfNeeded(resolved.absPath);
        const buf = fs.readFileSync(resolved.absPath);
        if (buf.length <= 0 || buf.length > MAX_YUEH_REPLY_FILE_BYTES) continue;
        const sha256 = crypto.createHash('sha256').update(buf).digest('hex');
        if (seenShas.has(sha256)) continue;
        const id = makeId('fil');
        const baseName = path.basename(resolved.absPath).slice(0, 80);
        const safeDiskName = baseName.replace(/[^a-zA-Z0-9._-]/g, '_') || 'file.bin';
        const storedPath = path.join(UPLOADS_DIR, `${Date.now()}_${id}_${safeDiskName}`);
        fs.writeFileSync(storedPath, buf);
        const saved = recordUploadedFile({
          id,
          name: baseName,
          stored_path: storedPath,
          mime_type: getMimeType(baseName),
          size: buf.length,
          sha256,
        });
        seenIds.add(saved.id);
        seenShas.add(sha256);
        result.push({
          file_id: saved.id,
          name: saved.name,
          size: saved.size ?? buf.length,
          sha256: saved.sha256 ?? sha256,
        });
      } catch {
        // Non-fatal
      }
    }
  }

  return result;
}

async function executeAgentChatTurn(turn: ChatTurn): Promise<void> {
  const agent = getAgent(turn.agent_id);
  if (!agent) {
    updateChatTurn(turn.id, { status: 'failed' });
    const ev = appendChatTurnEvent(turn.id, 'failed', { message: `Unknown agent '${turn.agent_id}'` });
    publishTurnEvent(turn, ev);
    finishChatTurnAndDrainQueue(turn.agent_id, turn.conversation_id, turn.id);
    return;
  }

  const history = listConversationHistory(turn.agent_id, turn.conversation_id, turn.id, 16);
  const fullPrompt = buildChatPromptWithHistory(agent.name, turn, history, true);

  const chatUseChrome = CHROME_TASK_RE.test(turn.prompt || '');
  const dispatched = workerHub.dispatch(
    {
      taskId: turn.id,
      kind: 'chat',
      agentId: agent.id,
      projectId: turn.project_id,
      prompt: fullPrompt,
      providerHint: chatUseChrome ? 'anthropic' : undefined,
      modelHint: agent.model,
      resourceLocks: chatUseChrome ? ['chrome', 'desktop_control'] : undefined,
      context: {
        files: turn.files,
        conversationId: turn.conversation_id,
        useChrome: chatUseChrome,
      },
    },
    {
      onProgress: (_chunk) => {
        // Do not leak raw runner log lines (e.g. "[cami] Started in /Users/...") into Yueh chat progress
      },
      onAsk: (ask) => {
        if (getChatTurn(turn.id)?.status === 'cancelled') return;
        const item = createStandaloneAgentAsk({
          agentId: agent.id,
          ask,
          conversationId: turn.conversation_id,
          projectId: turn.project_id,
          sourceTurnId: turn.id,
          wakeAgent: true,
        });
        const ev = appendChatTurnEvent(turn.id, 'ask', {
          item_id: item.external_id,
          needs_you_id: item.id,
          title: item.title,
          body: item.body,
          options: item.options,
        });
        publishTurnEvent(turn, ev);
      },
      onComplete: (result) => {
        try {
          if (getChatTurn(turn.id)?.status === 'cancelled') return;
          const rawExtracted = extractInlineAsks(result.rawOutput || result.summary || '');
          const summaryExtracted = extractInlineAsks(result.summary || '');
          const allAsks = rawExtracted.asks.length > 0 ? rawExtracted.asks : summaryExtracted.asks;
          for (const ask of allAsks) {
            const item = createStandaloneAgentAsk({
              agentId: agent.id,
              ask,
              conversationId: turn.conversation_id,
              projectId: turn.project_id,
              sourceTurnId: turn.id,
              wakeAgent: true,
            });
            const askEv = appendChatTurnEvent(turn.id, 'ask', {
              item_id: item.external_id,
              needs_you_id: item.id,
              title: item.title,
              body: item.body,
              options: item.options,
            });
            publishTurnEvent(turn, askEv);
          }

          const cleanReply = summaryExtracted.cleaned || result.summary;
          const replyFiles = collectReplyFilesForYueh(cleanReply, result.files);
          updateChatTurn(turn.id, { status: 'completed', reply: cleanReply });
          const ev = appendChatTurnEvent(turn.id, 'reply', {
            text: cleanReply,
            files: replyFiles,
            artifacts: result.artifacts,
          });
          publishTurnEvent(turn, ev);
        } finally {
          finishChatTurnAndDrainQueue(turn.agent_id, turn.conversation_id, turn.id);
        }
      },
      onError: (errMsg) => {
        try {
          if (getChatTurn(turn.id)?.status === 'cancelled') return;
          updateChatTurn(turn.id, { status: 'failed' });
          const ev = appendChatTurnEvent(turn.id, 'failed', { message: errMsg });
          publishTurnEvent(turn, ev);
        } finally {
          finishChatTurnAndDrainQueue(turn.agent_id, turn.conversation_id, turn.id);
        }
      },
    }
  );

  if (dispatched) {
    const workingEv = appendChatTurnEvent(turn.id, 'progress', {
      text: `${agent.name} is working on it`,
    });
    publishTurnEvent(turn, workingEv);
    return;
  }

  try {
    const workingEv = appendChatTurnEvent(turn.id, 'progress', {
      text: `${agent.name} is working on it`,
    });
    publishTurnEvent(turn, workingEv);

    const completion = await generateCompletion({
      role: 'orchestrator_chat',
      system: agent.system_prompt,
      prompt: fullPrompt,
      effort: agent.effort,
      overrideProvider: agent.provider === 'cli' ? 'anthropic' : agent.provider,
      overrideModel: agent.model,
    });

    if (getChatTurn(turn.id)?.status === 'cancelled') return;

    if (completion?.text) {
      const replyFiles = collectReplyFilesForYueh(completion.text);
      updateChatTurn(turn.id, { status: 'completed', reply: completion.text });
      const ev = appendChatTurnEvent(turn.id, 'reply', {
        text: completion.text,
        files: replyFiles,
      });
      publishTurnEvent(turn, ev);
    } else {
      const offlineMsg = `${agent.name}'s Mac (${agent.machine_name || agent.id}) is offline. Connect it under Agents or turn on "Run on this Mac" in Settings.`;
      updateChatTurn(turn.id, { status: 'failed', reply: offlineMsg });
      const ev = appendChatTurnEvent(turn.id, 'failed', { message: offlineMsg });
      publishTurnEvent(turn, ev);
    }
  } catch (err) {
    if (getChatTurn(turn.id)?.status === 'cancelled') return;
    const msg = (err as Error)?.message || 'Agent chat error';
    updateChatTurn(turn.id, { status: 'failed' });
    const ev = appendChatTurnEvent(turn.id, 'failed', { message: msg });
    publishTurnEvent(turn, ev);
  } finally {
    finishChatTurnAndDrainQueue(turn.agent_id, turn.conversation_id, turn.id);
  }
}

function capitalize(s: string): string {
  return s ? s.charAt(0).toUpperCase() + s.slice(1) : s;
}

// ---------- Hace Hosted Review Lifecycle & Poller ----------

const MAX_HACE_AUTO_ROUNDS = 5;

export async function sendStageToHace(params: {
  projectId: string;
  stageId: string;
  reviewers?: string | string[];
  mode?: HaceMode;
}): Promise<{ review: HaceReviewRecord; project: ProjectWithStages }> {
  const project = getProject(params.projectId);
  const stage = getStage(params.stageId);
  if (!project || !stage || stage.project_id !== project.id) {
    throw new Error('Project or stage not found');
  }

  const review = await openHaceReviewForStage(params);

  // Hold stage for approval & clear any previous waiting approval cards on this stage
  for (const wid of withdrawWaitingItemsForStage(stage.id, ['stage_approval'])) {
    eventBus.publish({ type: 'item.updated', itemId: wid });
  }
  updateStage(stage.id, { state: 'needs_approval', requires_approval: true });
  updateProject(project.id, { state: 'waiting_approval' });

  const defaultEmail = (getSettings().hace_default_reviewer_email || 'luke@joinamply.com')
    .trim()
    .toLowerCase();
  const linkLines = review.links.map((l) => {
    const isLuke = l.email.toLowerCase() === defaultEmail;
    return isLuke
      ? `Review link (${l.email}): ${l.url}`
      : `Send private review link to ${l.email}: ${l.url}`;
  });
  const body = [
    `Round ${review.round_number} is open in Hace for "${stage.title}".`,
    ...linkLines,
    'Once a reviewer approves or requests changes in Hace, Relay advances or revises automatically.',
  ].join('\n\n');

  const item = createNeedsYouItem({
    project_id: project.id,
    stage_id: stage.id,
    kind: 'stage_approval',
    title: `Review in Hace: ${stage.title}${review.round_number > 1 ? ` (Round ${review.round_number})` : ''}`,
    body: body.slice(0, 1200),
    risk: stage.risk_tier === 2 ? 'high' : 'low',
    machine: getAgent(stage.owner)?.machine_name || os.hostname(),
    options: [
      { id: 'approve', label: 'Approve in Relay anyway', style: 'primary' },
      {
        id: 'revise',
        label: 'Ask for changes',
        style: 'default',
        input: { type: 'text', label: 'What should change?', required: true },
      },
      { id: 'pause', label: 'Pause project', style: 'destructive' },
    ],
    answer_mode: 'phone',
    expires_at: review.expires_at || hoursFromNowIso(24 * 14),
    stages: stagesToYuehSummary(listStages(project.id)),
    meta: {
      hace_review_id: review.id,
      hace_round: review.round_number,
      hace_links: review.links,
    },
  });

  const linkedReview = updateHaceReview(review.id, { needs_you_item_id: item.id })!;

  logActivity(
    'orchestrator',
    'hace.opened',
    `Opened Hace review Round ${review.round_number} for ${stage.title.toLowerCase()} (${review.links.map((l) => l.email).join(', ')}).`,
    project.id,
    { stageId: stage.id, reviewId: review.id, itemId: item.id }
  );
  eventBus.publish({ type: 'item.updated', itemId: item.id });
  eventBus.publish({ type: 'project.updated', projectId: project.id });
  notifyGatewayForProject(project, {
    status: 'review_ready',
    event_type: 'request.review_ready',
    relay_stage_id: stage.id,
    progress_text: `Round ${review.round_number} ready for review in Hace (${stage.title}).`,
    hace_links: review.links.map((l) => ({
      label: stage.title,
      email: l.email,
      url: l.url,
      round: review.round_number,
      status: review.status,
    })),
  });

  return { review: linkedReview, project: getProjectWithStages(project.id)! };
}

export async function cancelStageHaceReview(
  reviewId: string,
  reason?: string
): Promise<{ review: HaceReviewRecord; project: ProjectWithStages | null }> {
  const review = await cancelHaceReview(reviewId, reason);
  if (review.needs_you_item_id) {
    withdrawItem(review.needs_you_item_id);
    eventBus.publish({ type: 'item.updated', itemId: review.needs_you_item_id });
  }
  logActivity(
    'luke',
    'hace.canceled',
    `Canceled Hace review Round ${review.round_number} (${review.id}).`,
    review.project_id,
    { stageId: review.stage_id, reviewId: review.id }
  );
  eventBus.publish({ type: 'project.updated', projectId: review.project_id });
  return { review, project: getProjectWithStages(review.project_id) };
}

export async function applyHaceReviewPoll(reviewId: string): Promise<{
  review: HaceReviewRecord;
  changed: boolean;
  project: ProjectWithStages | null;
}> {
  const { record, justBecameTerminal } = await fetchHaceReviewStatus(reviewId);
  if (!justBecameTerminal) {
    return { review: record, changed: false, project: getProjectWithStages(record.project_id) };
  }

  const project = getProject(record.project_id);
  const stage = getStage(record.stage_id);

  // Clear the waiting "Review in Hace" Needs-you item now that Hace has a terminal result
  if (record.needs_you_item_id) {
    withdrawItem(record.needs_you_item_id);
    eventBus.publish({ type: 'item.updated', itemId: record.needs_you_item_id });
  }

  if (!project || !stage) {
    return { review: record, changed: true, project: null };
  }

  const hasComments = Array.isArray(record.comments) && record.comments.length > 0;
  const summaryText = String(record.summary || '').trim();
  const summaryRequestsRevision =
    Boolean(summaryText) &&
    /\b(not\s+(?:ready|sexy|polished|good\s+enough)|isn'?t\s+(?:ready|sexy|polished|good\s+enough)|needs?\s+(?:changes|work|fixing|re-?render)|re-?render|redo|fix\s+(?:these|this|the))\b/i.test(
      summaryText
    );
  const treatAsRevision =
    record.status === 'completed' &&
    (record.decision === 'changes_requested' ||
      record.decision === 'approved_with_changes' ||
      (record.decision === 'approved' && (hasComments || summaryRequestsRevision)));

  // Client-facing Hace reviews NEVER auto-dispatch agents directly from external feedback.
  // Approvals log an update for Luke; changes/comments always gate through a Needs-you card first.
  if (record.audience === 'client') {
    const who = record.reviewer_email || 'Client reviewer';
    if (record.status === 'completed' && !treatAsRevision && record.decision === 'approved') {
      const infoItem = createNeedsYouItem({
        project_id: project.id,
        stage_id: stage.id,
        kind: 'info',
        title: `Client approved in Hace: ${stage.title}`,
        body: summaryText
          ? `${who} approved "${stage.title}" (Client Round ${record.round_number}).\n\nClient note: ${summaryText}`
          : `${who} approved "${stage.title}" (Client Round ${record.round_number}).`,
        risk: 'low',
        machine: os.hostname(),
        options: [],
        answer_mode: 'phone',
        expires_at: hoursFromNowIso(24 * 7),
        stages: stagesToYuehSummary(listStages(project.id)),
      });
      eventBus.publish({ type: 'item.updated', itemId: infoItem.id });
      logActivity(
        'orchestrator',
        'hace.client_approved',
        `Client (${who}) approved ${stage.title.toLowerCase()} in Hace (Round ${record.round_number}).`,
        project.id,
        { stageId: stage.id, reviewId: record.id }
      );
      eventBus.publish({ type: 'project.updated', projectId: project.id });
      return { review: record, changed: true, project: getProjectWithStages(project.id) };
    }

    if (treatAsRevision) {
      const feedback = formatHaceChangesFeedback(record);
      const ownerName = agentDisplayName(stage.owner);
      const gateItem = createNeedsYouItem({
        project_id: project.id,
        stage_id: stage.id,
        kind: 'stage_approval',
        title: `Client feedback in Hace: ${stage.title}`,
        body: `${who} left ${record.comments.length} comment${record.comments.length === 1 ? '' : 's'} on Client Round ${record.round_number}.\n\n${feedback.slice(0, 950)}`,
        risk: 'medium',
        machine: getAgent(stage.owner)?.machine_name || os.hostname(),
        options: [
          {
            id: 'revise',
            label: `Send to ${ownerName} with client notes`,
            style: 'primary',
            input: {
              type: 'text',
              label: 'Extra guidance for the agent (optional)',
              required: false,
            },
          },
          { id: 'approve', label: 'Ignore client notes / keep as-is', style: 'default' },
          { id: 'pause', label: 'Pause project', style: 'destructive' },
        ],
        answer_mode: 'phone',
        expires_at: hoursFromNowIso(24 * 7),
        stages: stagesToYuehSummary(listStages(project.id)),
        meta: {
          client_hace_feedback: feedback,
          client_hace_review_id: record.id,
          client_reviewer_email: who,
        },
      });
      logActivity(
        'orchestrator',
        'hace.client_feedback',
        `Client (${who}) sent feedback in Hace on ${stage.title.toLowerCase()} — gated in Needs you for Luke.`,
        project.id,
        { stageId: stage.id, reviewId: record.id, itemId: gateItem.id }
      );
      eventBus.publish({ type: 'item.updated', itemId: gateItem.id });
      eventBus.publish({ type: 'project.updated', projectId: project.id });
      return { review: record, changed: true, project: getProjectWithStages(project.id) };
    }
  }

  if (record.status === 'completed' && record.decision === 'approved' && !treatAsRevision) {
    const linkedItem = record.needs_you_item_id ? getNeedsYouItem(record.needs_you_item_id) : null;
    const isBlockedWithoutOutput =
      isAgentPreWorkBlocker(stage.output_summary) && !stageHasOwnOutputFiles(project, stage);
    const needsExplicitChoice =
      Boolean(linkedItem && linkedItem.state === 'waiting' && isMultiChoiceAskItem(linkedItem));

    if (isBlockedWithoutOutput || needsExplicitChoice) {
      const who = record.reviewer_email || 'Reviewer';
      if (linkedItem && linkedItem.state === 'waiting') {
        updateNeedsYouBody(linkedItem.id, linkedItem.body, { hace_preview_approved: true });
        eventBus.publish({ type: 'item.updated', itemId: linkedItem.id });
      }
      logActivity(
        'orchestrator',
        'hace.approved_needs_choice',
        needsExplicitChoice
          ? `Approved preview in Hace (Round ${record.round_number}, ${who}) — keeping "${linkedItem!.title}" open in Needs you so Luke can pick an option.`
          : `Approved preview in Hace (Round ${record.round_number}, ${who}), but ${stage.title.toLowerCase()} is blocked with no stage deliverables — keeping stage open for Luke.`,
        project.id,
        { stageId: stage.id, reviewId: record.id, itemId: linkedItem?.id || null }
      );
      eventBus.publish({ type: 'project.updated', projectId: project.id });
      return { review: record, changed: true, project: getProjectWithStages(project.id) };
    }

    updateStage(stage.id, { state: 'completed', completed_at: stage.completed_at || nowIso() });
    updateProject(project.id, { state: 'in_progress' });
    const who = record.reviewer_email || 'Reviewer';
    createStageDecisionInfoItem(project.id, stage, 'approved', 'hace');
    logActivity(
      'orchestrator',
      'hace.approved',
      `Approved ${stage.title.toLowerCase()} in Hace (Round ${record.round_number}, ${who}).`,
      project.id,
      { stageId: stage.id, reviewId: record.id }
    );
    eventBus.publish({ type: 'project.updated', projectId: project.id });

    if (summaryText) {
      await syncPendingPlanFromFeedback(project.id, summaryText, stage.title);
      const nextPending = listStages(project.id).find(
        (s) => s.state === 'pending' || s.state === 'ready'
      );
      if (nextPending) {
        queuedStageFeedback.set(
          nextPending.id,
          `Reviewer note from ${who} when approving "${stage.title}" in Hace (Round ${record.round_number}):\n${summaryText}\n\nMake sure this stage incorporates the reviewer note above.`
        );
      }
    }

    advanceProjectPipeline(project.id);
    return { review: record, changed: true, project: getProjectWithStages(project.id) };
  }

  if (treatAsRevision) {
    const feedback = formatHaceChangesFeedback(record);
    const who = record.reviewer_email || 'Reviewer';
    const wasApprovedWithFeedback = record.decision !== 'changes_requested';
    createStageDecisionInfoItem(project.id, stage, 'sent_back', 'hace');
    logActivity(
      'orchestrator',
      'hace.changes_requested',
      wasApprovedWithFeedback
        ? `Hace Round ${record.round_number} approved with changes on ${stage.title.toLowerCase()} (${who}, ${record.comments.length} comment${record.comments.length === 1 ? '' : 's'}) — sending back to ${capitalize(stage.owner)} to apply.`
        : `Hace Round ${record.round_number} requested changes on ${stage.title.toLowerCase()} (${who}, ${record.comments.length} comment${record.comments.length === 1 ? '' : 's'}).`,
      project.id,
      { stageId: stage.id, reviewId: record.id }
    );

    // Count actual completed revision rounds in this mode/audience (never count canceled/superseded rounds).
    const decidedRevisionRounds = listHaceReviewsForStage(stage.id).filter(
      (r) =>
        r.mode === record.mode &&
        r.audience === record.audience &&
        r.status === 'completed' &&
        (r.decision === 'changes_requested' || r.decision === 'approved_with_changes')
    ).length;

    if (decidedRevisionRounds < MAX_HACE_AUTO_ROUNDS) {
      updateStage(stage.id, { requires_approval: true });
      stageAutoFixCycleCounts.delete(stage.id);
      await syncPendingPlanFromFeedback(project.id, feedback, stage.title, {
        includeStageId: stage.id,
      });
      void runStage(project.id, stage.id, feedback);
    } else {
      updateStage(stage.id, { state: 'needs_approval' });
      updateProject(project.id, { state: 'paused' });
      const capItem = createNeedsYouItem({
        project_id: project.id,
        stage_id: stage.id,
        kind: 'stage_approval',
        title: `Hace review reached ${MAX_HACE_AUTO_ROUNDS} rounds: ${stage.title}`,
        body: feedback.slice(0, 1200),
        risk: 'medium',
        machine: getAgent(stage.owner)?.machine_name || os.hostname(),
        options: [
          {
            id: 'revise',
            label: 'Run another revision round',
            style: 'primary',
            input: { type: 'text', label: 'Extra guidance (optional)', required: false },
          },
          { id: 'approve', label: 'Approve and continue', style: 'default' },
          { id: 'pause', label: 'Keep paused', style: 'destructive' },
        ],
        answer_mode: 'phone',
        expires_at: hoursFromNowIso(24),
        stages: stagesToYuehSummary(listStages(project.id)),
        meta: {
          hace_feedback: feedback,
          hace_review_id: record.id,
          hace_round: record.round_number,
        },
      });
      eventBus.publish({ type: 'item.updated', itemId: capItem.id });
    }
    eventBus.publish({ type: 'project.updated', projectId: project.id });
    return { review: record, changed: true, project: getProjectWithStages(project.id) };
  }

  if (record.status === 'expired') {
    updateStage(stage.id, { state: 'needs_approval' });
    updateProject(project.id, { state: 'paused' });
    logActivity(
      'orchestrator',
      'hace.expired',
      `Hace review Round ${record.round_number} expired for ${stage.title.toLowerCase()}.`,
      project.id,
      { stageId: stage.id, reviewId: record.id }
    );
    const expItem = createNeedsYouItem({
      project_id: project.id,
      stage_id: stage.id,
      kind: 'stage_approval',
      title: `Hace review expired: ${stage.title}`,
      body: `Round ${record.round_number} expired without a decision. Open a new Hace review from the stage panel, approve here, or pause.`,
      risk: 'low',
      machine: getAgent(stage.owner)?.machine_name || os.hostname(),
      options: [
        { id: 'approve', label: 'Approve and continue', style: 'primary' },
        {
          id: 'revise',
          label: 'Ask for changes',
          style: 'default',
          input: { type: 'text', label: 'What should change?', required: true },
        },
        { id: 'pause', label: 'Keep paused', style: 'destructive' },
      ],
      answer_mode: 'phone',
      expires_at: hoursFromNowIso(24),
      stages: stagesToYuehSummary(listStages(project.id)),
    });
    eventBus.publish({ type: 'item.updated', itemId: expItem.id });
    eventBus.publish({ type: 'project.updated', projectId: project.id });
    return { review: record, changed: true, project: getProjectWithStages(project.id) };
  }

  eventBus.publish({ type: 'project.updated', projectId: project.id });
  return { review: record, changed: true, project: getProjectWithStages(project.id) };
}

let hacePollTimer: ReturnType<typeof setInterval> | null = null;
let hacePollInFlight = false;

async function closeOpenHaceReviewsForStage(
  stageId: string,
  reason: string,
  includeClient = false
): Promise<number> {
  const open = listHaceReviewsForStage(stageId).filter(
    (r) =>
      (r.status === 'open' || r.status === 'uploading') &&
      (includeClient || r.audience !== 'client')
  );
  let closed = 0;
  for (const rev of open) {
    try {
      await cancelHaceReview(rev.id, reason);
    } catch {
      updateHaceReview(rev.id, {
        status: 'canceled',
        decided_at: nowIso(),
      });
    }
    closed++;
  }
  return closed;
}

export async function pollAllActiveHaceReviews(): Promise<void> {
  if (hacePollInFlight) return;
  const active = listActiveHaceReviews();
  if (active.length === 0) return;
  hacePollInFlight = true;
  try {
    for (const rev of active) {
      const project = getProject(rev.project_id);
      const stage = getStage(rev.stage_id);
      if (!project || !stage) {
        await closeOpenHaceReviewsForStage(rev.stage_id, 'Project or stage removed in Relay', true);
        continue;
      }
      if (
        rev.audience !== 'client' &&
        (project.state === 'completed' || stage.state === 'completed' || stage.state === 'skipped')
      ) {
        await closeOpenHaceReviewsForStage(rev.stage_id, 'Stage already completed or skipped in Relay');
        continue;
      }
      if (rev.audience !== 'client' && project.state === 'paused') {
        continue;
      }
      try {
        await applyHaceReviewPoll(rev.id);
      } catch (err) {
        console.error(`[hace] poll error for ${rev.id}:`, (err as Error).message);
      }
    }
  } finally {
    hacePollInFlight = false;
  }
}

export function startHacePoller(intervalMs = 20_000): void {
  if (hacePollTimer) return;
  hacePollTimer = setInterval(() => {
    void pollAllActiveHaceReviews();
  }, intervalMs);
}

// ---------- Orphaned & Silent Stage Reconciliation Watchdog ----------

let stageWatchdogTimer: ReturnType<typeof setInterval> | null = null;
let stageWatchdogInFlight = false;
let stageWatchdogHooked = false;

export async function reconcileOrphanedStages(params?: {
  onlyAgentId?: string;
  minStaleMs?: number;
  reason?: string;
}): Promise<{ recovered: string[]; failed: string[]; queuedForReconnect: string[] }> {
  const onlyAgentId = params?.onlyAgentId?.toLowerCase();
  const minStaleMs = params?.minStaleMs ?? 0;
  const reason = params?.reason || 'worker reconnect or hub restart';
  const recovered: string[] = [];
  const failed: string[] = [];
  const queuedForReconnect: string[] = [];

  const waitingStageIds = new Set(
    listNeedsYouItems({ state: 'waiting', limit: 200 })
      .items.map((it) => it.stage_id)
      .filter((id): id is string => Boolean(id))
  );

  const now = Date.now();
  for (const project of listProjects()) {
    if (project.state === 'completed' || project.state === 'paused' || project.state === 'brief_review') {
      continue;
    }
    const stages = listStages(project.id);
    for (const stage of stages) {
      if (onlyAgentId && stage.owner.toLowerCase() !== onlyAgentId) continue;

      // Case A: Stage left in `running` in DB with no live worker task and no in-flight hub review/API call
      if (stage.state === 'running') {
        if (
          workerHub.hasActiveTaskForStage(stage.id) ||
          inFlightOrchestratorStages.has(stage.id) ||
          waitingStageIds.has(stage.id)
        ) {
          continue;
        }
        const updatedMs = stage.updated_at ? new Date(stage.updated_at).getTime() : 0;
        if (minStaleMs > 0 && updatedMs > 0 && now - updatedMs < minStaleMs) {
          continue;
        }

        const agent = getAgent(stage.owner);
        const canRunNow = Boolean(
          agent &&
            (workerHub.isConnected(agent.id) ||
              workerHub.isSimulated(agent.id) ||
              agent.runner_mode === 'api' ||
              agent.run_on_hub)
        );

        appendStageLog(
          stage.id,
          `\n[hub] Detected orphaned running stage (${reason}; no live task on ${stage.owner}).\n`
        );

        // Reconnect / hub-startup interruptions shouldn't burn an agent's stage attempt budget (up to 2 free recoveries).
        const isReconnectInterruption = /reconnected|hub startup/i.test(reason);
        const counts = transientStageRetryCounts.get(stage.id) || {
          busy75: 0,
          resume130: 0,
          runnerError: 0,
          reconnect: 0,
        };
        let effectiveAttemptCount = stage.attempt_count;
        if (isReconnectInterruption && counts.reconnect < 2 && stage.attempt_count > 0) {
          counts.reconnect += 1;
          transientStageRetryCounts.set(stage.id, counts);
          effectiveAttemptCount = Math.max(0, stage.attempt_count - 1);
          updateStage(stage.id, { attempt_count: effectiveAttemptCount });
        }

        if (effectiveAttemptCount >= stage.max_attempts) {
          failStageExecution(
            project.id,
            stage.id,
            `Stage was interrupted (${reason}) after ${effectiveAttemptCount}/${stage.max_attempts} attempts. Retry or pause.`
          );
          failed.push(stage.id);
          continue;
        }

        updateStage(stage.id, { state: 'ready' });
        eventBus.publish({ type: 'project.updated', projectId: project.id });

        if (canRunNow) {
          logActivity(
            'orchestrator',
            'stage.recovered',
            `Auto-resumed orphaned stage "${stage.title}" on ${stage.owner} after ${reason}.`,
            project.id,
            { stageId: stage.id, agentId: stage.owner }
          );
          recovered.push(stage.id);
          void runStage(
            project.id,
            stage.id,
            `Your previous run was interrupted (${reason}). Continue and complete this stage cleanly.`
          ).catch((err) => {
            console.error(`[watchdog] Auto-resume failed for ${stage.id}:`, (err as Error).message);
          });
        } else {
          logActivity(
            'orchestrator',
            'stage.queued_reconnect',
            `Queued interrupted stage "${stage.title}" to auto-resume when ${stage.owner} reconnects.`,
            project.id,
            { stageId: stage.id, agentId: stage.owner }
          );
          queuedForReconnect.push(stage.id);
        }
        continue;
      }

      // Case B: When a specific agent reconnects, also resume any `ready` stage that was interrupted earlier
      if (
        onlyAgentId &&
        stage.state === 'ready' &&
        stage.attempt_count > 0 &&
        stage.attempt_count < stage.max_attempts &&
        !waitingStageIds.has(stage.id) &&
        !stages.some((s) => s.state === 'running')
      ) {
        const agent = getAgent(stage.owner);
        if (agent && workerHub.isConnected(agent.id) && !workerHub.hasActiveTaskForAgent(agent.id)) {
          logActivity(
            'orchestrator',
            'stage.recovered',
            `Resumed queued stage "${stage.title}" now that ${stage.owner} is back online.`,
            project.id,
            { stageId: stage.id, agentId: stage.owner }
          );
          recovered.push(stage.id);
          void runStage(
            project.id,
            stage.id,
            `Your Mac reconnected after an earlier interruption. Continue and complete this stage cleanly.`
          ).catch((err) => {
            console.error(`[watchdog] Reconnect resume failed for ${stage.id}:`, (err as Error).message);
          });
        }
      }
    }
  }

  return { recovered, failed, queuedForReconnect };
}

function hasRecentProjectFileActivity(folderPath: string | null | undefined, windowMs = 10 * 60_000): boolean {
  if (!folderPath) return false;
  const resolved = resolveSafeClientsPath(folderPath);
  if (!resolved || !resolved.stat.isDirectory()) return false;
  const cutoff = Date.now() - windowMs;
  const skip = new Set(['node_modules', '.git', '.next', '.cache', 'target', '__pycache__']);
  let visited = 0;

  const walk = (dir: string, depth: number): boolean => {
    if (depth > 3 || visited > 250) return false;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return false;
    }
    for (const ent of entries) {
      if (visited > 250) return false;
      if (ent.name.startsWith('.') || skip.has(ent.name)) continue;
      visited++;
      const abs = path.join(dir, ent.name);
      try {
        const st = fs.statSync(abs);
        if (st.mtimeMs >= cutoff) return true;
        if (ent.isDirectory() && walk(abs, depth + 1)) return true;
      } catch {
        // ignore unreadable entries
      }
    }
    return false;
  };

  return walk(resolved.absPath, 0);
}

export async function checkSilentLiveStages(silentThresholdMs = 25 * 60 * 1000): Promise<string[]> {
  const alerted: string[] = [];
  const waitingStageIds = new Set(
    listNeedsYouItems({ state: 'waiting', limit: 200 })
      .items.map((it) => it.stage_id)
      .filter((id): id is string => Boolean(id))
  );
  const now = Date.now();

  for (const project of listProjects()) {
    if (project.state === 'completed' || project.state === 'paused') continue;
    for (const stage of listStages(project.id)) {
      if (stage.state !== 'running') continue;
      if (waitingStageIds.has(stage.id) || inFlightOrchestratorStages.has(stage.id)) continue;

      const active = workerHub.getActiveTaskForStage(stage.id);
      if (!active) continue;
      if (alertedSilentTaskIds.has(active.taskId)) continue;

      const updatedMs = stage.updated_at ? new Date(stage.updated_at).getTime() : active.lastActivityAt;
      const lastTouch = Math.max(active.lastActivityAt, updatedMs);
      if (now - lastTouch < silentThresholdMs) continue;

      // Probe the live worker on the Mac before ever bothering Luke
      const probe = await workerHub.probeTask(stage.owner, active.taskId, 6_000);
      const owner = getAgent(stage.owner);
      const ownerName = owner?.name || stage.owner;

      if (probe?.state === 'queued') {
        // Task is cleanly waiting in the worker's local slot queue behind another active task
        workerHub.touchTaskActivity(active.taskId);
        continue;
      }

      if (probe?.state === 'missing') {
        // Process died silently on the worker; clean up and let reconciliation recover or raise Retry
        workerHub.cancelStageTasks(stage.id);
        await reconcileOrphanedStages({
          onlyAgentId: stage.owner,
          minStaleMs: 0,
          reason: 'worker reported task process missing',
        });
        continue;
      }

      const recentFiles = hasRecentProjectFileActivity(project.folder_path, 10 * 60_000);
      const cpuPct = probe?.cpuPct ?? null;
      const cmds = probe?.childCommands || [];
      const activeMediaRender = cmds.some((c) =>
        /\b(blender|ffmpeg|ffprobe|resolve|davinci|render\.mjs|playwright)\b/i.test(c)
      );
      const tailLog = (stage.live_log || '').slice(-600);
      const agyWaitingIdleBg =
        /root agent idle;\s*waiting for \d+ background task/i.test(tailLog) &&
        !recentFiles &&
        !activeMediaRender &&
        (cpuPct === null || cpuPct < 15);
      // An idle Chrome/Node child sits at 1-3% CPU; require >= 8% CPU (or >= 3% CPU during an active
      // Blender/FFmpeg/Resolve/render.mjs process, or actual recent file writes) to count as actively working.
      const activelyWorking =
        Boolean(probe?.state === 'running' && probe.alive) &&
        !agyWaitingIdleBg &&
        ((cpuPct !== null && cpuPct >= 8.0) ||
          (activeMediaRender && (cpuPct === null || cpuPct >= 3.0)) ||
          recentFiles);

      if (activelyWorking) {
        const detail = [
          cmds.length ? cmds.slice(0, 4).join(', ') : null,
          cpuPct !== null ? `${cpuPct.toFixed(1)}% CPU` : null,
          recentFiles ? 'recent workspace file writes' : null,
        ]
          .filter(Boolean)
          .join(' · ');
        appendStageLog(
          stage.id,
          `\n[hub] Checked ${ownerName}: still actively working (${detail || 'process alive'}) — continuing.\n`
        );
        workerHub.touchTaskActivity(active.taskId);
        continue;
      }

      alertedSilentTaskIds.add(active.taskId);
      const mins = Math.round((now - lastTouch) / 60_000);
      const diagDetail = probe
        ? `Live check on ${owner?.machine_name || ownerName}: process ${
            cmds.length ? cmds.slice(0, 3).join(', ') : 'unknown'
          } at ${cpuPct !== null ? `${cpuPct.toFixed(1)}%` : '0%'} CPU with no recent workspace file writes.`
        : `No response from ${owner?.machine_name || ownerName} when probed — it may be waiting on a stuck command or macOS prompt.`;
      const item = createNeedsYouItem({
        project_id: project.id,
        stage_id: stage.id,
        kind: 'stage_failed',
        title: `${ownerName} appears stuck (${mins}m quiet): ${stage.title}`,
        body: `${ownerName} has not logged progress on "${stage.title}" for ${mins} minutes. ${diagDetail}`,
        risk: 'low',
        machine: owner?.machine_name || os.hostname(),
        options: [
          { id: 'retry', label: `Restart stage on ${ownerName}`, style: 'primary' },
          { id: 'pause', label: 'Pause project', style: 'default' },
        ],
        answer_mode: 'phone',
        expires_at: hoursFromNowIso(24),
        stages: stagesToYuehSummary(listStages(project.id)),
      });
      logActivity(
        'orchestrator',
        'stage.silent_alert',
        `${ownerName} appears stuck (${mins}m quiet) on "${stage.title}" — raised alert card.`,
        project.id,
        { stageId: stage.id, itemId: item.id, probe }
      );
      eventBus.publish({ type: 'item.updated', itemId: item.id });
      alerted.push(stage.id);
    }
  }
  return alerted;
}

export function startStageWatchdog(intervalMs = 120_000): void {
  if (!stageWatchdogHooked) {
    stageWatchdogHooked = true;
    workerHub.onAgentConnected((agentId) => {
      // Short delay so the newly registered worker finishes its handshake before dispatch
      setTimeout(() => {
        void reconcileOrphanedStages({
          onlyAgentId: agentId,
          minStaleMs: 0,
          reason: `${agentId} reconnected`,
        });
      }, 2_000);
    });
    // Reconcile any stages orphaned by a Relay hub restart after a 5s grace window for workers to reconnect
    setTimeout(() => {
      void reconcileOrphanedStages({ minStaleMs: 0, reason: 'hub startup' });
    }, 5_000);
  }
  if (!stageWatchdogTimer) {
    stageWatchdogTimer = setInterval(async () => {
      if (stageWatchdogInFlight) return;
      stageWatchdogInFlight = true;
      try {
        await reconcileOrphanedStages({ minStaleMs: 90_000, reason: 'stale running watchdog' });
        await checkSilentLiveStages(25 * 60 * 1000);
        for (const a of listAgents()) {
          drainQueuedStagesForAgent(a.id);
        }
      } catch (err) {
        console.error('[watchdog] Sweep error:', (err as Error).message);
      } finally {
        stageWatchdogInFlight = false;
      }
    }, intervalMs);
  }
}

// ---------- Priority Queue Control ----------

export function setProjectPriority(
  projectId: string,
  priority: 0 | 1 | 2
): ProjectWithStages | null {
  const normalized = (Math.max(0, Math.min(2, Number(priority) || 0)) as 0 | 1 | 2);
  const updated = updateProject(projectId, { priority: normalized });
  if (!updated) return null;
  const label = normalized === 2 ? 'Urgent' : normalized === 1 ? 'High' : 'Normal';
  logActivity('luke', 'project.priority', `Set priority to ${label} for ${updated.title}.`, updated.id, {
    priority: normalized,
  });
  eventBus.publish({ type: 'project.updated', projectId: updated.id });
  return getProjectWithStages(updated.id);
}

// ---------- Client-Facing Hace Delivery Loop ----------

export async function sendStageToClientHace(params: {
  projectId: string;
  stageId: string;
  email: string;
  expiresDays?: number;
}): Promise<{ review: HaceReviewRecord; project: ProjectWithStages | null }> {
  const email = String(params.email || '').trim();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw new Error('A valid client email address is required.');
  }
  const project = getProject(params.projectId);
  const stage = getStage(params.stageId);
  if (!project || !stage || stage.project_id !== project.id) {
    throw new Error('Project or stage not found.');
  }
  const review = await openHaceReviewForStage({
    projectId: project.id,
    stageId: stage.id,
    reviewers: [email],
    mode: 'real',
    audience: 'client',
    expiresDays: params.expiresDays || 14,
  });

  const linkUrl = review.links[0]?.url || '';
  const infoItem = createNeedsYouItem({
    project_id: project.id,
    stage_id: stage.id,
    kind: 'info',
    title: `Client Hace link ready: ${stage.title}`,
    body: `Share this private Round ${review.round_number} Hace review link with ${email}:\n${linkUrl}\n\nAny comments or change requests from ${email} will come to your Needs you inbox first before any agent runs.`,
    risk: 'low',
    machine: os.hostname(),
    options: [],
    answer_mode: 'phone',
    expires_at: review.expires_at,
    stages: stagesToYuehSummary(listStages(project.id)),
    meta: {
      hace_review_id: review.id,
      hace_round: review.round_number,
      hace_links: review.links,
      hace_audience: 'client',
      client_reviewer_email: email,
    },
  });
  updateHaceReview(review.id, { needs_you_item_id: infoItem.id });
  eventBus.publish({ type: 'item.updated', itemId: infoItem.id });
  logActivity(
    'luke',
    'hace.client_opened',
    `Opened client Hace review Round ${review.round_number} for ${stage.title.toLowerCase()} (${email}).`,
    project.id,
    { stageId: stage.id, reviewId: review.id, email }
  );
  eventBus.publish({ type: 'project.updated', projectId: project.id });
  notifyGatewayForProject(project, {
    status: 'review_ready',
    event_type: 'request.review_ready',
    relay_stage_id: stage.id,
    progress_text: `Client Hace review Round ${review.round_number} ready (${stage.title}).`,
    hace_links: review.links.map((l) => ({
      label: `${stage.title} (client)`,
      email: l.email,
      url: l.url,
      round: review.round_number,
      status: review.status,
    })),
  });
  return { review, project: getProjectWithStages(project.id) };
}

// ---------- Templates & Recurring Schedules ----------

export async function createProjectFromTemplate(params: {
  templateId: string;
  title?: string;
  client?: string;
  direction?: string;
  links?: string[];
  priority?: 0 | 1 | 2;
  autoStart?: boolean;
  source?: ProjectRecord['source'];
}): Promise<ProjectWithStages> {
  const tpl = getProjectTemplate(params.templateId);
  if (!tpl) throw new Error('Template not found');

  const title = (params.title || '').trim() || tpl.name;
  const client = params.client !== undefined ? params.client.trim() : tpl.client;
  const direction = (params.direction || '').trim() || tpl.direction || tpl.description;
  const assignees = Array.from(new Set(tpl.stages.map((s) => s.owner.toLowerCase()).filter(Boolean)));

  const project = createProjectRecord({
    title,
    direction,
    client,
    source: params.source || 'web',
    links: params.links || [],
    assignees,
    execution_mode: tpl.execution_mode,
    single_agent_id: tpl.single_agent_id,
    risk_tier: tpl.risk_tier,
    auto_advance: true,
  });

  if (params.priority) {
    updateProject(project.id, { priority: params.priority });
  }

  try {
    const workspace = ensureClientAndProjectWorkspace({
      client,
      projectTitle: title,
      projectId: project.id,
      initiativeType: 'project',
    });
    if (workspace?.folderPath) {
      updateProject(project.id, {
        folder_path: workspace.folderPath,
        initiative_owner: assignees[0] || null,
      });
    }
  } catch {
    // Non-fatal workspace creation
  }

  const maxAttempts = getSettings().max_attempts_default || 3;
  const brief: ProjectBrief = {
    summary: tpl.description || direction || `Project created from template "${tpl.name}".`,
    goals: [title],
    requirements: direction ? [direction] : [],
    success_criteria: ['All template stages completed and verified.'],
    deliverables: tpl.stages.flatMap((s) => s.deliverables || []),
    out_of_scope: [],
    notes: `Created from template "${tpl.name}" (${tpl.id}).`,
  };
  updateProject(project.id, { brief });

  const savedStages = replaceProjectStages(
    project.id,
    tpl.stages.map((s) => ({
      title: s.title,
      description: s.description,
      owner: s.owner,
      deliverables: s.deliverables || [],
      requires_approval: Boolean(s.requires_approval),
      risk_tier: s.risk_tier ?? 1,
      role: s.role || 'builder_well_specified',
      effort: s.effort || 'medium',
      write_scope: s.write_scope || '',
      max_attempts: maxAttempts,
      review_status: ((s.risk_tier ?? 1) === 2
        ? 'required'
        : (s.risk_tier ?? 1) === 1
          ? 'recommended'
          : 'none') as StageRecord['review_status'],
      provider_hint: (s.provider_hint as StageRecord['provider_hint']) || null,
      model_hint: s.model_hint || null,
    }))
  );

  logActivity(
    'orchestrator',
    'project.from_template',
    `Created "${title}" from template "${tpl.name}" (${savedStages.length} stages).`,
    project.id,
    { templateId: tpl.id }
  );

  if (params.autoStart) {
    return startProjectPipeline(project.id);
  }

  updateProject(project.id, { state: 'brief_review' });
  const stageListText = savedStages
    .map((s, i) => `${i + 1}. ${s.title} (${agentDisplayName(s.owner)})`)
    .join('\n');
  const item = createNeedsYouItem({
    project_id: project.id,
    kind: 'brief_approval',
    title: `Approve brief: ${title}`,
    body: `${brief.summary}\n\nPlanned stages (from template "${tpl.name}"):\n${stageListText}`,
    risk: 'low',
    machine: os.hostname(),
    options: [
      {
        id: 'approve',
        label: 'Approve & Start',
        style: 'primary',
        input: { type: 'text', label: 'Extra context or links (optional)', required: false },
      },
      {
        id: 'revise',
        label: 'Revise Brief',
        style: 'default',
        input: { type: 'text', label: 'What should change in the brief?', required: true },
      },
      { id: 'pause', label: 'Hold Project', style: 'destructive' },
    ],
    answer_mode: 'phone',
    expires_at: hoursFromNowIso(48),
    stages: stagesToYuehSummary(savedStages),
  });
  eventBus.publish({ type: 'item.updated', itemId: item.id });
  eventBus.publish({ type: 'project.updated', projectId: project.id });
  return getProjectWithStages(project.id)!;
}

let scheduleTimer: ReturnType<typeof setInterval> | null = null;
let scheduleSweepInFlight = false;

export async function runDueProjectSchedules(): Promise<string[]> {
  const now = new Date();
  const nowMs = now.getTime();
  const launched: string[] = [];
  for (const sch of listProjectSchedules()) {
    if (!sch.enabled) continue;
    if (!sch.next_run_at) continue;
    const dueMs = new Date(sch.next_run_at).getTime();
    if (!Number.isFinite(dueMs) || dueMs > nowMs) continue;

    // Advance next_run_at BEFORE launching so a transient error never tight-loops
    const nextRun = computeNextScheduleRun(
      {
        cadence: sch.cadence,
        day_of_week: sch.day_of_week,
        day_of_month: sch.day_of_month,
        time_hhmm: sch.time_hhmm,
      },
      new Date(nowMs + 60_000)
    );
    updateProjectSchedule(sch.id, { last_run_at: now.toISOString(), next_run_at: nextRun });

    try {
      const dateTag = now.toISOString().slice(0, 10);
      const proj = await createProjectFromTemplate({
        templateId: sch.template_id,
        title: `${sch.name} (${dateTag})`,
        client: sch.client || undefined,
        autoStart: sch.auto_start,
        source: 'api',
      });
      launched.push(proj.id);
      logActivity(
        'orchestrator',
        'schedule.triggered',
        `Recurring schedule "${sch.name}" created "${proj.title}".`,
        proj.id,
        { scheduleId: sch.id, templateId: sch.template_id }
      );
    } catch (err) {
      logActivity(
        'orchestrator',
        'schedule.error',
        `Recurring schedule "${sch.name}" failed: ${(err as Error).message}`,
        null,
        { scheduleId: sch.id }
      );
    }
  }
  return launched;
}

export function startScheduleRunner(intervalMs = 60_000): void {
  if (scheduleTimer) return;
  initRoutineRunner();
  scheduleTimer = setInterval(async () => {
    if (scheduleSweepInFlight) return;
    scheduleSweepInFlight = true;
    try {
      await runDueProjectSchedules();
      await sweepDueRoutines();
      expireRoutineDecisionCards();
    } catch (err) {
      console.error('[schedule] Runner error:', (err as Error).message);
    } finally {
      scheduleSweepInFlight = false;
    }
  }, intervalMs);
}

// ---------- Spend, Usage & Retry Analytics ----------

export function buildUsageAnalytics(window: '7d' | '30d' | 'all' = '30d'): UsageAnalyticsReport {
  const now = Date.now();
  const cutoffMs =
    window === '7d'
      ? now - 7 * 86_400_000
      : window === '30d'
        ? now - 30 * 86_400_000
        : 0;

  const projects = listProjects();
  const agentsMap = new Map(listAgents().map((a) => [a.id.toLowerCase(), a]));

  const totals = {
    stages_total: 0,
    stages_completed: 0,
    stages_retried: 0,
    total_attempts: 0,
    review_rounds: 0,
    input_tokens: 0,
    output_tokens: 0,
    cache_read_tokens: 0,
    cost_usd: 0,
  };

  const byProject = new Map<string, UsageBreakdownRow>();
  const byAgent = new Map<string, UsageBreakdownRow>();
  const byModel = new Map<string, UsageBreakdownRow>();
  const retriedStages: RetriedStageRow[] = [];

  const bump = (
    map: Map<string, UsageBreakdownRow>,
    key: string,
    label: string,
    sublabel: string | undefined,
    st: StageRecord,
    cost: number,
    inTok: number,
    outTok: number,
    cacheTok: number
  ) => {
    const row = map.get(key) || {
      key,
      label,
      sublabel,
      stages: 0,
      retried: 0,
      attempts: 0,
      input_tokens: 0,
      output_tokens: 0,
      cache_read_tokens: 0,
      cost_usd: 0,
    };
    row.stages += 1;
    if (st.attempt_count > 1) row.retried += 1;
    row.attempts += st.attempt_count || 0;
    row.input_tokens += inTok;
    row.output_tokens += outTok;
    row.cache_read_tokens += cacheTok;
    row.cost_usd += cost;
    map.set(key, row);
  };

  for (const proj of projects) {
    const stages = listStages(proj.id);
    for (const st of stages) {
      const ts = st.updated_at ? new Date(st.updated_at).getTime() : 0;
      if (cutoffMs > 0 && ts < cutoffMs) continue;
      if (st.state === 'pending' && st.attempt_count === 0 && !st.usage) continue;

      const u = st.usage;
      const inTok = Number(u?.input_tokens || 0);
      const outTok = Number(u?.output_tokens || 0);
      const cacheTok = Number(u?.cache_read_tokens || 0);
      const cost = Number(u?.cost_usd || 0);
      const reviewCount = Array.isArray(st.reviews) ? st.reviews.length : 0;

      totals.stages_total += 1;
      if (st.state === 'completed') totals.stages_completed += 1;
      if (st.attempt_count > 1) totals.stages_retried += 1;
      totals.total_attempts += st.attempt_count || 0;
      totals.review_rounds += reviewCount;
      totals.input_tokens += inTok;
      totals.output_tokens += outTok;
      totals.cache_read_tokens += cacheTok;
      totals.cost_usd += cost;

      bump(byProject, proj.id, proj.title, proj.client || 'Internal', st, cost, inTok, outTok, cacheTok);

      const ownerKey = (st.owner || 'orchestrator').toLowerCase();
      const agentRec = agentsMap.get(ownerKey);
      bump(
        byAgent,
        ownerKey,
        agentRec?.name || capitalize(ownerKey),
        agentRec?.title || undefined,
        st,
        cost,
        inTok,
        outTok,
        cacheTok
      );

      const prov = u?.provider || st.author_provider || st.provider_hint || 'unknown';
      const mod = u?.model || st.model_hint || 'default';
      const modelKey = `${prov}/${mod}`;
      bump(byModel, modelKey, mod, prov, st, cost, inTok, outTok, cacheTok);

      if (st.attempt_count > 1 || reviewCount > 1) {
        retriedStages.push({
          project_id: proj.id,
          project_title: proj.title,
          stage_id: st.id,
          stage_title: st.title,
          owner: agentRec?.name || capitalize(ownerKey),
          attempts: st.attempt_count,
          reviews: reviewCount,
          cost_usd: Number(cost.toFixed(4)),
          state: st.state,
        });
      }
    }
  }

  const sortRows = (rows: UsageBreakdownRow[]) =>
    rows
      .map((r) => ({ ...r, cost_usd: Number(r.cost_usd.toFixed(4)) }))
      .sort((a, b) => b.cost_usd - a.cost_usd || b.attempts - a.attempts || b.stages - a.stages);

  totals.cost_usd = Number(totals.cost_usd.toFixed(4));
  retriedStages.sort((a, b) => b.attempts - a.attempts || b.reviews - a.reviews || b.cost_usd - a.cost_usd);

  return {
    window,
    generated_at: nowIso(),
    totals,
    by_project: sortRows(Array.from(byProject.values())),
    by_agent: sortRows(Array.from(byAgent.values())),
    by_model: sortRows(Array.from(byModel.values())),
    top_retried_stages: retriedStages.slice(0, 12),
  };
}

// ---------- Studio Daily Digest (Relay & Yueh) ----------

export function buildStudioDigest(): StudioDigest {
  const projects = listProjects();
  const projectMap = new Map(projects.map((p) => [p.id, p]));
  const waiting = listNeedsYouItems({ state: 'waiting', limit: 30 }).items;
  const runningNow: StudioDigest['running_now'] = [];
  const queuedNext: StudioDigest['queued_next'] = [];
  const shipped24h: StudioDigest['shipped_last_24h'] = [];
  const cutoff24h = Date.now() - 86_400_000;

  for (const proj of projects) {
    if (proj.state === 'completed' && proj.updated_at) {
      const ts = new Date(proj.updated_at).getTime();
      if (ts >= cutoff24h) {
        shipped24h.push({
          project_id: proj.id,
          project_title: proj.title,
          client: proj.client || 'Internal',
          completed_at: proj.updated_at,
        });
      }
    }
    if (proj.state === 'completed' || proj.state === 'paused') continue;
    for (const st of listStages(proj.id)) {
      if (st.state === 'running') {
        runningNow.push({
          project_id: proj.id,
          project_title: proj.title,
          priority: proj.priority ?? 0,
          stage_id: st.id,
          stage_title: st.title,
          owner: st.owner,
          state: st.state,
        });
      } else if (st.state === 'queued') {
        queuedNext.push({
          project_id: proj.id,
          project_title: proj.title,
          priority: proj.priority ?? 0,
          stage_id: st.id,
          stage_title: st.title,
          owner: st.owner,
        });
      }
    }
  }
  queuedNext.sort((a, b) => b.priority - a.priority);

  const todayIso = new Date().toISOString().slice(0, 10);
  const rulesDue = listStudioRules({ enabledOnly: true })
    .filter((r) => Boolean(r.review_by) && String(r.review_by) <= todayIso)
    .map((r) => ({
      id: r.id,
      scope: r.scope,
      client: r.client,
      title: r.title,
      review_by: String(r.review_by),
    }));

  const usage7d = buildUsageAnalytics('7d');
  const headlineParts: string[] = [];
  if (waiting.length > 0) headlineParts.push(`${waiting.length} waiting on you`);
  if (runningNow.length > 0) headlineParts.push(`${runningNow.length} running`);
  if (queuedNext.length > 0) headlineParts.push(`${queuedNext.length} queued`);
  if (shipped24h.length > 0) headlineParts.push(`${shipped24h.length} shipped in last 24h`);
  const headline = headlineParts.length > 0 ? headlineParts.join(' · ') : 'Studio is quiet and ready.';

  return {
    generated_at: nowIso(),
    headline,
    waiting_on_luke: waiting.map((it) => {
      const meta = (it.meta || {}) as { hace_links?: Array<{ url?: string }> };
      return {
        id: it.id,
        project_id: it.project_id,
        project_title: it.project_id ? projectMap.get(it.project_id)?.title || null : null,
        kind: it.kind,
        title: it.title,
        created_at: it.created_at,
        hace_url: meta.hace_links?.[0]?.url || null,
      };
    }),
    running_now: runningNow,
    queued_next: queuedNext,
    shipped_last_24h: shipped24h,
    rules_due_for_review: rulesDue,
    agents: listAgents().map((a) => ({ id: a.id, name: a.name, status: a.status })),
    spend_7d_usd: usage7d.totals.cost_usd,
  };
}

// ---------- Skill Authoring Detection & Weekly Cross-Project Meta-Review ----------

export function isSkillAuthoringStage(stage: Pick<StageRecord, 'title' | 'description' | 'write_scope' | 'deliverables' | 'artifacts'>): boolean {
  const text = `${stage.title} ${stage.description} ${stage.write_scope} ${(stage.deliverables || []).join(' ')}`;
  if (/\b(write|create|build|author|update|publish|distill|extract)\b[^.\n]{0,40}\bskill\b/i.test(text)) {
    return true;
  }
  if (/\bskill\.md\b|\breusable\b[^.\n]{0,30}\bskill\b|\bskills\//i.test(text)) {
    return true;
  }
  return (stage.artifacts || []).some((a) =>
    /skill\.md|\/skills\//i.test(`${a.name || ''} ${a.path || ''}`)
  );
}

export function approveMetaProposal(
  id: string,
  overrides?: {
    scope?: 'studio' | 'client';
    client?: string;
    title?: string;
    body?: string;
    review_by?: string | null;
  }
): { proposal: MetaProposal; rule: ReturnType<typeof createStudioRule> } | null {
  const existing = getMetaProposal(id);
  if (!existing || existing.state !== 'pending') return null;
  const scope = overrides?.scope ?? existing.scope;
  const client = scope === 'client' ? (overrides?.client ?? existing.client) : '';
  const title = (overrides?.title ?? existing.title).trim();
  const body = (overrides?.body ?? existing.body).trim();
  const review_by =
    overrides?.review_by !== undefined ? overrides.review_by : existing.suggested_review_by;

  const rule = createStudioRule({
    scope,
    client,
    title,
    body,
    review_by,
  });
  const proposal = updateMetaProposal(id, {
    state: 'approved',
    saved_rule_id: rule.id,
  })!;
  logActivity(
    'luke',
    'meta.proposal_approved',
    `Approved suggested ${scope} rule: ${rule.title}`,
    null,
    { proposalId: id, ruleId: rule.id }
  );
  try {
    mirrorRelayRulesToSkillsRepo(listStudioRules());
  } catch {
    // Non-fatal
  }
  eventBus.publish({ type: 'project.updated', projectId: 'rules' });
  return { proposal, rule };
}

export function dismissMetaProposal(id: string): MetaProposal | null {
  const existing = getMetaProposal(id);
  if (!existing || existing.state !== 'pending') return null;
  const updated = updateMetaProposal(id, { state: 'dismissed' });
  if (updated) {
    logActivity('luke', 'meta.proposal_dismissed', `Dismissed suggested rule: ${updated.title}`, null, {
      proposalId: id,
    });
    eventBus.publish({ type: 'project.updated', projectId: 'rules' });
  }
  return updated;
}

export async function runStudioMetaReview(options?: {
  lookbackDays?: number;
  force?: boolean;
}): Promise<{ proposals: MetaProposal[]; scannedProjects: number; skippedReason?: string }> {
  const lookbackDays = Math.max(3, Math.min(60, Number(options?.lookbackDays || 14)));
  const cutoffMs = Date.now() - lookbackDays * 86_400_000;

  if (!options?.force) {
    const lastRun = getMetaValue('meta_review_last_run_at');
    if (lastRun && Date.now() - new Date(lastRun).getTime() < 6.5 * 86_400_000) {
      return { proposals: [], scannedProjects: 0, skippedReason: 'Ran within the last 7 days.' };
    }
  }

  const projects = listProjects();
  const projectMap = new Map(projects.map((p) => [p.id, p]));
  const evidenceByProject = new Map<string, { title: string; client: string; notes: string[] }>();

  const addNote = (projectId: string | null, note: string) => {
    if (!projectId) return;
    const p = projectMap.get(projectId);
    if (!p) return;
    const clean = note.trim();
    if (!clean) return;
    const entry = evidenceByProject.get(projectId) || {
      title: p.title,
      client: p.client || 'Internal',
      notes: [],
    };
    if (entry.notes.length < 12) entry.notes.push(clean.slice(0, 320));
    evidenceByProject.set(projectId, entry);
  };

  // 1. Luke's recent Needs-you text answers
  const allItems = listNeedsYouItems({ limit: 150 }).items;
  for (const it of allItems) {
    if (it.state !== 'answered' || !it.answered_text?.trim()) continue;
    const ts = it.answered_at ? new Date(it.answered_at).getTime() : 0;
    if (ts < cutoffMs) continue;
    addNote(it.project_id, `[Needs-you reply on "${it.title}"] ${it.answered_text}`);
  }

  // 2. Hace review summaries & pinned/video comments
  for (const rev of listAllHaceReviews(120)) {
    const ts = rev.decided_at ? new Date(rev.decided_at).getTime() : 0;
    if (ts < cutoffMs) continue;
    if (rev.summary?.trim()) {
      addNote(rev.project_id, `[Hace Round ${rev.round_number} summary] ${rev.summary}`);
    }
    for (const c of (rev.comments || []).slice(0, 6)) {
      if (c.text?.trim()) {
        addNote(rev.project_id, `[Hace comment] ${c.text}`);
      }
    }
  }

  // 3. Multi-attempt stage friction
  for (const proj of projects) {
    for (const st of listStages(proj.id)) {
      const ts = st.updated_at ? new Date(st.updated_at).getTime() : 0;
      if (ts < cutoffMs) continue;
      if (st.attempt_count >= 2 && st.review_summary?.trim()) {
        addNote(
          proj.id,
          `[Retried stage "${st.title}" (${st.attempt_count} attempts)] ${st.review_summary.slice(0, 220)}`
        );
      }
    }
  }

  const scannedProjects = evidenceByProject.size;
  setMetaValue('meta_review_last_run_at', nowIso());

  // Strict cross-project guard: never propose studio rules from a single project!
  if (scannedProjects < 2) {
    return {
      proposals: [],
      scannedProjects,
      skippedReason: `Need feedback across at least 2 distinct projects in the last ${lookbackDays} days (found ${scannedProjects}).`,
    };
  }

  const existingRules = listStudioRules();
  const existingPending = listMetaProposals('pending');
  const alreadyCovered = [
    ...existingRules.map((r) => `- [Saved] ${r.title}: ${r.body}`),
    ...existingPending.map((p) => `- [Already proposed] ${p.title}: ${p.body}`),
  ].join('\n');

  const corpus = Array.from(evidenceByProject.values())
    .map(
      (entry) =>
        `### Project: ${entry.title} (Client: ${entry.client})\n${entry.notes.map((n) => `- ${n}`).join('\n')}`
    )
    .join('\n\n');

  const systemPrompt = `You run a high-signal weekly Meta-Review for Luke's creative & dev studio.
Your job is to spot ONLY genuine, repeated cross-project patterns — NEVER one-off deliverable tweaks!

STRICT ANTI-OVERCORRECTION RULES:
1. Propose 0 to 3 candidate rules ONLY when the SAME underlying pattern or preference appeared in AT LEAST 2 DISTINCT PROJECTS below. If no pattern clearly repeats across 2+ projects, return {"proposals": []}.
2. IGNORE one-off deliverable notes, client-specific temporary file paths, specific asset/track names, and anything already listed in Existing Rules.
3. Frame every proposal as a flexible principle + clear exit criteria + a brief "Exception / when to skip:" clause so agents NEVER overcorrect rigidly. Never hardcode review round counts.
4. If a pattern seems tied to a temporary tool or workflow, include a suggested_review_by date (YYYY-MM-DD, ~30–60 days out); otherwise null.
5. Return ONLY valid JSON matching:
{
  "proposals": [
    {
      "scope": "studio | client",
      "client": "",
      "title": "short plain-English title (under 65 chars)",
      "body": "concise principle + when to skip / exception (under 280 chars)",
      "evidence": ["Exact Project Title 1", "Exact Project Title 2"],
      "suggested_review_by": null
    }
  ]
}`;

  const res = await generateCompletion({
    role: 'orchestrator_plan',
    system: systemPrompt,
    prompt: `Existing Rules & Pending Proposals (do NOT duplicate):\n${alreadyCovered || '(None yet)'}\n\nRecent Cross-Project Feedback (last ${lookbackDays} days across ${scannedProjects} projects):\n${corpus.slice(0, 14_000)}`,
    maxTokens: 1200,
  });

  if (!res?.text) {
    return { proposals: [], scannedProjects, skippedReason: 'No model output returned.' };
  }

  let parsed: { proposals?: Array<Record<string, unknown>> } | null = null;
  try {
    const cleaned = res.text.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
    const start = cleaned.indexOf('{');
    const end = cleaned.lastIndexOf('}');
    if (start >= 0 && end > start) {
      parsed = JSON.parse(cleaned.slice(start, end + 1)) as { proposals?: Array<Record<string, unknown>> };
    }
  } catch {
    return { proposals: [], scannedProjects, skippedReason: 'Could not parse meta-review output.' };
  }

  const created: MetaProposal[] = [];
  const existingTitles = new Set([
    ...existingRules.map((r) => r.title.toLowerCase()),
    ...existingPending.map((p) => p.title.toLowerCase()),
  ]);

  for (const raw of (parsed?.proposals || []).slice(0, 3)) {
    const title = String(raw.title || '').trim();
    const body = String(raw.body || '').trim();
    const evidence = Array.isArray(raw.evidence)
      ? Array.from(new Set(raw.evidence.map((e) => String(e || '').trim()).filter(Boolean)))
      : [];
    // Enforce Rule of 2+ distinct projects in code, not just prompt!
    if (!title || !body || evidence.length < 2) continue;
    if (existingTitles.has(title.toLowerCase())) continue;
    existingTitles.add(title.toLowerCase());

    const scope = raw.scope === 'client' ? 'client' : 'studio';
    const client = scope === 'client' ? String(raw.client || '').trim() : '';
    const suggestedReviewBy =
      typeof raw.suggested_review_by === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(raw.suggested_review_by.trim())
        ? raw.suggested_review_by.trim()
        : null;

    created.push(
      createMetaProposal({
        scope,
        client,
        title,
        body,
        evidence,
        suggested_review_by: suggestedReviewBy,
      })
    );
  }

  if (created.length > 0) {
    const summaryLines = created.map(
      (p, i) => `${i + 1}. ${p.title} (seen in ${p.evidence.join(' & ')})\n   ${p.body}`
    );
    const card = createNeedsYouItem({
      project_id: null,
      stage_id: null,
      kind: 'agent_ask',
      title: `Studio check-in: ${created.length} suggested rule${created.length === 1 ? '' : 's'}`,
      body: `Spotted ${created.length} repeated pattern${created.length === 1 ? '' : 's'} across ${scannedProjects} recent projects:\n\n${summaryLines.join('\n\n')}\n\nReview individually in Studio → Rules & Facts, or pick an action below.`,
      risk: 'low',
      machine: os.hostname(),
      options: [
        { id: 'review_in_studio', label: 'Review individually in Studio', style: 'primary' },
        { id: 'approve_all', label: `Save all ${created.length} as rules`, style: 'default' },
        { id: 'dismiss_all', label: 'Dismiss all', style: 'destructive' },
      ],
      answer_mode: 'phone',
      expires_at: hoursFromNowIso(24 * 7),
      meta: {
        meta_review_proposal_ids: created.map((c) => c.id),
      },
    });
    eventBus.publish({ type: 'item.updated', itemId: card.id });
    logActivity(
      'orchestrator',
      'meta.review_completed',
      `Weekly Meta-Review proposed ${created.length} cross-project improvement(s) from ${scannedProjects} projects.`,
      null,
      { count: created.length, scannedProjects }
    );
  }

  return { proposals: created, scannedProjects };
}

let metaReviewTimer: ReturnType<typeof setInterval> | null = null;

export function startMetaReviewScheduler(intervalMs = 6 * 3600_000): void {
  if (metaReviewTimer) return;
  metaReviewTimer = setInterval(() => {
    void runStudioMetaReview({ lookbackDays: 14, force: false }).catch((err) => {
      console.error('[meta-review] Scheduler error:', (err as Error).message);
    });
  }, intervalMs);
}

// ============================================================================
// CLOUD RELAY GATEWAY BRIDGE (Amply OS / Apollo OS / Native OS)
// ============================================================================

function buildGatewayStagesSnapshot(projectId: string): GatewayStageSnapshot[] {
  const stages = listStages(projectId);
  const posById = new Map(stages.map((s) => [s.id, s.position]));
  return stages.map((s) => {
    const depPositions = Array.isArray(s.depends_on)
      ? s.depends_on
          .map((id) => posById.get(id))
          .filter((p): p is number => typeof p === 'number')
      : null;
    const reviews = listHaceReviewsForStage(s.id)
      .sort((a, b) => a.round_number - b.round_number)
      .map((r) => ({
        id: r.id,
        round: r.round_number,
        status: r.status,
        links: Array.isArray(r.links) ? r.links : [],
      }));
    return {
      id: s.id,
      position: s.position,
      title: s.title,
      owner: agentDisplayName(s.owner),
      state: s.state,
      depends_on_positions: depPositions,
      hace_reviews: reviews,
    };
  });
}

function notifyGatewayForProject(
  project: { id: string; source_ref?: string | null } | null | undefined,
  update: Omit<Parameters<typeof publishGatewayProjectUpdate>[0], 'requestId' | 'relay_project_id'>
): void {
  if (!project) return;
  const reqId = extractGatewayRequestId(project.source_ref);
  if (!reqId) return;
  const stages = update.stages || buildGatewayStagesSnapshot(project.id);
  void publishGatewayProjectUpdate({
    requestId: reqId,
    relay_project_id: project.id,
    ...update,
    stages,
  });
}

function isSafePublicHttpsUrl(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const s = raw.trim();
  if (!/^https:\/\//i.test(s)) return null;
  try {
    const u = new URL(s);
    const h = u.hostname.toLowerCase();
    if (
      h === 'localhost' ||
      h.endsWith('.local') ||
      h.endsWith('.internal') ||
      h === '127.0.0.1' ||
      h === '0.0.0.0' ||
      h.startsWith('10.') ||
      h.startsWith('192.168.') ||
      /^172\.(1[6-9]|2\d|3[01])\./.test(h) ||
      h.startsWith('169.254.') ||
      h === '::1'
    ) {
      return null;
    }
    return u.toString();
  } catch {
    return null;
  }
}

function extFromContentTypeOrUrl(contentType: string | null, urlStr: string): string {
  const ct = (contentType || '').split(';')[0].trim().toLowerCase();
  const map: Record<string, string> = {
    'image/svg+xml': '.svg',
    'image/png': '.png',
    'image/jpeg': '.jpg',
    'image/webp': '.webp',
    'image/avif': '.avif',
    'image/gif': '.gif',
    'application/pdf': '.pdf',
  };
  if (map[ct]) return map[ct];
  try {
    const pathname = new URL(urlStr).pathname;
    const ext = path.extname(pathname).toLowerCase();
    if (/^\.[a-z0-9]{2,5}$/.test(ext)) return ext;
  } catch {
    // ignore
  }
  return '.png';
}

function safeSlugName(raw: string, fallback: string): string {
  const s = String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
  return s || fallback;
}

async function downloadDesignSystemAsset(urlStr: string, destBaseNoExt: string): Promise<string | null> {
  const safeUrl = isSafePublicHttpsUrl(urlStr);
  if (!safeUrl) return null;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15_000);
  try {
    const resp = await fetch(safeUrl, { signal: controller.signal });
    if (!resp.ok) return null;
    const len = Number(resp.headers.get('content-length') || 0);
    if (len > 25 * 1024 * 1024) return null;
    const buf = Buffer.from(await resp.arrayBuffer());
    if (buf.length === 0 || buf.length > 25 * 1024 * 1024) return null;
    const ext = extFromContentTypeOrUrl(resp.headers.get('content-type'), safeUrl);
    const fullPath = `${destBaseNoExt}${ext}`;
    fs.mkdirSync(path.dirname(fullPath), { recursive: true });
    fs.writeFileSync(fullPath, buf);
    return fullPath;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function extractDesignSystemLinks(ds: Record<string, unknown>): string[] {
  const out: string[] = [];
  for (const k of ['figma_url', 'figmaUrl', 'figma', 'figma_file_url', 'figmaFileUrl']) {
    const u = isSafePublicHttpsUrl(ds[k]);
    if (u) out.push(u);
  }
  const examples = Array.isArray(ds.examples) ? ds.examples : [];
  for (const ex of examples) {
    if (!ex || typeof ex !== 'object') continue;
    const rec = ex as Record<string, unknown>;
    for (const k of ['figma_url', 'figmaUrl', 'figma']) {
      const u = isSafePublicHttpsUrl(rec[k]);
      if (u) out.push(u);
    }
  }
  return Array.from(new Set(out));
}

function summarizeDesignSystemForPrompt(
  ds: Record<string, unknown>,
  localRelDir?: string | null
): string {
  const lines: string[] = ['Client design system (from OS):'];
  if (localRelDir) {
    lines.push(
      `- Full untruncated spec & downloaded logos/examples saved locally at: Clients/${localRelDir}/ (read design-system.json and README.md; use local files in logos/ and examples/ instead of expiring download links).`
    );
  }
  for (const k of ['figma_url', 'figmaUrl', 'figma', 'figma_file_url', 'figmaFileUrl']) {
    if (typeof ds[k] === 'string' && ds[k]) {
      lines.push(`- Figma: ${ds[k]}`);
      break;
    }
  }
  const colors = Array.isArray(ds.colors) ? ds.colors : [];
  if (colors.length > 0) {
    const colorSummary = colors
      .slice(0, 16)
      .map((c) => {
        if (!c || typeof c !== 'object') return String(c);
        const r = c as Record<string, unknown>;
        return [r.name, r.hex, r.role ? `(${r.role})` : ''].filter(Boolean).join(' ');
      })
      .join(', ');
    lines.push(`- Colors (${colors.length}): ${colorSummary}`);
  }
  const headingFont = ds.heading_font || ds.headingFont || (ds.fonts as Record<string, unknown> | undefined)?.heading;
  const bodyFont = ds.body_font || ds.bodyFont || (ds.fonts as Record<string, unknown> | undefined)?.body;
  if (headingFont || bodyFont) {
    lines.push(`- Fonts: heading=${String(headingFont || 'n/a')}, body=${String(bodyFont || 'n/a')}`);
  }
  const usageNotes = ds.usage_notes || ds.usageNotes || ds.notes;
  if (typeof usageNotes === 'string' && usageNotes.trim()) {
    lines.push(`- Usage notes: ${usageNotes.trim().slice(0, 800)}`);
  }
  const logos = Array.isArray(ds.logos) ? ds.logos : [];
  if (logos.length > 0) {
    lines.push(
      `- Logos (${logos.length}): ${logos
        .slice(0, 12)
        .map((l) => {
          if (!l || typeof l !== 'object') return String(l);
          const r = l as Record<string, unknown>;
          const bg = r.background || r.bg || r.variant || r.theme || '';
          const local = r.local_path ? ` -> ${r.local_path}` : '';
          return `${String(r.name || 'logo')}${bg ? ` [${bg}]` : ''}${local}`;
        })
        .join(', ')}`
    );
  }
  const examples = Array.isArray(ds.examples) ? ds.examples : [];
  if (examples.length > 0) {
    lines.push(
      `- Examples (${examples.length}): ${examples
        .slice(0, 12)
        .map((e) => {
          if (!e || typeof e !== 'object') return String(e);
          const r = e as Record<string, unknown>;
          const local = r.local_path ? ` -> ${r.local_path}` : '';
          return `${String(r.name || 'example')}${r.kind ? ` (${r.kind})` : ''}${local}`;
        })
        .join(', ')}`
    );
  }
  return lines.join('\n');
}

async function materializeGatewayDesignSystem(
  project: ProjectRecord,
  rawDs: Record<string, unknown>
): Promise<{ relDir: string | null; enrichedDs: Record<string, unknown> }> {
  const clientsRoot = resolveClientsRoot();
  if (!clientsRoot || !project.folder_path) {
    return { relDir: null, enrichedDs: rawDs };
  }
  const relDir = path.posix.join(project.folder_path.replace(/\\/g, '/'), 'Context', 'design-system');
  const absDir = path.join(clientsRoot, relDir);
  fs.mkdirSync(absDir, { recursive: true });

  const enriched: Record<string, unknown> = JSON.parse(JSON.stringify(rawDs));
  const logos = Array.isArray(enriched.logos) ? enriched.logos : [];
  const downloadedLogos: string[] = [];
  for (let i = 0; i < logos.length && i < 24; i++) {
    const item = logos[i];
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const urlStr = String(
      rec.download_url || rec.downloadUrl || rec.url || rec.file_url || rec.fileUrl || ''
    ).trim();
    if (!urlStr) continue;
    const bg = String(rec.background || rec.bg || rec.variant || rec.theme || '').trim();
    const stem = safeSlugName(`${rec.name || `logo-${i + 1}`}${bg ? `-${bg}` : ''}`, `logo-${i + 1}`);
    const saved = await downloadDesignSystemAsset(urlStr, path.join(absDir, 'logos', stem));
    if (saved) {
      const rel = path.relative(absDir, saved).replace(/\\/g, '/');
      rec.local_path = rel;
      downloadedLogos.push(rel);
    }
  }

  const examples = Array.isArray(enriched.examples) ? enriched.examples : [];
  const downloadedExamples: string[] = [];
  for (let i = 0; i < examples.length && i < 24; i++) {
    const item = examples[i];
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const urlStr = String(
      rec.picture_url ||
        rec.pictureUrl ||
        rec.image_url ||
        rec.imageUrl ||
        rec.download_url ||
        rec.downloadUrl ||
        rec.url ||
        ''
    ).trim();
    if (!urlStr) continue;
    const stem = safeSlugName(`${rec.name || `example-${i + 1}`}`, `example-${i + 1}`);
    const saved = await downloadDesignSystemAsset(urlStr, path.join(absDir, 'examples', stem));
    if (saved) {
      const rel = path.relative(absDir, saved).replace(/\\/g, '/');
      rec.local_path = rel;
      downloadedExamples.push(rel);
    }
  }

  fs.writeFileSync(path.join(absDir, 'design-system.json'), JSON.stringify(enriched, null, 2) + '\n');
  const mdLines = [
    `# Client Design System — ${project.client || project.title}`,
    '',
    `Saved from OS intake on ${new Date().toISOString()}. All logos and example images below were downloaded locally so they do not expire after 7 days.`,
    '',
    summarizeDesignSystemForPrompt(enriched, relDir),
    '',
    'See `design-system.json` in this folder for the complete structured color, font, type style, token, logo, and example data.',
  ];
  fs.writeFileSync(path.join(absDir, 'README.md'), mdLines.join('\n') + '\n');
  logActivity(
    'orchestrator',
    'gateway.design_system_saved',
    `Saved client design system locally (${downloadedLogos.length} logos, ${downloadedExamples.length} examples) to Clients/${relDir}.`,
    project.id
  );
  return { relDir, enrichedDs: enriched };
}

async function intakeGatewayRequest(gwReq: GatewayRequestRecord): Promise<{
  relay_project_id: string;
  relay_stage_id?: string | null;
  status: 'accepted' | 'waiting_approval' | 'in_progress';
  progress_text: string;
}> {
  const idemKey = `gateway:${gwReq.id}`;
  const inputs = gwReq.inputs || {};
  const inputLinks = Array.isArray(inputs.links) ? inputs.links.map(String).filter(Boolean) : [];
  const siteUrl = typeof inputs.url === 'string' && inputs.url.trim() ? inputs.url.trim() : '';
  const links = siteUrl ? Array.from(new Set([siteUrl, ...inputLinks])) : inputLinks;
  const collectEmails = (raw: unknown): string[] => {
    const arr = Array.isArray(raw) ? raw : typeof raw === 'string' ? raw.split(/[,\s;]+/) : [];
    return arr
      .map((x) => String(x || '').trim().toLowerCase())
      .filter((e) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e));
  };
  const osReviewerEmails = [
    ...collectEmails(inputs.reviewer_emails),
    ...collectEmails(inputs.reviewer_email),
    ...collectEmails(inputs.assigned_email),
    ...collectEmails(inputs.assignee_email),
    ...collectEmails(inputs.assignee_emails),
  ];
  const defaultReviewer = (getSettings().hace_default_reviewer_email || 'luke@joinamply.com')
    .trim()
    .toLowerCase();
  const mergedReviewers = Array.from(
    new Set([...osReviewerEmails, ...(osReviewerEmails.length > 0 && defaultReviewer ? [defaultReviewer] : [])])
  ).slice(0, 20);
  const reviewerEmail = mergedReviewers.join(', ');
  const clientName = gwReq.client.trim() || capitalize(gwReq.agency_id);
  const agencyParentFolder = await resolveGatewayAgencyFolderName(gwReq.agency_id, gwReq.agency_name);

  // Fast-track scoped task: website_launch_video (auto-starts on Adam using the website-launch-video skill)
  if (gwReq.kind === 'task' && gwReq.task_type === 'website_launch_video') {
    const format = String(inputs.format || '1:1').trim();
    const platform = String(inputs.platform || 'LinkedIn').trim();
    const plays = String(inputs.plays || 'plays once and ends on a held end card').trim();
    const credit = String(inputs.studio_credit || capitalize(gwReq.agency_id)).trim();
    const extraNotes = [gwReq.direction, typeof inputs.notes === 'string' ? inputs.notes : '']
      .map((s) => s.trim())
      .filter(Boolean)
      .join('\n\n');

    const { project, deduplicated } = await intakeProject({
      title: gwReq.title,
      direction: [
        `Website launch video requested via ${agencyParentFolder} (${gwReq.external_ref || gwReq.id}).`,
        siteUrl ? `Live URL: ${siteUrl}` : '',
        `Format: ${format} for ${platform} (${plays}).`,
        `Studio credit: ${credit}.`,
        extraNotes ? `Notes:\n${extraNotes}` : '',
      ]
        .filter(Boolean)
        .join('\n'),
      client: clientName,
      client_parent_folder: agencyParentFolder,
      reviewer_email: reviewerEmail || undefined,
      source: 'api',
      source_ref: idemKey,
      links,
      assignees: ['adam'],
      execution_mode: 'single',
      single_agent_id: 'adam',
      risk_tier: 1,
      auto_advance: true,
      idempotency_key: idemKey,
      skip_planning: true,
    });

    if (deduplicated && project.stages.length > 0) {
      return {
        relay_project_id: project.id,
        relay_stage_id: project.stages[0].id,
        status: project.state === 'waiting_approval' ? 'waiting_approval' : 'in_progress',
        progress_text: `Already active in Relay (${project.title}).`,
      };
    }

    const stageSlug = 'Output/launch-video';
    const brief: ProjectBrief = {
      summary: `Create a 15 to 25 second silent website launch video for ${siteUrl || gwReq.title} (${format}, ${platform}) using the website-launch-video skill and shared renderer.`,
      goals: [
        `Produce a polished, brand-specific ${format} silent launch video from the live website ${siteUrl}.`,
        'Deliver both the rendered MP4 and an interactive review package in Hace.',
      ],
      requirements: [
        'Follow ~/Developer/skills/skills/website-launch-video/SKILL.md end to end.',
        'Study the synced reference videos in ~/Studio/Taste Library/site-launch-videos/ (outside-references/ and finished-examples/) before planning shots.',
        `Capture the real site from ${siteUrl} and use only real site copy, colors, fonts, and screens.`,
        `Format: ${format} (${platform}), ${plays}, studio credit: ${credit}.`,
        'Render to MP4 with the shared renderer (node ~/Developer/skills/skills/video-production/scripts/render.mjs) and run QA checks.',
        `Save final MP4, preview page, and hace.json ({"type":"video","file":"<final.mp4>"}) in ${stageSlug}/.`,
      ],
      success_criteria: [
        'MP4 passes export QA and website-launch-video QA checks with smooth motion and no dead pauses.',
        'Hace review link opens directly to the rendered MP4 for approval.',
      ],
      deliverables: [`${stageSlug}/hace.json`, `${stageSlug}/launch-video.mp4`, `${stageSlug}/REPORT.md`],
      out_of_scope: ['Adding voiceover or sound', 'Inventing copy not present on the live site'],
      notes: `Triggered by ${gwReq.agency_id} OS (${gwReq.external_ref || gwReq.id}). Auto-started because website_launch_video is a lower-tier scoped task; pauses at Hace review before final delivery.`,
    };

    updateProject(project.id, { brief, state: 'in_progress', risk_tier: 1 });
    const savedStages = replaceProjectStages(project.id, [
      {
        title: 'Create website launch video',
        description: [
          `Follow ~/Developer/skills/skills/website-launch-video/SKILL.md to produce a 15 to 25 second silent launch video for ${siteUrl || gwReq.title}.`,
          '1. Study the synced reference videos in ~/Studio/Taste Library/site-launch-videos/ (outside-references/ and finished-examples/) and make frame sheets with scripts/ref-sheet.sh.',
          `2. Capture the real live site (${siteUrl}), plan an original brand-specific concept (different from the finished examples), build the HTML + GSAP stage, and render to ${format} MP4 via node ~/Developer/skills/skills/video-production/scripts/render.mjs.`,
          `3. Run website-launch-video QA checks and save the final MP4 (e.g. launch-video.mp4), preview assets, REPORT.md, and hace.json ({"type":"video","file":"launch-video.mp4"}) inside ${stageSlug}/ in the project folder so Relay publishes the MP4 cleanly to Hace.`,
          extraNotes ? `Additional direction from ${gwReq.agency_id.toUpperCase()} OS:\n${extraNotes}` : '',
        ]
          .filter(Boolean)
          .join('\n'),
        owner: 'adam',
        risk_tier: 1,
        role: 'multimodal',
        effort: 'high',
        write_scope: `${stageSlug}/`,
        deliverables: [`${stageSlug}/hace.json`, `${stageSlug}/launch-video.mp4`, `${stageSlug}/REPORT.md`],
        requires_approval: true,
      },
    ]);

    const firstStage = savedStages[0];
    eventBus.publish({ type: 'project.updated', projectId: project.id });
    if (firstStage) {
      void runStage(project.id, firstStage.id);
    }
    return {
      relay_project_id: project.id,
      relay_stage_id: firstStage?.id || null,
      status: 'in_progress',
      progress_text: 'Auto-started website launch video on Adam.',
    };
  }

  // General Cloud Gateway request (works for any task type with zero hardcoded presets):
  // - Lower-tier scoped tasks (kind === 'task') auto-start (skip brief approval when risk_tier <= 1).
  // - Whole projects or larger tasks (kind === 'project') wait for Luke's 1-tap approval in Yueh.
  const isScopedTask = gwReq.kind === 'task';
  const requestedAgent =
    typeof inputs.agent === 'string' && inputs.agent.trim()
      ? inputs.agent.trim().toLowerCase()
      : null;

  // Collect any URLs inside structured inputs (e.g. figma_url, website_url, url, links, design_system)
  const rawDesignSystem =
    inputs.design_system && typeof inputs.design_system === 'object' && !Array.isArray(inputs.design_system)
      ? (inputs.design_system as Record<string, unknown>)
      : null;
  const extraLinks: string[] = rawDesignSystem ? extractDesignSystemLinks(rawDesignSystem) : [];
  for (const key of ['figma_url', 'figmaUrl', 'website_url', 'websiteUrl', 'doc_url', 'docUrl']) {
    const val = inputs[key];
    if (typeof val === 'string' && /^https?:\/\//i.test(val.trim())) {
      extraLinks.push(val.trim());
    }
  }
  const allLinks = Array.from(new Set([...links, ...extraLinks]));

  // Preserve structured task context (phase, priority, dates, intake answers, notes) in Relay's direction.
  // design_system is saved untruncated to Context/design-system/ (with logos & examples downloaded locally)
  // so it never gets truncated at 3,000 chars and expiring 7-day URLs never break.
  const structuredLines: string[] = [];
  const skipKeys = new Set([
    'links',
    'agent',
    'reviewer_email',
    'reviewer_emails',
    'assigned_email',
    'assignee_email',
    'assignee_emails',
    'design_system',
  ]);
  for (const [k, v] of Object.entries(inputs)) {
    if (skipKeys.has(k) || v === null || v === undefined || v === '') continue;
    if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') {
      structuredLines.push(`- ${k}: ${v}`);
    } else if (typeof v === 'object') {
      try {
        const serialized = JSON.stringify(v, null, 2);
        if (serialized && serialized !== '{}' && serialized !== '[]') {
          structuredLines.push(`- ${k}:\n${serialized.slice(0, 3000)}`);
        }
      } catch {
        // ignore non-serializable input
      }
    }
  }

  const baseDirectionParts = [
    gwReq.direction || gwReq.title,
    structuredLines.length > 0 ? `Task details from ${agencyParentFolder}:\n${structuredLines.join('\n')}` : '',
    `Requested via ${agencyParentFolder} (${gwReq.external_ref || gwReq.id}).`,
  ].filter(Boolean);

  const { project, deduplicated } = await intakeProject({
    title: gwReq.title,
    direction: rawDesignSystem
      ? [...baseDirectionParts, summarizeDesignSystemForPrompt(rawDesignSystem, null)].join('\n\n')
      : baseDirectionParts.join('\n\n'),
    client: clientName,
    client_parent_folder: agencyParentFolder,
    reviewer_email: reviewerEmail || undefined,
    source: 'api',
    source_ref: idemKey,
    links: allLinks,
    assignees: requestedAgent ? [requestedAgent] : undefined,
    execution_mode: requestedAgent ? 'single' : 'team',
    single_agent_id: requestedAgent,
    risk_tier: isScopedTask ? 1 : 1,
    auto_advance: true,
    idempotency_key: idemKey,
    skip_planning: Boolean(rawDesignSystem),
    async_planning: !rawDesignSystem,
    skip_brief_approval: isScopedTask,
  });

  if (rawDesignSystem && !deduplicated) {
    const { relDir, enrichedDs } = await materializeGatewayDesignSystem(project, rawDesignSystem);
    const dsSummary = summarizeDesignSystemForPrompt(enrichedDs, relDir);
    updateProject(project.id, {
      direction: [...baseDirectionParts, dsSummary].join('\n\n'),
      state: 'planning',
    });
    eventBus.publish({ type: 'project.updated', projectId: project.id });
    setImmediate(() => {
      void planProject(project.id, undefined, { skipBriefApproval: isScopedTask }).catch((err) => {
        const msg = (err as Error)?.message || String(err);
        console.error(`[orchestrator] async planProject failed for ${project.id}:`, err);
        logActivity('orchestrator', 'project.plan_failed', `Planning failed: ${msg}`, project.id);
        updateProject(project.id, { state: 'failed' });
        eventBus.publish({ type: 'project.updated', projectId: project.id });
      });
    });
  }

  return {
    relay_project_id: project.id,
    relay_stage_id: null,
    status: isScopedTask ? 'accepted' : 'waiting_approval',
    progress_text: isScopedTask
      ? 'Accepted by Relay — planning and auto-starting scoped task.'
      : 'Accepted by Relay — drafting brief for Luke approval in Yueh.',
  };
}

async function handleGatewayInboundFeedback(
  reqId: string,
  payload: { message: string; author?: string | null }
): Promise<boolean> {
  const project = findProjectByIdempotencyKey(`gateway:${reqId}`);
  if (!project) return true;
  const stages = listStages(project.id);
  const target =
    stages.find((s) => s.state === 'needs_approval') ||
    stages.find((s) => s.state === 'running' || s.state === 'queued' || s.state === 'failed') ||
    stages[stages.length - 1];
  if (!target) return true;

  const who = payload.author ? `${payload.author} via OS` : 'Agency OS';
  const note = `Revision feedback from ${who}:\n${payload.message}`;
  logActivity('api', 'gateway.feedback', `Received revision feedback from ${who} for "${target.title}".`, project.id, {
    stageId: target.id,
    reqId,
  });
  void runStage(project.id, target.id, note);
  return true;
}

async function handleGatewayInboundCancel(reqId: string, reason?: string | null): Promise<boolean> {
  const project = findProjectByIdempotencyKey(`gateway:${reqId}`);
  if (!project) return true;
  for (const s of listStages(project.id)) {
    if (s.state === 'running' || s.state === 'queued') {
      workerHub.cancelStageTasks(s.id);
      updateStage(s.id, { state: 'ready' });
    }
  }
  for (const wid of withdrawWaitingItemsForProject(project.id)) {
    eventBus.publish({ type: 'item.updated', itemId: wid });
  }
  updateProject(project.id, { state: 'paused' });
  logActivity(
    'api',
    'gateway.canceled',
    `Canceled via Cloud Gateway${reason ? `: ${reason}` : '.'}`,
    project.id,
    { reqId }
  );
  eventBus.publish({ type: 'project.updated', projectId: project.id });
  notifyGatewayForProject(project, {
    status: 'canceled',
    event_type: 'request.canceled',
    progress_text: reason ? `Canceled: ${reason}` : 'Canceled by calling OS.',
  });
  return true;
}

const cloudGatewayHandlers = {
  onClaimRequest: intakeGatewayRequest,
  onInboundFeedback: handleGatewayInboundFeedback,
  onInboundCancel: handleGatewayInboundCancel,
};

export function startCloudGatewayBridge(intervalMs?: number): void {
  startCloudGatewayPoller(cloudGatewayHandlers, intervalMs);
}

export async function syncCloudGatewayNow() {
  return pollCloudGatewayOnce(cloudGatewayHandlers);
}
