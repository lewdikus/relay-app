import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {
  createProjectRecord,
  findProjectByFolderPath,
  getSettings,
  logActivity,
  nowIso,
  replaceProjectStages,
  UPLOADS_DIR,
  updateProject,
  updateStage,
} from '../db/index.js';
import { eventBus } from './event-bus.js';
import type {
  HandoffNoteSummary,
  ProjectAttachment,
  ProjectWithStages,
  StatusDocSnapshot,
} from '../../shared/types.js';

export interface DiscoveredInitiative {
  client: string;
  name: string;
  kind: 'project' | 'ongoing';
  relativePath: string;
  absolutePath: string;
  hasClientBrief: boolean;
  status: StatusDocSnapshot | null;
  handoffNotes: HandoffNoteSummary[];
}

export interface ClientsScanResult {
  root: string;
  exists: boolean;
  clients: string[];
  initiatives: DiscoveredInitiative[];
}

export function resolveClientsRoot(): string {
  const settings = getSettings();
  const raw = settings.client_folder || '~/clients';
  return raw.startsWith('~/') ? path.join(os.homedir(), raw.slice(2)) : path.resolve(raw);
}

function listNonTemplateDirs(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  try {
    return fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((d) => d.isDirectory() && !d.name.startsWith('_') && !d.name.startsWith('.'))
      .map((d) => d.name)
      .sort();
  } catch {
    return [];
  }
}

export function parseStatusMarkdown(
  markdown: string,
  kind: 'project' | 'ongoing',
  fallbackTitle: string
): StatusDocSnapshot {
  const lines = markdown.split(/\r?\n/);
  const heading = lines.find((l) => l.startsWith('# '))?.replace(/^#\s+/, '').trim() || fallbackTitle;

  const fields = new Map<string, string>();
  const sections = new Map<string, string[]>();
  let currentSection: string | null = null;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    const secMatch = line.match(/^##\s+(.+)$/);
    if (secMatch) {
      currentSection = secMatch[1].trim().toLowerCase();
      if (!sections.has(currentSection)) sections.set(currentSection, []);
      continue;
    }

    if (currentSection) {
      if (line) sections.get(currentSection)!.push(line);
      continue;
    }

    // Match bold key-value fields: **Owner:** Cami
    const fieldMatch = line.match(/^\*\*([^:*]+):\*\*\s*(.*)$/);
    if (fieldMatch) {
      const k = fieldMatch[1].trim().toLowerCase();
      const v = fieldMatch[2].trim();
      fields.set(k, v);
    }
  }

  const getSectionBullets = (name: string): string[] => {
    const arr = sections.get(name.toLowerCase()) || [];
    return arr
      .map((l) => l.replace(/^[-*]\s+/, '').trim())
      .filter(Boolean);
  };

  return {
    kind,
    title: heading,
    owner: fields.get('owner') || '',
    deliverable_or_outcome: fields.get('deliverable') || fields.get('outcome') || '',
    done_when_or_cadence: fields.get('done when') || fields.get('cadence or trigger') || '',
    target: fields.get('target') || '',
    current_status:
      fields.get('current status') || fields.get('current cycle and status') || '',
    next_action: fields.get('next action') || '',
    latest_verified_result: fields.get('latest verified result') || '',
    blocker_or_decision: fields.get('blocker or decision') || '',
    current_handoffs: getSectionBullets('current handoff'),
    operating_notes: getSectionBullets('operating notes'),
    closeout: (sections.get('closeout') || []).join(' ').trim(),
    synced_at: nowIso(),
  };
}

function scanContextHandoffNotes(initiativeDir: string, relativeInitiative: string): HandoffNoteSummary[] {
  const ctxDir = path.join(initiativeDir, 'Context');
  if (!fs.existsSync(ctxDir)) return [];
  const notes: HandoffNoteSummary[] = [];

  try {
    const entries = fs.readdirSync(ctxDir, { withFileTypes: true });
    for (const ent of entries) {
      if (!ent.isFile() || !ent.name.endsWith('.md')) continue;
      if (ent.name.startsWith('_') || ent.name.startsWith('.')) continue;

      const dateMatch = ent.name.match(/^(\d{4}-\d{2}-\d{2})[-_\s]+(.+)\.md$/i);
      if (!dateMatch) continue;

      const date = dateMatch[1];
      const rest = dateMatch[2];
      const parts = rest.split(/[-_\s]+/);
      const possibleAuthor = ['adam', 'bob', 'cami', 'zach', 'luke'].includes(parts[0].toLowerCase())
        ? parts[0]
        : 'Team';
      const titleWords =
        possibleAuthor !== 'Team' ? parts.slice(1).join(' ') : rest.replace(/[-_]+/g, ' ');
      const fullPath = path.join(ctxDir, ent.name);
      let excerpt = '';
      try {
        const content = fs.readFileSync(fullPath, 'utf8');
        excerpt = content
          .split(/\r?\n/)
          .map((l) => l.trim())
          .filter((l) => l && !l.startsWith('#'))
          .slice(0, 3)
          .join(' ')
          .slice(0, 260);
      } catch {
        // ignore unreadable file
      }

      notes.push({
        filename: ent.name,
        date,
        author: possibleAuthor.charAt(0).toUpperCase() + possibleAuthor.slice(1).toLowerCase(),
        title: titleWords
          ? titleWords.charAt(0).toUpperCase() + titleWords.slice(1)
          : ent.name.replace(/\.md$/i, ''),
        path: `${relativeInitiative}/Context/${ent.name}`,
        excerpt,
      });
    }
  } catch {
    return [];
  }

  return notes.sort((a, b) => b.date.localeCompare(a.date));
}

export function extractClientFolderFromProjectPath(
  folderPath: string | null | undefined,
  fallbackClient?: string | null
): string {
  const norm = String(folderPath || '')
    .replace(/^clients\//i, '')
    .replace(/^\/+|\/+$/g, '');
  if (norm) {
    const idx = norm.search(/\/(Projects|Ongoing)(\/|$)/i);
    if (idx > 0) return norm.slice(0, idx);
  }
  return (fallbackClient || '').trim() || 'Internal';
}

function isDirectClientDir(dirPath: string): boolean {
  return (
    fs.existsSync(path.join(dirPath, 'Projects')) ||
    fs.existsSync(path.join(dirPath, 'Ongoing')) ||
    fs.existsSync(path.join(dirPath, 'Context'))
  );
}

function scanClientInitiatives(
  clientName: string,
  clientDir: string,
  relClientPrefix: string,
  initiatives: DiscoveredInitiative[]
): void {
  const hasClientBrief = fs.existsSync(path.join(clientDir, 'Context', 'Client-Brief.md'));

  for (const [subFolder, kind] of [
    ['Projects', 'project'],
    ['Ongoing', 'ongoing'],
  ] as const) {
    const parent = path.join(clientDir, subFolder);
    for (const name of listNonTemplateDirs(parent)) {
      const abs = path.join(parent, name);
      const rel = `${relClientPrefix}/${subFolder}/${name}`;
      const statusFile = path.join(abs, 'STATUS.md');
      let status: StatusDocSnapshot | null = null;
      if (fs.existsSync(statusFile)) {
        try {
          status = parseStatusMarkdown(fs.readFileSync(statusFile, 'utf8'), kind, name);
        } catch {
          status = null;
        }
      }
      const handoffNotes = scanContextHandoffNotes(abs, rel);
      initiatives.push({
        client: clientName,
        name,
        kind,
        relativePath: rel,
        absolutePath: abs,
        hasClientBrief,
        status,
        handoffNotes,
      });
    }
  }
}

export function scanClientsFolder(): ClientsScanResult {
  const root = resolveClientsRoot();
  if (!fs.existsSync(root)) {
    return { root, exists: false, clients: [], initiatives: [] };
  }

  const topDirs = listNonTemplateDirs(root);
  const clients: string[] = [];
  const initiatives: DiscoveredInitiative[] = [];

  for (const dirName of topDirs) {
    const dirPath = path.join(root, dirName);
    if (isDirectClientDir(dirPath)) {
      clients.push(dirName);
      scanClientInitiatives(dirName, dirPath, dirName, initiatives);
      continue;
    }

    // Check for OS / parent container folders (e.g. "Amply OS", "Apollo OS", "Native OS")
    // that group external-system clients one level below Clients/.
    const childDirs = listNonTemplateDirs(dirPath);
    const nestedClients = childDirs.filter((child) => isDirectClientDir(path.join(dirPath, child)));
    const looksLikeOsContainer = nestedClients.length > 0 || /\bOS$/i.test(dirName.trim());

    if (looksLikeOsContainer) {
      for (const childName of nestedClients) {
        scanClientInitiatives(
          childName,
          path.join(dirPath, childName),
          `${dirName}/${childName}`,
          initiatives
        );
      }
      continue;
    }

    clients.push(dirName);
  }

  return { root, exists: true, clients, initiatives };
}

function normalizeOwnerId(raw: string): string {
  const lower = raw.toLowerCase();
  if (lower.includes('cami')) return 'cami';
  if (lower.includes('adam')) return 'adam';
  if (lower.includes('bob')) return 'bob';
  if (lower.includes('zach')) return 'zach';
  return 'cami';
}

function requiresHumanApproval(text: string): boolean {
  return /\b(publish|post|send|launch|spend|budget|ad\s+spend|client[- ]facing|email|outreach|delete|billing|access|release|sign[- ]?off)\b/i.test(
    text
  );
}

export function syncClientsToRelay(): {
  root: string;
  exists: boolean;
  clients: string[];
  created: number;
  updated: number;
  projects: ProjectWithStages[];
} {
  const scan = scanClientsFolder();
  let created = 0;
  let updated = 0;
  const touched: ProjectWithStages[] = [];

  for (const init of scan.initiatives) {
    const st = init.status;
    const ownerId = normalizeOwnerId(st?.owner || 'cami');
    const title = st?.title || init.name;
    const summary = st?.deliverable_or_outcome || `${init.client} — ${init.name}`;
    const isCompleted =
      init.kind === 'project' &&
      Boolean(
        st &&
          (/^none\b/i.test(st.next_action.trim()) ||
            /delivered|completed|closed/i.test(st.current_status))
      );

    const existing = findProjectByFolderPath(init.relativePath);
    const brief = {
      summary,
      goals: st?.current_status ? [st.current_status] : [],
      requirements: [
        ...(st?.deliverable_or_outcome ? [st.deliverable_or_outcome] : []),
        ...(st?.operating_notes || []),
      ],
      success_criteria: [
        ...(st?.done_when_or_cadence ? [st.done_when_or_cadence] : []),
        ...(st?.target ? [`Target: ${st.target}`] : []),
      ],
      deliverables: [],
      out_of_scope: [],
      notes: st?.blocker_or_decision || '',
    };

    if (existing) {
      updateProject(existing.id, {
        title,
        client: init.client,
        initiative_type: init.kind,
        initiative_owner: ownerId,
        status_snapshot: st,
        handoff_notes: init.handoffNotes,
        brief: existing.brief ? { ...existing.brief, summary: existing.brief.summary || summary } : brief,
        state: isCompleted ? 'completed' : existing.state === 'intake' ? 'in_progress' : existing.state,
      });
      updated++;
      eventBus.publish({ type: 'project.updated', projectId: existing.id });
      const refreshed = findProjectByFolderPath(init.relativePath);
      if (refreshed) touched.push(refreshed);
      continue;
    }

    const assignees = new Set<string>([ownerId]);
    const stagesToCreate: Array<{
      title: string;
      description: string;
      owner: string;
      deliverables: string[];
      requires_approval: boolean;
      write_scope: string;
    }> = [];

    // Parse explicit agent handoffs from ## Current handoff (e.g., "Adam: set up the editing template...")
    for (const line of st?.current_handoffs || []) {
      const m = line.match(/^(Adam|Bob|Cami|Zach)\s*:\s*(.+)$/i);
      if (m) {
        const ag = normalizeOwnerId(m[1]);
        const body = m[2].trim();
        assignees.add(ag);
        stagesToCreate.push({
          title: body.length > 64 ? body.slice(0, 61) + '…' : body,
          description: body,
          owner: ag,
          deliverables: ['Handoff note in Context/'],
          requires_approval: requiresHumanApproval(body),
          write_scope: `${init.relativePath}/`,
        });
      }
    }

    if (st?.next_action && !/^none\b/i.test(st.next_action.trim())) {
      stagesToCreate.push({
        title: st.next_action.length > 64 ? st.next_action.slice(0, 61) + '…' : st.next_action,
        description: `${st.next_action}${st.current_status ? `\n\nCurrent status: ${st.current_status}` : ''}`,
        owner: ownerId,
        deliverables: ['Updated STATUS.md', 'Output deliverables'],
        requires_approval: requiresHumanApproval(st.next_action),
        write_scope: `${init.relativePath}/`,
      });
    }

    if (stagesToCreate.length === 0) {
      stagesToCreate.push({
        title: isCompleted ? 'Delivered work' : 'Next cycle deliverables',
        description: st?.closeout || st?.current_status || summary,
        owner: ownerId,
        deliverables: ['Output deliverables'],
        requires_approval: false,
        write_scope: `${init.relativePath}/`,
      });
    }

    const proj = createProjectRecord({
      title,
      direction: summary,
      client: init.client,
      initiative_type: init.kind,
      folder_path: init.relativePath,
      initiative_owner: ownerId,
      status_snapshot: st,
      handoff_notes: init.handoffNotes,
      source: 'clients',
      assignees: Array.from(assignees),
      execution_mode: assignees.size === 1 ? 'single' : 'team',
      single_agent_id: assignees.size === 1 ? ownerId : null,
      risk_tier: 1,
    });

    updateProject(proj.id, {
      brief,
      state: isCompleted ? 'completed' : 'in_progress',
    });

    const createdStages = replaceProjectStages(proj.id, stagesToCreate);
    if (isCompleted) {
      for (const s of createdStages) {
        updateStage(s.id, { state: 'completed', completed_at: nowIso() });
      }
    }

    logActivity(
      ownerId,
      'clients.synced',
      `Synced ${init.kind} from ${init.relativePath}.`,
      proj.id
    );
    eventBus.publish({ type: 'project.updated', projectId: proj.id });
    created++;

    const refreshed = findProjectByFolderPath(init.relativePath);
    if (refreshed) touched.push(refreshed);
  }

  return {
    root: scan.root,
    exists: scan.exists,
    clients: scan.clients,
    created,
    updated,
    projects: touched,
  };
}

function sanitizeFolderSegment(raw: string): string {
  return String(raw || '')
    .replace(/[\/\\:*?"<>|]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^\.+/, '');
}

function slugSegment(raw: string): string {
  return (
    String(raw || '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '')
      .slice(0, 64) || 'project'
  );
}

/**
 * Ensures a client folder exists in the shared Clients directory (optionally nested under
 * an OS parent folder such as `Amply OS` or `Apollo OS`, duplicating `_Client-Template`
 * when a brand-new client name is entered), creates the project's folder under `Projects/<slug>`
 * from `_Project-Template`, and copies any uploaded project attachments into its `Context/` folder.
 */
export function ensureClientAndProjectWorkspace(params: {
  client: string;
  parentFolder?: string | null;
  projectTitle: string;
  projectId: string;
  initiativeType?: 'project' | 'ongoing';
  attachments?: ProjectAttachment[];
  direction?: string;
}): {
  clientName: string;
  createdClientFolder: boolean;
  folderPath: string | null;
  copiedAttachments: string[];
  stagedLocalReferences: string[];
} {
  const cleanClient = sanitizeFolderSegment(params.client);
  const root = resolveClientsRoot();
  if (!cleanClient || !fs.existsSync(root)) {
    return {
      clientName: params.client,
      createdClientFolder: false,
      folderPath: null,
      copiedAttachments: [],
      stagedLocalReferences: [],
    };
  }

  // Optional parent container folder (e.g. "Amply OS", "Apollo OS") for external OS clients
  const cleanParent = sanitizeFolderSegment(params.parentFolder || '');
  let clientBaseDir = root;
  let folderPrefix = '';
  if (cleanParent) {
    const existingTop = listNonTemplateDirs(root);
    const matchedParent = existingTop.find((d) => d.toLowerCase() === cleanParent.toLowerCase());
    const parentName = matchedParent || cleanParent;
    clientBaseDir = path.join(root, parentName);
    try {
      fs.mkdirSync(clientBaseDir, { recursive: true });
    } catch (err) {
      console.warn(`[clients-sync] Failed to create parent folder Clients/${parentName}:`, err);
      return {
        clientName: cleanClient,
        createdClientFolder: false,
        folderPath: null,
        copiedAttachments: [],
        stagedLocalReferences: [],
      };
    }
    folderPrefix = `${parentName}/`;
  }

  // Match existing client folder case-insensitively before creating a new one
  const existingClients = listNonTemplateDirs(clientBaseDir);
  const matched = existingClients.find((c) => c.toLowerCase() === cleanClient.toLowerCase());
  const clientName = matched || cleanClient;
  const clientDir = path.join(clientBaseDir, clientName);
  let createdClientFolder = false;

  if (!matched && !fs.existsSync(clientDir)) {
    const templateDir = path.join(root, '_Client-Template');
    try {
      if (fs.existsSync(templateDir)) {
        fs.cpSync(templateDir, clientDir, { recursive: true });
      } else {
        fs.mkdirSync(path.join(clientDir, 'Context'), { recursive: true });
        fs.mkdirSync(path.join(clientDir, 'Memory'), { recursive: true });
        fs.mkdirSync(path.join(clientDir, 'Projects'), { recursive: true });
        fs.mkdirSync(path.join(clientDir, 'Ongoing'), { recursive: true });
      }
      // Stamp the new client's name and date into the copied Client-Brief.md (never touching _Client-Template)
      const briefPath = path.join(clientDir, 'Context', 'Client-Brief.md');
      if (fs.existsSync(briefPath)) {
        const today = new Date().toISOString().slice(0, 10);
        const orig = fs.readFileSync(briefPath, 'utf8');
        const stamped = orig
          .replace(/^#\s*\[Client or business name\]/m, `# ${clientName}`)
          .replace(/Last confirmed \[date\] by \[person\]/i, `Last confirmed ${today} by Luke`);
        fs.writeFileSync(briefPath, stamped, 'utf8');
      }
      createdClientFolder = true;
      logActivity(
        'orchestrator',
        'client.created',
        `Created client folder Clients/${folderPrefix}${clientName} from _Client-Template.`,
        params.projectId
      );
    } catch (err) {
      console.warn(`[clients-sync] Failed to scaffold Clients/${folderPrefix}${clientName}:`, err);
      return {
        clientName,
        createdClientFolder: false,
        folderPath: null,
        copiedAttachments: [],
        stagedLocalReferences: [],
      };
    }
  }

  // Scaffold initiative folder under Projects/<slug> or Ongoing/<slug> from the matching template
  const isOngoing = params.initiativeType === 'ongoing';
  const bucket = isOngoing ? 'Ongoing' : 'Projects';
  const templateName = isOngoing ? '_Ongoing-Template' : '_Project-Template';
  const projSlug = slugSegment(params.projectTitle);
  const bucketDir = path.join(clientDir, bucket);
  const projectDir = path.join(bucketDir, projSlug);
  const folderPath = `${folderPrefix}${clientName}/${bucket}/${projSlug}`;

  try {
    if (!fs.existsSync(projectDir)) {
      const initTemplate = fs.existsSync(path.join(bucketDir, templateName))
        ? path.join(bucketDir, templateName)
        : path.join(root, '_Client-Template', bucket, templateName);
      if (fs.existsSync(initTemplate)) {
        fs.cpSync(initTemplate, projectDir, { recursive: true });
      } else {
        fs.mkdirSync(path.join(projectDir, 'Context'), { recursive: true });
        fs.mkdirSync(path.join(projectDir, 'Output'), { recursive: true });
        fs.mkdirSync(path.join(projectDir, 'Assets'), { recursive: true });
      }
      const statusPath = path.join(projectDir, 'STATUS.md');
      if (fs.existsSync(statusPath)) {
        const origStatus = fs.readFileSync(statusPath, 'utf8');
        const stampedStatus = origStatus.replace(/^#\s*\[.*\]$/m, `# ${params.projectTitle}`);
        fs.writeFileSync(statusPath, stampedStatus, 'utf8');
      }
    }
  } catch (err) {
    console.warn(`[clients-sync] Failed to scaffold ${folderPath}:`, err);
  }

  // Copy any uploaded project attachments into <projectDir>/Context/ so every Mac sees them in Dropbox
  const copiedAttachments: string[] = [];
  const ctxDir = path.join(projectDir, 'Context');
  if (Array.isArray(params.attachments) && params.attachments.length > 0) {
    try {
      fs.mkdirSync(ctxDir, { recursive: true });
      for (const att of params.attachments) {
        const urlPath = String(att.url || '');
        const uploadName = path.basename(urlPath);
        if (!uploadName || uploadName === '.' || uploadName === '..') continue;
        const srcPath = path.join(UPLOADS_DIR, uploadName);
        if (!fs.existsSync(srcPath) || !fs.statSync(srcPath).isFile()) continue;
        const safeDestName = sanitizeFolderSegment(att.name || uploadName) || uploadName;
        const destPath = path.join(ctxDir, safeDestName);
        if (!fs.existsSync(destPath)) {
          fs.copyFileSync(srcPath, destPath);
        }
        copiedAttachments.push(`Clients/${folderPath}/Context/${safeDestName}`);
      }
    } catch (err) {
      console.warn(`[clients-sync] Failed to copy attachments for ${folderPath}:`, err);
    }
  }

  // Copy any local Hub files referenced by path in direction (for example Luke's Library or Desktop)
  // that live outside ~/Studio so remote agent Macs receive them via Studio Drive automatically.
  const stagedLocalReferences: string[] = [];
  if (params.direction && params.direction.trim()) {
    try {
      const studioRootAbs = path.resolve(os.homedir(), 'Studio');
      const homeAbs = path.resolve(os.homedir());
      const MAX_LOCAL_STAGE_BYTES = 500 * 1024 * 1024;
      const candidatePaths = new Set<string>();

      // Match quoted paths (supporting macOS straight and curly quotes) or line-level absolute paths
      const quotedRe = /['‘’"“”]((?:\/Users\/|~\/)[^'‘’"“”\r\n]{3,400})['‘’"“”]/g;
      let m: RegExpExecArray | null;
      while ((m = quotedRe.exec(params.direction)) !== null) {
        candidatePaths.add(m[1].trim());
      }
      for (const rawLine of params.direction.split(/\r?\n/)) {
        const line = rawLine.trim().replace(/^['‘’"“`]+|['‘’"“`]+$/g, '').trim();
        if (line.startsWith('/Users/') || line.startsWith('~/')) {
          candidatePaths.add(line);
        }
      }

      for (const rawCandidate of candidatePaths) {
        const expanded = rawCandidate.startsWith('~/')
          ? path.resolve(homeAbs, rawCandidate.slice(2))
          : path.resolve(rawCandidate);
        // Only copy files under the Hub user's home directory that are outside ~/Studio
        if (!expanded.startsWith(`${homeAbs}${path.sep}`)) continue;
        if (expanded === studioRootAbs || expanded.startsWith(`${studioRootAbs}${path.sep}`)) continue;
        if (!fs.existsSync(expanded)) continue;
        const st = fs.statSync(expanded);
        if (!st.isFile() || st.size <= 0 || st.size > MAX_LOCAL_STAGE_BYTES) continue;

        fs.mkdirSync(ctxDir, { recursive: true });
        const safeDestName = sanitizeFolderSegment(path.basename(expanded)) || path.basename(expanded);
        const destPath = path.join(ctxDir, safeDestName);
        if (!fs.existsSync(destPath)) {
          fs.copyFileSync(expanded, destPath);
        }
        const relClients = `Clients/${folderPath}/Context/${safeDestName}`;
        stagedLocalReferences.push(relClients);
        if (!copiedAttachments.includes(relClients)) {
          copiedAttachments.push(relClients);
        }
      }
      if (stagedLocalReferences.length > 0) {
        logActivity(
          'orchestrator',
          'project.references_staged',
          `Copied ${stagedLocalReferences.length} local reference file${stagedLocalReferences.length === 1 ? '' : 's'} into Clients/${folderPath}/Context/ for Studio Drive sync.`,
          params.projectId
        );
      }
    } catch (err) {
      console.warn(`[clients-sync] Failed to stage local reference paths for ${folderPath}:`, err);
    }
  }

  return {
    clientName,
    createdClientFolder,
    folderPath,
    copiedAttachments,
    stagedLocalReferences,
  };
}
