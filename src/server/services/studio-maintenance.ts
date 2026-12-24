import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  createNeedsYouItem,
  listAgents,
  listNeedsYouItems,
  listProjects,
  logActivity,
  UPLOADS_DIR,
} from '../db/index.js';
import { eventBus } from './event-bus.js';
import { workerHub } from './worker-hub.js';

const DAY_MS = 24 * 3600 * 1000;
const UUID_DIR_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface MaintenanceSummary {
  uploadsRemoved: number;
  uploadsFreedBytes: number;
  transcriptsRemoved: number;
  transcriptsFreedBytes: number;
  tempRemoved: number;
  tempFreedBytes: number;
  logsRotated: number;
  packagePruned: boolean;
}

function safeStat(p: string): fs.Stats | null {
  try {
    return fs.lstatSync(p);
  } catch {
    return null;
  }
}

function dirSizeBytes(dirPath: string): number {
  let total = 0;
  const stack = [dirPath];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(cur, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of entries) {
      if (ent.isSymbolicLink()) continue;
      const full = path.join(cur, ent.name);
      if (ent.isDirectory()) {
        stack.push(full);
      } else if (ent.isFile()) {
        const st = safeStat(full);
        if (st) total += st.size;
      }
    }
  }
  return total;
}

function pruneFilesOlderThan(
  rootDir: string,
  cutoffMs: number,
  opts?: { matchExt?: string; skipDirNames?: Set<string>; removeEmptyDirs?: boolean }
): { count: number; bytes: number } {
  let count = 0;
  let bytes = 0;
  if (!fs.existsSync(rootDir)) return { count, bytes };
  const skip = opts?.skipDirNames || new Set<string>();
  const walk = (dir: string, isRoot: boolean): boolean => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return false;
    }
    let remaining = 0;
    for (const ent of entries) {
      if (ent.isSymbolicLink()) {
        remaining++;
        continue;
      }
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        if (skip.has(ent.name.toLowerCase())) {
          remaining++;
          continue;
        }
        const emptied = walk(full, false);
        if (emptied && opts?.removeEmptyDirs) {
          try {
            fs.rmdirSync(full);
          } catch {
            remaining++;
          }
        } else {
          remaining++;
        }
      } else if (ent.isFile()) {
        if (opts?.matchExt && !ent.name.endsWith(opts.matchExt)) {
          remaining++;
          continue;
        }
        const st = safeStat(full);
        if (st && st.mtimeMs < cutoffMs) {
          try {
            fs.unlinkSync(full);
            count++;
            bytes += st.size;
          } catch {
            remaining++;
          }
        } else {
          remaining++;
        }
      } else {
        remaining++;
      }
    }
    return !isRoot && remaining === 0;
  };
  walk(rootDir, true);
  return { count, bytes };
}

function capLogFile(logPath: string, maxBytes = 5 * 1024 * 1024): boolean {
  const st = safeStat(logPath);
  if (!st || !st.isFile() || st.size <= maxBytes) return false;
  try {
    const keepBytes = Math.min(st.size, 512 * 1024);
    const fd = fs.openSync(logPath, 'r');
    const buf = Buffer.alloc(keepBytes);
    try {
      fs.readSync(fd, buf, 0, keepBytes, st.size - keepBytes);
    } finally {
      fs.closeSync(fd);
    }
    fs.writeFileSync(`${logPath}.1`, buf);
    fs.truncateSync(logPath, 0);
    return true;
  } catch {
    return false;
  }
}

export function pruneOldHubUploads(maxAgeDays = 30): { count: number; bytes: number } {
  let count = 0;
  let bytes = 0;
  if (!fs.existsSync(UPLOADS_DIR)) return { count, bytes };
  const cutoffMs = Date.now() - maxAgeDays * DAY_MS;

  // Keep any upload referenced by a non-completed/non-cancelled project
  const activeUploadRefs = new Set<string>();
  try {
    for (const p of listProjects()) {
      if (p.state === 'completed' || p.state === 'failed') continue;
      for (const att of p.attachments || []) {
        const raw = typeof att === 'string' ? att : JSON.stringify(att);
        const matches = raw.match(/[0-9]{10,}_[a-z0-9_.-]+/gi) || [];
        for (const m of matches) activeUploadRefs.add(m);
      }
    }
  } catch {}

  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(UPLOADS_DIR, { withFileTypes: true });
  } catch {
    return { count, bytes };
  }
  for (const ent of entries) {
    if (!ent.isFile() || ent.isSymbolicLink()) continue;
    if (activeUploadRefs.has(ent.name)) continue;
    const full = path.join(UPLOADS_DIR, ent.name);
    const st = safeStat(full);
    if (!st || st.mtimeMs >= cutoffMs) continue;
    try {
      fs.unlinkSync(full);
      count++;
      bytes += st.size;
    } catch {}
  }
  return { count, bytes };
}

function pruneLocalHubAiCaches(maxAgeDays = 30): {
  transcriptsRemoved: number;
  transcriptsFreedBytes: number;
  tempRemoved: number;
  tempFreedBytes: number;
} {
  const home = os.homedir();
  const cutoffMs = Date.now() - maxAgeDays * DAY_MS;
  const tempCutoffMs = Date.now() - 7 * DAY_MS;
  let transcriptsRemoved = 0;
  let transcriptsFreedBytes = 0;
  let tempRemoved = 0;
  let tempFreedBytes = 0;

  // 1. ~/.claude/projects/*/*.jsonl and UUID session folders (NEVER touch memory/ or MEMORY.md)
  const claudeProjects = path.join(home, '.claude', 'projects');
  if (fs.existsSync(claudeProjects)) {
    try {
      for (const projEnt of fs.readdirSync(claudeProjects, { withFileTypes: true })) {
        if (!projEnt.isDirectory() || projEnt.isSymbolicLink()) continue;
        const projDir = path.join(claudeProjects, projEnt.name);
        let items: fs.Dirent[];
        try {
          items = fs.readdirSync(projDir, { withFileTypes: true });
        } catch {
          continue;
        }
        for (const item of items) {
          if (item.isSymbolicLink()) continue;
          const lower = item.name.toLowerCase();
          if (lower === 'memory' || lower === 'memory.md') continue;
          const full = path.join(projDir, item.name);
          const st = safeStat(full);
          if (!st || st.mtimeMs >= cutoffMs) continue;
          if (item.isFile() && item.name.endsWith('.jsonl')) {
            try {
              fs.unlinkSync(full);
              transcriptsRemoved++;
              transcriptsFreedBytes += st.size;
            } catch {}
          } else if (item.isDirectory() && UUID_DIR_RE.test(item.name)) {
            const sz = dirSizeBytes(full);
            try {
              fs.rmSync(full, { recursive: true, force: true });
              transcriptsRemoved++;
              transcriptsFreedBytes += sz;
            } catch {}
          }
        }
      }
    } catch {}
  }

  // 2. ~/.codex/sessions (older than maxAgeDays)
  const codexRes = pruneFilesOlderThan(path.join(home, '.codex', 'sessions'), cutoffMs, {
    removeEmptyDirs: true,
  });
  transcriptsRemoved += codexRes.count;
  transcriptsFreedBytes += codexRes.bytes;

  // 3. ~/.gemini/antigravity-cli/{conversations,log} (NEVER touch ~/.gemini/antigravity/conversations desktop chats)
  for (const rel of ['conversations', 'log']) {
    const agyRes = pruneFilesOlderThan(path.join(home, '.gemini', 'antigravity-cli', rel), cutoffMs, {
      removeEmptyDirs: true,
    });
    transcriptsRemoved += agyRes.count;
    transcriptsFreedBytes += agyRes.bytes;
  }

  // 4. /tmp/video-render-* older than 7 days
  try {
    for (const ent of fs.readdirSync('/tmp', { withFileTypes: true })) {
      if (!ent.name.startsWith('video-render-')) continue;
      const full = path.join('/tmp', ent.name);
      const st = safeStat(full);
      if (!st || st.mtimeMs >= tempCutoffMs) continue;
      const sz = ent.isDirectory() ? dirSizeBytes(full) : st.size;
      try {
        fs.rmSync(full, { recursive: true, force: true });
        tempRemoved++;
        tempFreedBytes += sz;
      } catch {}
    }
  } catch {}

  return { transcriptsRemoved, transcriptsFreedBytes, tempRemoved, tempFreedBytes };
}

function runCommandAsync(bin: string, args: string[], timeoutMs = 60_000): Promise<boolean> {
  return new Promise((resolve) => {
    if (!fs.existsSync(bin)) {
      resolve(false);
      return;
    }
    execFile(bin, args, { timeout: timeoutMs }, (err) => {
      resolve(!err);
    });
  });
}

let lastPackagePruneMs = 0;

export async function runHubMaintenancePass(): Promise<MaintenanceSummary> {
  const up = pruneOldHubUploads(30);
  const ai = pruneLocalHubAiCaches(30);
  const home = os.homedir();
  const logPaths = [
    path.join(home, 'Library', 'Logs', 'relay-orchestrator.log'),
    path.join(home, 'Library', 'Logs', 'relay-orchestrator.err.log'),
    path.join(home, '.relay-hub-drive', 'drive.log'),
  ];
  let logsRotated = 0;
  for (const lp of logPaths) {
    if (capLogFile(lp)) logsRotated++;
  }

  let packagePruned = false;
  if (Date.now() - lastPackagePruneMs >= 14 * DAY_MS) {
    lastPackagePruneMs = Date.now();
    const pnpmCands = [
      path.join(home, '.nvm', 'versions', 'node', process.version, 'bin', 'pnpm'),
      '/opt/homebrew/bin/pnpm',
      '/usr/local/bin/pnpm',
    ];
    for (const p of pnpmCands) {
      if (await runCommandAsync(p, ['store', 'prune'])) {
        packagePruned = true;
        break;
      }
    }
    const brewCands = ['/opt/homebrew/bin/brew', '/usr/local/bin/brew'];
    for (const b of brewCands) {
      if (await runCommandAsync(b, ['cleanup', '--prune=14'])) {
        packagePruned = true;
        break;
      }
    }
  }

  const totalBytes = up.bytes + ai.transcriptsFreedBytes + ai.tempFreedBytes;
  if (totalBytes > 0 || logsRotated > 0) {
    const mb = (totalBytes / 1e6).toFixed(1);
    const msg = `Hub maintenance freed ${mb} MB (uploads: ${up.count}, transcripts: ${ai.transcriptsRemoved}, temp: ${ai.tempRemoved}, logs rotated: ${logsRotated}).`;
    console.log(`[maintenance] ${msg}`);
    logActivity('orchestrator', 'maintenance.cleanup', msg, null, {
      uploads: up.count,
      transcripts: ai.transcriptsRemoved,
      temp: ai.tempRemoved,
      logsRotated,
      freedBytes: totalBytes,
    });
  }

  return {
    uploadsRemoved: up.count,
    uploadsFreedBytes: up.bytes,
    transcriptsRemoved: ai.transcriptsRemoved,
    transcriptsFreedBytes: ai.transcriptsFreedBytes,
    tempRemoved: ai.tempRemoved,
    tempFreedBytes: ai.tempFreedBytes,
    logsRotated,
    packagePruned,
  };
}

const lowDiskAlertedAt = new Map<string, number>();

function readLocalBootSsd(): { freeGb: number | null; totalGb: number | null; freePct: number | null } {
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

export function checkFleetLowDiskSpace(thresholdPct = 15): number {
  const checks: Array<{ key: string; name: string; freeGb: number; totalGb: number; freePct: number }> = [];
  const allTel = workerHub.getAllAgentTelemetry();
  for (const a of listAgents()) {
    const tel = allTel[a.id.toLowerCase()];
    const dh = tel?.diskHealth;
    if (
      dh &&
      typeof dh.freePct === 'number' &&
      typeof dh.freeGb === 'number' &&
      typeof dh.totalGb === 'number'
    ) {
      checks.push({
        key: a.id.toLowerCase(),
        name: a.machine_name || a.name || a.id,
        freeGb: dh.freeGb,
        totalGb: dh.totalGb,
        freePct: dh.freePct,
      });
    }
  }
  const hubSsd = readLocalBootSsd();
  if (
    typeof hubSsd.freePct === 'number' &&
    typeof hubSsd.freeGb === 'number' &&
    typeof hubSsd.totalGb === 'number'
  ) {
    checks.push({
      key: 'hub',
      name: 'M2 Pro (Hub)',
      freeGb: hubSsd.freeGb,
      totalGb: hubSsd.totalGb,
      freePct: hubSsd.freePct,
    });
  }

  const waiting = listNeedsYouItems({ state: 'waiting', limit: 100 }).items;
  let alerted = 0;
  const now = Date.now();
  for (const c of checks) {
    if (c.freePct >= thresholdPct) continue;
    const prev = lowDiskAlertedAt.get(c.key) || 0;
    if (now - prev < DAY_MS) continue;
    const alreadyOpen = waiting.some(
      (it) =>
        typeof it.title === 'string' &&
        it.title.startsWith(`Low SSD space on ${c.name}`)
    );
    if (alreadyOpen) {
      lowDiskAlertedAt.set(c.key, now);
      continue;
    }
    const item = createNeedsYouItem({
      project_id: null,
      stage_id: null,
      kind: 'agent_ask',
      title: `Low SSD space on ${c.name}: ${c.freeGb}/${c.totalGb} GB free (${c.freePct}%)`,
      body: `${c.name} dropped below ${thresholdPct}% free boot SSD space (${c.freeGb} GB of ${c.totalGb} GB free).\n\nKeep at least 20% free to avoid macOS slowdowns and extra SSD wear. Check Studio › Usage & Spend for all Macs.`,
      risk: 'medium',
      machine: c.name,
      options: [
        { id: 'ack', label: 'Got it — dismiss', style: 'primary' },
      ],
      expires_at: new Date(now + 72 * 3600 * 1000).toISOString(),
      meta: {
        low_disk_alert: true,
        mac_key: c.key,
        free_pct: c.freePct,
        wake_agent: false,
      },
    });
    lowDiskAlertedAt.set(c.key, now);
    eventBus.publish({ type: 'item.updated', itemId: item.id });
    alerted++;
  }
  return alerted;
}

let maintenanceStarted = false;

export function startStudioMaintenanceScheduler(): void {
  if (maintenanceStarted) return;
  maintenanceStarted = true;
  setTimeout(() => void checkFleetLowDiskSpace(15), 3 * 60_000);
  setInterval(() => void checkFleetLowDiskSpace(15), 6 * 3600_000);
  setTimeout(() => void runHubMaintenancePass(), 5 * 60_000);
  setInterval(() => void runHubMaintenancePass(), DAY_MS);
}
