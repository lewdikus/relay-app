import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  getStudioDriveFile,
  getStudioDriveStats,
  hasStudioDriveBlob,
  listRecentStudioDriveRevisions,
  listStudioDriveChangesSince,
  listStudioDriveFiles,
  listStudioDrivePeers,
  restoreStudioDriveFile,
  softDeleteStudioDriveFile,
  upsertStudioDriveFile,
  upsertStudioDrivePeer,
} from '../db/index.js';
import type {
  StudioDriveFile,
  StudioDriveStatus,
  StudioDriveSyncMode,
} from '../../shared/types.js';
import { ensureDownloadedIfNeeded, getMimeType } from './dropbox-preview.js';
import { resolveClientsRoot } from './clients-sync.js';
import {
  headR2Object,
  presignR2Url,
  testR2Connection,
  uploadFileToR2,
  type R2Credentials,
} from './r2-sigv4.js';

export interface StudioDriveConfig {
  enabled: boolean;
  account_id: string;
  bucket: string;
  access_key_id: string;
  secret_access_key: string;
  endpoint_url?: string;
  /** Default local sync root on each Mac (expanded from ~) */
  root_dir: string;
  /** Files larger than this stay in R2 as on_demand instead of auto-downloading to every Mac */
  max_auto_sync_mb: number;
}

const DEFAULT_ROOT_DIR = '~/Studio';
const DEFAULT_MAX_AUTO_SYNC_MB = 2048;

export function resolveStudioDriveClientsDir(rootDir?: string): string {
  const raw = String(rootDir || loadStudioDriveConfig()?.root_dir || DEFAULT_ROOT_DIR)
    .trim()
    .replace(/\/+$/, '');
  if (/\/Clients$/i.test(raw)) return raw;
  return `${raw}/Clients`;
}

export function expandStudioPath(p: string): string {
  if (!p) return os.homedir();
  return p.startsWith('~/') ? path.join(os.homedir(), p.slice(2)) : p;
}

export function isRelayUsingStudioDrive(): boolean {
  const cfg = loadStudioDriveConfig();
  if (!cfg || !cfg.enabled) return false;
  const active = resolveClientsRoot();
  if (!active) return false;
  const studioClients = expandStudioPath(resolveStudioDriveClientsDir(cfg.root_dir));
  return path.resolve(active) === path.resolve(studioClients);
}

export const STUDIO_DRIVE_EXCLUDED_SEGMENTS = new Set([
  '.git',
  'node_modules',
  '.cache',
  '__pycache__',
  '.next',
  '.nuxt',
  '_working',
  '_scratch',
  '_cache',
  '_renders',
  '_proxies',
  'Adam-Media',
  '.Trash',
]);

export const STUDIO_DRIVE_EXCLUDED_FILES = new Set(['.DS_Store', 'Thumbs.db', 'desktop.ini']);

export const STUDIO_DRIVE_EXCLUDED_EXTS = new Set([
  '.tmp',
  '.part',
  '.crdownload',
  '.blend1',
  '.blend2',
  '.drp',
  '.wal',
  '.shm',
]);

function getDriveConfigPath(): string {
  const dataDir = process.env.RELAY_DATA_DIR || path.resolve(process.cwd(), 'data');
  return path.join(dataDir, 'r2-drive.json');
}

export function loadStudioDriveConfig(): StudioDriveConfig | null {
  const cfgPath = getDriveConfigPath();
  if (!fs.existsSync(cfgPath)) return null;
  try {
    const raw = JSON.parse(fs.readFileSync(cfgPath, 'utf8')) as Partial<StudioDriveConfig>;
    if (!raw.bucket || !raw.access_key_id || !raw.secret_access_key) return null;
    if (!raw.account_id && !raw.endpoint_url) return null;
    return {
      enabled: Boolean(raw.enabled),
      account_id: String(raw.account_id || '').trim(),
      bucket: String(raw.bucket || '').trim(),
      access_key_id: String(raw.access_key_id || '').trim(),
      secret_access_key: String(raw.secret_access_key || '').trim(),
      endpoint_url: raw.endpoint_url ? String(raw.endpoint_url).trim() : '',
      root_dir: String(raw.root_dir || DEFAULT_ROOT_DIR).trim() || DEFAULT_ROOT_DIR,
      max_auto_sync_mb: Math.max(
        5,
        Math.min(4096, Number(raw.max_auto_sync_mb || DEFAULT_MAX_AUTO_SYNC_MB))
      ),
    };
  } catch {
    return null;
  }
}

export function saveStudioDriveConfig(input: {
  enabled?: boolean;
  account_id?: string;
  bucket?: string;
  access_key_id?: string;
  secret_access_key?: string;
  endpoint_url?: string;
  root_dir?: string;
  max_auto_sync_mb?: number;
}): StudioDriveConfig {
  const existing = loadStudioDriveConfig();
  const merged: StudioDriveConfig = {
    enabled: input.enabled !== undefined ? Boolean(input.enabled) : existing?.enabled ?? false,
    account_id: String(input.account_id ?? existing?.account_id ?? '').trim(),
    bucket: String(input.bucket ?? existing?.bucket ?? '').trim(),
    access_key_id: String(input.access_key_id ?? existing?.access_key_id ?? '').trim(),
    secret_access_key: String(input.secret_access_key ?? existing?.secret_access_key ?? '').trim(),
    endpoint_url: String(input.endpoint_url ?? existing?.endpoint_url ?? '').trim(),
    root_dir: String(input.root_dir ?? existing?.root_dir ?? DEFAULT_ROOT_DIR).trim() || DEFAULT_ROOT_DIR,
    max_auto_sync_mb: Math.max(
      5,
      Math.min(4096, Number(input.max_auto_sync_mb ?? existing?.max_auto_sync_mb ?? DEFAULT_MAX_AUTO_SYNC_MB))
    ),
  };
  if (!merged.bucket || !merged.access_key_id || !merged.secret_access_key) {
    throw new Error('Bucket, Access Key ID, and Secret Access Key are required.');
  }
  if (!merged.account_id && !merged.endpoint_url) {
    throw new Error('Cloudflare Account ID (or custom endpoint URL) is required.');
  }
  const cfgPath = getDriveConfigPath();
  fs.mkdirSync(path.dirname(cfgPath), { recursive: true, mode: 0o700 });
  fs.writeFileSync(cfgPath, JSON.stringify(merged, null, 2), { mode: 0o600 });
  try {
    fs.chmodSync(cfgPath, 0o600);
  } catch {
    // ignore on non-POSIX
  }
  return merged;
}

export function toR2Creds(cfg: StudioDriveConfig): R2Credentials {
  return {
    accountId: cfg.account_id,
    bucket: cfg.bucket,
    accessKeyId: cfg.access_key_id,
    secretAccessKey: cfg.secret_access_key,
    endpointUrl: cfg.endpoint_url || undefined,
  };
}

export function blobKeyForSha256(sha256: string): string {
  const clean = sha256.trim().toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(clean)) {
    throw new Error('Invalid sha256 digest');
  }
  return `blobs/${clean.slice(0, 2)}/${clean}`;
}

export function normalizeDriveRelPath(raw: string): string | null {
  const cfgRoot = String(loadStudioDriveConfig()?.root_dir || DEFAULT_ROOT_DIR)
    .trim()
    .replace(/\/+$/, '');
  const rootIsClientsOnly = /\/Clients$/i.test(cfgRoot);
  let norm = String(raw || '').replace(/\\/g, '/');
  if (rootIsClientsOnly) {
    norm = norm.replace(/^clients\//i, '');
  }
  norm = norm.replace(/^\/+|\/+$/g, '');
  if (!norm || norm.includes('\0')) return null;
  const parts = norm.split('/').filter(Boolean);
  if (parts.length === 0) return null;
  for (const seg of parts) {
    if (seg === '.' || seg === '..') return null;
    if (seg.startsWith('.relay-tmp-')) return null;
    if (STUDIO_DRIVE_EXCLUDED_SEGMENTS.has(seg)) return null;
  }
  const base = parts[parts.length - 1];
  if (STUDIO_DRIVE_EXCLUDED_FILES.has(base)) return null;
  if (base.startsWith('~$')) return null;
  const ext = path.extname(base).toLowerCase();
  if (STUDIO_DRIVE_EXCLUDED_EXTS.has(ext)) return null;
  return parts.join('/');
}

export function isStudioDriveActive(): boolean {
  const cfg = loadStudioDriveConfig();
  return Boolean(cfg && cfg.enabled);
}

export function getStudioDriveStatus(): StudioDriveStatus {
  const cfg = loadStudioDriveConfig();
  const stats = getStudioDriveStats();
  return {
    configured: Boolean(cfg),
    enabled: Boolean(cfg?.enabled),
    account_id: cfg?.account_id || '',
    bucket: cfg?.bucket || '',
    endpoint_url: cfg?.endpoint_url || (cfg?.account_id ? `https://${cfg.account_id}.r2.cloudflarestorage.com` : ''),
    root_dir: cfg?.root_dir || DEFAULT_ROOT_DIR,
    max_auto_sync_mb: cfg?.max_auto_sync_mb || DEFAULT_MAX_AUTO_SYNC_MB,
    latest_seq: stats.latest_seq,
    file_count: stats.file_count,
    deleted_count: stats.deleted_count,
    total_bytes: stats.total_bytes,
    peers: listStudioDrivePeers(),
    recent_revisions: listRecentStudioDriveRevisions(25),
  };
}

export async function testSavedOrProvidedR2(input?: {
  account_id?: string;
  bucket?: string;
  access_key_id?: string;
  secret_access_key?: string;
  endpoint_url?: string;
}): Promise<{ ok: boolean; status: number; error?: string }> {
  const existing = loadStudioDriveConfig();
  const creds: R2Credentials = {
    accountId: String(input?.account_id ?? existing?.account_id ?? '').trim(),
    bucket: String(input?.bucket ?? existing?.bucket ?? '').trim(),
    accessKeyId: String(input?.access_key_id ?? existing?.access_key_id ?? '').trim(),
    secretAccessKey: String(input?.secret_access_key ?? existing?.secret_access_key ?? '').trim(),
    endpointUrl: String(input?.endpoint_url ?? existing?.endpoint_url ?? '').trim() || undefined,
  };
  if (!creds.bucket || !creds.accessKeyId || !creds.secretAccessKey || (!creds.accountId && !creds.endpointUrl)) {
    return { ok: false, status: 400, error: 'Missing R2 account ID, bucket, or access keys.' };
  }
  return testR2Connection(creds);
}

export function createPresignedShareLink(params: {
  relPath: string;
  expiresHours?: number;
  download?: boolean;
}): { ok: true; url: string; file: StudioDriveFile; expires_at: string } | { ok: false; error: string } {
  const cfg = loadStudioDriveConfig();
  if (!cfg) return { ok: false, error: 'Studio Drive R2 is not configured yet.' };
  const clean = normalizeDriveRelPath(params.relPath);
  if (!clean) return { ok: false, error: 'Invalid file path.' };
  const file = getStudioDriveFile(clean);
  if (!file || file.deleted_at) return { ok: false, error: `File not found in Studio Drive: ${clean}` };

  const hours = Math.max(1, Math.min(168, Number(params.expiresHours ?? 168))); // up to 7 days
  const expiresSeconds = Math.floor(hours * 3600);
  const fileName = path.basename(file.rel_path).replace(/["\r\n]/g, '_');
  const disposition = params.download ? `attachment; filename="${fileName}"` : `inline; filename="${fileName}"`;

  const url = presignR2Url({
    creds: toR2Creds(cfg),
    method: 'GET',
    key: blobKeyForSha256(file.sha256),
    expiresSeconds,
    responseContentDisposition: disposition,
    responseContentType: file.mime_type || getMimeType(file.rel_path),
  });
  return {
    ok: true,
    url,
    file,
    expires_at: new Date(Date.now() + expiresSeconds * 1000).toISOString(),
  };
}

export async function presignWorkerUpload(params: {
  relPath: string;
  sha256: string;
  size: number;
  contentType?: string;
}): Promise<
  | { ok: true; alreadyExists: true; relPath: string; blobKey: string }
  | { ok: true; alreadyExists: false; relPath: string; blobKey: string; uploadUrl: string; contentType: string }
  | { ok: false; error: string }
> {
  const cfg = loadStudioDriveConfig();
  if (!cfg || !cfg.enabled) return { ok: false, error: 'Studio Drive is not enabled.' };
  const clean = normalizeDriveRelPath(params.relPath);
  if (!clean) return { ok: false, error: 'Path is excluded or invalid.' };
  const sha = String(params.sha256 || '').trim().toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(sha)) return { ok: false, error: 'Invalid sha256 digest.' };

  const blobKey = blobKeyForSha256(sha);
  const creds = toR2Creds(cfg);

  // Content-addressed dedup: skip upload if blob is already indexed and confirmed in R2
  if (hasStudioDriveBlob(sha) && (await headR2Object(creds, blobKey))) {
    return { ok: true, alreadyExists: true, relPath: clean, blobKey };
  }

  const contentType = params.contentType || getMimeType(clean);
  const uploadUrl = presignR2Url({
    creds,
    method: 'PUT',
    key: blobKey,
    expiresSeconds: 900,
    contentType,
  });
  return {
    ok: true,
    alreadyExists: false,
    relPath: clean,
    blobKey,
    uploadUrl,
    contentType,
  };
}

export function commitWorkerFile(params: {
  relPath: string;
  sha256: string;
  size: number;
  mtimeMs: number;
  actor: string;
  expectedVersion?: number | null;
  syncMode?: StudioDriveSyncMode;
}):
  | { ok: true; file: StudioDriveFile; seq: number; unchanged?: boolean }
  | { ok: false; conflict: true; serverFile: StudioDriveFile; downloadUrl: string | null }
  | { ok: false; conflict?: false; error: string } {
  const cfg = loadStudioDriveConfig();
  if (!cfg || !cfg.enabled) return { ok: false, error: 'Studio Drive is not enabled.' };
  const clean = normalizeDriveRelPath(params.relPath);
  if (!clean) return { ok: false, error: 'Path is excluded or invalid.' };
  const sha = String(params.sha256 || '').trim().toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(sha)) return { ok: false, error: 'Invalid sha256 digest.' };

  const maxAutoBytes = cfg.max_auto_sync_mb * 1024 * 1024;
  const syncMode: StudioDriveSyncMode =
    params.syncMode || (params.size > maxAutoBytes ? 'on_demand' : 'auto');

  const res = upsertStudioDriveFile({
    rel_path: clean,
    sha256: sha,
    size: Math.max(0, Math.floor(params.size || 0)),
    mime_type: getMimeType(clean),
    sync_mode: syncMode,
    actor: String(params.actor || 'worker').trim() || 'worker',
    mtime_ms: Number(params.mtimeMs || Date.now()),
    expected_version: params.expectedVersion ?? null,
  });

  if (!res.ok) {
    const downloadUrl = presignR2Url({
      creds: toR2Creds(cfg),
      method: 'GET',
      key: blobKeyForSha256(res.server_file.sha256),
      expiresSeconds: 600,
    });
    return {
      ok: false,
      conflict: true,
      serverFile: res.server_file,
      downloadUrl,
    };
  }
  return res;
}

export function listWorkerDriveChanges(sinceSeq: number): {
  enabled: boolean;
  latestSeq: number;
  nextSeq: number;
  hasMore: boolean;
  totalActiveFiles: number;
  maxAutoSyncMb: number;
  rootDir: string;
  changes: Array<{
    seq: number;
    relPath: string;
    sha256: string;
    size: number;
    version: number;
    syncMode: StudioDriveSyncMode;
    deleted: boolean;
    mtimeMs: number;
    updatedBy: string;
    downloadUrl: string | null;
  }>;
} {
  const cfg = loadStudioDriveConfig();
  if (!cfg || !cfg.enabled) {
    return {
      enabled: false,
      latestSeq: 0,
      nextSeq: 0,
      hasMore: false,
      totalActiveFiles: 0,
      maxAutoSyncMb: cfg?.max_auto_sync_mb || DEFAULT_MAX_AUTO_SYNC_MB,
      rootDir: cfg?.root_dir || DEFAULT_ROOT_DIR,
      changes: [],
    };
  }
  const creds = toR2Creds(cfg);
  const limit = 500;
  const { latest_seq, files } = listStudioDriveChangesSince(sinceSeq, limit);
  const lastReturnedSeq = files.length > 0 ? files[files.length - 1].seq : sinceSeq;
  const hasMore = files.length >= limit && lastReturnedSeq < latest_seq;
  const nextSeq = hasMore ? lastReturnedSeq : Math.max(sinceSeq, latest_seq);
  const changes = files.map(({ seq, file }) => ({
    seq,
    relPath: file.rel_path,
    sha256: file.sha256,
    size: file.size,
    version: file.version,
    syncMode: file.sync_mode,
    deleted: Boolean(file.deleted_at),
    mtimeMs: file.mtime_ms,
    updatedBy: file.updated_by,
    downloadUrl:
      !file.deleted_at && file.sync_mode === 'auto'
        ? presignR2Url({
            creds,
            method: 'GET',
            key: blobKeyForSha256(file.sha256),
            expiresSeconds: 900,
          })
        : null,
  }));
  const stats = getStudioDriveStats();
  return {
    enabled: true,
    latestSeq: latest_seq,
    nextSeq,
    hasMore,
    totalActiveFiles: stats.file_count,
    maxAutoSyncMb: cfg.max_auto_sync_mb,
    rootDir: cfg.root_dir,
    changes,
  };
}

export function deleteWorkerFile(params: {
  relPath: string;
  actor: string;
  expectedVersion?: number | null;
}) {
  const clean = normalizeDriveRelPath(params.relPath);
  if (!clean) return { ok: false as const, error: 'Invalid path' };
  return softDeleteStudioDriveFile({
    rel_path: clean,
    actor: params.actor || 'worker',
    expected_version: params.expectedVersion ?? null,
  });
}

export function restoreDriveFile(relPath: string, actor = 'luke') {
  const clean = normalizeDriveRelPath(relPath);
  if (!clean) return { ok: false as const, error: 'Invalid path' };
  return restoreStudioDriveFile(clean, actor);
}

const lastPeerStatusCache = new Map<
  string,
  { key: string; savedAt: number; peer: ReturnType<typeof upsertStudioDrivePeer> }
>();

export function recordWorkerPeerStatus(input: {
  agentId: string;
  syncDir: string;
  lastSeq: number;
  fileCount: number;
  pendingUploads: number;
  lastError?: string | null;
}) {
  const errVal = input.lastError ?? null;
  const sig = `${input.syncDir}|${input.lastSeq}|${input.fileCount}|${input.pendingUploads}|${errVal ?? ''}`;
  const now = Date.now();
  const prev = lastPeerStatusCache.get(input.agentId);
  // Skip rewriting SQLite every 15s when the peer's sync state is completely unchanged (refresh at most every 5m).
  if (prev && prev.key === sig && now - prev.savedAt < 5 * 60_000) {
    return prev.peer;
  }
  const peer = upsertStudioDrivePeer({
    agent_id: input.agentId,
    sync_dir: input.syncDir,
    last_seq: input.lastSeq,
    file_count: input.fileCount,
    pending_uploads: input.pendingUploads,
    last_error: errVal,
  });
  lastPeerStatusCache.set(input.agentId, { key: sig, savedAt: now, peer });
  return peer;
}

export function listDeliveryLinksForProject(
  folderPath: string | null | undefined,
  maxLinks = 8
): Array<{ name: string; rel_path: string; url: string; size: number }> {
  if (!isStudioDriveActive() || !folderPath) return [];
  const sub = folderPath.replace(/^clients\//i, '').replace(/^\/+|\/+$/g, '') + '/';
  let files = listStudioDriveFiles({ prefix: `Clients/${sub}`, includeDeleted: false, limit: 200 });
  if (files.length === 0) {
    files = listStudioDriveFiles({ prefix: sub, includeDeleted: false, limit: 200 });
  }
  if (files.length === 0) return [];
  const isInternalNoise = (relPath: string): boolean => {
    const p = relPath.toLowerCase();
    const base = path.basename(p);
    if (/(^|\/)(qa|review-frames|frames|screenshots|source|_working|_archive|tmp)(\/|$)/.test(p)) {
      return true;
    }
    if (
      /^(hace\.json|status\.md|report\.md|direction\.md|brief\.md|asset-inventory\.md|beat-sheet\.md|storyboard\.md|stage\.html|animatic-stage\.html|styleframes\.html|board\.html|reference\.html|dense-strip\..*|sheet\.jpg|strip-.*\.jpg|frame-.*\.png)$/.test(
        base
      )
    ) {
      return true;
    }
    return false;
  };
  const filtered = files.filter((f) => !isInternalNoise(f.rel_path));
  const pool = filtered.length > 0 ? filtered : files;
  const score = (relPath: string) => {
    const name = path.basename(relPath).toLowerCase();
    const ext = path.extname(name);
    const isDraft = /animatic|rough|draft|wip|preview/.test(name) || /\/0[1-3]-/.test(relPath.toLowerCase());
    if (['.mp4', '.mov', '.webm'].includes(ext)) return isDraft ? 2 : 0;
    if (['.pdf', '.pptx', '.docx', '.xlsx'].includes(ext)) return 1;
    if (ext === '.md' && /copy|caption|script|final|post/.test(name)) return 1;
    if (['.html', '.htm'].includes(ext)) return isDraft ? 4 : 2;
    if (['.png', '.jpg', '.jpeg', '.webp', '.svg'].includes(ext)) return 3;
    return 5;
  };
  const ranked = [...pool].sort((a, b) => score(a.rel_path) - score(b.rel_path));
  const out: Array<{ name: string; rel_path: string; url: string; size: number }> = [];
  for (const f of ranked.slice(0, maxLinks)) {
    const link = createPresignedShareLink({ relPath: f.rel_path, expiresHours: 168 });
    if (link.ok) {
      out.push({
        name: path.basename(f.rel_path),
        rel_path: f.rel_path,
        url: link.url,
        size: f.size,
      });
    }
  }
  return out;
}

/**
 * One-way safe seed: mirrors eligible files from a local Clients folder (such as Dropbox Clients)
 * into R2 and the Studio Drive SQLite index without modifying or deleting anything in Dropbox.
 */
export async function seedStudioDriveFromFolder(params: {
  sourceDir: string;
  prefix?: string;
  destPrefix?: string;
  maxFiles?: number;
  actor?: string;
}): Promise<{
  ok: boolean;
  uploaded: number;
  skippedExisting: number;
  skippedExcluded: number;
  failed: number;
  errors: string[];
}> {
  const cfg = loadStudioDriveConfig();
  if (!cfg || !cfg.enabled) {
    return {
      ok: false,
      uploaded: 0,
      skippedExisting: 0,
      skippedExcluded: 0,
      failed: 0,
      errors: ['Studio Drive must be configured and enabled before seeding.'],
    };
  }
  const absRoot = path.resolve(params.sourceDir.replace(/^~(?=\/|$)/, os.homedir()));
  if (!fs.existsSync(absRoot)) {
    return {
      ok: false,
      uploaded: 0,
      skippedExisting: 0,
      skippedExcluded: 0,
      failed: 0,
      errors: [`Source folder not found: ${absRoot}`],
    };
  }

  const creds = toR2Creds(cfg);
  const maxFiles = Math.max(1, Math.min(200_000, Number(params.maxFiles ?? 50_000)));
  const maxFileBytes = cfg.max_auto_sync_mb * 1024 * 1024;
  const actor = params.actor || 'hub-seed';

  let uploaded = 0;
  let skippedExisting = 0;
  let skippedExcluded = 0;
  let failed = 0;
  const errors: string[] = [];

  const queue: string[] = [
    params.prefix ? path.join(absRoot, params.prefix.replace(/^\/+/, '')) : absRoot,
  ];
  const candidates: Array<{ abs: string; rel: string }> = [];

  while (queue.length > 0 && candidates.length < maxFiles) {
    const dir = queue.shift()!;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of entries) {
      if (candidates.length >= maxFiles) break;
      const abs = path.join(dir, ent.name);
      if (ent.isSymbolicLink()) continue;
      if (ent.isDirectory()) {
        if (STUDIO_DRIVE_EXCLUDED_SEGMENTS.has(ent.name) || ent.name.startsWith('.')) {
          skippedExcluded++;
          continue;
        }
        queue.push(abs);
        continue;
      }
      if (!ent.isFile()) continue;
      const relSub = path.relative(absRoot, abs).replace(/\\/g, '/');
      const cleanDest = String(params.destPrefix || '').replace(/^\/+|\/+$/g, '');
      const relRaw = cleanDest ? `${cleanDest}/${relSub}` : relSub;
      const rel = normalizeDriveRelPath(relRaw);
      if (!rel) {
        skippedExcluded++;
        continue;
      }
      candidates.push({ abs, rel });
    }
  }

  let cursor = 0;
  const workerCount = 12;
  const runWorker = async () => {
    for (;;) {
      const idx = cursor++;
      if (idx >= candidates.length) return;
      const { abs, rel } = candidates[idx];
      try {
        ensureDownloadedIfNeeded(abs);
        const st = fs.statSync(abs);
        if (st.size > maxFileBytes) {
          skippedExcluded++;
          continue;
        }
        const existing = getStudioDriveFile(rel);
        // Never clobber a newer version already in Studio Drive
        if (existing && !existing.deleted_at && existing.mtime_ms >= st.mtimeMs - 60_000) {
          skippedExisting++;
          continue;
        }
        const sha256 = crypto.createHash('sha256').update(fs.readFileSync(abs)).digest('hex');
        if (existing && !existing.deleted_at && existing.sha256 === sha256) {
          skippedExisting++;
          continue;
        }
        const blobKey = blobKeyForSha256(sha256);
        const alreadyInR2 = hasStudioDriveBlob(sha256) && (await headR2Object(creds, blobKey));
        if (!alreadyInR2) {
          const up = await uploadFileToR2({
            creds,
            key: blobKey,
            absPath: abs,
            contentType: getMimeType(rel),
          });
          if (!up.ok) {
            failed++;
            if (errors.length < 10) errors.push(`${rel}: ${up.error || `HTTP ${up.status}`}`);
            continue;
          }
        }
        upsertStudioDriveFile({
          rel_path: rel,
          sha256,
          size: st.size,
          mime_type: getMimeType(rel),
          sync_mode: 'auto',
          actor,
          mtime_ms: st.mtimeMs,
        });
        uploaded++;
      } catch (err) {
        failed++;
        if (errors.length < 10) {
          errors.push(`${rel}: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    }
  };

  await Promise.all(Array.from({ length: Math.min(workerCount, Math.max(1, candidates.length)) }, () => runWorker()));

  return {
    ok: failed === 0,
    uploaded,
    skippedExisting,
    skippedExcluded,
    failed,
    errors,
  };
}
