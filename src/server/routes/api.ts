import { Router } from 'express';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import multer from 'multer';
import os from 'node:os';
import path from 'node:path';
import {
  addStage,
  createAgent,
  createAgentConnectCode,
  createApiKey,
  createOutboundWebhook,
  createPairingCode,
  createProjectSchedule,
  createProjectTemplate,
  createRoutine,
  createStudioRule,
  createTemplateFromProject,
  deleteAgent,
  deleteOutboundWebhook,
  deleteProject,
  deleteProjectSchedule,
  deleteProjectTemplate,
  deleteRoutine,
  deleteStage,
  deleteStudioRule,
  getAgent,
  getProject,
  getProjectSchedule,
  getProjectTemplate,
  getProjectWithStages,
  getRoutine,
  getRoutineBySlug,
  getSettings,
  getStage,
  getStudioRule,
  listActivity,
  listAgents,
  listAllHaceReviews,
  listApiKeys,
  listChatSummaries,
  listChatTurns,
  listMetaProposals,
  listNeedsYouItems,
  listOutboundWebhooks,
  listProjectSchedules,
  listProjectTemplates,
  listProjects,
  listRoutineRuns,
  listRoutines,
  listStages,
  listStudioRules,
  makeId,
  recordUploadedFile,
  redeemAgentConnectCode,
  replaceProjectStages,
  revokeApiKey,
  UPLOADS_DIR,
  updateAgent,
  updateProject,
  updateProjectSchedule,
  updateProjectTemplate,
  updateRoutine,
  updateSettings,
  updateStage,
  updateStudioRule,
  withdrawItem,
} from '../db/index.js';
import {
  computeNextRoutineRun,
  launchRoutineRun,
} from '../services/routines.js';
import {
  applyHaceReviewPoll,
  approveMetaProposal,
  approveStageManually,
  buildStudioDigest,
  buildUsageAnalytics,
  cancelChatTurn,
  cancelStageHaceReview,
  copyProject,
  createProjectFromTemplate,
  dismissMetaProposal,
  drainQueuedStagesForAgent,
  handleNeedsYouAnswer,
  intakeProject,
  moveStageAgent,
  pauseAllProjects,
  planProject,
  runIndependentReview,
  runStage,
  runStageAlternateProvider,
  runStudioMetaReview,
  sendStageToClientHace,
  sendStageToHace,
  setProjectPriority,
  skipStageManually,
  startChatTurn,
  startProjectPipeline,
  stopStageExecution,
  syncCloudGatewayNow,
} from '../services/orchestrator.js';
import { eventBus } from '../services/event-bus.js';
import { detectCliProviders, testCliProvider } from '../services/ai.js';
import { workerHub } from '../services/worker-hub.js';
import { helperHubService } from '../services/helper-hub-service.js';
import { dispatchWebhookEvent } from '../services/webhooks.js';
import { resolveClientsRoot, scanClientsFolder } from '../services/clients-sync.js';
import {
  getStudioDriveStatus,
  createPresignedShareLink,
  restoreDriveFile,
  expandStudioPath,
  resolveStudioDriveClientsDir,
  saveStudioDriveConfig,
  seedStudioDriveFromFolder,
  testSavedOrProvidedR2,
} from '../services/studio-drive.js';
import {
  createAgentRestoreManifest,
  getLatestHubBackupDownloadUrl,
  getStudioBackupsStatus,
  runHubDatabaseBackup,
} from '../services/studio-backups.js';
import {
  getCloudGatewayLocalStatus,
  listGatewayAgencies,
  listGatewayRequests,
  saveCloudGatewayConfig,
  testCloudGatewayHealth,
  upsertGatewayAgency,
} from '../services/cloud-gateway.js';
import { listStudioDriveFiles } from '../db/index.js';
import {
  ensureDownloadedIfNeeded,
  getMimeType,
  listClientsDirectory,
  resolveSafeClientsPath,
  resolveStageDeliverables,
} from '../services/dropbox-preview.js';
import { getHaceStatusInfo, pingHace } from '../services/hace.js';
import { mirrorRelayRulesToSkillsRepo } from '../services/github-sync.js';
import type { AppSettings, IntegrationKey } from '../../shared/types.js';

export const apiRouter = Router();

const upload = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, cb) => cb(null, UPLOADS_DIR),
    filename: (_req, file, cb) => {
      const safe = file.originalname.replace(/[^a-zA-Z0-9._-]/g, '_');
      cb(null, `${Date.now()}_${safe}`);
    },
  }),
  limits: { fileSize: 500 * 1024 * 1024 },
});

function getNetworkAddresses(): string[] {
  const nets = os.networkInterfaces();
  const tailscale: string[] = [];
  const lan: string[] = [];
  for (const entries of Object.values(nets)) {
    if (!entries) continue;
    for (const e of entries) {
      if (e.family === 'IPv4' && !e.internal) {
        const parts = e.address.split('.').map(Number);
        if (parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127) {
          tailscale.push(e.address);
        } else {
          lan.push(e.address);
        }
      }
    }
  }
  return [...tailscale, ...lan];
}

function sanitizeSettingsForUi(s: AppSettings) {
  return {
    ...s,
    anthropic_api_key_set: Boolean(s.anthropic_api_key),
    gemini_api_key_set: Boolean(s.gemini_api_key),
    openai_api_key_set: Boolean(s.openai_api_key),
    anthropic_api_key: s.anthropic_api_key ? '••••••••' + s.anthropic_api_key.slice(-4) : '',
    gemini_api_key: s.gemini_api_key ? '••••••••' + s.gemini_api_key.slice(-4) : '',
    openai_api_key: s.openai_api_key ? '••••••••' + s.openai_api_key.slice(-4) : '',
  };
}

apiRouter.get('/bootstrap', (_req, res) => {
  const settings = getSettings();
  const port = Number(process.env.PORT || 4181);
  res.json({
    settings: sanitizeSettingsForUi(settings),
    cliProviders: detectCliProviders(settings),
    agents: listAgents(),
    projects: listProjects(),
    items: listNeedsYouItems({ limit: 100 }).items,
    activity: listActivity(undefined, 50),
    chatSummaries: listChatSummaries(),
    apiKeys: listApiKeys(),
    webhooks: listOutboundWebhooks(),
    haceStatus: getHaceStatusInfo(),
    haceReviews: listAllHaceReviews(100),
    rules: listStudioRules(),
    metaProposals: listMetaProposals('pending'),
    templates: listProjectTemplates(),
    schedules: listProjectSchedules(),
    simulatedAgents: workerHub.getSimulatedAgentIds(),
    hubHost: os.hostname(),
    hubPort: port,
    networkAddresses: getNetworkAddresses(),
  });
});

// Live SSE stream for the Web Workstation UI
apiRouter.get('/events', (req, res) => {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders?.();

  res.write(`data: ${JSON.stringify({ type: 'connected' })}\n\n`);

  const onEvent = (ev: unknown) => {
    res.write(`data: ${JSON.stringify(ev)}\n\n`);
  };
  const keepAlive = setInterval(() => {
    res.write(': ping\n\n');
  }, 20_000);

  eventBus.on('studio', onEvent);
  req.on('close', () => {
    clearInterval(keepAlive);
    eventBus.off('studio', onEvent);
  });
});

// ---------- Shared Clients Folder (client names for new Relay projects only) ----------

apiRouter.get('/clients', (_req, res) => {
  const scan = scanClientsFolder();
  res.json({ root: scan.root, exists: scan.exists, clients: scan.clients });
});

// Safe Dropbox Clients/ file preview & directory browser (loopback / Tailscale Serve only)
apiRouter.get('/clients-file', (req, res) => {
  const rawPath = String(req.query.path || '');
  const resolved = resolveSafeClientsPath(rawPath);
  if (!resolved || resolved.stat.isDirectory()) {
    res.status(404).json({ error: 'File not found in Clients folder.' });
    return;
  }
  ensureDownloadedIfNeeded(resolved.absPath);
  const mime = getMimeType(resolved.absPath);
  res.setHeader('Content-Type', mime);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cache-Control', 'private, max-age=60');
  if (req.query.download === '1') {
    const filename = path.basename(resolved.absPath).replace(/["\r\n]/g, '_');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
  }
  res.sendFile(resolved.absPath, (err) => {
    if (err && !res.headersSent) {
      res.status(500).json({ error: 'Could not read file from Dropbox.' });
    }
  });
});

apiRouter.get('/clients-dir', (req, res) => {
  const rawPath = String(req.query.path || '');
  const listing = listClientsDirectory(rawPath);
  if (!listing) {
    res.status(404).json({ error: 'Folder not found in Clients folder.' });
    return;
  }
  res.json(listing);
});

apiRouter.get('/projects/:id/files', (req, res) => {
  const project = getProjectWithStages(String(req.params.id));
  if (!project) {
    res.status(404).json({ error: 'Project not found' });
    return;
  }
  const seen = new Map<string, ReturnType<typeof resolveStageDeliverables>[number]>();
  // Scan from latest stage backwards so final deliverables surface first
  for (let i = project.stages.length - 1; i >= 0; i--) {
    const stage = project.stages[i];
    if (!stage.output_summary && (!stage.artifacts || stage.artifacts.length === 0)) continue;
    for (const f of resolveStageDeliverables(project, stage)) {
      if (!seen.has(f.relPath)) seen.set(f.relPath, f);
    }
  }
  res.json({ files: [...seen.values()] });
});

apiRouter.post('/projects/:id/open-folder', (req, res) => {
  const project = getProject(String(req.params.id));
  if (!project) {
    res.status(404).json({ error: 'Project not found' });
    return;
  }
  const rel = String(project.folder_path || '').replace(/^clients\//i, '').replace(/^\/+/, '');
  const resolved = rel ? resolveSafeClientsPath(rel) : null;
  if (!resolved) {
    res.status(404).json({ error: 'Project folder not found in Dropbox Clients.' });
    return;
  }
  execFile('/usr/bin/open', [resolved.absPath], (err) => {
    if (err) {
      res.status(500).json({ error: err.message });
      return;
    }
    res.json({ ok: true, path: resolved.absPath });
  });
});

apiRouter.get('/projects/:id/stages/:stageId/files', (req, res) => {
  const project = getProject(String(req.params.id));
  const stage = getStage(String(req.params.stageId));
  if (!project || !stage || stage.project_id !== project.id) {
    res.status(404).json({ error: 'Stage not found' });
    return;
  }
  const files = resolveStageDeliverables(project, stage);
  res.json({ files });
});

// ---------- Hace Hosted Reviews ----------

apiRouter.get('/hace/status', (_req, res) => {
  res.json({ status: getHaceStatusInfo(), reviews: listAllHaceReviews(100) });
});

apiRouter.post('/hace/ping', async (req, res) => {
  const mode = req.body?.mode === 'test' ? 'test' : 'real';
  const result = await pingHace(mode);
  res.status(result.ok ? 200 : 502).json(result);
});

apiRouter.post('/projects/:id/stages/:stageId/hace-review', async (req, res) => {
  try {
    const mode = req.body?.mode === 'test' ? 'test' : 'real';
    const reviewers =
      typeof req.body?.reviewers === 'string' || Array.isArray(req.body?.reviewers)
        ? req.body.reviewers
        : undefined;
    const result = await sendStageToHace({
      projectId: String(req.params.id),
      stageId: String(req.params.stageId),
      reviewers,
      mode,
    });
    res.status(201).json(result);
  } catch (err) {
    res.status(400).json({ error: (err as Error).message });
  }
});

apiRouter.post('/hace/reviews/:id/poll', async (req, res) => {
  try {
    const result = await applyHaceReviewPoll(String(req.params.id));
    res.json(result);
  } catch (err) {
    res.status(400).json({ error: (err as Error).message });
  }
});

apiRouter.post('/hace/reviews/:id/cancel', async (req, res) => {
  try {
    const reason = typeof req.body?.reason === 'string' ? req.body.reason : undefined;
    const result = await cancelStageHaceReview(String(req.params.id), reason);
    res.json(result);
  } catch (err) {
    res.status(400).json({ error: (err as Error).message });
  }
});

// ---------- Projects & Stages ----------

apiRouter.get('/projects', (_req, res) => {
  res.json({ projects: listProjects() });
});

apiRouter.post('/projects', async (req, res) => {
  const title = String(req.body?.title || '').trim();
  if (!title) {
    res.status(400).json({ error: 'Project title is required' });
    return;
  }
  const riskRaw = Number(req.body?.risk_tier);
  const risk_tier: 0 | 1 | 2 | undefined =
    riskRaw === 0 || riskRaw === 1 || riskRaw === 2 ? riskRaw : undefined;
  const { project } = await intakeProject({
    title,
    direction: String(req.body?.direction || '').trim(),
    client: String(req.body?.client || '').trim(),
    reviewer_email: typeof req.body?.reviewer_email === 'string' ? req.body.reviewer_email.trim() : '',
    source: 'web',
    links: Array.isArray(req.body?.links) ? req.body.links.map(String).filter(Boolean) : [],
    attachments: Array.isArray(req.body?.attachments) ? req.body.attachments : [],
    assignees: Array.isArray(req.body?.assignees) ? req.body.assignees.map(String) : undefined,
    execution_mode: req.body?.execution_mode === 'single' ? 'single' : 'team',
    single_agent_id: typeof req.body?.single_agent_id === 'string' ? req.body.single_agent_id : null,
    risk_tier,
    team_overrides: typeof req.body?.team_overrides === 'string' ? req.body.team_overrides : '',
    auto_advance:
      typeof req.body?.auto_advance === 'boolean' ? req.body.auto_advance : undefined,
    autonomy_mode:
      req.body?.autonomy_mode === 'brief_and_final' ? 'brief_and_final' : 'checkpoints',
    async_planning: true,
  });
  res.status(201).json({ project });
});

apiRouter.get('/projects/:id', (req, res) => {
  const project = getProjectWithStages(String(req.params.id));
  if (!project) {
    res.status(404).json({ error: 'Project not found' });
    return;
  }
  res.json({ project, activity: listActivity(project.id, 40) });
});

apiRouter.patch('/projects/:id', (req, res) => {
  const existing = getProject(String(req.params.id));
  if (!existing) {
    res.status(404).json({ error: 'Project not found' });
    return;
  }
  const updated = updateProject(existing.id, {
    title: req.body?.title ?? existing.title,
    direction: req.body?.direction ?? existing.direction,
    client: req.body?.client ?? existing.client,
    links: Array.isArray(req.body?.links) ? req.body.links : existing.links,
    assignees: Array.isArray(req.body?.assignees) ? req.body.assignees : existing.assignees,
    risk_tier:
      req.body?.risk_tier === 0 || req.body?.risk_tier === 1 || req.body?.risk_tier === 2
        ? req.body.risk_tier
        : existing.risk_tier,
    team_overrides:
      typeof req.body?.team_overrides === 'string'
        ? req.body.team_overrides
        : existing.team_overrides,
    brief: req.body?.brief !== undefined ? req.body.brief : existing.brief,
    auto_advance:
      typeof req.body?.auto_advance === 'boolean' ? req.body.auto_advance : existing.auto_advance,
    autonomy_mode:
      req.body?.autonomy_mode === 'brief_and_final' || req.body?.autonomy_mode === 'checkpoints'
        ? req.body.autonomy_mode
        : existing.autonomy_mode,
    state: req.body?.state ?? existing.state,
  });
  eventBus.publish({ type: 'project.updated', projectId: existing.id });
  res.json({ project: getProjectWithStages(updated!.id) });
});

apiRouter.delete('/projects/:id', (req, res) => {
  const ok = deleteProject(String(req.params.id));
  if (!ok) {
    res.status(404).json({ error: 'Project not found' });
    return;
  }
  eventBus.publish({ type: 'project.updated', projectId: String(req.params.id) });
  res.json({ deleted: true });
});

apiRouter.post('/projects/:id/replan', async (req, res) => {
  try {
    const previous = getProjectWithStages(String(req.params.id));
    const project = await planProject(
      String(req.params.id),
      typeof req.body?.feedback === 'string' ? req.body.feedback : undefined
    );
    res.json({ project, previousBrief: previous?.brief || null, previousStages: previous?.stages || [] });
  } catch (err) {
    res.status(400).json({ error: (err as Error).message });
  }
});

apiRouter.post('/projects/:id/restore-brief', (req, res) => {
  const id = String(req.params.id);
  const existing = getProject(id);
  if (!existing) {
    res.status(404).json({ error: 'Project not found' });
    return;
  }
  if (req.body?.brief) {
    updateProject(id, { brief: req.body.brief });
  }
  if (Array.isArray(req.body?.stages) && req.body.stages.length > 0) {
    replaceProjectStages(id, req.body.stages);
  }
  eventBus.publish({ type: 'project.updated', projectId: id });
  res.json({ project: getProjectWithStages(id) });
});

apiRouter.post('/projects/:id/copy', async (req, res) => {
  try {
    const project = await copyProject(String(req.params.id));
    res.status(201).json({ project });
  } catch (err) {
    res.status(400).json({ error: (err as Error).message });
  }
});

apiRouter.post('/projects/:id/start', async (req, res) => {
  try {
    const project = await startProjectPipeline(String(req.params.id));
    res.json({ project });
  } catch (err) {
    res.status(400).json({ error: (err as Error).message });
  }
});

apiRouter.post('/projects/:id/pause', (req, res) => {
  const project = updateProject(String(req.params.id), { state: 'paused' });
  if (!project) {
    res.status(404).json({ error: 'Project not found' });
    return;
  }
  // Release any stages waiting in an agent's queue so paused projects don't jump ahead later
  for (const st of listStages(project.id)) {
    if (st.state === 'queued') {
      updateStage(st.id, { state: 'pending' });
    }
  }
  eventBus.publish({ type: 'project.updated', projectId: project.id });
  res.json({ project: getProjectWithStages(project.id) });
});

apiRouter.post('/projects/:id/stages', (req, res) => {
  const proj = getProject(String(req.params.id));
  if (!proj) {
    res.status(404).json({ error: 'Project not found' });
    return;
  }
  const title = String(req.body?.title || '').trim();
  if (!title) {
    res.status(400).json({ error: 'Stage title required' });
    return;
  }
  const defaultOwner = listAgents()[0]?.id || 'orchestrator';
  const stage = addStage(proj.id, {
    title,
    description: String(req.body?.description || ''),
    owner: String(req.body?.owner || defaultOwner).toLowerCase(),
    deliverables: Array.isArray(req.body?.deliverables) ? req.body.deliverables : [],
    requires_approval: Boolean(req.body?.requires_approval),
    depends_on: Array.isArray(req.body?.depends_on)
      ? req.body.depends_on.map((x: unknown) => String(x)).filter(Boolean)
      : null,
  });
  eventBus.publish({ type: 'project.updated', projectId: proj.id });
  res.status(201).json({ stage, project: getProjectWithStages(proj.id) });
});

apiRouter.patch('/projects/:id/stages/:stageId', (req, res) => {
  const stage = updateStage(String(req.params.stageId), req.body || {});
  if (!stage) {
    res.status(404).json({ error: 'Stage not found' });
    return;
  }
  eventBus.publish({ type: 'project.updated', projectId: stage.project_id });
  res.json({ stage, project: getProjectWithStages(stage.project_id) });
});

apiRouter.delete('/projects/:id/stages/:stageId', (req, res) => {
  const ok = deleteStage(String(req.params.stageId));
  if (!ok) {
    res.status(404).json({ error: 'Stage not found' });
    return;
  }
  eventBus.publish({ type: 'project.updated', projectId: String(req.params.id) });
  res.json({ deleted: true, project: getProjectWithStages(String(req.params.id)) });
});

apiRouter.post('/projects/:id/stages/:stageId/run', async (req, res) => {
  try {
    const stage = await runStage(
      String(req.params.id),
      String(req.params.stageId),
      typeof req.body?.feedback === 'string' ? req.body.feedback : undefined
    );
    res.json({ stage, project: getProjectWithStages(String(req.params.id)) });
  } catch (err) {
    res.status(400).json({ error: (err as Error).message });
  }
});

apiRouter.post('/projects/:id/stages/:stageId/approve', (req, res) => {
  try {
    const project = approveStageManually(String(req.params.id), String(req.params.stageId));
    res.json({ project });
  } catch (err) {
    res.status(400).json({ error: (err as Error).message });
  }
});

apiRouter.post('/projects/:id/stages/:stageId/skip', (req, res) => {
  try {
    const project = skipStageManually(String(req.params.id), String(req.params.stageId));
    res.json({ project });
  } catch (err) {
    res.status(400).json({ error: (err as Error).message });
  }
});

apiRouter.post('/projects/:id/stages/:stageId/review', async (req, res) => {
  try {
    const project = await runIndependentReview(String(req.params.id), String(req.params.stageId));
    res.json({ project });
  } catch (err) {
    res.status(400).json({ error: (err as Error).message });
  }
});

apiRouter.post('/projects/:id/stages/:stageId/handoff', async (req, res) => {
  try {
    const stage = await runStageAlternateProvider(
      String(req.params.id),
      String(req.params.stageId),
      typeof req.body?.note === 'string' ? req.body.note : undefined
    );
    res.json({ stage, project: getProjectWithStages(String(req.params.id)) });
  } catch (err) {
    res.status(400).json({ error: (err as Error).message });
  }
});

apiRouter.post('/projects/:id/stages/:stageId/stop', (req, res) => {
  try {
    const project = stopStageExecution(String(req.params.id), String(req.params.stageId));
    res.json({ project });
  } catch (err) {
    res.status(400).json({ error: (err as Error).message });
  }
});

apiRouter.post('/projects/:id/stages/:stageId/move-agent', (req, res) => {
  try {
    const owner = String(req.body?.owner || '').trim();
    if (!owner) {
      res.status(400).json({ error: 'Missing owner' });
      return;
    }
    const result = moveStageAgent(String(req.params.id), String(req.params.stageId), owner);
    res.json(result);
  } catch (err) {
    res.status(400).json({ error: (err as Error).message });
  }
});

// ---------- Needs You ----------

apiRouter.get('/items', (req, res) => {
  const state = typeof req.query.state === 'string' ? req.query.state : undefined;
  res.json(listNeedsYouItems({ state, limit: 100 }));
});

apiRouter.post('/items/:id/answer', async (req, res) => {
  const option_id = String(req.body?.option_id || '').trim();
  if (!option_id) {
    res.status(400).json({ error: 'Missing option_id' });
    return;
  }
  const result = await handleNeedsYouAnswer({
    itemId: String(req.params.id),
    option_id,
    text: typeof req.body?.text === 'string' ? req.body.text : undefined,
    device: 'relay-web',
    nonce: typeof req.body?.nonce === 'string' ? req.body.nonce : undefined,
    save_rule:
      req.body?.save_rule && typeof req.body.save_rule === 'object'
        ? {
            scope: req.body.save_rule.scope === 'client' ? 'client' : 'studio',
            client: typeof req.body.save_rule.client === 'string' ? req.body.save_rule.client : undefined,
            title: typeof req.body.save_rule.title === 'string' ? req.body.save_rule.title : undefined,
            body: typeof req.body.save_rule.body === 'string' ? req.body.save_rule.body : undefined,
            review_by:
              typeof req.body.save_rule.review_by === 'string' ? req.body.save_rule.review_by : null,
          }
        : undefined,
  });
  if (!result.ok) {
    res.status(result.code).json({ error: result.error });
    return;
  }
  res.json(result);
});

apiRouter.post('/items/:id/withdraw', (req, res) => {
  const item = withdrawItem(String(req.params.id));
  if (!item) {
    res.status(404).json({ error: 'Item not found' });
    return;
  }
  eventBus.publish({ type: 'item.updated', itemId: item.id });
  res.json({ item });
});

// ---------- Agents ----------

apiRouter.get('/agents', (_req, res) => {
  res.json({
    agents: listAgents(),
    simulatedAgents: workerHub.getSimulatedAgentIds(),
  });
});

apiRouter.post('/agents', (req, res) => {
  const name = String(req.body?.name || '').trim();
  if (!name) {
    res.status(400).json({ error: 'Agent name is required' });
    return;
  }
  const agent = createAgent({
    name,
    title: String(req.body?.title || 'Specialist').trim(),
    specialty: String(req.body?.specialty || '').trim(),
    run_on_hub: Boolean(req.body?.run_on_hub),
    auto_assign: req.body?.auto_assign !== false,
    provider: req.body?.provider,
    model: typeof req.body?.model === 'string' ? req.body.model : undefined,
    effort: req.body?.effort,
    tools: Array.isArray(req.body?.tools) ? req.body.tools.map(String) : undefined,
  });
  eventBus.publish({ type: 'agent.updated', agentId: agent.id });
  res.status(201).json({ agent });
});

apiRouter.patch('/agents/:id', (req, res) => {
  const existing = getAgent(String(req.params.id));
  if (!existing) {
    res.status(404).json({ error: 'Agent not found' });
    return;
  }
  const patch = { ...(req.body || {}) };
  if (patch.run_on_hub === true && existing.machine_name === 'This Mac') {
    patch.status = existing.status === 'busy' ? 'busy' : 'online';
  }
  const updated = updateAgent(existing.id, patch);
  if (
    updated &&
    typeof patch.max_concurrent_stages === 'number' &&
    updated.max_concurrent_stages !== existing.max_concurrent_stages
  ) {
    workerHub.pushAgentConfig(existing.id, updated.max_concurrent_stages ?? 1);
    drainQueuedStagesForAgent(existing.id);
  }
  eventBus.publish({ type: 'agent.updated', agentId: existing.id });
  res.json({ agent: updated });
});

apiRouter.delete('/agents/:id', (req, res) => {
  const id = String(req.params.id);
  if (id === 'orchestrator' || id === 'relay') {
    res.status(400).json({ error: 'Relay is built in and cannot be removed' });
    return;
  }
  const existing = getAgent(id);
  if (!existing) {
    res.status(404).json({ error: 'Agent not found' });
    return;
  }
  workerHub.disconnect(id);
  const result = deleteAgent(id);
  eventBus.publish({ type: 'agent.updated', agentId: id });
  for (const projectId of result.affectedProjectIds) {
    eventBus.publish({ type: 'project.updated', projectId });
  }
  res.json(result);
});

apiRouter.post('/agents/pause-all', (_req, res) => {
  pauseAllProjects();
  res.json({ ok: true });
});

apiRouter.post('/agents/:id/connect-code', (req, res) => {
  const agent = getAgent(String(req.params.id));
  if (!agent) {
    res.status(404).json({ error: 'Agent not found' });
    return;
  }
  const code = createAgentConnectCode(agent.id);
  res.status(201).json(code);
});

apiRouter.post('/agents/:id/disconnect', (req, res) => {
  workerHub.disconnect(String(req.params.id));
  res.json({ agents: listAgents() });
});

apiRouter.post('/workers/redeem-code', (req, res) => {
  const code = String(req.body?.code || '').trim();
  const result = redeemAgentConnectCode(code);
  if (!result.ok) {
    res.status(result.code || 400).json({ error: result.error });
    return;
  }
  res.json(result);
});

apiRouter.post('/agents/simulate-all', (req, res) => {
  const enabled = Boolean(req.body?.enabled);
  workerHub.setAllSimulated(enabled);
  res.json({
    agents: listAgents(),
    simulatedAgents: workerHub.getSimulatedAgentIds(),
  });
});

apiRouter.post('/agents/:id/simulate', (req, res) => {
  const enabled = Boolean(req.body?.enabled);
  workerHub.setSimulated(String(req.params.id), enabled);
  res.json({
    agents: listAgents(),
    simulatedAgents: workerHub.getSimulatedAgentIds(),
  });
});

// ---------- Chat ----------

apiRouter.get('/chat/:agentId/turns', (req, res) => {
  const agentId = String(req.params.agentId).toLowerCase();
  res.json({ turns: listChatTurns(agentId, 60) });
});

apiRouter.post('/chat/:agentId/turns', async (req, res) => {
  const prompt = String(req.body?.prompt || '').trim();
  if (!prompt) {
    res.status(400).json({ error: 'Prompt required' });
    return;
  }
  const { turn } = await startChatTurn({
    agent_id: String(req.params.agentId).toLowerCase(),
    prompt,
    project_id: typeof req.body?.project_id === 'string' ? req.body.project_id : null,
    files: Array.isArray(req.body?.files) ? req.body.files : [],
  });
  res.status(201).json({ turn });
});

apiRouter.post('/chat/turns/:turnId/cancel', (req, res) => {
  const turn = cancelChatTurn(String(req.params.turnId));
  if (!turn) {
    res.status(404).json({ error: 'Turn not found' });
    return;
  }
  res.json({ turn });
});

apiRouter.post('/uploads', upload.single('file'), (req, res) => {
  if (!req.file) {
    res.status(400).json({ error: 'No file uploaded' });
    return;
  }
  const saved = recordUploadedFile({
    id: makeId('fil'),
    name: req.file.originalname,
    stored_path: req.file.path,
    mime_type: req.file.mimetype,
    size: req.file.size,
  });
  res.status(201).json(saved);
});

// ---------- Yueh Pairing, Keys, Webhooks, Settings ----------

apiRouter.post('/yueh/pairing-code', (req, res) => {
  const label = String(req.body?.label || 'Yueh desktop').trim();
  const code = createPairingCode(label);
  res.status(201).json(code);
});

apiRouter.post('/keys', (req, res) => {
  const name = String(req.body?.name || '').trim();
  const provider = String(req.body?.provider || 'generic') as IntegrationKey['provider'];
  if (!name) {
    res.status(400).json({ error: 'Key name is required' });
    return;
  }
  const created = createApiKey(name, provider);
  res.status(201).json(created);
});

apiRouter.delete('/keys/:id', (req, res) => {
  const ok = revokeApiKey(String(req.params.id));
  if (!ok) {
    res.status(404).json({ error: 'Key not found' });
    return;
  }
  res.json({ deleted: true });
});

apiRouter.post('/webhooks', (req, res) => {
  const name = String(req.body?.name || '').trim();
  const url = String(req.body?.url || '').trim();
  if (!name || !url) {
    res.status(400).json({ error: 'Webhook name and URL are required' });
    return;
  }
  const hook = createOutboundWebhook({
    name,
    url,
    secret: typeof req.body?.secret === 'string' ? req.body.secret : '',
    events: Array.isArray(req.body?.events) ? req.body.events : ['*'],
  });
  res.status(201).json({ webhook: hook });
});

apiRouter.delete('/webhooks/:id', (req, res) => {
  deleteOutboundWebhook(String(req.params.id));
  res.json({ deleted: true });
});

apiRouter.post('/webhooks/:id/test', async (req, res) => {
  const hook = listOutboundWebhooks().find((h) => h.id === String(req.params.id));
  if (!hook) {
    res.status(404).json({ error: 'Webhook not found' });
    return;
  }
  await dispatchWebhookEvent('webhook.test', {
    message: 'Test event from Relay Studio Orchestrator',
    webhook_id: hook.id,
  });
  res.json({ webhooks: listOutboundWebhooks() });
});

apiRouter.post('/providers/check', (_req, res) => {
  const settings = getSettings();
  res.json({ cliProviders: detectCliProviders(settings, true) });
});

apiRouter.post('/providers/:id/test', async (req, res) => {
  const id = String(req.params.id);
  if (id !== 'anthropic' && id !== 'gemini' && id !== 'openai') {
    res.status(400).json({ error: 'Unknown provider' });
    return;
  }
  const result = await testCliProvider(id);
  res.json(result);
});

apiRouter.get('/settings', (_req, res) => {
  const settings = getSettings();
  res.json({
    settings: sanitizeSettingsForUi(settings),
    cliProviders: detectCliProviders(settings),
  });
});

apiRouter.patch('/settings', (req, res) => {
  const body = { ...(req.body || {}) };
  // Never overwrite real secret with masked placeholder
  for (const field of ['anthropic_api_key', 'gemini_api_key', 'openai_api_key'] as const) {
    if (typeof body[field] === 'string' && body[field].startsWith('••••')) {
      delete body[field];
    }
  }
  const updated = updateSettings(body);
  res.json({
    settings: sanitizeSettingsForUi(updated),
    cliProviders: detectCliProviders(updated, true),
  });
});

// ---------- Agent Computer Helpers (HelperHub) ----------

apiRouter.get('/computers', (_req, res) => {
  const port = Number(process.env.PORT || 4181);
  res.json({
    computers: helperHubService.listComputers(),
    usage_summary: helperHubService.getUsageSummary(),
    status: helperHubService.getStatus(port),
  });
});

apiRouter.get('/computers/:id', (req, res) => {
  const comp = helperHubService.getComputer(String(req.params.id));
  if (!comp) {
    res.status(404).json({ error: 'Computer not found' });
    return;
  }
  res.json({ computer: comp });
});

apiRouter.post('/computers/enrollment-codes', (_req, res) => {
  try {
    const port = Number(process.env.PORT || 4181);
    const created = helperHubService.createEnrollmentCode();
    res.status(201).json({
      ...created,
      ws_url: helperHubService.getWsUrl(port),
    });
  } catch (err) {
    res.status(503).json({ error: (err as Error).message });
  }
});

apiRouter.post('/computers/:id/approve', (req, res) => {
  const fp = String(req.body?.fingerprint || '').trim();
  const [code, payload] = helperHubService.approveComputer(String(req.params.id), fp);
  res.status(code).json(payload);
});

apiRouter.post('/computers/:id/agents/approve', (req, res) => {
  const agentId = String(req.body?.agent_id || '').trim();
  const fp = String(req.body?.fingerprint || '').trim();
  const [code, payload] = helperHubService.approveAgent(String(req.params.id), agentId, fp);
  res.status(code).json(payload);
});

apiRouter.post('/computers/:id/switches/off', (req, res) => {
  const switches = Array.isArray(req.body?.switches)
    ? req.body.switches.map(String)
    : [];
  const [code, payload] = helperHubService.switchesOff(String(req.params.id), switches);
  res.status(code).json(payload);
});

apiRouter.get('/agent-messages', (req, res) => {
  const agent = String(req.query.agent || '').trim().toLowerCase() || undefined;
  const search = String(req.query.q || '').trim() || undefined;
  const limit = Math.min(Math.max(Number(req.query.limit) || 60, 1), 200);
  const threads = helperHubService.listThreads({ agentId: agent, search, limit });
  const totalMessages = threads.reduce((sum, t) => sum + t.message_count, 0);
  res.json({ threads, total_messages: totalMessages });
});

// ---------- Project Priority & Client-Facing Hace Delivery ----------

apiRouter.post('/projects/:id/priority', (req, res) => {
  const raw = Number(req.body?.priority ?? 0);
  const priority = (raw >= 2 ? 2 : raw === 1 ? 1 : 0) as 0 | 1 | 2;
  const project = setProjectPriority(String(req.params.id), priority);
  if (!project) {
    res.status(404).json({ error: 'Project not found' });
    return;
  }
  res.json({ project });
});

apiRouter.post('/projects/:id/stages/:stageId/hace-client-review', async (req, res) => {
  try {
    const email = String(req.body?.email || '').trim();
    const expiresDays = req.body?.expires_days ? Number(req.body.expires_days) : undefined;
    const result = await sendStageToClientHace({
      projectId: String(req.params.id),
      stageId: String(req.params.stageId),
      email,
      expiresDays,
    });
    res.status(201).json(result);
  } catch (err) {
    res.status(400).json({ error: (err as Error).message });
  }
});

// ---------- Studio Rules & Client Facts (empty by default, opt-in) ----------

apiRouter.get('/rules', (req, res) => {
  const scope = req.query.scope === 'studio' || req.query.scope === 'client' ? req.query.scope : undefined;
  const client = typeof req.query.client === 'string' ? req.query.client : undefined;
  res.json({ rules: listStudioRules({ scope, client }) });
});

apiRouter.post('/rules', (req, res) => {
  const title = String(req.body?.title || '').trim();
  const body = String(req.body?.body || '').trim();
  if (!title || !body) {
    res.status(400).json({ error: 'Title and rule text are required.' });
    return;
  }
  const scope = req.body?.scope === 'client' ? 'client' : 'studio';
  const client = scope === 'client' ? String(req.body?.client || '').trim() : '';
  if (scope === 'client' && !client) {
    res.status(400).json({ error: 'Client name is required for client-scoped facts.' });
    return;
  }
  const rule = createStudioRule({
    scope,
    client,
    title,
    body,
    review_by: typeof req.body?.review_by === 'string' && req.body.review_by.trim() ? req.body.review_by.trim() : null,
    enabled: req.body?.enabled !== false,
    source_item_id: typeof req.body?.source_item_id === 'string' ? req.body.source_item_id : null,
  });
  try {
    mirrorRelayRulesToSkillsRepo(listStudioRules());
  } catch {
    // Non-fatal
  }
  eventBus.publish({ type: 'project.updated', projectId: 'rules' });
  res.status(201).json({ rule });
});

apiRouter.patch('/rules/:id', (req, res) => {
  const updated = updateStudioRule(String(req.params.id), req.body || {});
  if (!updated) {
    res.status(404).json({ error: 'Rule not found' });
    return;
  }
  try {
    mirrorRelayRulesToSkillsRepo(listStudioRules());
  } catch {
    // Non-fatal
  }
  eventBus.publish({ type: 'project.updated', projectId: 'rules' });
  res.json({ rule: updated });
});

apiRouter.delete('/rules/:id', (req, res) => {
  if (!getStudioRule(String(req.params.id))) {
    res.status(404).json({ error: 'Rule not found' });
    return;
  }
  deleteStudioRule(String(req.params.id));
  try {
    mirrorRelayRulesToSkillsRepo(listStudioRules());
  } catch {
    // Non-fatal
  }
  eventBus.publish({ type: 'project.updated', projectId: 'rules' });
  res.json({ ok: true });
});

// ---------- Project Templates & Recurring Schedules (empty by default, opt-in) ----------

apiRouter.get('/templates', (_req, res) => {
  res.json({ templates: listProjectTemplates() });
});

apiRouter.post('/templates', (req, res) => {
  const name = String(req.body?.name || '').trim();
  if (!name) {
    res.status(400).json({ error: 'Template name is required.' });
    return;
  }
  const tpl = createProjectTemplate({
    name,
    description: String(req.body?.description || ''),
    client: String(req.body?.client || ''),
    direction: String(req.body?.direction || ''),
    risk_tier: (Number(req.body?.risk_tier ?? 1) as 0 | 1 | 2),
    execution_mode: req.body?.execution_mode === 'single' ? 'single' : 'team',
    single_agent_id: typeof req.body?.single_agent_id === 'string' ? req.body.single_agent_id : null,
    stages: Array.isArray(req.body?.stages) ? req.body.stages : [],
    source_project_id: typeof req.body?.source_project_id === 'string' ? req.body.source_project_id : null,
  });
  res.status(201).json({ template: tpl });
});

apiRouter.post('/projects/:id/save-template', (req, res) => {
  try {
    const tpl = createTemplateFromProject(String(req.params.id), {
      name: typeof req.body?.name === 'string' ? req.body.name : undefined,
      description: typeof req.body?.description === 'string' ? req.body.description : undefined,
      client: typeof req.body?.client === 'string' ? req.body.client : undefined,
    });
    res.status(201).json({ template: tpl });
  } catch (err) {
    res.status(400).json({ error: (err as Error).message });
  }
});

apiRouter.patch('/templates/:id', (req, res) => {
  const tpl = updateProjectTemplate(String(req.params.id), req.body || {});
  if (!tpl) {
    res.status(404).json({ error: 'Template not found' });
    return;
  }
  res.json({ template: tpl });
});

apiRouter.delete('/templates/:id', (req, res) => {
  if (!getProjectTemplate(String(req.params.id))) {
    res.status(404).json({ error: 'Template not found' });
    return;
  }
  deleteProjectTemplate(String(req.params.id));
  res.json({ ok: true });
});

apiRouter.post('/templates/:id/launch', async (req, res) => {
  try {
    const project = await createProjectFromTemplate({
      templateId: String(req.params.id),
      title: typeof req.body?.title === 'string' ? req.body.title : undefined,
      client: typeof req.body?.client === 'string' ? req.body.client : undefined,
      direction: typeof req.body?.direction === 'string' ? req.body.direction : undefined,
      links: Array.isArray(req.body?.links) ? req.body.links.map(String) : undefined,
      priority:
        req.body?.priority !== undefined
          ? (Math.max(0, Math.min(2, Number(req.body.priority))) as 0 | 1 | 2)
          : undefined,
      autoStart: Boolean(req.body?.auto_start),
      source: 'web',
    });
    res.status(201).json({ project });
  } catch (err) {
    res.status(400).json({ error: (err as Error).message });
  }
});

apiRouter.get('/schedules', (_req, res) => {
  res.json({ schedules: listProjectSchedules() });
});

apiRouter.post('/schedules', (req, res) => {
  const name = String(req.body?.name || '').trim();
  const template_id = String(req.body?.template_id || '').trim();
  if (!name || !template_id) {
    res.status(400).json({ error: 'Schedule name and template_id are required.' });
    return;
  }
  if (!getProjectTemplate(template_id)) {
    res.status(404).json({ error: 'Template not found' });
    return;
  }
  const schedule = createProjectSchedule({
    name,
    template_id,
    client: String(req.body?.client || ''),
    cadence: req.body?.cadence,
    day_of_week: req.body?.day_of_week !== undefined && req.body?.day_of_week !== null ? Number(req.body.day_of_week) : null,
    day_of_month: req.body?.day_of_month !== undefined && req.body?.day_of_month !== null ? Number(req.body.day_of_month) : null,
    time_hhmm: typeof req.body?.time_hhmm === 'string' ? req.body.time_hhmm : '09:00',
    auto_start: Boolean(req.body?.auto_start),
    enabled: req.body?.enabled !== false,
  });
  res.status(201).json({ schedule });
});

apiRouter.patch('/schedules/:id', (req, res) => {
  const schedule = updateProjectSchedule(String(req.params.id), req.body || {});
  if (!schedule) {
    res.status(404).json({ error: 'Schedule not found' });
    return;
  }
  res.json({ schedule });
});

apiRouter.delete('/schedules/:id', (req, res) => {
  if (!getProjectSchedule(String(req.params.id))) {
    res.status(404).json({ error: 'Schedule not found' });
    return;
  }
  deleteProjectSchedule(String(req.params.id));
  res.json({ ok: true });
});

// ---------- Recurring Agent Routines ----------

apiRouter.get('/routines', (_req, res) => {
  const routines = listRoutines();
  const recentRuns = listRoutineRuns(undefined, 80);
  res.json({ routines, recent_runs: recentRuns });
});

apiRouter.post('/routines', (req, res) => {
  const name = String(req.body?.name || '').trim();
  const agent_id = String(req.body?.agent_id || '').trim().toLowerCase();
  const prompt = String(req.body?.prompt || '').trim();
  const skill_path = typeof req.body?.skill_path === 'string' && req.body.skill_path.trim()
    ? req.body.skill_path.trim()
    : null;
  if (!name || !agent_id || (!prompt && !skill_path)) {
    res.status(400).json({ error: 'name, agent_id, and prompt (or skill_path) are required.' });
    return;
  }
  if (!getAgent(agent_id)) {
    res.status(404).json({ error: `Agent "${agent_id}" not found.` });
    return;
  }
  const slug = String(req.body?.slug || name)
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  if (slug && getRoutineBySlug(slug)) {
    res.status(409).json({ error: `Routine slug "${slug}" already exists.` });
    return;
  }
  const timezone = typeof req.body?.timezone === 'string' && req.body.timezone.trim()
    ? req.body.timezone.trim()
    : 'America/Denver';
  const days_of_week = Array.isArray(req.body?.days_of_week)
    ? req.body.days_of_week.map(Number).filter((n: number) => Number.isInteger(n) && n >= 0 && n <= 6)
    : [1, 2, 3, 4, 5];
  const times_hhmm = Array.isArray(req.body?.times_hhmm)
    ? req.body.times_hhmm.map((t: unknown) => String(t).trim()).filter((t: string) => /^\d{1,2}:\d{2}$/.test(t))
    : ['09:00'];
  const start_date = typeof req.body?.start_date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(req.body.start_date.trim())
    ? req.body.start_date.trim()
    : null;
  const resource_locks = Array.isArray(req.body?.resource_locks)
    ? req.body.resource_locks.map((x: unknown) => String(x).trim().toLowerCase()).filter(Boolean)
    : [];
  const builtin_tools = Array.isArray(req.body?.builtin_tools)
    ? req.body.builtin_tools.map(String)
    : null;
  const allowed_tools = Array.isArray(req.body?.allowed_tools)
    ? req.body.allowed_tools.map(String)
    : null;
  const disallowed_tools = Array.isArray(req.body?.disallowed_tools)
    ? req.body.disallowed_tools.map(String)
    : null;
  const approval_mode = req.body?.approval_mode === 'digest_followup' ? 'digest_followup' : 'none';
  const enabled = Boolean(req.body?.enabled);
  const next_run_at = computeNextRoutineRun(
    { timezone, days_of_week, times_hhmm, start_date },
    new Date()
  );
  const routine = createRoutine({
    slug,
    name,
    agent_id,
    prompt,
    skill_path,
    timezone,
    days_of_week,
    times_hhmm,
    start_date,
    resource_locks,
    builtin_tools,
    allowed_tools,
    disallowed_tools,
    approval_mode,
    allow_side_effect_retry: Boolean(req.body?.allow_side_effect_retry),
    enabled,
    next_run_at,
  });
  res.status(201).json({ routine });
});

apiRouter.patch('/routines/:id', (req, res) => {
  const existing = getRoutine(String(req.params.id));
  if (!existing) {
    res.status(404).json({ error: 'Routine not found' });
    return;
  }
  const body = req.body || {};
  const patch: Parameters<typeof updateRoutine>[1] = {};
  if (typeof body.name === 'string' && body.name.trim()) patch.name = body.name.trim();
  if (typeof body.agent_id === 'string' && body.agent_id.trim()) patch.agent_id = body.agent_id.trim().toLowerCase();
  if (typeof body.prompt === 'string') patch.prompt = body.prompt;
  if (body.skill_path !== undefined) patch.skill_path = body.skill_path ? String(body.skill_path).trim() : null;
  if (typeof body.timezone === 'string' && body.timezone.trim()) patch.timezone = body.timezone.trim();
  if (Array.isArray(body.days_of_week)) {
    patch.days_of_week = body.days_of_week.map(Number).filter((n: number) => Number.isInteger(n) && n >= 0 && n <= 6);
  }
  if (Array.isArray(body.times_hhmm)) {
    patch.times_hhmm = body.times_hhmm.map((t: unknown) => String(t).trim()).filter((t: string) => /^\d{1,2}:\d{2}$/.test(t));
  }
  if (body.start_date !== undefined) {
    patch.start_date = typeof body.start_date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(body.start_date.trim())
      ? body.start_date.trim()
      : null;
  }
  if (Array.isArray(body.resource_locks)) {
    patch.resource_locks = body.resource_locks.map((x: unknown) => String(x).trim().toLowerCase()).filter(Boolean);
  }
  if (body.builtin_tools !== undefined) {
    patch.builtin_tools = Array.isArray(body.builtin_tools) ? body.builtin_tools.map(String) : null;
  }
  if (body.allowed_tools !== undefined) {
    patch.allowed_tools = Array.isArray(body.allowed_tools) ? body.allowed_tools.map(String) : null;
  }
  if (body.disallowed_tools !== undefined) {
    patch.disallowed_tools = Array.isArray(body.disallowed_tools) ? body.disallowed_tools.map(String) : null;
  }
  if (body.approval_mode === 'digest_followup' || body.approval_mode === 'none') {
    patch.approval_mode = body.approval_mode;
  }
  if (typeof body.allow_side_effect_retry === 'boolean') {
    patch.allow_side_effect_retry = body.allow_side_effect_retry;
  }
  if (typeof body.enabled === 'boolean') {
    patch.enabled = body.enabled;
  }

  const scheduleChanged =
    patch.timezone !== undefined ||
    patch.days_of_week !== undefined ||
    patch.times_hhmm !== undefined ||
    patch.start_date !== undefined ||
    (patch.enabled === true && !existing.enabled);

  if (scheduleChanged) {
    patch.next_run_at = computeNextRoutineRun(
      {
        timezone: patch.timezone ?? existing.timezone,
        days_of_week: patch.days_of_week ?? existing.days_of_week,
        times_hhmm: patch.times_hhmm ?? existing.times_hhmm,
        start_date: patch.start_date !== undefined ? patch.start_date : existing.start_date,
      },
      new Date()
    );
  }

  const routine = updateRoutine(existing.id, patch);
  res.json({ routine });
});

apiRouter.delete('/routines/:id', (req, res) => {
  if (!getRoutine(String(req.params.id))) {
    res.status(404).json({ error: 'Routine not found' });
    return;
  }
  deleteRoutine(String(req.params.id));
  res.json({ ok: true });
});

apiRouter.get('/routines/:id/runs', (req, res) => {
  const routine = getRoutine(String(req.params.id));
  if (!routine) {
    res.status(404).json({ error: 'Routine not found' });
    return;
  }
  const limit = Math.max(1, Math.min(200, Number(req.query.limit) || 40));
  res.json({ runs: listRoutineRuns(routine.id, limit) });
});

apiRouter.post('/routines/:id/run', (req, res) => {
  const dryRun = Boolean(req.body?.dry_run);
  const result = launchRoutineRun(String(req.params.id), {
    kind: dryRun ? 'dry_run' : 'manual',
    dryRun,
  });
  if (!result.ok) {
    res.status(result.statusCode || 400).json({ error: result.error });
    return;
  }
  res.status(201).json({ run: result.run });
});

// ---------- Spend, Usage & Retry Analytics + Daily Digest ----------

function readLocalProviderAccounts(): { claude: string | null; codex: string | null; gemini: string | null } {
  const home = os.homedir();
  let claude: string | null = null;
  let codex: string | null = null;
  let gemini: string | null = null;
  try {
    const p = path.join(home, '.claude.json');
    if (fs.existsSync(p)) {
      const d = JSON.parse(fs.readFileSync(p, 'utf8'));
      const email = typeof d?.oauthAccount?.emailAddress === 'string' ? d.oauthAccount.emailAddress.trim() : '';
      if (email) claude = email;
    }
  } catch {}
  try {
    const p = path.join(home, '.codex', 'auth.json');
    if (fs.existsSync(p)) {
      const d = JSON.parse(fs.readFileSync(p, 'utf8'));
      const idTok = typeof d?.tokens?.id_token === 'string' ? d.tokens.id_token : '';
      if (idTok.includes('.')) {
        const payload = JSON.parse(Buffer.from(idTok.split('.')[1], 'base64url').toString('utf8'));
        const email = typeof payload?.email === 'string' ? payload.email.trim() : '';
        if (email) codex = email;
      }
      if (!codex && (d?.auth_mode === 'apikey' || d?.OPENAI_API_KEY)) codex = 'API key';
    }
  } catch {}
  try {
    const p = path.join(home, '.gemini', 'antigravity-cli', 'antigravity-oauth-token');
    if (fs.existsSync(p)) {
      const d = JSON.parse(fs.readFileSync(p, 'utf8'));
      const email = typeof d?.id_token_email === 'string' ? d.id_token_email.trim() : '';
      if (email) gemini = email;
    }
    if (!gemini) {
      const logDirs = [
        path.join(home, '.gemini', 'antigravity-cli', 'log'),
        path.join(home, '.gemini', 'antigravity', 'log'),
      ];
      const candidates: Array<{ file: string; mtimeMs: number }> = [];
      for (const dir of logDirs) {
        if (!fs.existsSync(dir)) continue;
        for (const name of fs.readdirSync(dir)) {
          if (!/^cli-.*\.log$/.test(name)) continue;
          const file = path.join(dir, name);
          try {
            const st = fs.statSync(file);
            if (st.isFile()) candidates.push({ file, mtimeMs: st.mtimeMs });
          } catch {}
        }
      }
      candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
      for (const cand of candidates.slice(0, 6)) {
        try {
          const st = fs.statSync(cand.file);
          const readLen = Math.min(st.size, 262144);
          const fd = fs.openSync(cand.file, 'r');
          const buf = Buffer.alloc(readLen);
          try {
            fs.readSync(fd, buf, 0, readLen, Math.max(0, st.size - readLen));
          } finally {
            fs.closeSync(fd);
          }
          const txt = buf.toString('utf8');
          const matches = [
            ...txt.matchAll(/(?:OAuth: authenticated successfully as |applyAuthResult: email=)([A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,})/g),
          ];
          if (matches.length > 0) {
            gemini = matches[matches.length - 1][1];
            break;
          }
        } catch {}
      }
    }
    if (!gemini) {
      const p2 = path.join(home, '.gemini', 'google_accounts.json');
      if (fs.existsSync(p2)) {
        const d2 = JSON.parse(fs.readFileSync(p2, 'utf8'));
        const active = typeof d2?.active === 'string' ? d2.active.trim() : '';
        if (active) gemini = active;
      }
    }
  } catch {}
  return { claude, codex, gemini };
}

function readLocalDiskHealth(): { freeGb: number | null; totalGb: number | null; freePct: number | null } {
  try {
    const s = fs.statfsSync('/');
    const bsize = Number(s.bsize || 0);
    const totalBytes = Number(s.blocks || 0) * bsize;
    const availBytes = Number(s.bavail || 0) * bsize;
    if (totalBytes > 0) {
      return {
        totalGb: Math.round(totalBytes / 1e9),
        freeGb: Math.round(availBytes / 1e9),
        freePct: Math.round((availBytes / totalBytes) * 100),
      };
    }
  } catch {}
  return { freeGb: null, totalGb: null, freePct: null };
}

apiRouter.get('/analytics/usage', (req, res) => {
  const raw = String(req.query.window || '30d');
  const win = raw === '7d' || raw === 'all' ? raw : '30d';
  const allTel = workerHub.getAllAgentTelemetry();
  const mac_quotas = listAgents().map((a) => {
    const tel = allTel[a.id.toLowerCase()];
    return {
      agent_id: a.id,
      agent_name: a.name,
      machine_name: a.machine_name || a.id,
      connected: Boolean(tel?.connected ?? workerHub.isConnected(a.id)),
      worker_runtime: tel?.workerRuntime ?? null,
      weekly_pct: tel?.planUsage?.weeklyPct ?? null,
      five_hour_pct: tel?.planUsage?.fiveHourPct ?? null,
      resets_at: tel?.planUsage?.resetsAt ?? null,
      status: tel?.planUsage?.status ?? null,
      updated_at: tel?.planUsage?.updatedAt ?? null,
      active_stages: tel?.activeStages ?? workerHub.getActiveStageCountForAgent(a.id),
      max_concurrent_stages: Math.max(1, Number(a.max_concurrent_stages ?? 1) || 1),
      disk_free_gb: tel?.diskHealth?.freeGb ?? null,
      disk_total_gb: tel?.diskHealth?.totalGb ?? null,
      disk_free_pct: tel?.diskHealth?.freePct ?? null,
      ssd_wear_pct: tel?.diskHealth?.wearPct ?? null,
      ssd_tbw: tel?.diskHealth?.tbw ?? null,
      claude_account: tel?.providerAccounts?.claude ?? null,
      codex_account: tel?.providerAccounts?.codex ?? null,
      gemini_account: tel?.providerAccounts?.gemini ?? null,
    };
  });
  const hubDisk = readLocalDiskHealth();
  const hubAccts = readLocalProviderAccounts();
  mac_quotas.push({
    agent_id: 'hub',
    agent_name: 'M2 Pro (Hub)',
    machine_name: 'M2 Pro (Hub)',
    connected: true,
    worker_runtime: 'node',
    weekly_pct: null,
    five_hour_pct: null,
    resets_at: null,
    status: null,
    updated_at: null,
    active_stages: 0,
    max_concurrent_stages: 0,
    disk_free_gb: hubDisk.freeGb,
    disk_total_gb: hubDisk.totalGb,
    disk_free_pct: hubDisk.freePct,
    ssd_wear_pct: null,
    ssd_tbw: null,
    claude_account: hubAccts.claude,
    codex_account: hubAccts.codex,
    gemini_account: hubAccts.gemini,
  });
  res.json({
    analytics: buildUsageAnalytics(win),
    helper_usage: helperHubService.getUsageSummary(),
    mac_quotas,
  });
});

apiRouter.get('/digest', (_req, res) => {
  res.json({ digest: buildStudioDigest() });
});

// ---------- Cross-Project Meta-Review (Suggested Improvements) ----------

apiRouter.get('/meta-proposals', (req, res) => {
  const st = req.query.state;
  const state = st === 'pending' || st === 'approved' || st === 'dismissed' ? st : undefined;
  res.json({ proposals: listMetaProposals(state) });
});

apiRouter.post('/meta-review/run', async (req, res) => {
  try {
    const lookbackDays = req.body?.lookback_days ? Number(req.body.lookback_days) : 14;
    const result = await runStudioMetaReview({ lookbackDays, force: true });
    res.json(result);
  } catch (err) {
    res.status(400).json({ error: (err as Error).message });
  }
});

apiRouter.post('/meta-proposals/:id/approve', (req, res) => {
  const out = approveMetaProposal(String(req.params.id), {
    scope: req.body?.scope === 'client' ? 'client' : req.body?.scope === 'studio' ? 'studio' : undefined,
    client: typeof req.body?.client === 'string' ? req.body.client : undefined,
    title: typeof req.body?.title === 'string' ? req.body.title : undefined,
    body: typeof req.body?.body === 'string' ? req.body.body : undefined,
    review_by:
      req.body?.review_by !== undefined
        ? req.body.review_by
          ? String(req.body.review_by)
          : null
        : undefined,
  });
  if (!out) {
    res.status(404).json({ error: 'Pending proposal not found' });
    return;
  }
  res.json(out);
});

apiRouter.post('/meta-proposals/:id/dismiss', (req, res) => {
  const proposal = dismissMetaProposal(String(req.params.id));
  if (!proposal) {
    res.status(404).json({ error: 'Pending proposal not found' });
    return;
  }
  res.json({ proposal });
});

// ---------- Studio Drive (Custom R2 Synced Folder) ----------

function buildEnrichedDriveStatus() {
  const drive = getStudioDriveStatus();
  const settings = getSettings();
  const activeDir = resolveClientsRoot();
  const studioClientsDir = expandStudioPath(resolveStudioDriveClientsDir(drive.root_dir));
  const usingStudioDrive = path.resolve(activeDir) === path.resolve(studioClientsDir);
  return {
    ...drive,
    active_clients_dir: activeDir,
    using_studio_drive: usingStudioDrive,
    dropbox_backup_dir: settings.dropbox_clients_backup || (!usingStudioDrive ? activeDir : ''),
  };
}

apiRouter.get('/drive/status', (_req, res) => {
  res.json({ drive: buildEnrichedDriveStatus() });
});

apiRouter.post('/drive/switch-root', async (req, res) => {
  const target = req.body?.target === 'dropbox' ? 'dropbox' : 'studio_drive';
  const drive = getStudioDriveStatus();
  const settings = getSettings();
  const currentRoot = resolveClientsRoot();
  const studioClientsDir = expandStudioPath(resolveStudioDriveClientsDir(drive.root_dir));
  const rootHasTeamSubfolders = !/\/Clients$/i.test(drive.root_dir.replace(/\/+$/, ''));

  if (target === 'studio_drive') {
    if (!drive.configured || !drive.enabled) {
      res.status(400).json({ error: 'Connect and enable Studio Drive R2 before switching.' });
      return;
    }
    const alreadyStudio = path.resolve(currentRoot) === path.resolve(studioClientsDir);
    let syncResult = null;
    if (!alreadyStudio && currentRoot) {
      syncResult = await seedStudioDriveFromFolder({
        sourceDir: currentRoot,
        destPrefix: rootHasTeamSubfolders ? 'Clients' : '',
        maxFiles: 2500,
        actor: 'hub-cutover',
      });
      if (syncResult.uploaded > 0) {
        const latest = getStudioDriveStatus();
        workerHub.broadcastDriveChanged(latest.latest_seq, '*');
      }
      updateSettings({
        dropbox_clients_backup: currentRoot,
        client_folder: studioClientsDir,
      });
    } else {
      updateSettings({ client_folder: studioClientsDir });
    }
    const studioRelClients = resolveStudioDriveClientsDir(drive.root_dir);
    for (const ag of listAgents()) {
      updateAgent(ag.id, { shared_repo_dir: studioRelClients });
    }
    workerHub.broadcastDriveConfig(
      drive.enabled,
      drive.root_dir,
      drive.max_auto_sync_mb,
      studioRelClients
    );
    eventBus.publish({ type: 'project.updated', projectId: 'drive' });
    res.json({
      switched_to: 'studio_drive',
      active_clients_dir: studioClientsDir,
      sync_result: syncResult,
      drive: buildEnrichedDriveStatus(),
    });
    return;
  }

  const restoreDir =
    settings.dropbox_clients_backup ||
    path.join(os.homedir(), 'Library', 'CloudStorage', 'Dropbox-Yueh', 'Yueh Team Folder', 'Clients');
  updateSettings({ client_folder: restoreDir });
  workerHub.broadcastDriveConfig(drive.enabled, drive.root_dir, drive.max_auto_sync_mb, null);
  eventBus.publish({ type: 'project.updated', projectId: 'drive' });
  res.json({
    switched_to: 'dropbox',
    active_clients_dir: restoreDir,
    drive: buildEnrichedDriveStatus(),
  });
});

apiRouter.post('/drive/test', async (req, res) => {
  const result = await testSavedOrProvidedR2({
    account_id: typeof req.body?.account_id === 'string' ? req.body.account_id : undefined,
    bucket: typeof req.body?.bucket === 'string' ? req.body.bucket : undefined,
    access_key_id: typeof req.body?.access_key_id === 'string' ? req.body.access_key_id : undefined,
    secret_access_key:
      typeof req.body?.secret_access_key === 'string' ? req.body.secret_access_key : undefined,
    endpoint_url: typeof req.body?.endpoint_url === 'string' ? req.body.endpoint_url : undefined,
  });
  res.status(result.ok ? 200 : 400).json(result);
});

apiRouter.post('/drive/config', async (req, res) => {
  try {
    const saved = saveStudioDriveConfig({
      enabled: req.body?.enabled !== undefined ? Boolean(req.body.enabled) : undefined,
      account_id: typeof req.body?.account_id === 'string' ? req.body.account_id : undefined,
      bucket: typeof req.body?.bucket === 'string' ? req.body.bucket : undefined,
      access_key_id: typeof req.body?.access_key_id === 'string' ? req.body.access_key_id : undefined,
      secret_access_key:
        typeof req.body?.secret_access_key === 'string' ? req.body.secret_access_key : undefined,
      endpoint_url: typeof req.body?.endpoint_url === 'string' ? req.body.endpoint_url : undefined,
      root_dir: typeof req.body?.root_dir === 'string' ? req.body.root_dir : undefined,
      max_auto_sync_mb:
        req.body?.max_auto_sync_mb !== undefined ? Number(req.body.max_auto_sync_mb) : undefined,
    });
    const probe = await testSavedOrProvidedR2();
    workerHub.broadcastDriveConfig(saved.enabled, saved.root_dir, saved.max_auto_sync_mb);
    res.json({ drive: getStudioDriveStatus(), connection: probe });
  } catch (err) {
    res.status(400).json({ error: (err as Error).message });
  }
});

apiRouter.post('/drive/toggle', (req, res) => {
  try {
    const saved = saveStudioDriveConfig({ enabled: Boolean(req.body?.enabled) });
    workerHub.broadcastDriveConfig(saved.enabled, saved.root_dir, saved.max_auto_sync_mb);
    res.json({ drive: getStudioDriveStatus() });
  } catch (err) {
    res.status(400).json({ error: (err as Error).message });
  }
});

apiRouter.get('/drive/files', (req, res) => {
  const prefix = typeof req.query.prefix === 'string' ? req.query.prefix : undefined;
  const includeDeleted = req.query.include_deleted === '1' || req.query.include_deleted === 'true';
  const limit = req.query.limit ? Number(req.query.limit) : 300;
  res.json({ files: listStudioDriveFiles({ prefix, includeDeleted, limit }) });
});

apiRouter.post('/drive/files/share-link', (req, res) => {
  const out = createPresignedShareLink({
    relPath: String(req.body?.rel_path || ''),
    expiresHours: req.body?.expires_hours ? Number(req.body.expires_hours) : 168,
    download: Boolean(req.body?.download),
  });
  if (!out.ok) {
    res.status(404).json(out);
    return;
  }
  res.json(out);
});

apiRouter.post('/drive/files/restore', (req, res) => {
  const out = restoreDriveFile(String(req.body?.rel_path || ''), 'luke');
  if (!out.ok) {
    res.status(400).json(out);
    return;
  }
  workerHub.broadcastDriveChanged(out.seq, out.file.rel_path);
  res.json(out);
});

apiRouter.post('/drive/seed-from-dropbox', async (req, res) => {
  const drive = getStudioDriveStatus();
  const rootHasTeamSubfolders = !/\/Clients$/i.test(drive.root_dir.replace(/\/+$/, ''));
  const defaultTeamRoot = path.join(os.homedir(), 'Library', 'CloudStorage', 'Dropbox-Yueh', 'Yueh Team Folder');
  const sourceDir =
    typeof req.body?.source_dir === 'string' && req.body.source_dir.trim()
      ? req.body.source_dir.trim()
      : rootHasTeamSubfolders
        ? defaultTeamRoot
        : resolveClientsRoot();
  if (!sourceDir) {
    res.status(400).json({ error: 'No Dropbox folder configured in Settings.' });
    return;
  }
  const result = await seedStudioDriveFromFolder({
    sourceDir,
    prefix: typeof req.body?.prefix === 'string' ? req.body.prefix : undefined,
    destPrefix: typeof req.body?.dest_prefix === 'string' ? req.body.dest_prefix : undefined,
    maxFiles: req.body?.max_files ? Number(req.body.max_files) : 3000,
    actor: 'hub-seed',
  });
  if (result.uploaded > 0) {
    const st = getStudioDriveStatus();
    workerHub.broadcastDriveChanged(st.latest_seq, '*');
  }
  res.json({ result, drive: buildEnrichedDriveStatus() });
});

// ---------- Private One-Way Per-Mac & Hub DB Backups (/api/backups/*) ----------

apiRouter.get('/backups/status', (_req, res) => {
  res.json({ backups: getStudioBackupsStatus() });
});

apiRouter.post('/backups/run-hub', async (_req, res) => {
  const out = await runHubDatabaseBackup();
  if (!out.ok) {
    res.status(400).json(out);
    return;
  }
  res.json({ ...out, backups: getStudioBackupsStatus() });
});

apiRouter.post('/backups/trigger-agents', (_req, res) => {
  workerHub.broadcastBackupNow();
  res.json({ ok: true, triggered: true });
});

apiRouter.post('/backups/restore-manifest', (req, res) => {
  const out = createAgentRestoreManifest(String(req.body?.agent_id || ''));
  if (!out.ok) {
    res.status(400).json(out);
    return;
  }
  res.json(out);
});

apiRouter.get('/backups/hub-download', (_req, res) => {
  const out = getLatestHubBackupDownloadUrl();
  if (!out.ok) {
    res.status(404).json(out);
    return;
  }
  res.json(out);
});

// ---------- Cloud Relay Gateway (/api/gateway/*) ----------

apiRouter.get('/gateway/status', async (_req, res) => {
  const local = getCloudGatewayLocalStatus();
  if (!local.configured) {
    res.json({ gateway: local, agencies: [], requests: [] });
    return;
  }
  const [agRes, reqRes] = await Promise.all([listGatewayAgencies(), listGatewayRequests(50)]);
  res.json({
    gateway: local,
    agencies: agRes.ok ? agRes.agencies : [],
    requests: reqRes.ok ? reqRes.requests : [],
    remote_error: agRes.error || reqRes.error || null,
  });
});

apiRouter.post('/gateway/config', async (req, res) => {
  try {
    const saved = saveCloudGatewayConfig({
      enabled: req.body?.enabled !== undefined ? Boolean(req.body.enabled) : undefined,
      gateway_url: typeof req.body?.gateway_url === 'string' ? req.body.gateway_url : undefined,
      hub_secret: typeof req.body?.hub_secret === 'string' ? req.body.hub_secret : undefined,
      poll_interval_ms:
        req.body?.poll_interval_ms !== undefined ? Number(req.body.poll_interval_ms) : undefined,
    });
    const probe = await testCloudGatewayHealth();
    res.json({
      gateway: { ...getCloudGatewayLocalStatus(), enabled: saved.enabled, gateway_url: saved.gateway_url },
      connection: probe,
    });
  } catch (err) {
    res.status(400).json({ error: (err as Error).message });
  }
});

apiRouter.post('/gateway/agencies', async (req, res) => {
  const id = String(req.body?.id || '').trim().toLowerCase();
  const name = String(req.body?.name || id).trim();
  if (!id) {
    res.status(400).json({ error: 'Agency id is required (e.g. amply, apollo, native).' });
    return;
  }
  const out = await upsertGatewayAgency({
    id,
    name,
    webhook_url: req.body?.webhook_url !== undefined ? req.body.webhook_url : undefined,
    rotate_key: Boolean(req.body?.rotate_key),
    rotate_webhook_secret: Boolean(req.body?.rotate_webhook_secret),
    active: req.body?.active !== undefined ? Boolean(req.body.active) : undefined,
  });
  if (!out.ok) {
    res.status(400).json(out);
    return;
  }
  res.json(out);
});

apiRouter.post('/gateway/poll', async (_req, res) => {
  const result = await syncCloudGatewayNow();
  res.json(result);
});
