import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { RefreshCw, Search } from 'lucide-react';
import type { AgentRecord } from '@shared/types';
import { api, type AgentMessageThread } from '../lib/api';
import { formatShortDate } from './RelayPrimitives';

interface Props {
  agents: AgentRecord[];
}

function capName(id: string, nameMap: Map<string, string>): string {
  const key = (id || '').toLowerCase();
  if (nameMap.has(key)) return nameMap.get(key)!;
  return key ? key.charAt(0).toUpperCase() + key.slice(1) : 'Agent';
}

function formatMessageTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const now = new Date();
  const sameDay =
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate();
  if (sameDay) {
    return d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  }
  return `${formatShortDate(iso)}, ${d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}`;
}

export function AgentMessagesPanel({ agents }: Props) {
  const [threads, setThreads] = useState<AgentMessageThread[]>([]);
  const [loading, setLoading] = useState(true);
  const [agentFilter, setAgentFilter] = useState<string>('');
  const [search, setSearch] = useState<string>('');
  const [selectedThreadId, setSelectedThreadId] = useState<string | null>(null);

  const nameMap = useMemo(() => {
    const m = new Map<string, string>();
    for (const a of agents) m.set(a.id.toLowerCase(), a.name);
    return m;
  }, [agents]);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const res = await api.listAgentMessages({
        agent: agentFilter || undefined,
        q: search.trim() || undefined,
        limit: 80,
      });
      setThreads(res.threads || []);
    } catch {
      setThreads([]);
    } finally {
      setLoading(false);
    }
  }, [agentFilter, search]);

  useEffect(() => {
    const timer = setTimeout(() => {
      void load();
    }, search ? 200 : 0);
    return () => clearTimeout(timer);
  }, [load, search]);

  const selectedThread = useMemo(
    () => threads.find((t) => t.thread_id === selectedThreadId) || threads[0] || null,
    [threads, selectedThreadId]
  );

  const filterAgents = useMemo(() => {
    const seen = new Set<string>();
    const list: Array<{ id: string; name: string }> = [];
    for (const a of agents) {
      const id = a.id.toLowerCase();
      if (!seen.has(id)) {
        seen.add(id);
        list.push({ id, name: a.name });
      }
    }
    return list;
  }, [agents]);

  return (
    <div className="flex-1 min-h-0 flex">
      {/* Left list of threads */}
      <aside
        style={{
          width: 360,
          flex: 'none',
          borderRight: '1px solid var(--rule)',
          display: 'flex',
          flexDirection: 'column',
          minHeight: 0,
        }}
      >
        <div
          style={{
            padding: '12px 16px',
            borderBottom: '1px solid var(--rule)',
            display: 'flex',
            flexDirection: 'column',
            gap: 10,
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <div style={{ position: 'relative', flex: 1 }}>
              <Search
                size={13}
                style={{
                  position: 'absolute',
                  left: 10,
                  top: '50%',
                  transform: 'translateY(-50%)',
                  color: 'var(--muted)',
                  pointerEvents: 'none',
                }}
              />
              <input
                type="text"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Search agent messages…"
                className="r-field"
                style={{ paddingLeft: 30, height: 34, fontSize: 13 }}
              />
            </div>
            <button
              type="button"
              onClick={() => void load()}
              className="r-btn-secondary"
              style={{ height: 34, padding: '0 10px' }}
              title="Refresh messages"
            >
              <RefreshCw size={13} strokeWidth={1.7} />
            </button>
          </div>

          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
            <button
              type="button"
              onClick={() => setAgentFilter('')}
              className="r-chip"
              style={{
                cursor: 'pointer',
                background: agentFilter === '' ? 'var(--text)' : 'transparent',
                color: agentFilter === '' ? 'var(--bg)' : 'var(--muted)',
                borderColor: agentFilter === '' ? 'var(--text)' : 'var(--rule)',
              }}
            >
              <span className="lbl">All</span>
            </button>
            {filterAgents.map((a) => {
              const active = agentFilter === a.id;
              return (
                <button
                  key={a.id}
                  type="button"
                  onClick={() => setAgentFilter(active ? '' : a.id)}
                  className="r-chip"
                  style={{
                    cursor: 'pointer',
                    background: active ? 'var(--text)' : 'transparent',
                    color: active ? 'var(--bg)' : 'var(--muted)',
                    borderColor: active ? 'var(--text)' : 'var(--rule)',
                  }}
                >
                  <span className="lbl">{a.name}</span>
                </button>
              );
            })}
          </div>
        </div>

        <div className="flex-1 min-h-0 overflow-y-auto">
          {loading && threads.length === 0 ? (
            <div style={{ padding: 20, fontSize: 13, color: 'var(--muted)' }}>
              Loading agent messages…
            </div>
          ) : threads.length === 0 ? (
            <div style={{ padding: 20, fontSize: 13, color: 'var(--muted)' }}>
              No agent-to-agent messages found.
            </div>
          ) : (
            threads.map((th) => {
              const active = selectedThread?.thread_id === th.thread_id;
              const firstMsg = th.messages[0];
              const fromLabel = capName(firstMsg?.from.agent_id || th.latest_from, nameMap);
              const toLabel = capName(firstMsg?.to.agent_id || th.latest_to, nameMap);
              const hasProblem = ['failed', 'rejected', 'expired'].includes(th.latest_state);
              return (
                <button
                  key={th.thread_id}
                  type="button"
                  onClick={() => setSelectedThreadId(th.thread_id)}
                  style={{
                    width: '100%',
                    textAlign: 'left',
                    padding: '10px 16px',
                    borderBottom: '1px solid var(--rule)',
                    background: active ? 'var(--surface-2, rgba(255,255,255,0.05))' : 'transparent',
                    cursor: 'pointer',
                    display: 'flex',
                    flexDirection: 'column',
                    gap: 4,
                  }}
                >
                  <div
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      gap: 8,
                    }}
                  >
                    <span
                      style={{
                        fontSize: 13,
                        fontWeight: 500,
                        lineHeight: 1.25,
                        color: 'var(--text)',
                      }}
                    >
                      {fromLabel} → {toLabel}
                    </span>
                    <span
                      className="r-mono"
                      style={{
                        fontSize: 11,
                        color: hasProblem ? 'var(--red)' : 'var(--muted)',
                        flex: 'none',
                      }}
                    >
                      {formatShortDate(th.last_message_at)}
                    </span>
                  </div>
                  <div
                    style={{
                      fontSize: 12,
                      lineHeight: 1.25,
                      color: 'var(--muted)',
                      display: '-webkit-box',
                      WebkitLineClamp: 2,
                      WebkitBoxOrient: 'vertical',
                      overflow: 'hidden',
                    }}
                  >
                    {th.preview}
                  </div>
                  <div
                    style={{
                      fontSize: 11,
                      lineHeight: 1.25,
                      color: 'var(--muted)',
                      display: 'flex',
                      alignItems: 'center',
                      gap: 8,
                    }}
                  >
                    <span>
                      {th.message_count} {th.message_count === 1 ? 'message' : 'messages'}
                    </span>
                    {hasProblem && (
                      <span style={{ color: 'var(--red)' }}>· {th.latest_state}</span>
                    )}
                  </div>
                </button>
              );
            })
          )}
        </div>
      </aside>

      {/* Right detail pane */}
      <section className="flex-1 min-w-0 overflow-y-auto" style={{ padding: 24 }}>
        {!selectedThread ? (
          <div style={{ fontSize: 14, color: 'var(--muted)' }}>
            Select a thread to read the conversation between agents.
          </div>
        ) : (
          <div style={{ maxWidth: 780, display: 'flex', flexDirection: 'column', gap: 16 }}>
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: 12,
                paddingBottom: 12,
                borderBottom: '1px solid var(--rule)',
              }}
            >
              <div>
                <h2 style={{ margin: 0, fontSize: 18, fontWeight: 500, lineHeight: 1.25 }}>
                  {selectedThread.participants.map((p) => capName(p, nameMap)).join(' ↔ ')}
                </h2>
                <div style={{ fontSize: 12, color: 'var(--muted)', marginTop: 4, lineHeight: 1.25 }}>
                  {selectedThread.message_count}{' '}
                  {selectedThread.message_count === 1 ? 'message' : 'messages'} · Last activity{' '}
                  {formatMessageTime(selectedThread.last_message_at)}
                </div>
              </div>
              <span className="r-mono" style={{ fontSize: 11, color: 'var(--muted)' }}>
                {selectedThread.thread_id}
              </span>
            </div>

            <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
              {selectedThread.messages.map((m) => {
                const fromName = capName(m.from.agent_id, nameMap);
                const toName = capName(m.to.agent_id, nameMap);
                const isError = ['failed', 'rejected', 'expired'].includes(m.state);
                return (
                  <div
                    key={m.msg_id}
                    style={{
                      border: '1px solid var(--rule)',
                      borderRadius: 16,
                      padding: '12px 16px',
                      background: 'var(--surface, transparent)',
                      display: 'flex',
                      flexDirection: 'column',
                      gap: 8,
                    }}
                  >
                    <div
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        gap: 8,
                      }}
                    >
                      <span style={{ fontSize: 13, fontWeight: 500, lineHeight: 1.25 }}>
                        {fromName} → {toName}
                      </span>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                        <span
                          className="r-mono"
                          style={{
                            fontSize: 11,
                            color: isError ? 'var(--red)' : 'var(--muted)',
                          }}
                        >
                          {m.state}
                          {m.reason ? ` (${m.reason})` : ''}
                        </span>
                        <span style={{ fontSize: 12, color: 'var(--muted)' }}>
                          {formatMessageTime(m.created_at)}
                        </span>
                      </div>
                    </div>
                    <div
                      style={{
                        fontSize: 14,
                        lineHeight: 1.5,
                        color: 'var(--text)',
                        whiteSpace: 'pre-wrap',
                        overflowWrap: 'anywhere',
                      }}
                    >
                      {m.body}
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        )}
      </section>
    </div>
  );
}
