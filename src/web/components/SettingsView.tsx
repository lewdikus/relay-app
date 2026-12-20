import React, { useEffect, useMemo, useState } from 'react';
import { Bot, ChevronRight, Cpu, Plug, Plus, SlidersHorizontal, Smartphone, Trash2 } from 'lucide-react';
import type {
  AgentRecord,
  AppearanceMode,
  ApprovalCadence,
  CliProviderStatus,
  EffortLevel,
  HaceStatusInfo,
  InboundSource,
  IntegrationKey,
  ModelRoutingRule,
  OutboundWebhook,
  ProjectWithStages,
  ReviewPolicy,
} from '@shared/types';
import { api, type UiSettings } from '../lib/api';
import {
  ConfirmDialog,
  formatTimeAgoCompact,
  RelayMark,
  StatusBadge,
  ToggleSwitch,
} from './RelayPrimitives';
import {
  AddAgentDialog,
  ConnectMacDialog,
  findModelOptionKey,
  formatFriendlyModel,
  MODEL_OPTIONS,
  MODELS_BY_PROVIDER,
} from './AgentDialogs';

export type SettingsTab = 'general' | 'agents' | 'models' | 'connections' | 'yueh';

interface Props {
  settings: UiSettings;
  cliProviders: CliProviderStatus[];
  agents: AgentRecord[];
  projects: ProjectWithStages[];
  apiKeys: IntegrationKey[];
  webhooks: OutboundWebhook[];
  haceStatus?: HaceStatusInfo;
  hubAddress: string;
  hubPort: number;
  initialTab?: SettingsTab;
  initialAgentId?: string | null;
  onChangeAppearance: (mode: AppearanceMode) => void;
  onNotify: (msg: string) => void;
  onRefresh: () => void;
}

export function SettingsView({
  settings,
  cliProviders,
  agents,
  projects,
  apiKeys,
  webhooks,
  haceStatus,
  hubAddress,
  hubPort,
  initialTab = 'general',
  initialAgentId,
  onChangeAppearance,
  onNotify,
  onRefresh,
}: Props) {
  const [tab, setTab] = useState<SettingsTab>(initialTab);
  const [editingAgentId, setEditingAgentId] = useState<string | null>(initialAgentId || null);
  const [addAgentOpen, setAddAgentOpen] = useState(false);
  const [connectAgentId, setConnectAgentId] = useState<string | null>(null);
  const [confirmRemoveAgent, setConfirmRemoveAgent] = useState<AgentRecord | null>(null);

  // General state
  const [requireBrief, setRequireBrief] = useState(settings.require_brief_approval);
  const [autoAdvance, setAutoAdvance] = useState(settings.auto_advance_default);
  const [reviewPolicy, setReviewPolicy] = useState<ReviewPolicy>(settings.review_policy || 'normal_and_high');
  const [approvalCadence, setApprovalCadence] = useState<ApprovalCadence>(
    settings.approval_cadence || 'checkpoints'
  );
  const [autoFixRounds, setAutoFixRounds] = useState(
    typeof settings.auto_fix_review_rounds === 'number' ? settings.auto_fix_review_rounds : 2
  );
  const [maxAttempts, setMaxAttempts] = useState(settings.max_attempts_default || 3);
  const [appearance, setAppearance] = useState<AppearanceMode>(settings.appearance || 'dark');
  const [clientFolder, setClientFolder] = useState(settings.client_folder || '~/clients');
  const [editingClientFolder, setEditingClientFolder] = useState(false);
  const [haceDefaultEmail, setHaceDefaultEmail] = useState(
    settings.hace_default_reviewer_email || 'luke@joinamply.com'
  );
  const [editingHaceEmail, setEditingHaceEmail] = useState(false);
  const [testingHace, setTestingHace] = useState(false);

  // Agent setup state
  const [agentDraft, setAgentDraft] = useState<Partial<AgentRecord>>({});
  const [editingTools, setEditingTools] = useState(false);
  const [toolsText, setToolsText] = useState('');
  const [editingFolders, setEditingFolders] = useState(false);

  // Built-in Relay setup state
  const [relayDescription, setRelayDescription] = useState(settings.relay_description || '');

  // Models state
  const [routingRules, setRoutingRules] = useState<ModelRoutingRule[]>(settings.model_routing_rules || []);
  const [editingCliProvider, setEditingCliProvider] = useState<null | 'anthropic' | 'gemini' | 'openai'>(null);
  const [cliPathDraft, setCliPathDraft] = useState('');
  const [testingProvider, setTestingProvider] = useState<null | 'anthropic' | 'gemini' | 'openai'>(null);

  // Connections state
  const [addingSource, setAddingSource] = useState(false);
  const [newSourceName, setNewSourceName] = useState('');
  const [newSourceAdapter, setNewSourceAdapter] = useState<InboundSource['adapter']>('generic');
  const [addingSlack, setAddingSlack] = useState(false);
  const [newSlackName, setNewSlackName] = useState('');
  const [newSlackUrl, setNewSlackUrl] = useState('');

  // Yueh pairing state (6 numeric digits for Yueh desktop)
  const [pairCode, setPairCode] = useState<string>('000000');

  useEffect(() => {
    if (initialTab) setTab(initialTab);
  }, [initialTab]);

  useEffect(() => {
    setEditingAgentId(initialAgentId || null);
  }, [initialAgentId]);

  useEffect(() => {
    setRelayDescription(settings.relay_description || '');
  }, [settings.relay_description]);

  const activeAgent =
    editingAgentId && editingAgentId !== 'orchestrator'
      ? agents.find((a) => a.id === editingAgentId) || null
      : null;

  useEffect(() => {
    if (activeAgent) {
      setAgentDraft({
        name: activeAgent.name,
        title: activeAgent.title,
        specialty: activeAgent.specialty,
        provider: activeAgent.provider,
        model: activeAgent.model,
        effort: activeAgent.effort || 'medium',
        working_dir: activeAgent.working_dir,
        shared_repo_dir: activeAgent.shared_repo_dir,
        skills_dir: activeAgent.skills_dir,
        memory_dir: activeAgent.memory_dir,
        handoffs_dir: activeAgent.handoffs_dir,
        account_name: activeAgent.account_name,
        run_on_hub: activeAgent.run_on_hub,
        auto_assign: activeAgent.auto_assign !== false,
        tools: activeAgent.tools,
      });
      setToolsText((activeAgent.tools || []).join(', '));
      setEditingTools(false);
      setEditingFolders(false);
    }
  }, [activeAgent?.id, activeAgent?.updated_at]);

  useEffect(() => {
    setRoutingRules(settings.model_routing_rules || []);
  }, [settings.model_routing_rules]);

  useEffect(() => {
    if (tab === 'yueh') {
      void api.createPairingCode('Yueh desktop').then((r) => setPairCode(r.code)).catch(() => {});
    }
  }, [tab]);

  const assignedStageCount = useMemo(() => {
    if (!confirmRemoveAgent) return 0;
    let count = 0;
    for (const p of projects) {
      for (const s of p.stages) {
        if (s.owner === confirmRemoveAgent.id && s.state !== 'completed' && s.state !== 'skipped') {
          count++;
        }
      }
    }
    return count;
  }, [projects, confirmRemoveAgent]);

  const relayPlanRule = routingRules.find((r) => r.role === 'orchestrator_plan') || routingRules[0];

  const saveGeneralPatch = async (patch: Parameters<typeof api.updateSettings>[0]) => {
    await api.updateSettings(patch);
    onRefresh();
  };

  const saveRelay = async () => {
    await api.updateSettings({
      relay_description: relayDescription.trim(),
      model_routing_rules: routingRules,
    });
    onRefresh();
    onNotify('Relay saved');
  };

  const saveAgent = async () => {
    if (!activeAgent) return;
    const tools = toolsText
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    await api.updateAgent(activeAgent.id, {
      ...agentDraft,
      name: (agentDraft.name || activeAgent.name).trim() || activeAgent.name,
      title: (agentDraft.title || activeAgent.title).trim() || activeAgent.title,
      tools,
    });
    setEditingTools(false);
    setEditingFolders(false);
    onRefresh();
    onNotify(`${(agentDraft.name || activeAgent.name).trim()} saved`);
  };

  const handleRemoveAgent = async () => {
    if (!confirmRemoveAgent) return;
    const target = confirmRemoveAgent;
    setConfirmRemoveAgent(null);
    await api.deleteAgent(target.id);
    setEditingAgentId(null);
    onRefresh();
    onNotify(`${target.name} removed`);
  };

  const saveModels = async () => {
    await api.updateSettings({ model_routing_rules: routingRules });
    onRefresh();
    onNotify('Models saved');
  };

  const saveCliPath = async (provider: 'anthropic' | 'gemini' | 'openai') => {
    const field =
      provider === 'anthropic'
        ? 'claude_cli_path'
        : provider === 'gemini'
          ? 'gemini_cli_path'
          : 'codex_cli_path';
    await api.updateSettings({ [field]: cliPathDraft.trim() });
    setEditingCliProvider(null);
    setCliPathDraft('');
    onRefresh();
    onNotify('CLI path saved');
  };

  const runCliTest = async (provider: 'anthropic' | 'gemini' | 'openai', label: string) => {
    setTestingProvider(provider);
    try {
      const res = await api.testCliProvider(provider);
      onRefresh();
      if (res.ok) {
        onNotify(`${label} CLI responded`);
      } else {
        onNotify(res.error || `${label} CLI test failed`);
      }
    } catch (err) {
      onNotify((err as Error).message);
    } finally {
      setTestingProvider(null);
    }
  };

  const yuehDevices = apiKeys.filter((k) => k.provider === 'yueh');

  const navItems: Array<{ id: SettingsTab; label: string; icon: React.ComponentType<{ size?: number; strokeWidth?: number }> }> = [
    { id: 'general', label: 'General', icon: SlidersHorizontal },
    { id: 'agents', label: 'Agents', icon: Bot },
    { id: 'models', label: 'Models', icon: Cpu },
    { id: 'connections', label: 'Connections', icon: Plug },
    { id: 'yueh', label: 'Yueh', icon: Smartphone },
  ];

  const cliById = useMemo(
    () => new Map(cliProviders.map((p) => [p.id, p])),
    [cliProviders]
  );

  const providerInstalled = (prov: string): boolean => {
    const norm = prov === 'cli' ? 'anthropic' : prov;
    return Boolean(cliById.get(norm as 'anthropic' | 'gemini' | 'openai')?.installed);
  };

  const fallbackProviderName = cliById.get('anthropic')?.installed
    ? 'Claude'
    : cliById.get('openai')?.installed
      ? 'Codex'
      : cliById.get('gemini')?.installed
        ? 'Gemini'
        : 'local fallback';

  return (
    <div className="flex h-full flex-col min-h-0">
      <header
        style={{
          height: 64,
          flex: 'none',
          padding: '0 24px',
          borderBottom: '1px solid var(--rule)',
          display: 'flex',
          alignItems: 'center',
        }}
      >
        <h1 style={{ margin: 0, fontSize: 15, fontWeight: 500 }}>Settings</h1>
      </header>

      <div className="flex-1 min-h-0 flex flex-col md:flex-row">
        {/* Left Settings Sub-nav */}
        <aside
          style={{
            width: 210,
            flex: 'none',
            borderRight: '1px solid var(--rule)',
            padding: 12,
            display: 'flex',
            flexDirection: 'column',
            gap: 2,
          }}
        >
          {navItems.map(({ id, label, icon: Icon }) => {
            const active = tab === id;
            return (
              <button
                key={id}
                type="button"
                onClick={() => {
                  setTab(id);
                  if (id === 'agents') setEditingAgentId(null);
                }}
                className="m-row text-left"
                style={{
                  height: 36,
                  padding: '0 12px',
                  borderRadius: 10,
                  display: 'flex',
                  alignItems: 'center',
                  gap: 10,
                  fontSize: 14,
                  background: active ? 'var(--active)' : 'transparent',
                  color: active ? 'var(--text)' : 'var(--muted)',
                }}
              >
                <Icon size={16} strokeWidth={1.6} />
                <span className="lbl">{label}</span>
              </button>
            );
          })}
        </aside>

        {/* Right Settings Content */}
        <section className="flex-1 overflow-y-auto" style={{ padding: '28px 36px' }}>
          <div style={{ maxWidth: 740, display: 'flex', flexDirection: 'column', gap: 22 }}>
            {/* GENERAL (Settings.png) */}
            {tab === 'general' && (
              <>
                <h2 style={{ margin: 0, fontSize: 22, fontWeight: 500 }}>General</h2>

                <div
                  style={{
                    border: '1.5px solid var(--rule)',
                    borderRadius: 20,
                    overflow: 'hidden',
                  }}
                >
                  <RowBetween border>
                    <span>Approve each brief before stage 1</span>
                    <ToggleSwitch
                      checked={requireBrief}
                      onChange={(v) => {
                        setRequireBrief(v);
                        void saveGeneralPatch({ require_brief_approval: v });
                      }}
                      ariaLabel="Approve each brief before stage 1"
                    />
                  </RowBetween>

                  <RowBetween border>
                    <span>Move to the next stage on its own</span>
                    <ToggleSwitch
                      checked={autoAdvance}
                      onChange={(v) => {
                        setAutoAdvance(v);
                        void saveGeneralPatch({ auto_advance_default: v });
                      }}
                      ariaLabel="Move to the next stage on its own"
                    />
                  </RowBetween>

                  <RowBetween border>
                    <span>Reviews after each stage</span>
                    <select
                      value={reviewPolicy}
                      onChange={(e) => {
                        const val = e.target.value as ReviewPolicy;
                        setReviewPolicy(val);
                        void saveGeneralPatch({ review_policy: val });
                      }}
                      className="r-select"
                    >
                      <option value="all">Every stage</option>
                      <option value="normal_and_high">Normal and high risk</option>
                      <option value="high_only">High risk only</option>
                      <option value="none">Off</option>
                    </select>
                  </RowBetween>

                  <RowBetween border>
                    <span>Send to Needs you for sign-off</span>
                    <select
                      value={approvalCadence}
                      onChange={(e) => {
                        const val = e.target.value as ApprovalCadence;
                        setApprovalCadence(val);
                        void saveGeneralPatch({ approval_cadence: val });
                      }}
                      className="r-select"
                    >
                      <option value="checkpoints">Decisions, previews & final delivery</option>
                      <option value="tier2_and_up">Every high-risk stage</option>
                      <option value="every_stage">Every stage</option>
                    </select>
                  </RowBetween>

                  <RowBetween border>
                    <span>Auto-fix rounds before asking you</span>
                    <input
                      type="number"
                      min={0}
                      max={5}
                      value={autoFixRounds}
                      onChange={(e) => {
                        const n = Math.max(0, Math.min(5, Number(e.target.value) || 0));
                        setAutoFixRounds(n);
                        void saveGeneralPatch({ auto_fix_review_rounds: n });
                      }}
                      className="r-field"
                      style={{ width: 64, height: 34, textAlign: 'center' }}
                    />
                  </RowBetween>

                  <RowBetween>
                    <span>Tries before a stage stops</span>
                    <input
                      type="number"
                      min={1}
                      max={10}
                      value={maxAttempts}
                      onChange={(e) => {
                        const n = Math.max(1, Math.min(10, Number(e.target.value) || 3));
                        setMaxAttempts(n);
                        void saveGeneralPatch({ max_attempts_default: n });
                      }}
                      className="r-field"
                      style={{ width: 64, height: 34, textAlign: 'center' }}
                    />
                  </RowBetween>
                </div>

                {/* Appearance */}
                <div
                  style={{
                    border: '1.5px solid var(--rule)',
                    borderRadius: 20,
                    padding: '16px 20px',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                  }}
                >
                  <span style={{ fontSize: 14 }}>Appearance</span>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 18 }}>
                    {(['auto', 'light', 'dark'] as const).map((m) => {
                      const active = appearance === m;
                      return (
                        <button
                          key={m}
                          type="button"
                          onClick={() => {
                            setAppearance(m);
                            onChangeAppearance(m);
                            void saveGeneralPatch({ appearance: m });
                          }}
                          style={{
                            fontSize: 14,
                            fontWeight: active ? 500 : 400,
                            color: active ? 'var(--text)' : 'var(--muted)',
                            borderBottom: active ? '1.5px solid var(--text)' : '1.5px solid transparent',
                            paddingBottom: 3,
                            textTransform: 'capitalize',
                          }}
                        >
                          {m}
                        </button>
                      );
                    })}
                  </div>
                </div>

                {/* THIS MAC */}
                <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                  <span className="r-mono">THIS MAC</span>
                  <div
                    style={{
                      border: '1.5px solid var(--rule)',
                      borderRadius: 20,
                      overflow: 'hidden',
                    }}
                  >
                    <RowBetween border>
                      <span>Studio hub</span>
                      <StatusBadge word="Online" />
                    </RowBetween>
                    <RowBetween>
                      <div>
                        <div>Client folder</div>
                        {editingClientFolder ? (
                          <div style={{ display: 'flex', gap: 8, marginTop: 8 }}>
                            <input
                              type="text"
                              value={clientFolder}
                              onChange={(e) => setClientFolder(e.target.value)}
                              className="r-field"
                              style={{ height: 34, width: 260 }}
                            />
                            <button
                              type="button"
                              onClick={() => {
                                setEditingClientFolder(false);
                                void saveGeneralPatch({ client_folder: clientFolder });
                                onNotify('Client folder updated');
                              }}
                              className="r-btn-primary"
                            >
                              Save
                            </button>
                          </div>
                        ) : (
                          <div style={{ fontSize: 12, color: 'var(--muted)', marginTop: 2 }}>
                            {clientFolder.replace(/^~\//, '')}
                          </div>
                        )}
                      </div>
                      {!editingClientFolder && (
                        <button
                          type="button"
                          onClick={() => setEditingClientFolder(true)}
                          className="r-btn-secondary"
                        >
                          Change
                        </button>
                      )}
                    </RowBetween>
                  </div>
                </div>

                {/* HACE REVIEWS */}
                <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                  <span className="r-mono">HACE REVIEWS</span>
                  <div
                    style={{
                      border: '1.5px solid var(--rule)',
                      borderRadius: 20,
                      overflow: 'hidden',
                    }}
                  >
                    <RowBetween border>
                      <div>
                        <div>Hosted review service</div>
                        <div style={{ fontSize: 12, color: 'var(--muted)', marginTop: 2 }}>
                          {haceStatus?.configured
                            ? `${haceStatus.base_url.replace(/^https?:\/\//, '')} · ${haceStatus.project_name || 'Relay'}`
                            : 'Not configured'}
                        </div>
                      </div>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                        <StatusBadge word={haceStatus?.configured ? 'Online' : 'Offline'} />
                        {haceStatus?.configured && (
                          <button
                            type="button"
                            disabled={testingHace}
                            onClick={async () => {
                              setTestingHace(true);
                              try {
                                const res = await api.pingHace('real');
                                onNotify(
                                  res.ok
                                    ? 'Hace connection verified'
                                    : `Hace check failed: ${res.error || 'error'}`
                                );
                              } catch (err) {
                                onNotify(`Hace check failed: ${(err as Error).message}`);
                              } finally {
                                setTestingHace(false);
                              }
                            }}
                            className="r-btn-secondary"
                          >
                            <span className="lbl">{testingHace ? 'Checking…' : 'Check'}</span>
                          </button>
                        )}
                      </div>
                    </RowBetween>
                    <RowBetween>
                      <div>
                        <div>Default reviewer email</div>
                        {editingHaceEmail ? (
                          <div style={{ display: 'flex', gap: 8, marginTop: 8 }}>
                            <input
                              type="email"
                              value={haceDefaultEmail}
                              onChange={(e) => setHaceDefaultEmail(e.target.value)}
                              className="r-field"
                              style={{ height: 34, width: 260 }}
                            />
                            <button
                              type="button"
                              onClick={() => {
                                setEditingHaceEmail(false);
                                void saveGeneralPatch({
                                  hace_default_reviewer_email: haceDefaultEmail.trim(),
                                });
                                onNotify('Default reviewer email updated');
                              }}
                              className="r-btn-primary"
                            >
                              Save
                            </button>
                          </div>
                        ) : (
                          <div style={{ fontSize: 12, color: 'var(--muted)', marginTop: 2 }}>
                            {haceDefaultEmail} · used when a project has no reviewer email set
                          </div>
                        )}
                      </div>
                      {!editingHaceEmail && (
                        <button
                          type="button"
                          onClick={() => setEditingHaceEmail(true)}
                          className="r-btn-secondary"
                        >
                          Change
                        </button>
                      )}
                    </RowBetween>
                  </div>
                </div>
              </>
            )}

            {/* AGENTS LIST (Settings-Agents.png) */}
            {tab === 'agents' && !editingAgentId && (
              <>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                  <h2 style={{ margin: 0, fontSize: 22, fontWeight: 500 }}>Agents</h2>
                  <button
                    type="button"
                    onClick={() => setAddAgentOpen(true)}
                    className="r-btn-primary"
                  >
                    <Plus size={15} strokeWidth={1.8} />
                    <span className="lbl">Add agent</span>
                  </button>
                </div>

                <div
                  role="table"
                  aria-label="Agents"
                  style={{
                    border: '1.5px solid var(--rule)',
                    borderRadius: 20,
                    overflow: 'hidden',
                  }}
                >
                  <div
                    style={{
                      display: 'grid',
                      gridTemplateColumns: 'minmax(180px, 1.5fr) minmax(130px, 1fr) minmax(120px, 0.9fr) 104px 20px',
                      gap: 12,
                      padding: '12px 18px',
                      borderBottom: '1px solid var(--rule)',
                    }}
                  >
                    <span className="r-mono">AGENT</span>
                    <span className="r-mono">COMPUTER</span>
                    <span className="r-mono">MODEL</span>
                    <span className="r-mono">STATUS</span>
                    <span />
                  </div>

                  {/* Built-in Relay row */}
                  <button
                    type="button"
                    role="row"
                    onClick={() => setEditingAgentId('orchestrator')}
                    className="m-row text-left w-full"
                    style={{
                      display: 'grid',
                      gridTemplateColumns: 'minmax(180px, 1.5fr) minmax(130px, 1fr) minmax(120px, 0.9fr) 104px 20px',
                      gap: 12,
                      alignItems: 'center',
                      padding: '14px 18px',
                      borderBottom: agents.length > 0 ? '1px solid var(--rule)' : 'none',
                      lineHeight: 1.25,
                    }}
                  >
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
                      <span style={{ fontSize: 14, color: 'var(--text)' }}>
                        Relay <span style={{ color: 'var(--muted)' }}>· Orchestrator</span>
                      </span>
                      <span className="r-tag">
                        <span className="lbl">BUILT IN</span>
                      </span>
                    </div>
                    <span style={{ fontSize: 13, color: 'var(--muted)' }}>This Mac</span>
                    <span style={{ fontSize: 13, color: 'var(--muted)' }}>
                      {formatFriendlyModel(
                        relayPlanRule?.provider || 'anthropic',
                        relayPlanRule?.model || 'claude-opus-4-6'
                      )}
                    </span>
                    <div>
                      <StatusBadge word="Online" />
                    </div>
                    <ChevronRight size={15} strokeWidth={1.6} style={{ color: 'var(--quiet)' }} />
                  </button>

                  {agents.map((a, idx) => (
                    <button
                      key={a.id}
                      type="button"
                      role="row"
                      onClick={() => setEditingAgentId(a.id)}
                      className="m-row text-left w-full"
                      style={{
                        display: 'grid',
                        gridTemplateColumns: 'minmax(180px, 1.5fr) minmax(130px, 1fr) minmax(120px, 0.9fr) 104px 20px',
                        gap: 12,
                        alignItems: 'center',
                        padding: '14px 18px',
                        borderBottom: idx === agents.length - 1 ? 'none' : '1px solid var(--rule)',
                        lineHeight: 1.25,
                      }}
                    >
                      <div style={{ fontSize: 14, minWidth: 0 }}>
                        <span style={{ color: 'var(--text)' }}>{a.name}</span>
                        <span style={{ color: 'var(--muted)' }}> · {a.title}</span>
                      </div>
                      <span style={{ fontSize: 13, color: 'var(--muted)' }}>
                        {a.machine_name || `${a.name}’s Mac`}
                      </span>
                      <span style={{ fontSize: 13, color: 'var(--muted)' }}>
                        {formatFriendlyModel(a.provider, a.model)}
                      </span>
                      <div>
                        <StatusBadge
                          word={a.status === 'offline' && !a.run_on_hub ? 'Offline' : 'Online'}
                        />
                      </div>
                      <ChevronRight size={15} strokeWidth={1.6} style={{ color: 'var(--quiet)' }} />
                    </button>
                  ))}
                </div>
              </>
            )}

            {/* BUILT-IN RELAY PAGE (editable, no Remove) */}
            {tab === 'agents' && editingAgentId === 'orchestrator' && (
              <>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                    <h2
                      style={{
                        margin: 0,
                        fontSize: 22,
                        fontWeight: 500,
                        display: 'flex',
                        alignItems: 'center',
                        gap: 8,
                      }}
                    >
                      <button
                        type="button"
                        onClick={() => setEditingAgentId(null)}
                        style={{ color: 'var(--muted)', fontWeight: 400 }}
                      >
                        Agents
                      </button>
                      <span style={{ color: 'var(--quiet)', fontWeight: 400 }}>›</span>
                      <span>Relay</span>
                    </h2>
                    <span className="r-tag">
                      <span className="lbl">BUILT IN</span>
                    </span>
                  </div>
                  <button type="button" onClick={saveRelay} className="r-btn-primary">
                    <span className="lbl">Save</span>
                  </button>
                </div>

                <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                  <label style={{ fontSize: 13, color: 'var(--muted)' }}>What Relay does</label>
                  <textarea
                    rows={3}
                    value={relayDescription}
                    onChange={(e) => setRelayDescription(e.target.value)}
                    className="r-textarea"
                  />
                </div>

                <div
                  style={{
                    border: '1.5px solid var(--rule)',
                    borderRadius: 20,
                    overflow: 'hidden',
                  }}
                >
                  <RowBetween border>
                    <div>
                      <div>Computer</div>
                      <div style={{ fontSize: 12, color: 'var(--muted)', marginTop: 2 }}>
                        This Mac · studio hub
                      </div>
                    </div>
                    <StatusBadge word="Online" />
                  </RowBetween>

                  {relayPlanRule && (
                    <RowBetween border>
                      <div>
                        <div>Model</div>
                        <div style={{ fontSize: 12, color: 'var(--muted)', marginTop: 2 }}>
                          Briefs and stage plans
                        </div>
                      </div>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                        <select
                          value={findModelOptionKey(relayPlanRule.provider, relayPlanRule.model)}
                          onChange={(e) => {
                            const opt = MODEL_OPTIONS.find((o) => o.key === e.target.value);
                            if (!opt) return;
                            setRoutingRules((prev) =>
                              prev.map((r) =>
                                r.role === 'orchestrator_plan'
                                  ? { ...r, provider: opt.provider, model: opt.model }
                                  : r
                              )
                            );
                          }}
                          className="r-select"
                        >
                          {MODEL_OPTIONS.map((opt) => (
                            <option key={opt.key} value={opt.key}>
                              {opt.label}
                            </option>
                          ))}
                        </select>
                        <select
                          value={relayPlanRule.effort || 'high'}
                          onChange={(e) => {
                            const eff = e.target.value as EffortLevel;
                            setRoutingRules((prev) =>
                              prev.map((r) =>
                                r.role === 'orchestrator_plan' ? { ...r, effort: eff } : r
                              )
                            );
                          }}
                          className="r-select"
                        >
                          <option value="low">Low</option>
                          <option value="medium">Medium</option>
                          <option value="high">High</option>
                          <option value="xhigh">Max</option>
                        </select>
                      </div>
                    </RowBetween>
                  )}

                  <RowBetween>
                    <div>
                      <div>Other Relay jobs</div>
                      <div style={{ fontSize: 12, color: 'var(--muted)', marginTop: 2 }}>
                        Chat, status summaries and reviews
                      </div>
                    </div>
                    <button
                      type="button"
                      onClick={() => setTab('models')}
                      className="r-btn-secondary"
                    >
                      <span className="lbl">Models</span>
                    </button>
                  </RowBetween>
                </div>
              </>
            )}

            {/* SINGLE AGENT PAGE (Settings-Agent.png) */}
            {tab === 'agents' && activeAgent && (
              <>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                  <h2
                    style={{
                      margin: 0,
                      fontSize: 22,
                      fontWeight: 500,
                      display: 'flex',
                      alignItems: 'center',
                      gap: 8,
                    }}
                  >
                    <button
                      type="button"
                      onClick={() => setEditingAgentId(null)}
                      style={{ color: 'var(--muted)', fontWeight: 400 }}
                    >
                      Agents
                    </button>
                    <span style={{ color: 'var(--quiet)', fontWeight: 400 }}>›</span>
                    <span>{agentDraft.name ?? activeAgent.name}</span>
                  </h2>
                  <button type="button" onClick={saveAgent} className="r-btn-primary">
                    <span className="lbl">Save</span>
                  </button>
                </div>

                {/* Name & Role */}
                <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12 }}>
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                    <label style={{ fontSize: 13, color: 'var(--muted)' }}>Name</label>
                    <input
                      type="text"
                      value={agentDraft.name ?? activeAgent.name}
                      onChange={(e) => setAgentDraft({ ...agentDraft, name: e.target.value })}
                      className="r-field"
                    />
                  </div>
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                    <label style={{ fontSize: 13, color: 'var(--muted)' }}>Role</label>
                    <input
                      type="text"
                      value={agentDraft.title ?? activeAgent.title}
                      onChange={(e) => setAgentDraft({ ...agentDraft, title: e.target.value })}
                      className="r-field"
                    />
                  </div>
                </div>

                {/* What <Name> does */}
                <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                  <label style={{ fontSize: 13, color: 'var(--muted)' }}>
                    What {agentDraft.name || activeAgent.name} does
                  </label>
                  <textarea
                    rows={3}
                    value={agentDraft.specialty ?? activeAgent.specialty}
                    onChange={(e) => setAgentDraft({ ...agentDraft, specialty: e.target.value })}
                    className="r-textarea"
                  />
                </div>

                {/* Card 1: Computer & Run on this Mac */}
                <div
                  style={{
                    border: '1.5px solid var(--rule)',
                    borderRadius: 20,
                    overflow: 'hidden',
                  }}
                >
                  <RowBetween border>
                    <div>
                      <div>Computer</div>
                      <div style={{ fontSize: 12, color: 'var(--muted)', marginTop: 2 }}>
                        {activeAgent.machine_name || `${activeAgent.name}’s Mac`}
                        {activeAgent.last_seen_at
                          ? ` · checked in ${formatTimeAgoCompact(activeAgent.last_seen_at)}`
                          : activeAgent.machine_name === 'This Mac'
                            ? ' · runs next to Relay'
                            : ' · not connected'}
                      </div>
                    </div>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                      <StatusBadge
                        word={
                          activeAgent.status === 'offline' && !activeAgent.run_on_hub
                            ? 'Offline'
                            : 'Online'
                        }
                      />
                      {activeAgent.status !== 'offline' && activeAgent.machine_name !== 'This Mac' ? (
                        <button
                          type="button"
                          onClick={() =>
                            api.disconnectAgent(activeAgent.id).then(() => {
                              onRefresh();
                              onNotify(`${activeAgent.name} disconnected`);
                            })
                          }
                          className="r-btn-secondary"
                        >
                          <span className="lbl">Disconnect</span>
                        </button>
                      ) : activeAgent.machine_name !== 'This Mac' ? (
                        <button
                          type="button"
                          onClick={() => setConnectAgentId(activeAgent.id)}
                          className="r-btn-secondary"
                        >
                          <span className="lbl">Connect a Mac</span>
                        </button>
                      ) : null}
                    </div>
                  </RowBetween>

                  <RowBetween border>
                    <div>
                      <div>Run on this Mac</div>
                      <div style={{ fontSize: 12, color: 'var(--muted)', marginTop: 2 }}>
                        When {agentDraft.name || activeAgent.name}’s Mac is off
                      </div>
                    </div>
                    <ToggleSwitch
                      checked={Boolean(agentDraft.run_on_hub)}
                      onChange={(v) => setAgentDraft({ ...agentDraft, run_on_hub: v })}
                      ariaLabel={`Run ${activeAgent.name} on this Mac`}
                    />
                  </RowBetween>

                  <RowBetween>
                    <div>
                      <div>Auto-assign to projects</div>
                      <div style={{ fontSize: 12, color: 'var(--muted)', marginTop: 2 }}>
                        Off keeps {agentDraft.name || activeAgent.name} available for chat and manual stages only
                      </div>
                    </div>
                    <ToggleSwitch
                      checked={agentDraft.auto_assign !== false}
                      onChange={(v) => setAgentDraft({ ...agentDraft, auto_assign: v })}
                      ariaLabel={`Auto-assign ${activeAgent.name} to projects`}
                    />
                  </RowBetween>
                </div>

                {/* Card 2: Model, Tools, Folders */}
                <div
                  style={{
                    border: '1.5px solid var(--rule)',
                    borderRadius: 20,
                    overflow: 'hidden',
                  }}
                >
                  <RowBetween border>
                    <span>Model</span>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                      <select
                        value={findModelOptionKey(
                          agentDraft.provider || activeAgent.provider,
                          agentDraft.model || activeAgent.model
                        )}
                        onChange={(e) => {
                          const opt = MODEL_OPTIONS.find((o) => o.key === e.target.value);
                          if (!opt) return;
                          setAgentDraft({
                            ...agentDraft,
                            provider: opt.provider,
                            model: opt.model,
                          });
                        }}
                        className="r-select"
                      >
                        {MODEL_OPTIONS.map((opt) => (
                          <option key={opt.key} value={opt.key}>
                            {opt.label}
                          </option>
                        ))}
                      </select>
                      <select
                        value={agentDraft.effort || activeAgent.effort || 'medium'}
                        onChange={(e) =>
                          setAgentDraft({
                            ...agentDraft,
                            effort: e.target.value as EffortLevel,
                          })
                        }
                        className="r-select"
                      >
                        <option value="low">Low</option>
                        <option value="medium">Medium</option>
                        <option value="high">High</option>
                        <option value="xhigh">Max</option>
                      </select>
                    </div>
                  </RowBetween>

                  <RowBetween border>
                    <div style={{ flex: 1, minWidth: 0, marginRight: 12 }}>
                      <div>Tools</div>
                      {editingTools ? (
                        <input
                          type="text"
                          value={toolsText}
                          onChange={(e) => setToolsText(e.target.value)}
                          placeholder="Figma, GitHub, Google Drive"
                          className="r-field"
                          style={{ height: 34, marginTop: 6 }}
                          autoFocus
                        />
                      ) : (
                        <div style={{ fontSize: 12, color: 'var(--muted)', marginTop: 2 }}>
                          {toolsText.trim() || 'None set'}
                        </div>
                      )}
                    </div>
                    <button
                      type="button"
                      onClick={() => setEditingTools((v) => !v)}
                      className="r-btn-secondary"
                    >
                      <span className="lbl">{editingTools ? 'Done' : 'Change'}</span>
                    </button>
                  </RowBetween>

                  <div style={{ padding: '16px 20px', fontSize: 14 }}>
                    <div
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        gap: 16,
                      }}
                    >
                      <div style={{ minWidth: 0 }}>
                        <div>Folders</div>
                        <div style={{ fontSize: 12, color: 'var(--muted)', marginTop: 2 }}>
                          {String(agentDraft.working_dir || activeAgent.working_dir || '')
                            .replace(/^~\//, '')
                            .replace(/^\/Users\/[^/]+\//, '')
                            .replace(/\//g, ' › ')}
                          {agentDraft.skills_dir || activeAgent.skills_dir ? ' · skills' : ''}
                        </div>
                      </div>
                      <button
                        type="button"
                        onClick={() => setEditingFolders((v) => !v)}
                        className="r-btn-secondary"
                      >
                        <span className="lbl">{editingFolders ? 'Done' : 'Change'}</span>
                      </button>
                    </div>

                    {editingFolders && (
                      <div
                        style={{
                          marginTop: 14,
                          paddingTop: 14,
                          borderTop: '1px solid var(--rule)',
                          display: 'grid',
                          gridTemplateColumns: '1fr 1fr',
                          gap: 10,
                        }}
                      >
                        {(
                          [
                            ['working_dir', 'Work folder'],
                            ['shared_repo_dir', 'Client folder'],
                            ['memory_dir', 'Memory'],
                            ['handoffs_dir', 'Handoffs'],
                            ['skills_dir', 'Skills'],
                            ['account_name', 'Mac account'],
                          ] as const
                        ).map(([field, label]) => (
                          <div key={field} style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                            <label style={{ fontSize: 12, color: 'var(--muted)' }}>{label}</label>
                            <input
                              type="text"
                              value={String(agentDraft[field] ?? activeAgent[field] ?? '')}
                              onChange={(e) =>
                                setAgentDraft({ ...agentDraft, [field]: e.target.value })
                              }
                              className="r-field"
                              style={{ height: 34, fontSize: 13 }}
                            />
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                </div>

                {/* Remove agent action */}
                <div style={{ paddingTop: 2 }}>
                  <button
                    type="button"
                    onClick={() => setConfirmRemoveAgent(activeAgent)}
                    className="r-btn-quiet"
                    style={{ color: 'var(--red)', paddingLeft: 4 }}
                  >
                    <Trash2 size={14} strokeWidth={1.6} />
                    <span className="lbl">Remove {activeAgent.name}…</span>
                  </button>
                </div>
              </>
            )}

            {/* MODELS (Settings-Models.png: Relay's own 4 jobs + Agent models pointer + Providers) */}
            {tab === 'models' && (
              <>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                  <h2 style={{ margin: 0, fontSize: 22, fontWeight: 500 }}>Models</h2>
                  <button type="button" onClick={saveModels} className="r-btn-primary">
                    <span className="lbl">Save</span>
                  </button>
                </div>

                <div
                  style={{
                    border: '1.5px solid var(--rule)',
                    borderRadius: 20,
                    overflow: 'hidden',
                  }}
                >
                  <div
                    style={{
                      display: 'grid',
                      gridTemplateColumns: 'minmax(160px, 1.4fr) 120px 136px 110px',
                      gap: 10,
                      padding: '12px 18px',
                      borderBottom: '1px solid var(--rule)',
                    }}
                  >
                    <span className="r-mono">JOB</span>
                    <span className="r-mono">PROVIDER</span>
                    <span className="r-mono">MODEL</span>
                    <span className="r-mono">EFFORT</span>
                  </div>

                  {routingRules.map((rule, idx) => {
                    const effectiveProv = (
                      rule.provider === 'gemini' || rule.provider === 'openai'
                        ? rule.provider
                        : 'anthropic'
                    ) as 'anthropic' | 'gemini' | 'openai';
                    const providerModels = MODELS_BY_PROVIDER[effectiveProv];
                    const normalizedModel =
                      effectiveProv === 'anthropic'
                        ? rule.model.toLowerCase().includes('fable')
                          ? 'fable'
                          : rule.model.toLowerCase().includes('opus')
                            ? 'opus'
                            : rule.model.toLowerCase().includes('haiku')
                              ? 'haiku'
                              : 'sonnet'
                        : providerModels.some((m) => m.model === rule.model)
                          ? rule.model
                          : providerModels[0].model;
                    const missingCli = !providerInstalled(effectiveProv);
                    const provLabel =
                      effectiveProv === 'gemini'
                        ? 'Gemini'
                        : effectiveProv === 'openai'
                          ? 'Codex'
                          : 'Claude';
                    return (
                      <div
                        key={rule.role}
                        style={{
                          display: 'grid',
                          gridTemplateColumns: 'minmax(160px, 1.4fr) 120px 136px 110px',
                          gap: 10,
                          alignItems: 'center',
                          padding: '12px 18px',
                          borderBottom:
                            idx === routingRules.length - 1 ? 'none' : '1px solid var(--rule)',
                        }}
                      >
                        <div>
                          <div style={{ fontSize: 14 }}>{rule.label}</div>
                          {missingCli && (
                            <div style={{ fontSize: 11, color: 'var(--muted)', marginTop: 2 }}>
                              {provLabel} CLI not installed, using {fallbackProviderName}
                            </div>
                          )}
                        </div>
                        <select
                          value={effectiveProv}
                          onChange={(e) => {
                            const newProv = e.target.value as 'anthropic' | 'gemini' | 'openai';
                            const firstModel = MODELS_BY_PROVIDER[newProv][0].model;
                            const next = [...routingRules];
                            next[idx] = {
                              ...rule,
                              provider: newProv,
                              model: firstModel,
                            };
                            setRoutingRules(next);
                          }}
                          className="r-select"
                        >
                          <option value="anthropic">Claude</option>
                          <option value="gemini">Gemini</option>
                          <option value="openai">Codex</option>
                        </select>
                        <select
                          value={normalizedModel}
                          onChange={(e) => {
                            const next = [...routingRules];
                            next[idx] = { ...rule, model: e.target.value };
                            setRoutingRules(next);
                          }}
                          className="r-select"
                        >
                          {providerModels.map((m) => (
                            <option key={m.model} value={m.model}>
                              {m.label}
                            </option>
                          ))}
                        </select>
                        <select
                          value={rule.effort || 'medium'}
                          onChange={(e) => {
                            const next = [...routingRules];
                            next[idx] = {
                              ...rule,
                              effort: e.target.value as ModelRoutingRule['effort'],
                            };
                            setRoutingRules(next);
                          }}
                          className="r-select"
                        >
                          <option value="low">Low</option>
                          <option value="medium">Medium</option>
                          <option value="high">High</option>
                          <option value="xhigh">Max</option>
                        </select>
                      </div>
                    );
                  })}
                </div>

                {/* Agent models pointer card (Settings-Models.png) */}
                <div
                  style={{
                    border: '1.5px solid var(--rule)',
                    borderRadius: 20,
                    padding: '16px 20px',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: 12,
                  }}
                >
                  <div>
                    <div style={{ fontSize: 14 }}>Agent models</div>
                    <div style={{ fontSize: 12, color: 'var(--muted)', marginTop: 2 }}>
                      Each agent’s model is set on its own page.
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => {
                      setEditingAgentId(null);
                      setTab('agents');
                    }}
                    className="r-btn-secondary"
                  >
                    <span className="lbl">Agents</span>
                  </button>
                </div>

                <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                  <div
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                    }}
                  >
                    <span className="r-mono">CLI PROVIDERS ON THIS MAC</span>
                    <button
                      type="button"
                      onClick={() =>
                        api.checkCliProviders().then(() => {
                          onRefresh();
                          onNotify('Checked CLIs on this Mac');
                        })
                      }
                      className="r-btn-quiet"
                    >
                      <span className="lbl">Check again</span>
                    </button>
                  </div>
                  <div
                    style={{
                      border: '1.5px solid var(--rule)',
                      borderRadius: 20,
                      overflow: 'hidden',
                    }}
                  >
                    {(
                      [
                        ['anthropic', 'Claude', 'claude', settings.claude_cli_path || ''],
                        ['gemini', 'Gemini', 'gemini', settings.gemini_cli_path || ''],
                        ['openai', 'Codex (OpenAI)', 'codex', settings.codex_cli_path || ''],
                      ] as const
                    ).map(([id, name, cliName, savedPath], idx) => {
                      const info = cliById.get(id);
                      const installed = Boolean(info?.installed);
                      const version = info?.version;
                      const testing = testingProvider === id;
                      return (
                        <RowBetween key={id} border={idx < 2}>
                          <div style={{ minWidth: 0 }}>
                            <div>{name}</div>
                            <div style={{ fontSize: 12, color: 'var(--muted)', marginTop: 2 }}>
                              {installed
                                ? `${cliName}${version ? ` · ${version}` : ''}`
                                : `${cliName} CLI not found on this Mac`}
                            </div>
                          </div>
                          {editingCliProvider === id ? (
                            <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                              <input
                                type="text"
                                value={cliPathDraft}
                                onChange={(e) => setCliPathDraft(e.target.value)}
                                placeholder={`/path/to/${cliName} (blank = auto)`}
                                className="r-field"
                                style={{ height: 34, width: 240, fontSize: 13 }}
                                autoFocus
                              />
                              <button
                                type="button"
                                onClick={() => void saveCliPath(id)}
                                className="r-btn-primary"
                              >
                                <span className="lbl">Save</span>
                              </button>
                              <button
                                type="button"
                                onClick={() => setEditingCliProvider(null)}
                                className="r-btn-quiet"
                              >
                                <span className="lbl">Cancel</span>
                              </button>
                            </div>
                          ) : installed ? (
                            <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                              <StatusBadge word="Online" />
                              <button
                                type="button"
                                disabled={Boolean(testingProvider)}
                                onClick={() => void runCliTest(id, name)}
                                className={`r-btn-secondary${testing ? ' r-btn-working' : ''}`}
                              >
                                {testing && <RelayMark size={12} flip />}
                                <span className="lbl">{testing ? 'Testing…' : 'Test'}</span>
                              </button>
                              <button
                                type="button"
                                onClick={() => {
                                  setEditingCliProvider(id);
                                  setCliPathDraft(savedPath || info?.command || '');
                                }}
                                className="r-btn-quiet"
                              >
                                <span className="lbl">Path</span>
                              </button>
                            </div>
                          ) : (
                            <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                              <StatusBadge word="Offline" />
                              <button
                                type="button"
                                onClick={() => {
                                  setEditingCliProvider(id);
                                  setCliPathDraft(savedPath);
                                }}
                                className="r-btn-secondary"
                              >
                                <span className="lbl">Set path</span>
                              </button>
                            </div>
                          )}
                        </RowBetween>
                      );
                    })}
                  </div>
                </div>
              </>
            )}

            {/* CONNECTIONS (Settings-Sources.png) */}
            {tab === 'connections' && (
              <>
                <h2 style={{ margin: 0, fontSize: 22, fontWeight: 500 }}>Connections</h2>

                <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                  <span className="r-mono">REQUESTS COME IN FROM</span>
                  <div
                    style={{
                      border: '1.5px solid var(--rule)',
                      borderRadius: 20,
                      overflow: 'hidden',
                    }}
                  >
                    {(settings.inbound_sources || []).map((src) => (
                      <RowBetween key={src.id} border>
                        <div>
                          <div>{src.name}</div>
                          <div style={{ fontSize: 12, color: 'var(--muted)', marginTop: 2 }}>
                            {src.description}
                          </div>
                        </div>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
                          {src.online ? (
                            <>
                              <StatusBadge word="Online" />
                              <button
                                type="button"
                                onClick={async () => {
                                  const keyRes = await api.createApiKey(src.name, src.adapter);
                                  await fetch(`/integrations/webhooks/${src.adapter}`, {
                                    method: 'POST',
                                    headers: {
                                      'content-type': 'application/json',
                                      authorization: `Bearer ${keyRes.raw_token}`,
                                    },
                                    body: JSON.stringify({
                                      title: `${src.name} test project`,
                                      client: src.name,
                                      direction: `Test request from ${src.name}.`,
                                    }),
                                  });
                                  onRefresh();
                                  onNotify(`Test request received from ${src.name}`);
                                }}
                                className="r-btn-secondary"
                              >
                                Test
                              </button>
                            </>
                          ) : (
                            <button
                              type="button"
                              onClick={async () => {
                                const keyRes = await api.createApiKey(src.name, src.adapter);
                                await navigator.clipboard.writeText(keyRes.raw_token).catch(() => {});
                                const updated = (settings.inbound_sources || []).map((s) =>
                                  s.id === src.id ? { ...s, online: true } : s
                                );
                                await saveGeneralPatch({ inbound_sources: updated });
                                onNotify(`${src.name} connected · key copied`);
                              }}
                              className="r-btn-secondary"
                            >
                              Connect
                            </button>
                          )}
                        </div>
                      </RowBetween>
                    ))}

                    <RowBetween>
                      {addingSource ? (
                        <div style={{ display: 'flex', gap: 8, width: '100%' }}>
                          <input
                            type="text"
                            value={newSourceName}
                            onChange={(e) => setNewSourceName(e.target.value)}
                            placeholder="Source name (e.g. Linear, HubSpot)"
                            className="r-field"
                            style={{ height: 34 }}
                          />
                          <select
                            value={newSourceAdapter}
                            onChange={(e) =>
                              setNewSourceAdapter(e.target.value as InboundSource['adapter'])
                            }
                            className="r-select"
                            style={{ height: 34 }}
                          >
                            <option value="hubspot">HubSpot</option>
                            <option value="linear">Linear</option>
                            <option value="notion">Notion</option>
                            <option value="zapier">Zapier</option>
                            <option value="generic">Custom</option>
                          </select>
                          <button
                            type="button"
                            onClick={async () => {
                              if (!newSourceName.trim()) return;
                              const next: InboundSource = {
                                id: `src_${Date.now()}`,
                                name: newSourceName.trim(),
                                description: 'Requests become projects.',
                                adapter: newSourceAdapter,
                                online: true,
                              };
                              await saveGeneralPatch({
                                inbound_sources: [...(settings.inbound_sources || []), next],
                              });
                              setNewSourceName('');
                              setAddingSource(false);
                              onNotify('Source added');
                            }}
                            className="r-btn-primary"
                          >
                            Add
                          </button>
                        </div>
                      ) : (
                        <>
                          <span>Add a source</span>
                          <button
                            type="button"
                            onClick={() => setAddingSource(true)}
                            className="r-btn-secondary"
                          >
                            + Add
                          </button>
                        </>
                      )}
                    </RowBetween>
                  </div>
                </div>

                <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                  <span className="r-mono">SEND UPDATES TO</span>
                  <div
                    style={{
                      border: '1.5px solid var(--rule)',
                      borderRadius: 20,
                      overflow: 'hidden',
                    }}
                  >
                    {webhooks.map((wh) => (
                      <RowBetween key={wh.id} border>
                        <div>
                          <div>{wh.name}</div>
                          <div style={{ fontSize: 12, color: 'var(--muted)', marginTop: 2 }}>
                            Stage changes and anything that needs you
                          </div>
                        </div>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
                          <StatusBadge word="Online" />
                          <button
                            type="button"
                            onClick={() =>
                              api.deleteWebhook(wh.id).then(() => {
                                onRefresh();
                                onNotify('Channel removed');
                              })
                            }
                            className="r-btn-secondary"
                          >
                            Remove
                          </button>
                        </div>
                      </RowBetween>
                    ))}
                    <RowBetween>
                      {addingSlack ? (
                        <div style={{ display: 'flex', gap: 8, width: '100%' }}>
                          <input
                            type="text"
                            value={newSlackName}
                            onChange={(e) => setNewSlackName(e.target.value)}
                            placeholder="Slack · #delivery"
                            className="r-field"
                            style={{ height: 34 }}
                          />
                          <input
                            type="url"
                            value={newSlackUrl}
                            onChange={(e) => setNewSlackUrl(e.target.value)}
                            placeholder="Webhook URL"
                            className="r-field"
                            style={{ height: 34 }}
                          />
                          <button
                            type="button"
                            onClick={async () => {
                              if (!newSlackName.trim() || !newSlackUrl.trim()) return;
                              await api.createWebhook({ name: newSlackName.trim(), url: newSlackUrl.trim() });
                              setNewSlackName('');
                              setNewSlackUrl('');
                              setAddingSlack(false);
                              onRefresh();
                              onNotify('Channel added');
                            }}
                            className="r-btn-primary"
                          >
                            Add
                          </button>
                        </div>
                      ) : (
                        <>
                          <span>Add a Slack channel</span>
                          <button
                            type="button"
                            onClick={() => setAddingSlack(true)}
                            className="r-btn-secondary"
                          >
                            + Add
                          </button>
                        </>
                      )}
                    </RowBetween>
                  </div>
                </div>

                {/* Agent tools pointer */}
                <div
                  style={{
                    border: '1.5px solid var(--rule)',
                    borderRadius: 20,
                    padding: '16px 20px',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: 12,
                  }}
                >
                  <div>
                    <div>Agent tools</div>
                    <div style={{ fontSize: 12, color: 'var(--muted)', marginTop: 2 }}>
                      Each agent’s own tools, like Figma or GitHub, are set per agent.
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => {
                      setEditingAgentId(null);
                      setTab('agents');
                    }}
                    className="r-btn-secondary"
                  >
                    <span className="lbl">Agents</span>
                  </button>
                </div>
              </>
            )}

            {/* YUEH (Desktop pairing on this Mac) */}
            {tab === 'yueh' && (
              <>
                <h2 style={{ margin: 0, fontSize: 22, fontWeight: 500 }}>Yueh</h2>

                <div
                  style={{
                    border: '1.5px solid var(--rule)',
                    borderRadius: 24,
                    padding: 24,
                    display: 'flex',
                    flexDirection: 'column',
                    gap: 14,
                  }}
                >
                  <div style={{ fontSize: 15, fontWeight: 500 }}>Pair with Yueh on this Mac</div>
                  <ol
                    className="r-numbered"
                    style={{
                      margin: 0,
                      fontSize: 14,
                      color: 'var(--muted)',
                      lineHeight: 1.65,
                    }}
                  >
                    <li>Open the Yueh desktop app on this Mac.</li>
                    <li>Go to Settings › Connections › Relay.</li>
                    <li>Enter this 6-digit code.</li>
                  </ol>

                  <div style={{ display: 'flex', gap: 8, marginTop: 4 }}>
                    {pairCode.split('').map((ch, idx) => (
                      <span
                        key={idx}
                        style={{
                          width: 44,
                          height: 52,
                          borderRadius: 12,
                          border: '1.5px solid var(--rule)',
                          display: 'inline-flex',
                          alignItems: 'center',
                          justifyContent: 'center',
                          fontFamily: 'var(--font-mono)',
                          fontSize: 20,
                          color: 'var(--text)',
                        }}
                      >
                        <span className="lbl">{ch}</span>
                      </span>
                    ))}
                  </div>

                  <div style={{ display: 'flex', alignItems: 'center', gap: 14 }}>
                    <span className="r-mono">CODE WORKS FOR 10 MINUTES · LOCAL ONLY</span>
                    <button
                      type="button"
                      onClick={() =>
                        api.createPairingCode('Yueh desktop').then((r) => {
                          setPairCode(r.code);
                          onNotify('New pairing code generated');
                        })
                      }
                      className="r-btn-quiet"
                    >
                      <span className="lbl">New code</span>
                    </button>
                  </div>
                </div>

                <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                  <span className="r-mono">PAIRED DEVICES</span>
                  {yuehDevices.length === 0 ? (
                    <div
                      style={{
                        border: '1.5px solid var(--rule)',
                        borderRadius: 20,
                        padding: '16px 20px',
                        fontSize: 13,
                        color: 'var(--muted)',
                      }}
                    >
                      No paired devices yet.
                    </div>
                  ) : (
                    <div
                      style={{
                        border: '1.5px solid var(--rule)',
                        borderRadius: 20,
                        overflow: 'hidden',
                      }}
                    >
                      {yuehDevices.map((d, idx) => (
                        <RowBetween key={d.id} border={idx < yuehDevices.length - 1}>
                          <div>
                            <div>{d.name}</div>
                            <div style={{ fontSize: 12, color: 'var(--muted)', marginTop: 2 }}>
                              {d.last_used_at
                                ? `Last seen ${formatTimeAgoCompact(d.last_used_at)}`
                                : 'Paired'}
                            </div>
                          </div>
                          <button
                            type="button"
                            onClick={() =>
                              api.revokeApiKey(d.id).then(() => {
                                onRefresh();
                                onNotify('Device unpaired');
                              })
                            }
                            className="r-btn-secondary"
                          >
                            Unpair
                          </button>
                        </RowBetween>
                      ))}
                    </div>
                  )}
                </div>
              </>
            )}
          </div>
        </section>
      </div>
      <AddAgentDialog
        open={addAgentOpen}
        onClose={() => setAddAgentOpen(false)}
        onCreated={(agent, runOnOwnMac) => {
          setAddAgentOpen(false);
          onRefresh();
          onNotify(`${agent.name} added`);
          if (runOnOwnMac) {
            setConnectAgentId(agent.id);
          } else {
            setEditingAgentId(agent.id);
          }
        }}
      />

      <ConnectMacDialog
        open={Boolean(connectAgentId)}
        agents={agents}
        initialAgentId={connectAgentId}
        hubAddress={hubAddress}
        hubPort={hubPort}
        onClose={() => setConnectAgentId(null)}
        onNotify={onNotify}
      />

      <ConfirmDialog
        open={Boolean(confirmRemoveAgent)}
        title={confirmRemoveAgent ? `Remove ${confirmRemoveAgent.name}?` : ''}
        body={
          confirmRemoveAgent
            ? `${
                assignedStageCount > 0
                  ? `${confirmRemoveAgent.name}’s ${assignedStageCount} assigned stage${
                      assignedStageCount === 1 ? '' : 's'
                    } go back to Relay to reassign. `
                  : ''
              }Finished work and chats stay.${
                confirmRemoveAgent.machine_name !== 'This Mac'
                  ? ` ${confirmRemoveAgent.name}’s Mac disconnects.`
                  : ''
              }`
            : ''
        }
        confirmLabel="Remove agent"
        onCancel={() => setConfirmRemoveAgent(null)}
        onConfirm={() => void handleRemoveAgent()}
      />
    </div>
  );
}

function RowBetween({
  children,
  border,
  compact,
}: {
  children: React.ReactNode;
  border?: boolean;
  compact?: boolean;
}) {
  return (
    <div
      style={{
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: 16,
        padding: compact ? '12px 18px' : '16px 20px',
        borderBottom: border ? '1px solid var(--rule)' : 'none',
        fontSize: 14,
      }}
    >
      {children}
    </div>
  );
}
