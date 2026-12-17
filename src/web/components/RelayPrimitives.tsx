import React, { useEffect, useRef, useState } from 'react';
import { Bold, Italic, Link2, List, ListOrdered } from 'lucide-react';
import QRCode from 'qrcode';
import type { StageState } from '@shared/types';

export function RelayMark({ size = 16, flip = false }: { size?: number; flip?: boolean }) {
  const width = Math.round((size * 12) / 16);
  const svg = (
    <svg
      aria-hidden="true"
      width={width}
      height={size}
      viewBox="4.368 1.400 15.264 21.200"
      style={{ display: 'block', flex: 'none' }}
    >
      <path
        d="M4.84 1.67Q12 2.27 19.16 1.67A0.19 0.19 0 0 1 19.32 1.98Q15.32 6.66 12.16 11.95A0.19 0.19 0 0 1 11.84 11.95Q8.68 6.66 4.68 1.98A0.19 0.19 0 0 1 4.84 1.67ZM4.68 22.02Q8.68 17.34 11.84 12.05A0.19 0.19 0 0 1 12.16 12.05Q15.32 17.34 19.32 22.02A0.19 0.19 0 0 1 19.16 22.33Q12 21.73 4.84 22.33A0.19 0.19 0 0 1 4.68 22.02Z"
        fill="currentColor"
      />
    </svg>
  );
  return flip ? <span className="m-flip">{svg}</span> : svg;
}

export type StatusWord =
  | 'Running'
  | 'Working'
  | 'Reviewing'
  | 'In queue'
  | 'Waiting on you'
  | 'Done'
  | 'Idle'
  | 'Offline'
  | 'Resting'
  | 'Stopped'
  | 'Up next'
  | 'Online';

export function StatusBadge({ word }: { word: StatusWord }) {
  let dotColor = 'var(--grey-dot)';
  let textColor = 'var(--muted)';
  let dotClass = '';

  if (word === 'Running' || word === 'Working') {
    dotColor = 'var(--green)';
    dotClass = 'm-live';
  } else if (word === 'Reviewing' || word === 'Online') {
    dotColor = 'var(--green)';
  } else if (word === 'Waiting on you') {
    dotColor = 'var(--blue)';
    textColor = 'var(--blue)';
    dotClass = 'm-wait';
  } else if (word === 'In queue') {
    dotColor = 'var(--blue)';
    textColor = 'var(--muted)';
  } else if (word === 'Stopped') {
    dotColor = 'var(--red)';
    textColor = 'var(--red)';
  } else if (word === 'Up next') {
    dotColor = 'var(--dot-idle)';
  }

  return (
    <span
      style={{
        display: 'inline-flex',
        alignItems: 'center',
        gap: 8,
        whiteSpace: 'nowrap',
        fontSize: 13,
        color: textColor,
      }}
    >
      <span
        aria-hidden="true"
        className={dotClass}
        style={{
          width: 8,
          height: 8,
          borderRadius: 4,
          background: dotColor,
          flex: 'none',
          display: 'inline-block',
        }}
      />
      <span className="lbl">{word}</span>
    </span>
  );
}

export function stageStateToWord(state: StageState): StatusWord {
  switch (state) {
    case 'running':
      return 'Running';
    case 'queued':
      return 'In queue';
    case 'needs_approval':
      return 'Waiting on you';
    case 'completed':
    case 'skipped':
      return 'Done';
    case 'failed':
      return 'Stopped';
    default:
      return 'Up next';
  }
}

export function ToggleSwitch({
  checked,
  onChange,
  ariaLabel,
}: {
  checked: boolean;
  onChange: (next: boolean) => void;
  ariaLabel: string;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={ariaLabel}
      onClick={() => onChange(!checked)}
      style={{
        width: 40,
        height: 24,
        borderRadius: 12,
        position: 'relative',
        flex: 'none',
        background: checked ? 'var(--text)' : 'transparent',
        border: checked ? '1.5px solid var(--text)' : '1.5px solid var(--field)',
      }}
    >
      <span
        style={{
          position: 'absolute',
          top: 3,
          left: checked ? 18 : 3,
          width: 15,
          height: 15,
          borderRadius: '50%',
          background: checked ? 'var(--on-primary)' : 'var(--muted)',
          transition: 'left 200ms var(--out), background-color 200ms var(--out)',
        }}
      />
    </button>
  );
}

export function ConfirmDialog({
  open,
  title,
  body,
  confirmLabel,
  onCancel,
  onConfirm,
}: {
  open: boolean;
  title: string;
  body: string;
  confirmLabel: string;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const cancelRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    if (open) {
      cancelRef.current?.focus();
    }
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onCancel();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onCancel]);

  if (!open) return null;

  return (
    <div
      className="m-scrim fixed inset-0 z-50 flex items-center justify-center p-4"
      style={{ background: 'var(--scrim)' }}
      onClick={onCancel}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={title}
        className="m-pop w-full"
        style={{
          maxWidth: 440,
          background: 'var(--raised)',
          border: '1.5px solid var(--rule)',
          borderRadius: 28,
          padding: 24,
          display: 'flex',
          flexDirection: 'column',
          gap: 14,
          boxShadow: 'var(--shadow-elevated)',
        }}
        onClick={(e) => e.stopPropagation()}
      >
        <h2 style={{ margin: 0, fontSize: 18, fontWeight: 500, color: 'var(--text)' }}>{title}</h2>
        <p style={{ margin: 0, fontSize: 14, lineHeight: 1.45, color: 'var(--muted)' }}>{body}</p>
        <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 10, marginTop: 6 }}>
          <button
            ref={cancelRef}
            type="button"
            onClick={onCancel}
            className="r-btn-secondary"
            style={{ height: 36, borderRadius: 18, padding: '0 16px' }}
          >
            <span className="lbl">Cancel</span>
          </button>
          <button type="button" onClick={onConfirm} className="r-btn-danger">
            <span className="lbl">{confirmLabel}</span>
          </button>
        </div>
      </div>
    </div>
  );
}

export interface ToastItem {
  id: number;
  message: string;
  undoLabel?: string;
  onUndo?: () => void;
}

export function ToastHost({
  toast,
  onDismiss,
}: {
  toast: ToastItem | null;
  onDismiss: () => void;
}) {
  useEffect(() => {
    if (!toast) return;
    const t = setTimeout(onDismiss, 5000);
    return () => clearTimeout(t);
  }, [toast, onDismiss]);

  if (!toast) return null;

  return (
    <div
      className="fixed bottom-6 left-1/2 -translate-x-1/2 z-50"
      role="status"
      aria-live="polite"
    >
      <div
        key={toast.id}
        className="m-toast flex items-center gap-4"
        style={{
          background: 'var(--text)',
          color: 'var(--on-primary)',
          borderRadius: 20,
          padding: '10px 16px',
          fontSize: 13,
          fontWeight: 500,
          minWidth: 220,
        }}
      >
        <span className="lbl">{toast.message}</span>
        {toast.onUndo && (
          <button
            type="button"
            onClick={() => {
              toast.onUndo?.();
              onDismiss();
            }}
            style={{
              fontWeight: 600,
              textDecoration: 'underline',
              textUnderlineOffset: 2,
              marginLeft: 4,
            }}
          >
            {toast.undoLabel || 'Undo'}
          </button>
        )}
        <span className="m-timer" />
      </div>
    </div>
  );
}

export function RichTextField({
  label,
  valueHtml,
  onChangeHtml,
  hint,
}: {
  label: string;
  valueHtml: string;
  onChangeHtml: (html: string) => void;
  hint?: string;
}) {
  const ref = useRef<HTMLDivElement | null>(null);
  const initialized = useRef(false);

  useEffect(() => {
    if (ref.current && !initialized.current) {
      ref.current.innerHTML = valueHtml;
      initialized.current = true;
    }
  }, [valueHtml]);

  const exec = (cmd: string, arg?: string) => {
    ref.current?.focus();
    document.execCommand(cmd, false, arg);
    if (ref.current) onChangeHtml(ref.current.innerHTML);
  };

  const insertLink = () => {
    const url = window.prompt('Link URL', 'https://');
    if (url) exec('createLink', url);
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
      <label style={{ fontSize: 13, color: 'var(--muted)' }}>{label}</label>
      <div
        style={{
          border: '1.5px solid var(--field)',
          borderRadius: 12,
          overflow: 'hidden',
          display: 'flex',
          flexDirection: 'column',
        }}
      >
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 2,
            padding: '6px 8px',
            borderBottom: '1px solid var(--rule)',
          }}
        >
          {[
            { icon: Bold, label: 'Bold', action: () => exec('bold') },
            { icon: Italic, label: 'Italic', action: () => exec('italic') },
            { icon: List, label: 'Bulleted list', action: () => exec('insertUnorderedList') },
            { icon: ListOrdered, label: 'Numbered list', action: () => exec('insertOrderedList') },
            { icon: Link2, label: 'Link', action: insertLink },
          ].map(({ icon: Icon, label: aria, action }) => (
            <button
              key={aria}
              type="button"
              aria-label={aria}
              title={aria}
              onMouseDown={(e) => {
                e.preventDefault();
                action();
              }}
              className="m-icon"
              style={{ width: 28, height: 28, borderRadius: 8 }}
            >
              <Icon size={15} strokeWidth={1.7} />
            </button>
          ))}
        </div>
        <div
          ref={ref}
          contentEditable
          suppressContentEditableWarning
          onInput={() => {
            if (ref.current) onChangeHtml(ref.current.innerHTML);
          }}
          className="rt"
          style={{ minHeight: 220, padding: '14px 16px' }}
        />
      </div>
      {hint && <span style={{ fontSize: 12, color: 'var(--quiet)' }}>{hint}</span>}
    </div>
  );
}

export function formatShortDate(iso: string | null): string {
  if (!iso) return '';
  const d = new Date(iso);
  const now = new Date();
  const sameDay =
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate();
  if (sameDay) {
    return d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  }
  return d.toLocaleDateString([], { month: 'short', day: 'numeric' });
}

export function formatTimeAgoCompact(iso: string | null): string {
  if (!iso) return 'offline';
  const sec = Math.max(0, Math.floor((Date.now() - new Date(iso).getTime()) / 1000));
  if (sec < 60) return `${sec} s ago`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min} min ago`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr} h ago`;
  return formatShortDate(iso);
}

export function stripMarkdown(input: string): string {
  return (input || '')
    .replace(/```[\s\S]*?```/g, '')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/\*([^*]+)\*/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/[⚠️✅❌🔴🟢🟡]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

export function InlineMarkdown({ text }: { text: string }) {
  const tokens: React.ReactNode[] = [];
  const regex = /(\*\*[^*]+\*\*|\*[^*]+\*|`[^`]+`)/g;
  let lastIdx = 0;
  let match: RegExpExecArray | null;
  let key = 0;

  while ((match = regex.exec(text)) !== null) {
    if (match.index > lastIdx) {
      tokens.push(text.slice(lastIdx, match.index));
    }
    const raw = match[0];
    if (raw.startsWith('**') && raw.endsWith('**')) {
      tokens.push(
        <strong key={key++} style={{ fontWeight: 600 }}>
          {raw.slice(2, -2)}
        </strong>
      );
    } else if (raw.startsWith('*') && raw.endsWith('*')) {
      tokens.push(<em key={key++}>{raw.slice(1, -1)}</em>);
    } else if (raw.startsWith('`') && raw.endsWith('`')) {
      tokens.push(
        <code
          key={key++}
          style={{
            fontFamily: 'var(--font-mono)',
            fontSize: '0.9em',
          }}
        >
          {raw.slice(1, -1)}
        </code>
      );
    }
    lastIdx = regex.lastIndex;
  }
  if (lastIdx < text.length) {
    tokens.push(text.slice(lastIdx));
  }
  return <>{tokens}</>;
}

export function RealQrCode({ value, size = 132 }: { value: string; size?: number }) {
  const [svgMarkup, setSvgMarkup] = useState<string>('');

  useEffect(() => {
    let active = true;
    void QRCode.toString(value, {
      type: 'svg',
      margin: 1,
      errorCorrectionLevel: 'M',
      color: { dark: '#000000', light: '#00000000' },
    })
      .then((svg) => {
        if (!active) return;
        // Replace fixed dark stroke/fill with currentColor so dark & light themes stay crisp
        const themed = svg
          .replace(/stroke="#000000"/g, 'stroke="currentColor"')
          .replace(/fill="#000000"/g, 'fill="currentColor"');
        setSvgMarkup(themed);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [value]);

  return (
    <div
      aria-label="Pairing QR code"
      style={{
        width: size,
        height: size,
        borderRadius: 18,
        border: '1.5px solid var(--rule)',
        padding: 12,
        color: 'var(--text)',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
      }}
      dangerouslySetInnerHTML={{ __html: svgMarkup }}
    />
  );
}

export function agentDisplayName(id: string): string {
  const low = (id || '').toLowerCase();
  if (low === 'orchestrator' || low === 'relay') return 'Relay';
  if (!id) return 'Relay';
  return id.charAt(0).toUpperCase() + id.slice(1);
}
