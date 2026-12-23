import type { WebSocket } from 'ws';
import crypto from 'node:crypto';
import os from 'node:os';
import { getAgent, getSettings, listAgents, nowIso, updateAgent } from '../db/index.js';
import { eventBus } from './event-bus.js';
import {
  getStudioDriveStatus,
  isRelayUsingStudioDrive,
  resolveStudioDriveClientsDir,
} from './studio-drive.js';
import type {
  AgentRecord,
  ItemOptionInput,
  StageArtifact,
  StageUsageMetrics,
} from '../../shared/types.js';

export interface WorkerDispatchPayload {
  taskId: string;
  kind: 'stage' | 'chat';
  agentId: string;
  projectId?: string | null;
  stageId?: string | null;
  prompt: string;
  context: Record<string, unknown>;
  providerHint?: 'anthropic' | 'gemini' | 'openai' | null;
  modelHint?: string | null;
  resourceLocks?: string[];
}

export interface WorkerUploadedFile {
  file_id: string;
  name: string;
  size: number;
  sha256: string;
  mime_type?: string;
}

export interface TaskCallbacks {
  onProgress: (chunk: string) => void;
  onComplete: (result: {
    summary: string;
    artifacts: StageArtifact[];
    rawOutput?: string;
    files?: WorkerUploadedFile[];
    usage?: StageUsageMetrics | null;
    reviewEvidence?: string;
  }) => void;
  onError: (error: string, exitCode?: number | null) => void;
  onAsk?: (ask: {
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
  }) => void;
}

export interface TaskProbeResult {
  taskId: string;
  state: 'running' | 'queued' | 'missing';
  pid?: number | null;
  alive: boolean;
  cpuPct?: number | null;
  childCommands?: string[];
}

export interface WorkerPlanUsage {
  weeklyPct: number | null;
  fiveHourPct: number | null;
  resetsAt: string | null;
  status: string | null;
  updatedAt: string | null;
}

export interface WorkerDiskHealth {
  freeGb: number | null;
  totalGb: number | null;
  freePct: number | null;
  wearPct: number | null;
  tbw: number | null;
}

export interface WorkerProviderAccounts {
  claude: string | null;
  codex: string | null;
  gemini: string | null;
}

export interface WorkerTelemetry {
  availableRamMb: number | null;
  activeStages: number;
  maxConcurrentStages: number;
  heldLocks: string[];
  workerRuntime?: 'node' | 'python' | null;
  planUsage?: WorkerPlanUsage | null;
  diskHealth?: WorkerDiskHealth | null;
  providerAccounts?: WorkerProviderAccounts | null;
  updatedAt: number;
}

interface ActiveTask {
  taskId: string;
  kind: 'stage' | 'chat';
  agentId: string;
  stageId?: string | null;
  resourceLocks: string[];
  lastActivityAt: number;
  callbacks: TaskCallbacks;
  cancelLocal?: () => void;
}

class WorkerHub {
  private sockets = new Map<string, WebSocket>();
  private aliveSockets = new WeakMap<WebSocket, boolean>();
  private activeTasks = new Map<string, ActiveTask>();
  private agentTelemetry = new Map<string, WorkerTelemetry>();
  private lastHeartbeatDbWrite = new Map<string, number>();
  private pendingProbes = new Map<string, { resolve: (res: TaskProbeResult | null) => void; timer: NodeJS.Timeout }>();
  private simulatedAgents = new Set<string>();
  private agentConnectedListeners = new Set<(agentId: string) => void>();
  private livenessTimer: ReturnType<typeof setInterval> | null = null;

  isConnected(agentId: string): boolean {
    const ws = this.sockets.get(agentId);
    return Boolean(ws && ws.readyState === 1);
  }

  hasActiveTaskForStage(stageId: string): boolean {
    for (const task of this.activeTasks.values()) {
      if (task.stageId === stageId) return true;
    }
    return false;
  }

  private syncAgentBusyState(agentId: string): void {
    let remainingTaskId: string | null = null;
    for (const task of this.activeTasks.values()) {
      if (task.agentId === agentId) {
        remainingTaskId = task.taskId;
        if (task.kind === 'stage') break;
      }
    }
    const connected = this.isConnected(agentId) || this.isSimulated(agentId);
    updateAgent(agentId, {
      status: remainingTaskId ? 'busy' : connected ? 'online' : 'offline',
      active_task_id: remainingTaskId,
      last_seen_at: nowIso(),
    });
  }

  hasActiveTaskForAgent(agentId: string): boolean {
    for (const task of this.activeTasks.values()) {
      if (task.agentId === agentId) return true;
    }
    return false;
  }

  getActiveStageCountForAgent(agentId: string): number {
    const target = agentId.toLowerCase();
    let count = 0;
    for (const task of this.activeTasks.values()) {
      if (task.agentId.toLowerCase() === target && task.kind === 'stage') count++;
    }
    return count;
  }

  getActiveLocksForAgent(agentId: string): string[] {
    const target = agentId.toLowerCase();
    const locks = new Set<string>();
    for (const task of this.activeTasks.values()) {
      if (task.agentId.toLowerCase() === target && task.kind === 'stage') {
        for (const lock of task.resourceLocks || []) locks.add(lock);
      }
    }
    const telemetry = this.agentTelemetry.get(target);
    if (telemetry && Date.now() - telemetry.updatedAt < 45_000) {
      for (const lock of telemetry.heldLocks || []) locks.add(lock);
    }
    return Array.from(locks);
  }

  getAgentTelemetry(agentId: string): WorkerTelemetry | null {
    const t = this.agentTelemetry.get(agentId.toLowerCase()) || null;
    if (!t || Date.now() - t.updatedAt > 60_000) return null;
    return t;
  }

  getAllAgentTelemetry(): Record<string, WorkerTelemetry & { connected: boolean }> {
    const out: Record<string, WorkerTelemetry & { connected: boolean }> = {};
    for (const [id, t] of this.agentTelemetry.entries()) {
      out[id] = {
        ...t,
        connected: this.isConnected(id),
      };
    }
    return out;
  }

  pushAgentConfig(agentId: string, maxConcurrentStages: number): void {
    const ws = this.sockets.get(agentId.toLowerCase());
    if (ws && ws.readyState === 1) {
      try {
        ws.send(
          JSON.stringify({
            type: 'config.update',
            maxConcurrentStages: Math.max(1, Math.min(4, Number(maxConcurrentStages) || 1)),
          })
        );
      } catch {
        // ignore send failure
      }
    }
  }

  broadcastDriveChanged(seq: number, relPath: string, excludeAgentId?: string): void {
    const skip = excludeAgentId ? excludeAgentId.toLowerCase() : '';
    const msg = JSON.stringify({ type: 'drive.changed', seq, relPath });
    for (const [agentId, ws] of this.sockets.entries()) {
      if (skip && agentId.toLowerCase() === skip) continue;
      if (ws.readyState === 1) {
        try {
          ws.send(msg);
        } catch {
          // ignore send failure
        }
      }
    }
  }

  broadcastBackupNow(): void {
    const msg = JSON.stringify({ type: 'backup.now' });
    for (const ws of this.sockets.values()) {
      if (ws.readyState === 1) {
        try {
          ws.send(msg);
        } catch {
          // ignore send failure
        }
      }
    }
  }

  broadcastDriveConfig(
    enabled: boolean,
    rootDir: string,
    maxAutoSyncMb: number,
    clientsDirOverride?: string | null
  ): void {
    const effectiveClientsOverride =
      clientsDirOverride !== undefined
        ? clientsDirOverride
        : isRelayUsingStudioDrive()
          ? resolveStudioDriveClientsDir(rootDir)
          : null;
    const msg = JSON.stringify({
      type: 'drive.config',
      enabled,
      rootDir,
      maxAutoSyncMb,
      clientsDirOverride: effectiveClientsOverride,
    });
    for (const ws of this.sockets.values()) {
      if (ws.readyState === 1) {
        try {
          ws.send(msg);
        } catch {
          // ignore send failure
        }
      }
    }
  }

  getActiveTaskForStage(stageId: string): { taskId: string; agentId: string; lastActivityAt: number } | null {
    for (const task of this.activeTasks.values()) {
      if (task.stageId === stageId) {
        return { taskId: task.taskId, agentId: task.agentId, lastActivityAt: task.lastActivityAt };
      }
    }
    return null;
  }

  touchTaskActivity(taskId: string): void {
    const task = this.activeTasks.get(taskId);
    if (task) {
      task.lastActivityAt = Date.now();
    }
  }

  probeTask(agentId: string, taskId: string, timeoutMs = 6_000): Promise<TaskProbeResult | null> {
    const ws = this.sockets.get(agentId);
    if (!ws || ws.readyState !== 1) return Promise.resolve(null);
    const probeId = `prb_${crypto.randomBytes(6).toString('hex')}`;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.pendingProbes.delete(probeId);
        resolve(null);
      }, timeoutMs);
      this.pendingProbes.set(probeId, { resolve, timer });
      try {
        ws.send(JSON.stringify({ type: 'task.ping', probeId, taskId }));
      } catch {
        clearTimeout(timer);
        this.pendingProbes.delete(probeId);
        resolve(null);
      }
    });
  }

  cancelStageTasks(stageId: string): number {
    let canceled = 0;
    for (const [taskId, task] of this.activeTasks.entries()) {
      if (task.stageId !== stageId) continue;
      this.activeTasks.delete(taskId);
      canceled++;
      try {
        task.cancelLocal?.();
      } catch {
        // ignore
      }
      const ws = this.sockets.get(task.agentId);
      if (ws && ws.readyState === 1) {
        try {
          ws.send(JSON.stringify({ type: 'task.cancel', taskId }));
        } catch {
          // ignore
        }
      }
      if (!this.hasActiveTaskForAgent(task.agentId)) {
        updateAgent(task.agentId, { status: 'online', active_task_id: null, last_seen_at: nowIso() });
        eventBus.publish({ type: 'agent.updated', agentId: task.agentId });
      }
    }
    return canceled;
  }

  onAgentConnected(listener: (agentId: string) => void): () => void {
    this.agentConnectedListeners.add(listener);
    return () => {
      this.agentConnectedListeners.delete(listener);
    };
  }

  startSocketLivenessSweep(intervalMs = 30_000): void {
    if (this.livenessTimer) return;
    this.livenessTimer = setInterval(() => {
      for (const [agentId, ws] of this.sockets.entries()) {
        if (ws.readyState !== 1) continue;
        if (this.aliveSockets.get(ws) === false) {
          console.warn(`[worker-hub] Terminating unresponsive socket for '${agentId}' after missed ping`);
          try {
            ws.terminate();
          } catch {
            // ignore
          }
          continue;
        }
        this.aliveSockets.set(ws, false);
        try {
          ws.ping();
        } catch {
          try {
            ws.terminate();
          } catch {
            // ignore
          }
        }
      }
      this.enforceHeartbeatTimeouts();
    }, intervalMs);
  }

  isSimulated(agentId: string): boolean {
    return this.simulatedAgents.has(agentId);
  }

  getSimulatedAgentIds(): string[] {
    return Array.from(this.simulatedAgents);
  }

  setSimulated(agentId: string, enabled: boolean): void {
    const agent = getAgent(agentId);
    if (!agent) return;
    if (enabled) {
      this.simulatedAgents.add(agentId);
      if (!this.isConnected(agentId)) {
        // Item #13: Keep friendly Mac name; do not overwrite with raw hostname + (sim)
        updateAgent(agentId, {
          status: 'online',
          last_seen_at: nowIso(),
        });
        eventBus.publish({ type: 'agent.updated', agentId });
      }
    } else {
      this.simulatedAgents.delete(agentId);
      if (!this.isConnected(agentId)) {
        updateAgent(agentId, { status: 'offline', active_task_id: null });
        eventBus.publish({ type: 'agent.updated', agentId });
      }
    }
  }

  enforceHeartbeatTimeouts(): void {
    const cutoff = Date.now() - 90_000;
    for (const a of listAgents()) {
      if (a.status === 'offline') continue;
      if (a.run_on_hub && a.machine_name === 'This Mac') continue;
      if (this.isSimulated(a.id) || this.isConnected(a.id)) continue;
      const last = a.last_seen_at ? new Date(a.last_seen_at).getTime() : 0;
      if (!last || last < cutoff) {
        updateAgent(a.id, { status: 'offline', active_task_id: null });
        eventBus.publish({ type: 'agent.updated', agentId: a.id });
      }
    }
  }

  setAllSimulated(enabled: boolean): void {
    for (const a of listAgents()) {
      this.setSimulated(a.id, enabled);
    }
  }

  handleSocket(ws: WebSocket): void {
    let boundAgentId: string | null = null;
    this.aliveSockets.set(ws, true);

    ws.on('pong', () => {
      this.aliveSockets.set(ws, true);
      if (boundAgentId) {
        const nowMs = Date.now();
        const prevWriteMs = this.lastHeartbeatDbWrite.get(boundAgentId) || 0;
        if (nowMs - prevWriteMs >= 5 * 60_000) {
          updateAgent(boundAgentId, { last_seen_at: nowIso() });
          this.lastHeartbeatDbWrite.set(boundAgentId, nowMs);
        }
      }
    });

    ws.on('message', (raw) => {
      this.aliveSockets.set(ws, true);
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(raw.toString());
      } catch {
        return;
      }

      const type = String(msg.type || '');

      if (type === 'register') {
        const settings = getSettings();
        const expected = settings.worker_token || '';
        const provided = typeof msg.token === 'string' ? msg.token : '';
        const tokenValid =
          Boolean(expected) &&
          provided.length === expected.length &&
          crypto.timingSafeEqual(Buffer.from(provided), Buffer.from(expected));
        if (!tokenValid) {
          ws.send(JSON.stringify({ type: 'error', error: 'Invalid worker token' }));
          ws.close();
          return;
        }
        const agentId = String(msg.agentId || '').toLowerCase();
        const agent = getAgent(agentId);
        if (!agent) {
          ws.send(JSON.stringify({ type: 'error', error: `Unknown agent '${agentId}'` }));
          ws.close();
          return;
        }
        boundAgentId = agentId;
        const previousWs = this.sockets.get(agentId);
        if (previousWs && previousWs !== ws) {
          try {
            previousWs.terminate();
          } catch {
            // ignore
          }
        }
        // Any task tied to an earlier connection for this agent cannot still be running on a freshly registered worker
        for (const [taskId, task] of this.activeTasks.entries()) {
          if (task.agentId === agentId) {
            this.activeTasks.delete(taskId);
            task.callbacks.onError(`Agent '${agentId}' reconnected with a new worker session.`);
          }
        }
        this.sockets.set(agentId, ws);

        const patch: Partial<typeof agent> = {
          status: 'online',
          last_seen_at: nowIso(),
          active_task_id: null,
        };
        if (!agent.machine_name && typeof msg.machineName === 'string' && msg.machineName) {
          patch.machine_name = msg.machineName;
        }
        if (typeof msg.workingDir === 'string' && msg.workingDir) {
          patch.working_dir = msg.workingDir;
        }
        if (typeof msg.sharedRepoDir === 'string' && msg.sharedRepoDir) {
          patch.shared_repo_dir = msg.sharedRepoDir;
        }
        if (typeof msg.skillsDir === 'string' && msg.skillsDir) {
          patch.skills_dir = msg.skillsDir;
        }
        if (typeof msg.cliCommand === 'string' && msg.cliCommand) {
          patch.cli_command = msg.cliCommand;
        }
        if (msg.runnerMode === 'cli' || msg.runnerMode === 'api' || msg.runnerMode === 'simulated') {
          patch.runner_mode = msg.runnerMode;
        }
        if (Array.isArray(msg.installedProviders)) {
          const valid = msg.installedProviders
            .map((p) => String(p).toLowerCase())
            .filter(
              (p): p is 'anthropic' | 'gemini' | 'openai' =>
                p === 'anthropic' || p === 'gemini' || p === 'openai'
            );
          patch.installed_providers = Array.from(new Set(valid));
        }

        const updated = updateAgent(agentId, patch);
        const prevTel = this.agentTelemetry.get(agentId.toLowerCase());
        const rawPlan = msg.planUsage && typeof msg.planUsage === 'object' ? (msg.planUsage as Record<string, unknown>) : null;
        const parsedPlan: WorkerPlanUsage | null = rawPlan
          ? {
              weeklyPct: typeof rawPlan.weeklyPct === 'number' ? rawPlan.weeklyPct : null,
              fiveHourPct: typeof rawPlan.fiveHourPct === 'number' ? rawPlan.fiveHourPct : null,
              resetsAt: typeof rawPlan.resetsAt === 'string' ? rawPlan.resetsAt : null,
              status: typeof rawPlan.status === 'string' ? rawPlan.status : null,
              updatedAt: typeof rawPlan.updatedAt === 'string' ? rawPlan.updatedAt : null,
            }
          : prevTel?.planUsage ?? null;
        const rawDisk = msg.diskHealth && typeof msg.diskHealth === 'object' ? (msg.diskHealth as Record<string, unknown>) : null;
        const parsedDisk: WorkerDiskHealth | null = rawDisk
          ? {
              freeGb: typeof rawDisk.freeGb === 'number' ? rawDisk.freeGb : null,
              totalGb: typeof rawDisk.totalGb === 'number' ? rawDisk.totalGb : null,
              freePct: typeof rawDisk.freePct === 'number' ? rawDisk.freePct : null,
              wearPct: typeof rawDisk.wearPct === 'number' ? rawDisk.wearPct : null,
              tbw: typeof rawDisk.tbw === 'number' ? rawDisk.tbw : null,
            }
          : prevTel?.diskHealth ?? null;
        const rawAccts =
          msg.providerAccounts && typeof msg.providerAccounts === 'object'
            ? (msg.providerAccounts as Record<string, unknown>)
            : null;
        const cleanAcct = (v: unknown): string | null =>
          typeof v === 'string' && v.trim() ? v.trim().slice(0, 120) : null;
        const parsedAccts: WorkerProviderAccounts | null = rawAccts
          ? {
              claude: cleanAcct(rawAccts.claude),
              codex: cleanAcct(rawAccts.codex),
              gemini: cleanAcct(rawAccts.gemini),
            }
          : prevTel?.providerAccounts ?? null;
        this.agentTelemetry.set(agentId.toLowerCase(), {
          availableRamMb: prevTel?.availableRamMb ?? null,
          activeStages: prevTel?.activeStages ?? 0,
          maxConcurrentStages: Math.max(1, Number(updated?.max_concurrent_stages ?? 1) || 1),
          heldLocks: prevTel?.heldLocks ?? [],
          workerRuntime: msg.workerRuntime === 'node' || msg.workerRuntime === 'python' ? msg.workerRuntime : prevTel?.workerRuntime ?? null,
          planUsage: parsedPlan,
          diskHealth: parsedDisk,
          providerAccounts: parsedAccts,
          updatedAt: Date.now(),
        });
        const driveStatus = getStudioDriveStatus();
        ws.send(
          JSON.stringify({
            type: 'registered',
            agent: updated,
            maxConcurrentStages: Math.max(1, Number(updated?.max_concurrent_stages ?? 1) || 1),
            drive: {
              enabled: driveStatus.enabled,
              rootDir: driveStatus.root_dir,
              maxAutoSyncMb: driveStatus.max_auto_sync_mb,
              clientsDirOverride: isRelayUsingStudioDrive()
                ? resolveStudioDriveClientsDir(driveStatus.root_dir)
                : null,
            },
          })
        );
        eventBus.publish({ type: 'agent.updated', agentId });
        for (const listener of this.agentConnectedListeners) {
          try {
            listener(agentId);
          } catch {
            // ignore listener error
          }
        }
        return;
      }

      if (type === 'heartbeat' && boundAgentId) {
        const cur = getAgent(boundAgentId);
        const hasActive = Array.from(this.activeTasks.values()).some(
          (t) => t.agentId === boundAgentId
        );
        if (
          typeof msg.availableRamMb === 'number' ||
          Array.isArray(msg.heldLocks) ||
          typeof msg.activeStages === 'number' ||
          (msg.planUsage && typeof msg.planUsage === 'object') ||
          (msg.diskHealth && typeof msg.diskHealth === 'object') ||
          (msg.providerAccounts && typeof msg.providerAccounts === 'object') ||
          msg.workerRuntime === 'node' ||
          msg.workerRuntime === 'python'
        ) {
          const prevTel = this.agentTelemetry.get(boundAgentId.toLowerCase());
          const rawPlan = msg.planUsage && typeof msg.planUsage === 'object' ? (msg.planUsage as Record<string, unknown>) : null;
          const parsedPlan: WorkerPlanUsage | null = rawPlan
            ? {
                weeklyPct: typeof rawPlan.weeklyPct === 'number' ? rawPlan.weeklyPct : null,
                fiveHourPct: typeof rawPlan.fiveHourPct === 'number' ? rawPlan.fiveHourPct : null,
                resetsAt: typeof rawPlan.resetsAt === 'string' ? rawPlan.resetsAt : null,
                status: typeof rawPlan.status === 'string' ? rawPlan.status : null,
                updatedAt: typeof rawPlan.updatedAt === 'string' ? rawPlan.updatedAt : null,
              }
            : prevTel?.planUsage ?? null;
          const rawDisk = msg.diskHealth && typeof msg.diskHealth === 'object' ? (msg.diskHealth as Record<string, unknown>) : null;
          const parsedDisk: WorkerDiskHealth | null = rawDisk
            ? {
                freeGb: typeof rawDisk.freeGb === 'number' ? rawDisk.freeGb : null,
                totalGb: typeof rawDisk.totalGb === 'number' ? rawDisk.totalGb : null,
                freePct: typeof rawDisk.freePct === 'number' ? rawDisk.freePct : null,
                wearPct: typeof rawDisk.wearPct === 'number' ? rawDisk.wearPct : null,
                tbw: typeof rawDisk.tbw === 'number' ? rawDisk.tbw : null,
              }
            : prevTel?.diskHealth ?? null;
          const rawAccts =
            msg.providerAccounts && typeof msg.providerAccounts === 'object'
              ? (msg.providerAccounts as Record<string, unknown>)
              : null;
          const cleanAcct = (v: unknown): string | null =>
            typeof v === 'string' && v.trim() ? v.trim().slice(0, 120) : null;
          const parsedAccts: WorkerProviderAccounts | null = rawAccts
            ? {
                claude: cleanAcct(rawAccts.claude),
                codex: cleanAcct(rawAccts.codex),
                gemini: cleanAcct(rawAccts.gemini),
              }
            : prevTel?.providerAccounts ?? null;
          this.agentTelemetry.set(boundAgentId.toLowerCase(), {
            availableRamMb: typeof msg.availableRamMb === 'number' ? msg.availableRamMb : prevTel?.availableRamMb ?? null,
            activeStages: typeof msg.activeStages === 'number' ? msg.activeStages : prevTel?.activeStages ?? 0,
            maxConcurrentStages:
              typeof msg.maxConcurrentStages === 'number' ? msg.maxConcurrentStages : prevTel?.maxConcurrentStages ?? 1,
            heldLocks: Array.isArray(msg.heldLocks)
              ? msg.heldLocks
                  .map((x) =>
                    String(x || '')
                      .trim()
                      .toLowerCase()
                      .replace(/[\s-]+/g, '_')
                      .replace(/[^a-z0-9_]/g, '')
                      .replace(/^_+|_+$/g, '')
                      .slice(0, 40)
                  )
                  .filter(Boolean)
              : prevTel?.heldLocks ?? [],
            workerRuntime:
              msg.workerRuntime === 'node' || msg.workerRuntime === 'python'
                ? msg.workerRuntime
                : prevTel?.workerRuntime ?? null,
            planUsage: parsedPlan,
            diskHealth: parsedDisk,
            providerAccounts: parsedAccts,
            updatedAt: Date.now(),
          });
        }
        const nowMs = Date.now();
        const prevWriteMs = this.lastHeartbeatDbWrite.get(boundAgentId) || 0;
        const statusChanged = Boolean(cur && cur.status === 'offline');
        if (statusChanged || nowMs - prevWriteMs >= 5 * 60_000) {
          const patch: Partial<AgentRecord> = { last_seen_at: nowIso() };
          if (statusChanged) {
            patch.status = hasActive ? 'busy' : 'online';
          }
          updateAgent(boundAgentId, patch);
          this.lastHeartbeatDbWrite.set(boundAgentId, nowMs);
          if (patch.status) {
            eventBus.publish({ type: 'agent.updated', agentId: boundAgentId });
          }
        }
        return;
      }

      if (type === 'task.pong') {
        const probeId = String(msg.probeId || '');
        const pending = this.pendingProbes.get(probeId);
        if (pending) {
          clearTimeout(pending.timer);
          this.pendingProbes.delete(probeId);
          const rawState = String(msg.state || 'missing');
          const state: TaskProbeResult['state'] =
            rawState === 'running' || rawState === 'queued' ? rawState : 'missing';
          pending.resolve({
            taskId: String(msg.taskId || ''),
            state,
            pid: typeof msg.pid === 'number' ? msg.pid : null,
            alive: Boolean(msg.alive),
            cpuPct: typeof msg.cpuPct === 'number' ? msg.cpuPct : null,
            childCommands: Array.isArray(msg.childCommands)
              ? msg.childCommands.map(String).filter(Boolean).slice(0, 10)
              : [],
          });
        }
        return;
      }

      if (type === 'task.progress') {
        const task = this.activeTasks.get(String(msg.taskId || ''));
        if (task) {
          task.lastActivityAt = Date.now();
          task.callbacks.onProgress(String(msg.chunk || ''));
        }
        return;
      }

      if (type === 'task.ask') {
        const task = this.activeTasks.get(String(msg.taskId || ''));
        if (task?.callbacks.onAsk) {
          task.lastActivityAt = Date.now();
          const rawKind = String(msg.kind || '').toLowerCase();
          const kind =
            rawKind === 'secret' || rawKind === 'account' ? rawKind : 'question';
          task.callbacks.onAsk({
            kind,
            title: String(msg.title || 'Agent question'),
            body: String(msg.body || ''),
            steps: Array.isArray(msg.steps) ? msg.steps.map(String).filter(Boolean) : undefined,
            options: Array.isArray(msg.options)
              ? (msg.options as Array<{
                  id: string;
                  label: string;
                  style?: 'primary' | 'default' | 'destructive';
                  input?: ItemOptionInput;
                }>)
              : undefined,
          });
        }
        return;
      }

      if (type === 'task.result') {
        const taskId = String(msg.taskId || '');
        const task = this.activeTasks.get(taskId);
        if (task) {
          this.activeTasks.delete(taskId);
          this.syncAgentBusyState(task.agentId);
          eventBus.publish({ type: 'agent.updated', agentId: task.agentId });
          task.callbacks.onComplete({
            summary: String(msg.summary || ''),
            artifacts: Array.isArray(msg.artifacts) ? (msg.artifacts as StageArtifact[]) : [],
            rawOutput: typeof msg.rawOutput === 'string' ? msg.rawOutput : undefined,
            files: Array.isArray(msg.files) ? (msg.files as WorkerUploadedFile[]) : [],
            usage:
              msg.usage && typeof msg.usage === 'object'
                ? (msg.usage as StageUsageMetrics)
                : null,
            reviewEvidence:
              typeof msg.reviewEvidence === 'string' && msg.reviewEvidence.trim()
                ? msg.reviewEvidence
                : undefined,
          });
        }
        return;
      }

      if (type === 'task.error') {
        const taskId = String(msg.taskId || '');
        const task = this.activeTasks.get(taskId);
        if (task) {
          this.activeTasks.delete(taskId);
          this.syncAgentBusyState(task.agentId);
          eventBus.publish({ type: 'agent.updated', agentId: task.agentId });
          const exitCode = typeof msg.exitCode === 'number' ? msg.exitCode : null;
          task.callbacks.onError(String(msg.error || 'Worker task failed'), exitCode);
        }
      }
    });

    ws.on('close', () => {
      if (boundAgentId && this.sockets.get(boundAgentId) === ws) {
        this.sockets.delete(boundAgentId);
        const sim = this.simulatedAgents.has(boundAgentId);
        updateAgent(boundAgentId, {
          status: sim ? 'online' : 'offline',
          active_task_id: null,
        });
        eventBus.publish({ type: 'agent.updated', agentId: boundAgentId });

        // Fail any active tasks on the disconnected worker cleanly
        for (const [taskId, task] of this.activeTasks.entries()) {
          if (task.agentId === boundAgentId) {
            this.activeTasks.delete(taskId);
            task.callbacks.onError(`Agent '${boundAgentId}' disconnected while running task.`);
          }
        }
      }
    });
  }

  dispatch(payload: WorkerDispatchPayload, callbacks: TaskCallbacks): boolean {
    const agent = getAgent(payload.agentId);
    if (!agent) {
      callbacks.onError(`Unknown agent '${payload.agentId}'`);
      return false;
    }

    const ws = this.sockets.get(payload.agentId);
    if (ws && ws.readyState === 1) {
      this.activeTasks.set(payload.taskId, {
        taskId: payload.taskId,
        kind: payload.kind,
        agentId: payload.agentId,
        stageId: payload.stageId || null,
        resourceLocks: Array.isArray(payload.resourceLocks) ? payload.resourceLocks : [],
        lastActivityAt: Date.now(),
        callbacks,
      });
      updateAgent(payload.agentId, {
        status: 'busy',
        active_task_id: payload.taskId,
        last_seen_at: nowIso(),
      });
      eventBus.publish({ type: 'agent.updated', agentId: payload.agentId });

      ws.send(
        JSON.stringify({
          type: 'task.dispatch',
          taskId: payload.taskId,
          kind: payload.kind,
          projectId: payload.projectId,
          stageId: payload.stageId,
          prompt: payload.prompt,
          context: payload.context,
          providerHint: payload.providerHint || null,
          modelHint: payload.modelHint || agent.model,
          resourceLocks: Array.isArray(payload.resourceLocks) ? payload.resourceLocks : [],
          workingDir: agent.working_dir,
          sharedRepoDir: isRelayUsingStudioDrive()
            ? resolveStudioDriveClientsDir(getStudioDriveStatus().root_dir)
            : agent.shared_repo_dir,
          skillsDir: agent.skills_dir,
          cliCommand: agent.cli_command,
          runnerMode: agent.runner_mode,
        })
      );
      return true;
    }

    if (this.simulatedAgents.has(payload.agentId) || agent.runner_mode === 'simulated') {
      this.runSimulatedTask(payload, callbacks);
      return true;
    }

    return false;
  }

  disconnect(agentId: string): void {
    const ws = this.sockets.get(agentId);
    if (ws) {
      ws.close();
      this.sockets.delete(agentId);
    }
    this.simulatedAgents.delete(agentId);
    updateAgent(agentId, { status: 'offline', active_task_id: null });
    eventBus.publish({ type: 'agent.updated', agentId });
  }

  cancelByStage(stageId: string): boolean {
    return this.cancelStageTasks(stageId) > 0;
  }

  cancel(taskId: string): boolean {
    const task = this.activeTasks.get(taskId);
    if (!task) return false;
    this.activeTasks.delete(taskId);

    if (task.cancelLocal) {
      task.cancelLocal();
    } else {
      const ws = this.sockets.get(task.agentId);
      if (ws && ws.readyState === 1) {
        ws.send(JSON.stringify({ type: 'task.cancel', taskId }));
      }
    }

    if (!this.hasActiveTaskForAgent(task.agentId)) {
      updateAgent(task.agentId, {
        status: this.isConnected(task.agentId) || this.isSimulated(task.agentId) ? 'online' : 'offline',
        active_task_id: null,
      });
    }
    eventBus.publish({ type: 'agent.updated', agentId: task.agentId });
    return true;
  }

  private runSimulatedTask(payload: WorkerDispatchPayload, callbacks: TaskCallbacks): void {
    const agent = getAgent(payload.agentId)!;
    let cancelled = false;
    const timers: NodeJS.Timeout[] = [];

    this.activeTasks.set(payload.taskId, {
      taskId: payload.taskId,
      kind: payload.kind,
      agentId: payload.agentId,
      stageId: payload.stageId || null,
      resourceLocks: Array.isArray(payload.resourceLocks) ? payload.resourceLocks : [],
      lastActivityAt: Date.now(),
      callbacks,
      cancelLocal: () => {
        cancelled = true;
        timers.forEach((t) => clearTimeout(t));
      },
    });

    updateAgent(payload.agentId, {
      status: 'busy',
      active_task_id: payload.taskId,
      last_seen_at: nowIso(),
    });
    eventBus.publish({ type: 'agent.updated', agentId: payload.agentId });

    const stageTitle = String(payload.context.stageTitle || payload.prompt.slice(0, 60));
    const projectTitle = String(payload.context.projectTitle || 'Studio Project');
    const client = String(payload.context.client || 'Internal');

    const stepsByAgent: Record<string, string[]> = {
      adam: [
        `[adam] Loaded local workspace (${agent.working_dir}) and shared client repo (${agent.shared_repo_dir})\n`,
        `[adam] Reviewing brief & creative direction for "${projectTitle}" (${client})...\n`,
        `[adam] Producing visual system, layout specs, and design assets for "${stageTitle}"...\n`,
        `[adam] Exported deliverables and handoff notes into client workspace.\n`,
      ],
      bob: [
        `[bob] Loaded local dev workspace (${agent.working_dir}) and skills (${agent.skills_dir})\n`,
        `[bob] Inspecting brief requirements and upstream design handoff for "${projectTitle}"...\n`,
        `[bob] Implementing code, running build & QA verification for "${stageTitle}"...\n`,
        `[bob] All checks passed. Staging notes and technical summary ready.\n`,
      ],
      cami: [
        `[cami] Loaded local GTM workspace (${agent.working_dir}) and positioning skills (${agent.skills_dir})\n`,
        `[cami] Aligning messaging & go-to-market plan for "${projectTitle}" (${client})...\n`,
        `[cami] Drafting launch copy, social rollout, and sales outreach kit for "${stageTitle}"...\n`,
        `[cami] Finalized campaign assets and launch checklist.\n`,
      ],
      zach: [
        `[zach] Loaded local generalist workspace (${agent.working_dir}) and shared client repo (${agent.shared_repo_dir})\n`,
        `[zach] Reviewing brief and scope for "${projectTitle}" (${client})...\n`,
        `[zach] Designing, building, and verifying "${stageTitle}" end-to-end...\n`,
        `[zach] Saved deliverables and verification notes into client folder.\n`,
      ],
    };

    const steps = stepsByAgent[payload.agentId] || [
      `[${payload.agentId}] Starting "${stageTitle}"...\n`,
      `[${payload.agentId}] Executing task inside ${agent.working_dir}...\n`,
      `[${payload.agentId}] Completed deliverables.\n`,
    ];

    steps.forEach((line, idx) => {
      const t = setTimeout(() => {
        if (cancelled) return;
        callbacks.onProgress(line);
      }, 450 * (idx + 1));
      timers.push(t);
    });

    const finishTimer = setTimeout(() => {
      if (cancelled) return;
      this.activeTasks.delete(payload.taskId);
      this.syncAgentBusyState(payload.agentId);
      eventBus.publish({ type: 'agent.updated', agentId: payload.agentId });

      if (payload.kind === 'chat') {
        callbacks.onComplete({
          summary: `${agent.name} (simulated local worker in ${agent.working_dir}): Received "${payload.prompt}". When connected to ${agent.name}'s Mac, this runs directly through \`${agent.cli_command}\` with all local skills and repos intact.`,
          artifacts: [],
        });
        return;
      }

      const artifactMap: Record<string, StageArtifact[]> = {
        adam: [
          {
            name: 'brand-and-ui-spec.md',
            path: `${agent.shared_repo_dir}/${slugify(projectTitle)}/design/spec.md`,
            kind: 'file',
            summary: 'Visual direction, typography, layout structure, and responsive frames.',
          },
          {
            name: 'design-assets-handoff',
            path: `${agent.shared_repo_dir}/${slugify(projectTitle)}/design/assets/`,
            kind: 'file',
            summary: 'Exported SVGs, tokens, and motion timing notes for Bob.',
          },
        ],
        bob: [
          {
            name: 'implementation-report.md',
            path: `${agent.shared_repo_dir}/${slugify(projectTitle)}/engineering/report.md`,
            kind: 'file',
            summary: 'Implemented features, architecture notes, and deployment verification.',
          },
          {
            name: 'qa-test-results.log',
            path: `${agent.shared_repo_dir}/${slugify(projectTitle)}/engineering/qa.log`,
            kind: 'file',
            summary: 'End-to-end tests and responsive checks passing.',
          },
        ],
        cami: [
          {
            name: 'Launch plan',
            path: `${agent.shared_repo_dir}/${slugify(projectTitle)}/marketing/gtm-plan.md`,
            kind: 'file',
            summary: 'Positioning, messaging hierarchy, launch sequence, and channel schedule.',
          },
          {
            name: 'Copy and outreach kit',
            path: `${agent.shared_repo_dir}/${slugify(projectTitle)}/marketing/launch-kit.md`,
            kind: 'file',
            summary: 'Ready-to-publish social posts, email announcement, and outbound angles.',
          },
        ],
        zach: [
          {
            name: 'Deliverable summary',
            path: `${agent.shared_repo_dir}/${slugify(projectTitle)}/delivery/summary.md`,
            kind: 'file',
            summary: 'End-to-end deliverables and verification checklist.',
          },
          {
            name: 'Client folder',
            path: `${agent.shared_repo_dir}/${slugify(projectTitle)}/`,
            kind: 'file',
            summary: 'Shared client project directory.',
          },
        ],
      };

      const summaryMap: Record<string, string> = {
        adam: `Completed ${stageTitle} for ${projectTitle}. Created the visual direction, layouts, and hand-off assets in the shared client folder.`,
        bob: `Completed ${stageTitle} for ${projectTitle}. Built and tested the implementation against the brief; all checks passed.`,
        cami: `Completed ${stageTitle} for ${projectTitle}. Finalized messaging, launch plan, and outreach assets in the client folder.`,
        zach: `Completed ${stageTitle} for ${projectTitle} end-to-end and verified the deliverables in the client folder.`,
      };

      callbacks.onComplete({
        summary: summaryMap[payload.agentId] || `Completed ${stageTitle}.`,
        artifacts: artifactMap[payload.agentId] || [],
      });
    }, 450 * (steps.length + 1) + 250);
    timers.push(finishTimer);
  }
}

function slugify(s: string): string {
  return (
    s
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '') || 'project'
  );
}

export const workerHub = new WorkerHub();

setInterval(() => {
  workerHub.enforceHeartbeatTimeouts();
}, 30_000).unref();
