import React, { useEffect, useMemo, useState } from 'react';
import { Check, ChevronRight, Copy, Download, ExternalLink, FolderOpen, KeyRound } from 'lucide-react';
import type { AgentRecord, NeedsYouItem, ProjectWithStages } from '@shared/types';
import { api, type DeliverableFile } from '../lib/api';
import { DeliverableIcon, FilePreviewModal } from './FilePreviewModal';
import { agentDisplayName, formatShortDate, RelayMark, stripMarkdown } from './RelayPrimitives';

function renderBodyWithLinks(text: string): React.ReactNode {
  const urlRe = /(https?:\/\/[^\s<>"']+)/g;
  const parts = text.split(urlRe);
  return parts.map((part, idx) => {
    if (/^https?:\/\//.test(part)) {
      const cleaned = part.replace(/[.,);:]+$/, '');
      const trailing = part.slice(cleaned.length);
      return (
        <React.Fragment key={idx}>
          <a
            href={cleaned}
            target="_blank"
            rel="noopener noreferrer"
            style={{
              color: 'var(--blue)',
              textDecoration: 'underline',
              textUnderlineOffset: 3,
              wordBreak: 'break-all',
            }}
          >
            {cleaned}
          </a>
          {trailing}
        </React.Fragment>
      );
    }
    return <React.Fragment key={idx}>{part}</React.Fragment>;
  });
}

interface Props {
  items: NeedsYouItem[];
  projects: ProjectWithStages[];
  agents: AgentRecord[];
  initialItemId?: string | null;
  onOpenProject: (projectId: string) => void;
  onEditProjectBrief: (projectId: string) => void;
  onNotify: (msg: string) => void;
  onRefresh: () => void;
}

export function NeedsYouView({
  items,
  projects,
  agents,
  initialItemId,
  onOpenProject,
  onEditProjectBrief,
  onNotify,
  onRefresh,
}: Props) {
  const [tab, setTab] = useState<'waiting' | 'updates' | 'answered'>('waiting');
  const [selectedId, setSelectedId] = useState<string | null>(initialItemId || null);
  const [tracedId, setTracedId] = useState<string | null>(initialItemId || null);
  const [chosenOpt, setChosenOpt] = useState<string>('');
  const [optionTexts, setOptionTexts] = useState<Record<string, string>>({});
  const [otherText, setOtherText] = useState('');
  const [preflightText, setPreflightText] = useState('');
  const [askingBriefChanges, setAskingBriefChanges] = useState(false);
  const [briefChangeText, setBriefChangeText] = useState('');
  const [saveAsRule, setSaveAsRule] = useState(false);
  const [ruleScope, setRuleScope] = useState<'studio' | 'client'>('studio');
  const [ruleReviewBy, setRuleReviewBy] = useState('');
  const [busyItemIds, setBusyItemIds] = useState<Set<string>>(() => new Set());
  const [showFullReport, setShowFullReport] = useState(false);
  const [showAllDeliveryFiles, setShowAllDeliveryFiles] = useState(false);
  const [itemFiles, setItemFiles] = useState<DeliverableFile[]>([]);
  const [previewIdx, setPreviewIdx] = useState<number | null>(null);

  const waiting = useMemo(() => items.filter((i) => i.state === 'waiting'), [items]);
  const updates = useMemo(() => items.filter((i) => i.state === 'info'), [items]);
  const answered = useMemo(
    () => items.filter((i) => i.state !== 'waiting' && i.state !== 'info'),
    [items]
  );

  const projectMap = useMemo(() => {
    const m = new Map<string, ProjectWithStages>();
    projects.forEach((p) => m.set(p.id, p));
    return m;
  }, [projects]);

  useEffect(() => {
    if (initialItemId) {
      setTab('waiting');
      setSelectedId(initialItemId);
      setTracedId(initialItemId);
      const t = setTimeout(() => setTracedId(null), 2700);
      return () => clearTimeout(t);
    }
  }, [initialItemId]);

  const selectedWaiting =
    waiting.find((w) => w.id === selectedId) || waiting[0] || null;
  const busy = Boolean(selectedWaiting && busyItemIds.has(selectedWaiting.id));

  useEffect(() => {
    if (selectedWaiting) {
      const primary =
        selectedWaiting.options.find((o) => o.style === 'primary') || selectedWaiting.options[0];
      setChosenOpt(primary?.id || '');
      setOptionTexts({});
      setOtherText('');
      setAskingBriefChanges(false);
      setBriefChangeText('');
      setShowFullReport(false);
      setShowAllDeliveryFiles(false);
    }
  }, [selectedWaiting?.id]);

  useEffect(() => {
    const isDelivery = Boolean(
      (selectedWaiting?.meta as { delivery_summary?: boolean } | null)?.delivery_summary
    );
    if (!selectedWaiting?.project_id || (!selectedWaiting?.stage_id && !isDelivery)) {
      setItemFiles([]);
      return;
    }
    let cancelled = false;
    const req = selectedWaiting.stage_id
      ? api.getStageFiles(selectedWaiting.project_id, selectedWaiting.stage_id)
      : api.getProjectFiles(selectedWaiting.project_id);
    req
      .then((res) => {
        if (!cancelled) setItemFiles(res.files || []);
      })
      .catch(() => {
        if (!cancelled) setItemFiles([]);
      });
    return () => {
      cancelled = true;
    };
  }, [selectedWaiting?.id, selectedWaiting?.project_id, selectedWaiting?.stage_id]);

  const submitAnswer = async (item: NeedsYouItem, optionId: string, text?: string) => {
    setBusyItemIds((prev) => {
      const next = new Set(prev);
      next.add(item.id);
      return next;
    });
    try {
      const proj = item.project_id ? projectMap.get(item.project_id) : null;
      const trimmed = text?.trim() || undefined;
      await api.answerItem(item.id, {
        option_id: optionId,
        text: trimmed,
        save_rule:
          saveAsRule && trimmed
            ? {
                scope: ruleScope === 'client' && proj?.client ? 'client' : 'studio',
                client: ruleScope === 'client' ? proj?.client || undefined : undefined,
                body: trimmed,
                review_by: ruleReviewBy.trim() || null,
              }
            : undefined,
      });
      setOptionTexts({});
      setOtherText('');
      setPreflightText('');
      setAskingBriefChanges(false);
      setBriefChangeText('');
      setSaveAsRule(false);
      setRuleReviewBy('');
      onNotify(saveAsRule && trimmed ? 'Answer sent & saved as rule' : 'Answer sent');
      onRefresh();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Could not send answer');
    } finally {
      setBusyItemIds((prev) => {
        if (!prev.has(item.id)) return prev;
        const next = new Set(prev);
        next.delete(item.id);
        return next;
      });
    }
  };

  return (
    <div className="flex h-full flex-col min-h-0">
      <header
        style={{
          height: 64,
          flex: 'none',
          padding: '0 24px',
          display: 'flex',
          alignItems: 'center',
          borderBottom: '1px solid var(--rule)',
        }}
      >
        <h1 style={{ margin: 0, fontSize: 15, fontWeight: 500 }}>Needs you</h1>
      </header>

      {/* Text tabs (no box or track, 48px toolbar) */}
      <div
        style={{
          height: 48,
          flex: 'none',
          padding: '0 24px',
          borderBottom: '1px solid var(--rule)',
          display: 'flex',
          alignItems: 'flex-end',
          gap: 20,
        }}
      >
        {(
          [
            ['waiting', waiting.length > 0 ? `Waiting · ${waiting.length}` : 'Waiting'],
            ['updates', 'Updates'],
            ['answered', 'Answered'],
          ] as const
        ).map(([id, label]) => {
          const active = tab === id;
          return (
            <button
              key={id}
              type="button"
              onClick={() => setTab(id)}
              style={{
                height: 36,
                fontSize: 13,
                fontWeight: active ? 500 : 400,
                color: active ? 'var(--text)' : 'var(--muted)',
                borderBottom: active ? '1.5px solid var(--text)' : '1.5px solid transparent',
                marginBottom: -1,
              }}
            >
              {label}
            </button>
          );
        })}
      </div>

      {/* WAITING TAB */}
      {tab === 'waiting' && (
        waiting.length === 0 ? (
          <div className="flex-1 flex items-center justify-center p-8">
            <div style={{ textAlign: 'center', maxWidth: 340 }}>
              <p style={{ margin: 0, fontSize: 15, color: 'var(--muted)' }}>
                Nothing waiting on you right now. When a brief or decision needs you, it shows up here and on your phone.
              </p>
              {projects[0] && (
                <button
                  type="button"
                  onClick={() => onOpenProject(projects[0].id)}
                  className="r-btn-secondary"
                  style={{ marginTop: 18 }}
                >
                  Open projects
                </button>
              )}
            </div>
          </div>
        ) : (
          <div className="flex-1 min-h-0 flex flex-col md:flex-row">
            {/* Left waiting list */}
            <aside
              style={{
                width: 280,
                flex: 'none',
                borderRight: '1px solid var(--rule)',
                padding: 12,
                display: 'flex',
                flexDirection: 'column',
                gap: 4,
              }}
              className="overflow-y-auto"
            >
              {waiting.map((item) => {
                const proj = item.project_id ? projectMap.get(item.project_id) : null;
                const active = selectedWaiting?.id === item.id;
                return (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => setSelectedId(item.id)}
                    className={`m-row text-left ${tracedId === item.id ? 'm-trace' : ''}`}
                    style={{
                      padding: '12px 14px',
                      borderRadius: 16,
                      background: active ? 'var(--active)' : 'transparent',
                      display: 'flex',
                      flexDirection: 'column',
                      gap: 4,
                      lineHeight: 1.3,
                    }}
                  >
                    <span className="r-date" style={{ color: 'var(--blue)' }}>
                      {formatShortDate(item.created_at)}
                    </span>
                    <span style={{ fontSize: 14, color: 'var(--text)' }}>{item.title}</span>
                    <span style={{ fontSize: 12, color: 'var(--muted)' }}>
                      {proj?.client || proj?.title || 'Studio'} ·{' '}
                      {item.kind === 'brief_approval' ? 'Relay' : item.machine}
                    </span>
                  </button>
                );
              })}
            </aside>

            {/* Right waiting detail */}
            {selectedWaiting && (
              <section
                key={selectedWaiting.id}
                className="flex-1 overflow-y-auto"
                style={{ padding: '28px 36px', maxWidth: 740 }}
              >
                {selectedWaiting.kind === 'brief_approval' ? (
                  /* NeedsYou-Brief.png layout */
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 20 }}>
                    <h2 style={{ margin: 0, fontSize: 22, fontWeight: 500, letterSpacing: '-0.01em' }}>
                      {selectedWaiting.title}
                    </h2>
                    <p style={{ margin: 0, fontSize: 15, lineHeight: 1.5, color: 'var(--muted)' }}>
                      {selectedWaiting.body.split('\n\nPlanned stages:')[0]}
                    </p>

                    {selectedWaiting.stages.length > 0 && (
                      <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                        <span className="r-mono">STAGES</span>
                        <div style={{ borderTop: '1px solid var(--rule)' }}>
                          {selectedWaiting.stages.map((s, idx) => {
                            const ag = agents.find((a) => a.id === s.owner);
                            const isOffline = Boolean(ag && ag.status === 'offline' && !ag.run_on_hub);
                            return (
                              <div
                                key={s.id}
                                style={{
                                  display: 'grid',
                                  gridTemplateColumns: '32px minmax(0,1fr) 150px',
                                  gap: 12,
                                  padding: '11px 0',
                                  borderBottom: '1px solid var(--rule)',
                                  fontSize: 14,
                                  lineHeight: 1.25,
                                }}
                              >
                                <span className="r-mono">{String(idx + 1).padStart(2, '0')}</span>
                                <span>{s.title}</span>
                                <span style={{ color: 'var(--muted)', textAlign: 'right', whiteSpace: 'nowrap' }}>
                                  {agentDisplayName(s.owner)}
                                  {isOffline && <span style={{ color: 'var(--red)' }}> · Offline</span>}
                                </span>
                              </div>
                            );
                          })}
                        </div>
                      </div>
                    )}

                    {(() => {
                      const offlineOwners = Array.from(
                        new Set(
                          selectedWaiting.stages
                            .map((s) => agents.find((a) => a.id === s.owner))
                            .filter((a): a is AgentRecord => Boolean(a && a.status === 'offline' && !a.run_on_hub))
                            .map((a) => a.name)
                        )
                      );
                      if (offlineOwners.length === 0) return null;
                      return (
                        <div
                          style={{
                            border: '1.5px solid var(--red)',
                            borderRadius: 16,
                            padding: '12px 14px',
                            fontSize: 13,
                            color: 'var(--text)',
                          }}
                        >
                          {offlineOwners.join(', ')} {offlineOwners.length === 1 ? 'is' : 'are'} offline.
                          <span style={{ color: 'var(--muted)' }}>
                            {' '}Change the agent on the project page before that stage runs, or connect the Mac.
                          </span>
                        </div>
                      );
                    })()}

                    {(() => {
                      const linkedProj = selectedWaiting.project_id
                        ? projectMap.get(selectedWaiting.project_id)
                        : null;
                      const metaQs = (selectedWaiting.meta as { preflight_questions?: string[] } | null)
                        ?.preflight_questions;
                      const preflightQs = Array.isArray(metaQs) && metaQs.length > 0
                        ? metaQs
                        : linkedProj?.brief?.preflight_questions || [];
                      if (!preflightQs.length) return null;
                      return (
                        <div
                          style={{
                            border: '1px solid var(--rule)',
                            borderRadius: 16,
                            padding: '14px 16px',
                            display: 'flex',
                            flexDirection: 'column',
                            gap: 10,
                          }}
                        >
                          <span className="r-mono" style={{ fontSize: 11, color: 'var(--muted)' }}>
                            PRE-FLIGHT INPUTS (OPTIONAL — DROP LINKS/ANSWERS ONCE BEFORE STAGE 1)
                          </span>
                          <ul style={{ margin: 0, paddingLeft: 18, fontSize: 13.5, lineHeight: 1.5, color: 'var(--text)' }}>
                            {preflightQs.map((q, idx) => (
                              <li key={idx}>{q}</li>
                            ))}
                          </ul>
                          <textarea
                            rows={2}
                            value={preflightText}
                            onChange={(e) => setPreflightText(e.target.value)}
                            placeholder="Paste any missing links, logins, or answers here (optional)…"
                            className="r-textarea"
                          />
                        </div>
                      );
                    })()}

                    {askingBriefChanges && (
                      <div
                        style={{
                          padding: '14px 16px',
                          borderRadius: 12,
                          border: '1px solid var(--border)',
                          background: 'var(--surface)',
                          display: 'flex',
                          flexDirection: 'column',
                          gap: 10,
                        }}
                      >
                        <textarea
                          rows={3}
                          autoFocus
                          value={briefChangeText}
                          onChange={(e) => setBriefChangeText(e.target.value)}
                          placeholder="Tell Relay what to change in the brief or stages…"
                          className="r-textarea"
                        />
                        <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                          <button
                            type="button"
                            disabled={busy || !briefChangeText.trim()}
                            onClick={() => submitAnswer(selectedWaiting, 'revise', briefChangeText.trim())}
                            className={`r-btn-primary-lg${busy ? ' r-btn-working' : ''}`}
                          >
                            {busy && <RelayMark size={14} flip />}
                            <span className="lbl">{busy ? 'Re-planning…' : 'Send changes'}</span>
                          </button>
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => {
                              setAskingBriefChanges(false);
                              setBriefChangeText('');
                            }}
                            className="r-btn-secondary-lg"
                          >
                            <span className="lbl">Cancel</span>
                          </button>
                        </div>
                      </div>
                    )}

                    {!askingBriefChanges && (
                      <div style={{ display: 'flex', alignItems: 'center', gap: 12, marginTop: 4, flexWrap: 'wrap' }}>
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => submitAnswer(selectedWaiting, 'approve', preflightText)}
                          className={`r-btn-primary-lg${busy ? ' r-btn-working' : ''}`}
                        >
                          {busy && <RelayMark size={14} flip />}
                          <span className="lbl">{busy ? 'Starting…' : 'Approve and start'}</span>
                        </button>
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => setAskingBriefChanges(true)}
                          className="r-btn-secondary-lg"
                        >
                          <span className="lbl">Ask for changes</span>
                        </button>
                        {selectedWaiting.project_id && (
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => onEditProjectBrief(selectedWaiting.project_id!)}
                            className="r-btn-secondary-lg"
                          >
                            <span className="lbl">Edit brief</span>
                          </button>
                        )}
                      </div>
                    )}
                  </div>
                ) : selectedWaiting.kind === 'secret_ask' ||
                  selectedWaiting.kind === 'account_ask' ||
                  selectedWaiting.answer_mode === 'machine_only' ? (
                  /* On-machine credential / account setup card (no secret text box) */
                  (() => {
                    const meta = (selectedWaiting.meta || {}) as {
                      steps?: string[];
                      target_machine?: string;
                    };
                    const steps = Array.isArray(meta.steps)
                      ? meta.steps.map(String).filter(Boolean)
                      : [];
                    const targetMachine = meta.target_machine || selectedWaiting.machine || 'Agent Mac';
                    // Avoid repeating numbered steps in body if already rendered in the checklist card
                    const bodyText =
                      steps.length > 0
                        ? selectedWaiting.body.split('\n\n1. ')[0]
                        : selectedWaiting.body;
                    const primaryOpt =
                      selectedWaiting.options.find((o) => o.style === 'primary') ||
                      selectedWaiting.options[0] || {
                        id: 'ready_resume',
                        label: 'Credential added — retry stage',
                        style: 'primary' as const,
                      };
                    const secondaryOpts = selectedWaiting.options.filter(
                      (o) => o.id !== primaryOpt.id
                    );

                    return (
                      <div style={{ display: 'flex', flexDirection: 'column', gap: 18 }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                          <span
                            className="r-tag"
                            style={{
                              display: 'inline-flex',
                              alignItems: 'center',
                              gap: 6,
                              color: 'var(--text)',
                              borderColor: 'var(--rule)',
                            }}
                          >
                            <KeyRound size={12} strokeWidth={1.8} />
                            <span>
                              {selectedWaiting.kind === 'account_ask'
                                ? 'On-machine sign-in'
                                : 'On-machine credential'}
                            </span>
                          </span>
                          <span className="r-mono" style={{ color: 'var(--muted)' }}>
                            {targetMachine}
                          </span>
                        </div>

                        <h2 style={{ margin: 0, fontSize: 22, fontWeight: 500, letterSpacing: '-0.01em' }}>
                          {selectedWaiting.title}
                        </h2>

                        <p
                          style={{
                            margin: 0,
                            fontSize: 15,
                            lineHeight: 1.5,
                            color: 'var(--muted)',
                            whiteSpace: 'pre-line',
                          }}
                        >
                          {bodyText}
                        </p>

                        {steps.length > 0 && (
                          <div
                            style={{
                              border: '1.5px solid var(--rule)',
                              borderRadius: 20,
                              padding: '16px 20px',
                              display: 'flex',
                              flexDirection: 'column',
                              gap: 10,
                            }}
                          >
                            <span className="r-mono">STEPS ON {targetMachine.toUpperCase()}</span>
                            <ol
                              style={{
                                margin: 0,
                                paddingLeft: 20,
                                display: 'flex',
                                flexDirection: 'column',
                                gap: 8,
                                fontSize: 14,
                                lineHeight: 1.5,
                                color: 'var(--text)',
                              }}
                            >
                              {steps.map((step, i) => (
                                <li key={i}>{step}</li>
                              ))}
                            </ol>
                          </div>
                        )}

                        <p style={{ margin: 0, fontSize: 12.5, color: 'var(--muted)' }}>
                          Add keys or sign in directly on {targetMachine} (or via 1Password) — secrets
                          are never entered in Relay.
                        </p>

                        <div style={{ display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => void submitAnswer(selectedWaiting, primaryOpt.id)}
                            className={`r-btn-primary-lg${busy ? ' r-btn-working' : ''}`}
                          >
                            {busy && <RelayMark size={14} flip />}
                            <span className="lbl">{busy ? 'Resuming…' : primaryOpt.label}</span>
                          </button>
                          {secondaryOpts.map((opt) => (
                            <button
                              key={opt.id}
                              type="button"
                              disabled={busy}
                              onClick={() => void submitAnswer(selectedWaiting, opt.id)}
                              className="r-btn-secondary-lg"
                            >
                              <span className="lbl">{opt.label}</span>
                            </button>
                          ))}
                        </div>

                        <div
                          style={{
                            borderTop: '1px solid var(--rule)',
                            paddingTop: 16,
                            display: 'flex',
                            flexDirection: 'column',
                            gap: 10,
                          }}
                        >
                          <span className="r-mono" style={{ color: 'var(--muted)' }}>
                            OR REPLY WITH DIRECTIONS (DO NOT PASTE SECRETS OR PASSWORDS)
                          </span>
                          <textarea
                            rows={2}
                            value={otherText}
                            onChange={(e) => setOtherText(e.target.value)}
                            placeholder="e.g. You don't need that login — use the client's Figma folder instead..."
                            style={{
                              width: '100%',
                              borderRadius: 14,
                              border: '1.5px solid var(--rule)',
                              background: 'var(--bg)',
                              color: 'var(--text)',
                              padding: '10px 14px',
                              fontSize: 14,
                              lineHeight: 1.45,
                              resize: 'vertical',
                            }}
                          />
                          <div>
                            <button
                              type="button"
                              disabled={busy || !otherText.trim()}
                              onClick={() => void submitAnswer(selectedWaiting, 'other', otherText)}
                              className="r-btn-secondary-lg"
                            >
                              <span className="lbl">Send directions &amp; resume</span>
                            </button>
                          </div>
                        </div>
                      </div>
                    );
                  })()
                ) : Boolean((selectedWaiting.meta as { delivery_summary?: boolean } | null)?.delivery_summary) ? (
                  /* Clean human-first Delivery card */
                  (() => {
                    const meta = (selectedWaiting.meta || {}) as {
                      delivery_summary?: boolean;
                      raw_body?: string | null;
                      dropbox_url?: string | null;
                      live_links?: Array<{ label: string; url: string }>;
                      hace_links?: Array<{ email: string; url: string }>;
                    };
                    const proj = selectedWaiting.project_id
                      ? projectMap.get(selectedWaiting.project_id) || null
                      : null;
                    const cleanTitle = selectedWaiting.title.replace(/^Delivered:\s*/i, '').trim() || selectedWaiting.title;
                    const stageCount = proj?.stages.length || selectedWaiting.stages?.length || 0;
                    const haceLinks = Array.isArray(meta.hace_links)
                      ? meta.hace_links.filter((l) => l && typeof l.url === 'string' && l.url.startsWith('http')).slice(0, 1)
                      : [];
                    const dropboxUrl =
                      typeof meta.dropbox_url === 'string' && meta.dropbox_url.startsWith('http')
                        ? meta.dropbox_url
                        : null;
                    const publicLinks = Array.isArray(meta.live_links)
                      ? meta.live_links.filter(
                          (l) =>
                            l &&
                            typeof l.url === 'string' &&
                            l.url.startsWith('http') &&
                            !/r2\.cloudflarestorage\.com|X-Amz-Signature=/i.test(l.url)
                        )
                      : [];

                    const formatSize = (bytes: number | null | undefined): string => {
                      if (bytes == null || bytes <= 0) return '';
                      if (bytes < 1024) return `${bytes} B`;
                      if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
                      return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
                    };

                    const indexedFiles = itemFiles.map((f, idx) => ({ f, idx }));
                    const hasFinalVideo = indexedFiles.some(
                      ({ f }) => f.kind === 'video' && !/animatic|rough|draft/i.test(f.name)
                    );
                    const isCleanDeliverable = (f: DeliverableFile): boolean => {
                      if (f.kind === 'folder') return false;
                      const p = f.relPath.toLowerCase();
                      const base = f.name.toLowerCase();
                      if (/(^|\/)(qa|review-frames|frames|screenshots|source|_working|_archive|tmp)(\/|$)/.test(p)) {
                        return false;
                      }
                      if (
                        /^(hace\.json|status\.md|report\.md|direction\.md|brief\.md|asset-inventory\.md|beat-sheet\.md|storyboard\.md|stage\.html|animatic-stage\.html|styleframes\.html|board\.html|reference\.html|dense-strip\..*|sheet\.jpg|strip-.*\.jpg|frame-.*\.png)$/.test(
                          base
                        )
                      ) {
                        return false;
                      }
                      if (hasFinalVideo && f.kind === 'video' && /animatic|rough|draft/.test(base)) {
                        return false;
                      }
                      if (hasFinalVideo && base === 'index.html' && /\/0[1-3]-/.test(p)) {
                        return false;
                      }
                      return true;
                    };

                    const deliverableFiles = indexedFiles
                      .filter(({ f }) => isCleanDeliverable(f))
                      .sort((a, b) => {
                        const rank = (k: DeliverableFile['kind'], name: string) => {
                          if (k === 'video') return 0;
                          if (k === 'image' || k === 'svg') return 1;
                          if (k === 'markdown' && /copy|caption|script|post|final/i.test(name)) return 2;
                          if (k === 'html') return 3;
                          return 4;
                        };
                        return rank(a.f.kind, a.f.name) - rank(b.f.kind, b.f.name);
                      });

                    const primaryVideo = deliverableFiles.find(({ f }) => f.kind === 'video') || null;
                    const primaryImages = !primaryVideo
                      ? deliverableFiles.filter(({ f }) => f.kind === 'image' || f.kind === 'svg').slice(0, 4)
                      : [];
                    const listDeliverables = primaryVideo
                      ? deliverableFiles.filter(({ f }) => f.relPath !== primaryVideo.f.relPath)
                      : deliverableFiles;
                    const technicalText =
                      typeof meta.raw_body === 'string' && meta.raw_body.trim()
                        ? meta.raw_body.trim()
                        : selectedWaiting.body.includes('Verified exports:') || selectedWaiting.body.includes('Final files')
                          ? selectedWaiting.body
                              .split('\n')
                              .filter((line) => !/r2\.cloudflarestorage\.com|X-Amz-Signature=/i.test(line))
                              .join('\n')
                              .trim()
                          : '';
                    const dismissOptionId = selectedWaiting.options[0]?.id || 'dismiss';

                    return (
                      <div style={{ display: 'flex', flexDirection: 'column', gap: 18 }}>
                        <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                            <span
                              className="r-mono"
                              style={{
                                display: 'inline-flex',
                                alignItems: 'center',
                                gap: 5,
                                color: 'var(--green, #4ade80)',
                              }}
                            >
                              <Check size={12} strokeWidth={2.2} />
                              <span className="lbl">
                                DELIVERED{stageCount > 0 ? ` · ${stageCount} STAGES COMPLETE` : ''}
                              </span>
                            </span>
                          </div>
                          <h2 style={{ margin: 0, fontSize: 22, fontWeight: 500, letterSpacing: '-0.01em' }}>
                            {cleanTitle}
                          </h2>
                          <p style={{ margin: 0, fontSize: 14, lineHeight: 1.45, color: 'var(--muted)' }}>
                            Ready in Studio Drive{proj?.client ? ` for ${proj.client}` : ''}.
                          </p>
                        </div>

                        {primaryVideo && (
                          <div
                            style={{
                              border: '1px solid var(--rule)',
                              borderRadius: 18,
                              overflow: 'hidden',
                              background: '#09090B',
                            }}
                          >
                            <div
                              style={{
                                display: 'flex',
                                alignItems: 'center',
                                justifyContent: 'center',
                                background: '#050507',
                                padding: 12,
                              }}
                            >
                              <video
                                key={primaryVideo.f.previewUrl}
                                src={primaryVideo.f.previewUrl}
                                controls
                                playsInline
                                preload="metadata"
                                style={{
                                  maxWidth: '100%',
                                  maxHeight: 380,
                                  borderRadius: 10,
                                  display: 'block',
                                }}
                              />
                            </div>
                            <div
                              style={{
                                display: 'flex',
                                alignItems: 'center',
                                justifyContent: 'space-between',
                                gap: 12,
                                padding: '10px 14px',
                                borderTop: '1px solid var(--rule)',
                              }}
                            >
                              <div style={{ minWidth: 0 }}>
                                <div
                                  style={{
                                    fontSize: 14,
                                    fontWeight: 500,
                                    color: 'var(--text)',
                                    lineHeight: 1.25,
                                    overflow: 'hidden',
                                    textOverflow: 'ellipsis',
                                    whiteSpace: 'nowrap',
                                  }}
                                >
                                  {primaryVideo.f.name}
                                </div>
                                {primaryVideo.f.size != null && (
                                  <div style={{ fontSize: 12, color: 'var(--muted)', marginTop: 2, lineHeight: 1.25 }}>
                                    Final video · {formatSize(primaryVideo.f.size)}
                                  </div>
                                )}
                              </div>
                              <div style={{ display: 'flex', alignItems: 'center', gap: 8, flex: 'none' }}>
                                <button
                                  type="button"
                                  onClick={() => setPreviewIdx(primaryVideo.idx)}
                                  className="r-btn-quiet"
                                >
                                  <span className="lbl">Expand</span>
                                </button>
                                <a
                                  href={primaryVideo.f.downloadUrl}
                                  download={primaryVideo.f.name}
                                  className="r-btn-secondary"
                                  style={{ textDecoration: 'none' }}
                                >
                                  <Download size={14} strokeWidth={1.7} />
                                  <span className="lbl">Download</span>
                                </a>
                              </div>
                            </div>
                          </div>
                        )}

                        {primaryImages.length > 0 && (
                          <div
                            style={{
                              display: 'grid',
                              gridTemplateColumns: 'repeat(auto-fill, minmax(180px, 1fr))',
                              gap: 10,
                            }}
                          >
                            {primaryImages.map(({ f, idx }) => (
                              <button
                                key={f.relPath}
                                type="button"
                                onClick={() => setPreviewIdx(idx)}
                                style={{
                                  border: '1px solid var(--rule)',
                                  borderRadius: 14,
                                  overflow: 'hidden',
                                  background: '#0D0D10',
                                  textAlign: 'left',
                                  cursor: 'pointer',
                                  padding: 0,
                                }}
                              >
                                <div
                                  style={{
                                    height: 112,
                                    display: 'flex',
                                    alignItems: 'center',
                                    justifyContent: 'center',
                                    padding: 8,
                                    background: '#09090B',
                                  }}
                                >
                                  <img
                                    src={f.previewUrl}
                                    alt={f.name}
                                    loading="lazy"
                                    style={{
                                      maxWidth: '100%',
                                      maxHeight: '100%',
                                      objectFit: 'contain',
                                      borderRadius: 4,
                                    }}
                                  />
                                </div>
                                <div
                                  style={{
                                    padding: '8px 10px',
                                    borderTop: '1px solid var(--rule)',
                                    fontSize: 12,
                                    lineHeight: 1.25,
                                    color: 'var(--text)',
                                    whiteSpace: 'nowrap',
                                    overflow: 'hidden',
                                    textOverflow: 'ellipsis',
                                  }}
                                >
                                  {f.name}
                                </div>
                              </button>
                            ))}
                          </div>
                        )}

                        {listDeliverables.length > 0 && (
                          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                            <span className="r-mono">
                              {primaryVideo ? 'ALSO INCLUDED' : 'DELIVERABLES'}
                            </span>
                            <div
                              style={{
                                border: '1px solid var(--rule)',
                                borderRadius: 16,
                                overflow: 'hidden',
                              }}
                            >
                              {listDeliverables.map(({ f, idx }, rowIdx) => {
                                const folderHint = f.relPath.split('/').slice(-2, -1)[0] || '';
                                const subParts = [
                                  f.kind === 'video'
                                    ? 'Video'
                                    : f.kind === 'markdown'
                                      ? 'Document'
                                      : f.kind === 'image' || f.kind === 'svg'
                                        ? 'Image'
                                        : f.kind === 'html'
                                          ? 'Preview'
                                          : 'File',
                                  formatSize(f.size),
                                  folderHint && !/^output$/i.test(folderHint) ? folderHint : '',
                                ].filter(Boolean);
                                return (
                                  <div
                                    key={f.relPath}
                                    style={{
                                      display: 'flex',
                                      alignItems: 'center',
                                      justifyContent: 'space-between',
                                      gap: 12,
                                      padding: '10px 14px',
                                      borderTop: rowIdx > 0 ? '1px solid var(--rule)' : 'none',
                                    }}
                                  >
                                    <button
                                      type="button"
                                      onClick={() => setPreviewIdx(idx)}
                                      style={{
                                        display: 'flex',
                                        alignItems: 'center',
                                        gap: 10,
                                        minWidth: 0,
                                        flex: 1,
                                        background: 'transparent',
                                        border: 'none',
                                        padding: 0,
                                        textAlign: 'left',
                                        cursor: 'pointer',
                                        color: 'var(--text)',
                                      }}
                                    >
                                      <span style={{ color: 'var(--muted)', flex: 'none', display: 'inline-flex' }}>
                                        <DeliverableIcon kind={f.kind} size={15} />
                                      </span>
                                      <span style={{ minWidth: 0 }}>
                                        <span
                                          style={{
                                            display: 'block',
                                            fontSize: 14,
                                            lineHeight: 1.25,
                                            overflow: 'hidden',
                                            textOverflow: 'ellipsis',
                                            whiteSpace: 'nowrap',
                                          }}
                                        >
                                          {f.name}
                                        </span>
                                        <span
                                          style={{
                                            display: 'block',
                                            fontSize: 12,
                                            lineHeight: 1.25,
                                            color: 'var(--muted)',
                                            marginTop: 3,
                                          }}
                                        >
                                          {subParts.join(' · ')}
                                        </span>
                                      </span>
                                    </button>
                                    <div style={{ display: 'flex', alignItems: 'center', gap: 6, flex: 'none' }}>
                                      <button
                                        type="button"
                                        onClick={() => setPreviewIdx(idx)}
                                        className="r-btn-quiet"
                                      >
                                        <span className="lbl">View</span>
                                      </button>
                                      <a
                                        href={f.downloadUrl}
                                        download={f.name}
                                        className="r-btn-quiet"
                                        style={{ textDecoration: 'none' }}
                                      >
                                        <Download size={13} strokeWidth={1.7} />
                                        <span className="lbl">Download</span>
                                      </a>
                                    </div>
                                  </div>
                                );
                              })}
                            </div>
                          </div>
                        )}

                        <div style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 10 }}>
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => void submitAnswer(selectedWaiting, dismissOptionId)}
                            className={`r-btn-primary-lg${busy ? ' r-btn-working' : ''}`}
                          >
                            {busy && <RelayMark size={14} flip />}
                            <span className="lbl">{busy ? 'Saving…' : 'Done'}</span>
                          </button>

                          {selectedWaiting.project_id && (
                            <button
                              type="button"
                              onClick={() => {
                                void api
                                  .openProjectFolder(selectedWaiting.project_id!)
                                  .then(() => onNotify('Opened project folder in Finder'))
                                  .catch((e) =>
                                    onNotify(e instanceof Error ? e.message : 'Could not open folder')
                                  );
                              }}
                              className="r-btn-secondary-lg"
                            >
                              <FolderOpen size={14} strokeWidth={1.7} />
                              <span className="lbl">Open in Finder</span>
                            </button>
                          )}

                          {dropboxUrl && (
                            <a
                              href={dropboxUrl}
                              target="_blank"
                              rel="noopener noreferrer"
                              className="r-btn-secondary-lg"
                              style={{ textDecoration: 'none' }}
                            >
                              <ExternalLink size={14} strokeWidth={1.7} />
                              <span className="lbl">Open in Dropbox</span>
                            </a>
                          )}

                          {publicLinks.slice(0, 3).map((l) => (
                            <a
                              key={l.url}
                              href={l.url}
                              target="_blank"
                              rel="noopener noreferrer"
                              className="r-btn-secondary-lg"
                              style={{ textDecoration: 'none' }}
                            >
                              <ExternalLink size={14} strokeWidth={1.7} />
                              <span className="lbl">{l.label}</span>
                            </a>
                          ))}

                          {haceLinks.map((l) => (
                            <React.Fragment key={l.url}>
                              <a
                                href={l.url}
                                target="_blank"
                                rel="noopener noreferrer"
                                className="r-btn-secondary-lg"
                                style={{ textDecoration: 'none' }}
                              >
                                <ExternalLink size={14} strokeWidth={1.7} />
                                <span className="lbl">Open in Hace</span>
                              </a>
                              <button
                                type="button"
                                onClick={() => {
                                  void navigator.clipboard?.writeText(l.url).then(() => {
                                    onNotify('Hace review link copied');
                                  });
                                }}
                                className="r-btn-quiet"
                              >
                                <Copy size={13} strokeWidth={1.7} />
                                <span className="lbl">Copy link</span>
                              </button>
                            </React.Fragment>
                          ))}
                        </div>

                        {(itemFiles.length > deliverableFiles.length || technicalText) && (
                          <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                            <div style={{ display: 'flex', alignItems: 'center', gap: 16, flexWrap: 'wrap' }}>
                              {itemFiles.length > deliverableFiles.length && (
                                <button
                                  type="button"
                                  onClick={() => setShowAllDeliveryFiles((v) => !v)}
                                  className="r-btn-quiet"
                                  style={{ padding: '4px 0', fontSize: 13 }}
                                >
                                  {showAllDeliveryFiles
                                    ? 'Hide project files'
                                    : `Show all ${itemFiles.length} project files`}
                                </button>
                              )}
                              {technicalText && (
                                <button
                                  type="button"
                                  onClick={() => setShowFullReport((v) => !v)}
                                  className="r-btn-quiet"
                                  style={{ padding: '4px 0', fontSize: 13 }}
                                >
                                  {showFullReport ? 'Hide technical details' : 'View technical details'}
                                </button>
                              )}
                            </div>

                            {showAllDeliveryFiles && (
                              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
                                {itemFiles.map((f, idx) => (
                                  <button
                                    key={f.relPath}
                                    type="button"
                                    onClick={() => setPreviewIdx(idx)}
                                    className="r-chip hover:border-white/30 transition-colors"
                                    style={{ cursor: 'pointer', background: 'transparent' }}
                                    title={`Preview Clients/${f.relPath}`}
                                  >
                                    <DeliverableIcon kind={f.kind} size={14} />
                                    <span>{f.name}</span>
                                  </button>
                                ))}
                              </div>
                            )}

                            {showFullReport && technicalText && (
                              <div
                                style={{
                                  border: '1px solid var(--rule)',
                                  borderRadius: 16,
                                  padding: '14px 16px',
                                  maxHeight: 300,
                                  overflowY: 'auto',
                                  fontSize: 13,
                                  lineHeight: 1.5,
                                  color: 'var(--muted)',
                                  whiteSpace: 'pre-wrap',
                                }}
                              >
                                {technicalText}
                              </div>
                            )}
                          </div>
                        )}
                      </div>
                    );
                  })()
                ) : (
                  /* NeedsYou.png choice card layout */
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 18 }}>
                    <h2 style={{ margin: 0, fontSize: 22, fontWeight: 500, letterSpacing: '-0.01em' }}>
                      {selectedWaiting.title}
                    </h2>
                    {(() => {
                      const meta = selectedWaiting.meta as {
                        delivery_summary?: boolean;
                        dropbox_url?: string | null;
                        live_links?: Array<{ label: string; url: string }>;
                        hace_links?: Array<{ email: string; url: string }>;
                        hace_round?: number;
                      } | null;
                      const rawLinks = meta?.hace_links;
                      const haceLinks = Array.isArray(rawLinks)
                        ? rawLinks.filter((l) => l && typeof l.url === 'string' && l.url.startsWith('http'))
                        : [];
                      const liveLinks = Array.isArray(meta?.live_links)
                        ? meta!.live_links.filter((l) => l && typeof l.url === 'string' && l.url.startsWith('http'))
                        : [];
                      const dropboxUrl =
                        typeof meta?.dropbox_url === 'string' && meta.dropbox_url.startsWith('http')
                          ? meta.dropbox_url
                          : null;
                      const isDelivery = Boolean(meta?.delivery_summary);
                      const cleanedBody = isDelivery
                        ? selectedWaiting.body
                            .split('\n')
                            .filter((line) => !/r2\.cloudflarestorage\.com|X-Amz-Signature=/i.test(line))
                            .join('\n')
                            .replace(/\nLinks:\n(?=\n|$)/g, '\n')
                            .replace(/\n{3,}/g, '\n\n')
                            .trim()
                        : selectedWaiting.body;
                      const displayBody =
                        haceLinks.length > 0 && !isDelivery
                          ? cleanedBody
                              .replace(/\n*Review interactive preview in Hace:[\s\S]*$/i, '')
                              .replace(/\n*Review links \(private[^\n]*\):[\s\S]*?(?=\n\nOnce a reviewer|$)/i, '')
                              .trim()
                          : cleanedBody;
                      return (
                        <>
                          <p
                            style={{
                              margin: 0,
                              fontSize: 15,
                              lineHeight: 1.55,
                              color: 'var(--muted)',
                              whiteSpace: 'pre-line',
                              overflowWrap: 'anywhere',
                            }}
                          >
                            {renderBodyWithLinks(displayBody)}
                          </p>
                          {(haceLinks.length > 0 || dropboxUrl || liveLinks.length > 0 || (isDelivery && selectedWaiting.project_id)) && (
                            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 10 }}>
                              {isDelivery && selectedWaiting.project_id && (
                                <button
                                  type="button"
                                  onClick={() => {
                                    void api
                                      .openProjectFolder(selectedWaiting.project_id!)
                                      .then(() => onNotify('Opened project folder in Finder'))
                                      .catch((e) =>
                                        onNotify(e instanceof Error ? e.message : 'Could not open folder')
                                      );
                                  }}
                                  className="r-btn-secondary"
                                >
                                  <FolderOpen size={14} strokeWidth={1.7} />
                                  <span className="lbl">Open in Finder</span>
                                </button>
                              )}
                              {dropboxUrl && (
                                <a
                                  href={dropboxUrl}
                                  target="_blank"
                                  rel="noopener noreferrer"
                                  className="r-btn-secondary"
                                  style={{ textDecoration: 'none' }}
                                >
                                  <ExternalLink size={14} strokeWidth={1.7} />
                                  <span className="lbl">Open in Dropbox</span>
                                </a>
                              )}
                              {liveLinks.slice(0, 6).map((l) => (
                                <a
                                  key={l.url}
                                  href={l.url}
                                  target="_blank"
                                  rel="noopener noreferrer"
                                  className="r-btn-secondary"
                                  style={{ textDecoration: 'none' }}
                                >
                                  <ExternalLink size={14} strokeWidth={1.7} />
                                  <span className="lbl">{l.label}</span>
                                </a>
                              ))}
                              {haceLinks.map((l) => (
                                <React.Fragment key={l.url}>
                                  <a
                                    href={l.url}
                                    target="_blank"
                                    rel="noopener noreferrer"
                                    className="r-btn-secondary"
                                    style={{ textDecoration: 'none' }}
                                  >
                                    <ExternalLink size={14} strokeWidth={1.7} />
                                    <span className="lbl">
                                      Open in Hace{haceLinks.length > 1 ? ` (${l.email})` : ''}
                                    </span>
                                  </a>
                                  <button
                                    type="button"
                                    onClick={() => {
                                      void navigator.clipboard?.writeText(l.url).then(() => {
                                        onNotify('Hace review link copied');
                                      });
                                    }}
                                    className="r-btn-quiet"
                                  >
                                    <Copy size={13} strokeWidth={1.7} />
                                    <span className="lbl">Copy link</span>
                                  </button>
                                </React.Fragment>
                              ))}
                            </div>
                          )}
                        </>
                      );
                    })()}

                    {(() => {
                      const linkedStage =
                        selectedWaiting.project_id && selectedWaiting.stage_id
                          ? projectMap
                              .get(selectedWaiting.project_id)
                              ?.stages.find((s) => s.id === selectedWaiting.stage_id)
                          : null;
                      const rawBody =
                        typeof (selectedWaiting.meta as { raw_body?: unknown } | null)?.raw_body ===
                        'string'
                          ? String((selectedWaiting.meta as { raw_body?: string }).raw_body).trim()
                          : '';
                      const stageReport = linkedStage?.output_summary?.trim() || '';
                      const fullReport =
                        rawBody && stageReport && rawBody !== stageReport
                          ? `${rawBody}\n\n---\n\n${stageReport}`
                          : rawBody || stageReport;
                      const hasExtraDetails =
                        Boolean(fullReport) &&
                        fullReport !== selectedWaiting.body.trim() &&
                        (Boolean(rawBody) ||
                          fullReport.length > selectedWaiting.body.trim().length + 40);
                      if (!hasExtraDetails) return null;
                      return (
                        <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                          <div>
                            <button
                              type="button"
                              onClick={() => setShowFullReport((v) => !v)}
                              className="r-btn-quiet"
                              style={{ padding: '4px 0', fontSize: 13 }}
                            >
                              {showFullReport ? 'Hide full technical details' : 'View full technical details'}
                            </button>
                          </div>
                          {showFullReport && (
                            <div
                              style={{
                                border: '1px solid var(--rule)',
                                borderRadius: 16,
                                padding: '14px 16px',
                                maxHeight: 340,
                                overflowY: 'auto',
                                fontSize: 13,
                                lineHeight: 1.5,
                                color: 'var(--muted)',
                                whiteSpace: 'pre-wrap',
                              }}
                            >
                              {fullReport}
                            </div>
                          )}
                        </div>
                      );
                    })()}

                    {itemFiles.length > 0 && (
                      <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                        <span className="r-mono">FILES TO REVIEW</span>
                        {itemFiles.some((f) => f.kind === 'image' || f.kind === 'svg') && (
                          <div
                            style={{
                              display: 'grid',
                              gridTemplateColumns: 'repeat(auto-fill, minmax(160px, 1fr))',
                              gap: 8,
                            }}
                          >
                            {itemFiles
                              .map((f, idx) => ({ f, idx }))
                              .filter(({ f }) => f.kind === 'image' || f.kind === 'svg')
                              .slice(0, 6)
                              .map(({ f, idx }) => (
                                <button
                                  key={f.relPath}
                                  type="button"
                                  onClick={() => setPreviewIdx(idx)}
                                  style={{
                                    border: '1.5px solid var(--rule)',
                                    borderRadius: 12,
                                    overflow: 'hidden',
                                    background: '#0D0D10',
                                    textAlign: 'left',
                                    cursor: 'pointer',
                                    padding: 0,
                                  }}
                                  className="hover:border-white/30 transition-colors"
                                >
                                  <div
                                    style={{
                                      height: 86,
                                      display: 'flex',
                                      alignItems: 'center',
                                      justifyContent: 'center',
                                      padding: 6,
                                      background: '#09090B',
                                    }}
                                  >
                                    <img
                                      src={f.previewUrl}
                                      alt={f.name}
                                      loading="lazy"
                                      style={{
                                        maxWidth: '100%',
                                        maxHeight: '100%',
                                        objectFit: 'contain',
                                        borderRadius: 4,
                                      }}
                                    />
                                  </div>
                                  <div
                                    style={{
                                      padding: '6px 8px',
                                      borderTop: '1px solid var(--rule)',
                                      fontSize: 11,
                                      color: 'var(--text)',
                                      whiteSpace: 'nowrap',
                                      overflow: 'hidden',
                                      textOverflow: 'ellipsis',
                                    }}
                                  >
                                    {f.name}
                                  </div>
                                </button>
                              ))}
                          </div>
                        )}
                        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
                          {itemFiles.map((f, idx) => (
                            <button
                              key={f.relPath}
                              type="button"
                              onClick={() => setPreviewIdx(idx)}
                              className="r-chip hover:border-white/30 transition-colors"
                              style={{ cursor: 'pointer', background: 'transparent' }}
                              title={`Preview Clients/${f.relPath}`}
                            >
                              <DeliverableIcon kind={f.kind} size={14} />
                              <span>{f.name}</span>
                            </button>
                          ))}
                        </div>
                      </div>
                    )}

                    <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                      {selectedWaiting.options.map((opt, optIdx) => {
                        const checked = chosenOpt === opt.id;
                        const optVal = optionTexts[opt.id] || '';
                        return (
                          <div
                            key={`${selectedWaiting.id}:${opt.id}:${optIdx}`}
                            role="button"
                            tabIndex={0}
                            onClick={() => setChosenOpt(opt.id)}
                            onKeyDown={(e) => {
                              if ((e.key === 'Enter' || e.key === ' ') && e.target === e.currentTarget) {
                                e.preventDefault();
                                setChosenOpt(opt.id);
                              }
                            }}
                            className="r-choice text-left"
                            data-checked={checked}
                            style={{ borderRadius: 24, padding: '16px 20px' }}
                          >
                            <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
                              <span
                                style={{
                                  width: 16,
                                  height: 16,
                                  borderRadius: '50%',
                                  border: checked
                                    ? '1.5px solid var(--text)'
                                    : '1.5px solid var(--field)',
                                  display: 'inline-flex',
                                  alignItems: 'center',
                                  justifyContent: 'center',
                                  flex: 'none',
                                }}
                              >
                                {checked && (
                                  <span
                                    style={{
                                      width: 7,
                                      height: 7,
                                      borderRadius: '50%',
                                      background: 'var(--text)',
                                    }}
                                  />
                                )}
                              </span>
                              <span style={{ fontSize: 15, fontWeight: 400 }}>{opt.label}</span>
                              {opt.style === 'primary' && (
                                <span
                                  className="r-mono"
                                  style={{
                                    color: 'var(--blue)',
                                    border: '1px solid var(--rule)',
                                    borderRadius: 11,
                                    padding: '2px 8px',
                                  }}
                                >
                                  RECOMMENDED
                                </span>
                              )}
                            </div>

                            {checked && opt.input && (
                              <div
                                style={{ marginTop: 12, paddingLeft: 28 }}
                                onClick={(e) => e.stopPropagation()}
                              >
                                <div
                                  style={{
                                    fontSize: 12,
                                    color: 'var(--muted)',
                                    marginBottom: 6,
                                  }}
                                >
                                  {opt.input.label}
                                  {opt.input.required ? '' : ' (optional)'}
                                </div>
                                {opt.input.type === 'level' &&
                                opt.input.choices &&
                                opt.input.choices.length > 0 ? (
                                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
                                    {opt.input.choices.map((choice) => {
                                      const picked = optVal === choice;
                                      return (
                                        <button
                                          key={choice}
                                          type="button"
                                          onClick={() =>
                                            setOptionTexts((prev) => ({ ...prev, [opt.id]: choice }))
                                          }
                                          className="r-chip"
                                          style={{
                                            cursor: 'pointer',
                                            background: picked ? 'var(--text)' : 'transparent',
                                            color: picked ? 'var(--bg)' : 'var(--text)',
                                            borderColor: picked ? 'var(--text)' : 'var(--field)',
                                          }}
                                        >
                                          {choice}
                                        </button>
                                      );
                                    })}
                                  </div>
                                ) : opt.input.type === 'value' ? (
                                  <input
                                    type="text"
                                    value={optVal}
                                    onChange={(e) =>
                                      setOptionTexts((prev) => ({
                                        ...prev,
                                        [opt.id]: e.target.value,
                                      }))
                                    }
                                    placeholder={opt.input.label || 'Enter value…'}
                                    className="r-field"
                                    autoFocus
                                  />
                                ) : (
                                  <textarea
                                    rows={3}
                                    value={optVal}
                                    onChange={(e) =>
                                      setOptionTexts((prev) => ({
                                        ...prev,
                                        [opt.id]: e.target.value,
                                      }))
                                    }
                                    placeholder={opt.input.label || 'Write your changes or answer…'}
                                    className="r-textarea"
                                    autoFocus
                                  />
                                )}
                              </div>
                            )}
                          </div>
                        );
                      })}

                      {/* "Something else" choice card (hidden on simple delivery acknowledgment cards) */}
                      {!(selectedWaiting.meta as { delivery_summary?: boolean } | null)?.delivery_summary && (
                        <div
                          className="r-choice"
                          data-checked={chosenOpt === '__other__'}
                          style={{ borderRadius: 24, padding: '16px 20px' }}
                          onClick={() => setChosenOpt('__other__')}
                        >
                        <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
                          <span
                            style={{
                              width: 16,
                              height: 16,
                              borderRadius: '50%',
                              border:
                                chosenOpt === '__other__'
                                  ? '1.5px solid var(--text)'
                                  : '1.5px solid var(--field)',
                              display: 'inline-flex',
                              alignItems: 'center',
                              justifyContent: 'center',
                              flex: 'none',
                            }}
                          >
                            {chosenOpt === '__other__' && (
                              <span
                                style={{
                                  width: 7,
                                  height: 7,
                                  borderRadius: '50%',
                                  background: 'var(--text)',
                                }}
                              />
                            )}
                          </span>
                          <span style={{ fontSize: 15 }}>Something else</span>
                        </div>
                        {chosenOpt === '__other__' && (
                          <div
                            style={{ marginTop: 12, paddingLeft: 28 }}
                            onClick={(e) => e.stopPropagation()}
                          >
                            <textarea
                              rows={3}
                              value={otherText}
                              onChange={(e) => setOtherText(e.target.value)}
                              placeholder="Write your note or direction…"
                              className="r-textarea"
                              autoFocus
                            />
                          </div>
                        )}
                        </div>
                      )}
                    </div>

                    {(() => {
                      const selectedOpt =
                        selectedWaiting.options.find((o) => o.id === chosenOpt) || null;
                      const activeText =
                        chosenOpt === '__other__'
                          ? otherText
                          : selectedOpt?.input
                            ? optionTexts[selectedOpt.id] || ''
                            : '';
                      const missingRequiredText =
                        chosenOpt === '__other__'
                          ? !otherText.trim()
                          : Boolean(selectedOpt?.input?.required && !activeText.trim());
                      const linkedProj = selectedWaiting.project_id
                        ? projectMap.get(selectedWaiting.project_id)
                        : null;
                      return (
                        <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
                          {activeText.trim().length > 0 && (
                            <div
                              style={{
                                border: '1px solid var(--rule)',
                                borderRadius: 14,
                                padding: '10px 14px',
                                display: 'flex',
                                flexDirection: 'column',
                                gap: 8,
                              }}
                            >
                              <label
                                style={{
                                  display: 'flex',
                                  alignItems: 'center',
                                  gap: 8,
                                  fontSize: 13,
                                  color: 'var(--muted)',
                                  cursor: 'pointer',
                                }}
                              >
                                <input
                                  type="checkbox"
                                  checked={saveAsRule}
                                  onChange={(e) => setSaveAsRule(e.target.checked)}
                                />
                                <span>Also save this direction as a standing rule</span>
                              </label>
                              {saveAsRule && (
                                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, paddingLeft: 22 }}>
                                  <select
                                    value={ruleScope}
                                    onChange={(e) =>
                                      setRuleScope(e.target.value === 'client' ? 'client' : 'studio')
                                    }
                                    style={{
                                      padding: '5px 8px',
                                      borderRadius: 8,
                                      border: '1px solid var(--rule)',
                                      background: 'var(--bg)',
                                      color: 'var(--text)',
                                      fontSize: 12,
                                    }}
                                  >
                                    <option value="studio">Studio-wide (all projects)</option>
                                    {linkedProj?.client && (
                                      <option value="client">Client: {linkedProj.client}</option>
                                    )}
                                  </select>
                                  <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12, color: 'var(--muted)' }}>
                                    <span>Review by:</span>
                                    <input
                                      type="date"
                                      value={ruleReviewBy}
                                      onChange={(e) => setRuleReviewBy(e.target.value)}
                                      style={{
                                        padding: '4px 8px',
                                        borderRadius: 8,
                                        border: '1px solid var(--rule)',
                                        background: 'var(--bg)',
                                        color: 'var(--text)',
                                        fontSize: 12,
                                      }}
                                    />
                                  </label>
                                </div>
                              )}
                            </div>
                          )}
                          <div>
                            <button
                              type="button"
                              disabled={busy || !chosenOpt || missingRequiredText}
                              onClick={() => {
                                const targetOpt =
                                  chosenOpt === '__other__'
                                    ? selectedWaiting.kind === 'agent_ask'
                                      ? 'other'
                                      : selectedWaiting.options.find((o) => o.id === 'revise')?.id ||
                                        selectedWaiting.options.find((o) => o.id === 'retry')?.id ||
                                        'other'
                                    : chosenOpt;
                                void submitAnswer(selectedWaiting, targetOpt, activeText);
                              }}
                              className={`r-btn-primary-lg${busy ? ' r-btn-working' : ''}`}
                            >
                              {busy && <RelayMark size={14} flip />}
                              <span className="lbl">{busy ? 'Sending…' : 'Send answer'}</span>
                            </button>
                          </div>
                        </div>
                      );
                    })()}
                  </div>
                )}
              </section>
            )}
          </div>
        )
      )}

      {/* UPDATES TAB (NeedsYou-Updates.png) */}
      {tab === 'updates' && (
        <div className="flex-1 overflow-y-auto" style={{ padding: 24 }}>
          {updates.length === 0 ? (
            <p style={{ fontSize: 14, color: 'var(--muted)' }}>
              No updates yet. Finished stages and completed projects appear here.
            </p>
          ) : (
            <div
              style={{
                maxWidth: 820,
                border: '1.5px solid var(--rule)',
                borderRadius: 20,
                overflow: 'hidden',
              }}
            >
              {updates.map((u, idx) => {
                const isDoneTop = idx === 0 && u.title.toLowerCase().includes('completed');
                return (
                  <button
                    key={u.id}
                    type="button"
                    onClick={() => u.project_id && onOpenProject(u.project_id)}
                    className={`m-row text-left w-full ${isDoneTop ? 'm-sweep' : ''}`}
                    style={{
                      display: 'grid',
                      gridTemplateColumns: '72px minmax(0,1fr) 20px',
                      gap: 14,
                      alignItems: 'center',
                      padding: '14px 18px',
                      borderBottom: idx === updates.length - 1 ? 'none' : '1px solid var(--rule)',
                      lineHeight: 1.3,
                    }}
                  >
                    <span className="r-date">{formatShortDate(u.created_at)}</span>
                    <div style={{ minWidth: 0 }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 14, fontWeight: 500 }}>
                        {isDoneTop && (
                          <svg
                            className="m-check"
                            width="16"
                            height="16"
                            viewBox="0 0 24 24"
                            fill="none"
                            stroke="var(--green)"
                            strokeWidth="2"
                            strokeLinecap="round"
                            strokeLinejoin="round"
                          >
                            <path d="M5 12.5l4.5 4.5L19 7.5" />
                          </svg>
                        )}
                        <span>{stripMarkdown(u.title)}</span>
                      </div>
                      <div
                        className="r-clamp-2"
                        style={{ fontSize: 13, color: 'var(--muted)', marginTop: 3 }}
                      >
                        {stripMarkdown(u.body)}
                      </div>
                    </div>
                    <ChevronRight size={16} style={{ color: 'var(--quiet)' }} />
                  </button>
                );
              })}
            </div>
          )}
        </div>
      )}

      {/* ANSWERED TAB */}
      {tab === 'answered' && (
        <div className="flex-1 overflow-y-auto" style={{ padding: 24 }}>
          {answered.length === 0 ? (
            <p style={{ fontSize: 14, color: 'var(--muted)' }}>No answered items yet.</p>
          ) : (
            <div
              style={{
                maxWidth: 820,
                border: '1.5px solid var(--rule)',
                borderRadius: 20,
                overflow: 'hidden',
              }}
            >
              {answered.map((a, idx) => (
                <div
                  key={a.id}
                  style={{
                    display: 'grid',
                    gridTemplateColumns: '72px minmax(0,1fr) 120px',
                    gap: 14,
                    alignItems: 'center',
                    padding: '13px 18px',
                    borderBottom: idx === answered.length - 1 ? 'none' : '1px solid var(--rule)',
                    lineHeight: 1.3,
                  }}
                >
                  <span className="r-date">{formatShortDate(a.answered_at || a.updated_at)}</span>
                  <div style={{ minWidth: 0 }}>
                    <div style={{ fontSize: 14 }}>{a.title}</div>
                    {a.answered_text && (
                      <div style={{ fontSize: 12, color: 'var(--muted)', marginTop: 2 }}>
                        “{a.answered_text}”
                      </div>
                    )}
                  </div>
                  <span className="r-mono" style={{ textAlign: 'right' }}>
                    {a.answered_option_id === 'other' || a.answered_option_id === 'own'
                      ? 'Custom'
                      : a.options.find((o) => o.id === a.answered_option_id)?.label ||
                        a.answered_option_id ||
                        a.state}
                  </span>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {previewIdx !== null && itemFiles.length > 0 && (
        <FilePreviewModal
          files={itemFiles}
          initialIndex={previewIdx}
          onClose={() => setPreviewIdx(null)}
        />
      )}
    </div>
  );
}
