import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Check, FileText, Link2, Paperclip, X } from 'lucide-react';
import { api } from '../lib/api';
import { CREATIVE_MODEL_PRESETS } from './AgentDialogs';
import { RelayMark } from './RelayPrimitives';
import type { AgentRecord, ProjectAttachment, ProjectTemplate, ProjectWithStages } from '@shared/types';

interface Props {
  open: boolean;
  agents: AgentRecord[];
  templates?: ProjectTemplate[];
  defaultReviewerEmail?: string;
  onClose: () => void;
  onCreated: (project: ProjectWithStages) => void;
}

export function NewProjectDrawer({
  open,
  agents,
  templates = [],
  defaultReviewerEmail = 'luke@joinamply.com',
  onClose,
  onCreated,
}: Props) {
  const firstAvailableAgent = useMemo(
    () => agents.find((a) => a.status !== 'offline' || a.run_on_hub)?.id || '',
    [agents]
  );

  const [title, setTitle] = useState('');
  const [client, setClient] = useState('');
  const [reviewerEmail, setReviewerEmail] = useState('');
  const [direction, setDirection] = useState('');
  const [executionMode, setExecutionMode] = useState<'team' | 'single'>('team');
  const [singleAgent, setSingleAgent] = useState<string>(firstAvailableAgent);
  const [riskTier, setRiskTier] = useState<0 | 1 | 2>(1);
  const [creativeModel, setCreativeModel] = useState<string>('');
  const [attachments, setAttachments] = useState<ProjectAttachment[]>([]);
  const [links, setLinks] = useState<Array<{ label: string; url: string }>>([]);
  const [showAttachPicker, setShowAttachPicker] = useState(false);
  const [linkUrl, setLinkUrl] = useState('');
  const [linkLabel, setLinkLabel] = useState('');
  const linkUrlInputRef = useRef<HTMLInputElement | null>(null);
  const [uploading, setUploading] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [elapsedSec, setElapsedSec] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [knownClients, setKnownClients] = useState<string[]>([]);

  useEffect(() => {
    if (!submitting) {
      setElapsedSec(0);
      return;
    }
    const started = Date.now();
    const t = setInterval(() => {
      setElapsedSec(Math.floor((Date.now() - started) / 1000));
    }, 500);
    return () => clearInterval(t);
  }, [submitting]);

  useEffect(() => {
    if (!open) return;
    // Item #3: always default single-agent picker to first online agent (never an offline agent)
    const cur = agents.find((a) => a.id === singleAgent);
    if (!cur || (cur.status === 'offline' && !cur.run_on_hub)) {
      setSingleAgent(firstAvailableAgent);
    }
    void api.listClientNames().then((r) => setKnownClients(r.clients || [])).catch(() => {});
  }, [open, agents, firstAvailableAgent]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  if (!open) return null;

  const handleFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const selectedFiles = Array.from(e.target.files || []);
    if (selectedFiles.length === 0) return;
    setUploading(true);
    setError(null);
    try {
      const results = await Promise.allSettled(selectedFiles.map((file) => api.uploadFile(file)));
      const uploaded: ProjectAttachment[] = [];
      const failedNames: string[] = [];
      results.forEach((res, idx) => {
        if (res.status === 'fulfilled') {
          uploaded.push(res.value);
        } else {
          const msg = (res.reason as Error)?.message || 'Upload failed';
          failedNames.push(`${selectedFiles[idx]?.name || 'file'} (${msg})`);
        }
      });
      if (uploaded.length > 0) {
        setAttachments((prev) => [...prev, ...uploaded]);
      }
      if (failedNames.length > 0) {
        setError(`Could not upload: ${failedNames.join('; ')}`);
      }
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setUploading(false);
      e.target.value = '';
    }
  };

  const addLinkItem = () => {
    if (!linkUrl.trim()) return;
    const raw = linkUrl.trim();
    const url = /^https?:\/\//i.test(raw) ? raw : `https://${raw}`;
    const label =
      linkLabel.trim() ||
      raw.replace(/^https?:\/\//i, '').split('/')[0] ||
      'Reference link';
    setLinks((prev) => [...prev, { label, url }]);
    setLinkUrl('');
    setLinkLabel('');
    linkUrlInputRef.current?.focus();
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!title.trim()) {
      setError('Enter a project name.');
      return;
    }
    if (executionMode === 'single' && !singleAgent) {
      setError('Connect an agent Mac or turn on "Run on this Mac" before picking one agent.');
      return;
    }
    // Include any link still typed in the box so nothing gets dropped
    const allLinks = [...links];
    if (linkUrl.trim()) {
      const raw = linkUrl.trim();
      const url = /^https?:\/\//i.test(raw) ? raw : `https://${raw}`;
      const label =
        linkLabel.trim() ||
        raw.replace(/^https?:\/\//i, '').split('/')[0] ||
        'Reference link';
      allLinks.push({ label, url });
    }
    setSubmitting(true);
    setError(null);
    try {
      const { project } = await api.createProject({
        title: title.trim(),
        client: client.trim(),
        reviewer_email: reviewerEmail.trim(),
        direction: direction.trim(),
        links: allLinks.map((l) => l.url),
        attachments,
        execution_mode: executionMode,
        single_agent_id: executionMode === 'single' ? singleAgent : null,
        assignees: executionMode === 'single' ? [singleAgent] : agents.map((a) => a.id),
        risk_tier: riskTier,
        ...(creativeModel ? { team_overrides: creativeModel } : {}),
      });
      setTitle('');
      setClient('');
      setReviewerEmail('');
      setDirection('');
      setExecutionMode('team');
      setSingleAgent(firstAvailableAgent);
      setRiskTier(1);
      setCreativeModel('');
      setAttachments([]);
      setLinks([]);
      setLinkUrl('');
      setLinkLabel('');
      setShowAttachPicker(false);
      onCreated(project);
      onClose();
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
        aria-label="New project"
        className="m-pop w-full"
        style={{
          maxWidth: 620,
          background: 'var(--raised)',
          border: '1.5px solid var(--rule)',
          borderRadius: 28,
          display: 'flex',
          flexDirection: 'column',
          maxHeight: '92vh',
          overflow: 'hidden',
          boxShadow: 'var(--shadow-elevated)',
        }}
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header with divider (Item #18) */}
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            padding: '20px 24px 16px',
            borderBottom: '1px solid var(--rule)',
          }}
        >
          <h2 style={{ margin: 0, fontSize: 18, fontWeight: 500, color: 'var(--text)' }}>
            New project
          </h2>
          <button type="button" className="m-icon" aria-label="Close" onClick={onClose}>
            <X size={18} strokeWidth={1.6} />
          </button>
        </div>

        <form
          id="new-project-form"
          onSubmit={handleSubmit}
          className="flex-1 overflow-y-auto"
          style={{ padding: '18px 24px', display: 'flex', flexDirection: 'column', gap: 16 }}
        >
          {error && <div style={{ fontSize: 13, color: 'var(--red)' }}>{error}</div>}

          {templates.length > 0 && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              <span className="r-mono" style={{ fontSize: 11, color: 'var(--muted)' }}>
                OR LAUNCH FROM A SAVED TEMPLATE
              </span>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                {templates.map((tpl) => (
                  <button
                    key={tpl.id}
                    type="button"
                    disabled={submitting}
                    onClick={async () => {
                      setSubmitting(true);
                      setError(null);
                      try {
                        const res = await api.launchTemplate(tpl.id, {
                          title: title.trim() || tpl.name,
                          client: client.trim() || tpl.client || undefined,
                          direction: direction.trim() || undefined,
                          auto_start: false,
                        });
                        setTitle('');
                        setClient('');
                        setDirection('');
                        onCreated(res.project);
                        onClose();
                      } catch (err) {
                        setError((err as Error).message);
                      } finally {
                        setSubmitting(false);
                      }
                    }}
                    className="r-btn-secondary"
                    style={{ fontSize: 12, padding: '5px 10px' }}
                  >
                    {tpl.name} ({tpl.stages.length} stages)
                  </button>
                ))}
              </div>
            </div>
          )}

          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12 }}>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              <label style={{ fontSize: 13, color: 'var(--muted)' }}>Project</label>
              <input
                type="text"
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                placeholder="Project name"
                className="r-field"
                autoFocus
              />
            </div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              <label style={{ fontSize: 13, color: 'var(--muted)' }}>Client</label>
              <input
                type="text"
                list="relay-client-folders"
                value={client}
                onChange={(e) => setClient(e.target.value)}
                placeholder="Client or brand"
                className="r-field"
              />
              {knownClients.length > 0 && (
                <datalist id="relay-client-folders">
                  {knownClients.map((c) => (
                    <option key={c} value={c} />
                  ))}
                </datalist>
              )}
            </div>
          </div>

          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            <label style={{ fontSize: 13, color: 'var(--muted)' }}>
              Reviewer email (Hace)
            </label>
            <input
              type="text"
              value={reviewerEmail}
              onChange={(e) => setReviewerEmail(e.target.value)}
              placeholder={`Defaults to ${defaultReviewerEmail} if left blank`}
              className="r-field"
            />
          </div>

          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            <label style={{ fontSize: 13, color: 'var(--muted)' }}>What are we making?</label>
            <textarea
              rows={3}
              value={direction}
              onChange={(e) => setDirection(e.target.value)}
              placeholder="Goals, deliverables, and what done looks like"
              className="r-textarea"
            />
          </div>

          {/* Who runs it (Items #3, #18, #23) */}
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            <label style={{ fontSize: 13, color: 'var(--muted)' }}>Who runs it</label>
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
              <button
                type="button"
                className="r-choice text-left"
                data-checked={executionMode === 'team'}
                onClick={() => setExecutionMode('team')}
              >
                <div style={{ display: 'flex', alignItems: 'flex-start', gap: 10 }}>
                  <RadioDot checked={executionMode === 'team'} />
                  <div>
                    <div style={{ fontSize: 14, color: 'var(--text)', lineHeight: 1.3 }}>
                      Relay plans the stages
                    </div>
                    <div style={{ fontSize: 12, color: 'var(--muted)', marginTop: 4 }}>
                      Split across your agents
                    </div>
                  </div>
                </div>
              </button>

              <button
                type="button"
                className="r-choice text-left"
                data-checked={executionMode === 'single'}
                onClick={() => setExecutionMode('single')}
              >
                <div style={{ display: 'flex', alignItems: 'flex-start', gap: 10 }}>
                  <RadioDot checked={executionMode === 'single'} />
                  <div>
                    <div style={{ fontSize: 14, color: 'var(--text)', lineHeight: 1.3 }}>
                      One agent does it all
                    </div>
                    <div style={{ fontSize: 12, color: 'var(--muted)', marginTop: 4 }}>
                      Every stage, start to finish
                    </div>
                  </div>
                </div>
              </button>
            </div>

            {/* Revealed choice list under checked "One agent does it all" card (Items #3 & #18) */}
            {executionMode === 'single' && (
              <div
                style={{
                  border: '1.5px solid var(--rule)',
                  borderRadius: 16,
                  overflow: 'hidden',
                  marginTop: 2,
                }}
              >
                {agents.map((ag, idx) => {
                  const offline = ag.status === 'offline' && !ag.run_on_hub;
                  const chosen = singleAgent === ag.id && !offline;
                  return (
                    <button
                      key={ag.id}
                      type="button"
                      disabled={offline}
                      onClick={() => setSingleAgent(ag.id)}
                      className="m-row text-left w-full"
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        padding: '10px 14px',
                        borderBottom: idx === agents.length - 1 ? 'none' : '1px solid var(--rule)',
                        fontSize: 14,
                        background: chosen ? 'var(--active)' : 'transparent',
                        opacity: offline ? 0.45 : 1,
                        cursor: offline ? 'not-allowed' : 'pointer',
                      }}
                    >
                      <span>
                        {ag.name}{' '}
                        <span style={{ color: 'var(--muted)', fontSize: 13 }}>
                          · {offline ? 'Offline' : ag.title}
                        </span>
                      </span>
                      {chosen && <Check size={15} strokeWidth={1.8} />}
                    </button>
                  );
                })}
              </div>
            )}
          </div>

          {/* Risk (Item #23: top-aligned radio) */}
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            <label style={{ fontSize: 13, color: 'var(--muted)' }}>Risk</label>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, minmax(0,1fr))', gap: 10 }}>
              {(
                [
                  [0, 'Low', 'Small change'],
                  [1, 'Normal', 'Client work'],
                  [2, 'High', 'Spends money or goes public'],
                ] as const
              ).map(([tier, label, desc]) => (
                <button
                  key={tier}
                  type="button"
                  className="r-choice text-left"
                  data-checked={riskTier === tier}
                  onClick={() => setRiskTier(tier)}
                >
                  <div style={{ display: 'flex', alignItems: 'flex-start', gap: 8 }}>
                    <RadioDot checked={riskTier === tier} />
                    <div>
                      <div style={{ fontSize: 14, color: 'var(--text)', lineHeight: 1.3 }}>
                        {label}
                      </div>
                      <div style={{ fontSize: 12, color: 'var(--muted)', marginTop: 4, lineHeight: 1.3 }}>
                        {desc}
                      </div>
                    </div>
                  </div>
                </button>
              ))}
            </div>
          </div>

          {/* Creative model override for A/B testing or flagship taste runs */}
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            <label style={{ fontSize: 13, color: 'var(--muted)' }}>Creative model</label>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
              {CREATIVE_MODEL_PRESETS.map((preset) => {
                const active = creativeModel === preset.value;
                return (
                  <button
                    key={preset.value || 'auto'}
                    type="button"
                    onClick={() => setCreativeModel(preset.value)}
                    className="r-choice"
                    data-checked={active}
                    style={{
                      padding: '7px 12px',
                      borderRadius: 999,
                      fontSize: 13,
                      lineHeight: 1.2,
                    }}
                  >
                    <span className="lbl">{preset.label}</span>
                  </button>
                );
              })}
            </div>
          </div>

          {/* Single "Add files or links" control (Item #18) */}
          <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8 }}>
            {attachments.map((att) => (
              <span key={att.id} className="r-chip" title={att.url}>
                <FileText size={14} strokeWidth={1.6} />
                <span>{att.name}</span>
                <button
                  type="button"
                  aria-label={`Remove ${att.name}`}
                  onClick={() => setAttachments((p) => p.filter((x) => x.id !== att.id))}
                  style={{ color: 'var(--quiet)', display: 'inline-flex' }}
                >
                  <X size={13} />
                </button>
              </span>
            ))}
            {links.map((l, idx) => (
              <span key={idx} className="r-chip" title={l.url}>
                <Link2 size={14} strokeWidth={1.6} />
                <span>{l.label}</span>
                <button
                  type="button"
                  aria-label={`Remove ${l.label}`}
                  onClick={() => setLinks((p) => p.filter((_, i) => i !== idx))}
                  style={{ color: 'var(--quiet)', display: 'inline-flex' }}
                >
                  <X size={13} />
                </button>
              </span>
            ))}
            <button
              type="button"
              className="r-btn-quiet"
              onClick={() => setShowAttachPicker((v) => !v)}
            >
              <Paperclip size={14} strokeWidth={1.6} />
              <span>{uploading ? 'Uploading…' : 'Add files or links'}</span>
            </button>
          </div>

          {showAttachPicker && (
            <div
              style={{
                border: '1.5px solid var(--rule)',
                borderRadius: 14,
                padding: 12,
                display: 'flex',
                flexDirection: 'column',
                gap: 10,
              }}
            >
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 10,
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                  <label className="r-btn-secondary" style={{ cursor: 'pointer' }}>
                    <FileText size={14} strokeWidth={1.6} />
                    <span className="lbl">{uploading ? 'Uploading…' : 'Choose files'}</span>
                    <input
                      type="file"
                      multiple
                      className="hidden"
                      onChange={handleFile}
                      disabled={uploading}
                    />
                  </label>
                  <span style={{ fontSize: 12, color: 'var(--muted)' }}>
                    or add links below (press Return to add each)
                  </span>
                </div>
                <button
                  type="button"
                  onClick={() => setShowAttachPicker(false)}
                  className="r-btn-quiet"
                >
                  <span className="lbl">Done</span>
                </button>
              </div>
              <div style={{ display: 'flex', gap: 8 }}>
                <input
                  type="text"
                  value={linkLabel}
                  onChange={(e) => setLinkLabel(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && linkUrl.trim()) {
                      e.preventDefault();
                      addLinkItem();
                    }
                  }}
                  placeholder="Label (optional)"
                  className="r-field"
                  style={{ height: 34, fontSize: 13 }}
                />
                <input
                  ref={linkUrlInputRef}
                  type="text"
                  value={linkUrl}
                  onChange={(e) => setLinkUrl(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      addLinkItem();
                    }
                  }}
                  placeholder="https://"
                  className="r-field"
                  style={{ height: 34, fontSize: 13 }}
                />
                <button type="button" onClick={addLinkItem} className="r-btn-secondary">
                  <span className="lbl">Add</span>
                </button>
              </div>
            </div>
          )}
        </form>

        {/* Footer with divider (Item #18) */}
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 12,
            padding: '16px 24px 20px',
            borderTop: '1px solid var(--rule)',
          }}
        >
          <div style={{ fontSize: 12, color: 'var(--muted)', minWidth: 0 }}>
            {submitting
              ? elapsedSec >= 2
                ? `Relay is planning the brief and stages · ${elapsedSec} s`
                : 'Relay is planning the brief and stages…'
              : null}
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, flex: 'none' }}>
            <button
              type="button"
              onClick={onClose}
              disabled={submitting}
              className="r-btn-secondary"
              style={{ height: 36, borderRadius: 18, padding: '0 16px' }}
            >
              <span className="lbl">Cancel</span>
            </button>
            <button
              type="submit"
              form="new-project-form"
              disabled={submitting}
              className={`r-btn-primary${submitting ? ' r-btn-working' : ''}`}
              style={{ height: 36, borderRadius: 18, padding: '0 18px' }}
            >
              {submitting && <RelayMark size={13} flip />}
              <span className="lbl">{submitting ? 'Drafting brief…' : 'Draft the brief'}</span>
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

function RadioDot({ checked }: { checked: boolean }) {
  return (
    <span
      aria-hidden="true"
      style={{
        width: 14,
        height: 14,
        marginTop: 3,
        borderRadius: '50%',
        border: checked ? '1.5px solid var(--text)' : '1.5px solid var(--field)',
        display: 'inline-flex',
        alignItems: 'center',
        justifyContent: 'center',
        flex: 'none',
      }}
    >
      {checked && (
        <span
          style={{
            width: 6,
            height: 6,
            borderRadius: '50%',
            background: 'var(--text)',
          }}
        />
      )}
    </span>
  );
}
