import React, { useCallback, useEffect, useState } from 'react';
import {
  AlertTriangle,
  ArrowUp,
  BookOpen,
  Calendar,
  CheckCircle2,
  Clock,
  Copy,
  Globe,
  HardDrive,
  Layers,
  Play,
  Plus,
  RefreshCw,
  RotateCcw,
  Sparkles,
  Trash2,
  TrendingUp,
} from 'lucide-react';
import type {
  MacQuotaStatus,
  MetaProposal,
  ProjectSchedule,
  ProjectTemplate,
  ProjectWithStages,
  ScheduleCadence,
  StudioDigest,
  StudioDriveFile,
  StudioDriveStatus,
  StudioBackupsStatus,
  StudioRule,
  UsageAnalyticsReport,
} from '@shared/types';
import { api } from '../lib/api';
import { RoutinesPanel } from './RoutinesPanel';

type StudioSubTab = 'digest' | 'rules' | 'routines' | 'templates' | 'usage' | 'drive' | 'gateway';

interface StudioViewProps {
  projects: ProjectWithStages[];
  rules: StudioRule[];
  metaProposals?: MetaProposal[];
  templates: ProjectTemplate[];
  schedules: ProjectSchedule[];
  onOpenProject: (projectId: string) => void;
  onOpenNeedsYouItem: (itemId: string) => void;
  onNotify: (msg: string) => void;
  onRefresh: () => void;
}

const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

function fmtTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(n || 0);
}

function fmtUsd(n: number): string {
  if (!n || n <= 0) return '$0.00';
  if (n < 0.01) return '<$0.01';
  return `$${n.toFixed(2)}`;
}

function priorityLabel(p: number): string {
  if (p >= 2) return 'Urgent';
  if (p === 1) return 'High';
  return 'Normal';
}

export function StudioView({
  projects,
  rules,
  metaProposals = [],
  templates,
  schedules,
  onOpenProject,
  onOpenNeedsYouItem,
  onNotify,
  onRefresh,
}: StudioViewProps) {
  const [subTab, setSubTab] = useState<StudioSubTab>('digest');

  // Digest
  const [digest, setDigest] = useState<StudioDigest | null>(null);
  const [digestLoading, setDigestLoading] = useState(false);

  // Usage
  const [usageWindow, setUsageWindow] = useState<'7d' | '30d' | 'all'>('30d');
  const [analytics, setAnalytics] = useState<UsageAnalyticsReport | null>(null);
  const [macQuotas, setMacQuotas] = useState<MacQuotaStatus[]>([]);
  const [usageLoading, setUsageLoading] = useState(false);
  const [driveSwitching, setDriveSwitching] = useState(false);
  const [backupsStatus, setBackupsStatus] = useState<StudioBackupsStatus | null>(null);
  const [backupBusy, setBackupBusy] = useState(false);

  // Studio Drive (R2)
  const [driveStatus, setDriveStatus] = useState<StudioDriveStatus | null>(null);
  const [driveFiles, setDriveFiles] = useState<StudioDriveFile[]>([]);
  const [driveShowDeleted, setDriveShowDeleted] = useState(false);
  const [driveLoading, setDriveLoading] = useState(false);
  const [driveSaving, setDriveSaving] = useState(false);
  const [driveSeeding, setDriveSeeding] = useState(false);
  const [driveAccountId, setDriveAccountId] = useState('');
  const [driveBucket, setDriveBucket] = useState('studio-drive');
  const [driveAccessKeyId, setDriveAccessKeyId] = useState('');
  const [driveSecretKey, setDriveSecretKey] = useState('');
  const [driveRootDir, setDriveRootDir] = useState('~/Studio/Clients');
  const [driveMaxMb, setDriveMaxMb] = useState('2048');

  // Cloud Gateway (Agency OS)
  const [gwLoading, setGwLoading] = useState(false);
  const [gwPolling, setGwPolling] = useState(false);
  const [gwData, setGwData] = useState<Awaited<ReturnType<typeof api.getGatewayStatus>> | null>(null);
  const [gwAgencyId, setGwAgencyId] = useState('');
  const [gwAgencyName, setGwAgencyName] = useState('');
  const [gwWebhookUrl, setGwWebhookUrl] = useState('');
  const [gwSavingAgency, setGwSavingAgency] = useState(false);
  const [gwFreshSecret, setGwFreshSecret] = useState<{
    agencyId: string;
    apiKey?: string;
    webhookSecret?: string;
  } | null>(null);

  // Rules form
  const [ruleFilter, setRuleFilter] = useState<'all' | 'studio' | 'client'>('all');
  const [addingRule, setAddingRule] = useState(false);
  const [ruleScope, setRuleScope] = useState<'studio' | 'client'>('studio');
  const [ruleClient, setRuleClient] = useState('');
  const [ruleTitle, setRuleTitle] = useState('');
  const [ruleBody, setRuleBody] = useState('');
  const [ruleReviewBy, setRuleReviewBy] = useState('');
  const [savingRule, setSavingRule] = useState(false);
  const [runningMeta, setRunningMeta] = useState(false);

  // Schedule form
  const [addingSchedule, setAddingSchedule] = useState(false);
  const [schName, setSchName] = useState('');
  const [schTemplateId, setSchTemplateId] = useState('');
  const [schClient, setSchClient] = useState('');
  const [schCadence, setSchCadence] = useState<ScheduleCadence>('weekly');
  const [schDow, setSchDow] = useState<number>(1);
  const [schDom, setSchDom] = useState<number>(1);
  const [schTime, setSchTime] = useState('09:00');
  const [schAutoStart, setSchAutoStart] = useState(false);
  const [savingSchedule, setSavingSchedule] = useState(false);

  const loadDigest = useCallback(async () => {
    setDigestLoading(true);
    try {
      const res = await api.getStudioDigest();
      setDigest(res.digest);
    } catch (err) {
      onNotify((err as Error).message);
    } finally {
      setDigestLoading(false);
    }
  }, [onNotify]);

  const loadUsage = useCallback(
    async (win: '7d' | '30d' | 'all') => {
      setUsageLoading(true);
      try {
        const res = await api.getUsageAnalytics(win);
        setAnalytics(res.analytics);
        setMacQuotas(res.mac_quotas || []);
      } catch (err) {
        onNotify((err as Error).message);
      } finally {
        setUsageLoading(false);
      }
    },
    [onNotify]
  );

  const loadDrive = useCallback(
    async (includeDeleted = driveShowDeleted) => {
      setDriveLoading(true);
      try {
        const [stRes, filesRes, bkpRes] = await Promise.all([
          api.getDriveStatus(),
          api.listDriveFiles({ includeDeleted, limit: 200 }),
          api.getBackupsStatus().catch(() => ({ backups: null })),
        ]);
        setDriveStatus(stRes.drive);
        setDriveFiles(filesRes.files || []);
        if (bkpRes.backups) setBackupsStatus(bkpRes.backups);
        if (stRes.drive.account_id) setDriveAccountId(stRes.drive.account_id);
        if (stRes.drive.bucket) setDriveBucket(stRes.drive.bucket);
        if (stRes.drive.root_dir) setDriveRootDir(stRes.drive.root_dir);
        if (stRes.drive.max_auto_sync_mb) setDriveMaxMb(String(stRes.drive.max_auto_sync_mb));
      } catch (err) {
        onNotify((err as Error).message);
      } finally {
        setDriveLoading(false);
      }
    },
    [driveShowDeleted, onNotify]
  );

  useEffect(() => {
    if (subTab === 'drive') {
      void loadDrive(driveShowDeleted);
    }
  }, [subTab, driveShowDeleted, loadDrive]);

  useEffect(() => {
    if (subTab === 'digest') void loadDigest();
  }, [subTab, loadDigest]);

  useEffect(() => {
    if (subTab === 'usage') void loadUsage(usageWindow);
  }, [subTab, usageWindow, loadUsage]);

  const loadGateway = useCallback(async () => {
    setGwLoading(true);
    try {
      const res = await api.getGatewayStatus();
      setGwData(res);
    } catch (err) {
      onNotify((err as Error).message);
    } finally {
      setGwLoading(false);
    }
  }, [onNotify]);

  useEffect(() => {
    if (subTab === 'gateway') void loadGateway();
  }, [subTab, loadGateway]);

  const knownClients = Array.from(
    new Set(projects.map((p) => p.client?.trim()).filter(Boolean) as string[])
  ).sort();

  const todayIso = new Date().toISOString().slice(0, 10);
  const dueRulesCount = rules.filter(
    (r) => r.enabled && Boolean(r.review_by) && String(r.review_by) <= todayIso
  ).length;
  const rulesBadgeCount = dueRulesCount + metaProposals.length;

  const handleRunMetaReview = async () => {
    setRunningMeta(true);
    try {
      const res = await api.runMetaReview(14);
      onRefresh();
      if (res.proposals.length > 0) {
        onNotify(`Found ${res.proposals.length} repeated pattern${res.proposals.length === 1 ? '' : 's'} across ${res.scannedProjects} projects`);
      } else {
        onNotify(res.skippedReason || `No repeated cross-project patterns found (${res.scannedProjects} projects scanned)`);
      }
    } catch (err) {
      onNotify((err as Error).message);
    } finally {
      setRunningMeta(false);
    }
  };

  const filteredRules = rules.filter((r) => (ruleFilter === 'all' ? true : r.scope === ruleFilter));

  const handleCreateRule = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!ruleTitle.trim() || !ruleBody.trim()) return;
    setSavingRule(true);
    try {
      await api.createRule({
        scope: ruleScope,
        client: ruleScope === 'client' ? ruleClient.trim() : undefined,
        title: ruleTitle.trim(),
        body: ruleBody.trim(),
        review_by: ruleReviewBy.trim() || null,
      });
      setRuleTitle('');
      setRuleBody('');
      setRuleReviewBy('');
      setAddingRule(false);
      onNotify('Rule saved');
      onRefresh();
    } catch (err) {
      onNotify((err as Error).message);
    } finally {
      setSavingRule(false);
    }
  };

  const handleToggleRule = async (r: StudioRule) => {
    try {
      await api.updateRule(r.id, { enabled: !r.enabled });
      onRefresh();
    } catch (err) {
      onNotify((err as Error).message);
    }
  };

  const handleDeleteRule = async (r: StudioRule) => {
    try {
      await api.deleteRule(r.id);
      onNotify(`Removed rule "${r.title}"`);
      onRefresh();
    } catch (err) {
      onNotify((err as Error).message);
    }
  };

  const handleLaunchTemplate = async (tpl: ProjectTemplate) => {
    const customTitle = window.prompt('Project title:', tpl.name);
    if (customTitle === null) return;
    try {
      const res = await api.launchTemplate(tpl.id, {
        title: customTitle.trim() || tpl.name,
        auto_start: false,
      });
      onNotify(`Created "${res.project.title}" from template`);
      onRefresh();
      onOpenProject(res.project.id);
    } catch (err) {
      onNotify((err as Error).message);
    }
  };

  const handleDeleteTemplate = async (tpl: ProjectTemplate) => {
    try {
      await api.deleteTemplate(tpl.id);
      onNotify(`Deleted template "${tpl.name}"`);
      onRefresh();
    } catch (err) {
      onNotify((err as Error).message);
    }
  };

  const handleCreateSchedule = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!schName.trim() || !schTemplateId) return;
    setSavingSchedule(true);
    try {
      await api.createSchedule({
        name: schName.trim(),
        template_id: schTemplateId,
        client: schClient.trim(),
        cadence: schCadence,
        day_of_week: schCadence === 'weekly' || schCadence === 'biweekly' ? schDow : null,
        day_of_month: schCadence === 'monthly' ? schDom : null,
        time_hhmm: schTime || '09:00',
        auto_start: schAutoStart,
      });
      setSchName('');
      setSchClient('');
      setAddingSchedule(false);
      onNotify('Recurring schedule saved');
      onRefresh();
    } catch (err) {
      onNotify((err as Error).message);
    } finally {
      setSavingSchedule(false);
    }
  };

  const handleBumpPriority = async (projectId: string, nextPriority: 0 | 1 | 2) => {
    try {
      await api.setProjectPriority(projectId, nextPriority);
      onNotify(`Priority set to ${priorityLabel(nextPriority)}`);
      onRefresh();
      void loadDigest();
    } catch (err) {
      onNotify((err as Error).message);
    }
  };

  const subTabs: Array<{
    id: StudioSubTab;
    label: string;
    icon: React.ComponentType<{ size?: number; strokeWidth?: number }>;
    badge?: number;
  }> = [
    { id: 'digest', label: 'Digest', icon: Clock },
    { id: 'rules', label: 'Rules & Facts', icon: BookOpen, badge: rulesBadgeCount || undefined },
    { id: 'routines', label: 'Routines', icon: Calendar },
    { id: 'templates', label: 'Templates & Schedules', icon: Layers },
    { id: 'usage', label: 'Usage & Spend', icon: TrendingUp },
    { id: 'drive', label: 'Studio Drive (R2)', icon: HardDrive },
    { id: 'gateway', label: 'Cloud Gateway', icon: Globe },
  ];

  return (
    <div style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column', overflow: 'hidden' }}>
      {/* Top Bar */}
      <div
        style={{
          padding: '18px 28px 14px',
          borderBottom: '1px solid var(--rule)',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 16,
          flexWrap: 'wrap',
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 18, flexWrap: 'wrap' }}>
          <h1 style={{ margin: 0, fontSize: 18, fontWeight: 500, letterSpacing: '-0.01em' }}>
            Studio
          </h1>
          <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
            {subTabs.map((t) => {
              const Icon = t.icon;
              const active = subTab === t.id;
              return (
                <button
                  key={t.id}
                  type="button"
                  onClick={() => setSubTab(t.id)}
                  className={active ? 'r-btn-secondary' : 'r-btn-quiet'}
                  style={{
                    fontSize: 13,
                    padding: '6px 12px',
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: 6,
                    color: active ? 'var(--text)' : 'var(--muted)',
                  }}
                >
                  <Icon size={14} strokeWidth={1.7} />
                  <span>{t.label}</span>
                  {t.badge ? (
                    <span
                      style={{
                        fontSize: 11,
                        padding: '1px 6px',
                        borderRadius: 99,
                        background: 'var(--warn, #b45309)',
                        color: '#fff',
                      }}
                    >
                      {t.badge}
                    </span>
                  ) : null}
                </button>
              );
            })}
          </div>
        </div>
        <button
          type="button"
          onClick={() => {
            onRefresh();
            if (subTab === 'digest') void loadDigest();
            if (subTab === 'usage') void loadUsage(usageWindow);
            if (subTab === 'gateway') void loadGateway();
          }}
          className="r-btn-quiet"
          style={{ fontSize: 13 }}
        >
          <RefreshCw size={13} strokeWidth={1.7} />
          <span>Refresh</span>
        </button>
      </div>

      {/* Body */}
      <div style={{ flex: 1, overflowY: 'auto', padding: '24px 28px 48px' }}>
        <div style={{ maxWidth: 960, display: 'flex', flexDirection: 'column', gap: 22 }}>
          {/* ---------- DIGEST ---------- */}
          {subTab === 'digest' && (
            <>
              <div
                style={{
                  border: '1px solid var(--rule)',
                  borderRadius: 18,
                  padding: '18px 20px',
                  display: 'flex',
                  justifyContent: 'space-between',
                  alignItems: 'center',
                  flexWrap: 'wrap',
                  gap: 12,
                }}
              >
                <div>
                  <div className="r-mono" style={{ fontSize: 11, color: 'var(--muted)', marginBottom: 6 }}>
                    STUDIO PULSE
                  </div>
                  <div style={{ fontSize: 18, fontWeight: 500 }}>
                    {digestLoading && !digest ? 'Loading digest…' : digest?.headline || 'Studio is quiet.'}
                  </div>
                </div>
                {digest && (
                  <div style={{ textAlign: 'right' }}>
                    <div className="r-mono" style={{ fontSize: 11, color: 'var(--muted)' }}>
                      7-DAY EST. SPEND
                    </div>
                    <div style={{ fontSize: 18, fontWeight: 500 }}>{fmtUsd(digest.spend_7d_usd)}</div>
                  </div>
                )}
              </div>

              {digest && digest.rules_due_for_review.length > 0 && (
                <div
                  style={{
                    border: '1px solid var(--rule)',
                    borderRadius: 16,
                    padding: '14px 18px',
                    display: 'flex',
                    flexDirection: 'column',
                    gap: 8,
                  }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 13, fontWeight: 500 }}>
                    <AlertTriangle size={14} />
                    <span>Rules due for review ({digest.rules_due_for_review.length})</span>
                  </div>
                  {digest.rules_due_for_review.map((r) => (
                    <div
                      key={r.id}
                      style={{
                        display: 'flex',
                        justifyContent: 'space-between',
                        alignItems: 'center',
                        fontSize: 13,
                        color: 'var(--muted)',
                      }}
                    >
                      <span>
                        [{r.scope === 'client' ? r.client : 'Studio'}] {r.title} (review by {r.review_by})
                      </span>
                      <button
                        type="button"
                        onClick={() => setSubTab('rules')}
                        className="r-btn-quiet"
                        style={{ fontSize: 12 }}
                      >
                        Review rule
                      </button>
                    </div>
                  ))}
                </div>
              )}

              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(280px, 1fr))', gap: 16 }}>
                {/* Waiting on Luke */}
                <div style={{ border: '1px solid var(--rule)', borderRadius: 16, padding: 18, display: 'flex', flexDirection: 'column', gap: 10 }}>
                  <div className="r-mono" style={{ fontSize: 11, color: 'var(--muted)' }}>
                    WAITING ON YOU ({digest?.waiting_on_luke.length || 0})
                  </div>
                  {!digest || digest.waiting_on_luke.length === 0 ? (
                    <div style={{ fontSize: 13, color: 'var(--muted)' }}>Nothing blocked on you right now.</div>
                  ) : (
                    digest.waiting_on_luke.map((it) => (
                      <button
                        key={it.id}
                        type="button"
                        onClick={() => onOpenNeedsYouItem(it.id)}
                        style={{
                          textAlign: 'left',
                          background: 'transparent',
                          border: '1px solid var(--rule)',
                          borderRadius: 12,
                          padding: '10px 12px',
                          color: 'var(--text)',
                          cursor: 'pointer',
                        }}
                      >
                        <div style={{ fontSize: 13, fontWeight: 500 }}>{it.title}</div>
                        {it.project_title && (
                          <div style={{ fontSize: 12, color: 'var(--muted)', marginTop: 2 }}>{it.project_title}</div>
                        )}
                      </button>
                    ))
                  )}
                </div>

                {/* Running & Queued */}
                <div style={{ border: '1px solid var(--rule)', borderRadius: 16, padding: 18, display: 'flex', flexDirection: 'column', gap: 10 }}>
                  <div className="r-mono" style={{ fontSize: 11, color: 'var(--muted)' }}>
                    RUNNING & QUEUED ({(digest?.running_now.length || 0) + (digest?.queued_next.length || 0)})
                  </div>
                  {!digest || (digest.running_now.length === 0 && digest.queued_next.length === 0) ? (
                    <div style={{ fontSize: 13, color: 'var(--muted)' }}>All agents are idle.</div>
                  ) : (
                    <>
                      {digest.running_now.map((r) => (
                        <div
                          key={r.stage_id}
                          style={{
                            border: '1px solid var(--rule)',
                            borderRadius: 12,
                            padding: '10px 12px',
                            display: 'flex',
                            justifyContent: 'space-between',
                            alignItems: 'center',
                            gap: 8,
                          }}
                        >
                          <button
                            type="button"
                            onClick={() => onOpenProject(r.project_id)}
                            style={{ background: 'transparent', border: 'none', color: 'var(--text)', textAlign: 'left', cursor: 'pointer', padding: 0 }}
                          >
                            <div style={{ fontSize: 13, fontWeight: 500 }}>{r.project_title}</div>
                            <div style={{ fontSize: 12, color: 'var(--muted)' }}>
                              Running on {r.owner} · {r.stage_title}
                            </div>
                          </button>
                          <span className="r-tag">{priorityLabel(r.priority)}</span>
                        </div>
                      ))}
                      {digest.queued_next.map((q) => (
                        <div
                          key={q.stage_id}
                          style={{
                            border: '1px dashed var(--rule)',
                            borderRadius: 12,
                            padding: '10px 12px',
                            display: 'flex',
                            justifyContent: 'space-between',
                            alignItems: 'center',
                            gap: 8,
                          }}
                        >
                          <button
                            type="button"
                            onClick={() => onOpenProject(q.project_id)}
                            style={{ background: 'transparent', border: 'none', color: 'var(--text)', textAlign: 'left', cursor: 'pointer', padding: 0 }}
                          >
                            <div style={{ fontSize: 13, fontWeight: 500 }}>{q.project_title}</div>
                            <div style={{ fontSize: 12, color: 'var(--muted)' }}>
                              In queue ({q.owner}) · {q.stage_title}
                            </div>
                          </button>
                          <button
                            type="button"
                            onClick={() => void handleBumpPriority(q.project_id, q.priority >= 2 ? 0 : 2)}
                            className="r-btn-quiet"
                            style={{ fontSize: 12 }}
                            title="Move to front of queue"
                          >
                            <ArrowUp size={12} />
                            <span>{q.priority >= 2 ? 'Urgent' : 'Prioritize'}</span>
                          </button>
                        </div>
                      ))}
                    </>
                  )}
                </div>

                {/* Shipped 24h */}
                <div style={{ border: '1px solid var(--rule)', borderRadius: 16, padding: 18, display: 'flex', flexDirection: 'column', gap: 10 }}>
                  <div className="r-mono" style={{ fontSize: 11, color: 'var(--muted)' }}>
                    SHIPPED LAST 24H ({digest?.shipped_last_24h.length || 0})
                  </div>
                  {!digest || digest.shipped_last_24h.length === 0 ? (
                    <div style={{ fontSize: 13, color: 'var(--muted)' }}>No completed projects in the last 24 hours.</div>
                  ) : (
                    digest.shipped_last_24h.map((s) => (
                      <button
                        key={s.project_id}
                        type="button"
                        onClick={() => onOpenProject(s.project_id)}
                        style={{
                          textAlign: 'left',
                          background: 'transparent',
                          border: '1px solid var(--rule)',
                          borderRadius: 12,
                          padding: '10px 12px',
                          color: 'var(--text)',
                          cursor: 'pointer',
                          display: 'flex',
                          alignItems: 'center',
                          gap: 8,
                        }}
                      >
                        <CheckCircle2 size={14} />
                        <div>
                          <div style={{ fontSize: 13, fontWeight: 500 }}>{s.project_title}</div>
                          <div style={{ fontSize: 12, color: 'var(--muted)' }}>{s.client}</div>
                        </div>
                      </button>
                    ))
                  )}
                </div>
              </div>
            </>
          )}

          {/* ---------- RULES & CLIENT FACTS ---------- */}
          {subTab === 'rules' && (
            <>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 12 }}>
                <div>
                  <div style={{ fontSize: 15, fontWeight: 500 }}>Studio Rules & Client Facts</div>
                  <div style={{ fontSize: 13, color: 'var(--muted)', marginTop: 2 }}>
                    Empty by default. Add rules case-by-case as you want agents to remember them, with an optional review date for temporary workflows.
                  </div>
                </div>
                <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                  {(['all', 'studio', 'client'] as const).map((f) => (
                    <button
                      key={f}
                      type="button"
                      onClick={() => setRuleFilter(f)}
                      className={ruleFilter === f ? 'r-btn-secondary' : 'r-btn-quiet'}
                      style={{ fontSize: 12, textTransform: 'capitalize' }}
                    >
                      {f}
                    </button>
                  ))}
                  <button
                    type="button"
                    disabled={runningMeta}
                    onClick={() => void handleRunMetaReview()}
                    className="r-btn-secondary"
                    style={{ fontSize: 12 }}
                    title="Scan the last 14 days for patterns repeating across 2+ distinct projects"
                  >
                    <Sparkles size={13} />
                    <span>{runningMeta ? 'Scanning…' : 'Scan patterns'}</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => setAddingRule((v) => !v)}
                    className="r-btn-primary"
                    style={{ fontSize: 13 }}
                  >
                    <Plus size={14} />
                    <span>Add rule</span>
                  </button>
                </div>
              </div>

              {metaProposals.length > 0 && (
                <div
                  style={{
                    border: '1px solid var(--rule)',
                    borderRadius: 16,
                    padding: 16,
                    display: 'flex',
                    flexDirection: 'column',
                    gap: 12,
                  }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 13, fontWeight: 500 }}>
                    <Sparkles size={14} />
                    <span>Suggested improvements (repeated across 2+ projects)</span>
                  </div>
                  {metaProposals.map((p) => (
                    <div
                      key={p.id}
                      style={{
                        border: '1px solid var(--rule)',
                        borderRadius: 12,
                        padding: '12px 14px',
                        display: 'flex',
                        justifyContent: 'space-between',
                        alignItems: 'flex-start',
                        gap: 14,
                        flexWrap: 'wrap',
                      }}
                    >
                      <div style={{ flex: 1, minWidth: 240, display: 'flex', flexDirection: 'column', gap: 6 }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                          <span className="r-tag">
                            {p.scope === 'client' ? `Client: ${p.client}` : 'Studio'}
                          </span>
                          <span style={{ fontSize: 14, fontWeight: 500 }}>{p.title}</span>
                          {p.suggested_review_by && (
                            <span className="r-mono" style={{ fontSize: 11, color: 'var(--muted)' }}>
                              Review {p.suggested_review_by}
                            </span>
                          )}
                        </div>
                        <div style={{ fontSize: 13, color: 'var(--muted)', lineHeight: 1.5 }}>{p.body}</div>
                        <div className="r-mono" style={{ fontSize: 11, color: 'var(--muted)' }}>
                          Seen in: {p.evidence.join(' · ')}
                        </div>
                      </div>
                      <div style={{ display: 'flex', gap: 6 }}>
                        <button
                          type="button"
                          onClick={async () => {
                            await api.approveMetaProposal(p.id);
                            onNotify(`Saved rule "${p.title}"`);
                            onRefresh();
                          }}
                          className="r-btn-secondary"
                          style={{ fontSize: 12 }}
                        >
                          Save as rule
                        </button>
                        <button
                          type="button"
                          onClick={async () => {
                            await api.dismissMetaProposal(p.id);
                            onNotify('Suggestion dismissed');
                            onRefresh();
                          }}
                          className="r-btn-quiet"
                          style={{ fontSize: 12 }}
                        >
                          Dismiss
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              )}

              {addingRule && (
                <form
                  onSubmit={(e) => void handleCreateRule(e)}
                  style={{
                    border: '1px solid var(--rule)',
                    borderRadius: 16,
                    padding: 18,
                    display: 'flex',
                    flexDirection: 'column',
                    gap: 12,
                  }}
                >
                  <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))', gap: 10 }}>
                    <label style={{ display: 'flex', flexDirection: 'column', gap: 6, fontSize: 12, color: 'var(--muted)' }}>
                      Scope
                      <select
                        value={ruleScope}
                        onChange={(e) => setRuleScope(e.target.value === 'client' ? 'client' : 'studio')}
                        style={{
                          padding: '8px 10px',
                          borderRadius: 10,
                          border: '1px solid var(--rule)',
                          background: 'var(--bg)',
                          color: 'var(--text)',
                        }}
                      >
                        <option value="studio">Studio-wide (all projects)</option>
                        <option value="client">Client-specific fact</option>
                      </select>
                    </label>
                    {ruleScope === 'client' && (
                      <label style={{ display: 'flex', flexDirection: 'column', gap: 6, fontSize: 12, color: 'var(--muted)' }}>
                        Client name
                        <input
                          list="relay-known-clients"
                          value={ruleClient}
                          onChange={(e) => setRuleClient(e.target.value)}
                          placeholder="e.g. Amply"
                          required
                          style={{
                            padding: '8px 10px',
                            borderRadius: 10,
                            border: '1px solid var(--rule)',
                            background: 'var(--bg)',
                            color: 'var(--text)',
                          }}
                        />
                        <datalist id="relay-known-clients">
                          {knownClients.map((c) => (
                            <option key={c} value={c} />
                          ))}
                        </datalist>
                      </label>
                    )}
                    <label style={{ display: 'flex', flexDirection: 'column', gap: 6, fontSize: 12, color: 'var(--muted)' }}>
                      Review by (optional date)
                      <input
                        type="date"
                        value={ruleReviewBy}
                        onChange={(e) => setRuleReviewBy(e.target.value)}
                        style={{
                          padding: '8px 10px',
                          borderRadius: 10,
                          border: '1px solid var(--rule)',
                          background: 'var(--bg)',
                          color: 'var(--text)',
                        }}
                      />
                    </label>
                  </div>
                  <input
                    value={ruleTitle}
                    onChange={(e) => setRuleTitle(e.target.value)}
                    placeholder="Short title (e.g. Never check music licensing)"
                    required
                    style={{
                      padding: '9px 12px',
                      borderRadius: 10,
                      border: '1px solid var(--rule)',
                      background: 'var(--bg)',
                      color: 'var(--text)',
                      fontSize: 14,
                    }}
                  />
                  <textarea
                    rows={3}
                    value={ruleBody}
                    onChange={(e) => setRuleBody(e.target.value)}
                    placeholder="Exact guidance agents should follow…"
                    required
                    style={{
                      padding: '9px 12px',
                      borderRadius: 10,
                      border: '1px solid var(--rule)',
                      background: 'var(--bg)',
                      color: 'var(--text)',
                      fontSize: 13,
                      resize: 'vertical',
                    }}
                  />
                  <div style={{ display: 'flex', gap: 8 }}>
                    <button type="submit" disabled={savingRule} className="r-btn-primary">
                      {savingRule ? 'Saving…' : 'Save rule'}
                    </button>
                    <button type="button" onClick={() => setAddingRule(false)} className="r-btn-quiet">
                      Cancel
                    </button>
                  </div>
                </form>
              )}

              {filteredRules.length === 0 ? (
                <div
                  style={{
                    border: '1px dashed var(--rule)',
                    borderRadius: 16,
                    padding: '28px 20px',
                    textAlign: 'center',
                    color: 'var(--muted)',
                    fontSize: 13,
                  }}
                >
                  No saved rules yet. Add one here or check “Also save as a rule” next time you reply in Needs you.
                </div>
              ) : (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                  {filteredRules.map((r) => {
                    const isDue = r.enabled && Boolean(r.review_by) && String(r.review_by) <= todayIso;
                    return (
                      <div
                        key={r.id}
                        style={{
                          border: '1px solid var(--rule)',
                          borderRadius: 14,
                          padding: '14px 16px',
                          opacity: r.enabled ? 1 : 0.55,
                          display: 'flex',
                          justifyContent: 'space-between',
                          alignItems: 'flex-start',
                          gap: 14,
                        }}
                      >
                        <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                            <span className="r-tag">
                              {r.scope === 'client' ? `Client: ${r.client}` : 'Studio'}
                            </span>
                            <span style={{ fontSize: 14, fontWeight: 500 }}>{r.title}</span>
                            {r.review_by && (
                              <span
                                className="r-mono"
                                style={{
                                  fontSize: 11,
                                  color: isDue ? 'var(--warn, #f59e0b)' : 'var(--muted)',
                                }}
                              >
                                {isDue ? `Due for review (${r.review_by})` : `Review ${r.review_by}`}
                              </span>
                            )}
                          </div>
                          <div style={{ fontSize: 13, color: 'var(--muted)', lineHeight: 1.5 }}>{r.body}</div>
                        </div>
                        <div style={{ display: 'flex', gap: 6, shrink: 0 } as React.CSSProperties}>
                          <button
                            type="button"
                            onClick={() => void handleToggleRule(r)}
                            className="r-btn-quiet"
                            style={{ fontSize: 12 }}
                          >
                            {r.enabled ? 'Disable' : 'Enable'}
                          </button>
                          <button
                            type="button"
                            onClick={() => void handleDeleteRule(r)}
                            className="r-btn-quiet"
                            aria-label="Delete rule"
                          >
                            <Trash2 size={13} />
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </>
          )}

          {/* ---------- TEMPLATES & RECURRING SCHEDULES ---------- */}
          {subTab === 'templates' && (
            <>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
                <div>
                  <div style={{ fontSize: 15, fontWeight: 500 }}>Project Templates</div>
                  <div style={{ fontSize: 13, color: 'var(--muted)', marginTop: 2 }}>
                    Save any completed or active project as a reusable template from the project header whenever you want.
                  </div>
                </div>
                {templates.length === 0 ? (
                  <div
                    style={{
                      border: '1px dashed var(--rule)',
                      borderRadius: 16,
                      padding: '24px 20px',
                      textAlign: 'center',
                      color: 'var(--muted)',
                      fontSize: 13,
                    }}
                  >
                    No templates saved yet. Open any project and click “Save as template” to add one cleanly.
                  </div>
                ) : (
                  <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(280px, 1fr))', gap: 12 }}>
                    {templates.map((tpl) => (
                      <div
                        key={tpl.id}
                        style={{
                          border: '1px solid var(--rule)',
                          borderRadius: 14,
                          padding: 16,
                          display: 'flex',
                          flexDirection: 'column',
                          justifyContent: 'space-between',
                          gap: 12,
                        }}
                      >
                        <div>
                          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                            <span style={{ fontSize: 14, fontWeight: 500 }}>{tpl.name}</span>
                            {tpl.client && <span className="r-tag">{tpl.client}</span>}
                          </div>
                          {tpl.description && (
                            <div style={{ fontSize: 12.5, color: 'var(--muted)', marginTop: 6, lineHeight: 1.45 }}>
                              {tpl.description}
                            </div>
                          )}
                          <div className="r-mono" style={{ fontSize: 11, color: 'var(--muted)', marginTop: 8 }}>
                            {tpl.stages.length} stage{tpl.stages.length === 1 ? '' : 's'}
                          </div>
                        </div>
                        <div style={{ display: 'flex', gap: 8 }}>
                          <button
                            type="button"
                            onClick={() => void handleLaunchTemplate(tpl)}
                            className="r-btn-secondary"
                            style={{ fontSize: 12 }}
                          >
                            <Play size={12} />
                            <span>Launch project</span>
                          </button>
                          <button
                            type="button"
                            onClick={() => void handleDeleteTemplate(tpl)}
                            className="r-btn-quiet"
                            aria-label="Delete template"
                          >
                            <Trash2 size={13} />
                          </button>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              {/* Recurring Schedules */}
              <div style={{ borderTop: '1px solid var(--rule)', paddingTop: 20, display: 'flex', flexDirection: 'column', gap: 12 }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
                  <div>
                    <div style={{ fontSize: 15, fontWeight: 500 }}>Recurring Schedules</div>
                    <div style={{ fontSize: 13, color: 'var(--muted)', marginTop: 2 }}>
                      Automatically spin up a saved template on a daily, weekly, biweekly, or monthly cadence.
                    </div>
                  </div>
                  <button
                    type="button"
                    disabled={templates.length === 0}
                    onClick={() => {
                      setSchTemplateId((prev) => prev || templates[0]?.id || '');
                      setAddingSchedule((v) => !v);
                    }}
                    className="r-btn-primary"
                    style={{ fontSize: 13 }}
                  >
                    <Calendar size={14} />
                    <span>Add schedule</span>
                  </button>
                </div>

                {addingSchedule && templates.length > 0 && (
                  <form
                    onSubmit={(e) => void handleCreateSchedule(e)}
                    style={{
                      border: '1px solid var(--rule)',
                      borderRadius: 16,
                      padding: 18,
                      display: 'flex',
                      flexDirection: 'column',
                      gap: 12,
                    }}
                  >
                    <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))', gap: 10 }}>
                      <input
                        value={schName}
                        onChange={(e) => setSchName(e.target.value)}
                        placeholder="Schedule name (e.g. Luke Talks Weekly)"
                        required
                        style={{ padding: '8px 10px', borderRadius: 10, border: '1px solid var(--rule)', background: 'var(--bg)', color: 'var(--text)' }}
                      />
                      <select
                        value={schTemplateId}
                        onChange={(e) => setSchTemplateId(e.target.value)}
                        required
                        style={{ padding: '8px 10px', borderRadius: 10, border: '1px solid var(--rule)', background: 'var(--bg)', color: 'var(--text)' }}
                      >
                        {templates.map((t) => (
                          <option key={t.id} value={t.id}>
                            Template: {t.name}
                          </option>
                        ))}
                      </select>
                      <select
                        value={schCadence}
                        onChange={(e) => setSchCadence(e.target.value as ScheduleCadence)}
                        style={{ padding: '8px 10px', borderRadius: 10, border: '1px solid var(--rule)', background: 'var(--bg)', color: 'var(--text)' }}
                      >
                        <option value="daily">Daily</option>
                        <option value="weekly">Weekly</option>
                        <option value="biweekly">Every 2 weeks</option>
                        <option value="monthly">Monthly</option>
                      </select>
                      {(schCadence === 'weekly' || schCadence === 'biweekly') && (
                        <select
                          value={schDow}
                          onChange={(e) => setSchDow(Number(e.target.value))}
                          style={{ padding: '8px 10px', borderRadius: 10, border: '1px solid var(--rule)', background: 'var(--bg)', color: 'var(--text)' }}
                        >
                          {WEEKDAYS.map((day, i) => (
                            <option key={day} value={i}>
                              {day}
                            </option>
                          ))}
                        </select>
                      )}
                      {schCadence === 'monthly' && (
                        <input
                          type="number"
                          min={1}
                          max={28}
                          value={schDom}
                          onChange={(e) => setSchDom(Number(e.target.value))}
                          style={{ padding: '8px 10px', borderRadius: 10, border: '1px solid var(--rule)', background: 'var(--bg)', color: 'var(--text)' }}
                        />
                      )}
                      <input
                        type="time"
                        value={schTime}
                        onChange={(e) => setSchTime(e.target.value)}
                        style={{ padding: '8px 10px', borderRadius: 10, border: '1px solid var(--rule)', background: 'var(--bg)', color: 'var(--text)' }}
                      />
                    </div>
                    <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 13, color: 'var(--muted)' }}>
                      <input
                        type="checkbox"
                        checked={schAutoStart}
                        onChange={(e) => setSchAutoStart(e.target.checked)}
                      />
                      <span>Auto-start Stage 1 immediately (leave unchecked to pause at Approve brief first)</span>
                    </label>
                    <div style={{ display: 'flex', gap: 8 }}>
                      <button type="submit" disabled={savingSchedule} className="r-btn-primary">
                        {savingSchedule ? 'Saving…' : 'Save schedule'}
                      </button>
                      <button type="button" onClick={() => setAddingSchedule(false)} className="r-btn-quiet">
                        Cancel
                      </button>
                    </div>
                  </form>
                )}

                {schedules.length === 0 ? (
                  <div style={{ fontSize: 13, color: 'var(--muted)' }}>No recurring schedules configured yet.</div>
                ) : (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                    {schedules.map((s) => {
                      const tpl = templates.find((t) => t.id === s.template_id);
                      const cadenceText =
                        s.cadence === 'daily'
                          ? `Daily at ${s.time_hhmm}`
                          : s.cadence === 'monthly'
                            ? `Monthly on day ${s.day_of_month || 1} at ${s.time_hhmm}`
                            : `${s.cadence === 'biweekly' ? 'Every 2 weeks' : 'Weekly'} on ${WEEKDAYS[s.day_of_week ?? 1]} at ${s.time_hhmm}`;
                      return (
                        <div
                          key={s.id}
                          style={{
                            border: '1px solid var(--rule)',
                            borderRadius: 14,
                            padding: '12px 16px',
                            opacity: s.enabled ? 1 : 0.55,
                            display: 'flex',
                            justifyContent: 'space-between',
                            alignItems: 'center',
                            gap: 12,
                          }}
                        >
                          <div>
                            <div style={{ fontSize: 14, fontWeight: 500 }}>{s.name}</div>
                            <div style={{ fontSize: 12.5, color: 'var(--muted)', marginTop: 2 }}>
                              {cadenceText} · Template: {tpl?.name || s.template_id} · {s.auto_start ? 'Auto-start' : 'Brief approval'}
                            </div>
                          </div>
                          <div style={{ display: 'flex', gap: 6 }}>
                            <button
                              type="button"
                              onClick={async () => {
                                await api.updateSchedule(s.id, { enabled: !s.enabled });
                                onRefresh();
                              }}
                              className="r-btn-quiet"
                              style={{ fontSize: 12 }}
                            >
                              {s.enabled ? 'Pause' : 'Enable'}
                            </button>
                            <button
                              type="button"
                              onClick={async () => {
                                await api.deleteSchedule(s.id);
                                onNotify(`Deleted schedule "${s.name}"`);
                                onRefresh();
                              }}
                              className="r-btn-quiet"
                              aria-label="Delete schedule"
                            >
                              <Trash2 size={13} />
                            </button>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            </>
          )}

          {/* ---------- USAGE & SPEND ---------- */}
          {subTab === 'usage' && (
            <>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 12 }}>
                <div>
                  <div style={{ fontSize: 15, fontWeight: 500 }}>Spend, Model Usage & Retry Bottlenecks</div>
                  <div style={{ fontSize: 13, color: 'var(--muted)', marginTop: 2 }}>
                    Tracked automatically from Relay stage runs across all connected Macs.
                  </div>
                </div>
                <div style={{ display: 'flex', gap: 6 }}>
                  {(['7d', '30d', 'all'] as const).map((w) => (
                    <button
                      key={w}
                      type="button"
                      onClick={() => setUsageWindow(w)}
                      className={usageWindow === w ? 'r-btn-secondary' : 'r-btn-quiet'}
                      style={{ fontSize: 12 }}
                    >
                      {w === '7d' ? '7 days' : w === '30d' ? '30 days' : 'All time'}
                    </button>
                  ))}
                </div>
              </div>

              {usageLoading && !analytics ? (
                <div style={{ fontSize: 13, color: 'var(--muted)' }}>Loading usage…</div>
              ) : analytics ? (
                <>
                  <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(170px, 1fr))', gap: 12 }}>
                    {[
                      { label: 'EST. SPEND', value: fmtUsd(analytics.totals.cost_usd), sub: `${fmtTokens(analytics.totals.input_tokens + analytics.totals.output_tokens)} tokens` },
                      { label: 'STAGES COMPLETED', value: `${analytics.totals.stages_completed}/${analytics.totals.stages_total}`, sub: `${analytics.totals.total_attempts} total attempts` },
                      {
                        label: 'RETRY RATE',
                        value:
                          analytics.totals.stages_total > 0
                            ? `${Math.round((analytics.totals.stages_retried / analytics.totals.stages_total) * 100)}%`
                            : '0%',
                        sub: `${analytics.totals.stages_retried} stages retried`,
                      },
                      { label: 'REVIEW ROUNDS', value: String(analytics.totals.review_rounds), sub: 'Automated reviews' },
                    ].map((kpi) => (
                      <div key={kpi.label} style={{ border: '1px solid var(--rule)', borderRadius: 14, padding: '14px 16px' }}>
                        <div className="r-mono" style={{ fontSize: 10.5, color: 'var(--muted)' }}>{kpi.label}</div>
                        <div style={{ fontSize: 22, fontWeight: 500, marginTop: 4 }}>{kpi.value}</div>
                        <div style={{ fontSize: 12, color: 'var(--muted)', marginTop: 2 }}>{kpi.sub}</div>
                      </div>
                    ))}
                  </div>

                  {/* Live Mac Weekly Quotas & Worker Runtimes */}
                  {macQuotas.length > 0 && (
                    <div style={{ border: '1px solid var(--rule)', borderRadius: 14, padding: 16 }}>
                      <div className="r-mono" style={{ fontSize: 11, color: 'var(--muted)', marginBottom: 10 }}>
                        LIVE MAC QUOTAS & WORKERS
                      </div>
                      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: 10 }}>
                        {macQuotas.map((m) => {
                          const pct = m.weekly_pct;
                          const barColor =
                            pct === null
                              ? 'var(--rule)'
                              : pct >= 90
                                ? '#ef4444'
                                : pct >= 80
                                  ? '#f59e0b'
                                  : '#22c55e';
                          return (
                            <div
                              key={m.agent_id}
                              style={{
                                border: '1px solid var(--rule)',
                                borderRadius: 10,
                                padding: '10px 12px',
                                display: 'flex',
                                flexDirection: 'column',
                                gap: 6,
                              }}
                            >
                              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', fontSize: 13 }}>
                                <span style={{ fontWeight: 500 }}>{m.agent_name}</span>
                                <span className="r-mono" style={{ fontSize: 10.5, color: 'var(--muted)' }}>
                                  {m.worker_runtime ? m.worker_runtime.toUpperCase() : m.connected ? 'ONLINE' : 'OFFLINE'} · {m.active_stages}/{m.max_concurrent_stages}
                                </span>
                              </div>
                              <div style={{ height: 6, borderRadius: 99, background: 'var(--surface-2, rgba(128,128,128,0.16))', overflow: 'hidden' }}>
                                <div
                                  style={{
                                    width: `${pct !== null ? Math.min(100, Math.max(2, pct)) : 0}%`,
                                    height: '100%',
                                    background: barColor,
                                    transition: 'width 0.3s ease',
                                  }}
                                />
                              </div>
                              <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 11.5, color: 'var(--muted)' }}>
                                <span>{pct !== null ? `Weekly ${pct}%` : 'No rate-limit data yet'}</span>
                                {m.five_hour_pct !== null && <span>5h {m.five_hour_pct}%</span>}
                              </div>
                              {m.disk_free_gb !== null && m.disk_total_gb !== null && (
                                <div
                                  className="r-mono"
                                  style={{
                                    display: 'flex',
                                    justifyContent: 'space-between',
                                    alignItems: 'center',
                                    fontSize: 10.5,
                                    paddingTop: 4,
                                    borderTop: '1px solid var(--rule)',
                                    color:
                                      m.disk_free_pct !== null && m.disk_free_pct < 15
                                        ? '#ef4444'
                                        : m.disk_free_pct !== null && m.disk_free_pct < 20
                                          ? '#f59e0b'
                                          : 'var(--muted)',
                                  }}
                                >
                                  <span>
                                    SSD {m.disk_free_gb}/{m.disk_total_gb} GB free
                                    {m.disk_free_pct !== null ? ` (${m.disk_free_pct}%)` : ''}
                                  </span>
                                  <span>
                                    {m.ssd_wear_pct !== null || m.ssd_tbw !== null
                                      ? [
                                          m.ssd_wear_pct !== null ? `${m.ssd_wear_pct}% worn` : null,
                                          m.ssd_tbw !== null ? `${m.ssd_tbw} TBW` : null,
                                        ]
                                          .filter(Boolean)
                                          .join(' · ')
                                      : m.disk_free_pct !== null && m.disk_free_pct < 15
                                        ? 'LOW'
                                        : ''}
                                  </span>
                                </div>
                              )}
                              {(m.claude_account || m.codex_account || m.gemini_account) && (
                                <div
                                  style={{
                                    display: 'flex',
                                    flexDirection: 'column',
                                    gap: 3,
                                    paddingTop: 6,
                                    borderTop: '1px solid var(--rule)',
                                    fontSize: 11,
                                    lineHeight: 1.25,
                                    color: 'var(--muted)',
                                  }}
                                >
                                  <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8 }}>
                                    <span>Claude</span>
                                    <span style={{ color: 'var(--text)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                                      {m.claude_account || '—'}
                                    </span>
                                  </div>
                                  <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8 }}>
                                    <span>Codex</span>
                                    <span style={{ color: 'var(--text)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                                      {m.codex_account || '—'}
                                    </span>
                                  </div>
                                  <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8 }}>
                                    <span>Gemini</span>
                                    <span style={{ color: 'var(--text)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                                      {m.gemini_account || '—'}
                                    </span>
                                  </div>
                                </div>
                              )}
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  )}

                  {/* By Agent & By Model */}
                  <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(300px, 1fr))', gap: 16 }}>
                    {[
                      { title: 'BY AGENT', rows: analytics.by_agent },
                      { title: 'BY MODEL', rows: analytics.by_model },
                    ].map((section) => (
                      <div key={section.title} style={{ border: '1px solid var(--rule)', borderRadius: 14, padding: 16 }}>
                        <div className="r-mono" style={{ fontSize: 11, color: 'var(--muted)', marginBottom: 10 }}>
                          {section.title}
                        </div>
                        {section.rows.length === 0 ? (
                          <div style={{ fontSize: 13, color: 'var(--muted)' }}>No data in this window.</div>
                        ) : (
                          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                            {section.rows.map((r) => (
                              <div key={r.key} style={{ display: 'flex', justifyContent: 'space-between', fontSize: 13, gap: 10 }}>
                                <div>
                                  <span style={{ fontWeight: 500 }}>{r.label}</span>
                                  {r.sublabel && <span style={{ color: 'var(--muted)' }}> · {r.sublabel}</span>}
                                  <div style={{ fontSize: 11.5, color: 'var(--muted)' }}>
                                    {r.stages} stages · {r.attempts} attempts ({r.retried} retried)
                                  </div>
                                </div>
                                <div style={{ textAlign: 'right' }}>
                                  <div style={{ fontWeight: 500 }}>{fmtUsd(r.cost_usd)}</div>
                                  <div className="r-mono" style={{ fontSize: 11, color: 'var(--muted)' }}>
                                    {fmtTokens(r.input_tokens + r.output_tokens)} tok
                                  </div>
                                </div>
                              </div>
                            ))}
                          </div>
                        )}
                      </div>
                    ))}
                  </div>

                  {/* By Project */}
                  <div style={{ border: '1px solid var(--rule)', borderRadius: 14, padding: 16 }}>
                    <div className="r-mono" style={{ fontSize: 11, color: 'var(--muted)', marginBottom: 10 }}>
                      BY PROJECT
                    </div>
                    {analytics.by_project.length === 0 ? (
                      <div style={{ fontSize: 13, color: 'var(--muted)' }}>No projects in this window.</div>
                    ) : (
                      <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                        {analytics.by_project.map((r) => (
                          <div key={r.key} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', fontSize: 13, gap: 12 }}>
                            <button
                              type="button"
                              onClick={() => onOpenProject(r.key)}
                              style={{ background: 'transparent', border: 'none', color: 'var(--text)', textAlign: 'left', cursor: 'pointer', padding: 0 }}
                            >
                              <span style={{ fontWeight: 500 }}>{r.label}</span>
                              {r.sublabel && <span style={{ color: 'var(--muted)' }}> · {r.sublabel}</span>}
                              <div style={{ fontSize: 11.5, color: 'var(--muted)' }}>
                                {r.stages} stages · {r.attempts} attempts ({r.retried} retried)
                              </div>
                            </button>
                            <div style={{ textAlign: 'right' }}>
                              <div style={{ fontWeight: 500 }}>{fmtUsd(r.cost_usd)}</div>
                              <div className="r-mono" style={{ fontSize: 11, color: 'var(--muted)' }}>
                                {fmtTokens(r.input_tokens + r.output_tokens)} tok
                              </div>
                            </div>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>

                  {/* Most Retried Stages */}
                  {analytics.top_retried_stages.length > 0 && (
                    <div style={{ border: '1px solid var(--rule)', borderRadius: 14, padding: 16 }}>
                      <div className="r-mono" style={{ fontSize: 11, color: 'var(--muted)', marginBottom: 10 }}>
                        HIGHEST-FRICTION STAGES (MOST RETRIES)
                      </div>
                      <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                        {analytics.top_retried_stages.map((s) => (
                          <div key={s.stage_id} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', fontSize: 13, gap: 12 }}>
                            <button
                              type="button"
                              onClick={() => onOpenProject(s.project_id)}
                              style={{ background: 'transparent', border: 'none', color: 'var(--text)', textAlign: 'left', cursor: 'pointer', padding: 0 }}
                            >
                              <div style={{ fontWeight: 500 }}>{s.stage_title}</div>
                              <div style={{ fontSize: 11.5, color: 'var(--muted)' }}>
                                {s.project_title} · {s.owner}
                              </div>
                            </button>
                            <div style={{ textAlign: 'right' }}>
                              <span className="r-tag">
                                {s.attempts} attempts · {s.reviews} reviews
                              </span>
                            </div>
                          </div>
                        ))}
                      </div>
                    </div>
                  )}
                </>
              ) : null}
            </>
          )}

          {/* ===================== STUDIO DRIVE (R2) ===================== */}
          {subTab === 'drive' && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 18 }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
                <div>
                  <h2 style={{ margin: 0, fontSize: 17, fontWeight: 600 }}>Studio Drive (Cloudflare R2)</h2>
                  <div style={{ fontSize: 13, color: 'var(--muted)', marginTop: 2 }}>
                    {driveStatus?.configured
                      ? (() => {
                          const allCaughtUp =
                            driveStatus.enabled &&
                            driveStatus.peers.length > 0 &&
                            driveStatus.peers.every(
                              (p) =>
                                p.last_seq >= driveStatus.latest_seq &&
                                p.pending_uploads === 0 &&
                                !p.last_error
                            );
                          const statusWord = !driveStatus.enabled
                            ? 'Paused'
                            : allCaughtUp
                              ? 'Up to date'
                              : 'Syncing';
                          return `${statusWord} · Bucket: ${driveStatus.bucket} · ${driveStatus.file_count} files (${(driveStatus.total_bytes / (1024 * 1024)).toFixed(1)} MB) · seq #${driveStatus.latest_seq}`;
                        })()
                      : 'Connect an R2 bucket on the Hub to sync ~/Studio/Clients across all Macs with $0 download egress.'}
                  </div>
                </div>
                <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                  {driveStatus?.configured && (
                    <>
                      <button
                        type="button"
                        className={driveStatus.enabled ? 'r-btn-secondary' : 'r-btn-primary'}
                        onClick={async () => {
                          try {
                            const res = await api.toggleDrive(!driveStatus.enabled);
                            setDriveStatus(res.drive);
                            onNotify(res.drive.enabled ? 'Studio Drive sync enabled' : 'Studio Drive sync paused');
                          } catch (err) {
                            onNotify((err as Error).message);
                          }
                        }}
                      >
                        <span className="lbl">{driveStatus.enabled ? 'Pause sync' : 'Enable sync'}</span>
                      </button>
                      <button
                        type="button"
                        className="r-btn-secondary"
                        disabled={driveSeeding || !driveStatus.enabled}
                        onClick={async () => {
                          setDriveSeeding(true);
                          try {
                            const res = await api.seedDriveFromDropbox();
                            setDriveStatus(res.drive);
                            onNotify(
                              `Seeded from Dropbox: ${res.result.uploaded} uploaded, ${res.result.skippedExisting} unchanged, ${res.result.skippedExcluded} excluded`
                            );
                            void loadDrive(driveShowDeleted);
                          } catch (err) {
                            onNotify((err as Error).message);
                          } finally {
                            setDriveSeeding(false);
                          }
                        }}
                      >
                        <span className="lbl">{driveSeeding ? 'Mirroring…' : 'Mirror from Dropbox'}</span>
                      </button>
                    </>
                  )}
                  <button
                    type="button"
                    className="r-btn-quiet"
                    disabled={driveLoading}
                    onClick={() => void loadDrive(driveShowDeleted)}
                  >
                    <RefreshCw size={13} />
                    <span className="lbl">Refresh</span>
                  </button>
                </div>
              </div>

              {/* Active Clients Folder Switch (Dropbox <-> Studio Drive) */}
              {driveStatus?.configured && (
                <div
                  style={{
                    border: '1px solid var(--rule)',
                    borderRadius: 14,
                    padding: '14px 16px',
                    display: 'flex',
                    justifyContent: 'space-between',
                    alignItems: 'center',
                    gap: 12,
                    flexWrap: 'wrap',
                  }}
                >
                  <div>
                    <div className="r-mono" style={{ fontSize: 11, color: 'var(--muted)' }}>
                      ACTIVE CLIENTS FOLDER FOR RELAY & AGENTS
                    </div>
                    <div style={{ fontSize: 13.5, fontWeight: 500, marginTop: 3 }}>
                      {driveStatus.using_studio_drive ? 'Studio Drive (R2)' : 'Dropbox'} ·{' '}
                      <span className="r-mono" style={{ fontSize: 12, fontWeight: 400, color: 'var(--muted)' }}>
                        {driveStatus.active_clients_dir || driveStatus.root_dir}
                      </span>
                    </div>
                  </div>
                  <div style={{ display: 'flex', gap: 8 }}>
                    {driveStatus.using_studio_drive ? (
                      <button
                        type="button"
                        className="r-btn-secondary"
                        disabled={driveSwitching}
                        onClick={async () => {
                          setDriveSwitching(true);
                          try {
                            const res = await api.switchDriveRoot('dropbox');
                            setDriveStatus(res.drive);
                            onNotify(`Switched Relay Clients folder back to Dropbox (${res.active_clients_dir})`);
                            onRefresh();
                          } catch (err) {
                            onNotify((err as Error).message);
                          } finally {
                            setDriveSwitching(false);
                          }
                        }}
                      >
                        <span className="lbl">{driveSwitching ? 'Switching…' : 'Switch back to Dropbox'}</span>
                      </button>
                    ) : (
                      <button
                        type="button"
                        className="r-btn-primary"
                        disabled={driveSwitching || !driveStatus.enabled}
                        onClick={async () => {
                          setDriveSwitching(true);
                          try {
                            const res = await api.switchDriveRoot('studio_drive');
                            setDriveStatus(res.drive);
                            const up = res.sync_result?.uploaded ?? 0;
                            onNotify(
                              `Switched Relay to Studio Drive (${res.active_clients_dir})${up > 0 ? ` after syncing ${up} new Dropbox files` : ''}`
                            );
                            onRefresh();
                          } catch (err) {
                            onNotify((err as Error).message);
                          } finally {
                            setDriveSwitching(false);
                          }
                        }}
                      >
                        <span className="lbl">{driveSwitching ? 'Syncing & switching…' : 'Switch to Studio Drive'}</span>
                      </button>
                    )}
                  </div>
                </div>
              )}

              {/* R2 Bucket Configuration */}
              <div style={{ border: '1px solid var(--rule)', borderRadius: 14, padding: 16, display: 'flex', flexDirection: 'column', gap: 12 }}>
                <div className="r-mono" style={{ fontSize: 11, color: 'var(--muted)' }}>
                  CLOUDFLARE R2 CONNECTION (STORED ONLY ON HUB, NEVER ON AGENT MACS)
                </div>
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: 10 }}>
                  <input
                    className="r-field"
                    value={driveAccountId}
                    onChange={(e) => setDriveAccountId(e.target.value)}
                    placeholder="Cloudflare Account ID"
                  />
                  <input
                    className="r-field"
                    value={driveBucket}
                    onChange={(e) => setDriveBucket(e.target.value)}
                    placeholder="Bucket name (e.g. studio-drive)"
                  />
                  <input
                    className="r-field"
                    value={driveAccessKeyId}
                    onChange={(e) => setDriveAccessKeyId(e.target.value)}
                    placeholder={driveStatus?.configured ? 'Access Key ID (leave blank to keep)' : 'R2 Access Key ID'}
                  />
                  <input
                    className="r-field"
                    type="password"
                    value={driveSecretKey}
                    onChange={(e) => setDriveSecretKey(e.target.value)}
                    placeholder={driveStatus?.configured ? 'Secret Access Key (leave blank to keep)' : 'R2 Secret Access Key'}
                  />
                  <input
                    className="r-field"
                    value={driveRootDir}
                    onChange={(e) => setDriveRootDir(e.target.value)}
                    placeholder="Local folder (~/Studio/Clients)"
                  />
                  <input
                    className="r-field"
                    type="number"
                    min={5}
                    max={4096}
                    value={driveMaxMb}
                    onChange={(e) => setDriveMaxMb(e.target.value)}
                    placeholder="Max auto-sync MB (2048)"
                  />
                </div>
                <div style={{ display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap' }}>
                  <button
                    type="button"
                    className="r-btn-primary"
                    disabled={driveSaving}
                    onClick={async () => {
                      setDriveSaving(true);
                      try {
                        const res = await api.saveDriveConfig({
                          enabled: true,
                          account_id: driveAccountId.trim() || undefined,
                          bucket: driveBucket.trim() || undefined,
                          access_key_id: driveAccessKeyId.trim() || undefined,
                          secret_access_key: driveSecretKey.trim() || undefined,
                          root_dir: driveRootDir.trim() || '~/Studio/Clients',
                          max_auto_sync_mb: Number(driveMaxMb) || 2048,
                        });
                        setDriveStatus(res.drive);
                        setDriveAccessKeyId('');
                        setDriveSecretKey('');
                        onNotify(
                          res.connection.ok
                            ? 'R2 connected and Studio Drive sync enabled'
                            : `Saved config, but R2 check failed: ${res.connection.error || `HTTP ${res.connection.status}`}`
                        );
                        void loadDrive(driveShowDeleted);
                      } catch (err) {
                        onNotify((err as Error).message);
                      } finally {
                        setDriveSaving(false);
                      }
                    }}
                  >
                    <span className="lbl">{driveSaving ? 'Testing & saving…' : 'Save & connect R2'}</span>
                  </button>
                  <button
                    type="button"
                    className="r-btn-secondary"
                    disabled={driveSaving}
                    onClick={async () => {
                      try {
                        const res = await api.testDriveConnection({
                          account_id: driveAccountId.trim() || undefined,
                          bucket: driveBucket.trim() || undefined,
                          access_key_id: driveAccessKeyId.trim() || undefined,
                          secret_access_key: driveSecretKey.trim() || undefined,
                        });
                        onNotify(res.ok ? 'R2 connection verified' : `R2 error: ${res.error || `HTTP ${res.status}`}`);
                      } catch (err) {
                        onNotify((err as Error).message);
                      }
                    }}
                  >
                    <span className="lbl">Test connection</span>
                  </button>
                </div>
              </div>

              {/* Synced Macs Table */}
              {driveStatus && driveStatus.peers.length > 0 && (
                <div style={{ border: '1px solid var(--rule)', borderRadius: 14, padding: 16 }}>
                  <div className="r-mono" style={{ fontSize: 11, color: 'var(--muted)', marginBottom: 10 }}>
                    CONNECTED MACS
                  </div>
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                    {driveStatus.peers.map((p) => (
                      <div
                        key={p.agent_id}
                        style={{
                          display: 'flex',
                          justifyContent: 'space-between',
                          alignItems: 'center',
                          gap: 12,
                          padding: '8px 0',
                          borderBottom: '1px solid var(--rule)',
                          fontSize: 13,
                        }}
                      >
                        <div>
                          <div style={{ fontWeight: 500 }}>{p.agent_id}</div>
                          <div style={{ fontSize: 11.5, color: 'var(--muted)' }}>{p.sync_dir}</div>
                        </div>
                        <div style={{ textAlign: 'right', fontSize: 12, color: p.last_error ? 'var(--red)' : 'var(--muted)' }}>
                          <div>
                            {p.file_count} files · seq #{p.last_seq}
                            {p.pending_uploads > 0 ? ` · ${p.pending_uploads} uploading` : ''}
                          </div>
                          {p.last_error && <div>{p.last_error}</div>}
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {/* Private One-Way Per-Mac Desktop & Hub DB Backups */}
              {driveStatus?.configured && (
                <div style={{ border: '1px solid var(--rule)', borderRadius: 14, padding: 16, display: 'flex', flexDirection: 'column', gap: 12 }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
                    <div>
                      <div className="r-mono" style={{ fontSize: 11, color: 'var(--muted)' }}>
                        PRIVATE ONE-WAY BACKUPS TO R2 (NEVER SYNCED TO OTHER MACS)
                      </div>
                      <div style={{ fontSize: 12.5, color: 'var(--muted)', marginTop: 2 }}>
                        Backs up each agent&apos;s ~/Desktop/&lt;Agent&gt; (including Private/) every 6h and Relay&apos;s relay.db daily.
                      </div>
                    </div>
                    <div style={{ display: 'flex', gap: 8 }}>
                      <button
                        type="button"
                        className="r-btn-secondary"
                        disabled={backupBusy}
                        onClick={async () => {
                          setBackupBusy(true);
                          try {
                            const res = await api.runHubBackup();
                            setBackupsStatus(res.backups);
                            onNotify('Relay Hub database snapshot uploaded to R2');
                          } catch (err) {
                            onNotify((err as Error).message);
                          } finally {
                            setBackupBusy(false);
                          }
                        }}
                      >
                        <span className="lbl">{backupBusy ? 'Backing up…' : 'Back up Hub DB'}</span>
                      </button>
                      <button
                        type="button"
                        className="r-btn-secondary"
                        disabled={backupBusy}
                        onClick={async () => {
                          setBackupBusy(true);
                          try {
                            await api.triggerAgentBackups();
                            onNotify('Triggered private Desktop backups on all connected Macs');
                            setTimeout(() => void loadDrive(driveShowDeleted), 4000);
                          } catch (err) {
                            onNotify((err as Error).message);
                          } finally {
                            setBackupBusy(false);
                          }
                        }}
                      >
                        <span className="lbl">Back up all Macs now</span>
                      </button>
                    </div>
                  </div>

                  {/* Hub DB Snapshot Row */}
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '8px 0', borderTop: '1px solid var(--rule)', fontSize: 13 }}>
                    <div>
                      <div style={{ fontWeight: 500 }}>M2 Pro Hub · relay.db</div>
                      <div style={{ fontSize: 11.5, color: 'var(--muted)' }}>
                        {backupsStatus?.hub_snapshots?.[0]
                          ? `${backupsStatus.hub_snapshots[0].r2_key} · ${(backupsStatus.hub_snapshots[0].size_bytes / 1024).toFixed(1)} KB`
                          : 'No snapshot yet'}
                      </div>
                    </div>
                    <div style={{ fontSize: 12, color: 'var(--muted)' }}>
                      {backupsStatus?.hub_snapshots?.[0]
                        ? new Date(backupsStatus.hub_snapshots[0].created_at).toLocaleString()
                        : 'Pending'}
                    </div>
                  </div>

                  {/* Agent Desktop Backup Rows */}
                  {backupsStatus && backupsStatus.agents.length > 0 ? (
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                      {backupsStatus.agents.map((a) => (
                        <div
                          key={a.agent_id}
                          style={{
                            display: 'flex',
                            justifyContent: 'space-between',
                            alignItems: 'center',
                            gap: 12,
                            padding: '8px 0',
                            borderTop: '1px solid var(--rule)',
                            fontSize: 13,
                          }}
                        >
                          <div>
                            <div style={{ fontWeight: 500 }}>
                              {a.agent_id}
                              {a.includes_private ? (
                                <span style={{ fontSize: 11, color: 'var(--muted)', fontWeight: 400 }}> · Private/ included</span>
                              ) : null}
                            </div>
                            <div style={{ fontSize: 11.5, color: 'var(--muted)' }}>{a.source_dir}</div>
                          </div>
                          <div style={{ textAlign: 'right', fontSize: 12, color: a.last_error ? 'var(--red)' : 'var(--muted)' }}>
                            <div>
                              {a.file_count} files ({(a.total_bytes / (1024 * 1024)).toFixed(1)} MB)
                              {a.uploaded_last_run > 0 ? ` · ${a.uploaded_last_run} new` : ''}
                            </div>
                            <div>{a.last_error || (a.last_backup_at ? new Date(a.last_backup_at).toLocaleString() : '')}</div>
                          </div>
                        </div>
                      ))}
                    </div>
                  ) : (
                    <div style={{ fontSize: 12.5, color: 'var(--muted)', borderTop: '1px solid var(--rule)', paddingTop: 8 }}>
                      No Mac Desktop backups recorded yet. Click &ldquo;Back up all Macs now&rdquo; or wait for the automatic 6-hour pass.
                    </div>
                  )}
                </div>
              )}

              {/* Synced Files & Trash */}
              <div style={{ border: '1px solid var(--rule)', borderRadius: 14, padding: 16 }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 10 }}>
                  <div className="r-mono" style={{ fontSize: 11, color: 'var(--muted)' }}>
                    INDEXED FILES ({driveFiles.length})
                  </div>
                  <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12, color: 'var(--muted)', cursor: 'pointer' }}>
                    <input
                      type="checkbox"
                      checked={driveShowDeleted}
                      onChange={(e) => setDriveShowDeleted(e.target.checked)}
                    />
                    Show soft-deleted ({driveStatus?.deleted_count ?? 0})
                  </label>
                </div>
                {driveFiles.length === 0 ? (
                  <div style={{ fontSize: 13, color: 'var(--muted)' }}>
                    No files indexed yet. Connect R2 and click Mirror from Dropbox or save a file in ~/Studio/Clients.
                  </div>
                ) : (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                    {driveFiles.slice(0, 60).map((f) => (
                      <div
                        key={f.rel_path}
                        style={{
                          display: 'flex',
                          justifyContent: 'space-between',
                          alignItems: 'center',
                          gap: 12,
                          padding: '8px 0',
                          borderBottom: '1px solid var(--rule)',
                          fontSize: 13,
                        }}
                      >
                        <div style={{ minWidth: 0 }}>
                          <div
                            style={{
                              fontWeight: 500,
                              textDecoration: f.deleted_at ? 'line-through' : 'none',
                              color: f.deleted_at ? 'var(--muted)' : 'var(--text)',
                              wordBreak: 'break-all',
                            }}
                          >
                            {f.rel_path}
                          </div>
                          <div style={{ fontSize: 11.5, color: 'var(--muted)' }}>
                            v{f.version} · {(f.size / 1024).toFixed(1)} KB · {f.sync_mode} · by {f.updated_by}
                          </div>
                        </div>
                        <div style={{ display: 'flex', gap: 6, flex: 'none' }}>
                          {f.deleted_at ? (
                            <button
                              type="button"
                              className="r-btn-secondary"
                              onClick={async () => {
                                try {
                                  await api.restoreDriveFile(f.rel_path);
                                  onNotify(`Restored ${f.rel_path}`);
                                  void loadDrive(driveShowDeleted);
                                } catch (err) {
                                  onNotify((err as Error).message);
                                }
                              }}
                            >
                              <RotateCcw size={12} />
                              <span className="lbl">Restore</span>
                            </button>
                          ) : (
                            <button
                              type="button"
                              className="r-btn-quiet"
                              onClick={async () => {
                                try {
                                  const res = await api.createDriveShareLink(f.rel_path, 168);
                                  await navigator.clipboard?.writeText(res.url);
                                  onNotify('7-day R2 link copied');
                                } catch (err) {
                                  onNotify((err as Error).message);
                                }
                              }}
                            >
                              <Copy size={12} />
                              <span className="lbl">Copy link</span>
                            </button>
                          )}
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
          )}

          {subTab === 'gateway' && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 20 }}>
              <div className="r-card" style={{ padding: 20, display: 'flex', flexDirection: 'column', gap: 14 }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
                  <div>
                    <div style={{ fontSize: 15, fontWeight: 500 }}>Cloud Relay Gateway</div>
                    <div style={{ fontSize: 12, color: 'var(--muted)', marginTop: 3 }}>
                      {gwData?.gateway.configured
                        ? `${gwData.gateway.gateway_url} · ${gwData.gateway.enabled ? 'Polling every ' + Math.round(gwData.gateway.poll_interval_ms / 1000) + 's' : 'Paused'}`
                        : 'Not configured'}
                    </div>
                  </div>
                  <div style={{ display: 'flex', gap: 8 }}>
                    <button
                      type="button"
                      className="r-btn-secondary"
                      disabled={gwPolling || !gwData?.gateway.configured}
                      onClick={async () => {
                        setGwPolling(true);
                        try {
                          const r = await api.pollGatewayNow();
                          onNotify(r.error ? `Poll error: ${r.error}` : `Polled: ${r.claimed} claimed · ${r.events} events`);
                          await loadGateway();
                        } catch (err) {
                          onNotify((err as Error).message);
                        } finally {
                          setGwPolling(false);
                        }
                      }}
                    >
                      <RefreshCw size={13} />
                      <span className="lbl">{gwPolling ? 'Polling…' : 'Poll now'}</span>
                    </button>
                  </div>
                </div>

                {gwData?.gateway.last_poll_error && (
                  <div style={{ fontSize: 12, color: 'var(--danger, #dc2626)' }}>
                    Last poll error: {gwData.gateway.last_poll_error}
                  </div>
                )}

                {gwFreshSecret && (
                  <div
                    style={{
                      padding: 14,
                      borderRadius: 10,
                      border: '1px solid var(--accent, #6366f1)',
                      background: 'var(--bg-elevated, rgba(99,102,241,0.08))',
                      display: 'flex',
                      flexDirection: 'column',
                      gap: 8,
                    }}
                  >
                    <div style={{ fontSize: 13, fontWeight: 500 }}>
                      New credentials for {gwFreshSecret.agencyId} (copy now — shown once)
                    </div>
                    {gwFreshSecret.apiKey && (
                      <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                        <code style={{ fontSize: 12, wordBreak: 'break-all', flex: 1 }}>{gwFreshSecret.apiKey}</code>
                        <button
                          type="button"
                          className="r-btn-quiet"
                          onClick={() => {
                            void navigator.clipboard?.writeText(gwFreshSecret.apiKey || '');
                            onNotify('API key copied');
                          }}
                        >
                          <Copy size={12} />
                          <span className="lbl">Copy API key</span>
                        </button>
                      </div>
                    )}
                    {gwFreshSecret.webhookSecret && (
                      <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                        <code style={{ fontSize: 12, wordBreak: 'break-all', flex: 1 }}>{gwFreshSecret.webhookSecret}</code>
                        <button
                          type="button"
                          className="r-btn-quiet"
                          onClick={() => {
                            void navigator.clipboard?.writeText(gwFreshSecret.webhookSecret || '');
                            onNotify('Webhook secret copied');
                          }}
                        >
                          <Copy size={12} />
                          <span className="lbl">Copy secret</span>
                        </button>
                      </div>
                    )}
                  </div>
                )}

                <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 2fr auto', gap: 8, alignItems: 'center' }}>
                  <input
                    className="r-input"
                    value={gwAgencyId}
                    onChange={(e) => setGwAgencyId(e.target.value)}
                    placeholder="Agency id (e.g. apollo)"
                  />
                  <input
                    className="r-input"
                    value={gwAgencyName}
                    onChange={(e) => setGwAgencyName(e.target.value)}
                    placeholder="Display name (e.g. Apollo OS)"
                  />
                  <input
                    className="r-input"
                    value={gwWebhookUrl}
                    onChange={(e) => setGwWebhookUrl(e.target.value)}
                    placeholder="https://... callback webhook URL (optional)"
                  />
                  <button
                    type="button"
                    className="r-btn-primary"
                    disabled={gwSavingAgency || !gwAgencyId.trim()}
                    onClick={async () => {
                      setGwSavingAgency(true);
                      try {
                        const res = await api.upsertGatewayAgency({
                          id: gwAgencyId.trim().toLowerCase(),
                          name: gwAgencyName.trim() || gwAgencyId.trim(),
                          webhook_url: gwWebhookUrl.trim() || null,
                        });
                        if (res.api_key || res.webhook_secret) {
                          setGwFreshSecret({
                            agencyId: res.agency?.id || gwAgencyId.trim(),
                            apiKey: res.api_key,
                            webhookSecret: res.webhook_secret,
                          });
                        }
                        setGwAgencyId('');
                        setGwAgencyName('');
                        setGwWebhookUrl('');
                        onNotify(res.created ? 'Agency OS key created' : 'Agency OS updated');
                        await loadGateway();
                      } catch (err) {
                        onNotify((err as Error).message);
                      } finally {
                        setGwSavingAgency(false);
                      }
                    }}
                  >
                    <Plus size={13} />
                    <span className="lbl">Save agency</span>
                  </button>
                </div>

                {gwData?.agencies && gwData.agencies.length > 0 && (
                  <div style={{ display: 'flex', flexDirection: 'column', borderTop: '1px solid var(--rule)' }}>
                    {gwData.agencies.map((ag) => (
                      <div
                        key={ag.id}
                        style={{
                          padding: '10px 0',
                          borderBottom: '1px solid var(--rule)',
                          display: 'flex',
                          justifyContent: 'space-between',
                          alignItems: 'center',
                          gap: 12,
                          lineHeight: 1.25,
                        }}
                      >
                        <div style={{ display: 'flex', flexDirection: 'column', gap: 3 }}>
                          <div style={{ fontSize: 13, fontWeight: 500 }}>
                            {ag.name} <span style={{ color: 'var(--muted)', fontWeight: 400 }}>({ag.id})</span>
                          </div>
                          <div style={{ fontSize: 12, color: 'var(--muted)' }}>
                            {ag.api_key_prefix}… · {ag.webhook_url || 'No default webhook URL'}
                          </div>
                        </div>
                        <button
                          type="button"
                          className="r-btn-quiet"
                          onClick={async () => {
                            try {
                              const res = await api.upsertGatewayAgency({
                                id: ag.id,
                                name: ag.name,
                                rotate_key: true,
                              });
                              setGwFreshSecret({
                                agencyId: ag.id,
                                apiKey: res.api_key,
                              });
                              onNotify(`Rotated API key for ${ag.name}`);
                              await loadGateway();
                            } catch (err) {
                              onNotify((err as Error).message);
                            }
                          }}
                        >
                          <RotateCcw size={12} />
                          <span className="lbl">Rotate key</span>
                        </button>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              <div className="r-card" style={{ padding: 20 }}>
                <div style={{ fontSize: 14, fontWeight: 500, marginBottom: 10 }}>
                  Recent OS requests ({gwData?.requests?.length || 0})
                </div>
                {gwLoading && !gwData ? (
                  <div style={{ fontSize: 13, color: 'var(--muted)' }}>Loading…</div>
                ) : !gwData?.requests || gwData.requests.length === 0 ? (
                  <div style={{ fontSize: 13, color: 'var(--muted)' }}>No OS requests yet.</div>
                ) : (
                  <div style={{ display: 'flex', flexDirection: 'column', borderTop: '1px solid var(--rule)' }}>
                    {gwData.requests.map((r) => (
                      <div
                        key={r.id}
                        style={{
                          padding: '10px 0',
                          borderBottom: '1px solid var(--rule)',
                          display: 'flex',
                          justifyContent: 'space-between',
                          alignItems: 'center',
                          gap: 12,
                          lineHeight: 1.25,
                        }}
                      >
                        <div style={{ display: 'flex', flexDirection: 'column', gap: 3 }}>
                          <div style={{ fontSize: 13, fontWeight: 500 }}>
                            {r.title}{' '}
                            <span style={{ fontSize: 11, color: 'var(--muted)', fontWeight: 400 }}>
                              · {r.agency_id} · {r.task_type} ({r.kind})
                            </span>
                          </div>
                          <div style={{ fontSize: 12, color: 'var(--muted)' }}>
                            {r.status}
                            {r.progress_text ? ` · ${r.progress_text}` : ''}
                          </div>
                        </div>
                        <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                          {r.hace_links?.[0]?.url && (
                            <a
                              href={r.hace_links[0].url}
                              target="_blank"
                              rel="noreferrer"
                              className="r-btn-quiet"
                              style={{ textDecoration: 'none', fontSize: 12 }}
                            >
                              Hace
                            </a>
                          )}
                          {r.relay_project_id && (
                            <button
                              type="button"
                              className="r-btn-quiet"
                              onClick={() => onOpenProject(r.relay_project_id!)}
                            >
                              <span className="lbl">Open</span>
                            </button>
                          )}
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
          )}

          {subTab === 'routines' && (
            <RoutinesPanel onOpenNeedsYouItem={onOpenNeedsYouItem} onNotify={onNotify} />
          )}
        </div>
      </div>
    </div>
  );
}
