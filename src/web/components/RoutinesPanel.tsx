import React, { useCallback, useEffect, useState } from 'react';
import {
  Calendar,
  ChevronDown,
  ChevronRight,
  Clock,
  FlaskConical,
  Lock,
  Play,
  Plus,
  RefreshCw,
  Trash2,
} from 'lucide-react';
import type {
  AgentRecord,
  RoutineApprovalMode,
  RoutineRecord,
  RoutineRunRecord,
} from '@shared/types';
import { api } from '../lib/api';

interface RoutinesPanelProps {
  onOpenNeedsYouItem: (itemId: string) => void;
  onNotify: (msg: string) => void;
}

const DAY_LABELS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

function formatScheduleDays(days: number[]): string {
  const s = [...days].sort((a, b) => a - b).join(',');
  if (s === '0,1,2,3,4,5,6') return 'Daily';
  if (s === '1,2,3,4,5') return 'Weekdays';
  if (s === '0,6') return 'Weekends';
  return days.map((d) => DAY_LABELS[d] || '?').join(', ');
}

function formatTime12h(hhmm: string): string {
  const [hStr, mStr] = hhmm.split(':');
  const h = Number(hStr);
  const m = Number(mStr);
  if (!Number.isFinite(h) || !Number.isFinite(m)) return hhmm;
  const suffix = h >= 12 ? 'pm' : 'am';
  const h12 = h % 12 === 0 ? 12 : h % 12;
  return `${h12}:${String(m).padStart(2, '0')}${suffix}`;
}

function formatNextRunMt(iso: string | null, tz: string): string {
  if (!iso) return 'Not scheduled';
  try {
    const d = new Date(iso);
    return new Intl.DateTimeFormat('en-US', {
      timeZone: tz || 'America/Denver',
      weekday: 'short',
      month: 'short',
      day: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
      timeZoneName: 'short',
    }).format(d);
  } catch {
    return iso;
  }
}

function formatStampMt(iso: string | null, tz = 'America/Denver'): string {
  if (!iso) return '—';
  try {
    return new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      month: 'short',
      day: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
    }).format(new Date(iso));
  } catch {
    return iso;
  }
}

function statusTone(status: string | null): { bg: string; fg: string; label: string } {
  switch (status) {
    case 'running':
      return { bg: 'rgba(59,130,246,0.16)', fg: '#60a5fa', label: 'Running' };
    case 'awaiting_decision':
      return { bg: 'rgba(245,158,11,0.16)', fg: '#fbbf24', label: 'Needs you' };
    case 'completed':
      return { bg: 'rgba(34,197,94,0.14)', fg: '#4ade80', label: 'Done' };
    case 'failed':
      return { bg: 'rgba(239,68,68,0.16)', fg: '#f87171', label: 'Failed' };
    case 'missed':
      return { bg: 'rgba(249,115,22,0.16)', fg: '#fb923c', label: 'Missed' };
    case 'skipped':
      return { bg: 'rgba(148,163,184,0.16)', fg: 'var(--muted)', label: 'Skipped' };
    default:
      return { bg: 'rgba(148,163,184,0.12)', fg: 'var(--muted)', label: 'Never run' };
  }
}

export function RoutinesPanel({ onOpenNeedsYouItem, onNotify }: RoutinesPanelProps) {
  const [routines, setRoutines] = useState<RoutineRecord[]>([]);
  const [runsByRoutine, setRunsByRoutine] = useState<Record<string, RoutineRunRecord[]>>({});
  const [agents, setAgents] = useState<AgentRecord[]>([]);
  const [loading, setLoading] = useState(true);
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);

  // Create form state
  const [showCreate, setShowCreate] = useState(false);
  const [newName, setNewName] = useState('');
  const [newAgent, setNewAgent] = useState('cami');
  const [newSkillPath, setNewSkillPath] = useState('');
  const [newPrompt, setNewPrompt] = useState('');
  const [newDays, setNewDays] = useState<number[]>([1, 2, 3, 4, 5]);
  const [newTimes, setNewTimes] = useState('09:00');
  const [newStartDate, setNewStartDate] = useState('');
  const [newUseChrome, setNewUseChrome] = useState(false);
  const [newApprovalMode, setNewApprovalMode] = useState<RoutineApprovalMode>('none');
  const [saving, setSaving] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const [res, agRes] = await Promise.all([api.listRoutines(), api.listAgents()]);
      setRoutines(res.routines || []);
      const grouped: Record<string, RoutineRunRecord[]> = {};
      for (const run of res.recent_runs || []) {
        if (!grouped[run.routine_id]) grouped[run.routine_id] = [];
        grouped[run.routine_id].push(run);
      }
      setRunsByRoutine(grouped);
      setAgents(agRes.agents || []);
    } catch (err) {
      onNotify(`Failed to load routines: ${(err as Error).message}`);
    } finally {
      setLoading(false);
    }
  }, [onNotify]);

  useEffect(() => {
    void load();
    const timer = setInterval(() => void load(), 15_000);
    return () => clearInterval(timer);
  }, [load]);

  const handleToggle = async (r: RoutineRecord) => {
    setBusyId(r.id);
    try {
      await api.updateRoutine(r.id, { enabled: !r.enabled });
      onNotify(`${r.name} turned ${!r.enabled ? 'on' : 'off'}.`);
      await load();
    } catch (err) {
      onNotify((err as Error).message);
    } finally {
      setBusyId(null);
    }
  };

  const handleRun = async (r: RoutineRecord, dryRun: boolean) => {
    setBusyId(r.id);
    try {
      await api.runRoutineNow(r.id, { dry_run: dryRun });
      onNotify(`${dryRun ? 'Dry run' : 'Run'} started for ${r.name}.`);
      setExpandedId(r.id);
      await load();
    } catch (err) {
      onNotify((err as Error).message);
    } finally {
      setBusyId(null);
    }
  };

  const handleDelete = async (r: RoutineRecord) => {
    if (!window.confirm(`Delete routine "${r.name}" and its run history?`)) return;
    setBusyId(r.id);
    try {
      await api.deleteRoutine(r.id);
      onNotify(`Deleted ${r.name}.`);
      await load();
    } catch (err) {
      onNotify((err as Error).message);
    } finally {
      setBusyId(null);
    }
  };

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newName.trim() || (!newPrompt.trim() && !newSkillPath.trim())) return;
    setSaving(true);
    try {
      const times = newTimes
        .split(',')
        .map((s) => s.trim())
        .filter((s) => /^\d{1,2}:\d{2}$/.test(s));
      await api.createRoutine({
        name: newName.trim(),
        agent_id: newAgent,
        prompt: newPrompt.trim(),
        skill_path: newSkillPath.trim() || null,
        timezone: 'America/Denver',
        days_of_week: newDays.length > 0 ? newDays : [1, 2, 3, 4, 5],
        times_hhmm: times.length > 0 ? times : ['09:00'],
        start_date: newStartDate.trim() || null,
        resource_locks: newUseChrome ? ['chrome', 'desktop_control'] : [],
        approval_mode: newApprovalMode,
        enabled: false,
      });
      setShowCreate(false);
      setNewName('');
      setNewSkillPath('');
      setNewPrompt('');
      setNewTimes('09:00');
      setNewStartDate('');
      setNewUseChrome(false);
      setNewApprovalMode('none');
      onNotify('Routine created (paused until you turn it on).');
      await load();
    } catch (err) {
      onNotify((err as Error).message);
    } finally {
      setSaving(false);
    }
  };

  const toggleDay = (d: number) => {
    setNewDays((prev) =>
      prev.includes(d) ? prev.filter((x) => x !== d) : [...prev, d].sort((a, b) => a - b)
    );
  };

  const agentName = (id: string) => agents.find((a) => a.id === id)?.name || id;

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 12,
          flexWrap: 'wrap',
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
          <h2 style={{ margin: 0, fontSize: 16, fontWeight: 500 }}>Routines ({routines.length})</h2>
        </div>
        <div style={{ display: 'flex', gap: 8 }}>
          <button
            type="button"
            className="r-btn-quiet"
            onClick={() => void load()}
            disabled={loading}
          >
            <RefreshCw size={13} />
            <span className="lbl">Refresh</span>
          </button>
          <button
            type="button"
            className="r-btn-primary"
            onClick={() => setShowCreate((v) => !v)}
          >
            <Plus size={14} />
            <span className="lbl">New routine</span>
          </button>
        </div>
      </div>

      {showCreate && (
        <form onSubmit={handleCreate} className="r-card" style={{ padding: 18, display: 'flex', flexDirection: 'column', gap: 12 }}>
          <div style={{ fontSize: 14, fontWeight: 500 }}>New routine</div>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 180px', gap: 10 }}>
            <input
              className="r-input"
              placeholder="Routine name (e.g. Morning inbox triage)"
              value={newName}
              onChange={(e) => setNewName(e.target.value)}
              required
            />
            <select
              className="r-input"
              value={newAgent}
              onChange={(e) => setNewAgent(e.target.value)}
            >
              {agents.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.name}
                </option>
              ))}
            </select>
          </div>
          <input
            className="r-input"
            placeholder="Optional SKILL.md path on agent Mac (e.g. ~/.claude/scheduled-tasks/name/SKILL.md)"
            value={newSkillPath}
            onChange={(e) => setNewSkillPath(e.target.value)}
          />
          <textarea
            className="r-input"
            rows={4}
            placeholder="Prompt instructions"
            value={newPrompt}
            onChange={(e) => setNewPrompt(e.target.value)}
          />
          <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap', alignItems: 'center' }}>
            <div style={{ display: 'flex', gap: 4 }}>
              {DAY_LABELS.map((lbl, idx) => {
                const on = newDays.includes(idx);
                return (
                  <button
                    key={lbl}
                    type="button"
                    onClick={() => toggleDay(idx)}
                    className={on ? 'r-btn-secondary' : 'r-btn-quiet'}
                    style={{ padding: '4px 8px', fontSize: 12 }}
                  >
                    {lbl}
                  </button>
                );
              })}
            </div>
            <input
              className="r-input"
              style={{ width: 160 }}
              placeholder="Times MT (09:40, 14:40)"
              value={newTimes}
              onChange={(e) => setNewTimes(e.target.value)}
            />
            <input
              className="r-input"
              style={{ width: 150 }}
              placeholder="Start YYYY-MM-DD"
              value={newStartDate}
              onChange={(e) => setNewStartDate(e.target.value)}
            />
          </div>
          <div style={{ display: 'flex', gap: 16, alignItems: 'center', flexWrap: 'wrap', fontSize: 13 }}>
            <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, cursor: 'pointer' }}>
              <input
                type="checkbox"
                checked={newUseChrome}
                onChange={(e) => setNewUseChrome(e.target.checked)}
              />
              <span>Uses Chrome (holds chrome lock)</span>
            </label>
            <select
              className="r-input"
              style={{ width: 220 }}
              value={newApprovalMode}
              onChange={(e) => setNewApprovalMode(e.target.value as RoutineApprovalMode)}
            >
              <option value="none">Notify only on error or ask</option>
              <option value="digest_followup">Digest card + follow-up run</option>
            </select>
            <div style={{ marginLeft: 'auto', display: 'flex', gap: 8 }}>
              <button type="button" className="r-btn-quiet" onClick={() => setShowCreate(false)}>
                Cancel
              </button>
              <button type="submit" className="r-btn-primary" disabled={saving}>
                {saving ? 'Saving...' : 'Create routine'}
              </button>
            </div>
          </div>
        </form>
      )}

      {loading && routines.length === 0 ? (
        <div className="r-card" style={{ padding: 20, fontSize: 13, color: 'var(--muted)' }}>
          Loading routines...
        </div>
      ) : routines.length === 0 ? (
        <div className="r-card" style={{ padding: 20, fontSize: 13, color: 'var(--muted)' }}>
          No routines yet.
        </div>
      ) : (
        <div className="r-card" style={{ padding: '4px 18px' }}>
          {routines.map((r, idx) => {
            const runs = runsByRoutine[r.id] || [];
            const expanded = expandedId === r.id;
            const tone = statusTone(r.last_status);
            const isRunning = r.last_status === 'running';
            return (
              <div
                key={r.id}
                style={{
                  borderTop: idx === 0 ? 'none' : '1px solid var(--rule)',
                  padding: '12px 0',
                }}
              >
                <div
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: 12,
                    flexWrap: 'wrap',
                  }}
                >
                  <div
                    style={{
                      display: 'flex',
                      flexDirection: 'column',
                      gap: 4,
                      minWidth: 260,
                      flex: 1,
                      lineHeight: 1.25,
                      cursor: 'pointer',
                    }}
                    onClick={() => setExpandedId(expanded ? null : r.id)}
                  >
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                      {expanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                      <span style={{ fontSize: 14, fontWeight: 500 }}>{r.name}</span>
                      <span
                        style={{
                          fontSize: 11,
                          padding: '2px 7px',
                          borderRadius: 999,
                          background: 'var(--surface-2, rgba(255,255,255,0.06))',
                          color: 'var(--muted)',
                        }}
                      >
                        {agentName(r.agent_id)}
                      </span>
                      <span
                        style={{
                          fontSize: 11,
                          padding: '2px 7px',
                          borderRadius: 999,
                          background: tone.bg,
                          color: tone.fg,
                          fontWeight: 500,
                        }}
                      >
                        {tone.label}
                      </span>
                      {r.resource_locks.length > 0 && (
                        <span
                          style={{
                            fontSize: 11,
                            color: 'var(--muted)',
                            display: 'inline-flex',
                            alignItems: 'center',
                            gap: 3,
                          }}
                        >
                          <Lock size={11} />
                          {r.resource_locks.join(', ')}
                        </span>
                      )}
                      {r.approval_mode === 'digest_followup' && (
                        <span style={{ fontSize: 11, color: 'var(--muted)' }}>· Yueh card</span>
                      )}
                    </div>
                    <div
                      style={{
                        fontSize: 12,
                        color: 'var(--muted)',
                        paddingLeft: 22,
                        display: 'flex',
                        gap: 12,
                        flexWrap: 'wrap',
                      }}
                    >
                      <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                        <Clock size={11} />
                        {formatScheduleDays(r.days_of_week)} at{' '}
                        {r.times_hhmm.map(formatTime12h).join(' & ')} MT
                        {r.start_date ? ` (starts ${r.start_date})` : ''}
                      </span>
                      <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                        <Calendar size={11} />
                        Next: {r.enabled ? formatNextRunMt(r.next_run_at, r.timezone) : `Paused (${formatNextRunMt(r.next_run_at, r.timezone)})`}
                      </span>
                    </div>
                    {r.last_summary && (
                      <div
                        style={{
                          fontSize: 12,
                          color: 'var(--text-secondary, var(--muted))',
                          paddingLeft: 22,
                          maxWidth: 720,
                          overflow: 'hidden',
                          textOverflow: 'ellipsis',
                          whiteSpace: 'nowrap',
                        }}
                      >
                        {r.last_summary}
                      </div>
                    )}
                  </div>

                  <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                    <button
                      type="button"
                      className={r.enabled ? 'r-btn-secondary' : 'r-btn-quiet'}
                      style={{ fontSize: 12, padding: '5px 10px' }}
                      disabled={busyId === r.id}
                      onClick={() => void handleToggle(r)}
                    >
                      <span className="lbl">{r.enabled ? 'On' : 'Off'}</span>
                    </button>
                    <button
                      type="button"
                      className="r-btn-quiet"
                      style={{ fontSize: 12, padding: '5px 9px' }}
                      disabled={busyId === r.id || isRunning}
                      title="Read-only dry run"
                      onClick={() => void handleRun(r, true)}
                    >
                      <FlaskConical size={12} />
                      <span className="lbl">Dry run</span>
                    </button>
                    <button
                      type="button"
                      className="r-btn-secondary"
                      style={{ fontSize: 12, padding: '5px 10px' }}
                      disabled={busyId === r.id || isRunning}
                      onClick={() => void handleRun(r, false)}
                    >
                      <Play size={12} />
                      <span className="lbl">Run now</span>
                    </button>
                    <button
                      type="button"
                      className="r-btn-quiet"
                      style={{ padding: '5px 7px', color: 'var(--muted)' }}
                      disabled={busyId === r.id}
                      title="Delete routine"
                      onClick={() => void handleDelete(r)}
                    >
                      <Trash2 size={13} />
                    </button>
                  </div>
                </div>

                {expanded && (
                  <div
                    style={{
                      marginTop: 10,
                      marginLeft: 22,
                      paddingTop: 10,
                      borderTop: '1px solid var(--rule)',
                      display: 'flex',
                      flexDirection: 'column',
                      gap: 8,
                    }}
                  >
                    {r.skill_path && (
                      <div style={{ fontSize: 12, color: 'var(--muted)' }}>
                        File: <code>{r.skill_path}</code>
                      </div>
                    )}
                    {r.builtin_tools && (
                      <div style={{ fontSize: 12, color: 'var(--muted)' }}>
                        Built-in tools: <code>{r.builtin_tools.join(', ') || 'none'}</code>
                      </div>
                    )}
                    <div style={{ fontSize: 12, fontWeight: 500 }}>
                      Run history ({runs.length})
                    </div>
                    {runs.length === 0 ? (
                      <div style={{ fontSize: 12, color: 'var(--muted)' }}>No runs recorded yet.</div>
                    ) : (
                      <div style={{ display: 'flex', flexDirection: 'column' }}>
                        {runs.slice(0, 12).map((run, rIdx) => {
                          const rt = statusTone(run.status);
                          return (
                            <div
                              key={run.id}
                              style={{
                                padding: '8px 0',
                                borderTop: rIdx === 0 ? 'none' : '1px solid var(--rule)',
                                display: 'flex',
                                justifyContent: 'space-between',
                                alignItems: 'flex-start',
                                gap: 12,
                                lineHeight: 1.25,
                              }}
                            >
                              <div style={{ display: 'flex', flexDirection: 'column', gap: 3, flex: 1 }}>
                                <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 12 }}>
                                  <span
                                    style={{
                                      padding: '1px 6px',
                                      borderRadius: 999,
                                      background: rt.bg,
                                      color: rt.fg,
                                      fontSize: 11,
                                    }}
                                  >
                                    {rt.label}
                                  </span>
                                  <span style={{ color: 'var(--muted)' }}>{run.kind}</span>
                                  <span style={{ color: 'var(--muted)' }}>
                                    {formatStampMt(run.started_at, r.timezone)}
                                  </span>
                                </div>
                                <div style={{ fontSize: 12, whiteSpace: 'pre-wrap' }}>
                                  {run.error || run.summary || 'Running...'}
                                </div>
                              </div>
                              {run.needs_you_item_id && (
                                <button
                                  type="button"
                                  className="r-btn-quiet"
                                  style={{ fontSize: 12, padding: '4px 8px' }}
                                  onClick={() => onOpenNeedsYouItem(run.needs_you_item_id!)}
                                >
                                  <span className="lbl">Open card</span>
                                </button>
                              )}
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
