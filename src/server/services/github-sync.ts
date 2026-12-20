import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ProjectWithStages, StudioRule } from '../../shared/types.js';

function getSkillsRepoDir(): string {
  return process.env.RELAY_SKILLS_REPO_DIR || path.join(os.homedir(), 'Developer', 'skills');
}

function getProjectRecordDir(): string {
  return (
    process.env.RELAY_PROJECT_RECORD_DIR || path.join(os.homedir(), 'Developer', 'project-record')
  );
}

let syncInFlight = false;
let syncQueued = false;

export function triggerGitHubSyncAsync(): void {
  if (process.env.RELAY_DISABLE_GITHUB_SYNC === '1') return;
  const syncScript = path.join(getSkillsRepoDir(), 'sync.sh');
  if (!fs.existsSync(syncScript)) return;

  if (syncInFlight) {
    syncQueued = true;
    return;
  }
  syncInFlight = true;

  const child = spawn('/bin/bash', [syncScript], {
    env: {
      ...process.env,
      GIT_TERMINAL_PROMPT: '0',
      PROJECT_RECORD_DIR: getProjectRecordDir(),
      PATH: `/opt/homebrew/bin:/usr/local/bin:${os.homedir()}/.local/bin:${process.env.PATH || ''}`,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  const killTimer = setTimeout(() => {
    try {
      child.kill('SIGTERM');
    } catch {
      // ignore
    }
  }, 45_000);

  let out = '';
  child.stdout?.on('data', (d) => {
    out += String(d);
  });
  child.stderr?.on('data', (d) => {
    out += String(d);
  });

  child.on('close', () => {
    clearTimeout(killTimer);
    syncInFlight = false;
    if (out.trim()) {
      console.log(`[github-sync] ${out.trim()}`);
    }
    if (syncQueued) {
      syncQueued = false;
      triggerGitHubSyncAsync();
    }
  });

  child.on('error', () => {
    clearTimeout(killTimer);
    syncInFlight = false;
  });
}

// ---------- 1. Mirror Relay Studio Rules into skills/rules/relay-rules.md ----------

export function mirrorRelayRulesToSkillsRepo(rules: StudioRule[]): {
  written: boolean;
  path: string;
} {
  const skillsDir = getSkillsRepoDir();
  const rulesDir = path.join(skillsDir, 'rules');
  const outPath = path.join(rulesDir, 'relay-rules.md');

  if (!fs.existsSync(rulesDir)) {
    return { written: false, path: outPath };
  }

  const active = rules.filter((r) => r.enabled);
  if (active.length === 0) {
    if (fs.existsSync(outPath)) {
      fs.unlinkSync(outPath);
      triggerGitHubSyncAsync();
      return { written: true, path: outPath };
    }
    return { written: false, path: outPath };
  }

  const studioRules = active.filter((r) => r.scope === 'studio');
  const clientRules = active.filter((r) => r.scope === 'client');

  const lines: string[] = [
    '# Studio & Client Rules (Managed by Relay)',
    '',
    'This file is generated automatically by Relay from **Studio → Rules & Facts** so Claude Code, Codex, and Antigravity/Gemini all share the same active rules even outside Relay. Edit or delete entries in Relay.',
  ];

  if (studioRules.length > 0) {
    lines.push('', '## Studio-wide Rules', '');
    for (const r of studioRules) {
      const reviewTag = r.review_by ? ` *(review by ${r.review_by})*` : '';
      lines.push(`- **${r.title}**${reviewTag}: ${r.body}`);
    }
  }

  if (clientRules.length > 0) {
    lines.push('', '## Client-specific Facts', '');
    for (const r of clientRules) {
      const reviewTag = r.review_by ? ` *(review by ${r.review_by})*` : '';
      lines.push(`- **[${r.client}] ${r.title}**${reviewTag}: ${r.body}`);
    }
  }

  const content = `${lines.join('\n')}\n`;
  const existing = fs.existsSync(outPath) ? fs.readFileSync(outPath, 'utf8') : null;
  if (existing === content) {
    return { written: false, path: outPath };
  }

  fs.writeFileSync(outPath, content, 'utf8');
  triggerGitHubSyncAsync();
  return { written: true, path: outPath };
}

// ---------- 2. Write Clean Closeout Entry into ~/Developer/project-record ----------

function slugify(input: string): string {
  return (
    input
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 60) || 'project'
  );
}

function classifyProjectArea(client: string): {
  folder: 'amply' | 'clients' | 'native' | 'personal';
  heading: '## Amply' | '## Clients' | '## Native' | '## Personal';
} {
  const c = (client || '').trim().toLowerCase();
  if (!c || ['internal', 'personal', 'luke', 'luke talks', 'hace', 'yueh', 'yueh platform', 'yueh-platform'].includes(c)) {
    return { folder: 'personal', heading: '## Personal' };
  }
  if (c === 'amply') {
    return { folder: 'amply', heading: '## Amply' };
  }
  if (c === 'native' || c === 'native agency') {
    return { folder: 'native', heading: '## Native' };
  }
  return { folder: 'clients', heading: '## Clients' };
}

function oneLineClean(text: string, maxLen = 170): string {
  const clean = String(text || '')
    .replace(/\r?\n+/g, ' ')
    .replace(/\|/g, '/')
    .replace(/\s+/g, ' ')
    .trim();
  return clean.length > maxLen ? `${clean.slice(0, maxLen - 1).trimEnd()}…` : clean;
}

export function writeProjectCloseoutToRecord(project: ProjectWithStages): {
  written: boolean;
  readmePath?: string;
} {
  const recordDir = getProjectRecordDir();
  if (!fs.existsSync(recordDir)) {
    return { written: false };
  }

  const area = classifyProjectArea(project.client);
  const slug =
    area.folder === 'clients' && project.client.trim()
      ? slugify(`${project.client}-${project.title}`)
      : slugify(project.title);
  const relDir = `${area.folder}/${slug}`;
  const absDir = path.join(recordDir, relDir);
  const readmePath = path.join(absDir, 'README.md');
  const logPath = path.join(absDir, 'log.md');
  const indexPath = path.join(recordDir, 'INDEX.md');

  fs.mkdirSync(absDir, { recursive: true });

  const today = new Date().toISOString().slice(0, 10);
  const started = (project.created_at || today).slice(0, 10);
  const summaryText =
    project.brief?.summary?.trim() ||
    project.direction?.trim() ||
    `Completed ${project.title} in Relay.`;
  const completedStages = project.stages.filter((s) => s.state === 'completed');
  const stageBullets = completedStages.map(
    (s) => `- Stage ${s.position}: ${s.title} (${s.owner})`
  );
  const whereItLives = project.folder_path
    ? `Studio Drive: \`~/Studio/Clients/${project.folder_path}\` (Relay \`${project.id}\`)`
    : `Relay \`${project.id}\``;

  if (fs.existsSync(readmePath)) {
    let md = fs.readFileSync(readmePath, 'utf8');
    md = md.replace(/^- \*\*Status:\*\*.*$/m, '- **Status:** closed');
    md = md.replace(/^- \*\*Last updated:\*\*.*$/m, `- **Last updated:** ${today}`);
    if (/## Outcome\s*\n+Still running\.?/i.test(md)) {
      md = md.replace(
        /## Outcome\s*\n+Still running\.?/i,
        `## Outcome\nCompleted in Relay on ${today} (${completedStages.length}/${project.stages.length} stages).`
      );
    }
    fs.writeFileSync(readmePath, md, 'utf8');
  } else {
    const readme = [
      `# ${project.title}`,
      '',
      '- **Status:** closed',
      `- **Started:** ${started}`,
      `- **Last updated:** ${today}`,
      `- **Where it lives:** ${whereItLives}`,
      '',
      '## What it is',
      summaryText,
      '',
      '## Why it exists',
      project.direction?.trim() || summaryText,
      '',
      '## Current state',
      `Completed in Relay on ${today}.`,
      '',
      '## How it was built',
      ...(stageBullets.length > 0 ? stageBullets : ['- Completed via Relay.']),
      '',
      '## Outcome',
      `Completed (${completedStages.length}/${project.stages.length} stages finished).`,
      '',
      '## Open items',
      'None.',
      '',
      '## Settled decisions',
      'Recorded in Relay project history.',
      '',
    ].join('\n');
    fs.writeFileSync(readmePath, readme, 'utf8');
  }

  // Append dated closeout entry to log.md (never edit prior entries)
  const logEntry = [
    `## ${today}`,
    `- Completed Relay project \`${project.id}\` (${completedStages.length}/${project.stages.length} stages finished).`,
    ...(project.folder_path ? [`- Deliverables folder: \`Clients/${project.folder_path}\`.`] : []),
    '',
  ].join('\n');
  if (fs.existsSync(logPath)) {
    const existingLog = fs.readFileSync(logPath, 'utf8');
    if (!existingLog.includes(`\`${project.id}\``)) {
      fs.writeFileSync(logPath, `${existingLog.trimEnd()}\n\n${logEntry}`, 'utf8');
    }
  } else {
    fs.writeFileSync(logPath, `# Log — ${project.title}\n\n${logEntry}`, 'utf8');
  }

  // Update INDEX.md cleanly
  if (fs.existsSync(indexPath)) {
    const relReadme = `${relDir}/README.md`;
    const row = `| [${project.title.replace(/\|/g, '/')}](${relReadme}) | closed | ${today} | ${oneLineClean(summaryText)} |`;
    let idx = fs.readFileSync(indexPath, 'utf8');
    if (idx.includes(`(${relReadme})`)) {
      idx = idx.replace(
        new RegExp(`^\\|[^\\n]*\\(${relReadme.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\)[^\\n]*$`, 'm'),
        row
      );
    } else {
      const headingPos = idx.indexOf(area.heading);
      if (headingPos >= 0) {
        // Insert right after the table separator row under this heading
        const sepMatch = idx.slice(headingPos).match(/\|---\|---\|---\|---\|\r?\n/);
        if (sepMatch && sepMatch.index !== undefined) {
          const insertAt = headingPos + sepMatch.index + sepMatch[0].length;
          idx = `${idx.slice(0, insertAt)}${row}\n${idx.slice(insertAt)}`;
        } else {
          idx = `${idx.trimEnd()}\n${row}\n`;
        }
      } else {
        idx = `${idx.trimEnd()}\n\n${area.heading}\n\n| Project | Status | Last updated | What it is |\n|---|---|---|---|\n${row}\n`;
      }
    }
    fs.writeFileSync(indexPath, idx, 'utf8');
  }

  triggerGitHubSyncAsync();
  return { written: true, readmePath };
}
