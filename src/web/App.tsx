import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  Bot,
  Folder,
  Inbox,
  Layers,
  Menu,
  MessageSquare,
  Monitor,
  Plus,
  Search,
  Settings,
  X,
} from 'lucide-react';
import type { AppearanceMode } from '@shared/types';
import { api, type BootstrapPayload } from './lib/api';
import { ProjectsView } from './components/ProjectsView';
import { NeedsYouView } from './components/NeedsYouView';
import { AgentsView } from './components/AgentsView';
import { ChatView } from './components/ChatView';
import { StudioView } from './components/StudioView';
import { SettingsView, type SettingsTab } from './components/SettingsView';
import { NewProjectDrawer } from './components/NewProjectDrawer';
import { RelayMark, ToastHost, type ToastItem } from './components/RelayPrimitives';

type NavTab = 'projects' | 'needs-you' | 'agents' | 'chat' | 'studio' | 'settings';

function applyAppearance(mode: AppearanceMode): void {
  const root = document.documentElement;
  if (mode === 'light') {
    root.setAttribute('data-theme', 'light');
  } else if (mode === 'dark') {
    root.removeAttribute('data-theme');
  } else {
    const prefersLight = window.matchMedia('(prefers-color-scheme: light)').matches;
    if (prefersLight) root.setAttribute('data-theme', 'light');
    else root.removeAttribute('data-theme');
  }
}

export function App() {
  const [data, setData] = useState<BootstrapPayload | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [tab, setTab] = useState<NavTab>('projects');
  const [settingsTab, setSettingsTab] = useState<SettingsTab>('general');
  const [settingsAgentId, setSettingsAgentId] = useState<string | null>(null);
  const [selectedProjectId, setSelectedProjectId] = useState<string | null>(null);
  const [needsYouItemId, setNeedsYouItemId] = useState<string | null>(null);
  const [chatAgentId, setChatAgentId] = useState<string | null>(null);
  const [newProjectOpen, setNewProjectOpen] = useState(false);
  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [chatTick, setChatTick] = useState(0);
  const [toast, setToast] = useState<ToastItem | null>(null);
  const searchRef = useRef<HTMLInputElement | null>(null);

  const notify = useCallback(
    (message: string, undo?: { label?: string; onUndo: () => void }) => {
      setToast({
        id: Date.now(),
        message,
        undoLabel: undo?.label,
        onUndo: undo?.onUndo,
      });
    },
    []
  );

  const load = useCallback(async () => {
    try {
      const payload = await api.bootstrap();
      setData(payload);
      setError(null);
      applyAppearance(payload.settings.appearance || 'dark');
      setSelectedProjectId((prev) =>
        prev && payload.projects.some((p) => p.id === prev)
          ? prev
          : payload.projects[0]?.id || null
      );
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  // Global keyboard shortcuts: ⌘F (search), ⌘, (Settings)
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'f') {
        e.preventDefault();
        searchRef.current?.focus();
      } else if ((e.metaKey || e.ctrlKey) && e.key === ',') {
        e.preventDefault();
        setSettingsAgentId(null);
        setSettingsTab('general');
        setTab('settings');
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  // Native Mac app hooks (Relay.app menus & shortcuts)
  useEffect(() => {
    const win = window as unknown as {
      RelayMac?: {
        navigate: (nextTab: NavTab) => void;
        newProject: () => void;
        search: () => void;
      };
    };
    win.RelayMac = {
      navigate: (nextTab: NavTab) => {
        setTab(nextTab);
        setMobileNavOpen(false);
      },
      newProject: () => {
        setNewProjectOpen(true);
      },
      search: () => {
        setTab('projects');
        setTimeout(() => searchRef.current?.focus(), 20);
      },
    };
    return () => {
      delete win.RelayMac;
    };
  }, []);

  // Relay.app: make the entire 64px top bar draggable anywhere that isn't a control
  useEffect(() => {
    const win = window as unknown as {
      __RELAY_MAC__?: boolean;
      __TAURI__?: {
        window?: {
          getCurrentWindow?: () => { startDragging: () => Promise<void> };
        };
      };
    };
    if (!win.__RELAY_MAC__) return;

    const NOT_DRAG =
      'a,button,input,select,textarea,label,summary,[role="button"],[role="switch"],[role="tab"],[role="link"],[role="menuitem"],[role="option"],[role="checkbox"],[contenteditable],[role="dialog"]';

    const onMouseDown = (e: MouseEvent) => {
      if (e.button !== 0 || e.detail > 1) return;
      if (e.clientY >= 64) return;
      if (e.target instanceof Element && e.target.closest(NOT_DRAG)) return;
      if (document.querySelector('[role="dialog"]')) return;
      try {
        const current = win.__TAURI__?.window?.getCurrentWindow?.();
        if (current) {
          e.preventDefault();
          void current.startDragging().catch(() => {});
        }
      } catch {
        // ignore
      }
    };

    document.addEventListener('mousedown', onMouseDown);
    return () => document.removeEventListener('mousedown', onMouseDown);
  }, []);

  // Live SSE updates + wake/reconnect refresh (keeps iPad Safari & PWA fresh after sleep)
  useEffect(() => {
    let es: EventSource | null = null;
    let reconnectTimer: number | null = null;
    let disposed = false;
    let hasConnectedOnce = false;

    const connectSse = () => {
      if (disposed) return;
      if (es) {
        try {
          es.close();
        } catch {
          // ignore
        }
        es = null;
      }
      const next = new EventSource('/api/events');
      es = next;

      next.onopen = () => {
        if (hasConnectedOnce) {
          void load();
        }
        hasConnectedOnce = true;
      };

      next.onmessage = (ev) => {
        try {
          const msg = JSON.parse(ev.data);
          if (msg.type === 'turn.event') {
            setChatTick((t) => t + 1);
          }
          if (msg.type !== 'connected') {
            void load();
          }
        } catch {
          // ignore
        }
      };

      next.onerror = () => {
        if (disposed) return;
        try {
          next.close();
        } catch {
          // ignore
        }
        if (es === next) es = null;
        if (reconnectTimer) window.clearTimeout(reconnectTimer);
        reconnectTimer = window.setTimeout(() => {
          reconnectTimer = null;
          if (!disposed && document.visibilityState !== 'hidden') {
            connectSse();
          }
        }, 2500);
      };
    };

    const refreshOnWake = () => {
      if (disposed || document.visibilityState === 'hidden') return;
      void load();
      if (!es || es.readyState !== EventSource.OPEN) {
        connectSse();
      }
    };

    connectSse();
    document.addEventListener('visibilitychange', refreshOnWake);
    window.addEventListener('focus', refreshOnWake);
    window.addEventListener('pageshow', refreshOnWake);
    window.addEventListener('online', refreshOnWake);
    const heartbeat = window.setInterval(() => {
      if (!disposed && document.visibilityState === 'visible') {
        void load();
      }
    }, 30_000);

    return () => {
      disposed = true;
      if (reconnectTimer) window.clearTimeout(reconnectTimer);
      window.clearInterval(heartbeat);
      document.removeEventListener('visibilitychange', refreshOnWake);
      window.removeEventListener('focus', refreshOnWake);
      window.removeEventListener('pageshow', refreshOnWake);
      window.removeEventListener('online', refreshOnWake);
      if (es) {
        try {
          es.close();
        } catch {
          // ignore
        }
      }
    };
  }, [load]);

  if (loading && !data) {
    return (
      <div
        className="flex h-full items-center justify-center"
        style={{ background: 'var(--bg)', color: 'var(--muted)', fontSize: 14 }}
      >
        Loading Relay…
      </div>
    );
  }

  if (error && !data) {
    return (
      <div
        className="flex h-full items-center justify-center p-6"
        style={{ background: 'var(--bg)', color: 'var(--text)' }}
      >
        <div
          style={{
            maxWidth: 400,
            border: '1.5px solid var(--rule)',
            borderRadius: 24,
            padding: 24,
            display: 'flex',
            flexDirection: 'column',
            gap: 12,
          }}
        >
          <h1 style={{ margin: 0, fontSize: 16, fontWeight: 500 }}>Studio hub offline</h1>
          <p style={{ margin: 0, fontSize: 13, color: 'var(--muted)' }}>{error}</p>
          <div>
            <button type="button" onClick={() => void load()} className="r-btn-primary">
              Try again
            </button>
          </div>
        </div>
      </div>
    );
  }

  const isMacApp = Boolean((window as unknown as { __RELAY_MAC__?: boolean }).__RELAY_MAC__);
  const state = data!;
  const waitingCount = state.items.filter((i) => i.state === 'waiting').length;
  const offlineCount = state.agents.filter((a) => a.status === 'offline' && !a.run_on_hub).length;
  const recentProjects = state.projects.slice(0, 6);

  const navItems: Array<{
    id: Exclude<NavTab, 'settings'>;
    label: string;
    icon: React.ComponentType<{ size?: number; strokeWidth?: number }>;
    badge?: number;
  }> = [
    { id: 'projects', label: 'Projects', icon: Folder },
    { id: 'needs-you', label: 'Needs you', icon: Inbox, badge: waitingCount || undefined },
    { id: 'agents', label: 'Agents', icon: Bot },
    { id: 'chat', label: 'Chat', icon: MessageSquare },
    { id: 'studio', label: 'Studio', icon: Layers },
  ];

  return (
    <div
      className="flex h-full min-h-0 flex-col md:flex-row"
      style={{ background: 'var(--bg)', color: 'var(--text)', overflow: 'hidden' }}
    >
      {/* Mobile Header */}
      <header
        className="flex md:hidden items-center justify-between px-4 py-3 shrink-0"
        style={{ background: 'var(--sidebar)', borderBottom: '1px solid var(--rule)' }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
          <button
            type="button"
            className="m-icon"
            aria-label="Open menu"
            onClick={() => setMobileNavOpen((v) => !v)}
          >
            {mobileNavOpen ? <X size={18} /> : <Menu size={18} />}
          </button>
          <RelayMark size={15} />
          <span
            style={{
              fontFamily: 'var(--font-mono)',
              letterSpacing: '0.04em',
              fontSize: 13,
            }}
          >
            RELAY
          </span>
        </div>
        <button
          type="button"
          onClick={() => setNewProjectOpen(true)}
          className="r-btn-primary"
        >
          <Plus size={14} />
          New project
        </button>
      </header>

      {/* Left Sidebar (exact 248px Yueh/Relay spec) */}
      <aside
        className={`${
          mobileNavOpen ? 'fixed inset-y-0 left-0 z-40 flex' : 'hidden'
        } md:static md:flex flex-col shrink-0`}
        style={{
          width: 248,
          height: '100%',
          background: 'var(--sidebar)',
          borderRight: '1px solid var(--rule)',
          padding: '18px 12px 14px',
        }}
      >
        {/* Window dots (hidden inside Relay.app where real macOS traffic lights sit) */}
        <div
          data-tauri-drag-region={isMacApp ? '' : undefined}
          style={{ padding: '0 8px 22px' }}
        >
          <div
            aria-hidden="true"
            data-tauri-drag-region={isMacApp ? '' : undefined}
            style={{ display: 'flex', gap: 8, height: 12 }}
          >
            {!isMacApp && (
              <>
                <span style={{ width: 12, height: 12, borderRadius: 6, background: 'var(--dot-idle)' }} />
                <span style={{ width: 12, height: 12, borderRadius: 6, background: 'var(--dot-idle)' }} />
                <span style={{ width: 12, height: 12, borderRadius: 6, background: 'var(--dot-idle)' }} />
              </>
            )}
          </div>
        </div>

        {/* Relay hourglass mark + RELAY mono */}
        <div
          data-tauri-drag-region={isMacApp ? '' : undefined}
          style={{ display: 'flex', alignItems: 'center', padding: '0 8px 0 12px', minHeight: 32 }}
        >
          <span
            role="img"
            aria-label="Relay"
            style={{ display: 'flex', alignItems: 'center', gap: 8 }}
          >
            <RelayMark size={16} />
            <span
              className="lbl"
              style={{
                fontFamily: 'var(--font-mono)',
                letterSpacing: '0.04em',
                fontSize: 13,
                color: 'var(--text)',
              }}
            >
              RELAY
            </span>
          </span>
        </div>

        {/* Search input (36px, ⌘F) */}
        <label
          style={{
            margin: '18px 0 14px',
            height: 36,
            borderRadius: 10,
            border: '1.5px solid var(--field)',
            display: 'flex',
            alignItems: 'center',
            gap: 8,
            padding: '0 10px',
            color: 'var(--quiet)',
          }}
        >
          <Search size={15} strokeWidth={1.6} style={{ flex: 'none' }} />
          <input
            ref={searchRef}
            type="text"
            value={searchQuery}
            onChange={(e) => {
              setSearchQuery(e.target.value);
              if (tab !== 'projects') setTab('projects');
            }}
            placeholder="Search projects and chats"
            style={{
              flex: 1,
              minWidth: 0,
              background: 'transparent',
              border: 0,
              outline: 'none',
              fontSize: 13,
              color: 'var(--text)',
            }}
          />
          <kbd
            className="r-mono"
            style={{
              border: '1px solid var(--rule)',
              borderRadius: 6,
              padding: '2px 5px',
              display: 'inline-flex',
              alignItems: 'center',
              justifyContent: 'center',
              height: 20,
            }}
          >
            <span className="lbl">⌘F</span>
          </kbd>
        </label>

        {/* Primary nav */}
        <nav aria-label="Main" style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
          {navItems.map(({ id, label, icon: Icon, badge }) => {
            const active = tab === id;
            return (
              <button
                key={id}
                type="button"
                onClick={() => {
                  setTab(id);
                  setMobileNavOpen(false);
                }}
                className="m-row text-left"
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: 12,
                  height: 32,
                  padding: '0 12px',
                  borderRadius: 8,
                  background: active ? 'var(--active)' : 'transparent',
                  color: active ? 'var(--text)' : 'var(--muted)',
                  fontSize: 14,
                }}
              >
                <Icon size={18} strokeWidth={active ? 1.9 : 1.6} />
                <span
                  className="lbl-clip"
                  style={{
                    flex: 1,
                    minWidth: 0,
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                    whiteSpace: 'nowrap',
                  }}
                >
                  {label}
                </span>
                {badge !== undefined && (
                  <span className="r-mono lbl" style={{ color: 'var(--blue)' }}>
                    {badge}
                  </span>
                )}
              </button>
            );
          })}
        </nav>

        {/* Recent projects */}
        {recentProjects.length > 0 && (
          <>
            <div style={{ padding: '22px 12px 6px' }}>
              <span className="r-mono">PROJECTS</span>
            </div>
            <nav
              aria-label="Recent projects"
              style={{ display: 'flex', flexDirection: 'column', gap: 2, overflowY: 'auto' }}
            >
              {recentProjects.map((p) => {
                const hasWait = state.items.some(
                  (it) => it.state === 'waiting' && it.project_id === p.id
                );
                const isWaiting =
                  hasWait || p.state === 'brief_review' || p.state === 'waiting_approval';
                const isActivelyRunning =
                  !isWaiting &&
                  (p.state === 'in_progress' || p.state === 'planning' || p.state === 'intake');
                const isPaused = p.state === 'paused';
                const isFailed = p.state === 'failed';
                return (
                  <button
                    key={p.id}
                    type="button"
                    title={p.title}
                    onClick={() => {
                      setSelectedProjectId(p.id);
                      setTab('projects');
                      setMobileNavOpen(false);
                    }}
                    className="m-row text-left"
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      gap: 10,
                      height: 32,
                      padding: '0 12px',
                      borderRadius: 8,
                      color: 'var(--muted)',
                      fontSize: 14,
                    }}
                  >
                    <span
                      aria-hidden="true"
                      className={isActivelyRunning ? 'm-live' : undefined}
                      style={{
                        width: 8,
                        height: 8,
                        borderRadius: 4,
                        background: isWaiting
                          ? 'var(--blue)'
                          : isActivelyRunning
                            ? 'var(--green)'
                            : isFailed
                              ? 'var(--red)'
                              : isPaused
                                ? 'transparent'
                                : 'var(--grey-dot)',
                        border: isPaused ? '1.5px solid var(--grey-dot)' : 'none',
                        flex: 'none',
                      }}
                    />
                    <span
                      style={{
                        flex: 1,
                        minWidth: 0,
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                        whiteSpace: 'nowrap',
                      }}
                    >
                      {p.title}
                    </span>
                  </button>
                );
              })}
            </nav>
          </>
        )}

        <div style={{ flex: 1 }} />

        {/* Footer: Studio hub · this Mac + Settings gear */}
        <div
          style={{
            borderTop: '1px solid var(--rule)',
            margin: '8px -12px 0',
            padding: '12px 20px 0',
            display: 'flex',
            alignItems: 'center',
            gap: 10,
          }}
        >
          <Monitor size={18} strokeWidth={1.5} style={{ color: 'var(--muted)', flex: 'none' }} />
          <div style={{ flex: 1, minWidth: 0 }}>
            <div
              style={{
                fontSize: 13,
                whiteSpace: 'nowrap',
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                lineHeight: 1.25,
              }}
            >
              Studio hub · this Mac
            </div>
            <span style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 3 }}>
              <span
                aria-hidden="true"
                style={{
                  width: 8,
                  height: 8,
                  borderRadius: 4,
                  background: 'var(--green)',
                  flex: 'none',
                }}
              />
              <span className="r-mono" style={{ color: 'var(--muted)' }}>
                ONLINE
              </span>
            </span>
            {offlineCount > 0 && (
              <span style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 3 }}>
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
                <span className="r-mono" style={{ color: 'var(--red)' }}>
                  {offlineCount} {offlineCount === 1 ? 'AGENT' : 'AGENTS'} OFFLINE
                </span>
              </span>
            )}
          </div>
          <button
            type="button"
            aria-label="Settings"
            title="Settings (⌘,)"
            onClick={() => {
              setSettingsTab('general');
              setTab('settings');
              setMobileNavOpen(false);
            }}
            className="m-icon"
            style={{
              background: tab === 'settings' ? 'var(--active)' : 'transparent',
              color: tab === 'settings' ? 'var(--text)' : 'var(--muted)',
            }}
          >
            <Settings size={18} strokeWidth={1.5} />
          </button>
        </div>
      </aside>

      {mobileNavOpen && (
        <div
          className="fixed inset-0 z-30 md:hidden"
          style={{ background: 'var(--scrim)' }}
          onClick={() => setMobileNavOpen(false)}
        />
      )}

      {/* Main Content Surface */}
      <main className="flex-1 min-w-0 min-h-0 flex flex-col">
        {tab === 'projects' && (
          <ProjectsView
            projects={state.projects}
            agents={state.agents}
            items={state.items}
            activity={state.activity}
            haceStatus={state.haceStatus}
            haceReviews={state.haceReviews || []}
            searchQuery={searchQuery}
            selectedProjectId={selectedProjectId}
            onSelectProject={setSelectedProjectId}
            onOpenNew={() => setNewProjectOpen(true)}
            onOpenNeedsYouItem={(itemId) => {
              setNeedsYouItemId(itemId);
              setTab('needs-you');
            }}
            onNotify={notify}
            onRefresh={() => void load()}
          />
        )}

        {tab === 'needs-you' && (
          <NeedsYouView
            items={state.items}
            projects={state.projects}
            agents={state.agents}
            initialItemId={needsYouItemId}
            onOpenProject={(id) => {
              setSelectedProjectId(id);
              setTab('projects');
            }}
            onEditProjectBrief={(id) => {
              setSelectedProjectId(id);
              setTab('projects');
            }}
            onNotify={notify}
            onRefresh={() => void load()}
          />
        )}

        {tab === 'agents' && (
          <AgentsView
            agents={state.agents}
            projects={state.projects}
            items={state.items}
            hubAddress={state.networkAddresses[0] || state.hubHost}
            hubPort={state.hubPort}
            onOpenChat={(agentId) => {
              setChatAgentId(agentId);
              setTab('chat');
            }}
            onOpenAgentSettings={(agentId) => {
              setSettingsAgentId(agentId);
              setSettingsTab('agents');
              setTab('settings');
            }}
            onNotify={notify}
            onRefresh={() => void load()}
          />
        )}

        {tab === 'chat' && (
          <ChatView
            agents={state.agents}
            projects={state.projects}
            chatSummaries={state.chatSummaries || {}}
            initialAgentId={chatAgentId}
            chatTick={chatTick}
            onOpenProject={(id) => {
              setSelectedProjectId(id);
              setTab('projects');
            }}
            onOpenNeedsYou={() => setTab('needs-you')}
            onRefresh={() => void load()}
          />
        )}

        {tab === 'studio' && (
          <StudioView
            projects={state.projects}
            rules={state.rules || []}
            metaProposals={state.metaProposals || []}
            templates={state.templates || []}
            schedules={state.schedules || []}
            onOpenProject={(id) => {
              setSelectedProjectId(id);
              setTab('projects');
            }}
            onOpenNeedsYouItem={(itemId) => {
              setNeedsYouItemId(itemId);
              setTab('needs-you');
            }}
            onNotify={notify}
            onRefresh={() => void load()}
          />
        )}

        {tab === 'settings' && (
          <SettingsView
            settings={state.settings}
            cliProviders={state.cliProviders || []}
            agents={state.agents}
            projects={state.projects}
            apiKeys={state.apiKeys}
            webhooks={state.webhooks}
            haceStatus={state.haceStatus}
            hubAddress={state.networkAddresses[0] || state.hubHost}
            hubPort={state.hubPort}
            initialTab={settingsTab}
            initialAgentId={settingsAgentId}
            onChangeAppearance={applyAppearance}
            onNotify={notify}
            onRefresh={() => void load()}
          />
        )}
      </main>

      <NewProjectDrawer
        open={newProjectOpen}
        agents={state.agents}
        templates={state.templates || []}
        defaultReviewerEmail={state.settings.hace_default_reviewer_email || 'luke@joinamply.com'}
        onClose={() => setNewProjectOpen(false)}
        onCreated={(proj) => {
          setSelectedProjectId(proj.id);
          if (proj.state === 'brief_review') {
            const briefItem = proj.items?.find((i) => i.state === 'waiting');
            if (briefItem) setNeedsYouItemId(briefItem.id);
            setTab('needs-you');
          } else {
            setTab('projects');
          }
          notify('Brief drafted');
          void load();
        }}
      />

      <ToastHost toast={toast} onDismiss={() => setToast(null)} />
    </div>
  );
}
