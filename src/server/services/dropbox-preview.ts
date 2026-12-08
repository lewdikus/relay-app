import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { resolveClientsRoot } from './clients-sync.js';
import type { ProjectRecord, StageArtifact, StageRecord } from '../../shared/types.js';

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
  relPath: string; // path relative to Clients root, e.g. "Luke Talks/Projects/2026-12 LinkedIn Banner/Output/banner-1584x396.png"
  kind: DeliverableFileKind;
  size: number | null;
  mtime: string | null;
  previewUrl: string;
  downloadUrl: string;
}

const MIME_MAP: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.avif': 'image/avif',
  '.svg': 'image/svg+xml',
  '.mp4': 'video/mp4',
  '.mov': 'video/quicktime',
  '.webm': 'video/webm',
  '.m4v': 'video/x-m4v',
  '.pdf': 'application/pdf',
  '.md': 'text/markdown; charset=utf-8',
  '.mdx': 'text/markdown; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.ts': 'text/plain; charset=utf-8',
  '.tsx': 'text/plain; charset=utf-8',
  '.astro': 'text/plain; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
  '.yaml': 'text/yaml; charset=utf-8',
  '.yml': 'text/yaml; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
};

export function getMimeType(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  return MIME_MAP[ext] || 'application/octet-stream';
}

export function classifyFileKind(filePath: string, isDir: boolean): DeliverableFileKind {
  if (isDir) return 'folder';
  const ext = path.extname(filePath).toLowerCase();
  if (['.png', '.jpg', '.jpeg', '.webp', '.gif', '.avif'].includes(ext)) return 'image';
  if (ext === '.svg') return 'svg';
  if (['.mp4', '.mov', '.webm', '.m4v'].includes(ext)) return 'video';
  if (ext === '.pdf') return 'pdf';
  if (['.md', '.mdx'].includes(ext)) return 'markdown';
  if (['.html', '.htm'].includes(ext)) return 'html';
  if (['.json', '.css', '.js', '.mjs', '.ts', '.tsx', '.astro', '.txt', '.csv', '.yaml', '.yml', '.xml'].includes(ext)) {
    return 'code';
  }
  return 'file';
}

function getClientsRootReal(): string | null {
  const root = resolveClientsRoot();
  if (!fs.existsSync(root)) return null;
  try {
    return fs.realpathSync(root);
  } catch {
    return path.resolve(root);
  }
}

/**
 * Normalizes a path referencing something inside the shared Dropbox Clients folder
 * and strictly verifies it cannot escape the Clients root via `..` or symlinks.
 */
export function resolveSafeClientsPath(rawInput: string): {
  absPath: string;
  relPath: string;
  stat: fs.Stats;
} | null {
  const rootReal = getClientsRootReal();
  if (!rootReal) return null;

  let cleaned = String(rawInput || '').trim();
  if (!cleaned) return null;

  // Strip surrounding quotes/backticks/trailing punctuation
  cleaned = cleaned.replace(/^[`'"]+|[`'",;:.)]+$/g, '').trim();
  if (!cleaned) return null;

  // If absolute path inside rootReal or containing /Clients/
  const clientsMarkerIdx = cleaned.toLowerCase().indexOf('/clients/');
  if (path.isAbsolute(cleaned)) {
    if (cleaned.startsWith(rootReal)) {
      cleaned = path.relative(rootReal, cleaned);
    } else if (clientsMarkerIdx >= 0) {
      cleaned = cleaned.slice(clientsMarkerIdx + '/clients/'.length);
    } else {
      return null;
    }
  } else {
    // Strip leading "Clients/" or "clients/"
    cleaned = cleaned.replace(/^\/+/, '');
    if (cleaned.toLowerCase().startsWith('clients/')) {
      cleaned = cleaned.slice('clients/'.length);
    }
  }

  cleaned = cleaned.replace(/\/+$/, '');
  if (!cleaned || cleaned.includes('\0')) return null;

  const candidate = path.resolve(rootReal, cleaned);
  if (candidate !== rootReal && !candidate.startsWith(rootReal + path.sep)) {
    return null;
  }

  if (!fs.existsSync(candidate)) return null;

  let realCandidate: string;
  try {
    realCandidate = fs.realpathSync(candidate);
  } catch {
    return null;
  }

  if (realCandidate !== rootReal && !realCandidate.startsWith(rootReal + path.sep)) {
    return null;
  }

  try {
    const stat = fs.statSync(realCandidate);
    const relPath = path.relative(rootReal, realCandidate).split(path.sep).join('/');
    return { absPath: realCandidate, relPath, stat };
  } catch {
    return null;
  }
}

export function buildDeliverableEntry(absPath: string, relPath: string, stat: fs.Stats): DeliverableFile {
  const isDir = stat.isDirectory();
  const kind = classifyFileKind(absPath, isDir);
  const enc = encodeURIComponent(relPath);
  return {
    name: path.basename(relPath) || relPath,
    relPath,
    kind,
    size: isDir ? null : stat.size,
    mtime: stat.mtime ? stat.mtime.toISOString() : null,
    previewUrl: isDir ? `/api/clients-dir?path=${enc}` : `/api/clients-file?path=${enc}`,
    downloadUrl: isDir ? `/api/clients-dir?path=${enc}` : `/api/clients-file?path=${enc}&download=1`,
  };
}

/**
 * Triggers macOS File Provider download if a Dropbox file is cloud-only (evicted)
 * before reading its bytes.
 */
export function ensureDownloadedIfNeeded(absPath: string): void {
  try {
    const fd = fs.openSync(absPath, 'r');
    const buf = Buffer.alloc(1);
    fs.readSync(fd, buf, 0, 1, 0);
    fs.closeSync(fd);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'EDEADLK' || code === 'EAGAIN' || code === 'ETIMEDOUT') {
      try {
        execFileSync('brctl', ['download', absPath], { timeout: 15000, stdio: 'ignore' });
      } catch {
        // Best-effort
      }
    }
  }
}

export function listClientsDirectory(rawRelPath: string): {
  relPath: string;
  parentRelPath: string | null;
  entries: DeliverableFile[];
} | null {
  const resolved = resolveSafeClientsPath(rawRelPath);
  if (!resolved || !resolved.stat.isDirectory()) return null;

  let dirents: fs.Dirent[];
  try {
    dirents = fs.readdirSync(resolved.absPath, { withFileTypes: true });
  } catch {
    return null;
  }

  const entries: DeliverableFile[] = [];
  for (const d of dirents) {
    if (d.name.startsWith('.') || d.name === 'node_modules') continue;
    const childRel = resolved.relPath ? `${resolved.relPath}/${d.name}` : d.name;
    const child = resolveSafeClientsPath(childRel);
    if (!child) continue;
    entries.push(buildDeliverableEntry(child.absPath, child.relPath, child.stat));
  }

  const kindOrder: Record<DeliverableFileKind, number> = {
    image: 0,
    svg: 1,
    video: 2,
    html: 3,
    pdf: 4,
    markdown: 5,
    code: 6,
    file: 7,
    folder: 8,
  };
  entries.sort((a, b) => {
    const ka = kindOrder[a.kind] ?? 9;
    const kb = kindOrder[b.kind] ?? 9;
    if (ka !== kb) return ka - kb;
    return a.name.localeCompare(b.name);
  });

  const parts = resolved.relPath.split('/').filter(Boolean);
  const parentRelPath = parts.length > 1 ? parts.slice(0, -1).join('/') : null;

  return {
    relPath: resolved.relPath,
    parentRelPath,
    entries,
  };
}

/**
 * Extracts and verifies real Dropbox Clients/ files & folders referenced in a stage's
 * artifacts, write_scope, and output_summary.
 */
export function resolveStageDeliverables(
  project: ProjectRecord,
  stage: StageRecord
): DeliverableFile[] {
  const found = new Map<string, DeliverableFile>();
  const baseDirs: string[] = [];

  const addBaseDir = (relDir: string) => {
    const clean = relDir.replace(/^\/+|\/+$/g, '');
    if (clean && !baseDirs.includes(clean)) {
      baseDirs.push(clean);
    }
  };

  if (project.folder_path) {
    const res = resolveSafeClientsPath(project.folder_path);
    if (res?.stat.isDirectory()) addBaseDir(res.relPath);
  }
  if (stage.write_scope) {
    const res = resolveSafeClientsPath(stage.write_scope);
    if (res?.stat.isDirectory()) addBaseDir(res.relPath);
  }

  const recordMatch = (rawPath: string): DeliverableFile | null => {
    const direct = resolveSafeClientsPath(rawPath);
    if (direct) {
      const entry = buildDeliverableEntry(direct.absPath, direct.relPath, direct.stat);
      if (!found.has(entry.relPath)) found.set(entry.relPath, entry);
      if (direct.stat.isDirectory()) {
        addBaseDir(direct.relPath);
      } else {
        const dir = path.posix.dirname(direct.relPath);
        if (dir && dir !== '.') addBaseDir(dir);
      }
      return entry;
    }

    // Try resolving relative to any discovered baseDir (most recently mentioned first)
    const cleanRel = rawPath.trim().replace(/^[`'"]+|[`'",;:.)]+$/g, '').replace(/^\/+/, '');
    if (!cleanRel || cleanRel.startsWith('http://') || cleanRel.startsWith('https://')) return null;

    for (let i = baseDirs.length - 1; i >= 0; i--) {
      const joined = `${baseDirs[i]}/${cleanRel}`;
      const res = resolveSafeClientsPath(joined);
      if (res) {
        const entry = buildDeliverableEntry(res.absPath, res.relPath, res.stat);
        if (!found.has(entry.relPath)) found.set(entry.relPath, entry);
        if (res.stat.isDirectory()) {
          addBaseDir(res.relPath);
        } else {
          const dir = path.posix.dirname(res.relPath);
          if (dir && dir !== '.') addBaseDir(dir);
        }
        return entry;
      }
    }
    return null;
  };

  // 1. Explicit stage.artifacts first
  for (const art of stage.artifacts || []) {
    if (art.path) recordMatch(art.path);
  }

  // 2. Scan output_summary (and project client folder hints) for backtick tokens and Clients/... paths
  const text = stage.output_summary || '';
  if (text) {
    // Also detect client folder if project.client matches a folder in Clients/
    if (project.client) {
      const clientDir = resolveSafeClientsPath(project.client);
      if (clientDir?.stat.isDirectory()) addBaseDir(clientDir.relPath);
    }

    // Extract backtick-wrapped paths in order (order matters so base folders register before relative filenames)
    const tokenRegex = /`([^`\n]{2,260})`/g;
    let m: RegExpExecArray | null;
    while ((m = tokenRegex.exec(text)) !== null) {
      const token = m[1].trim();
      // Skip obvious non-paths (colors, commands with spaces that don't look like paths)
      if (/^#[0-9a-f]{3,8}$/i.test(token)) continue;
      if (token.startsWith('http://') || token.startsWith('https://')) continue;
      recordMatch(token);
    }

    // Also extract bare Clients/... paths not wrapped in backticks
    const bareClientsRegex = /\bClients\/[A-Za-z0-9._\-\/ ]+?(?=[,;:)\n]|$)/g;
    while ((m = bareClientsRegex.exec(text)) !== null) {
      recordMatch(m[0].trim());
    }
  }

  // 3. If write_scope is a real folder with visual deliverables (e.g. design/screenshots, Output) and few files were found directly, surface top files inside it
  const directFiles = [...found.values()].filter((f) => f.kind !== 'folder');
  if (directFiles.length === 0 && stage.write_scope) {
    const scopeDir = listClientsDirectory(stage.write_scope);
    if (scopeDir) {
      for (const entry of scopeDir.entries.slice(0, 12)) {
        if (!found.has(entry.relPath)) found.set(entry.relPath, entry);
      }
    }
  }

  // Also expand any discovered `Output` or `screenshots` folder up to 12 files if its files aren't all listed
  const foldersToCheck = [...found.values()].filter(
    (f) => f.kind === 'folder' && /(^|\/)(output|screenshots|qa|technical|deliverables)$/i.test(f.relPath)
  );
  for (const folder of foldersToCheck) {
    const listing = listClientsDirectory(folder.relPath);
    if (listing) {
      for (const entry of listing.entries.slice(0, 12)) {
        if (entry.kind !== 'folder' && !found.has(entry.relPath)) {
          found.set(entry.relPath, entry);
        }
      }
    }
  }

  const kindOrder: Record<DeliverableFileKind, number> = {
    image: 0,
    svg: 1,
    video: 2,
    html: 3,
    pdf: 4,
    markdown: 5,
    code: 6,
    file: 7,
    folder: 8,
  };

  return [...found.values()].sort((a, b) => {
    const ka = kindOrder[a.kind] ?? 9;
    const kb = kindOrder[b.kind] ?? 9;
    if (ka !== kb) return ka - kb;
    return a.name.localeCompare(b.name);
  });
}

export function extractStageArtifactsFromSummary(
  project: ProjectRecord,
  stage: StageRecord
): StageArtifact[] {
  const deliverables = resolveStageDeliverables(project, stage);
  return deliverables
    .filter((d) => d.kind !== 'folder')
    .slice(0, 20)
    .map((d) => ({
      name: d.name,
      path: `Clients/${d.relPath}`,
      kind: 'file' as const,
    }));
}
