import React, { useEffect, useState } from 'react';
import { Check, Copy, X } from 'lucide-react';
import type { AgentRecord, EffortLevel } from '@shared/types';
import { api } from '../lib/api';
import { ToggleSwitch } from './RelayPrimitives';

export interface ModelOption {
  key: string;
  label: string;
  provider: AgentRecord['provider'];
  model: string;
}

export const MODEL_OPTIONS: ModelOption[] = [
  { key: 'anthropic::fable', label: 'Claude Fable (flagship)', provider: 'anthropic', model: 'fable' },
  { key: 'anthropic::opus', label: 'Claude Opus', provider: 'anthropic', model: 'opus' },
  { key: 'anthropic::sonnet', label: 'Claude Sonnet', provider: 'anthropic', model: 'sonnet' },
  { key: 'anthropic::haiku', label: 'Claude Haiku', provider: 'anthropic', model: 'haiku' },
  { key: 'openai::gpt-6.3-astra', label: 'Codex Astra 6.3', provider: 'openai', model: 'gpt-6.3-astra' },
  { key: 'openai::default', label: 'Codex default', provider: 'openai', model: 'default' },
  { key: 'openai::gpt-6-astra', label: 'Codex GPT-6 Astra', provider: 'openai', model: 'gpt-6-astra' },
  { key: 'openai::gpt-6.2-sol', label: 'Codex GPT-6.2 Sol', provider: 'openai', model: 'gpt-6.2-sol' },
  { key: 'gemini::gemini-4-neon-medium', label: 'Gemini Neon (agy)', provider: 'gemini', model: 'gemini-4-neon-medium' },
  { key: 'gemini::gemini-4-carbon-low', label: 'Gemini Carbon Fast (agy)', provider: 'gemini', model: 'gemini-4-carbon-low' },
  { key: 'gemini::gemini-2.5-pro', label: 'Gemini Pro', provider: 'gemini', model: 'gemini-2.5-pro' },
  { key: 'gemini::gemini-2.5-flash', label: 'Gemini Flash', provider: 'gemini', model: 'gemini-2.5-flash' },
];

export interface StageModelOption {
  key: string;
  label: string;
  sublabel?: string;
  provider: 'anthropic' | 'gemini' | 'openai' | null;
  model: string | null;
}

export const STAGE_MODEL_OPTIONS: StageModelOption[] = [
  { key: 'auto', label: 'Auto', sublabel: 'Relay picks', provider: null, model: null },
  { key: 'anthropic::opus', label: 'Claude Opus', sublabel: 'Anthropic', provider: 'anthropic', model: 'opus' },
  { key: 'anthropic::fable', label: 'Claude Fable', sublabel: 'Anthropic', provider: 'anthropic', model: 'fable' },
  { key: 'anthropic::sonnet', label: 'Claude Sonnet', sublabel: 'Anthropic', provider: 'anthropic', model: 'sonnet' },
  { key: 'openai::gpt-6.3-astra', label: 'Astra 6.3', sublabel: 'Codex', provider: 'openai', model: 'gpt-6.3-astra' },
  { key: 'openai::gpt-6.2-sol', label: 'Sol 6.2', sublabel: 'Codex', provider: 'openai', model: 'gpt-6.2-sol' },
  { key: 'gemini::gemini-4-neon-medium', label: 'Gemini Neon', sublabel: 'agy', provider: 'gemini', model: 'gemini-4-neon-medium' },
  { key: 'gemini::gemini-4-carbon-low', label: 'Gemini Carbon Fast', sublabel: 'agy', provider: 'gemini', model: 'gemini-4-carbon-low' },
];

export const CREATIVE_MODEL_PRESETS = [
  { value: '', label: 'Auto' },
  { value: 'creative:opus', label: 'Claude Opus' },
  { value: 'creative:fable', label: 'Claude Fable' },
  { value: 'creative:astra', label: 'Astra 6.3' },
  { value: 'creative:gemini', label: 'Gemini Neon' },
] as const;

export const MODELS_BY_PROVIDER: Record<'anthropic' | 'gemini' | 'openai', Array<{ model: string; label: string }>> = {
  anthropic: [
    { model: 'opus', label: 'Opus' },
    { model: 'sonnet', label: 'Sonnet' },
    { model: 'fable', label: 'Fable (flagship)' },
    { model: 'haiku', label: 'Haiku (Tier 0)' },
  ],
  gemini: [
    { model: 'gemini-4-neon-medium', label: 'Neon (agy)' },
    { model: 'gemini-4-carbon-low', label: 'Carbon Fast (agy)' },
    { model: 'gemini-2.5-pro', label: 'Pro' },
    { model: 'gemini-2.5-flash', label: 'Flash' },
    { model: 'default', label: 'Default' },
  ],
  openai: [
    { model: 'gpt-6.3-astra', label: 'Astra 6.3' },
    { model: 'default', label: 'Default' },
    { model: 'gpt-6-astra', label: 'GPT-6 Astra' },
    { model: 'gpt-6.2-sol', label: 'GPT-6.2 Sol' },
    { model: 'o3', label: 'o3' },
  ],
};

export function formatFriendlyModel(provider: string, model: string): string {
  const m = (model || '').toLowerCase();
  if (m.includes('fable')) return 'Claude Fable';
  if (m.includes('opus')) return 'Claude Opus';
  if (m.includes('sonnet')) return 'Claude Sonnet';
  if (m.includes('haiku')) return 'Claude Haiku';
  if (provider === 'openai') {
    if (!m || m === 'default' || m === 'codex-default') return 'Codex default';
    if (m === 'gpt-6.3-astra') return 'Astra 6.3 (Codex)';
    if (m === 'gpt-6-astra') return 'Codex GPT-6 Astra';
    if (m === 'gpt-6.2-sol') return 'Codex GPT-6.2 Sol';
    return `Codex ${model}`;
  }
  if (m.includes('neon')) return 'Gemini Neon';
  if (m.includes('carbon')) return 'Gemini Carbon';
  if (m.includes('gemini') && m.includes('pro')) return 'Gemini Pro';
  if (m.includes('gemini') && m.includes('flash')) return 'Gemini Flash';
  if (provider === 'gemini') return 'Gemini default';
  const match = MODEL_OPTIONS.find((o) => o.model === model && o.provider === provider);
  if (match) return match.label;
  return model || 'Claude Sonnet';
}

export function findModelOptionKey(provider: string, model: string): string {
  const normProv = provider === 'cli' || provider === 'simulated' ? 'anthropic' : provider;
  const m = (model || '').toLowerCase();
  if (normProv === 'anthropic') {
    if (m.includes('opus')) return 'anthropic::opus';
    if (m.includes('haiku')) return 'anthropic::haiku';
    return 'anthropic::sonnet';
  }
  if (normProv === 'openai') {
    const exact = MODEL_OPTIONS.find((o) => o.provider === 'openai' && o.model === model);
    return exact ? exact.key : 'openai::default';
  }
  if (normProv === 'gemini') {
    if (m.includes('flash')) return 'gemini::gemini-2.5-flash';
    return 'gemini::gemini-2.5-pro';
  }
  return 'anthropic::sonnet';
}

interface AddAgentDialogProps {
  open: boolean;
  onClose: () => void;
  onCreated: (agent: AgentRecord, runOnOwnMac: boolean) => void;
}

export function AddAgentDialog({ open, onClose, onCreated }: AddAgentDialogProps) {
  const [name, setName] = useState('');
  const [role, setRole] = useState('');
  const [specialty, setSpecialty] = useState('');
  const [where, setWhere] = useState<'own_mac' | 'this_mac'>('own_mac');
  const [autoAssign, setAutoAssign] = useState(true);
  const [modelKey, setModelKey] = useState('anthropic::sonnet');
  const [effort, setEffort] = useState<EffortLevel>('medium');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  if (!open) return null;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!name.trim()) {
      setError('Enter an agent name.');
      return;
    }
    setSubmitting(true);
    setError(null);
    try {
      const opt = MODEL_OPTIONS.find((o) => o.key === modelKey) || MODEL_OPTIONS[1];
      const { agent } = await api.createAgent({
        name: name.trim(),
        title: role.trim() || 'Specialist',
        specialty: specialty.trim(),
        run_on_hub: where === 'this_mac',
        auto_assign: autoAssign,
        provider: opt.provider,
        model: opt.model,
        effort,
      });
      const runOnOwnMac = where === 'own_mac';
      setName('');
      setRole('');
      setSpecialty('');
      setWhere('own_mac');
      setAutoAssign(true);
      setModelKey('anthropic::sonnet');
      setEffort('medium');
      onCreated(agent, runOnOwnMac);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div
      className="m-scrim fixed inset-0 z-50 flex items-center justify-center p-4"
      style={{ background: 'var(--scrim)' }}
      onClick={onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Add agent"
        className="m-pop w-full"
        style={{
          maxWidth: 540,
          background: 'var(--raised)',
          border: '1.5px solid var(--rule)',
          borderRadius: 28,
          padding: 24,
          display: 'flex',
          flexDirection: 'column',
          gap: 16,
          boxShadow: 'var(--shadow-elevated)',
        }}
        onClick={(e) => e.stopPropagation()}
      >
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
          <h2 style={{ margin: 0, fontSize: 18, fontWeight: 500, color: 'var(--text)' }}>
            Add agent
          </h2>
          <button type="button" className="m-icon" aria-label="Close" onClick={onClose}>
            <X size={18} strokeWidth={1.6} />
          </button>
        </div>

        <form onSubmit={handleSubmit} style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
          {error && <div style={{ fontSize: 13, color: 'var(--red)' }}>{error}</div>}

          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12 }}>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              <label style={{ fontSize: 13, color: 'var(--muted)' }}>Name</label>
              <input
                type="text"
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="Agent name"
                className="r-field"
                autoFocus
              />
            </div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              <label style={{ fontSize: 13, color: 'var(--muted)' }}>Role</label>
              <input
                type="text"
                value={role}
                onChange={(e) => setRole(e.target.value)}
                placeholder="Design, Dev, Video…"
                className="r-field"
              />
            </div>
          </div>

          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            <label style={{ fontSize: 13, color: 'var(--muted)' }}>
              {name.trim() ? `What ${name.trim()} does` : 'What this agent does'}
            </label>
            <textarea
              rows={3}
              value={specialty}
              onChange={(e) => setSpecialty(e.target.value)}
              placeholder="What stages and deliverables Relay should route here"
              className="r-textarea"
            />
          </div>

          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            <label style={{ fontSize: 13, color: 'var(--muted)' }}>Where it runs</label>
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
              <button
                type="button"
                className="r-choice text-left"
                data-checked={where === 'own_mac'}
                onClick={() => setWhere('own_mac')}
              >
                <div style={{ display: 'flex', alignItems: 'flex-start', gap: 10 }}>
                  <RadioDot checked={where === 'own_mac'} />
                  <div>
                    <div style={{ fontSize: 14, color: 'var(--text)', lineHeight: 1.3 }}>
                      Its own Mac
                    </div>
                    <div style={{ fontSize: 12, color: 'var(--muted)', marginTop: 4 }}>
                      Connect it with a code next
                    </div>
                  </div>
                </div>
              </button>

              <button
                type="button"
                className="r-choice text-left"
                data-checked={where === 'this_mac'}
                onClick={() => setWhere('this_mac')}
              >
                <div style={{ display: 'flex', alignItems: 'flex-start', gap: 10 }}>
                  <RadioDot checked={where === 'this_mac'} />
                  <div>
                    <div style={{ fontSize: 14, color: 'var(--text)', lineHeight: 1.3 }}>
                      This Mac
                    </div>
                    <div style={{ fontSize: 12, color: 'var(--muted)', marginTop: 4 }}>
                      Runs next to Relay
                    </div>
                  </div>
                </div>
              </button>
            </div>
          </div>

          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12 }}>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              <label style={{ fontSize: 13, color: 'var(--muted)' }}>Model</label>
              <select
                value={modelKey}
                onChange={(e) => setModelKey(e.target.value)}
                className="r-select"
                style={{ height: 40 }}
              >
                {MODEL_OPTIONS.map((opt) => (
                  <option key={opt.key} value={opt.key}>
                    {opt.label}
                  </option>
                ))}
              </select>
            </div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              <label style={{ fontSize: 13, color: 'var(--muted)' }}>Effort</label>
              <select
                value={effort}
                onChange={(e) => setEffort(e.target.value as EffortLevel)}
                className="r-select"
                style={{ height: 40 }}
              >
                <option value="low">Low</option>
                <option value="medium">Medium</option>
                <option value="high">High</option>
                <option value="xhigh">Max</option>
              </select>
            </div>
          </div>

          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 12,
              border: '1.5px solid var(--rule)',
              borderRadius: 16,
              padding: '12px 14px',
            }}
          >
            <div>
              <div style={{ fontSize: 14, color: 'var(--text)' }}>Auto-assign to projects</div>
              <div style={{ fontSize: 12, color: 'var(--muted)', marginTop: 2 }}>
                Turn off for chat and manual stage assignment only
              </div>
            </div>
            <ToggleSwitch
              checked={autoAssign}
              onChange={setAutoAssign}
              ariaLabel="Auto-assign to projects"
            />
          </div>

          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 10, marginTop: 6 }}>
            <button type="button" onClick={onClose} className="r-btn-secondary">
              <span className="lbl">Cancel</span>
            </button>
            <button type="submit" disabled={submitting} className="r-btn-primary">
              <span className="lbl">{submitting ? 'Adding…' : 'Add agent'}</span>
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}

interface ConnectMacDialogProps {
  open: boolean;
  agents: AgentRecord[];
  initialAgentId?: string | null;
  hubAddress: string;
  hubPort: number;
  onClose: () => void;
  onNotify: (msg: string) => void;
}

export function ConnectMacDialog({
  open,
  agents,
  initialAgentId,
  hubAddress,
  hubPort,
  onClose,
  onNotify,
}: ConnectMacDialogProps) {
  const [agentId, setAgentId] = useState<string>(initialAgentId || agents[0]?.id || '');
  const [connectCode, setConnectCode] = useState<string>('K7Q-4PM');
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (!open) return;
    const target = initialAgentId || agents.find((a) => a.status === 'offline')?.id || agents[0]?.id || '';
    setAgentId(target);
    if (target) {
      void api
        .createAgentConnectCode(target)
        .then((res) => setConnectCode(res.code))
        .catch(() => {});
    }
  }, [open, initialAgentId]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  if (!open) return null;

  const host = hubAddress || '127.0.0.1';
  const port = hubPort || 4181;
  const connectCommand = `curl -fsSL http://${host}:${port}/worker/connect.sh | bash -s -- ${connectCode}`;
  const targetAgent = agents.find((a) => a.id === agentId);
  const isConnected = Boolean(targetAgent && targetAgent.status !== 'offline');

  return (
    <div
      className="m-scrim fixed inset-0 z-50 flex items-center justify-center p-4"
      style={{ background: 'var(--scrim)' }}
      onClick={onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Connect a Mac"
        className="m-pop w-full"
        style={{
          maxWidth: 480,
          background: 'var(--raised)',
          border: '1.5px solid var(--rule)',
          borderRadius: 28,
          padding: 24,
          display: 'flex',
          flexDirection: 'column',
          gap: 16,
          boxShadow: 'var(--shadow-elevated)',
        }}
        onClick={(e) => e.stopPropagation()}
      >
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
          <h2 style={{ margin: 0, fontSize: 18, fontWeight: 500 }}>Connect a Mac</h2>
          <button type="button" className="m-icon" aria-label="Close" onClick={onClose}>
            <X size={18} strokeWidth={1.6} />
          </button>
        </div>

        <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
          <label style={{ fontSize: 13, color: 'var(--muted)' }}>Agent</label>
          <select
            value={agentId}
            onChange={async (e) => {
              const id = e.target.value;
              setAgentId(id);
              const res = await api.createAgentConnectCode(id);
              setConnectCode(res.code);
            }}
            className="r-select"
            style={{ height: 40 }}
          >
            {agents.map((a) => (
              <option key={a.id} value={a.id}>
                {a.name} · {a.title}
              </option>
            ))}
          </select>
        </div>

        <ol style={{ margin: 0, padding: 0, listStyle: 'none', display: 'flex', flexDirection: 'column', gap: 16 }}>
          <li style={{ display: 'flex', gap: 12, alignItems: 'flex-start' }}>
            <StepNum n={1} />
            <div>
              <div style={{ fontSize: 14 }}>On the agent’s Mac, open Terminal</div>
              <div style={{ fontSize: 12, color: 'var(--muted)', marginTop: 2 }}>
                Applications › Utilities › Terminal.
              </div>
            </div>
          </li>

          <li style={{ display: 'flex', gap: 12, alignItems: 'flex-start' }}>
            <StepNum n={2} />
            <div style={{ flex: 1, minWidth: 0 }}>
              <div style={{ fontSize: 14 }}>Paste this and press Return</div>
              <div
                style={{
                  marginTop: 8,
                  border: '1.5px solid var(--rule)',
                  borderRadius: 14,
                  padding: '10px 12px',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 10,
                }}
              >
                <code
                  style={{
                    fontFamily: 'var(--font-mono)',
                    fontSize: 13,
                    color: 'var(--text)',
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                    whiteSpace: 'nowrap',
                  }}
                >
                  {connectCommand}
                </code>
                <button
                  type="button"
                  onClick={async () => {
                    await navigator.clipboard.writeText(connectCommand);
                    setCopied(true);
                    onNotify('Command copied');
                    setTimeout(() => setCopied(false), 1800);
                  }}
                  className="r-btn-secondary"
                >
                  {copied ? <Check size={14} /> : <Copy size={14} />}
                  <span className="lbl">{copied ? 'Copied' : 'Copy'}</span>
                </button>
              </div>
            </div>
          </li>

          <li style={{ display: 'flex', gap: 12, alignItems: 'flex-start' }}>
            <StepNum n={3} />
            <div>
              <div style={{ fontSize: 14 }}>Wait for it to show here</div>
              <div style={{ fontSize: 12, color: 'var(--muted)', marginTop: 2 }}>
                It runs in the background and stays connected after restart.
              </div>
            </div>
          </li>
        </ol>

        <div
          style={{
            border: isConnected ? '1.5px solid var(--green)' : '1.5px solid var(--rule)',
            borderRadius: 16,
            padding: '12px 14px',
            display: 'flex',
            alignItems: 'center',
            gap: 10,
            fontSize: 13,
            color: isConnected ? 'var(--text)' : 'var(--muted)',
          }}
        >
          {isConnected ? (
            <>
              <Check size={15} strokeWidth={2} style={{ color: 'var(--green)', flex: 'none' }} />
              <span>
                Connected · {targetAgent?.machine_name || `${targetAgent?.name || 'Agent'}’s Mac`}
              </span>
            </>
          ) : (
            <>
              <span className="m-orbit" aria-hidden="true" />
              <span>
                Waiting for {targetAgent?.name || 'agent'}’s Mac · code works for 10 minutes
              </span>
            </>
          )}
        </div>
      </div>
    </div>
  );
}

function StepNum({ n }: { n: number }) {
  return (
    <span
      style={{
        width: 24,
        height: 24,
        borderRadius: 12,
        border: '1.5px solid var(--rule)',
        display: 'inline-flex',
        alignItems: 'center',
        justifyContent: 'center',
        fontSize: 12,
        color: 'var(--muted)',
        flex: 'none',
        marginTop: 1,
      }}
    >
      <span className="lbl">{n}</span>
    </span>
  );
}

function RadioDot({ checked }: { checked: boolean }) {
  return (
    <span
      aria-hidden="true"
      style={{
        width: 16,
        height: 16,
        borderRadius: 8,
        border: checked ? '5px solid var(--text)' : '1.5px solid var(--field)',
        background: checked ? 'var(--bg)' : 'transparent',
        flex: 'none',
        marginTop: 1,
      }}
    />
  );
}
