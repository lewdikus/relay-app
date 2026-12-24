import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getSettings } from '../db/index.js';
import type {
  AppSettings,
  CliProviderStatus,
  EffortLevel,
  ModelRoutingRule,
} from '../../shared/types.js';

export interface LLMRequest {
  role: string;
  system: string;
  prompt: string;
  jsonMode?: boolean;
  maxTokens?: number;
  effort?: EffortLevel;
  overrideProvider?: AppSettings['default_provider'];
  overrideModel?: string;
  timeoutMs?: number;
}

export interface LLMResult {
  text: string;
  provider: string;
  model: string;
  simulated: boolean;
}

const EXTRA_BIN_DIRS = [
  path.join(os.homedir(), '.local/bin'),
  path.join(os.homedir(), '.nvm/versions/node/v24.19.0/bin'),
  path.join(os.homedir(), '.bun/bin'),
  path.join(os.homedir(), '.npm-global/bin'),
  '/opt/homebrew/bin',
  '/usr/local/bin',
  '/usr/bin',
  '/bin',
];

function buildAugmentedEnv(): NodeJS.ProcessEnv {
  const existing = (process.env.PATH || '').split(':').filter(Boolean);
  const merged = Array.from(new Set([...EXTRA_BIN_DIRS, ...existing]));
  return {
    ...process.env,
    PATH: merged.join(':'),
  };
}

function resolveBinaryPath(configuredPath: string | undefined, defaultName: string): string | null {
  const raw = (configuredPath || '').trim();
  if (raw) {
    const expanded = raw.replace(/^~\//, `${os.homedir()}/`);
    if (fs.existsSync(expanded)) return expanded;
  }

  const dirs = Array.from(
    new Set([...EXTRA_BIN_DIRS, ...(process.env.PATH || '').split(':').filter(Boolean)])
  );
  for (const dir of dirs) {
    const candidate = path.join(dir, defaultName);
    try {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        return candidate;
      }
    } catch {
      // skip unreadable dir
    }
  }
  return null;
}

function readBinaryVersion(binPath: string): string | null {
  try {
    const out = execFileSync(binPath, ['--version'], {
      timeout: 3000,
      encoding: 'utf8',
      env: buildAugmentedEnv(),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const firstLine = out.trim().split('\n')[0]?.trim() || '';
    return firstLine || null;
  } catch {
    return null;
  }
}

let cachedProviders: { at: number; key: string; list: CliProviderStatus[] } | null = null;

export function detectCliProviders(
  settingsArg?: AppSettings,
  forceRefresh = false
): CliProviderStatus[] {
  const settings = settingsArg || getSettings();
  const cacheKey = `${settings.claude_cli_path || ''}|${settings.gemini_cli_path || ''}|${settings.codex_cli_path || ''}`;
  if (!forceRefresh && cachedProviders && cachedProviders.key === cacheKey && Date.now() - cachedProviders.at < 30_000) {
    return cachedProviders.list;
  }

  const defs: Array<{
    id: 'anthropic' | 'gemini' | 'openai';
    label: string;
    cli_name: string;
    configured: string;
  }> = [
    {
      id: 'anthropic',
      label: 'Claude',
      cli_name: 'claude',
      configured: settings.claude_cli_path || '',
    },
    {
      id: 'gemini',
      label: 'Gemini (agy)',
      cli_name: 'agy',
      configured: settings.gemini_cli_path || '',
    },
    {
      id: 'openai',
      label: 'Codex',
      cli_name: 'codex',
      configured: settings.codex_cli_path || '',
    },
  ];

  const list: CliProviderStatus[] = defs.map((d) => {
    let resolved = resolveBinaryPath(d.configured, d.cli_name);
    let cliName = d.cli_name;
    if (!resolved && d.id === 'gemini') {
      const legacy = resolveBinaryPath('', 'gemini');
      if (legacy) {
        resolved = legacy;
        cliName = 'gemini';
      }
    }
    return {
      id: d.id,
      label: d.label,
      cli_name: cliName,
      command: resolved || d.configured || cliName,
      installed: Boolean(resolved),
      version: resolved ? readBinaryVersion(resolved) : null,
    };
  });

  cachedProviders = { at: Date.now(), key: cacheKey, list };
  return list;
}

export function resolveModelForRole(role: string): ModelRoutingRule {
  const settings = getSettings();
  const found = settings.model_routing_rules.find((r) => r.role === role);
  if (found) return found;
  return {
    role,
    label: role,
    provider: settings.default_provider || 'anthropic',
    model: 'sonnet',
    effort: 'medium',
    notes: '',
  };
}

export function pickIndependentReviewerProvider(
  authorProvider: string | null
): { provider: 'anthropic' | 'gemini' | 'openai'; model: string } | null {
  const settings = getSettings();
  const providers = detectCliProviders(settings);
  const byId = new Map(providers.map((p) => [p.id, p]));
  const normalizedAuthor = (authorProvider || 'anthropic').toLowerCase();

  const reviewRule = settings.model_routing_rules.find((r) => r.role === 'independent_review');
  const candidates: Array<{
    provider: 'anthropic' | 'gemini' | 'openai';
    model: string;
    enabled: boolean;
  }> = [
    {
      provider: 'openai',
      model: reviewRule?.provider === 'openai' ? reviewRule.model : 'default',
      enabled: Boolean(byId.get('openai')?.installed || settings.openai_api_key),
    },
    {
      provider: 'gemini',
      model: reviewRule?.provider === 'gemini' ? reviewRule.model : 'gemini-4-neon-medium',
      enabled: Boolean(byId.get('gemini')?.installed || settings.gemini_api_key),
    },
    {
      provider: 'anthropic',
      model: reviewRule?.provider === 'anthropic' ? reviewRule.model : 'opus',
      enabled: Boolean(byId.get('anthropic')?.installed || settings.anthropic_api_key),
    },
  ];

  // Prefer the configured review rule provider first if it differs from author & is installed
  if (reviewRule && reviewRule.provider !== 'cli' && reviewRule.provider !== 'simulated') {
    const idx = candidates.findIndex((c) => c.provider === reviewRule.provider);
    if (idx > 0) {
      const [picked] = candidates.splice(idx, 1);
      candidates.unshift(picked);
    }
  }

  // Must be from a different provider than the stage author
  const eligible = candidates.find((c) => c.enabled && c.provider !== normalizedAuthor);
  return eligible ? { provider: eligible.provider, model: eligible.model } : null;
}

function buildSystemWithRoutingSkill(system: string, settings: AppSettings): string {
  if (!settings.model_routing_skill_content?.trim()) return system;
  return `${system}\n\n---\nModel Routing & Division Policy:\n${settings.model_routing_skill_content.trim()}`;
}

function normalizeClaudeModelArg(model: string): string | null {
  const m = (model || '').trim().toLowerCase();
  if (!m || m === 'default' || m === 'claude-cli') return null;
  if (m === 'fable' || m.includes('fable')) return 'fable';
  if (m === 'opus' || m.includes('opus')) return 'opus';
  if (m === 'sonnet' || m.includes('sonnet')) return 'sonnet';
  if (m === 'haiku' || m.includes('haiku')) return 'haiku';
  return model.trim();
}

function normalizeEffort(effort?: EffortLevel): string {
  if (effort === 'xhigh') return 'max';
  if (effort === 'high' || effort === 'medium' || effort === 'low') return effort;
  return 'medium';
}

async function callClaudeCli(
  binPath: string,
  model: string,
  effort: EffortLevel | undefined,
  system: string,
  prompt: string,
  timeoutMs = 180_000
): Promise<string> {
  return new Promise((resolve, reject) => {
    const args = ['--print', '--no-session-persistence', '--tools', ''];
    const modelArg = normalizeClaudeModelArg(model);
    if (modelArg) {
      args.push('--model', modelArg);
    }
    if (effort) {
      args.push('--effort', normalizeEffort(effort));
    }
    if (system.trim()) {
      args.push('--system-prompt', system);
    }

    const child = spawn(binPath, args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: buildAugmentedEnv(),
    });

    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill('SIGTERM');
      reject(new Error('Claude CLI timed out'));
    }, timeoutMs);

    child.stdout?.on('data', (d) => {
      stdout += d.toString();
    });
    child.stderr?.on('data', (d) => {
      stderr += d.toString();
    });
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0 && stdout.trim()) {
        resolve(stdout.trim());
      } else {
        reject(new Error(stderr.trim() || stdout.trim() || `claude CLI exited with code ${code}`));
      }
    });

    child.stdin.write(prompt);
    child.stdin.end();
  });
}

async function callCodexCli(
  binPath: string,
  model: string,
  effort: EffortLevel | undefined,
  system: string,
  prompt: string,
  timeoutMs = 180_000
): Promise<string> {
  const tmpFile = path.join(
    os.tmpdir(),
    `relay-codex-${Date.now()}-${Math.random().toString(36).slice(2)}.txt`
  );

  return new Promise((resolve, reject) => {
    const args = [
      'exec',
      '--skip-git-repo-check',
      '--ephemeral',
      '--color',
      'never',
      '-o',
      tmpFile,
    ];
    const cleanModel = (model || '').trim();
    if (cleanModel && cleanModel !== 'default' && cleanModel !== 'codex-default') {
      args.push('-m', cleanModel);
    }
    if (effort) {
      args.push('-c', `model_reasoning_effort="${normalizeEffort(effort)}"`);
    }
    args.push('-');

    const child = spawn(binPath, args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: buildAugmentedEnv(),
    });

    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill('SIGTERM');
      try {
        fs.unlinkSync(tmpFile);
      } catch {
        // ignore
      }
      reject(new Error('Codex CLI timed out'));
    }, timeoutMs);

    child.stdout?.on('data', (d) => {
      stdout += d.toString();
    });
    child.stderr?.on('data', (d) => {
      stderr += d.toString();
    });
    child.on('error', (err) => {
      clearTimeout(timer);
      try {
        fs.unlinkSync(tmpFile);
      } catch {
        // ignore
      }
      reject(err);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      let fileOutput = '';
      try {
        if (fs.existsSync(tmpFile)) {
          fileOutput = fs.readFileSync(tmpFile, 'utf8').trim();
          fs.unlinkSync(tmpFile);
        }
      } catch {
        // ignore
      }
      const text = fileOutput || stdout.trim();
      if (code === 0 && text) {
        resolve(text);
      } else {
        reject(new Error(stderr.trim() || text || `codex CLI exited with code ${code}`));
      }
    });

    const combined = system.trim()
      ? `System instructions:\n${system.trim()}\n\nUser request:\n${prompt}`
      : prompt;
    child.stdin.write(combined);
    child.stdin.end();
  });
}

async function callGeminiCli(
  binPath: string,
  model: string,
  effort: EffortLevel | undefined,
  system: string,
  prompt: string,
  timeoutMs = 180_000
): Promise<string> {
  return new Promise((resolve, reject) => {
    const combined = system.trim()
      ? `System instructions:\n${system.trim()}\n\nUser request:\n${prompt}`
      : prompt;
    const isAgy = binPath === 'agy' || binPath.endsWith('/agy');
    const cleanModel = (model || '').trim();
    const args: string[] = [];

    if (isAgy) {
      args.push('--dangerously-skip-permissions');
      const eff = effort ? normalizeEffort(effort) : null;
      let agyModel = '';
      if (
        cleanModel &&
        cleanModel !== 'default' &&
        !cleanModel.startsWith('gemini-2.5-') &&
        !cleanModel.includes('claude') &&
        !cleanModel.includes('gpt')
      ) {
        agyModel =
          eff && /-(low|medium|high|xhigh)$/i.test(cleanModel)
            ? cleanModel.replace(/-(low|medium|high|xhigh)$/i, `-${eff}`)
            : cleanModel;
        args.push('--model', agyModel);
      }
      if (eff && (!agyModel || !/-(low|medium|high|xhigh)$/i.test(agyModel))) {
        args.push('--effort', eff);
      }
      args.push('--print', combined);
    } else {
      args.push('--yolo');
      if (cleanModel && cleanModel !== 'default') {
        args.push('-m', cleanModel);
      }
      args.push('-p', '');
    }

    const child = spawn(binPath, args, {
      stdio: [isAgy ? 'ignore' : 'pipe', 'pipe', 'pipe'],
      env: buildAugmentedEnv(),
    });

    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill('SIGTERM');
      reject(new Error(`${isAgy ? 'agy' : 'Gemini'} CLI timed out`));
    }, timeoutMs);

    child.stdout?.on('data', (d) => {
      stdout += d.toString();
    });
    child.stderr?.on('data', (d) => {
      stderr += d.toString();
    });
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0 && stdout.trim()) {
        resolve(stdout.trim());
      } else {
        reject(new Error(stderr.trim() || stdout.trim() || `${isAgy ? 'agy' : 'gemini'} CLI exited with code ${code}`));
      }
    });

    if (!isAgy && child.stdin) {
      child.stdin.write(combined);
      child.stdin.end();
    }
  });
}

export async function testCliProvider(
  providerId: 'anthropic' | 'gemini' | 'openai'
): Promise<{ ok: boolean; provider: CliProviderStatus; reply?: string; error?: string }> {
  const providers = detectCliProviders(undefined, true);
  const prov = providers.find((p) => p.id === providerId);
  if (!prov || !prov.installed) {
    return {
      ok: false,
      provider: prov || {
        id: providerId,
        label: providerId,
        cli_name: providerId === 'openai' ? 'codex' : providerId === 'gemini' ? 'agy' : 'claude',
        command: '',
        installed: false,
        version: null,
      },
      error: `${prov?.cli_name || providerId} CLI not found on this Mac.`,
    };
  }
  try {
    let reply = '';
    if (providerId === 'anthropic') {
      reply = await callClaudeCli(prov.command, 'haiku', 'low', 'Reply with exactly: OK', 'Reply with OK');
    } else if (providerId === 'openai') {
      reply = await callCodexCli(prov.command, 'default', 'low', 'Reply with exactly: OK', 'Reply with OK');
    } else {
      reply = await callGeminiCli(prov.command, 'default', 'low', 'Reply with exactly: OK', 'Reply with OK');
    }
    return { ok: true, provider: prov, reply: reply.slice(0, 120) };
  } catch (err) {
    return { ok: false, provider: prov, error: (err as Error).message };
  }
}

export async function generateCompletion(req: LLMRequest): Promise<LLMResult | null> {
  const settings = getSettings();
  const rule = resolveModelForRole(req.role);
  const rawProvider = req.overrideProvider || rule.provider || settings.default_provider || 'anthropic';
  const provider: 'anthropic' | 'gemini' | 'openai' =
    rawProvider === 'gemini' || rawProvider === 'openai' ? rawProvider : 'anthropic';
  const model = req.overrideModel || rule.model;
  const effort = req.effort || rule.effort || 'medium';
  const system = buildSystemWithRoutingSkill(req.system, settings);

  const cliProviders = detectCliProviders(settings);
  const cliById = new Map(cliProviders.map((p) => [p.id, p]));

  // Build CLI-first attempt order: requested provider first, then any other installed CLI
  const attempts: Array<{ p: 'anthropic' | 'gemini' | 'openai'; m: string }> = [
    { p: provider, m: model },
  ];
  if (provider !== 'anthropic' && cliById.get('anthropic')?.installed) {
    attempts.push({ p: 'anthropic', m: 'sonnet' });
  }
  if (provider !== 'openai' && cliById.get('openai')?.installed) {
    attempts.push({ p: 'openai', m: 'default' });
  }
  if (provider !== 'gemini' && cliById.get('gemini')?.installed) {
    attempts.push({ p: 'gemini', m: 'default' });
  }

  const timeoutMs = typeof req.timeoutMs === 'number' && req.timeoutMs >= 3_000 ? req.timeoutMs : 180_000;
  for (const attempt of attempts) {
    const cli = cliById.get(attempt.p);
    if (!cli?.installed) continue;
    try {
      if (attempt.p === 'anthropic') {
        const text = await callClaudeCli(cli.command, attempt.m, effort, system, req.prompt, timeoutMs);
        return { text, provider: 'anthropic', model: attempt.m || 'sonnet', simulated: false };
      }
      if (attempt.p === 'openai') {
        const text = await callCodexCli(cli.command, attempt.m, effort, system, req.prompt, timeoutMs);
        return { text, provider: 'openai', model: attempt.m || 'default', simulated: false };
      }
      if (attempt.p === 'gemini') {
        const text = await callGeminiCli(cli.command, attempt.m, effort, system, req.prompt, timeoutMs);
        return { text, provider: 'gemini', model: attempt.m || 'default', simulated: false };
      }
    } catch (err) {
      console.warn(`[AI CLI] Provider ${attempt.p} (${cli.cli_name}) failed:`, (err as Error).message);
    }
  }

  return null;
}
