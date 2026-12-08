import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  appendChatTurnEvent,
  appendStageLog,
  createChatTurn,
  createNeedsYouItem,
  createProjectRecord,
  findChatTurnByIdempotencyKey,
  findProjectByIdempotencyKey,
  getAgent,
  getNeedsYouItem,
  getProject,
  getProjectWithStages,
  getSettings,
  getStage,
  listActiveHaceReviews,
  listAgents,
  listAnsweredDecisionsForProject,
  listConversationHistory,
  listHaceReviewsForStage,
  listNeedsYouItems,
  listProjects,
  listStages,
  listWaitingItemsForStage,
  logActivity,
  makeId,
  nowIso,
  recordAnswerWithNonce,
  recordUploadedFile,
  replaceProjectStages,
  UPLOADS_DIR,
  updateChatTurn,
  updateHaceReview,
  updateProject,
  updateStage,
  withdrawItem,
  withdrawWaitingItemsForProject,
  withdrawWaitingItemsForStage,
} from '../db/index.js';
import type {
  ChatTurn,
  ItemOption,
  ItemOptionInput,
  NeedsYouItem,
  ProjectAttachment,
  ProjectBrief,
  ProjectRecord,
  ProjectWithStages,
  StageArtifact,
  StageRecord,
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
  isHaceConfigured,
  openHaceReviewForStage,
  type HaceMode,
} from './hace.js';
import type { HaceReviewRecord } from '../../shared/types.js';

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
  callback_url?: string | null;
  idempotency_key?: string | null;
  skip_planning?: boolean;
}): Promise<{ project: ProjectWithStages; deduplicated: boolean }> {
  if (input.idempotency_key) {
    const existing = findProjectByIdempotencyKey(input.idempotency_key);
    if (existing) {
      return { project: existing, deduplicated: true };
    }
  }

  const settings = getSettings();
  const normalizedAssignees = normalizeAssignees(input.assignees);
  const project = createProjectRecord({
    ...input,
    assignees: normalizedAssignees,
    auto_advance: input.auto_advance ?? settings.auto_advance_default,
  });

  logActivity(
    input.source || 'web',
    'project.created',
    `Started ${project.title}.`,
    project.id
  );
  eventBus.publish({ type: 'project.updated', projectId: project.id });
  void dispatchWebhookEvent('project.created', { project }, project.callback_url);

  if (!input.skip_planning) {
    // Run brief generation asynchronously or inline — inline is fast (<1s simulated, 3-6s LLM)
    // and guarantees Yueh/API callers immediately get planned stages or planning state.
    await planProject(project.id);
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
  }>;
}

export async function planProject(projectId: string, revisionNote?: string): Promise<ProjectWithStages> {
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
3. Only assign stages to these available agents: ${eligibleIds.join(', ')}.
4. Assign a risk_tier to the project and each stage:
   - 0 (trivial): internal tweaks, formatting, docs, non-security config.
   - 1 (normal): features, refactors, bug fixes, or ANY client-facing output.
   - 2 (high-stakes): auth, payments, data loss, sandboxing, secrets, or anything public/irreversible. Tier 2 stages MUST set requires_approval: true.
5. Set requires_approval: true on ANY stage (even Tier 0 or Tier 1) that asks Luke to confirm, choose, or approve a decision (such as platform, architecture, budget, scope, direction, or external spend) before downstream build stages run.
6. Assign a role and effort (low | medium | high | xhigh) per stage, keeping the lightest process that keeps risk acceptable.
7. Write all stage titles in plain sentence case (e.g. "Brand identity and visual direction", "Build and launch the site"), never Title Case.
8. Return ONLY valid JSON matching this exact schema (no markdown fences):
{
  "risk_tier": 1,
  "brief": {
    "summary": "string",
    "goals": ["string"],
    "requirements": ["string"],
    "success_criteria": ["string"],
    "deliverables": ["string"],
    "out_of_scope": ["string"],
    "notes": "string"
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
      "requires_approval": false
    }
  ]
}`;

  const userPrompt = `Project Title: ${project.title}
Client: ${project.client || 'Internal'}
Requested Risk Tier: Tier ${project.risk_tier}
Direction: ${project.direction || '(No additional direction provided)'}
Links: ${project.links.length ? project.links.join(', ') : 'None'}
Attachments: ${project.attachments.length ? project.attachments.map((a) => a.name).join(', ') : 'None'}
Available Agents: ${eligibleIds.join(', ')}${
    project.team_overrides ? `\nTeam Overrides:\n${project.team_overrides}` : ''
  }${revisionNote ? `\n\nRevision requested by Luke:\n${revisionNote}` : ''}`;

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

  // Attach model hints & effort from each agent's own settings
  const slug = slugify(project.title);
  const singleOwner =
    project.execution_mode === 'single' && project.single_agent_id ? project.single_agent_id : null;
  const stagesWithHints = plan.stages.map((s) => {
    const owner = singleOwner || s.owner;
    const ownerAgent = getAgent(owner);
    const stageTier = (Math.max(minTier, s.risk_tier ?? projectTier) as 0 | 1 | 2);
    const scopeFolder = slugify(ownerAgent?.title || owner || 'work');
    const defaultScope = `clients/${slug}/${scopeFolder}/`;
    return {
      ...s,
      owner,
      risk_tier: stageTier,
      requires_approval: s.requires_approval || stageTier === 2,
      role: s.role || scopeFolder,
      effort: s.effort || ownerAgent?.effort || (stageTier === 2 ? 'high' : 'medium'),
      write_scope: s.write_scope || defaultScope,
      max_attempts: getSettings().max_attempts_default || 3,
      review_status: (stageTier === 2
        ? 'required'
        : stageTier === 1
          ? 'recommended'
          : 'none') as StageRecord['review_status'],
      model_hint: s.model_hint || ownerAgent?.model || resolveModelForRole('orchestrator_plan').model,
    };
  });

  updateProject(project.id, { brief: plan.brief, risk_tier: projectTier });
  const savedStages = replaceProjectStages(project.id, stagesWithHints);

  const settings = getSettings();
  if (settings.require_brief_approval) {
    updateProject(project.id, { state: 'brief_review' });

    const stageListText = savedStages
      .map((s, i) => `${i + 1}. ${s.title} (${agentDisplayName(s.owner)})`)
      .join('\n');

    const item = createNeedsYouItem({
      project_id: project.id,
      kind: 'brief_approval',
      title: `Approve brief: ${project.title}`,
      body: `${plan.brief.summary}\n\nPlanned stages:\n${stageListText}`,
      risk: 'low',
      machine: os.hostname(),
      options: [
        { id: 'approve', label: 'Approve & Start', style: 'primary' },
        {
          id: 'revise',
          label: 'Revise Brief',
          style: 'default',
          input: { type: 'text', label: 'What should change in the brief?', required: true },
        },
        { id: 'pause', label: 'Hold Project', style: 'destructive' },
      ],
      answer_mode: 'phone',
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
    if (savedStages[0]) {
      void runStage(project.id, savedStages[0].id);
    }
  }

  return getProjectWithStages(project.id)!;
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

    const stages = parsed.stages.map((s) => ({
      title: toSentenceCase(String(s.title || 'Project stage')),
      description: String(s.description || ''),
      owner: allowedOwners.includes(String(s.owner || '').toLowerCase())
        ? String(s.owner).toLowerCase()
        : fallbackOwner,
      risk_tier: clampTier(s.risk_tier ?? parsed.risk_tier ?? project.risk_tier),
      role: s.role ? String(s.role) : undefined,
      effort: clampEffort(s.effort),
      write_scope: s.write_scope ? String(s.write_scope) : undefined,
      deliverables: Array.isArray(s.deliverables) ? s.deliverables.map(String) : [],
      requires_approval: Boolean(s.requires_approval),
    }));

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

  const nextStage =
    stages.find((s) => s.state === 'ready' || s.state === 'pending' || s.state === 'failed') ||
    null;

  if (nextStage) {
    void runStage(project.id, nextStage.id);
  } else if (stages.every((s) => s.state === 'completed' || s.state === 'skipped')) {
    completeProject(project.id);
  }

  return getProjectWithStages(project.id)!;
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
  const priorStages = allStages.filter(
    (s) => s.position < stage.position && (s.state === 'completed' || s.output_summary)
  );

  const nextAttempt = stage.attempt_count + 1;
  const authorProvider =
    agent.runner_mode === 'cli'
      ? agent.cli_command.startsWith('gemini')
        ? 'gemini'
        : agent.cli_command.startsWith('codex')
          ? 'openai'
          : 'anthropic'
      : agent.provider;

  const taskId = makeId('tsk');
  const startStep = { time: shortClock(), text: `Started ${stage.title.toLowerCase()}` };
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
  updateStage(stage.id, {
    state: 'running',
    attempt_count: nextAttempt,
    author_provider: authorProvider,
    error_message: null,
    started_at: nowIso(),
    completed_at: null,
    steps: [startStep],
    live_log: `[hub] Dispatching "${stage.title}" (Tier ${stage.risk_tier}, effort=${stage.effort}, attempt ${nextAttempt}/${stage.max_attempts}) to ${agent.name} (${agent.machine_name || agent.id})...\n`,
  });
  const freshStage = getStage(stage.id)!;

  eventBus.publish({ type: 'project.updated', projectId: project.id });
  void dispatchWebhookEvent(
    'stage.started',
    { project, stage: freshStage, agent: agent.id },
    project.callback_url
  );

  const prompt = buildStageHandoffPrompt(project, freshStage, priorStages, extraFeedback);

  const callbacks = {
    onProgress: (chunk: string) => {
      appendStageLog(stage.id, chunk);
      const cleanLine = chunk
        .replace(/^\[[^\]]+\]\s*/, '')
        .trim()
        .split('\n')[0]
        ?.slice(0, 140);
      if (cleanLine) {
        const cur = getStage(stage.id);
        if (cur) {
          const steps = [...(cur.steps || []), { time: shortClock(), text: cleanLine }].slice(-20);
          updateStage(stage.id, { steps });
        }
      }
      eventBus.publish({ type: 'stage.log', projectId: project.id, stageId: stage.id, chunk });
    },
    onAsk: (ask: ParsedAgentAsk) => {
      createAgentAskItem(project.id, stage.id, agent, ask);
    },
    onComplete: (result: { summary: string; artifacts: StageArtifact[]; rawOutput?: string }) => {
      finishStageExecution(project.id, stage.id, result);
    },
    onError: (errMsg: string) => {
      failStageExecution(project.id, stage.id, errMsg);
    },
  };

  const dispatched = workerHub.dispatch(
    {
      taskId,
      kind: 'stage',
      agentId: agent.id,
      projectId: project.id,
      stageId: stage.id,
      prompt,
      modelHint: stage.model_hint || agent.model,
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
        memoryDir: agent.memory_dir,
        handoffsDir: agent.handoffs_dir,
        accountName: agent.account_name,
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

function createAgentAskItem(
  projectId: string,
  stageId: string,
  agent: { id: string; name: string; machine_name: string | null },
  ask: ParsedAgentAsk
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
    : Array.isArray(ask.options) && ask.options.length > 0
      ? ask.options
          .filter((o) => o && typeof o.label === 'string' && o.label.trim())
          .map((o, idx) => normalizeAskOption(o, idx))
      : [
          { id: 'confirm', label: 'Confirm and continue', style: 'primary' as const },
          { id: 'pause', label: 'Pause project', style: 'destructive' as const },
        ];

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
  eventBus.publish({ type: 'item.updated', itemId: item.id });
  return item;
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
  result: { summary: string; artifacts: StageArtifact[]; rawOutput?: string }
): void {
  void finishStageExecutionAsync(projectId, stageId, result);
}

async function finishStageExecutionAsync(
  projectId: string,
  stageId: string,
  result: { summary: string; artifacts: StageArtifact[]; rawOutput?: string }
): Promise<void> {
  const project = getProject(projectId);
  const stage = getStage(stageId);
  if (!project || !stage) return;

  const rawExtracted = extractInlineAsks(result.rawOutput || result.summary || '');
  const summaryExtracted = extractInlineAsks(result.summary || '');
  const allInlineAsks = rawExtracted.asks.length > 0 ? rawExtracted.asks : summaryExtracted.asks;
  if (allInlineAsks.length > 0) {
    const ownerAgent = getAgent(stage.owner) || {
      id: stage.owner,
      name: agentDisplayName(stage.owner),
      machine_name: null,
    };
    for (const ask of allInlineAsks) {
      createAgentAskItem(project.id, stage.id, ownerAgent, ask);
    }
  }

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
    completed_at: nowIso(),
  });

  // Item #5: Run automatic review after each stage according to Settings review_policy
  const settings = getSettings();
  const policy = settings.review_policy || 'normal_and_high';
  const shouldAutoReview =
    policy === 'all' ||
    (policy === 'normal_and_high' && stage.risk_tier >= 1) ||
    (policy === 'high_only' && stage.risk_tier === 2);

  if (shouldAutoReview) {
    try {
      await runIndependentReview(project.id, stage.id);
    } catch {
      // Non-fatal; review can always be re-run from the stage panel
    }
  }

  const reviewedStage = getStage(stage.id) || stage;
  const waitingAsks = listWaitingItemsForStage(stage.id, [
    'agent_ask',
    'secret_ask',
    'account_ask',
  ]);

  if (waitingAsks.length > 0) {
    updateStage(stage.id, { state: 'needs_approval' });
    updateProject(project.id, { state: 'waiting_approval' });

    logActivity(
      stage.owner,
      'stage.needs_approval',
      `Finished ${stage.title.toLowerCase()}, waiting for your answer.`,
      project.id,
      { stageId: stage.id, itemId: waitingAsks[0].id }
    );
    eventBus.publish({ type: 'project.updated', projectId: project.id });
    void dispatchWebhookEvent(
      'approval.requested',
      { project: getProjectWithStages(project.id), stage: getStage(stage.id), item: waitingAsks[0] },
      project.callback_url
    );
    return;
  }

  if (reviewedStage.requires_approval) {
    // Auto-open a Hace review when configured and this stage has deliverable files (or prior Hace rounds)
    const hasDeliverableFiles =
      resolveStageDeliverables(project, reviewedStage).some((f) => f.kind !== 'folder') ||
      listHaceReviewsForStage(reviewedStage.id).length > 0;
    if (isHaceConfigured('real') && hasDeliverableFiles) {
      try {
        await sendStageToHace({ projectId: project.id, stageId: reviewedStage.id });
        return;
      } catch (err) {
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
    updateProject(project.id, { state: 'waiting_approval' });

    const allStages = listStages(project.id);
    const item = createNeedsYouItem({
      project_id: project.id,
      stage_id: stage.id,
      kind: 'stage_approval',
      title: `Sign off: ${stage.title}`,
      body: summary.slice(0, 1200),
      risk: stage.risk_tier === 2 ? 'high' : 'low',
      machine: getAgent(stage.owner)?.machine_name || os.hostname(),
      options: [
        { id: 'approve', label: 'Approve and continue', style: 'primary' },
        {
          id: 'revise',
          label: 'Ask for changes',
          style: 'default',
          input: { type: 'text', label: 'What should change?', required: true },
        },
        { id: 'pause', label: 'Pause project', style: 'destructive' },
      ],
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

  advanceProjectPipeline(project.id);
}

function failStageExecution(projectId: string, stageId: string, errMsg: string): void {
  const project = getProject(projectId);
  const stage = getStage(stageId);
  if (!project || !stage) return;

  appendStageLog(stage.id, `\n[error] ${errMsg}\n`);
  updateStage(stage.id, {
    state: 'failed',
    error_message: errMsg,
  });
  updateProject(project.id, { state: 'failed' });

  const budgetReached = stage.attempt_count >= stage.max_attempts;
  const escalationHint = budgetReached
    ? `Attempt budget reached (${stage.attempt_count}/${stage.max_attempts}). Stopping for your decision.`
    : stage.attempt_count >= 2
      ? `Attempt ${stage.attempt_count}/${stage.max_attempts} failed. Per multi-model-teams policy, consider handing off to an alternate provider with the raw error evidence.`
      : `Attempt ${stage.attempt_count}/${stage.max_attempts} failed. Retry with adjusted approach or inspect the worker log.`;

  const options = [
    ...(stage.attempt_count >= 2
      ? [{ id: 'handoff_provider', label: 'Try another model', style: 'primary' as const }]
      : []),
    {
      id: 'retry',
      label: budgetReached ? 'Retry stage' : 'Retry stage',
      style: stage.attempt_count >= 2 ? ('default' as const) : ('primary' as const),
    },
    { id: 'skip', label: 'Skip and continue', style: 'default' as const },
    { id: 'pause', label: 'Pause project', style: 'destructive' as const },
  ];

  const item = createNeedsYouItem({
    project_id: project.id,
    stage_id: stage.id,
    kind: 'stage_failed',
    title: `Stage blocked: ${stage.title} (${project.title})`,
    body: `${agentDisplayName(stage.owner)} could not finish "${stage.title}".\n\n${escalationHint}\n\nReason: ${errMsg}`,
    risk: stage.risk_tier === 2 ? 'high' : 'medium',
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
}

export function advanceProjectPipeline(projectId: string): void {
  const project = getProject(projectId);
  if (!project) return;
  const stages = listStages(project.id);

  const next = stages.find((s) => s.state === 'ready' || s.state === 'pending');
  if (!next) {
    if (stages.every((s) => s.state === 'completed' || s.state === 'skipped')) {
      completeProject(project.id);
    }
    return;
  }

  if (next.state === 'pending') {
    updateStage(next.id, { state: 'ready' });
  }

  if (project.auto_advance && project.state !== 'paused') {
    void runStage(project.id, next.id);
  } else {
    eventBus.publish({ type: 'project.updated', projectId: project.id });
  }
}

export function completeProject(projectId: string): void {
  const project = getProject(projectId);
  if (!project) return;
  for (const wid of withdrawWaitingItemsForProject(project.id)) {
    eventBus.publish({ type: 'item.updated', itemId: wid });
  }
  updateProject(project.id, { state: 'completed' });
  createProjectInfoItem(
    project.id,
    `${project.title} is done`,
    `All ${listStages(project.id).length} stages finished.`
  );
  logActivity('orchestrator', 'project.completed', 'Finished the project.', project.id);
  eventBus.publish({ type: 'project.updated', projectId: project.id });
  void dispatchWebhookEvent(
    'project.completed',
    { project: getProjectWithStages(project.id) },
    project.callback_url
  );
}

export function approveStageManually(projectId: string, stageId: string): ProjectWithStages {
  const stage = getStage(stageId);
  if (!stage) throw new Error('Stage not found');
  for (const wid of withdrawWaitingItemsForStage(stage.id)) {
    eventBus.publish({ type: 'item.updated', itemId: wid });
  }
  updateStage(stage.id, { state: 'completed', completed_at: stage.completed_at || nowIso() });
  createStageDecisionInfoItem(projectId, stage, 'approved', 'relay');
  logActivity('luke', 'stage.approved', `Approved ${stage.title.toLowerCase()}.`, projectId);
  eventBus.publish({ type: 'project.updated', projectId });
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
        await startProjectPipeline(project.id);
      } else if (params.option_id === 'revise' || (isCustomOption && trimmedAnswerText)) {
        await planProject(project.id, trimmedAnswerText || 'Please refine the brief and stages.');
      } else {
        updateProject(project.id, { state: 'paused' });
      }
    } else if (item.kind === 'stage_approval' && item.stage_id) {
      if (params.option_id === 'approve') {
        updateStage(item.stage_id, { state: 'completed' });
        updateProject(project.id, { state: 'in_progress' });
        advanceProjectPipeline(project.id);
      } else if (params.option_id === 'revise' || (isCustomOption && trimmedAnswerText)) {
        void runStage(project.id, item.stage_id, trimmedAnswerText || 'Luke requested revisions.');
      } else {
        updateProject(project.id, { state: 'paused' });
      }
    } else if (item.kind === 'stage_failed' && item.stage_id) {
      if (params.option_id === 'retry' || (isCustomOption && trimmedAnswerText)) {
        void runStage(project.id, item.stage_id, trimmedAnswerText || undefined);
      } else if (params.option_id === 'handoff_provider') {
        void runStageAlternateProvider(project.id, item.stage_id, trimmedAnswerText || undefined);
      } else if (params.option_id === 'skip') {
        skipStageManually(project.id, item.stage_id);
      } else {
        updateProject(project.id, { state: 'paused' });
      }
    } else if (item.kind === 'secret_ask' || item.kind === 'account_ask') {
      const stage = item.stage_id ? getStage(item.stage_id) : null;
      if (params.option_id === 'pause') {
        updateProject(project.id, { state: 'paused' });
      } else if (stage) {
        void runStage(
          project.id,
          stage.id,
          `Luke completed the on-machine ${
            item.kind === 'account_ask' ? 'account sign-in' : 'credential setup'
          } for "${item.title}". Retry and complete this stage.`
        );
      } else {
        updateProject(project.id, { state: 'in_progress' });
        advanceProjectPipeline(project.id);
      }
    } else if (item.kind === 'agent_ask') {
      const chosenOption = item.options.find((o) => o.id === params.option_id);
      const chosenLabel = isCustomOption
        ? trimmedAnswerText || 'Custom answer'
        : chosenOption?.label || params.option_id;
      const decisionFeedback = isCustomOption
        ? `Luke answered "${item.title}": ${chosenLabel}`
        : `Luke answered "${item.title}": ${chosenLabel}${trimmedAnswerText ? ` — ${trimmedAnswerText}` : ''}`;
      const stage = item.stage_id ? getStage(item.stage_id) : null;

      if (params.option_id === 'pause') {
        updateProject(project.id, { state: 'paused' });
      } else if ((params.option_id === 'revise' || params.option_id === 'redo') && stage) {
        void runStage(project.id, stage.id, decisionFeedback);
      } else {
        const remainingAsks = stage ? listWaitingItemsForStage(stage.id, ['agent_ask']) : [];
        if (remainingAsks.length === 0) {
          if (stage && stage.state === 'needs_approval') {
            updateStage(stage.id, { state: 'completed' });
          }
          if (!stage || stage.state !== 'running') {
            updateProject(project.id, { state: 'in_progress' });
            advanceProjectPipeline(project.id);
          }
        }
      }
    }
    eventBus.publish({ type: 'project.updated', projectId: project.id });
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
    parts.push(
      ``,
      `## Shared Clients Workspace`,
      `- Client folder: ${project.client || 'Internal'} (read Context/Client-Brief.md before starting)`,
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

  parts.push(
    ``,
    `## 1. Goal`,
    stage.description,
    ``,
    `## 2. Write Scope`,
    stage.write_scope
      ? `Primary write scope: ${stage.write_scope} (keep changes scoped cleanly; skip any folder starting with "_").`
      : `Work inside the shared Clients folder in your domain scope (skip any folder starting with "_").`,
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
  } else if (project.direction) {
    parts.push(``, `### Original Direction`, project.direction);
  }

  if (project.team_overrides) {
    parts.push(``, `## Team Overrides`, project.team_overrides);
  }

  if (project.links.length > 0) {
    parts.push(``, `## Reference Links`, ...project.links.map((l) => `- ${l}`));
  }

  if (priorStages.length > 0) {
    parts.push(``, `## 4. Upstream Dependencies (Completed)`);
    for (const ps of priorStages) {
      parts.push(`### ${ps.position}. ${ps.title} (${capitalize(ps.owner)})`);
      parts.push(ps.output_summary || '(Completed)');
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

  parts.push(
    ``,
    `## 5. Limits, Approvals & Reply Format`,
    `- Use your own domain expertise, local agent folder, skills repo (~/Developer/skills/skills/), standing rules (~/Developer/skills/rules/RULES.md), and shared Clients folder.`,
    `- Approvals: routine decisions inside the brief, permissions and budget are yours. Sends, posts, spend, anything a client sees, and Amply OS deletes/money/access changes require Luke's approval first.`,
    `- Asking Luke for a blocking decision (pauses the pipeline before the next stage runs): if you need Luke to confirm a choice, approve spend, or decide something before downstream work starts, include a single line in your reply starting with \`RELAY_ASK_JSON:\` followed by compact single-line JSON:`,
    `  RELAY_ASK_JSON:{"title":"Short decision title","body":"Concise context, recommendation, and trade-offs.","options":[{"id":"confirm","label":"Confirm recommendation","style":"primary"},{"id":"changes","label":"Approve with changes","style":"default","input":{"type":"text","label":"What should change?","required":true}},{"id":"pause","label":"Pause project","style":"destructive"}]}`,
    `  Include \`"input":{"type":"text","label":"...","required":true}\` on any option where Luke needs to write changes or a reply. Relay will hold the next stage, send the question to Luke's Needs you inbox (and Yueh), and pass his decision and text into the next stage automatically. Only emit \`RELAY_ASK_JSON:\` when a real decision from Luke is needed before the next stage runs.`,
    `- Requesting a missing credential, API key, or account sign-in (NEVER ask Luke to paste a secret or token into chat or Needs you): emit \`RELAY_ASK_JSON:\` with \`"kind":"secret"\` (for API keys/tokens) or \`"kind":"account"\` (for CLI/OAuth logins like \`gh auth login\` or \`vercel login\`) and numbered \`"steps"\` explaining where to place it on your Mac:`,
    `  RELAY_ASK_JSON:{"kind":"secret","title":"Add Vercel token on ${agent?.machine_name || capitalize(stage.owner)}","body":"Needed to deploy staging previews.","steps":["Screen Share or SSH into ${agent?.machine_name || capitalize(stage.owner)}","Run: vercel login (or place VERCEL_TOKEN in a chmod 600 .env file outside Dropbox)"]}`,
    `  Relay will pause the stage, show Luke an on-machine checklist with no secret text box, and automatically retry this stage once he confirms it is in place.`,
    `- Do not touch files outside your write scope, edit template folders starting with "_", or commit secrets.`,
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

// Section 4: Independent Cross-Provider Review (scaled to Risk Tier)
export async function runIndependentReview(
  projectId: string,
  stageId: string
): Promise<ProjectWithStages> {
  const project = getProject(projectId);
  const stage = getStage(stageId);
  if (!project || !stage) throw new Error('Project or stage not found');

  if (stage.risk_tier === 0) {
    updateStage(stage.id, {
      review_status: 'passed',
      reviewer_provider: 'self',
      review_summary: 'Tier 0 (trivial): builder self-check only; no independent review required.',
    });
    eventBus.publish({ type: 'project.updated', projectId: project.id });
    return getProjectWithStages(project.id)!;
  }

  const alt = pickIndependentReviewerProvider(stage.author_provider);
  const effortLabel = stage.risk_tier === 2 ? 'xhigh (adversarial)' : 'medium';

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
      system: `You are running an independent review of a completed stage. Check requirements, missing edge cases, clarity, and handoff readiness concisely. Start your first line with a single plain-English sentence summarizing the result (e.g. "No changes needed." or "One small note on button contrast."). End with VERDICT: PASS or VERDICT: CHANGES_REQUESTED.`,
      prompt: `Project: ${project.title}\nStage: ${stage.title} (${stage.owner})\nWrite Scope: ${stage.write_scope}\nDeliverables: ${stage.deliverables.join(', ')}\n\nStage Output:\n${stage.output_summary || stage.live_log.slice(-2500)}`,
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
    stage.risk_tier === 2
      ? `You are performing an adversarial review from a different provider than the author. Try to break it: hunt for security flaws, data-loss risks, irreversible mistakes, missing tests, broken contracts, and unstated shortcuts. Start your first line with a single plain-English sentence summarizing the result. End with VERDICT: PASS or VERDICT: CHANGES_REQUESTED.`
      : `You are performing an independent review from a different provider than the author. Check deliverable completeness, quality, acceptance criteria, and clean handoff. Start your first line with a single plain-English sentence summarizing the result (e.g. "No changes needed."). End with VERDICT: PASS or VERDICT: CHANGES_REQUESTED.`;

  const reviewPrompt = `Project: ${project.title} (${project.client || 'Internal'})
Stage: ${stage.position}. ${stage.title} (Owner: ${stage.owner}, Author provider: ${stage.author_provider || 'unknown'})
Write Scope: ${stage.write_scope || 'n/a'}
Expected Deliverables: ${stage.deliverables.join('; ')}

Stage Output & Summary:
${stage.output_summary || '(No output summary)'}

Artifacts:
${stage.artifacts.map((a) => `- ${a.name} (${a.path || a.url || a.kind})`).join('\n') || 'None listed'}`;

  const res = await generateCompletion({
    role: 'independent_review',
    system: reviewSystem,
    prompt: reviewPrompt,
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
  if (stage.state !== 'running') {
    eventBus.publish({ type: 'project.updated', projectId });
    return getProjectWithStages(projectId)!;
  }
  workerHub.cancelByStage(stageId);
  const steps = [...(stage.steps || []), { time: shortClock(), text: 'Stopped by Luke' }];
  updateStage(stage.id, {
    state: 'failed',
    error_message: 'Stopped.',
    steps,
  });
  updateProject(projectId, { state: 'paused' });
  logActivity('luke', 'stage.stopped', `Stopped ${stage.title}`, projectId);
  eventBus.publish({ type: 'project.updated', projectId });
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

  const turn = createChatTurn({
    agent_id: normalizedAgent,
    conversation_id: input.conversation_id || null,
    project_id: input.project_id || null,
    prompt: input.prompt,
    files: input.files || [],
    idempotency_key: input.idempotency_key || null,
  });

  const startedEv = appendChatTurnEvent(turn.id, 'started', {
    agent_id: normalizedAgent,
    turn_id: turn.id,
  });
  publishTurnEvent(turn, startedEv);

  if (normalizedAgent === 'orchestrator') {
    void executeOrchestratorChatTurn(turn);
  } else {
    void executeAgentChatTurn(turn);
  }

  return { turn, deduplicated: false };
}

export function cancelChatTurn(turnId: string): ChatTurn | null {
  const turn = updateChatTurn(turnId, { status: 'cancelled' });
  if (!turn) return null;
  workerHub.cancel(turnId);
  const ev = appendChatTurnEvent(turnId, 'failed', {
    reason: 'cancelled',
    message: 'Turn cancelled by user.',
  });
  publishTurnEvent(turn, ev);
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

    updateChatTurn(turn.id, { status: 'completed', reply: replyText });
    const replyEv = appendChatTurnEvent(turn.id, 'reply', { text: replyText, files: [] });
    publishTurnEvent(turn, replyEv);
  } catch (err) {
    const msg = (err as Error).message || 'Orchestrator chat error';
    updateChatTurn(turn.id, { status: 'failed' });
    const ev = appendChatTurnEvent(turn.id, 'failed', { message: msg });
    publishTurnEvent(turn, ev);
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
      const block = [`Luke: ${userText}`, replyText ? `${agentName}: ${replyText}` : '']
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
      ...turn.files.map((f) => `- ${f.name}${f.url ? ` (${f.url})` : ''}`)
    );
  }

  if (includeFileHint) {
    parts.push(
      '',
      '## Sending files & asking Luke for approval',
      '- If you create or fetch an image, document, or other file for Luke, save it inside the directory in $RELAY_OUT_DIR (or include a single line `RELAY_FILES_JSON:["/full/path/to/file"]` at the end of your reply) so Relay attaches the file directly to your chat reply.',
      '- If you need Luke to approve or pick from choices on his phone (Needs you / Yueh), include a single line `RELAY_ASK_JSON:{"title":"Short title","body":"Concise context","options":[{"id":"approve","label":"Approve","style":"primary"},{"id":"changes","label":"Ask for changes","style":"default","input":{"type":"text","label":"What should change?","required":true}},{"id":"decline","label":"Not now","style":"default"}]}` (or `"kind":"secret"`/`"kind":"account"` with `"steps":[...]` for on-machine credentials). Relay will push a real Needs you card to Luke and automatically follow up with you once he answers.'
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
    : Array.isArray(ask.options) && ask.options.length > 0
      ? ask.options
          .filter((o) => o && typeof o.label === 'string' && o.label.trim())
          .map((o, idx) => normalizeAskOption(o, idx))
      : [
          { id: 'approve', label: 'Approve', style: 'primary' as const },
          { id: 'dismiss', label: 'Not now', style: 'default' as const },
        ];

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
  return item;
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
    return;
  }

  const history = listConversationHistory(turn.agent_id, turn.conversation_id, turn.id, 16);
  const fullPrompt = buildChatPromptWithHistory(agent.name, turn, history, true);

  const dispatched = workerHub.dispatch(
    {
      taskId: turn.id,
      kind: 'chat',
      agentId: agent.id,
      projectId: turn.project_id,
      prompt: fullPrompt,
      modelHint: agent.model,
      context: {
        files: turn.files,
        conversationId: turn.conversation_id,
      },
    },
    {
      onProgress: (_chunk) => {
        // Do not leak raw runner log lines (e.g. "[cami] Started in /Users/...") into Yueh chat progress
      },
      onAsk: (ask) => {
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
      },
      onError: (errMsg) => {
        updateChatTurn(turn.id, { status: 'failed' });
        const ev = appendChatTurnEvent(turn.id, 'failed', { message: errMsg });
        publishTurnEvent(turn, ev);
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

  if (!dispatched) {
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
  }
}

function capitalize(s: string): string {
  return s ? s.charAt(0).toUpperCase() + s.slice(1) : s;
}

// ---------- Hace Hosted Review Lifecycle & Poller ----------

const MAX_HACE_AUTO_ROUNDS = 3;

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
    expires_at: hoursFromNowIso(24),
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

  if (record.status === 'completed' && record.decision === 'approved') {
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
    advanceProjectPipeline(project.id);
    return { review: record, changed: true, project: getProjectWithStages(project.id) };
  }

  if (record.status === 'completed' && record.decision === 'changes_requested') {
    const feedback = formatHaceChangesFeedback(record);
    const who = record.reviewer_email || 'Reviewer';
    createStageDecisionInfoItem(project.id, stage, 'sent_back', 'hace');
    logActivity(
      'orchestrator',
      'hace.changes_requested',
      `Hace Round ${record.round_number} requested changes on ${stage.title.toLowerCase()} (${who}, ${record.comments.length} comment${record.comments.length === 1 ? '' : 's'}).`,
      project.id,
      { stageId: stage.id, reviewId: record.id }
    );

    if (record.round_number < MAX_HACE_AUTO_ROUNDS) {
      updateStage(stage.id, { requires_approval: true });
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
        { id: 'pause', label: 'Keep paused', style: 'default' },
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

export async function pollAllActiveHaceReviews(): Promise<void> {
  if (hacePollInFlight) return;
  const active = listActiveHaceReviews();
  if (active.length === 0) return;
  hacePollInFlight = true;
  try {
    for (const rev of active) {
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
