import { Router, type Request, type Response, type NextFunction } from 'express';
import { getProjectWithStages, listAgents, listProjects, verifyApiKey } from '../db/index.js';
import { intakeProject } from '../services/orchestrator.js';

export const integrationsRouter = Router();

function extractToken(req: Request): string {
  const auth = req.headers.authorization || '';
  if (auth.toLowerCase().startsWith('bearer ')) return auth.slice(7).trim();
  const headerKey = req.headers['x-api-key'] || req.headers['x-relay-key'];
  if (typeof headerKey === 'string') return headerKey.trim();
  if (typeof req.query.key === 'string') return req.query.key.trim();
  return '';
}

function requireIntegrationAuth(req: Request, res: Response, next: NextFunction): void {
  const token = extractToken(req);
  const key = verifyApiKey(token, ['linear', 'hubspot', 'notion', 'zapier', 'generic', 'yueh']);
  if (!key) {
    res.status(401).json({
      error: 'Unauthorized. Pass Authorization: Bearer <api_key> or X-API-Key header.',
    });
    return;
  }
  next();
}

// Universal REST API: Create project from any external CRM / task tool
integrationsRouter.post('/v1/projects', requireIntegrationAuth, async (req, res) => {
  const title = String(req.body?.title || req.body?.name || '').trim();
  if (!title) {
    res.status(400).json({ error: 'Missing required field: title' });
    return;
  }
  const headerIdem = req.headers['idempotency-key'];
  const idempotency_key =
    (typeof headerIdem === 'string' && headerIdem.trim()) ||
    (typeof req.body?.idempotency_key === 'string' && req.body.idempotency_key.trim()) ||
    null;

  const { project, deduplicated } = await intakeProject({
    title,
    direction: String(req.body?.direction || req.body?.description || '').trim(),
    client: String(req.body?.client || req.body?.company || '').trim(),
    source: 'api',
    source_ref: req.body?.external_ref ? String(req.body.external_ref) : null,
    links: Array.isArray(req.body?.links) ? req.body.links.map(String) : [],
    assignees: Array.isArray(req.body?.assignees) ? req.body.assignees.map(String) : undefined,
    callback_url: typeof req.body?.callback_url === 'string' ? req.body.callback_url : null,
    idempotency_key,
  });

  res.status(deduplicated ? 200 : 201).json({
    id: project.id,
    external_id: project.external_id,
    deduplicated,
    state: project.state,
    status_url: `/integrations/v1/projects/${project.id}`,
    brief: project.brief,
    stages: project.stages,
  });
});

integrationsRouter.get('/v1/projects', requireIntegrationAuth, (_req, res) => {
  res.json({ projects: listProjects() });
});

integrationsRouter.get('/v1/projects/:id', requireIntegrationAuth, (req, res) => {
  const proj = getProjectWithStages(String(req.params.id));
  if (!proj) {
    res.status(404).json({ error: 'Project not found' });
    return;
  }
  res.json({ project: proj });
});

// Adapter 1: Linear Webhook (Issue create/update)
integrationsRouter.post('/webhooks/linear', requireIntegrationAuth, async (req, res) => {
  const payload = req.body || {};
  const data = payload.data || payload;
  const title = String(data.title || payload.title || '').trim();
  if (!title) {
    res.status(400).json({ error: 'Linear payload missing data.title' });
    return;
  }
  const identifier = data.identifier ? `[${data.identifier}] ` : '';
  const url = data.url || payload.url;
  const labels: string[] = Array.isArray(data.labels)
    ? data.labels.map((l: Record<string, unknown>) => String(l.name || l).toLowerCase())
    : [];
  const assignees = inferAssigneesFromTags(labels);

  const { project, deduplicated } = await intakeProject({
    title: `${identifier}${title}`,
    direction: String(data.description || 'Imported from Linear issue.').trim(),
    client: String(data.team?.name || data.project?.name || 'Linear'),
    source: 'linear',
    source_ref: data.id ? String(data.id) : null,
    links: url ? [String(url)] : [],
    assignees,
    idempotency_key: data.id ? `linear:${data.id}` : null,
  });

  res.status(deduplicated ? 200 : 201).json({
    adapter: 'linear',
    deduplicated,
    project_id: project.id,
    external_id: project.external_id,
    state: project.state,
  });
});

// Adapter 2: HubSpot Deal / Ticket Webhook
integrationsRouter.post('/webhooks/hubspot', requireIntegrationAuth, async (req, res) => {
  const body = Array.isArray(req.body) ? req.body[0] || {} : req.body || {};
  const props = body.properties || body;
  const title = String(
    props.dealname || props.subject || props.title || `HubSpot Deal #${body.objectId || 'New'}`
  ).trim();
  const client = String(props.company || props.client || props.account_name || 'HubSpot Client');
  const direction = String(
    props.description ||
      props.notes ||
      `Kick off delivery project for ${client} from HubSpot (${props.dealstage || 'Closed Won'}).`
  ).trim();

  const { project, deduplicated } = await intakeProject({
    title,
    direction,
    client,
    source: 'hubspot',
    source_ref: body.objectId ? String(body.objectId) : null,
    links: props.deal_url ? [String(props.deal_url)] : [],
    assignees: Array.isArray(body.assignees) ? body.assignees.map(String) : undefined,
    idempotency_key: body.eventId
      ? `hubspot:${body.eventId}`
      : body.objectId
        ? `hubspot:${body.objectId}`
        : null,
  });

  res.status(deduplicated ? 200 : 201).json({
    adapter: 'hubspot',
    deduplicated,
    project_id: project.id,
    external_id: project.external_id,
    state: project.state,
  });
});

// Adapter 3: Notion Database Automation Webhook
integrationsRouter.post('/webhooks/notion', requireIntegrationAuth, async (req, res) => {
  const body = req.body || {};
  const page = body.data || body;
  const props = page.properties || {};

  const title =
    extractNotionText(props.Name) ||
    extractNotionText(props.Title) ||
    String(body.title || '').trim();
  if (!title) {
    res.status(400).json({ error: 'Notion payload missing Name/Title property' });
    return;
  }

  const client = extractNotionText(props.Client) || String(body.client || 'Notion');
  const direction =
    extractNotionText(props.Direction) ||
    extractNotionText(props.Notes) ||
    String(body.direction || 'Imported from Notion database.');

  const { project, deduplicated } = await intakeProject({
    title,
    direction,
    client,
    source: 'notion',
    source_ref: page.id ? String(page.id) : null,
    links: page.url ? [String(page.url)] : [],
    assignees: Array.isArray(body.assignees) ? body.assignees.map(String) : undefined,
    idempotency_key: page.id ? `notion:${page.id}` : null,
  });

  res.status(deduplicated ? 200 : 201).json({
    adapter: 'notion',
    deduplicated,
    project_id: project.id,
    external_id: project.external_id,
    state: project.state,
  });
});

// Adapter 4: Zapier / Make / n8n / Generic Flexible JSON Webhook
integrationsRouter.post('/webhooks/:adapter', requireIntegrationAuth, async (req, res) => {
  const adapter = String(req.params.adapter).toLowerCase();
  const body = req.body || {};
  const title = String(body.title || body.project_name || body.name || body.subject || '').trim();
  if (!title) {
    res.status(400).json({ error: 'Payload missing title (or name/project_name/subject)' });
    return;
  }

  const assigneesRaw = body.assignees || body.agents || body.team;
  let assignees: string[] | undefined;
  if (Array.isArray(assigneesRaw)) assignees = assigneesRaw.map(String);
  else if (typeof assigneesRaw === 'string' && assigneesRaw.trim()) {
    assignees = assigneesRaw.split(/[,\s]+/).filter(Boolean);
  }

  const { project, deduplicated } = await intakeProject({
    title,
    direction: String(body.direction || body.description || body.brief || body.notes || '').trim(),
    client: String(body.client || body.customer || body.account || '').trim(),
    source: adapter === 'zapier' || adapter === 'make' ? 'zapier' : 'api',
    source_ref: body.id ? String(body.id) : null,
    links: Array.isArray(body.links)
      ? body.links.map(String)
      : body.url
        ? [String(body.url)]
        : [],
    assignees,
    callback_url: typeof body.callback_url === 'string' ? body.callback_url : null,
    idempotency_key: body.idempotency_key ? String(body.idempotency_key) : null,
  });

  res.status(deduplicated ? 200 : 201).json({
    adapter,
    deduplicated,
    project_id: project.id,
    external_id: project.external_id,
    state: project.state,
    status_url: `/integrations/v1/projects/${project.id}`,
  });
});

function inferAssigneesFromTags(tags: string[]): string[] {
  const agents = listAgents();
  const out = new Set<string>();
  for (const t of tags) {
    const low = t.toLowerCase();
    for (const a of agents) {
      const hay = `${a.id} ${a.name} ${a.title} ${a.specialty}`.toLowerCase();
      if (hay.includes(low) || low.includes(a.id) || low.includes(a.name.toLowerCase())) {
        out.add(a.id);
      }
    }
  }
  return out.size > 0 ? Array.from(out) : agents.map((a) => a.id);
}

function extractNotionText(prop: Record<string, unknown> | undefined): string {
  if (!prop || typeof prop !== 'object') return '';
  if (Array.isArray(prop.title)) {
    return prop.title.map((t: Record<string, unknown>) => String(t.plain_text || '')).join('');
  }
  if (Array.isArray(prop.rich_text)) {
    return prop.rich_text.map((t: Record<string, unknown>) => String(t.plain_text || '')).join('');
  }
  if (prop.select && typeof prop.select === 'object') {
    return String((prop.select as Record<string, unknown>).name || '');
  }
  return '';
}
