import React, { useEffect, useMemo, useState } from 'react';
import { MessageSquare, Pause, Plus, Settings, X } from 'lucide-react';
import type { AgentRecord, NeedsYouItem, ProjectWithStages, StageRecord } from '@shared/types';
import { api } from '../lib/api';
import { getReadableStageSteps } from '../utils/steps';
import {
  formatShortDate,
  formatTimeAgoCompact,
  RelayMark,
  stageStateToWord,
  StatusBadge,
  type StatusWord,
} from './RelayPrimitives';
import { AddAgentDialog, ConnectMacDialog } from './AgentDialogs';
import { AgentMessagesPanel } from './AgentMessagesPanel';
import { ComputersPanel } from './ComputersPanel';

interface Props {
  agents: AgentRecord[];
  projects: ProjectWithStages[];
  items: NeedsYouItem[];
  hubAddress: string;
  hubPort: number;
  onOpenChat: (agentId: string) => void;
  onOpenAgentSettings: (agentId: string) => void;
  onNotify: (msg: string) => void;
  onRefresh: () => void;
}

export function AgentsView({
  agents,
  projects,
  items,
  hubAddress,
  hubPort,
  onOpenChat,
  onOpenAgentSettings,
  onNotify,
  onRefresh,
}: Props) {
  const [subTab, setSubTab] = useState<'agents' | 'computers' | 'messages'>('agents');
  const [selectedAgentId, setSelectedAgentId] = useState<string | null>(null);
  const [addAgentOpen, setAddAgentOpen] = useState(false);
  const [connectAgentId, setConnectAgentId] = useState<string | null>(null);

  const allStages = useMemo(() => {
    const out: Array<{ stage: StageRecord; project: ProjectWithStages }> = [];
    for (const p of projects) {
      for (const s of p.stages) {
        out.push({ stage: s, project: p });
      }
    }
    return out;
  }, [projects]);

  const waitingByStage = useMemo(() => {
    const s = new Set<string>();
    items.forEach((it) => {
      if (it.state === 'waiting' && it.stage_id) s.add(it.stage_id);
    });
    return s;
  }, [items]);

  const rows = useMemo(() => {
    const relayRow = {
      id: 'orchestrator',
      name: 'Relay',
      role: 'Orchestrator',
      computer: 'This Mac',
      doing: projects.some((p) => p.state === 'planning') ? 'Drafting a brief' : 'Nothing',
      status: (projects.some((p) => p.state === 'planning') ? 'Working' : 'Resting') as StatusWord,
      agent: null as AgentRecord | null,
    };

    const agentRows = agents.map((a) => {
      const running = allStages.find(
        (x) => x.stage.owner === a.id && x.stage.state === 'running'
      );
      const waiting = allStages.find(
        (x) =>
          x.stage.owner === a.id &&
          (x.stage.state === 'needs_approval' || waitingByStage.has(x.stage.id))
      );

      let status: StatusWord = 'Offline';
      let doing = 'Nothing';

      if (running) {
        status = 'Working';
        doing = `${running.stage.title} · ${running.project.client || running.project.title}`;
      } else if (waiting) {
        status = 'Waiting on you';
        doing = `${waiting.stage.title} · ${waiting.project.client || waiting.project.title}`;
      } else if (a.status === 'online' || a.run_on_hub) {
        status = 'Resting';
      } else {
        status = 'Offline';
        doing = a.last_seen_at ? `Last seen ${formatShortDate(a.last_seen_at)}` : 'Offline';
      }

      return {
        id: a.id,
        name: a.name,
        role: a.title,
        computer: a.machine_name || `${a.name}’s Mac`,
        doing,
        status,
        agent: a,
      };
    });

    return [relayRow, ...agentRows];
  }, [agents, projects, allStages, waitingByStage]);

  const offlineAgents = agents.filter((a) => a.status === 'offline' && !a.run_on_hub);
  const primaryOffline = offlineAgents[0] || null;
  const waitingStageForOffline = useMemo(() => {
    if (!primaryOffline) return null;
    return (
      allStages.find(
        (x) =>
          x.stage.owner === primaryOffline.id &&
          x.stage.state !== 'completed' &&
          x.stage.state !== 'skipped'
      ) || null
    );
  }, [allStages, primaryOffline]);

  const selectedRow = rows.find((r) => r.id === selectedAgentId) || null;

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (connectAgentId) setConnectAgentId(null);
        else if (addAgentOpen) setAddAgentOpen(false);
        else if (selectedAgentId) setSelectedAgentId(null);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [connectAgentId, addAgentOpen, selectedAgentId]);

  const selectedAssigned = useMemo(() => {
    if (!selectedRow) return [];
    return allStages.filter(
      (x) =>
        x.stage.owner === selectedRow.id &&
        x.stage.state !== 'completed' &&
        x.stage.state !== 'skipped'
    );
  }, [allStages, selectedRow]);

  const selectedFinished = useMemo(() => {
    if (!selectedRow) return [];
    return allStages
      .filter((x) => x.stage.owner === selectedRow.id && x.stage.state === 'completed')
      .slice(0, 6);
  }, [allStages, selectedRow]);

  const selectedRunning = selectedAssigned.find((x) => x.stage.state === 'running');

  return (
    <div className="flex h-full flex-col min-h-0">
      {/* Full-width 64px header stays above the side panel (Item #15) */}
      <header
        style={{
          height: 64,
          flex: 'none',
          padding: '0 24px',
          borderBottom: '1px solid var(--rule)',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 12,
        }}
      >
        <h1 style={{ margin: 0, fontSize: 15, fontWeight: 500 }}>Agents</h1>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
          {subTab === 'agents' && (
            <>
              <button
                type="button"
                onClick={() =>
                  api.pauseAll().then(() => {
                    onRefresh();
                    onNotify('All running projects paused');
                  })
                }
                className="r-btn-secondary"
              >
                <Pause size={13} strokeWidth={1.7} />
                <span className="lbl">Pause all</span>
              </button>
              {!selectedRow && (
                <button
                  type="button"
                  onClick={() => setAddAgentOpen(true)}
                  className="r-btn-primary"
                >
                  <Plus size={15} strokeWidth={1.8} />
                  <span className="lbl">Add agent</span>
                </button>
              )}
            </>
          )}
        </div>
      </header>

      {/* Text tabs: Agents | Computers | Messages */}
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
            ['agents', 'Agents'],
            ['computers', 'Computers'],
            ['messages', 'Messages'],
          ] as const
        ).map(([id, label]) => {
          const active = subTab === id;
          return (
            <button
              key={id}
              type="button"
              onClick={() => {
                setSubTab(id);
                if (id !== 'agents') setSelectedAgentId(null);
              }}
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

      {subTab === 'computers' ? (
        <div className="flex-1 min-h-0 overflow-y-auto" style={{ padding: 24, maxWidth: 960 }}>
          <ComputersPanel onNotify={onNotify} />
        </div>
      ) : subTab === 'messages' ? (
        <AgentMessagesPanel agents={agents} />
      ) : (
      /* Body split: table on left, 440px Detail panel starts BELOW header (Item #15) */
      <div className="flex-1 min-h-0 flex">
        <section
          className="flex-1 min-w-0 overflow-y-auto"
          style={{ padding: 24, display: 'flex', flexDirection: 'column', gap: 18 }}
        >
          {/* Red-bordered Offline Banner matching Agents-Offline.png (Item #14) */}
          {primaryOffline && !selectedRow && (
            <div
              style={{
                border: '1.5px solid var(--red)',
                borderRadius: 24,
                padding: '16px 20px',
                display: 'flex',
                alignItems: 'center',
                gap: 14,
              }}
            >
              <span
                aria-hidden="true"
                style={{
                  width: 8,
                  height: 8,
                  borderRadius: 4,
                  background: 'var(--red)',
                  flex: 'none',
                }}
              />
              <div style={{ flex: 1, minWidth: 0 }}>
                <div style={{ fontSize: 14, fontWeight: 500, color: 'var(--text)' }}>
                  {offlineAgents.length === 1
                    ? `${primaryOffline.machine_name || `${primaryOffline.name}’s Mac`} is offline`
                    : `${offlineAgents.length} agent Macs are offline`}
                </div>
                <div style={{ fontSize: 13, color: 'var(--muted)', marginTop: 2 }}>
                  {waitingStageForOffline
                    ? `Stage ${waitingStageForOffline.stage.position} for ${
                        waitingStageForOffline.project.client || waitingStageForOffline.project.title
                      } waits until it is back.${
                        primaryOffline.last_seen_at
                          ? ` Last seen ${formatShortDate(primaryOffline.last_seen_at)}.`
                          : ''
                      }`
                    : offlineAgents.length === 1
                      ? `Stages for ${primaryOffline.name} wait until it is back.${
                          primaryOffline.last_seen_at
                            ? ` Last seen ${formatShortDate(primaryOffline.last_seen_at)}.`
                            : ''
                        }`
                      : 'Stages wait until they check in, or you can run them on this Mac.'}
                </div>
              </div>
              <button
                type="button"
                onClick={async () => {
                  await api.updateAgent(primaryOffline.id, { run_on_hub: true });
                  onRefresh();
                  onNotify(`${primaryOffline.name} set to run on this Mac`);
                }}
                className="r-btn-secondary"
              >
                Run on this Mac
              </button>
            </div>
          )}

          {/* Agents Table (Item #14: left-aligned Status column) */}
          <div
            role="table"
            aria-label="Agents"
            style={{
              border: '1.5px solid var(--rule)',
              borderRadius: 20,
              overflow: 'hidden',
            }}
          >
            {!selectedRow && (
              <div
                style={{
                  display: 'grid',
                  gridTemplateColumns:
                    'minmax(160px, 1.1fr) minmax(140px, 1fr) minmax(180px, 1.6fr) 140px',
                  gap: 12,
                  padding: '12px 18px',
                  borderBottom: '1px solid var(--rule)',
                }}
              >
                <span className="r-mono">AGENT</span>
                <span className="r-mono">COMPUTER</span>
                <span className="r-mono">DOING NOW</span>
                <span className="r-mono">STATUS</span>
              </div>
            )}

            {rows.map((row, idx) => {
              const active = selectedRow?.id === row.id;
              return (
                <button
                  key={row.id}
                  type="button"
                  role="row"
                  onClick={() => setSelectedAgentId(row.id)}
                  className="m-row text-left w-full"
                  style={{
                    display: 'grid',
                    gridTemplateColumns: selectedRow
                      ? 'minmax(0,1fr) 130px'
                      : 'minmax(160px, 1.1fr) minmax(140px, 1fr) minmax(180px, 1.6fr) 140px',
                    gap: 12,
                    alignItems: 'center',
                    padding: '14px 18px',
                    borderBottom: idx === rows.length - 1 ? 'none' : '1px solid var(--rule)',
                    background: active ? 'var(--active)' : 'transparent',
                    lineHeight: 1.25,
                  }}
                >
                  <div style={{ minWidth: 0 }}>
                    <div style={{ fontSize: 14 }}>
                      <span style={{ color: 'var(--text)' }}>{row.name}</span>
                      <span style={{ color: 'var(--muted)' }}> · {row.role}</span>
                    </div>
                    {selectedRow && (
                      <div style={{ fontSize: 12, color: 'var(--muted)', marginTop: 3 }}>
                        {row.computer}
                      </div>
                    )}
                  </div>
                  {!selectedRow && (
                    <span style={{ fontSize: 13, color: 'var(--muted)' }}>{row.computer}</span>
                  )}
                  {!selectedRow && (
                    <span
                      style={{
                        fontSize: 13,
                        color:
                          row.doing === 'Nothing' || row.status === 'Offline'
                            ? 'var(--muted)'
                            : 'var(--text)',
                        whiteSpace: 'nowrap',
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                      }}
                    >
                      {row.doing}
                    </span>
                  )}
                  <div>
                    <StatusBadge word={row.status} />
                  </div>
                </button>
              );
            })}
          </div>
        </section>

        {/* 440px Agent Detail Side Panel BELOW the 64px header (Item #15) */}
        {selectedRow && (
          <aside
            className="m-panel"
            style={{
              width: 440,
              maxWidth: '100%',
              flex: 'none',
              borderLeft: '1px solid var(--rule)',
              background: 'var(--bg)',
              display: 'flex',
              flexDirection: 'column',
              minHeight: 0,
            }}
          >
            <div
              style={{
                padding: '18px 16px 14px 24px',
                borderBottom: '1px solid var(--rule)',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
              }}
            >
              <div>
                <h2 style={{ margin: 0, fontSize: 15, fontWeight: 500, lineHeight: 1.25 }}>
                  {selectedRow.name}
                </h2>
                <div className="r-mono" style={{ marginTop: 4 }}>
                  {selectedRow.role}
                </div>
              </div>
              <button
                type="button"
                className="m-icon"
                aria-label="Close agent panel"
                onClick={() => setSelectedAgentId(null)}
              >
                <X size={18} strokeWidth={1.6} />
              </button>
            </div>

            <div
              className="flex-1 overflow-y-auto"
              style={{ padding: '20px 24px', display: 'flex', flexDirection: 'column', gap: 18 }}
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                <StatusBadge word={selectedRow.status} />
                <span style={{ fontSize: 13, color: 'var(--muted)' }}>
                  {selectedRow.computer}
                  {selectedRow.agent?.last_seen_at
                    ? ` · checked in ${formatTimeAgoCompact(selectedRow.agent.last_seen_at)}`
                    : ''}
                </span>
              </div>

              {selectedRunning && (
                <div
                  style={{
                    border: '1.5px solid var(--rule)',
                    borderRadius: 20,
                    padding: '14px 16px',
                    display: 'flex',
                    alignItems: 'center',
                    gap: 14,
                  }}
                >
                  <RelayMark size={16} flip />
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <div style={{ fontSize: 14, fontWeight: 500, lineHeight: 1.3 }}>
                      {(() => {
                        const readable = getReadableStageSteps(selectedRunning.stage, formatShortDate);
                        return readable[readable.length - 1]?.text || selectedRunning.stage.title;
                      })()}
                    </div>
                    <div style={{ fontSize: 12, color: 'var(--muted)', marginTop: 2 }}>
                      {selectedRunning.project.title} · stage {selectedRunning.stage.position}
                      {selectedRunning.stage.started_at
                        ? ` · ${formatTimeAgoCompact(selectedRunning.stage.started_at)}`
                        : ''}
                    </div>
                    <div
                      className="m-prog"
                      style={{ marginTop: 10, '--from': '20%', '--to': '65%' } as React.CSSProperties}
                    >
                      <i />
                    </div>
                  </div>
                </div>
              )}

              {/* Assigned stages */}
              <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                <span className="r-mono">ASSIGNED</span>
                {selectedAssigned.length === 0 ? (
                  <p style={{ margin: 0, fontSize: 13, color: 'var(--muted)' }}>
                    No stages assigned right now.
                  </p>
                ) : (
                  <div
                    style={{
                      border: '1.5px solid var(--rule)',
                      borderRadius: 16,
                      overflow: 'hidden',
                    }}
                  >
                    {selectedAssigned.map(({ stage, project }, i) => (
                      <div
                        key={stage.id}
                        style={{
                          padding: '12px 14px',
                          borderBottom:
                            i === selectedAssigned.length - 1 ? 'none' : '1px solid var(--rule)',
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'space-between',
                          gap: 12,
                        }}
                      >
                        <div style={{ minWidth: 0 }}>
                          <div style={{ fontSize: 14 }}>{stage.title}</div>
                          <div style={{ fontSize: 12, color: 'var(--muted)', marginTop: 2 }}>
                            {project.title} · stage {stage.position}
                          </div>
                        </div>
                        <StatusBadge word={stageStateToWord(stage.state)} />
                      </div>
                    ))}
                  </div>
                )}
              </div>

              {/* Finished stages (Items #10 & #15) */}
              {selectedFinished.length > 0 && (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                  <span className="r-mono">FINISHED</span>
                  <div
                    style={{
                      border: '1.5px solid var(--rule)',
                      borderRadius: 16,
                      overflow: 'hidden',
                    }}
                  >
                    {selectedFinished.map(({ stage, project }, i) => {
                      const passedCount =
                        stage.reviews?.filter((r) => r.passed).length ||
                        (stage.review_status === 'passed' ? 1 : 0);
                      return (
                        <div
                          key={stage.id}
                          style={{
                            padding: '12px 14px',
                            borderBottom:
                              i === selectedFinished.length - 1 ? 'none' : '1px solid var(--rule)',
                            display: 'flex',
                            alignItems: 'center',
                            justifyContent: 'space-between',
                            gap: 12,
                          }}
                        >
                          <div style={{ minWidth: 0 }}>
                            <div style={{ fontSize: 14 }}>{stage.title}</div>
                            <div style={{ fontSize: 12, color: 'var(--muted)', marginTop: 2 }}>
                              {project.title}
                              {passedCount > 0
                                ? ` · ${passedCount} review${passedCount > 1 ? 's' : ''} passed`
                                : ''}
                            </div>
                          </div>
                          <span className="r-date">{formatShortDate(stage.completed_at)}</span>
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}
            </div>

            <footer
              style={{
                padding: '14px 24px',
                borderTop: '1px solid var(--rule)',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
              }}
            >
              <button
                type="button"
                onClick={() => onOpenChat(selectedRow.id)}
                className="r-btn-secondary"
              >
                <MessageSquare size={14} strokeWidth={1.6} />
                Chat with {selectedRow.name}
              </button>
              <button
                type="button"
                onClick={() => onOpenAgentSettings(selectedRow.id)}
                className="r-btn-quiet"
              >
                <Settings size={14} strokeWidth={1.6} />
                Settings
              </button>
            </footer>
          </aside>
        )}
      </div>
      )}

      <AddAgentDialog
        open={addAgentOpen}
        onClose={() => setAddAgentOpen(false)}
        onCreated={(agent, runOnOwnMac) => {
          setAddAgentOpen(false);
          onRefresh();
          onNotify(`${agent.name} added`);
          if (runOnOwnMac) {
            setConnectAgentId(agent.id);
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
    </div>
  );
}
