import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import {
  getAgentBackupFile,
  listAgentBackupFiles,
  listAgentBackupStatuses,
  listHubBackupSnapshots,
  recordHubBackupSnapshot,
  upsertAgentBackupFile,
  upsertAgentBackupStatus,
} from '../db/index.js';
import type { HubBackupSnapshot, StudioBackupsStatus } from '../../shared/types.js';
import { getMimeType } from './dropbox-preview.js';
import { headR2Object, presignR2Url, uploadFileToR2, type R2Credentials } from './r2-sigv4.js';
import { loadStudioDriveConfig, type StudioDriveConfig } from './studio-drive.js';

const BACKUP_EXCLUDED_SEGMENTS = new Set([
  '.git',
  'node_modules',
  '.cache',
  '__pycache__',
  '.venv',
  'venv',
  '.next',
  '.nuxt',
  '.Trash',
  '_cache',
  '_tmp',
]);

const BACKUP_EXCLUDED_FILES = new Set(['.DS_Store', 'Thumbs.db', 'desktop.ini']);
const BACKUP_EXCLUDED_EXTS = new Set(['.tmp', '.part', '.crdownload', '.wal', '.shm', '.pyc']);
const MAX_AGENT_BACKUP_FILE_BYTES = 2048 * 1024 * 1024; // 2 GB per file (matches Studio Drive, covers large Brain videos)

function toR2Creds(cfg: StudioDriveConfig): R2Credentials {
  return {
    accountId: cfg.account_id,
    bucket: cfg.bucket,
    accessKeyId: cfg.access_key_id,
    secretAccessKey: cfg.secret_access_key,
    endpointUrl: cfg.endpoint_url || undefined,
  };
}

export function normalizeAgentBackupId(raw: string): string | null {
  const clean = String(raw || '').trim().toLowerCase();
  return /^[a-z0-9][a-z0-9_-]{0,31}$/.test(clean) ? clean : null;
}

export function normalizeBackupRelPath(raw: string): string | null {
  const norm = String(raw || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  if (!norm || norm.includes('\0')) return null;
  const parts = norm.split('/').filter(Boolean);
  if (parts.length === 0) return null;
  for (const seg of parts) {
    if (seg === '.' || seg === '..') return null;
    if (BACKUP_EXCLUDED_SEGMENTS.has(seg)) return null;
  }
  const base = parts[parts.length - 1];
  if (BACKUP_EXCLUDED_FILES.has(base) || base.startsWith('._') || base.startsWith('~$')) {
    return null;
  }
  const ext = path.extname(base).toLowerCase();
  if (BACKUP_EXCLUDED_EXTS.has(ext)) return null;
  return parts.join('/');
}

export function agentBackupR2Key(agentId: string, relPath: string): string {
  return `backups/agents/${agentId}/${relPath}`;
}

export async function presignAgentBackupUpload(params: {
  agentId: string;
  relPath: string;
  sha256: string;
  size: number;
}): Promise<
  | { ok: true; alreadyExists: true; relPath: string; r2Key: string }
  | { ok: true; alreadyExists: false; relPath: string; r2Key: string; uploadUrl: string; contentType: string }
  | { ok: false; error: string }
> {
  const cfg = loadStudioDriveConfig();
  if (!cfg) return { ok: false, error: 'Studio Drive R2 is not configured yet.' };
  const agentId = normalizeAgentBackupId(params.agentId);
  if (!agentId) return { ok: false, error: 'Invalid agent ID.' };
  const relPath = normalizeBackupRelPath(params.relPath);
  if (!relPath) return { ok: false, error: 'Excluded or invalid backup path.' };
  const sha = String(params.sha256 || '').trim().toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(sha)) return { ok: false, error: 'Invalid sha256 digest.' };
  if (params.size > MAX_AGENT_BACKUP_FILE_BYTES) {
    return { ok: false, error: 'File exceeds 2 GB per-file backup limit.' };
  }

  const r2Key = agentBackupR2Key(agentId, relPath);
  const creds = toR2Creds(cfg);
  const existing = getAgentBackupFile(agentId, relPath);
  if (existing && existing.sha256 === sha && (await headR2Object(creds, r2Key))) {
    return { ok: true, alreadyExists: true, relPath, r2Key };
  }

  const contentType = getMimeType(relPath);
  const uploadUrl = presignR2Url({
    creds,
    method: 'PUT',
    key: r2Key,
    expiresSeconds: 1800,
    contentType,
  });
  return { ok: true, alreadyExists: false, relPath, r2Key, uploadUrl, contentType };
}

export function commitAgentBackupFile(params: {
  agentId: string;
  relPath: string;
  sha256: string;
  size: number;
  mtimeMs: number;
}): { ok: true; relPath: string; r2Key: string } | { ok: false; error: string } {
  const agentId = normalizeAgentBackupId(params.agentId);
  if (!agentId) return { ok: false, error: 'Invalid agent ID.' };
  const relPath = normalizeBackupRelPath(params.relPath);
  if (!relPath) return { ok: false, error: 'Excluded or invalid backup path.' };
  const sha = String(params.sha256 || '').trim().toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(sha)) return { ok: false, error: 'Invalid sha256 digest.' };
  const r2Key = agentBackupR2Key(agentId, relPath);
  upsertAgentBackupFile({
    agent_id: agentId,
    rel_path: relPath,
    r2_key: r2Key,
    sha256: sha,
    size: params.size,
    mtime_ms: params.mtimeMs,
  });
  return { ok: true, relPath, r2Key };
}

export function recordAgentBackupStatus(params: {
  agentId: string;
  sourceDir: string;
  fileCount: number;
  totalBytes: number;
  uploadedLastRun: number;
  includesPrivate?: boolean;
  lastError?: string | null;
}) {
  const agentId = normalizeAgentBackupId(params.agentId);
  if (!agentId) return null;
  return upsertAgentBackupStatus({
    agent_id: agentId,
    source_dir: params.sourceDir,
    file_count: params.fileCount,
    total_bytes: params.totalBytes,
    uploaded_last_run: params.uploadedLastRun,
    includes_private: params.includesPrivate !== false,
    last_error: params.lastError ?? null,
  });
}

export function getStudioBackupsStatus(): StudioBackupsStatus {
  const cfg = loadStudioDriveConfig();
  return {
    configured: Boolean(cfg),
    bucket: cfg?.bucket || '',
    agents: listAgentBackupStatuses(),
    hub_snapshots: listHubBackupSnapshots(10),
  };
}

export function createAgentRestoreManifest(agentIdRaw: string):
  | { ok: true; agentId: string; fileCount: number; files: Array<{ relPath: string; sha256: string; size: number; downloadUrl: string }> }
  | { ok: false; error: string } {
  const cfg = loadStudioDriveConfig();
  if (!cfg) return { ok: false, error: 'Studio Drive R2 is not configured.' };
  const agentId = normalizeAgentBackupId(agentIdRaw);
  if (!agentId) return { ok: false, error: 'Invalid agent ID.' };
  const creds = toR2Creds(cfg);
  const rows = listAgentBackupFiles(agentId);
  const files = rows.map((r) => ({
    relPath: r.rel_path,
    sha256: r.sha256,
    size: r.size,
    downloadUrl: presignR2Url({
      creds,
      method: 'GET',
      key: r.r2_key,
      expiresSeconds: 3600,
    }),
  }));
  return { ok: true, agentId, fileCount: files.length, files };
}

export function getLatestHubBackupDownloadUrl():
  | { ok: true; snapshot: HubBackupSnapshot; downloadUrl: string }
  | { ok: false; error: string } {
  const cfg = loadStudioDriveConfig();
  if (!cfg) return { ok: false, error: 'Studio Drive R2 is not configured.' };
  const snaps = listHubBackupSnapshots(1);
  if (snaps.length === 0) return { ok: false, error: 'No hub database backup exists yet.' };
  const latest = snaps[0];
  const downloadUrl = presignR2Url({
    creds: toR2Creds(cfg),
    method: 'GET',
    key: latest.r2_key,
    expiresSeconds: 3600,
    responseContentDisposition: `attachment; filename="${path.basename(latest.r2_key)}"`,
  });
  return { ok: true, snapshot: latest, downloadUrl };
}

export async function runHubDatabaseBackup(): Promise<
  { ok: true; snapshot: HubBackupSnapshot } | { ok: false; error: string }
> {
  const cfg = loadStudioDriveConfig();
  if (!cfg) return { ok: false, error: 'Studio Drive R2 is not configured.' };

  const dataDir = process.env.RELAY_DATA_DIR || path.resolve(process.cwd(), 'data');
  const dbPath = path.join(dataDir, 'relay.db');
  if (!fs.existsSync(dbPath)) return { ok: false, error: `Relay database not found at ${dbPath}` };

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-hub-backup-'));
  const snapDbPath = path.join(tmpDir, 'relay.db');
  const gzPath = path.join(tmpDir, 'relay.db.gz');

  try {
    // Use SQLite online .backup so WAL-mode concurrent readers/writers stay 100% safe and consistent
    try {
      execFileSync('sqlite3', [dbPath, `.backup '${snapDbPath.replace(/'/g, "''")}'`], {
        timeout: 30_000,
      });
    } catch {
      // Fallback copy if sqlite3 CLI unavailable
      fs.copyFileSync(dbPath, snapDbPath);
    }

    const rawBytes = fs.readFileSync(snapDbPath);
    const gzBytes = zlib.gzipSync(rawBytes, { level: 6 });
    fs.writeFileSync(gzPath, gzBytes);
    const sha256 = crypto.createHash('sha256').update(gzBytes).digest('hex');

    const dateTag = new Date().toISOString().slice(0, 10);
    const datedKey = `backups/hub/relay-${dateTag}.db.gz`;
    const latestKey = 'backups/hub/latest.db.gz';
    const creds = toR2Creds(cfg);

    const upDated = await uploadFileToR2({
      creds,
      key: datedKey,
      absPath: gzPath,
      contentType: 'application/gzip',
    });
    if (!upDated.ok) {
      return { ok: false, error: `R2 upload failed: ${upDated.error || `HTTP ${upDated.status}`}` };
    }
    await uploadFileToR2({
      creds,
      key: latestKey,
      absPath: gzPath,
      contentType: 'application/gzip',
    });

    const snapshot = recordHubBackupSnapshot({
      r2_key: datedKey,
      size_bytes: gzBytes.length,
      sha256,
    });
    return { ok: true, snapshot };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

let hubBackupTimer: ReturnType<typeof setInterval> | null = null;

export function startDailyHubBackupScheduler(): void {
  if (hubBackupTimer) return;
  const checkAndRun = async () => {
    const cfg = loadStudioDriveConfig();
    if (!cfg) return;
    const latest = listHubBackupSnapshots(1)[0];
    if (latest) {
      const ageMs = Date.now() - new Date(latest.created_at).getTime();
      if (ageMs < 20 * 3600 * 1000) return; // already backed up within last 20h
    }
    const res = await runHubDatabaseBackup();
    if (res.ok) {
      console.log(
        `[backups] Hub DB snapshot uploaded -> ${res.snapshot.r2_key} (${(res.snapshot.size_bytes / 1024).toFixed(1)} KB)`
      );
    } else {
      console.error(`[backups] Hub DB snapshot failed: ${res.error}`);
    }
  };
  setTimeout(() => void checkAndRun(), 60_000);
  hubBackupTimer = setInterval(() => void checkAndRun(), 6 * 3600 * 1000);
}
