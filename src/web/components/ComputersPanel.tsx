import React, { useCallback, useEffect, useState } from 'react';
import { Check, Copy, Cpu, HardDrive, Monitor, PowerOff, RefreshCw, ShieldCheck } from 'lucide-react';
import type { HelperComputerView, HelperUsageSummary } from '@shared/types';
import { api } from '../lib/api';
import { formatShortDate, formatTimeAgoCompact } from './RelayPrimitives';

interface Props {
  onNotify: (msg: string) => void;
}

function fmtBytes(bytes: number | null | undefined): string {
  if (bytes === null || bytes === undefined || !Number.isFinite(bytes)) return '—';
  const gb = bytes / (1024 ** 3);
  if (gb >= 100) return `${Math.round(gb)} GB`;
  if (gb >= 1) return `${gb.toFixed(1)} GB`;
  return `${Math.round(bytes / (1024 ** 2))} MB`;
}

function fmtPct(val: number | null | undefined): string {
  if (val === null || val === undefined || !Number.isFinite(val)) return '—';
  return `${val < 10 ? val.toFixed(1) : Math.round(val)}%`;
}

const SWITCH_LABELS: Record<string, string> = {
  remote_control: 'Remote control',
  messaging: 'Agent messaging',
  updates: 'Remote updates',
  secret_access: 'Secrets vault',
};

export function ComputersPanel({ onNotify }: Props) {
  const [computers, setComputers] = useState<HelperComputerView[]>([]);
  const [usage, setUsage] = useState<HelperUsageSummary | null>(null);
  const [wsUrl, setWsUrl] = useState('');
  const [loading, setLoading] = useState(true);
  const [enrollCode, setEnrollCode] = useState<{ code: string; expires_at: string; ws_url: string } | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);

  const loadComputers = useCallback(async () => {
    try {
      const res = await api.getComputers();
      setComputers(res.computers || []);
      setUsage(res.usage_summary || null);
      setWsUrl(res.status?.ws_url || '');
    } catch {
      // keep existing state on transient error
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadComputers();
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') void loadComputers();
    }, 15_000);
    return () => window.clearInterval(timer);
  }, [loadComputers]);

  const copyText = (key: string, text: string, label: string) => {
    void navigator.clipboard?.writeText(text).then(() => {
      setCopiedKey(key);
      onNotify(`${label} copied`);
      setTimeout(() => setCopiedKey((cur) => (cur === key ? null : cur)), 1800);
    });
  };

  const handleNewCode = async () => {
    setBusyId('new-code');
    try {
      const created = await api.createComputerEnrollmentCode();
      setEnrollCode(created);
      onNotify('Enrollment code ready (valid 10 minutes)');
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Could not create enrollment code');
    } finally {
      setBusyId(null);
    }
  };

  const handleApproveComputer = async (c: HelperComputerView) => {
    if (!c.fingerprint) return;
    setBusyId(`approve-${c.id}`);
    try {
      await api.approveComputer(c.id, c.fingerprint);
      onNotify(`${c.name} approved`);
      await loadComputers();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Approval failed');
    } finally {
      setBusyId(null);
    }
  };

  const handleApproveAgent = async (computerId: string, agentId: string, fingerprint: string) => {
    setBusyId(`approve-agent-${computerId}-${agentId}`);
    try {
      await api.approveComputerAgent(computerId, agentId, fingerprint);
      onNotify(`Agent ${agentId} approved`);
      await loadComputers();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Agent approval failed');
    } finally {
      setBusyId(null);
    }
  };

  const handleKillSwitch = async (c: HelperComputerView, sw: string) => {
    setBusyId(`off-${c.id}-${sw}`);
    try {
      const res = await api.turnOffComputerSwitches(c.id, [sw]);
      onNotify(
        res.delivered
          ? `Turned off ${SWITCH_LABELS[sw] || sw} on ${c.name}`
          : `Queued ${SWITCH_LABELS[sw] || sw} off for ${c.name} (applies on reconnect)`
      );
      await loadComputers();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Could not turn switch off');
    } finally {
      setBusyId(null);
    }
  };

  const usageByComp = new Map((usage?.per_computer || []).map((u) => [u.computer_id, u]));

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 18 }}>
      {/* Top action bar */}
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 12,
          flexWrap: 'wrap',
        }}
      >
        <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
          <span className="r-mono">HELPER ENDPOINT</span>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <code style={{ fontSize: 13, color: 'var(--text)' }}>
              {wsUrl || 'wss://127.0.0.1:4181/ws/helper'}
            </code>
            {wsUrl && (
              <button
                type="button"
                onClick={() => copyText('ws-url', wsUrl, 'Helper URL')}
                className="r-btn-quiet"
                style={{ padding: '4px 8px' }}
              >
                {copiedKey === 'ws-url' ? <Check size={13} /> : <Copy size={13} />}
              </button>
            )}
          </div>
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <button
            type="button"
            onClick={() => void loadComputers()}
            className="r-btn-secondary"
          >
            <RefreshCw size={13} strokeWidth={1.7} />
            <span className="lbl">Refresh</span>
          </button>
          <button
            type="button"
            disabled={busyId === 'new-code'}
            onClick={() => void handleNewCode()}
            className="r-btn-primary"
          >
            <Monitor size={14} strokeWidth={1.8} />
            <span className="lbl">Enroll computer</span>
          </button>
        </div>
      </div>

      {/* Generated enrollment code box */}
      {enrollCode && (
        <div
          style={{
            border: '1.5px solid var(--text)',
            borderRadius: 20,
            padding: '16px 20px',
            display: 'flex',
            flexDirection: 'column',
            gap: 10,
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
            <span className="r-mono" style={{ color: 'var(--blue)' }}>
              ONE-TIME ENROLLMENT CODE · EXPIRES IN 10 MIN
            </span>
            <button
              type="button"
              onClick={() => setEnrollCode(null)}
              className="r-btn-quiet"
              style={{ fontSize: 12 }}
            >
              Dismiss
            </button>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
            <code
              style={{
                fontSize: 22,
                letterSpacing: '0.14em',
                fontWeight: 600,
                color: 'var(--text)',
              }}
            >
              {enrollCode.code}
            </code>
            <button
              type="button"
              onClick={() => copyText('code', enrollCode.code, 'Enrollment code')}
              className="r-btn-secondary"
            >
              {copiedKey === 'code' ? <Check size={13} /> : <Copy size={13} />}
              <span className="lbl">Copy code</span>
            </button>
            <button
              type="button"
              onClick={() =>
                copyText(
                  'cmd',
                  `yueh-helper enroll --code ${enrollCode.code} --relay "${enrollCode.ws_url}"`,
                  'Enroll command'
                )
              }
              className="r-btn-secondary"
            >
              {copiedKey === 'cmd' ? <Check size={13} /> : <Copy size={13} />}
              <span className="lbl">Copy CLI command</span>
            </button>
          </div>
          <div style={{ fontSize: 12.5, color: 'var(--muted)' }}>
            Run on the agent Mac (or enter in the Helper app Overview). Once it connects, compare its fingerprint here or in Needs you to approve.
          </div>
        </div>
      )}

      {/* Computers list */}
      {loading ? (
        <p style={{ fontSize: 14, color: 'var(--muted)' }}>Loading computers…</p>
      ) : computers.length === 0 ? (
        <div
          style={{
            border: '1.5px solid var(--rule)',
            borderRadius: 20,
            padding: '28px 24px',
            textAlign: 'center',
          }}
        >
          <p style={{ margin: 0, fontSize: 14, color: 'var(--muted)' }}>
            No agent computers enrolled with Relay yet. Click <strong>Enroll computer</strong> to generate a 10-minute code, or point the Helper app at <code>{wsUrl || '/ws/helper'}</code>.
          </p>
        </div>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
          {computers.map((c) => {
            const h = c.health;
            const memPct =
              h?.mem_used_bytes && h?.mem_total_bytes
                ? (h.mem_used_bytes / h.mem_total_bytes) * 100
                : null;
            const diskUsed =
              h?.disk_total_bytes != null && h?.disk_free_bytes != null
                ? Math.max(0, h.disk_total_bytes - h.disk_free_bytes)
                : null;
            const diskPct =
              diskUsed != null && h?.disk_total_bytes
                ? (diskUsed / h.disk_total_bytes) * 100
                : null;
            const compUsage = usageByComp.get(c.id);
            const dotColor =
              c.state === 'revoked' || c.state === 'damaged'
                ? 'var(--red)'
                : c.state === 'pending'
                  ? 'var(--blue)'
                  : c.online
                    ? 'var(--green)'
                    : 'var(--muted)';
            const stateLabel =
              c.state === 'pending'
                ? 'Waiting approval'
                : c.state === 'revoked'
                  ? 'Revoked'
                  : c.state === 'damaged'
                    ? 'Damaged'
                    : c.online
                      ? 'Online'
                      : 'Offline';

            return (
              <div
                key={c.id}
                style={{
                  border:
                    c.state === 'pending'
                      ? '1.5px solid var(--blue)'
                      : '1.5px solid var(--rule)',
                  borderRadius: 20,
                  padding: '18px 20px',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 14,
                }}
              >
                {/* Header */}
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
                    <span
                      style={{
                        width: 8,
                        height: 8,
                        borderRadius: 4,
                        background: dotColor,
                        flex: 'none',
                      }}
                    />
                    <div>
                      <div style={{ fontSize: 15, fontWeight: 500, color: 'var(--text)' }}>
                        {c.name}
                      </div>
                      <div style={{ fontSize: 12.5, color: 'var(--muted)' }}>
                        {[
                          c.model,
                          c.os_version ? `macOS ${c.os_version}` : null,
                          c.helper_version ? `Helper v${c.helper_version}` : null,
                        ]
                          .filter(Boolean)
                          .join(' · ') || c.id}
                      </div>
                    </div>
                  </div>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                    <span className="r-mono" style={{ color: dotColor }}>
                      {stateLabel.toUpperCase()}
                    </span>
                    {c.last_contact && (
                      <span className="r-date">
                        {formatTimeAgoCompact(c.last_contact)} · {formatShortDate(c.last_contact)}
                      </span>
                    )}
                  </div>
                </div>

                {/* Pending enrollment approval banner */}
                {c.state === 'pending' && c.fingerprint && (
                  <div
                    style={{
                      background: 'var(--active)',
                      borderRadius: 14,
                      padding: '12px 14px',
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      gap: 12,
                      flexWrap: 'wrap',
                    }}
                  >
                    <div>
                      <div style={{ fontSize: 12, color: 'var(--muted)' }}>
                        Compare this fingerprint on {c.name}:
                      </div>
                      <code style={{ fontSize: 15, fontWeight: 600, letterSpacing: '0.08em' }}>
                        {c.fingerprint}
                      </code>
                    </div>
                    <button
                      type="button"
                      disabled={busyId === `approve-${c.id}`}
                      onClick={() => void handleApproveComputer(c)}
                      className="r-btn-primary"
                    >
                      <ShieldCheck size={14} />
                      <span className="lbl">Approve computer</span>
                    </button>
                  </div>
                )}

                {/* Pending agent keys */}
                {c.agents.filter((a) => a.state === 'pending' && a.fingerprint).map((a) => (
                  <div
                    key={a.id}
                    style={{
                      background: 'var(--active)',
                      borderRadius: 14,
                      padding: '10px 14px',
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      gap: 12,
                      flexWrap: 'wrap',
                    }}
                  >
                    <div>
                      <div style={{ fontSize: 12.5, color: 'var(--text)' }}>
                        Pending agent key: <strong>{a.id}</strong>
                      </div>
                      <code style={{ fontSize: 13, color: 'var(--muted)' }}>{a.fingerprint}</code>
                    </div>
                    <button
                      type="button"
                      disabled={busyId === `approve-agent-${c.id}-${a.id}`}
                      onClick={() => void handleApproveAgent(c.id, a.id, a.fingerprint!)}
                      className="r-btn-secondary"
                    >
                      Approve agent
                    </button>
                  </div>
                ))}

                {/* Health metrics */}
                {h && (
                  <div
                    style={{
                      display: 'grid',
                      gridTemplateColumns: 'repeat(auto-fit, minmax(160px, 1fr))',
                      gap: 10,
                    }}
                  >
                    <div
                      style={{
                        border: '1px solid var(--rule)',
                        borderRadius: 12,
                        padding: '10px 12px',
                      }}
                    >
                      <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12, color: 'var(--muted)' }}>
                        <Cpu size={13} />
                        <span>CPU</span>
                      </div>
                      <div style={{ fontSize: 18, fontWeight: 500, marginTop: 4 }}>
                        {fmtPct(h.cpu_used_pct)}
                      </div>
                    </div>
                    <div
                      style={{
                        border: '1px solid var(--rule)',
                        borderRadius: 12,
                        padding: '10px 12px',
                      }}
                    >
                      <div style={{ fontSize: 12, color: 'var(--muted)' }}>Memory</div>
                      <div style={{ fontSize: 18, fontWeight: 500, marginTop: 4 }}>
                        {fmtBytes(h.mem_used_bytes)}
                        <span style={{ fontSize: 12.5, color: 'var(--muted)', fontWeight: 400 }}>
                          {' '}
                          / {fmtBytes(h.mem_total_bytes)}
                          {memPct !== null ? ` (${Math.round(memPct)}%)` : ''}
                        </span>
                      </div>
                    </div>
                    <div
                      style={{
                        border: '1px solid var(--rule)',
                        borderRadius: 12,
                        padding: '10px 12px',
                      }}
                    >
                      <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12, color: 'var(--muted)' }}>
                        <HardDrive size={13} />
                        <span>Disk free</span>
                      </div>
                      <div style={{ fontSize: 18, fontWeight: 500, marginTop: 4 }}>
                        {fmtBytes(h.disk_free_bytes)}
                        <span style={{ fontSize: 12.5, color: 'var(--muted)', fontWeight: 400 }}>
                          {' '}
                          / {fmtBytes(h.disk_total_bytes)}
                          {diskPct !== null ? ` (${Math.round(diskPct)}% used)` : ''}
                        </span>
                      </div>
                    </div>
                    {compUsage && (
                      <div
                        style={{
                          border: '1px solid var(--rule)',
                          borderRadius: 12,
                          padding: '10px 12px',
                        }}
                      >
                        <div style={{ fontSize: 12, color: 'var(--muted)' }}>Tracked usage</div>
                        <div style={{ fontSize: 18, fontWeight: 500, marginTop: 4 }}>
                          {compUsage.runs} runs
                          {compUsage.cost_usd_estimated > 0 && (
                            <span style={{ fontSize: 12.5, color: 'var(--muted)', fontWeight: 400 }}>
                              {' '}
                              · ~${compUsage.cost_usd_estimated.toFixed(2)}
                            </span>
                          )}
                        </div>
                      </div>
                    )}
                  </div>
                )}

                {/* Health checks */}
                {c.checks.length > 0 && (
                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
                    {c.checks.map((chk, i) => {
                      const status = String(chk.status || 'ok').toLowerCase();
                      const col =
                        status === 'fail' || status === 'error'
                          ? 'var(--red)'
                          : status === 'warn'
                            ? 'var(--blue)'
                            : 'var(--green)';
                      return (
                        <span
                          key={chk.name || i}
                          className="r-chip"
                          title={chk.detail || undefined}
                          style={{ borderColor: 'var(--rule)' }}
                        >
                          <span
                            style={{
                              width: 6,
                              height: 6,
                              borderRadius: 3,
                              background: col,
                              display: 'inline-block',
                            }}
                          />
                          <span>{chk.name || 'Check'}</span>
                        </span>
                      );
                    })}
                  </div>
                )}

                {/* Switches & emergency off */}
                {c.state === 'enrolled' && (
                  <div
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      gap: 8,
                      flexWrap: 'wrap',
                      paddingTop: 4,
                      borderTop: '1px solid var(--rule)',
                    }}
                  >
                    <span className="r-mono" style={{ marginRight: 4 }}>
                      SWITCHES
                    </span>
                    {Object.entries(c.switches || {}).map(([sw, on]) => (
                      <span
                        key={sw}
                        className="r-chip"
                        style={{
                          gap: 8,
                          borderColor: on ? 'var(--text)' : 'var(--rule)',
                          color: on ? 'var(--text)' : 'var(--muted)',
                        }}
                      >
                        <span>
                          {SWITCH_LABELS[sw] || sw}: {on ? 'On' : 'Off'}
                        </span>
                        {on && (
                          <button
                            type="button"
                            disabled={busyId === `off-${c.id}-${sw}`}
                            onClick={() => void handleKillSwitch(c, sw)}
                            title={`Turn off ${SWITCH_LABELS[sw] || sw}`}
                            style={{
                              color: 'var(--red)',
                              display: 'inline-flex',
                              alignItems: 'center',
                              cursor: 'pointer',
                            }}
                          >
                            <PowerOff size={12} />
                          </button>
                        )}
                      </span>
                    ))}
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
