import WebSocket from 'ws';
import { spawn, type ChildProcess } from 'node:child_process';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';

interface WorkerConfig {
  agentId: string;
  hubUrl: string;
  workingDir: string;
  sharedRepoDir: string;
  skillsDir: string;
  cliCommand: string;
  runnerMode: 'cli' | 'simulated';
  token: string;
  machineName: string;
}

function parseArgs(argv: string[]): WorkerConfig {
  const args: Record<string, string> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (next && !next.startsWith('--')) {
        args[key] = next;
        i++;
      } else {
        args[key] = 'true';
      }
    }
  }

  const agentId = (args.agent || process.env.AGENT_ID || 'adam').toLowerCase();
  const hubUrl = (args.hub || process.env.HUB_URL || 'http://127.0.0.1:4181').replace(/\/$/, '');
  const workingDir = resolveHome(args.cwd || process.env.AGENT_CWD || process.cwd());
  const sharedRepoDir = resolveHome(args.clients || process.env.SHARED_REPO_DIR || '~/clients');
  const skillsDir = resolveHome(args.skills || process.env.SKILLS_DIR || '~/skills');
  const cliCommand = args.cmd || process.env.CLI_COMMAND || 'claude -p "{{prompt}}"';
  const runnerMode =
    args.mode === 'simulated' || process.env.RUNNER_MODE === 'simulated' ? 'simulated' : 'cli';
  const token = args.token || process.env.WORKER_TOKEN || '';
  const machineName = args.machine || process.env.MACHINE_NAME || os.hostname();

  return {
    agentId,
    hubUrl,
    workingDir,
    sharedRepoDir,
    skillsDir,
    cliCommand,
    runnerMode,
    token,
    machineName,
  };
}

function resolveHome(p: string): string {
  if (!p) return process.cwd();
  if (p.startsWith('~/')) return path.join(os.homedir(), p.slice(2));
  return path.resolve(p);
}

function toWsUrl(httpUrl: string): string {
  if (httpUrl.startsWith('ws://') || httpUrl.startsWith('wss://')) {
    return `${httpUrl}/ws/worker`;
  }
  const wsProto = httpUrl.startsWith('https://') ? 'wss://' : 'ws://';
  return `${wsProto}${httpUrl.replace(/^https?:\/\//, '')}/ws/worker`;
}

export function startWorker(config: WorkerConfig): () => void {
  let ws: WebSocket | null = null;
  let stopped = false;
  let retryDelay = 1500;
  let heartbeatTimer: NodeJS.Timeout | null = null;
  const activeProcs = new Map<string, ChildProcess>();

  const wsUrl = toWsUrl(config.hubUrl);

  const connect = () => {
    if (stopped) return;
    console.log(
      `[worker:${config.agentId}] Connecting to ${wsUrl} (cwd=${config.workingDir}, mode=${config.runnerMode})...`
    );

    ws = new WebSocket(wsUrl);

    ws.on('open', () => {
      retryDelay = 1500;
      console.log(`[worker:${config.agentId}] Connected to hub.`);
      ws?.send(
        JSON.stringify({
          type: 'register',
          agentId: config.agentId,
          machineName: config.machineName,
          workingDir: config.workingDir,
          sharedRepoDir: config.sharedRepoDir,
          skillsDir: config.skillsDir,
          cliCommand: config.cliCommand,
          runnerMode: config.runnerMode,
          token: config.token,
        })
      );

      if (heartbeatTimer) clearInterval(heartbeatTimer);
      heartbeatTimer = setInterval(() => {
        if (ws && ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: 'heartbeat', agentId: config.agentId }));
        }
      }, 10_000);
    });

    ws.on('message', (raw) => {
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(raw.toString());
      } catch {
        return;
      }

      if (msg.type === 'registered') {
        console.log(`[worker:${config.agentId}] Registered and ready for tasks.`);
        return;
      }

      if (msg.type === 'error') {
        console.error(`[worker:${config.agentId}] Hub error: ${msg.error}`);
        return;
      }

      if (msg.type === 'task.cancel') {
        const taskId = String(msg.taskId || '');
        const proc = activeProcs.get(taskId);
        if (proc) {
          proc.kill('SIGTERM');
          activeProcs.delete(taskId);
        }
        return;
      }

      if (msg.type === 'task.dispatch') {
        const taskId = String(msg.taskId || '');
        const prompt = String(msg.prompt || '');
        const cmdTemplate =
          (typeof msg.cliCommand === 'string' && msg.cliCommand.trim()) || config.cliCommand;
        const effectiveMode =
          msg.runnerMode === 'simulated' ? 'simulated' : config.runnerMode;
        const cwd =
          typeof msg.workingDir === 'string' && msg.workingDir && fs.existsSync(resolveHome(msg.workingDir))
            ? resolveHome(msg.workingDir)
            : fs.existsSync(config.workingDir)
              ? config.workingDir
              : process.cwd();

        if (effectiveMode === 'simulated') {
          runSimulated(taskId, prompt, config, (payload) => {
            if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(payload));
          });
          return;
        }

        const context = (msg.context && typeof msg.context === 'object' ? msg.context : {}) as Record<string, unknown>;
        runCliTask(taskId, prompt, cmdTemplate, cwd, config, context, activeProcs, (payload) => {
          if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(payload));
        });
      }
    });

    ws.on('close', () => {
      if (heartbeatTimer) clearInterval(heartbeatTimer);
      if (stopped) return;
      console.log(`[worker:${config.agentId}] Disconnected. Retrying in ${retryDelay / 1000}s...`);
      setTimeout(connect, retryDelay);
      retryDelay = Math.min(retryDelay * 1.5, 10_000);
    });

    ws.on('error', (err) => {
      console.warn(`[worker:${config.agentId}] Socket warning: ${err.message}`);
    });
  };

  connect();

  return () => {
    stopped = true;
    if (heartbeatTimer) clearInterval(heartbeatTimer);
    for (const proc of activeProcs.values()) {
      proc.kill('SIGTERM');
    }
    activeProcs.clear();
    ws?.close();
  };
}

function runCliTask(
  taskId: string,
  prompt: string,
  cmdTemplate: string,
  cwd: string,
  config: WorkerConfig,
  context: Record<string, unknown>,
  activeProcs: Map<string, ChildProcess>,
  send: (msg: Record<string, unknown>) => void
): void {
  const promptFile = path.join(os.tmpdir(), `relay-prompt-${taskId}.md`);
  fs.writeFileSync(promptFile, prompt, 'utf8');

  const taskEnv = {
    ...process.env,
    RELAY_AGENT_ID: config.agentId,
    RELAY_ACCOUNT_NAME: String(context.accountName || config.agentId),
    RELAY_SHARED_REPO: config.sharedRepoDir,
    RELAY_CLIENT_FOLDER: config.sharedRepoDir,
    RELAY_INITIATIVE_PATH: String(context.folderPath || ''),
    RELAY_SKILLS_DIR: config.skillsDir,
    RELAY_MEMORY_DIR: String(context.memoryDir || ''),
    RELAY_HANDOFFS_DIR: String(context.handoffsDir || ''),
    RELAY_PROMPT_FILE: promptFile,
    RELAY_RISK_TIER: String(context.riskTier ?? 1),
    RELAY_EFFORT: String(context.effort || 'medium'),
    RELAY_ROLE: String(context.role || ''),
    RELAY_WRITE_SCOPE: String(context.writeScope || ''),
  };

  send({
    type: 'task.progress',
    taskId,
    chunk: `[${config.agentId}@${config.machineName}] Running in ${cwd} (Tier ${taskEnv.RELAY_RISK_TIER} · effort=${taskEnv.RELAY_EFFORT})\n`,
  });

  // Safe spawn: if template is standard `claude -p "{{prompt}}" ...` or `gemini -p "{{prompt}}" ...`,
  // invoke the binary directly without shell quoting issues!
  let child: ChildProcess;
  const directMatch = cmdTemplate.match(/^(claude|gemini|codex)\s+(.*)$/);
  if (directMatch && !cmdTemplate.includes('|') && !cmdTemplate.includes('&&') && !cmdTemplate.includes(';')) {
    const bin = directMatch[1];
    const rawArgs = splitArgTokens(directMatch[2]).map((tok) =>
      tok.replace(/\{\{prompt\}\}/g, prompt).replace(/\{\{prompt_file\}\}/g, promptFile)
    );
    child = spawn(bin, rawArgs, {
      cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: taskEnv,
    });
  } else {
    // Custom shell command template: safely single-quote escape {{prompt}}
    const shellSafePrompt = `'${prompt.replace(/'/g, `'\\''`)}'`;
    const expanded = cmdTemplate
      .replace(/"?\{\{prompt\}\}"?/g, shellSafePrompt)
      .replace(/\{\{prompt_file\}\}/g, `'${promptFile}'`);
    child = spawn('/bin/zsh', ['-lc', expanded], {
      cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: taskEnv,
    });
  }

  activeProcs.set(taskId, child);
  let stdout = '';
  let stderr = '';

  child.stdout?.on('data', (chunk) => {
    const text = chunk.toString();
    stdout += text;
    send({ type: 'task.progress', taskId, chunk: text });
  });

  child.stderr?.on('data', (chunk) => {
    const text = chunk.toString();
    stderr += text;
    send({ type: 'task.progress', taskId, chunk: text });
  });

  child.on('error', (err) => {
    activeProcs.delete(taskId);
    cleanupPromptFile(promptFile);
    send({
      type: 'task.error',
      taskId,
      error: `Failed to launch CLI (${cmdTemplate.split(' ')[0]}): ${err.message}`,
    });
  });

  child.on('close', (code) => {
    activeProcs.delete(taskId);
    cleanupPromptFile(promptFile);
    if (code === 0) {
      const cleaned = stdout.trim() || 'Task finished with no stdout output.';
      send({
        type: 'task.result',
        taskId,
        summary: cleaned.slice(-4000),
        artifacts: extractArtifacts(cleaned),
        rawOutput: cleaned,
      });
    } else {
      send({
        type: 'task.error',
        taskId,
        error: (stderr.trim() || stdout.trim() || `CLI exited with code ${code}`).slice(-1200),
      });
    }
  });
}

function splitArgTokens(str: string): string[] {
  const tokens: string[] = [];
  let cur = '';
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (quote) {
      if (ch === quote) quote = null;
      else cur += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (cur) {
        tokens.push(cur);
        cur = '';
      }
    } else {
      cur += ch;
    }
  }
  if (cur) tokens.push(cur);
  return tokens;
}

function extractArtifacts(output: string): Array<{ name: string; path?: string; kind: 'file' | 'link' | 'note' }> {
  const artifacts: Array<{ name: string; path?: string; kind: 'file' | 'link' | 'note' }> = [];
  const lines = output.split('\n');
  for (const line of lines) {
    const m = line.match(/^ARTIFACT:\s*(.+)$/i);
    if (m) {
      const val = m[1].trim();
      artifacts.push({
        name: path.basename(val),
        path: val,
        kind: val.startsWith('http') ? 'link' : 'file',
      });
    }
  }
  return artifacts;
}

function cleanupPromptFile(filePath: string): void {
  try {
    if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
  } catch {
    // ignore
  }
}

function runSimulated(
  taskId: string,
  prompt: string,
  config: WorkerConfig,
  send: (msg: Record<string, unknown>) => void
): void {
  send({
    type: 'task.progress',
    taskId,
    chunk: `[${config.agentId}@${config.machineName}] Starting simulated run in ${config.workingDir}...\n`,
  });
  setTimeout(() => {
    send({
      type: 'task.progress',
      taskId,
      chunk: `[${config.agentId}] Applying local skills from ${config.skillsDir} and updating ${config.sharedRepoDir}...\n`,
    });
  }, 600);
  setTimeout(() => {
    send({
      type: 'task.result',
      taskId,
      summary: `${config.agentId} completed the assigned work in simulated worker mode (${config.machineName}). Prompt snippet: "${prompt.slice(0, 120)}..."`,
      artifacts: [
        {
          name: `${config.agentId}-deliverable.md`,
          path: `${config.sharedRepoDir}/${config.agentId}-deliverable.md`,
          kind: 'file',
        },
      ],
    });
  }, 1400);
}

// Execute when run directly as CLI
const isDirectRun =
  process.argv[1] &&
  (process.argv[1].endsWith('cli.ts') || process.argv[1].endsWith('cli.js'));

if (isDirectRun) {
  const cfg = parseArgs(process.argv.slice(2));
  const stop = startWorker(cfg);
  process.on('SIGINT', () => {
    stop();
    process.exit(0);
  });
  process.on('SIGTERM', () => {
    stop();
    process.exit(0);
  });
}
