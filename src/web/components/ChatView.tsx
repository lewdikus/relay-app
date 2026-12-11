import React, { useEffect, useMemo, useRef, useState } from 'react';
import { ArrowUp, Folder, Inbox, MessageSquare, Mic, Paperclip, Plus, Square, X } from 'lucide-react';
import type { AgentRecord, ChatTurn, ProjectAttachment, ProjectWithStages } from '@shared/types';
import { api } from '../lib/api';
import { formatShortDate, InlineMarkdown, RelayMark, stripMarkdown } from './RelayPrimitives';

interface Props {
  agents: AgentRecord[];
  projects: ProjectWithStages[];
  chatSummaries: Record<string, { preview: string; updated_at: string }>;
  initialAgentId?: string | null;
  chatTick: number;
  onOpenProject: (projectId: string) => void;
  onOpenNeedsYou: () => void;
  onRefresh: () => void;
}

export function ChatView({
  agents,
  projects,
  chatSummaries,
  initialAgentId,
  chatTick,
  onOpenProject,
  onOpenNeedsYou,
  onRefresh,
}: Props) {
  const [selectedAgent, setSelectedAgent] = useState<string>(initialAgentId || 'orchestrator');
  const [turns, setTurns] = useState<ChatTurn[]>([]);
  const [prompt, setPrompt] = useState('');
  const [files, setFiles] = useState<ProjectAttachment[]>([]);
  const [sending, setSending] = useState(false);
  const [clearedAt, setClearedAt] = useState<Record<string, number>>({});
  const bottomRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (initialAgentId) setSelectedAgent(initialAgentId);
  }, [initialAgentId]);

  const loadTurns = async (agentId: string) => {
    try {
      const res = await api.listChatTurns(agentId);
      setTurns(res.turns);
    } catch {
      // ignore
    }
  };

  useEffect(() => {
    void loadTurns(selectedAgent);
  }, [selectedAgent, chatTick]);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [turns.length]);

  const roster = useMemo(
    () => [
      { id: 'orchestrator', name: 'Relay', role: 'Orchestrator' },
      ...agents.map((a) => ({ id: a.id, name: a.name, role: a.title })),
    ],
    [agents]
  );

  const activeEntry = roster.find((r) => r.id === selectedAgent) || roster[0];
  const visibleTurns = turns.filter(
    (t) => new Date(t.created_at).getTime() >= (clearedAt[selectedAgent] || 0)
  );

  const activeRunningProject = projects.find((p) => p.state === 'in_progress');
  const activeRunningStage = activeRunningProject?.stages.find((s) => s.state === 'running');

  const handleUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const uploaded = await api.uploadFile(file);
      setFiles((prev) => [...prev, uploaded]);
    } finally {
      e.target.value = '';
    }
  };

  const sendMessage = async (textToSend: string) => {
    const trimmed = textToSend.trim();
    if (!trimmed || sending) return;
    setPrompt('');
    setSending(true);
    try {
      await api.sendChatTurn(selectedAgent, { prompt: trimmed, files });
      setFiles([]);
      await loadTurns(selectedAgent);
      onRefresh();
    } finally {
      setSending(false);
    }
  };

  // Plain natural-language starter chips derived from the active agent's role
  const activeAgentRecord = agents.find((a) => a.id === selectedAgent);
  const activeRoleLower = `${activeEntry.role} ${activeAgentRecord?.specialty || ''}`.toLowerCase();
  const suggestedPrompts =
    selectedAgent === 'orchestrator'
      ? ['Where are our active projects at?', 'What is waiting on me right now?']
      : activeRoleLower.includes('design') || activeRoleLower.includes('brand')
        ? ['Export the latest icons as SVG', 'Check mobile spacing on the home page']
        : activeRoleLower.includes('dev') || activeRoleLower.includes('engineer')
          ? ['Run the mobile and desktop test suite', 'Check staging deployment status']
          : activeRoleLower.includes('market') || activeRoleLower.includes('copy')
            ? ['Draft three headline options for the hero', 'Summarize the launch schedule']
            : ['Give me a quick status summary', 'Check what is ready for review'];

  const hasText = Boolean(prompt.trim());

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
          justifyContent: 'space-between',
        }}
      >
        <h1 style={{ margin: 0, fontSize: 15, fontWeight: 500 }}>{activeEntry.name}</h1>
        <button
          type="button"
          onClick={() => setClearedAt((prev) => ({ ...prev, [selectedAgent]: Date.now() }))}
          className="r-btn-secondary"
        >
          <Plus size={14} strokeWidth={1.7} />
          New chat
        </button>
      </header>

      <div className="flex-1 min-h-0 flex flex-col md:flex-row">
        {/* Agent list rail (Item #17: last message preview + normal-case mono time) */}
        <aside
          style={{
            width: 248,
            flex: 'none',
            borderRight: '1px solid var(--rule)',
            padding: 10,
            display: 'flex',
            flexDirection: 'column',
            gap: 2,
          }}
          className="overflow-y-auto"
        >
          {roster.map((entry) => {
            const active = selectedAgent === entry.id;
            const summary = chatSummaries[entry.id];
            return (
              <button
                key={entry.id}
                type="button"
                onClick={() => setSelectedAgent(entry.id)}
                className="m-row text-left"
                style={{
                  padding: '10px 12px',
                  borderRadius: 14,
                  background: active ? 'var(--active)' : 'transparent',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 3,
                  lineHeight: 1.25,
                }}
              >
                <div style={{ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: 8 }}>
                  <span style={{ fontSize: 14, color: 'var(--text)' }}>{entry.name}</span>
                  {summary?.updated_at && (
                    <span className="r-date">{formatShortDate(summary.updated_at)}</span>
                  )}
                </div>
                <span
                  style={{
                    fontSize: 12,
                    color: 'var(--muted)',
                    whiteSpace: 'nowrap',
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                  }}
                >
                  {summary?.preview || 'No messages yet'}
                </span>
              </button>
            );
          })}
        </aside>

        {/* Conversation pane */}
        <section className="flex-1 min-w-0 flex flex-col min-h-0 relative">
          <div
            className="flex-1 overflow-y-auto"
            style={{
              padding: '28px 32px 120px',
              display: 'flex',
              flexDirection: 'column',
              alignItems: 'center',
            }}
          >
            <div style={{ width: '100%', maxWidth: 720, display: 'flex', flexDirection: 'column', gap: 22 }}>
              {visibleTurns.length === 0 ? (
                /* Chat-Empty.png (Item #17) */
                <div style={{ paddingTop: 96, textAlign: 'center', maxWidth: 460, margin: '0 auto' }}>
                  <h2 style={{ margin: 0, fontSize: 20, fontWeight: 500, color: 'var(--text)' }}>
                    {selectedAgent === 'orchestrator'
                      ? 'Ask Relay'
                      : `Ask ${activeEntry.name} directly`}
                  </h2>
                  <p style={{ margin: '10px 0 0', fontSize: 14, lineHeight: 1.5, color: 'var(--muted)' }}>
                    {selectedAgent === 'orchestrator'
                      ? 'Check on active projects, ask what needs you, or talk through new work.'
                      : `Use this for quick changes to ${activeEntry.name}’s work. Ask Relay for new work so it lands in a project.`}
                  </p>
                  <div
                    style={{
                      marginTop: 20,
                      display: 'flex',
                      flexWrap: 'wrap',
                      justifyContent: 'center',
                      gap: 10,
                    }}
                  >
                    {suggestedPrompts.map((s) => (
                      <button
                        key={s}
                        type="button"
                        onClick={() => void sendMessage(s)}
                        className="r-chip"
                      >
                        <MessageSquare size={13} strokeWidth={1.6} style={{ color: 'var(--muted)' }} />
                        {s}
                      </button>
                    ))}
                  </div>
                </div>
              ) : (
                visibleTurns.map((turn) => (
                  <div key={turn.id} style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
                    {/* User bubble */}
                    <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
                      <div
                        style={{
                          maxWidth: '75%',
                          background: 'var(--active)',
                          borderRadius: 20,
                          padding: '10px 16px',
                          fontSize: 14,
                          lineHeight: 1.45,
                        }}
                      >
                        {turn.prompt}
                      </div>
                    </div>

                    {/* Agent reply */}
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                      {turn.status === 'running' || turn.status === 'queued' ? (
                        <div style={{ display: 'flex', alignItems: 'center', gap: 10, fontSize: 14, color: 'var(--muted)' }}>
                          <RelayMark size={14} flip />
                          <span>{turn.status === 'queued' ? 'Queued…' : 'Thinking…'}</span>
                          <button
                            type="button"
                            onClick={() =>
                              api.cancelChatTurn(turn.id).then(() => loadTurns(selectedAgent))
                            }
                            className="r-btn-quiet"
                          >
                            <Square size={12} />
                            Stop
                          </button>
                        </div>
                      ) : (
                        <>
                          {(turn.reply || 'No reply.')
                            .split('\n\n')
                            .filter(Boolean)
                            .map((para, idx) => (
                              <p
                                key={idx}
                                className="m-line"
                                style={{
                                  margin: 0,
                                  fontSize: 15,
                                  lineHeight: 1.55,
                                  whiteSpace: 'pre-wrap',
                                  animationDelay: `${idx * 90}ms`,
                                }}
                              >
                                <InlineMarkdown text={para} />
                              </p>
                            ))}

                          {selectedAgent === 'orchestrator' && projects.length > 0 && (
                            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginTop: 2 }}>
                              {projects.slice(0, 2).map((p, idx) => (
                                <button
                                  key={p.id}
                                  type="button"
                                  onClick={() => onOpenProject(p.id)}
                                  className="r-chip m-chip"
                                  style={{ animationDelay: `${idx * 70}ms` }}
                                >
                                  <Folder size={13} strokeWidth={1.6} />
                                  {p.title}
                                </button>
                              ))}
                              <button
                                type="button"
                                onClick={onOpenNeedsYou}
                                className="r-chip m-chip"
                                style={{ animationDelay: '140ms' }}
                              >
                                <Inbox size={13} strokeWidth={1.6} />
                                Needs you
                              </button>
                            </div>
                          )}
                        </>
                      )}
                      <span className="r-date">{formatShortDate(turn.updated_at)}</span>
                    </div>
                  </div>
                ))
              )}

              {/* Live working pill */}
              {activeRunningProject && activeRunningStage && (
                <div style={{ display: 'flex', justifyContent: 'center', marginTop: 8 }}>
                  <button
                    type="button"
                    onClick={() => onOpenProject(activeRunningProject.id)}
                    style={{
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: 10,
                      border: '1.5px solid var(--rule)',
                      borderRadius: 20,
                      padding: '8px 16px',
                      fontSize: 13,
                    }}
                  >
                    <RelayMark size={14} flip />
                    <span className="r-mono">
                      STAGE {activeRunningStage.position} OF {activeRunningProject.stages.length}
                    </span>
                    <span style={{ color: 'var(--muted)' }}>
                      {stripMarkdown(activeRunningStage.title)}
                    </span>
                  </button>
                </div>
              )}

              <div ref={bottomRef} />
            </div>
          </div>

          {/* Floating 720px pill composer (Item #17: Mic turns into Send when there is text) */}
          <div
            style={{
              position: 'absolute',
              bottom: 20,
              left: 0,
              right: 0,
              padding: '0 24px',
              display: 'flex',
              flexDirection: 'column',
              alignItems: 'center',
              pointerEvents: 'none',
            }}
          >
            {files.length > 0 && (
              <div
                style={{
                  width: '100%',
                  maxWidth: 720,
                  marginBottom: 8,
                  display: 'flex',
                  gap: 6,
                  pointerEvents: 'auto',
                }}
              >
                {files.map((f) => (
                  <span key={f.id} className="r-chip" style={{ background: 'var(--raised)' }}>
                    {f.name}
                    <button
                      type="button"
                      onClick={() => setFiles((p) => p.filter((x) => x.id !== f.id))}
                    >
                      <X size={12} />
                    </button>
                  </span>
                ))}
              </div>
            )}
            <form
              onSubmit={(e) => {
                e.preventDefault();
                void sendMessage(prompt);
              }}
              style={{
                width: '100%',
                maxWidth: 720,
                height: 52,
                borderRadius: 26,
                border: '1.5px solid var(--field)',
                background: 'var(--bg)',
                padding: '0 8px 0 14px',
                display: 'flex',
                alignItems: 'center',
                gap: 10,
                pointerEvents: 'auto',
              }}
            >
              <label
                className="m-icon"
                style={{ cursor: 'pointer' }}
                aria-label="Attach file"
              >
                <Paperclip size={17} strokeWidth={1.6} />
                <input type="file" className="hidden" onChange={handleUpload} />
              </label>
              <input
                type="text"
                value={prompt}
                onChange={(e) => setPrompt(e.target.value)}
                placeholder={`Ask ${activeEntry.name}`}
                style={{
                  flex: 1,
                  minWidth: 0,
                  background: 'transparent',
                  border: 0,
                  outline: 'none',
                  fontSize: 14,
                  color: 'var(--text)',
                }}
              />
              {hasText ? (
                <button
                  type="submit"
                  disabled={sending}
                  aria-label="Send"
                  style={{
                    width: 34,
                    height: 34,
                    borderRadius: 17,
                    background: 'var(--text)',
                    color: 'var(--on-primary)',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    opacity: sending ? 0.45 : 1,
                  }}
                >
                  <ArrowUp size={17} strokeWidth={2} />
                </button>
              ) : (
                <button
                  type="button"
                  aria-label="Voice input"
                  title="Voice input"
                  style={{
                    width: 34,
                    height: 34,
                    borderRadius: 17,
                    background: 'var(--text)',
                    color: 'var(--on-primary)',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                  }}
                >
                  <Mic size={16} strokeWidth={1.9} />
                </button>
              )}
            </form>
          </div>
        </section>
      </div>
    </div>
  );
}
