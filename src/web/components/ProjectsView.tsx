import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Check,
  ChevronLeft,
  Copy,
  Cpu,
  Edit3,
  ExternalLink,
  FileText,
  Folder,
  MoreHorizontal,
  Pause,
  Play,
  Plus,
  RefreshCw,
  Send,
  ShieldCheck,
  Trash2,
  UserCheck,
  X,
} from 'lucide-react';
import type {
  ActivityEvent,
  AgentRecord,
  HaceReviewRecord,
  HaceStatusInfo,
  NeedsYouItem,
  ProjectBrief,
  ProjectWithStages,
  StageRecord,
} from '@shared/types';
import { api, type DeliverableFile } from '../lib/api';
import { getReadableStageSteps } from '../utils/steps';
import { DeliverableIcon, FilePreviewModal } from './FilePreviewModal';
import { STAGE_MODEL_OPTIONS, formatFriendlyModel } from './AgentDialogs';
import {
  agentDisplayName,
  ConfirmDialog,
  formatShortDate,
  InlineMarkdown,
  RelayMark,
  RichTextField,
  stageStateToWord,
  StatusBadge,
  stripMarkdown,
  ToggleSwitch,
} from './RelayPrimitives';

interface Props {
  projects: ProjectWithStages[];
  agents: AgentRecord[];
  items: NeedsYouItem[];
  activity: ActivityEvent[];
  haceStatus?: HaceStatusInfo;
  haceReviews?: HaceReviewRecord[];
  searchQuery: string;
  selectedProjectId: string | null;
  onSelectProject: (id: string) => void;
  onOpenNew: () => void;
  onOpenNeedsYouItem: (itemId: string) => void;
  onNotify: (message: string, undo?: { label?: string; onUndo: () => void }) => void;
  onRefresh: () => void;
}

function bulletsToHtml(items: string[]): string {
  if (!items || items.length === 0) return '<ul><li></li></ul>';
  return `<ul>${items.map((i) => `<li>${escapeHtml(i)}</li>`).join('')}</ul>`;
}

function htmlToBullets(html: string): string[] {
  const div = document.createElement('div');
  div.innerHTML = html;
  const lis = Array.from(div.querySelectorAll('li'))
    .map((el) => el.textContent?.trim() || '')
    .filter(Boolean);
  if (lis.length > 0) return lis;
  return (div.textContent || '')
    .split('\n')
    .map((s) => s.trim())
    .filter(Boolean);
}

function escapeHtml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

export function ProjectsView({
  projects,
  agents,
  items,
  activity,
  haceStatus,
  haceReviews = [],
  searchQuery,
  selectedProjectId,
  onSelectProject,
  onOpenNew,
  onOpenNeedsYouItem,
  onNotify,
  onRefresh,
}: Props) {
  const [showAllDone, setShowAllDone] = useState(false);
  const [openStageId, setOpenStageId] = useState<string | null>(null);
  const [editingBrief, setEditingBrief] = useState(false);
  const [briefSummary, setBriefSummary] = useState('');
  const [briefReqHtml, setBriefReqHtml] = useState('');
  const [briefDoneHtml, setBriefDoneHtml] = useState('');
  const [addingStage, setAddingStage] = useState(false);
  const defaultOwner = agents[0]?.id || 'orchestrator';
  const [newStage, setNewStage] = useState({
    title: '',
    owner: defaultOwner,
    description: '',
    requires_approval: false,
  });

  // Menus & confirm dialogs
  const [projectMenuOpen, setProjectMenuOpen] = useState(false);
  const [stageMenuMode, setStageMenuMode] = useState<'closed' | 'main' | 'agent' | 'model'>('closed');
  const [showRawLog, setShowRawLog] = useState(false);
  const [confirmDeleteProject, setConfirmDeleteProject] = useState(false);
  const [confirmRemoveStage, setConfirmRemoveStage] = useState<StageRecord | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const addStageRef = useRef<HTMLFormElement | null>(null);
  const addStageInputRef = useRef<HTMLInputElement | null>(null);

  // Item #19: Scroll inline Add stage form into view and focus Stage name
  useEffect(() => {
    if (addingStage) {
      requestAnimationFrame(() => {
        addStageRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
        addStageInputRef.current?.focus();
      });
    }
  }, [addingStage]);

  const filtered = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return projects;
    return projects.filter(
      (p) =>
        p.title.toLowerCase().includes(q) ||
        p.client.toLowerCase().includes(q) ||
        p.direction.toLowerCase().includes(q)
    );
  }, [projects, searchQuery]);

  const runningProjects = useMemo(
    () => filtered.filter((p) => p.state !== 'completed'),
    [filtered]
  );
  const doneProjects = useMemo(
    () => filtered.filter((p) => p.state === 'completed'),
    [filtered]
  );
  const visibleDone = showAllDone ? doneProjects : doneProjects.slice(0, 5);
  const hiddenDoneCount = Math.max(0, doneProjects.length - visibleDone.length);

  const selected =
    projects.find((p) => p.id === selectedProjectId) ||
    runningProjects[0] ||
    doneProjects[0] ||
    null;

  const openStage = useMemo(
    () => selected?.stages.find((s) => s.id === openStageId) || null,
    [selected, openStageId]
  );

  const [projectFiles, setProjectFiles] = useState<DeliverableFile[]>([]);
  const [stageFiles, setStageFiles] = useState<DeliverableFile[]>([]);
  const [previewState, setPreviewState] = useState<{
    files: DeliverableFile[];
    index: number;
  } | null>(null);
  const [haceEmailDraft, setHaceEmailDraft] = useState('');
  const [showHaceSendBox, setShowHaceSendBox] = useState(false);

  const stageHaceReviews = useMemo(
    () =>
      openStage
        ? haceReviews
            .filter((r) => r.stage_id === openStage.id)
            .sort((a, b) => b.round_number - a.round_number)
        : [],
    [haceReviews, openStage?.id]
  );

  useEffect(() => {
    setShowHaceSendBox(false);
    if (selected) {
      setHaceEmailDraft(
        selected.reviewer_email || haceStatus?.default_reviewer_email || 'luke@joinamply.com'
      );
    }
  }, [selected?.id, selected?.reviewer_email, openStage?.id, haceStatus?.default_reviewer_email]);

  const selectedStageSummaryKey = selected
    ? selected.stages.map((s) => `${s.id}:${s.state}:${s.updated_at}`).join('|')
    : '';

  useEffect(() => {
    if (!selected) {
      setProjectFiles([]);
      return;
    }
    let cancelled = false;
    api
      .getProjectFiles(selected.id)
      .then((res) => {
        if (!cancelled) setProjectFiles(res.files || []);
      })
      .catch(() => {
        if (!cancelled) setProjectFiles([]);
      });
    return () => {
      cancelled = true;
    };
  }, [selected?.id, selectedStageSummaryKey]);

  useEffect(() => {
    if (!selected || !openStage) {
      setStageFiles([]);
      return;
    }
    let cancelled = false;
    api
      .getStageFiles(selected.id, openStage.id)
      .then((res) => {
        if (!cancelled) setStageFiles(res.files || []);
      })
      .catch(() => {
        if (!cancelled) setStageFiles([]);
      });
    return () => {
      cancelled = true;
    };
  }, [selected?.id, openStage?.id, openStage?.state, openStage?.updated_at]);

  const waitingByProject = useMemo(() => {
    const map = new Map<string, NeedsYouItem[]>();
    for (const it of items) {
      if (it.state === 'waiting' && it.project_id) {
        const arr = map.get(it.project_id) || [];
        arr.push(it);
        map.set(it.project_id, arr);
      }
    }
    return map;
  }, [items]);

  const selectedWaiting = selected ? waitingByProject.get(selected.id) || [] : [];

  const answeredDecisions = useMemo(() => {
    if (!selected) return [];
    return items
      .filter(
        (it) =>
          it.project_id === selected.id &&
          it.state === 'answered' &&
          (it.kind === 'agent_ask' || it.kind === 'stage_approval' || it.kind === 'brief_approval') &&
          (Boolean(it.answered_text?.trim()) || it.kind === 'agent_ask')
      )
      .sort((a, b) =>
        String(b.answered_at || b.updated_at).localeCompare(String(a.answered_at || a.updated_at))
      );
  }, [items, selected]);

  const projectActivity = useMemo(() => {
    if (!selected) return [];
    return activity.filter((a) => a.project_id === selected.id).slice(0, 12);
  }, [activity, selected]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (stageMenuMode !== 'closed') setStageMenuMode('closed');
        else if (projectMenuOpen) setProjectMenuOpen(false);
        else if (showRawLog) setShowRawLog(false);
        else if (openStageId) setOpenStageId(null);
        else if (editingBrief) setEditingBrief(false);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [stageMenuMode, projectMenuOpen, showRawLog, openStageId, editingBrief]);

  // Empty state (Projects-Empty)
  if (projects.length === 0) {
    return (
      <div className="flex h-full flex-col">
        <div
          style={{
            height: 64,
            borderBottom: '1px solid var(--rule)',
            padding: '0 24px',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
          }}
        >
          <h1 style={{ margin: 0, fontSize: 15, fontWeight: 500 }}>Projects</h1>
        </div>
        <div className="flex-1 flex items-center justify-center p-8">
          <div style={{ textAlign: 'center', maxWidth: 360 }}>
            <p style={{ margin: 0, fontSize: 15, color: 'var(--muted)' }}>
              No projects yet. Start one and Relay will draft the brief and split the stages.
            </p>
            <button
              type="button"
              onClick={onOpenNew}
              className="r-btn-primary-lg"
              style={{ marginTop: 20 }}
            >
              <Plus size={16} strokeWidth={1.8} />
              New project
            </button>
          </div>
        </div>
      </div>
    );
  }

  const beginEditBrief = () => {
    if (!selected) return;
    setBriefSummary(selected.brief?.summary || selected.direction || '');
    setBriefReqHtml(
      selected.brief?.requirements_html || bulletsToHtml(selected.brief?.requirements || [])
    );
    setBriefDoneHtml(
      selected.brief?.success_criteria_html ||
        bulletsToHtml(selected.brief?.success_criteria || [])
    );
    setOpenStageId(null);
    setEditingBrief(true);
  };

  const saveBrief = async () => {
    if (!selected) return;
    setBusy('save-brief');
    try {
      const nextBrief: ProjectBrief = {
        summary: briefSummary.trim(),
        goals: selected.brief?.goals || [],
        requirements: htmlToBullets(briefReqHtml),
        success_criteria: htmlToBullets(briefDoneHtml),
        deliverables: selected.brief?.deliverables || [],
        out_of_scope: selected.brief?.out_of_scope || [],
        notes: selected.brief?.notes || '',
        requirements_html: briefReqHtml,
        success_criteria_html: briefDoneHtml,
      };
      await api.updateProject(selected.id, { brief: nextBrief });
      setEditingBrief(false);
      onNotify('Brief saved');
      onRefresh();
    } finally {
      setBusy(null);
    }
  };

  const handleRedraft = async () => {
    if (!selected) return;
    setProjectMenuOpen(false);
    setBusy('redraft');
    try {
      const res = await api.replanProject(selected.id);
      onRefresh();
      onNotify('Brief redrafted', {
        onUndo: () => {
          void api
            .restoreBrief(selected.id, {
              brief: res.previousBrief,
              stages: res.previousStages,
            })
            .then(() => {
              onRefresh();
              onNotify('Previous brief restored');
            });
        },
      });
    } finally {
      setBusy(null);
    }
  };

  const handleCopyProject = async () => {
    if (!selected) return;
    setProjectMenuOpen(false);
    const res = await api.copyProject(selected.id);
    onSelectProject(res.project.id);
    onRefresh();
    onNotify('Project copied');
  };

  const handleSaveAsTemplate = async () => {
    if (!selected) return;
    setProjectMenuOpen(false);
    const name = window.prompt('Template name:', selected.title);
    if (name === null) return;
    try {
      await api.saveProjectAsTemplate(selected.id, { name: name.trim() || selected.title });
      onRefresh();
      onNotify(`Saved template "${name.trim() || selected.title}"`);
    } catch (err) {
      onNotify((err as Error).message);
    }
  };

  const handleChangePriority = async (priority: 0 | 1 | 2) => {
    if (!selected) return;
    setProjectMenuOpen(false);
    try {
      await api.setProjectPriority(selected.id, priority);
      onRefresh();
      onNotify(`Priority set to ${priority === 2 ? 'Urgent' : priority === 1 ? 'High' : 'Normal'}`);
    } catch (err) {
      onNotify((err as Error).message);
    }
  };

  const handleChangeAutonomyMode = async (mode: 'checkpoints' | 'brief_and_final') => {
    if (!selected) return;
    setProjectMenuOpen(false);
    try {
      await api.updateProject(selected.id, { autonomy_mode: mode });
      onRefresh();
      onNotify(
        mode === 'brief_and_final'
          ? 'Autonomy set to Brief + Final only'
          : 'Autonomy set to Checkpoints'
      );
    } catch (err) {
      onNotify((err as Error).message);
    }
  };

  const handleDeleteProject = async () => {
    if (!selected) return;
    const deletedId = selected.id;
    setConfirmDeleteProject(false);
    await api.deleteProject(deletedId);
    setOpenStageId(null);
    onRefresh();
    onNotify('Project deleted');
  };

  const handleAddStage = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selected || !newStage.title.trim()) return;
    setBusy('add-stage');
    try {
      await api.addStage(selected.id, {
        title: newStage.title.trim(),
        owner: newStage.owner,
        description: newStage.description.trim(),
        requires_approval: newStage.requires_approval,
      });
      setAddingStage(false);
      setNewStage({ title: '', owner: agents[0]?.id || 'orchestrator', description: '', requires_approval: false });
      onRefresh();
      onNotify('Stage added');
    } finally {
      setBusy(null);
    }
  };

  const handleMoveStageAgent = async (stage: StageRecord, newOwner: string) => {
    if (!selected) return;
    setStageMenuMode('closed');
    if (stage.owner === newOwner) return;
    const res = await api.moveStageAgent(selected.id, stage.id, newOwner);
    onRefresh();
    onNotify(`Stage ${stage.position} moved to ${agentDisplayName(newOwner)}`, {
      onUndo: () => {
        void api.moveStageAgent(selected.id, stage.id, res.previousOwner).then(() => {
          onRefresh();
          onNotify(`Stage ${stage.position} moved back to ${agentDisplayName(res.previousOwner)}`);
        });
      },
    });
  };

  const handleChangeStageModel = async (
    stage: StageRecord,
    provider: 'anthropic' | 'gemini' | 'openai' | null,
    model: string | null,
    label: string
  ) => {
    if (!selected) return;
    setStageMenuMode('closed');
    const prevProvider = stage.provider_hint ?? null;
    const prevModel = stage.model_hint ?? null;
    if (prevProvider === provider && prevModel === model) return;
    await api.updateStage(selected.id, stage.id, {
      provider_hint: provider,
      model_hint: model,
    });
    onRefresh();
    onNotify(
      provider && model
        ? `Stage ${stage.position} model set to ${label}`
        : `Stage ${stage.position} model reset to Auto`,
      {
        onUndo: () => {
          void api
            .updateStage(selected.id, stage.id, {
              provider_hint: prevProvider,
              model_hint: prevModel,
            })
            .then(() => {
              onRefresh();
              onNotify(
                prevProvider && prevModel
                  ? `Stage ${stage.position} model restored to ${formatFriendlyModel(prevProvider, prevModel)}`
                  : `Stage ${stage.position} model restored to Auto`
              );
            });
        },
      }
    );
  };

  const handleRemoveStage = async () => {
    if (!selected || !confirmRemoveStage) return;
    const st = confirmRemoveStage;
    setConfirmRemoveStage(null);
    setOpenStageId(null);
    await api.deleteStage(selected.id, st.id);
    onRefresh();
    onNotify('Stage removed');
  };

  // Full-pane Edit Brief screen (Project-Brief.png)
  if (editingBrief && selected) {
    return (
      <div className="flex h-full flex-col">
        <header
          style={{
            height: 64,
            flex: 'none',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            padding: '0 24px',
            borderBottom: '1px solid var(--rule)',
          }}
        >
          <div>
            <h1 style={{ margin: 0, fontSize: 15, fontWeight: 500, lineHeight: 1.25 }}>
              Edit brief
            </h1>
            <div className="r-mono" style={{ marginTop: 4 }}>
              {selected.title}
            </div>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <button
              type="button"
              onClick={() => setEditingBrief(false)}
              className="r-btn-secondary"
            >
              Cancel
            </button>
            <button
              type="button"
              disabled={busy === 'save-brief'}
              onClick={saveBrief}
              className="r-btn-primary"
            >
              Save brief
            </button>
          </div>
        </header>

        <div
          className="flex-1 overflow-y-auto"
          style={{ padding: 28, display: 'flex', justifyContent: 'center' }}
        >
          <div style={{ width: '100%', maxWidth: 820, display: 'flex', flexDirection: 'column', gap: 20 }}>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              <label style={{ fontSize: 13, color: 'var(--muted)' }}>Summary</label>
              <textarea
                rows={3}
                value={briefSummary}
                onChange={(e) => setBriefSummary(e.target.value)}
                className="r-textarea"
              />
            </div>

            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(280px, 1fr))', gap: 16 }}>
              <RichTextField
                label="Requirements"
                valueHtml={briefReqHtml}
                onChangeHtml={setBriefReqHtml}
              />
              <RichTextField
                label="Done looks like"
                valueHtml={briefDoneHtml}
                onChangeHtml={setBriefDoneHtml}
                hint="Testing checks each one."
              />
            </div>

            <div
              style={{
                border: '1.5px solid var(--rule)',
                borderRadius: 16,
                padding: '14px 18px',
                fontSize: 13,
                color: 'var(--muted)',
              }}
            >
              Finished stages keep their work. Stages not started use the new brief.
            </div>
          </div>
        </div>
      </div>
    );
  }

  const runningStages =
    selected?.stages.filter((s) => s.state === 'running' || s.state === 'needs_approval') || [];
  const activeStageNum =
    runningStages[0]?.position ||
    selected?.stages.filter((s) => s.state === 'completed' || s.state === 'skipped').length ||
    0;

  const projectStatusLine = selected
    ? selected.state === 'completed'
      ? 'DONE'
      : selected.state === 'brief_review'
        ? 'WAITING ON BRIEF APPROVAL'
        : selected.state === 'paused'
          ? 'PAUSED'
          : selected.stages.length > 0
            ? runningStages.length > 1
              ? `RUNNING · STAGES ${runningStages.map((s) => s.position).join(', ')} OF ${selected.stages.length}`
              : `RUNNING · STAGE ${Math.max(1, activeStageNum)} OF ${selected.stages.length}`
            : 'DRAFT'
    : '';

  return (
    <div className="flex h-full min-h-0">
      {/* Project List Column (272px, collapses cleanly when stage side panel is open like Project-Stage.png) */}
      {!openStage && (
        <section
          style={{
            width: 272,
            flex: 'none',
            borderRight: '1px solid var(--rule)',
            minHeight: 0,
          }}
          className="hidden md:flex flex-col"
        >
          <div
            style={{
              height: 64,
              flex: 'none',
              display: 'flex',
              alignItems: 'center',
              gap: 8,
              padding: '0 12px 0 20px',
              borderBottom: '1px solid var(--rule)',
            }}
          >
            <h1 style={{ margin: 0, flex: 1, fontSize: 15, fontWeight: 500 }}>Projects</h1>
            <button type="button" onClick={onOpenNew} className="r-btn-primary">
              <Plus size={15} strokeWidth={1.8} />
              <span className="lbl">New project</span>
            </button>
          </div>

          <div className="flex-1 overflow-y-auto" style={{ padding: '0 8px 12px' }}>
            {runningProjects.length > 0 && (
              <div>
                <div style={{ padding: '14px 14px 6px' }}>
                  <span className="r-mono">RUNNING</span>
                </div>
                <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
                  {runningProjects.map((p) => {
                    const done = p.stages.filter(
                      (s) => s.state === 'completed' || s.state === 'skipped'
                    ).length;
                    const waitCount = (waitingByProject.get(p.id) || []).length;
                    const active = selected?.id === p.id;
                    return (
                      <button
                        key={p.id}
                        type="button"
                        onClick={() => {
                          onSelectProject(p.id);
                          setOpenStageId(null);
                        }}
                        className="m-row text-left"
                        style={{
                          display: 'flex',
                          flexDirection: 'column',
                          gap: 4,
                          padding: '10px 14px',
                          borderRadius: 16,
                          background: active ? 'var(--active)' : 'transparent',
                          lineHeight: 1.25,
                        }}
                      >
                        <span style={{ display: 'flex', alignItems: 'baseline', gap: 8 }}>
                          <span
                            style={{
                              flex: 1,
                              minWidth: 0,
                              fontSize: 14,
                              color: 'var(--text)',
                              whiteSpace: 'nowrap',
                              overflow: 'hidden',
                              textOverflow: 'ellipsis',
                            }}
                          >
                            {p.title}
                          </span>
                          <span className="r-mono">
                            {done} / {p.stages.length}
                          </span>
                        </span>
                        <span
                          style={{
                            display: 'inline-flex',
                            alignItems: 'center',
                            gap: 7,
                            fontSize: 12,
                            color:
                              waitCount > 0 || p.state === 'brief_review' || p.state === 'waiting_approval'
                                ? 'var(--blue)'
                                : p.state === 'failed'
                                  ? 'var(--red)'
                                  : 'var(--muted)',
                          }}
                        >
                          <ProjectDot state={p.state} hasWaiting={waitCount > 0} />
                          <span className="lbl">
                            {waitCount > 0
                              ? `${waitCount} waiting on you`
                              : p.state === 'paused'
                                ? 'Paused'
                                : p.state === 'failed'
                                  ? 'Stopped'
                                  : p.state === 'brief_review'
                                    ? 'Brief ready'
                                    : p.state === 'planning'
                                      ? 'Drafting brief'
                                      : 'Running'}
                          </span>
                        </span>
                      </button>
                    );
                  })}
                </div>
              </div>
            )}

            {doneProjects.length > 0 && (
              <div>
                <div style={{ padding: '14px 14px 6px' }}>
                  <span className="r-mono">DONE</span>
                </div>
                <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
                  {visibleDone.map((p) => {
                    const active = selected?.id === p.id;
                    return (
                      <button
                        key={p.id}
                        type="button"
                        onClick={() => {
                          onSelectProject(p.id);
                          setOpenStageId(null);
                        }}
                        className="m-row text-left"
                        style={{
                          display: 'flex',
                          flexDirection: 'column',
                          gap: 4,
                          padding: '10px 14px',
                          borderRadius: 16,
                          background: active ? 'var(--active)' : 'transparent',
                          lineHeight: 1.25,
                        }}
                      >
                        <span style={{ display: 'flex', alignItems: 'baseline', gap: 8 }}>
                          <span
                            style={{
                              flex: 1,
                              minWidth: 0,
                              fontSize: 14,
                              color: 'var(--text)',
                              whiteSpace: 'nowrap',
                              overflow: 'hidden',
                              textOverflow: 'ellipsis',
                            }}
                          >
                            {p.title}
                          </span>
                          <span className="r-mono">
                            {p.stages.length} / {p.stages.length}
                          </span>
                        </span>
                        <span style={{ fontSize: 12, color: 'var(--muted)' }}>
                          {formatShortDate(p.updated_at)}
                        </span>
                      </button>
                    );
                  })}
                  {hiddenDoneCount > 0 && (
                    <button
                      type="button"
                      onClick={() => setShowAllDone(true)}
                      className="m-row text-left"
                      style={{
                        padding: '10px 14px',
                        borderRadius: 16,
                        fontSize: 13,
                        color: 'var(--muted)',
                      }}
                    >
                      Show {hiddenDoneCount} more
                    </button>
                  )}
                </div>
              </div>
            )}
          </div>
        </section>
      )}

      {/* Main Project Pane */}
      {selected && (
        <section className="flex-1 min-w-0 flex flex-col min-h-0">
          <header
            style={{
              height: 64,
              flex: 'none',
              display: 'flex',
              alignItems: 'center',
              gap: 12,
              padding: '0 16px 0 24px',
              borderBottom: '1px solid var(--rule)',
              position: 'relative',
            }}
          >
            <div style={{ flex: 1, minWidth: 0 }}>
              <h2
                style={{
                  margin: 0,
                  fontSize: 15,
                  fontWeight: 500,
                  whiteSpace: 'nowrap',
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                  lineHeight: 1.25,
                }}
              >
                {selected.title}
              </h2>
              <div
                className="r-mono"
                style={{ marginTop: 4, display: 'inline-flex', alignItems: 'center', gap: 7 }}
              >
                <ProjectDot state={selected.state} hasWaiting={selectedWaiting.length > 0} size={7} />
                <span className="lbl">{projectStatusLine}</span>
              </div>
            </div>

            {selected.state === 'paused' && (
              <button
                type="button"
                onClick={() => api.startProject(selected.id).then(onRefresh)}
                className="r-btn-secondary"
              >
                <Play size={14} strokeWidth={1.7} />
                Resume
              </button>
            )}

            <button
              type="button"
              className="m-icon"
              aria-label="More project actions"
              onClick={() => setProjectMenuOpen((v) => !v)}
            >
              <MoreHorizontal size={18} strokeWidth={1.6} />
            </button>

            {projectMenuOpen && (
              <>
                <div
                  className="fixed inset-0 z-30"
                  onClick={() => setProjectMenuOpen(false)}
                />
                <div
                  className="m-menu"
                  style={{
                    position: 'absolute',
                    top: 56,
                    right: 16,
                    zIndex: 40,
                    width: 240,
                    background: 'var(--raised)',
                    border: '1.5px solid var(--rule)',
                    borderRadius: 20,
                    padding: 6,
                    display: 'flex',
                    flexDirection: 'column',
                    gap: 2,
                  }}
                >
                  <button
                    type="button"
                    onClick={handleRedraft}
                    className="m-row text-left"
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      gap: 10,
                      padding: '9px 12px',
                      borderRadius: 12,
                      fontSize: 14,
                    }}
                  >
                    <RefreshCw size={15} strokeWidth={1.6} />
                    Redraft the brief
                  </button>
                  <button
                    type="button"
                    onClick={handleCopyProject}
                    className="m-row text-left"
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      gap: 10,
                      padding: '9px 12px',
                      borderRadius: 12,
                      fontSize: 14,
                    }}
                  >
                    <Copy size={15} strokeWidth={1.6} />
                    Copy as a new project
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleSaveAsTemplate()}
                    className="m-row text-left"
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      gap: 10,
                      padding: '9px 12px',
                      borderRadius: 12,
                      fontSize: 14,
                    }}
                  >
                    <Folder size={15} strokeWidth={1.6} />
                    Save as template
                  </button>
                  <div
                    style={{
                      padding: '8px 12px',
                      borderTop: '1px solid var(--rule)',
                      marginTop: 4,
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      gap: 8,
                    }}
                  >
                    <span style={{ fontSize: 12, color: 'var(--muted)' }}>Queue priority</span>
                    <div style={{ display: 'flex', gap: 4 }}>
                      {([
                        { v: 0 as const, lbl: 'Normal' },
                        { v: 1 as const, lbl: 'High' },
                        { v: 2 as const, lbl: 'Urgent' },
                      ]).map((opt) => (
                        <button
                          key={opt.v}
                          type="button"
                          onClick={() => void handleChangePriority(opt.v)}
                          className={(selected.priority ?? 0) === opt.v ? 'r-btn-secondary' : 'r-btn-quiet'}
                          style={{ fontSize: 11, padding: '3px 7px' }}
                        >
                          {opt.lbl}
                        </button>
                      ))}
                    </div>
                  </div>
                  <div
                    style={{
                      padding: '8px 12px',
                      borderTop: '1px solid var(--rule)',
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      gap: 8,
                    }}
                  >
                    <span style={{ fontSize: 12, color: 'var(--muted)' }}>Check-ins</span>
                    <div style={{ display: 'flex', gap: 4 }}>
                      {([
                        { v: 'checkpoints' as const, lbl: 'Checkpoints' },
                        { v: 'brief_and_final' as const, lbl: 'Brief + Final' },
                      ]).map((opt) => (
                        <button
                          key={opt.v}
                          type="button"
                          onClick={() => void handleChangeAutonomyMode(opt.v)}
                          className={
                            (selected.autonomy_mode || 'checkpoints') === opt.v
                              ? 'r-btn-secondary'
                              : 'r-btn-quiet'
                          }
                          style={{ fontSize: 11, padding: '3px 7px' }}
                        >
                          {opt.lbl}
                        </button>
                      ))}
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => {
                      setProjectMenuOpen(false);
                      onNotify(`Client folder: ~/clients/${selected.title.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`);
                    }}
                    className="m-row text-left"
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      gap: 10,
                      padding: '9px 12px',
                      borderRadius: 12,
                      fontSize: 14,
                    }}
                  >
                    <Folder size={15} strokeWidth={1.6} />
                    Open the client folder
                  </button>
                  <div style={{ height: 1, background: 'var(--rule)', margin: '4px 6px' }} />
                  <button
                    type="button"
                    onClick={() => {
                      setProjectMenuOpen(false);
                      setConfirmDeleteProject(true);
                    }}
                    className="m-row text-left"
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      gap: 10,
                      padding: '9px 12px',
                      borderRadius: 12,
                      fontSize: 14,
                      color: 'var(--red)',
                    }}
                  >
                    <Trash2 size={15} strokeWidth={1.6} />
                    Delete project…
                  </button>
                </div>
              </>
            )}
          </header>

          <div
            className="flex-1 overflow-y-auto"
            style={{ padding: 24, display: 'flex', flexDirection: 'column', gap: 20 }}
          >
            {/* Waiting-on-you banner (Project-Running.png) */}
            {selectedWaiting.length > 0 && !openStage && (
              <div
                style={{
                  border: '1.5px solid var(--blue)',
                  borderRadius: 28,
                  padding: '14px 18px 14px 20px',
                  display: 'flex',
                  alignItems: 'center',
                  gap: 14,
                }}
              >
                <span
                  aria-hidden="true"
                  className="m-wait"
                  style={{
                    width: 8,
                    height: 8,
                    borderRadius: 4,
                    background: 'var(--blue)',
                    flex: 'none',
                  }}
                />
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div style={{ fontSize: 14, fontWeight: 500, color: 'var(--text)' }}>
                    {selectedWaiting[0].title}
                  </div>
                  <div style={{ fontSize: 13, color: 'var(--muted)', marginTop: 2 }}>
                    Asked {formatShortDate(selectedWaiting[0].created_at)}.
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => onOpenNeedsYouItem(selectedWaiting[0].id)}
                  className="r-btn-blue"
                >
                  <span className="lbl">Answer</span>
                </button>
              </div>
            )}

            {/* Brief Card (folded calmly when stage side panel is open) */}
            {!openStage && selected.brief && (
              <section
                aria-label="Brief"
                style={{
                  border: '1.5px solid var(--rule)',
                  borderRadius: 28,
                  padding: '20px 24px',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 14,
                }}
              >
                <div
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                  }}
                >
                  <span className="r-mono">BRIEF</span>
                  <button type="button" onClick={beginEditBrief} className="r-btn-quiet">
                    <Edit3 size={14} strokeWidth={1.6} />
                    <span className="lbl">Edit</span>
                  </button>
                </div>

                {/* Item #26: Brief text flows full card width */}
                <p style={{ margin: 0, fontSize: 15, lineHeight: 1.55 }}>
                  <InlineMarkdown text={selected.brief.summary} />
                </p>

                {selected.brief.success_criteria.length > 0 && (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                    <span className="r-mono">DONE LOOKS LIKE</span>
                    {/* Item #22: 1 col below 640px, 2 cols above */}
                    <ul
                      className="grid grid-cols-1 sm:grid-cols-2"
                      style={{
                        margin: 0,
                        padding: 0,
                        listStyle: 'none',
                        gap: '8px 24px',
                        fontSize: 13,
                        color: 'var(--muted)',
                      }}
                    >
                      {selected.brief.success_criteria.map((c, i) => (
                        <li
                          key={i}
                          style={{ display: 'flex', gap: 10, alignItems: 'flex-start', lineHeight: 1.3 }}
                        >
                          <Check
                            size={16}
                            strokeWidth={1.8}
                            style={{ color: 'var(--green)', flex: 'none', marginTop: 1 }}
                          />
                          <span>{c}</span>
                        </li>
                      ))}
                    </ul>
                  </div>
                )}

                {selected.handoff_notes && selected.handoff_notes.length > 0 && (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                    <span className="r-mono">HANDOFF NOTES</span>
                    <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
                      {selected.handoff_notes.slice(0, 6).map((note) => (
                        <span
                          key={note.filename}
                          className="r-chip"
                          title={`${note.path}${note.excerpt ? ` — ${note.excerpt}` : ''}`}
                        >
                          <FileText size={13} strokeWidth={1.6} />
                          <span>
                            {note.title} · {note.author}
                          </span>
                        </span>
                      ))}
                    </div>
                  </div>
                )}
              </section>
            )}

            {/* DELIVERABLES — clickable Dropbox previews right on the project overview */}
            {projectFiles.length > 0 && (
              <section
                aria-label="Deliverables"
                style={{ display: 'flex', flexDirection: 'column', gap: 12 }}
              >
                <div
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                  }}
                >
                  <span className="r-mono">DELIVERABLES</span>
                  <span className="r-mono" style={{ color: 'var(--muted)' }}>
                    {projectFiles.length} {projectFiles.length === 1 ? 'ITEM' : 'ITEMS'} · DROPBOX
                  </span>
                </div>

                {projectFiles.some((f) => f.kind === 'image' || f.kind === 'svg') && (
                  <div
                    style={{
                      display: 'grid',
                      gridTemplateColumns: 'repeat(auto-fill, minmax(176px, 1fr))',
                      gap: 10,
                    }}
                  >
                    {projectFiles
                      .map((f, idx) => ({ f, idx }))
                      .filter(({ f }) => f.kind === 'image' || f.kind === 'svg')
                      .slice(0, 8)
                      .map(({ f, idx }) => (
                        <button
                          key={f.relPath}
                          type="button"
                          onClick={() => setPreviewState({ files: projectFiles, index: idx })}
                          title={`Preview Clients/${f.relPath}`}
                          style={{
                            border: '1.5px solid var(--rule)',
                            borderRadius: 14,
                            overflow: 'hidden',
                            background: '#0D0D10',
                            textAlign: 'left',
                            cursor: 'pointer',
                            padding: 0,
                            display: 'flex',
                            flexDirection: 'column',
                          }}
                          className="hover:border-white/30 transition-colors"
                        >
                          <div
                            style={{
                              height: 98,
                              width: '100%',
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
                                display: 'block',
                                borderRadius: 4,
                              }}
                            />
                          </div>
                          <div
                            style={{
                              padding: '8px 10px',
                              borderTop: '1px solid var(--rule)',
                              fontSize: 12,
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
                  {projectFiles.map((f, idx) => (
                    <button
                      key={f.relPath}
                      type="button"
                      onClick={() => setPreviewState({ files: projectFiles, index: idx })}
                      className="r-chip hover:border-white/30 transition-colors"
                      style={{ cursor: 'pointer', background: 'transparent' }}
                      title={`Preview Clients/${f.relPath}`}
                    >
                      <DeliverableIcon kind={f.kind} size={14} />
                      <span>{f.name}</span>
                    </button>
                  ))}
                </div>
              </section>
            )}

            {/* Recorded Decisions & Direction */}
            {answeredDecisions.length > 0 && (
              <section
                aria-label="Decisions"
                style={{ display: 'flex', flexDirection: 'column', gap: 10 }}
              >
                <span className="r-mono">DECISIONS APPLIED</span>
                <div
                  style={{
                    border: '1.5px solid var(--rule)',
                    borderRadius: 20,
                    overflow: 'hidden',
                  }}
                >
                  {answeredDecisions.map((d, idx) => {
                    const isCustom =
                      d.answered_option_id === 'other' || d.answered_option_id === 'own';
                    const optLabel = isCustom
                      ? 'Custom'
                      : d.options.find((o) => o.id === d.answered_option_id)?.label ||
                        d.answered_option_id ||
                        'Answered';
                    const last = idx === answeredDecisions.length - 1;
                    return (
                      <div
                        key={d.id}
                        style={{
                          padding: '13px 16px',
                          borderBottom: last ? 'none' : '1px solid var(--rule)',
                          display: 'flex',
                          flexDirection: 'column',
                          gap: 6,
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
                          <div style={{ display: 'flex', alignItems: 'center', gap: 10, minWidth: 0 }}>
                            <span className="r-date">
                              {formatShortDate(d.answered_at || d.updated_at)}
                            </span>
                            <span style={{ fontSize: 14, color: 'var(--text)', fontWeight: 500 }}>
                              {d.title}
                            </span>
                          </div>
                          <span
                            className="r-mono"
                            style={{
                              color: 'var(--muted)',
                              border: '1px solid var(--rule)',
                              borderRadius: 11,
                              padding: '2px 8px',
                              flex: 'none',
                            }}
                          >
                            {optLabel}
                          </span>
                        </div>
                        {d.answered_text && (
                          <div
                            style={{
                              fontSize: 13.5,
                              lineHeight: 1.5,
                              color: 'var(--muted)',
                              whiteSpace: 'pre-wrap',
                            }}
                          >
                            {d.answered_text}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              </section>
            )}

            {/* Stages Table */}
            <section
              aria-label="Stages"
              style={{ display: 'flex', flexDirection: 'column', gap: 10 }}
            >
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                }}
              >
                <span className="r-mono">STAGES</span>
                <button
                  type="button"
                  onClick={() => setAddingStage((v) => !v)}
                  className="r-btn-quiet"
                >
                  <Plus size={15} strokeWidth={1.7} />
                  <span className="lbl">Add stage</span>
                </button>
              </div>

              <div
                role="table"
                aria-label="Stages"
                style={{
                  border: '1.5px solid var(--rule)',
                  borderRadius: 20,
                  overflow: 'hidden',
                }}
              >
                {selected.stages.map((stage, idx) => {
                  const isCurrentOpen = openStage?.id === stage.id;
                  const last = idx === selected.stages.length - 1;
                  const dateTxt = formatShortDate(stage.completed_at || stage.started_at);
                  return (
                    <button
                      key={stage.id}
                      type="button"
                      role="row"
                      onClick={() => {
                        setOpenStageId(stage.id);
                        setStageMenuMode('closed');
                        setShowRawLog(false);
                      }}
                      className="m-row text-left w-full"
                      style={{
                        display: 'grid',
                        gridTemplateColumns: openStage
                          ? '28px minmax(0,1fr) 128px'
                          : '28px minmax(0,1fr) 100px 140px 80px',
                        gap: 12,
                        alignItems: 'center',
                        padding: '10px 16px',
                        minHeight: 48,
                        borderBottom: last ? 'none' : '1px solid var(--rule)',
                        background: isCurrentOpen ? 'var(--active)' : 'transparent',
                        lineHeight: 1.25,
                      }}
                    >
                      <span className="r-mono">{String(stage.position).padStart(2, '0')}</span>
                      <div style={{ minWidth: 0 }}>
                        <div
                          style={{
                            fontSize: 14,
                            color: 'var(--text)',
                            whiteSpace: 'nowrap',
                            overflow: 'hidden',
                            textOverflow: 'ellipsis',
                          }}
                        >
                          {stage.title}
                        </div>
                        {(() => {
                          if (!Array.isArray(stage.depends_on)) return null;
                          const depPositions = stage.depends_on
                            .map((id) => selected.stages.find((s) => s.id === id)?.position)
                            .filter((p): p is number => typeof p === 'number')
                            .sort((a, b) => a - b);
                          const isParallelStart = stage.depends_on.length === 0 && stage.position > 1;
                          const isConvergence = depPositions.length > 1;
                          const isBranch =
                            depPositions.length === 1 && depPositions[0] !== stage.position - 1;
                          const depLabel = isParallelStart
                            ? 'Parallel track'
                            : isConvergence || isBranch
                              ? `After ${depPositions.map((p) => String(p).padStart(2, '0')).join(', ')}`
                              : null;
                          if (!depLabel) return null;
                          return (
                            <div style={{ fontSize: 11, color: 'var(--muted)', marginTop: 2 }}>
                              {depLabel}
                            </div>
                          );
                        })()}
                        {openStage && (
                          <div style={{ fontSize: 12, color: 'var(--muted)', marginTop: 3 }}>
                            {agentDisplayName(stage.owner)}
                            {stage.state !== 'completed' &&
                              stage.state !== 'skipped' &&
                              (() => {
                                const ag = agents.find((a) => a.id === stage.owner);
                                return ag && ag.status === 'offline' && !ag.run_on_hub ? (
                                  <span style={{ color: 'var(--red)' }}> · Offline</span>
                                ) : null;
                              })()}
                          </div>
                        )}
                      </div>
                      {!openStage && (
                        <span style={{ fontSize: 13, color: 'var(--muted)', whiteSpace: 'nowrap' }}>
                          {agentDisplayName(stage.owner)}
                          {stage.state !== 'completed' &&
                            stage.state !== 'skipped' &&
                            (() => {
                              const ag = agents.find((a) => a.id === stage.owner);
                              return ag && ag.status === 'offline' && !ag.run_on_hub ? (
                                <span style={{ color: 'var(--red)' }}> · Offline</span>
                              ) : null;
                            })()}
                        </span>
                      )}
                      <StatusBadge word={stageStateToWord(stage.state)} />
                      {!openStage && (
                        <span className="r-date" style={{ textAlign: 'right' }}>
                          {dateTxt}
                        </span>
                      )}
                    </button>
                  );
                })}
              </div>

              {/* Inline Add Stage (Project-AddStage.png, Item #19) */}
              {addingStage && (
                <form
                  ref={addStageRef}
                  onSubmit={handleAddStage}
                  className="m-pop"
                  style={{
                    border: '1.5px solid var(--text)',
                    borderRadius: 20,
                    padding: 18,
                    display: 'flex',
                    flexDirection: 'column',
                    gap: 14,
                  }}
                >
                  <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0,1fr) 200px', gap: 12 }}>
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                      <label style={{ fontSize: 13, color: 'var(--muted)' }}>Stage name</label>
                      <input
                        ref={addStageInputRef}
                        type="text"
                        value={newStage.title}
                        onChange={(e) => setNewStage({ ...newStage, title: e.target.value })}
                        placeholder="Stage name"
                        className="r-field"
                      />
                    </div>
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                      <label style={{ fontSize: 13, color: 'var(--muted)' }}>Agent</label>
                      <select
                        value={newStage.owner}
                        onChange={(e) => setNewStage({ ...newStage, owner: e.target.value })}
                        className="r-select"
                        style={{ height: 40 }}
                      >
                        {agents.map((a) => (
                          <option key={a.id} value={a.id}>
                            {a.name} · {a.title}
                          </option>
                        ))}
                      </select>
                    </div>
                  </div>

                  <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                    <label style={{ fontSize: 13, color: 'var(--muted)' }}>
                      What to do and hand over
                    </label>
                    <textarea
                      rows={2}
                      value={newStage.description}
                      onChange={(e) => setNewStage({ ...newStage, description: e.target.value })}
                      placeholder="Describe the goal and what to hand over to the next stage."
                      className="r-textarea"
                    />
                  </div>

                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                      <ToggleSwitch
                        checked={newStage.requires_approval}
                        onChange={(v) => setNewStage({ ...newStage, requires_approval: v })}
                        ariaLabel="Ask me before the next stage starts"
                      />
                      <span style={{ fontSize: 13, color: 'var(--text)' }}>
                        Ask me before the next stage starts
                      </span>
                    </div>
                    <div style={{ display: 'flex', gap: 8 }}>
                      <button
                        type="button"
                        onClick={() => setAddingStage(false)}
                        className="r-btn-secondary"
                      >
                        Cancel
                      </button>
                      <button
                        type="submit"
                        disabled={busy === 'add-stage'}
                        className="r-btn-primary"
                      >
                        Add stage
                      </button>
                    </div>
                  </div>
                </form>
              )}
            </section>

            {/* Activity */}
            {projectActivity.length > 0 && (
              <section
                aria-label="Activity"
                style={{ display: 'flex', flexDirection: 'column', gap: 6, paddingBottom: 16 }}
              >
                <span className="r-mono">ACTIVITY</span>
                <ul style={{ margin: 0, padding: 0, listStyle: 'none' }}>
                  {projectActivity.map((ev) => (
                    <li
                      key={ev.id}
                      style={{
                        display: 'grid',
                        gridTemplateColumns: '64px 90px minmax(0,1fr)',
                        gap: 12,
                        padding: '9px 0',
                        borderBottom: '1px solid var(--rule)',
                        lineHeight: 1.25,
                        fontSize: 13,
                      }}
                    >
                      <span className="r-date">{formatShortDate(ev.created_at)}</span>
                      <span style={{ color: 'var(--muted)' }}>{agentDisplayName(ev.actor)}</span>
                      <span>{stripMarkdown(ev.summary)}</span>
                    </li>
                  ))}
                </ul>
              </section>
            )}
          </div>
        </section>
      )}

      {/* 480px Stage Side Panel (Project-Stage.png & Project-StageLive.png) */}
      {selected && openStage && (
        <aside
          className="m-panel"
          style={{
            width: 480,
            maxWidth: '100%',
            flex: 'none',
            borderLeft: '1px solid var(--rule)',
            background: 'var(--bg)',
            display: 'flex',
            flexDirection: 'column',
            minHeight: 0,
            position: 'relative',
          }}
        >
          <header
            style={{
              height: 64,
              flex: 'none',
              display: 'flex',
              alignItems: 'center',
              gap: 10,
              padding: '0 16px 0 24px',
              borderBottom: '1px solid var(--rule)',
            }}
          >
            <div style={{ flex: 1, minWidth: 0 }}>
              <h3
                style={{
                  margin: 0,
                  fontSize: 15,
                  fontWeight: 500,
                  whiteSpace: 'nowrap',
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                  lineHeight: 1.25,
                }}
              >
                {openStage.title}
              </h3>
              <div className="r-mono" style={{ marginTop: 4 }}>
                STAGE {openStage.position} OF {selected.stages.length}
              </div>
            </div>

            <button
              type="button"
              className="m-icon"
              aria-label="More stage actions"
              onClick={() =>
                setStageMenuMode((m) => (m === 'closed' ? 'main' : 'closed'))
              }
            >
              <MoreHorizontal size={18} strokeWidth={1.6} />
            </button>
            <button
              type="button"
              className="m-icon"
              aria-label="Close stage panel"
              onClick={() => setOpenStageId(null)}
            >
              <X size={18} strokeWidth={1.6} />
            </button>

            {/* Stage ⋯ Menu & Change Agent Submenu */}
            {stageMenuMode !== 'closed' && (
              <>
                <div
                  className="fixed inset-0 z-30"
                  onClick={() => setStageMenuMode('closed')}
                />
                <div
                  className="m-menu"
                  style={{
                    position: 'absolute',
                    top: 56,
                    right: 48,
                    zIndex: 40,
                    width: 240,
                    background: 'var(--raised)',
                    border: '1.5px solid var(--rule)',
                    borderRadius: 20,
                    padding: 6,
                    display: 'flex',
                    flexDirection: 'column',
                    gap: 2,
                  }}
                >
                  {stageMenuMode === 'main' ? (
                    <>
                      <button
                        type="button"
                        onClick={() => {
                          setStageMenuMode('closed');
                          void api.runStage(selected.id, openStage.id).then(() => {
                            onRefresh();
                            onNotify('Stage started');
                          });
                        }}
                        className="m-row text-left"
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          gap: 10,
                          padding: '9px 12px',
                          borderRadius: 12,
                          fontSize: 14,
                        }}
                      >
                        <RefreshCw size={15} strokeWidth={1.6} />
                        Redo this stage
                      </button>
                      <button
                        type="button"
                        onClick={() => setStageMenuMode('agent')}
                        className="m-row text-left"
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          gap: 10,
                          padding: '9px 12px',
                          borderRadius: 12,
                          fontSize: 14,
                        }}
                      >
                        <UserCheck size={15} strokeWidth={1.6} />
                        Change agent
                      </button>
                      <button
                        type="button"
                        onClick={() => setStageMenuMode('model')}
                        className="m-row text-left"
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          gap: 10,
                          padding: '9px 12px',
                          borderRadius: 12,
                          fontSize: 14,
                        }}
                      >
                        <Cpu size={15} strokeWidth={1.6} />
                        Change model
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          setStageMenuMode('closed');
                          setShowRawLog((v) => !v);
                        }}
                        className="m-row text-left"
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          gap: 10,
                          padding: '9px 12px',
                          borderRadius: 12,
                          fontSize: 14,
                        }}
                      >
                        <FileText size={15} strokeWidth={1.6} />
                        {showRawLog ? 'Hide raw log' : 'View raw log'}
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          setStageMenuMode('closed');
                          onNotify(`Stage folder: ${openStage.write_scope || '~/clients'}`);
                        }}
                        className="m-row text-left"
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          gap: 10,
                          padding: '9px 12px',
                          borderRadius: 12,
                          fontSize: 14,
                        }}
                      >
                        <Folder size={15} strokeWidth={1.6} />
                        Open the stage folder
                      </button>
                      <div style={{ height: 1, background: 'var(--rule)', margin: '4px 6px' }} />
                      <button
                        type="button"
                        onClick={() => {
                          setStageMenuMode('closed');
                          setConfirmRemoveStage(openStage);
                        }}
                        className="m-row text-left"
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          gap: 10,
                          padding: '9px 12px',
                          borderRadius: 12,
                          fontSize: 14,
                          color: 'var(--red)',
                        }}
                      >
                        <Trash2 size={15} strokeWidth={1.6} />
                        Remove stage…
                      </button>
                    </>
                  ) : stageMenuMode === 'model' ? (
                    <>
                      <button
                        type="button"
                        onClick={() => setStageMenuMode('main')}
                        className="m-row text-left"
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          gap: 8,
                          padding: '8px 10px',
                          borderRadius: 12,
                          fontSize: 13,
                          color: 'var(--muted)',
                          borderBottom: '1px solid var(--rule)',
                          marginBottom: 4,
                        }}
                      >
                        <ChevronLeft size={14} strokeWidth={1.7} />
                        Change model
                      </button>
                      {STAGE_MODEL_OPTIONS.map((opt) => {
                        const isCurrent =
                          opt.provider === null
                            ? !openStage.provider_hint && !openStage.model_hint
                            : openStage.provider_hint === opt.provider &&
                              openStage.model_hint === opt.model;
                        return (
                          <button
                            key={opt.key}
                            type="button"
                            onClick={() =>
                              handleChangeStageModel(openStage, opt.provider, opt.model, opt.label)
                            }
                            className="m-row text-left"
                            style={{
                              display: 'flex',
                              alignItems: 'center',
                              justifyContent: 'space-between',
                              padding: '9px 12px',
                              borderRadius: 12,
                              fontSize: 14,
                            }}
                          >
                            <span>
                              {opt.label}
                              {opt.sublabel && (
                                <span style={{ color: 'var(--muted)', fontSize: 13 }}>
                                  {' '}· {opt.sublabel}
                                </span>
                              )}
                            </span>
                            {isCurrent && <Check size={15} strokeWidth={1.8} />}
                          </button>
                        );
                      })}
                    </>
                  ) : (
                    <>
                      <button
                        type="button"
                        onClick={() => setStageMenuMode('main')}
                        className="m-row text-left"
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          gap: 8,
                          padding: '8px 10px',
                          borderRadius: 12,
                          fontSize: 13,
                          color: 'var(--muted)',
                          borderBottom: '1px solid var(--rule)',
                          marginBottom: 4,
                        }}
                      >
                        <ChevronLeft size={14} strokeWidth={1.7} />
                        Change agent
                      </button>
                      {agents.map((ag) => {
                        const isCurrent = openStage.owner === ag.id;
                        const disabled = ag.status === 'offline' && !ag.run_on_hub && !isCurrent;
                        return (
                          <button
                            key={ag.id}
                            type="button"
                            disabled={disabled}
                            onClick={() => handleMoveStageAgent(openStage, ag.id)}
                            className="m-row text-left"
                            style={{
                              display: 'flex',
                              alignItems: 'center',
                              justifyContent: 'space-between',
                              padding: '9px 12px',
                              borderRadius: 12,
                              fontSize: 14,
                              opacity: disabled ? 0.45 : 1,
                              cursor: disabled ? 'not-allowed' : 'pointer',
                            }}
                          >
                            <span>
                              {ag.name}{' '}
                              <span style={{ color: 'var(--muted)', fontSize: 13 }}>
                                · {disabled ? 'Offline' : ag.title}
                              </span>
                            </span>
                            {isCurrent && <Check size={15} strokeWidth={1.8} />}
                          </button>
                        );
                      })}
                    </>
                  )}
                </div>
              </>
            )}
          </header>

          <div
            className="flex-1 overflow-y-auto"
            style={{ padding: '20px 24px', display: 'flex', flexDirection: 'column', gap: 18 }}
          >
            {/* Status + Agent + Time */}
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
                <StatusBadge word={stageStateToWord(openStage.state)} />
                <span style={{ fontSize: 13, color: 'var(--muted)' }}>
                  {agentDisplayName(openStage.owner)}
                  {openStage.completed_at
                    ? ` · ${formatShortDate(openStage.completed_at)}`
                    : openStage.started_at
                      ? ` · started ${formatShortDate(openStage.started_at)}`
                      : ''}
                </span>
              </div>
              {(() => {
                const u = openStage.usage;
                const prov = u?.provider || openStage.provider_hint || openStage.author_provider;
                const mod = u?.model || openStage.model_hint;
                const provLabel =
                  prov === 'openai'
                    ? 'Codex'
                    : prov === 'gemini'
                      ? 'Gemini'
                      : prov === 'anthropic'
                        ? 'Claude'
                        : prov;
                const parts: string[] = [];
                if (provLabel || mod) {
                  parts.push(
                    [provLabel, mod && mod !== 'default' ? mod : null, u?.effort || openStage.effort]
                      .filter(Boolean)
                      .join(' · ')
                  );
                }
                if (u?.duration_ms) {
                  const s = Math.round(u.duration_ms / 1000);
                  parts.push(s >= 60 ? `${Math.floor(s / 60)}m ${s % 60}s` : `${s}s`);
                }
                const totalTok =
                  (u?.input_tokens || 0) +
                  (u?.output_tokens || 0) +
                  (u?.cache_read_tokens || 0) +
                  (u?.cache_write_tokens || 0);
                if (totalTok > 0) {
                  parts.push(
                    totalTok >= 1000
                      ? `${Math.round(totalTok / 1000)}k tok`
                      : `${totalTok} tok`
                  );
                }
                if (typeof u?.cost_usd === 'number' && u.cost_usd > 0) {
                  parts.push(`~$${u.cost_usd.toFixed(2)}`);
                }
                if (typeof u?.subagent_count === 'number' && u.subagent_count > 0) {
                  parts.push(`${u.subagent_count} subagent${u.subagent_count === 1 ? '' : 's'}`);
                }
                if (parts.length === 0) return null;
                return (
                  <div className="r-mono" style={{ fontSize: 11, color: 'var(--muted)' }}>
                    {parts.join(' · ')}
                  </div>
                );
              })()}
            </div>

            {/* Live running card (Project-StageLive.png) */}
            {openStage.state === 'running' && (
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
                  {(() => {
                    const liveSteps = getReadableStageSteps(openStage, formatShortDate);
                    const latestStep = liveSteps[liveSteps.length - 1]?.text || 'Working on stage';
                    return (
                      <>
                        <div style={{ fontSize: 14, fontWeight: 500, color: 'var(--text)', lineHeight: 1.3 }}>
                          {stripMarkdown(latestStep)}
                        </div>
                        <div style={{ fontSize: 12, color: 'var(--muted)', marginTop: 3 }}>
                          Step {Math.max(1, liveSteps.length)} of about 5
                        </div>
                        <div
                          className="m-prog"
                          style={
                            {
                              marginTop: 10,
                              '--from': '15%',
                              '--to': `${Math.min(90, Math.max(20, liveSteps.length * 20))}%`,
                            } as React.CSSProperties
                          }
                        >
                          <i />
                        </div>
                      </>
                    );
                  })()}
                </div>
                <button
                  type="button"
                  onClick={() =>
                    api.stopStage(selected.id, openStage.id).then(() => {
                      onRefresh();
                      onNotify('Stage stopped');
                    })
                  }
                  className="r-btn-secondary"
                >
                  <Pause size={13} strokeWidth={1.7} />
                  Stop
                </button>
              </div>
            )}

            {/* Offline agent warning inside stage panel */}
            {openStage.state !== 'completed' &&
              openStage.state !== 'skipped' &&
              (() => {
                const ownerAgent = agents.find((a) => a.id === openStage.owner);
                if (!ownerAgent || ownerAgent.status !== 'offline' || ownerAgent.run_on_hub) {
                  return null;
                }
                return (
                  <div
                    style={{
                      border: '1.5px solid var(--red)',
                      borderRadius: 16,
                      padding: '12px 14px',
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      gap: 12,
                    }}
                  >
                    <div style={{ fontSize: 13, lineHeight: 1.4, color: 'var(--text)' }}>
                      <div>
                        {ownerAgent.machine_name || `${ownerAgent.name}’s Mac`} is offline
                      </div>
                      <div style={{ fontSize: 12, color: 'var(--muted)', marginTop: 2 }}>
                        Change agent to run this stage now, or connect the Mac.
                      </div>
                    </div>
                    <button
                      type="button"
                      onClick={() => setStageMenuMode('agent')}
                      className="r-btn-secondary"
                    >
                      <span className="lbl">Change agent</span>
                    </button>
                  </div>
                );
              })()}

            {/* Quick actions for queued/stopped/approval stages */}
            {(openStage.state === 'ready' ||
              openStage.state === 'pending' ||
              openStage.state === 'failed' ||
              openStage.state === 'needs_approval') && (
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
                {(openStage.state === 'ready' ||
                  openStage.state === 'pending' ||
                  openStage.state === 'failed') && (
                  <button
                    type="button"
                    onClick={() =>
                      api.runStage(selected.id, openStage.id).then(() => {
                        onRefresh();
                        onNotify('Stage started');
                      })
                    }
                    className="r-btn-primary"
                  >
                    <Play size={14} strokeWidth={1.8} />
                    {openStage.state === 'failed' ? 'Try again' : 'Run stage'}
                  </button>
                )}
                {openStage.state === 'needs_approval' && (
                  <button
                    type="button"
                    onClick={() =>
                      api.approveStage(selected.id, openStage.id).then(() => {
                        onRefresh();
                        onNotify('Stage approved');
                      })
                    }
                    className="r-btn-primary"
                  >
                    <Check size={14} strokeWidth={1.8} />
                    Approve and continue
                  </button>
                )}
              </div>
            )}

            {/* Summary or description (Item #1: render markdown cleanly) */}
            <p style={{ margin: 0, fontSize: 15, lineHeight: 1.5, color: 'var(--text)' }}>
              <InlineMarkdown text={openStage.output_summary || openStage.description} />
            </p>

            {openStage.error_message && (
              <div
                style={{
                  border: '1.5px solid var(--red)',
                  borderRadius: 16,
                  padding: '12px 14px',
                  fontSize: 13,
                  color: 'var(--text)',
                }}
              >
                {openStage.error_message}
              </div>
            )}

            {/* HAND-OFF / clickable Dropbox previews */}
            {(stageFiles.length > 0 ||
              openStage.artifacts.length > 0 ||
              openStage.deliverables.length > 0) && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                <span className="r-mono">{stageFiles.length > 0 ? 'FILES & PREVIEWS' : 'HAND-OFF'}</span>

                {stageFiles.some((f) => f.kind === 'image' || f.kind === 'svg') && (
                  <div
                    style={{
                      display: 'grid',
                      gridTemplateColumns: 'repeat(auto-fill, minmax(136px, 1fr))',
                      gap: 8,
                    }}
                  >
                    {stageFiles
                      .map((f, idx) => ({ f, idx }))
                      .filter(({ f }) => f.kind === 'image' || f.kind === 'svg')
                      .slice(0, 6)
                      .map(({ f, idx }) => (
                        <button
                          key={f.relPath}
                          type="button"
                          onClick={() => setPreviewState({ files: stageFiles, index: idx })}
                          title={`Preview Clients/${f.relPath}`}
                          style={{
                            border: '1.5px solid var(--rule)',
                            borderRadius: 12,
                            overflow: 'hidden',
                            background: '#0D0D10',
                            textAlign: 'left',
                            cursor: 'pointer',
                            padding: 0,
                            display: 'flex',
                            flexDirection: 'column',
                          }}
                          className="hover:border-white/30 transition-colors"
                        >
                          <div
                            style={{
                              height: 76,
                              width: '100%',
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
                                display: 'block',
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
                  {stageFiles.length > 0
                    ? stageFiles.map((f, idx) => (
                        <button
                          key={f.relPath}
                          type="button"
                          onClick={() => setPreviewState({ files: stageFiles, index: idx })}
                          className="r-chip hover:border-white/30 transition-colors"
                          style={{ cursor: 'pointer', background: 'transparent' }}
                          title={`Preview Clients/${f.relPath}`}
                        >
                          <DeliverableIcon kind={f.kind} size={14} />
                          <span>{f.name}</span>
                        </button>
                      ))
                    : openStage.artifacts.length > 0
                      ? openStage.artifacts.map((art, i) => (
                          <span
                            key={i}
                            className="r-chip"
                            title={art.path || art.url || art.name}
                          >
                            {art.name.toLowerCase().includes('folder') ? (
                              <Folder size={14} strokeWidth={1.6} />
                            ) : (
                              <FileText size={14} strokeWidth={1.6} />
                            )}
                            {art.name}
                          </span>
                        ))
                      : openStage.deliverables.map((d, i) => (
                          <span
                            key={i}
                            className="r-chip"
                            title={openStage.write_scope || d}
                          >
                            <FileText size={14} strokeWidth={1.6} />
                            {d}
                          </span>
                        ))}
                </div>
              </div>
            )}

            {/* HACE REVIEW (Hosted asset review & client links) */}
            {haceStatus?.configured && openStage.state !== 'running' && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                  <span className="r-mono">HACE REVIEW</span>
                  {selected.reviewer_email && (
                    <span style={{ fontSize: 11, color: 'var(--muted)' }}>
                      {selected.reviewer_email}
                    </span>
                  )}
                </div>

                {stageHaceReviews.length > 0 && (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                    {stageHaceReviews.map((rev) => {
                      const isOpen = rev.status === 'open' || rev.status === 'uploading';
                      const statusLabel =
                        rev.status === 'completed'
                          ? rev.decision === 'approved'
                            ? 'Approved'
                            : 'Changes requested'
                          : rev.status === 'open'
                            ? 'Open for review'
                            : rev.status === 'uploading'
                              ? 'Uploading'
                              : rev.status === 'expired'
                                ? 'Expired'
                                : 'Canceled';
                      const statusColor =
                        rev.decision === 'approved'
                          ? 'var(--green)'
                          : rev.decision === 'changes_requested'
                            ? 'var(--red)'
                            : isOpen
                              ? 'var(--blue)'
                              : 'var(--muted)';

                      return (
                        <div
                          key={rev.id}
                          style={{
                            border: '1.5px solid var(--rule)',
                            borderRadius: 16,
                            padding: '12px 14px',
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
                              gap: 8,
                            }}
                          >
                            <span style={{ fontSize: 13, fontWeight: 500 }}>
                              Round {rev.round_number}
                              {rev.mode === 'test' ? ' · test' : ''}
                            </span>
                            <span
                              className="r-mono"
                              style={{ color: statusColor, fontSize: 11 }}
                            >
                              {statusLabel.toUpperCase()}
                            </span>
                          </div>

                          {isOpen && rev.links.length > 0 && (
                            <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                              {rev.links.map((link) => (
                                <div
                                  key={link.email}
                                  style={{
                                    display: 'flex',
                                    alignItems: 'center',
                                    justifyContent: 'space-between',
                                    gap: 8,
                                    fontSize: 12.5,
                                    color: 'var(--muted)',
                                  }}
                                >
                                  <span
                                    style={{
                                      overflow: 'hidden',
                                      textOverflow: 'ellipsis',
                                      whiteSpace: 'nowrap',
                                    }}
                                  >
                                    {link.email}
                                  </span>
                                  <div style={{ display: 'flex', gap: 6, flex: 'none' }}>
                                    <button
                                      type="button"
                                      onClick={() => {
                                        void navigator.clipboard?.writeText(link.url);
                                        onNotify(`Copied review link for ${link.email}`);
                                      }}
                                      className="r-btn-secondary"
                                      style={{ height: 28, padding: '0 10px', fontSize: 12 }}
                                    >
                                      <Copy size={12} />
                                      <span className="lbl">Copy link</span>
                                    </button>
                                    <a
                                      href={link.url}
                                      target="_blank"
                                      rel="noreferrer"
                                      className="r-btn-secondary"
                                      style={{
                                        height: 28,
                                        padding: '0 10px',
                                        fontSize: 12,
                                        textDecoration: 'none',
                                      }}
                                    >
                                      <ExternalLink size={12} />
                                      <span className="lbl">Open</span>
                                    </a>
                                  </div>
                                </div>
                              ))}
                            </div>
                          )}

                          {rev.summary && (
                            <div style={{ fontSize: 13, color: 'var(--text)', lineHeight: 1.45 }}>
                              {rev.summary}
                            </div>
                          )}

                          {rev.comments && rev.comments.length > 0 && (
                            <ul
                              style={{
                                margin: 0,
                                paddingLeft: 18,
                                fontSize: 12.5,
                                color: 'var(--muted)',
                                display: 'flex',
                                flexDirection: 'column',
                                gap: 4,
                              }}
                            >
                              {rev.comments.map((c, ci) => (
                                <li key={ci}>{c.text}</li>
                              ))}
                            </ul>
                          )}

                          {isOpen && (
                            <div style={{ display: 'flex', gap: 8 }}>
                              <button
                                type="button"
                                disabled={busy === `hace-poll-${rev.id}`}
                                onClick={async () => {
                                  setBusy(`hace-poll-${rev.id}`);
                                  try {
                                    const res = await api.pollHaceReview(rev.id);
                                    onRefresh();
                                    onNotify(
                                      res.changed
                                        ? `Hace review updated: ${res.review.decision || res.review.status}`
                                        : 'Still waiting for reviewer'
                                    );
                                  } catch (err) {
                                    onNotify((err as Error).message);
                                  } finally {
                                    setBusy(null);
                                  }
                                }}
                                className="r-btn-secondary"
                                style={{ height: 30, padding: '0 12px', fontSize: 12 }}
                              >
                                <RefreshCw size={12} />
                                <span className="lbl">
                                  {busy === `hace-poll-${rev.id}` ? 'Checking…' : 'Check status'}
                                </span>
                              </button>
                              <button
                                type="button"
                                disabled={busy === `hace-cancel-${rev.id}`}
                                onClick={async () => {
                                  setBusy(`hace-cancel-${rev.id}`);
                                  try {
                                    await api.cancelHaceReview(rev.id, 'Canceled from Relay');
                                    onRefresh();
                                    onNotify('Hace review canceled');
                                  } catch (err) {
                                    onNotify((err as Error).message);
                                  } finally {
                                    setBusy(null);
                                  }
                                }}
                                className="r-btn-secondary"
                                style={{ height: 30, padding: '0 12px', fontSize: 12 }}
                              >
                                <span className="lbl">Cancel</span>
                              </button>
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}

                {showHaceSendBox ? (
                  <div
                    style={{
                      border: '1.5px solid var(--rule)',
                      borderRadius: 16,
                      padding: '12px 14px',
                      display: 'flex',
                      flexDirection: 'column',
                      gap: 10,
                    }}
                  >
                    <label style={{ fontSize: 12, color: 'var(--muted)' }}>
                      Reviewer email(s)
                    </label>
                    <input
                      type="text"
                      value={haceEmailDraft}
                      onChange={(e) => setHaceEmailDraft(e.target.value)}
                      placeholder={haceStatus.default_reviewer_email || 'luke@joinamply.com'}
                      className="r-field"
                      style={{ height: 36 }}
                    />
                    <div style={{ display: 'flex', gap: 8 }}>
                      <button
                        type="button"
                        disabled={busy === 'hace-send'}
                        onClick={async () => {
                          setBusy('hace-send');
                          try {
                            const emailVal = haceEmailDraft.trim();
                            if (emailVal && emailVal !== selected.reviewer_email) {
                              await api.updateProject(selected.id, { reviewer_email: emailVal });
                            }
                            const res = await api.sendStageToHace(selected.id, openStage.id, {
                              reviewers: emailVal || undefined,
                            });
                            setShowHaceSendBox(false);
                            onRefresh();
                            onNotify(`Sent Round ${res.review.round_number} to Hace`);
                          } catch (err) {
                            onNotify((err as Error).message);
                          } finally {
                            setBusy(null);
                          }
                        }}
                        className={`r-btn-primary${busy === 'hace-send' ? ' r-btn-working' : ''}`}
                      >
                        {busy === 'hace-send' ? (
                          <RelayMark size={13} flip />
                        ) : (
                          <Send size={13} strokeWidth={1.7} />
                        )}
                        <span className="lbl">
                          {busy === 'hace-send' ? 'Uploading to Hace…' : 'Open review in Hace'}
                        </span>
                      </button>
                      <button
                        type="button"
                        onClick={() => setShowHaceSendBox(false)}
                        className="r-btn-secondary"
                      >
                        <span className="lbl">Cancel</span>
                      </button>
                    </div>
                  </div>
                ) : (
                  <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                    <button
                      type="button"
                      onClick={() => setShowHaceSendBox(true)}
                      className="r-btn-secondary"
                    >
                      <Send size={14} strokeWidth={1.6} />
                      <span className="lbl">
                        {stageHaceReviews.length > 0 ? 'Send new round to Hace' : 'Send to Hace'}
                      </span>
                    </button>
                    <button
                      type="button"
                      disabled={busy === 'hace-client-send'}
                      onClick={async () => {
                        const clientEmail = window.prompt(
                          'Client reviewer email (client comments will come to your Needs you inbox first before any agent runs):'
                        );
                        if (!clientEmail || !clientEmail.trim()) return;
                        setBusy('hace-client-send');
                        try {
                          const res = await api.sendStageToClientHace(
                            selected.id,
                            openStage.id,
                            clientEmail.trim()
                          );
                          const url = res.review.links?.[0]?.url;
                          if (url && navigator.clipboard) {
                            void navigator.clipboard.writeText(url);
                          }
                          onRefresh();
                          onNotify(
                            url
                              ? `Client Hace link created & copied for ${clientEmail.trim()}`
                              : `Client Hace review created for ${clientEmail.trim()}`
                          );
                        } catch (err) {
                          onNotify((err as Error).message);
                        } finally {
                          setBusy(null);
                        }
                      }}
                      className="r-btn-quiet"
                    >
                      <ExternalLink size={14} strokeWidth={1.6} />
                      <span className="lbl">
                        {busy === 'hace-client-send' ? 'Creating client link…' : 'Send to client in Hace'}
                      </span>
                    </button>
                  </div>
                )}
              </div>
            )}

            {/* REVIEWS (Items #1 & #5: one clean row per review; hide heading on low-risk with no reviews) */}
            {openStage.state !== 'running' &&
              ((openStage.reviews && openStage.reviews.length > 0) ||
                openStage.review_status === 'passed' ||
                openStage.review_status === 'blocked' ||
                openStage.risk_tier >= 1) && (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                  <span className="r-mono">REVIEWS</span>
                  {openStage.reviews && openStage.reviews.length > 0 ? (
                    <div
                      style={{
                        border: '1.5px solid var(--rule)',
                        borderRadius: 16,
                        overflow: 'hidden',
                      }}
                    >
                      {openStage.reviews.map((rev, i) => (
                        <div
                          key={rev.number}
                          style={{
                            padding: '12px 14px',
                            borderBottom:
                              i === openStage.reviews.length - 1 ? 'none' : '1px solid var(--rule)',
                            display: 'flex',
                            alignItems: 'flex-start',
                            gap: 10,
                          }}
                        >
                          <ShieldCheck
                            size={16}
                            strokeWidth={1.7}
                            style={{
                              color: rev.passed ? 'var(--green)' : 'var(--red)',
                              flex: 'none',
                              marginTop: 2,
                            }}
                          />
                          <div style={{ minWidth: 0 }}>
                            <div style={{ fontSize: 13, fontWeight: 500 }}>
                              Review {rev.number} · {rev.passed ? 'passed' : 'needs changes'}
                            </div>
                            <div
                              className="r-clamp-2"
                              style={{ fontSize: 12, color: 'var(--muted)', marginTop: 2 }}
                            >
                              {stripMarkdown(rev.summary)}{' '}
                              <span className="r-date">{formatShortDate(rev.created_at)}</span>
                            </div>
                          </div>
                        </div>
                      ))}
                    </div>
                  ) : openStage.review_summary ? (
                    <div
                      style={{
                        border: '1.5px solid var(--rule)',
                        borderRadius: 16,
                        padding: '12px 14px',
                        display: 'flex',
                        alignItems: 'flex-start',
                        gap: 10,
                      }}
                    >
                      <ShieldCheck
                        size={16}
                        strokeWidth={1.7}
                        style={{
                          color: openStage.review_status === 'blocked' ? 'var(--red)' : 'var(--green)',
                          flex: 'none',
                          marginTop: 2,
                        }}
                      />
                      <div style={{ minWidth: 0 }}>
                        <div style={{ fontSize: 13, fontWeight: 500 }}>
                          Review 1 · {openStage.review_status === 'blocked' ? 'needs changes' : 'passed'}
                        </div>
                        <div
                          className="r-clamp-2"
                          style={{ fontSize: 12, color: 'var(--muted)', marginTop: 2 }}
                        >
                          {stripMarkdown(openStage.review_summary).slice(0, 110)}
                        </div>
                      </div>
                    </div>
                  ) : null}

                  <div>
                    <button
                      type="button"
                      disabled={busy === 'review'}
                      onClick={async () => {
                        setBusy('review');
                        try {
                          await api.reviewStage(selected.id, openStage.id);
                          onRefresh();
                          onNotify('Review finished');
                        } finally {
                          setBusy(null);
                        }
                      }}
                      className="r-btn-secondary"
                    >
                      <ShieldCheck size={14} strokeWidth={1.6} />
                      {busy === 'review' ? 'Reviewing…' : 'Ask for another review'}
                    </button>
                  </div>
                </div>
              )}

            {/* STEPS with times (Item #20: always show steps on running and finished stages) */}
            {(() => {
              const displaySteps = getReadableStageSteps(openStage, formatShortDate);
              if (displaySteps.length === 0) return null;
              return (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                  <span className="r-mono">STEPS</span>
                  <ul
                    style={{
                      margin: 0,
                      padding: 0,
                      listStyle: 'none',
                      display: 'flex',
                      flexDirection: 'column',
                      gap: 10,
                    }}
                  >
                    {displaySteps.map((st, i) => (
                      <li
                        key={i}
                        className="m-line"
                        style={{
                          display: 'grid',
                          gridTemplateColumns: '42px minmax(0,1fr)',
                          gap: 10,
                          fontSize: 13,
                          lineHeight: 1.3,
                        }}
                      >
                        <span
                          className="r-date"
                          style={{ paddingTop: 1, fontVariantNumeric: 'tabular-nums' }}
                        >
                          {st.time}
                        </span>
                        <span style={{ color: 'var(--text)', overflowWrap: 'anywhere' }}>
                          {stripMarkdown(st.text)}
                        </span>
                      </li>
                    ))}
                  </ul>
                </div>
              );
            })()}

            {/* Raw log & full review report tucked behind ⋯ More (Items #1 & #25) */}
            {showRawLog && (openStage.live_log || openStage.review_summary) && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                {openStage.review_summary && (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                    <span className="r-mono">FULL REVIEW REPORT</span>
                    <pre
                      style={{
                        margin: 0,
                        padding: 12,
                        borderRadius: 14,
                        border: '1px solid var(--rule)',
                        background: 'var(--sidebar)',
                        fontFamily: 'var(--font-mono)',
                        fontSize: 11,
                        lineHeight: 1.5,
                        color: 'var(--muted)',
                        whiteSpace: 'pre-wrap',
                        maxHeight: 220,
                        overflowY: 'auto',
                      }}
                    >
                      {openStage.review_summary}
                    </pre>
                  </div>
                )}
                {openStage.live_log && (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                    <span className="r-mono">RAW LOG</span>
                    <pre
                      style={{
                        margin: 0,
                        padding: 12,
                        borderRadius: 14,
                        border: '1px solid var(--rule)',
                        background: 'var(--sidebar)',
                        fontFamily: 'var(--font-mono)',
                        fontSize: 11,
                        lineHeight: 1.5,
                        color: 'var(--muted)',
                        whiteSpace: 'pre-wrap',
                        maxHeight: 220,
                        overflowY: 'auto',
                      }}
                    >
                      {openStage.live_log}
                    </pre>
                  </div>
                )}
              </div>
            )}
          </div>
        </aside>
      )}

      {/* Only 2 Confirm Dialogs in the app: Delete project & Remove stage */}
      <ConfirmDialog
        open={confirmDeleteProject && Boolean(selected)}
        title={`Delete “${selected?.title}”?`}
        body="The brief, stages and activity are deleted. Files the agents made stay in the client folder."
        confirmLabel="Delete project"
        onCancel={() => setConfirmDeleteProject(false)}
        onConfirm={() => void handleDeleteProject()}
      />

      <ConfirmDialog
        open={Boolean(confirmRemoveStage)}
        title={`Remove “${confirmRemoveStage?.title}”?`}
        body="Files stay in the stage folder; later stages move up one."
        confirmLabel="Remove stage"
        onCancel={() => setConfirmRemoveStage(null)}
        onConfirm={() => void handleRemoveStage()}
      />

      {previewState && (
        <FilePreviewModal
          files={previewState.files}
          initialIndex={previewState.index}
          onClose={() => setPreviewState(null)}
        />
      )}
    </div>
  );
}

function ProjectDot({
  state,
  hasWaiting,
  size = 7,
}: {
  state: ProjectWithStages['state'];
  hasWaiting: boolean;
  size?: number;
}) {
  if (hasWaiting || state === 'brief_review' || state === 'waiting_approval') {
    return (
      <span
        aria-hidden="true"
        className="m-wait"
        style={{
          width: size,
          height: size,
          borderRadius: size / 2,
          background: 'var(--blue)',
          flex: 'none',
          display: 'inline-block',
        }}
      />
    );
  }
  if (state === 'in_progress' || state === 'planning' || state === 'intake') {
    return (
      <span
        aria-hidden="true"
        className="m-live"
        style={{
          width: size,
          height: size,
          borderRadius: size / 2,
          background: 'var(--green)',
          flex: 'none',
          display: 'inline-block',
        }}
      />
    );
  }
  if (state === 'failed') {
    return (
      <span
        aria-hidden="true"
        style={{
          width: size,
          height: size,
          borderRadius: size / 2,
          background: 'var(--red)',
          flex: 'none',
          display: 'inline-block',
        }}
      />
    );
  }
  if (state === 'paused') {
    return (
      <span
        aria-hidden="true"
        style={{
          width: size,
          height: size,
          borderRadius: size / 2,
          border: '1.5px solid var(--grey-dot)',
          background: 'transparent',
          flex: 'none',
          display: 'inline-block',
        }}
      />
    );
  }
  return (
    <span
      aria-hidden="true"
      style={{
        width: size,
        height: size,
        borderRadius: size / 2,
        background: 'var(--grey-dot)',
        flex: 'none',
        display: 'inline-block',
      }}
    />
  );
}
