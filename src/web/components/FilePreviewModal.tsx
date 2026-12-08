import React, { useEffect, useState } from 'react';
import {
  ArrowLeft,
  ChevronLeft,
  ChevronRight,
  Copy,
  Check,
  Download,
  ExternalLink,
  FileCode2,
  FileText,
  Film,
  Folder,
  Globe,
  Image as ImageIcon,
  Monitor,
  Smartphone,
  X,
} from 'lucide-react';
import { api, type ClientsDirListing, type DeliverableFile } from '../lib/api';

function formatBytes(bytes: number | null): string {
  if (bytes == null) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function DeliverableIcon({
  kind,
  size = 14,
}: {
  kind: DeliverableFile['kind'];
  size?: number;
}) {
  switch (kind) {
    case 'image':
    case 'svg':
      return <ImageIcon size={size} strokeWidth={1.6} />;
    case 'video':
      return <Film size={size} strokeWidth={1.6} />;
    case 'html':
      return <Globe size={size} strokeWidth={1.6} />;
    case 'code':
      return <FileCode2 size={size} strokeWidth={1.6} />;
    case 'folder':
      return <Folder size={size} strokeWidth={1.6} />;
    default:
      return <FileText size={size} strokeWidth={1.6} />;
  }
}

interface FilePreviewModalProps {
  files: DeliverableFile[];
  initialIndex: number;
  onClose: () => void;
}

export function FilePreviewModal({ files, initialIndex, onClose }: FilePreviewModalProps) {
  const [index, setIndex] = useState(Math.max(0, Math.min(initialIndex, files.length - 1)));
  // When drilling into a folder from inside the modal, track active override file/folder stack
  const [stack, setStack] = useState<DeliverableFile[]>([]);
  const [textContent, setTextContent] = useState<string | null>(null);
  const [textLoading, setTextLoading] = useState(false);
  const [dirListing, setDirListing] = useState<ClientsDirListing | null>(null);
  const [dirLoading, setDirLoading] = useState(false);
  const [imgDims, setImgDims] = useState<{ w: number; h: number } | null>(null);
  const [htmlViewport, setHtmlViewport] = useState<'desktop' | 'mobile'>('desktop');
  const [copied, setCopied] = useState(false);

  const activeFile: DeliverableFile | undefined =
    stack.length > 0 ? stack[stack.length - 1] : files[index];

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (stack.length > 0) {
          setStack((prev) => prev.slice(0, -1));
        } else {
          onClose();
        }
      } else if (stack.length === 0 && files.length > 1) {
        if (e.key === 'ArrowLeft') {
          setIndex((i) => (i - 1 + files.length) % files.length);
        } else if (e.key === 'ArrowRight') {
          setIndex((i) => (i + 1) % files.length);
        }
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [files.length, onClose, stack.length]);

  useEffect(() => {
    setImgDims(null);
    setTextContent(null);
    setDirListing(null);
    if (!activeFile) return;

    let cancelled = false;

    if (activeFile.kind === 'folder') {
      setDirLoading(true);
      api
        .listClientsDir(activeFile.relPath)
        .then((res) => {
          if (!cancelled) setDirListing(res);
        })
        .catch(() => {
          if (!cancelled) setDirListing(null);
        })
        .finally(() => {
          if (!cancelled) setDirLoading(false);
        });
    } else if (activeFile.kind === 'markdown' || activeFile.kind === 'code') {
      setTextLoading(true);
      fetch(activeFile.previewUrl)
        .then((r) => (r.ok ? r.text() : Promise.reject(new Error(`HTTP ${r.status}`))))
        .then((t) => {
          if (!cancelled) setTextContent(t);
        })
        .catch(() => {
          if (!cancelled) setTextContent('Could not load file preview.');
        })
        .finally(() => {
          if (!cancelled) setTextLoading(false);
        });
    }

    return () => {
      cancelled = true;
    };
  }, [activeFile?.relPath, activeFile?.kind, activeFile?.previewUrl]);

  if (!activeFile) return null;

  const fullDropboxPath = `Clients/${activeFile.relPath}`;

  const copyPath = () => {
    void navigator.clipboard?.writeText(fullDropboxPath);
    setCopied(true);
    setTimeout(() => setCopied(false), 1600);
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={`Preview ${activeFile.name}`}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
      style={{
        position: 'fixed',
        inset: 0,
        zIndex: 90,
        background: 'rgba(0, 0, 0, 0.82)',
        backdropFilter: 'blur(8px)',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        padding: 20,
      }}
    >
      <div
        style={{
          width: 'min(1120px, 100%)',
          height: 'min(86vh, 840px)',
          background: '#0A0A0C',
          border: '1.5px solid var(--rule)',
          borderRadius: 20,
          display: 'flex',
          flexDirection: 'column',
          overflow: 'hidden',
          boxShadow: '0 24px 80px rgba(0, 0, 0, 0.7)',
        }}
      >
        {/* Top bar */}
        <header
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 12,
            padding: '14px 18px',
            borderBottom: '1px solid var(--rule)',
            flex: 'none',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, minWidth: 0 }}>
            {stack.length > 0 && (
              <button
                type="button"
                onClick={() => setStack((prev) => prev.slice(0, -1))}
                className="r-btn"
                style={{ height: 32, padding: '0 10px' }}
                title="Back"
              >
                <ArrowLeft size={14} strokeWidth={1.7} />
                <span className="lbl">Back</span>
              </button>
            )}
            <span style={{ color: 'var(--muted)', display: 'inline-flex', flex: 'none' }}>
              <DeliverableIcon kind={activeFile.kind} size={16} />
            </span>
            <div style={{ minWidth: 0 }}>
              <div
                style={{
                  fontSize: 14,
                  fontWeight: 500,
                  color: 'var(--text)',
                  whiteSpace: 'nowrap',
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                }}
              >
                {activeFile.name}
              </div>
              <div
                style={{
                  fontSize: 11,
                  color: 'var(--muted)',
                  whiteSpace: 'nowrap',
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                  marginTop: 1,
                }}
                title={fullDropboxPath}
              >
                {fullDropboxPath}
                {imgDims ? ` · ${imgDims.w} × ${imgDims.h}` : ''}
                {activeFile.size != null ? ` · ${formatBytes(activeFile.size)}` : ''}
              </div>
            </div>
          </div>

          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flex: 'none' }}>
            {activeFile.kind === 'html' && (
              <div
                style={{
                  display: 'inline-flex',
                  border: '1px solid var(--rule)',
                  borderRadius: 999,
                  padding: 2,
                  gap: 2,
                }}
              >
                <button
                  type="button"
                  onClick={() => setHtmlViewport('desktop')}
                  style={{
                    height: 26,
                    padding: '0 10px',
                    borderRadius: 999,
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: 5,
                    fontSize: 12,
                    background: htmlViewport === 'desktop' ? 'var(--surface-2)' : 'transparent',
                    color: htmlViewport === 'desktop' ? 'var(--text)' : 'var(--muted)',
                  }}
                >
                  <Monitor size={13} />
                  <span>1440</span>
                </button>
                <button
                  type="button"
                  onClick={() => setHtmlViewport('mobile')}
                  style={{
                    height: 26,
                    padding: '0 10px',
                    borderRadius: 999,
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: 5,
                    fontSize: 12,
                    background: htmlViewport === 'mobile' ? 'var(--surface-2)' : 'transparent',
                    color: htmlViewport === 'mobile' ? 'var(--text)' : 'var(--muted)',
                  }}
                >
                  <Smartphone size={13} />
                  <span>390</span>
                </button>
              </div>
            )}

            {stack.length === 0 && files.length > 1 && (
              <div style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                <button
                  type="button"
                  onClick={() => setIndex((i) => (i - 1 + files.length) % files.length)}
                  className="r-icon-btn"
                  aria-label="Previous file"
                  title="Previous (←)"
                >
                  <ChevronLeft size={16} />
                </button>
                <span className="r-mono" style={{ fontSize: 11, padding: '0 4px' }}>
                  {index + 1} / {files.length}
                </span>
                <button
                  type="button"
                  onClick={() => setIndex((i) => (i + 1) % files.length)}
                  className="r-icon-btn"
                  aria-label="Next file"
                  title="Next (→)"
                >
                  <ChevronRight size={16} />
                </button>
              </div>
            )}

            <button
              type="button"
              onClick={copyPath}
              className="r-btn"
              style={{ height: 32, padding: '0 10px' }}
              title="Copy Dropbox path"
            >
              {copied ? <Check size={13} /> : <Copy size={13} />}
              <span className="lbl">{copied ? 'Copied' : 'Path'}</span>
            </button>

            {activeFile.kind !== 'folder' && (
              <>
                <a
                  href={activeFile.previewUrl}
                  target="_blank"
                  rel="noreferrer"
                  className="r-btn"
                  style={{ height: 32, padding: '0 10px', textDecoration: 'none' }}
                  title="Open in new tab"
                >
                  <ExternalLink size={13} />
                  <span className="lbl">Open</span>
                </a>
                <a
                  href={activeFile.downloadUrl}
                  download={activeFile.name}
                  className="r-btn"
                  style={{ height: 32, padding: '0 10px', textDecoration: 'none' }}
                  title="Download file"
                >
                  <Download size={13} />
                </a>
              </>
            )}

            <button
              type="button"
              onClick={onClose}
              className="r-icon-btn"
              aria-label="Close preview"
              title="Close (Esc)"
            >
              <X size={16} />
            </button>
          </div>
        </header>

        {/* Preview Body */}
        <div
          style={{
            flex: 1,
            minHeight: 0,
            overflow: 'auto',
            display: 'flex',
            alignItems:
              activeFile.kind === 'image' || activeFile.kind === 'svg' || activeFile.kind === 'video'
                ? 'center'
                : 'stretch',
            justifyContent:
              activeFile.kind === 'image' ||
              activeFile.kind === 'svg' ||
              activeFile.kind === 'video' ||
              activeFile.kind === 'html'
                ? 'center'
                : 'stretch',
            padding: activeFile.kind === 'pdf' || activeFile.kind === 'html' ? 16 : 24,
            background:
              activeFile.kind === 'image' || activeFile.kind === 'svg'
                ? 'radial-gradient(circle at center, #141418 0%, #09090B 100%)'
                : '#0A0A0C',
          }}
        >
          {(activeFile.kind === 'image' || activeFile.kind === 'svg') && (
            <div
              style={{
                maxWidth: '100%',
                maxHeight: '100%',
                padding: 12,
                borderRadius: 14,
                border: '1px solid rgba(255,255,255,0.08)',
                backgroundImage:
                  'linear-gradient(45deg, #131317 25%, transparent 25%), linear-gradient(-45deg, #131317 25%, transparent 25%), linear-gradient(45deg, transparent 75%, #131317 75%), linear-gradient(-45deg, transparent 75%, #131317 75%)',
                backgroundSize: '20px 20px',
                backgroundPosition: '0 0, 0 10px, 10px -10px, -10px 0px',
                backgroundColor: '#0D0D10',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
              }}
            >
              <img
                src={activeFile.previewUrl}
                alt={activeFile.name}
                onLoad={(e) => {
                  const img = e.currentTarget;
                  if (img.naturalWidth && img.naturalHeight) {
                    setImgDims({ w: img.naturalWidth, h: img.naturalHeight });
                  }
                }}
                style={{
                  maxWidth: '100%',
                  maxHeight: 'calc(86vh - 150px)',
                  objectFit: 'contain',
                  display: 'block',
                  borderRadius: 6,
                }}
              />
            </div>
          )}

          {activeFile.kind === 'video' && (
            <video
              src={activeFile.previewUrl}
              controls
              playsInline
              style={{
                maxWidth: '100%',
                maxHeight: 'calc(86vh - 140px)',
                borderRadius: 12,
                background: '#000',
              }}
            />
          )}

          {activeFile.kind === 'pdf' && (
            <iframe
              src={activeFile.previewUrl}
              title={activeFile.name}
              style={{
                width: '100%',
                height: '100%',
                border: '1px solid var(--rule)',
                borderRadius: 12,
                background: '#fff',
              }}
            />
          )}

          {activeFile.kind === 'html' && (
            <iframe
              src={activeFile.previewUrl}
              title={activeFile.name}
              sandbox="allow-scripts allow-same-origin"
              style={{
                width: htmlViewport === 'mobile' ? 390 : '100%',
                maxWidth: '100%',
                height: '100%',
                border: '1px solid var(--rule)',
                borderRadius: 12,
                background: '#fff',
                transition: 'width 180ms ease',
              }}
            />
          )}

          {(activeFile.kind === 'markdown' || activeFile.kind === 'code') && (
            <div style={{ width: '100%', maxWidth: 860, margin: '0 auto' }}>
              {textLoading ? (
                <p style={{ fontSize: 13, color: 'var(--muted)' }}>Loading file…</p>
              ) : (
                <pre
                  style={{
                    margin: 0,
                    whiteSpace: 'pre-wrap',
                    wordBreak: 'break-word',
                    fontFamily:
                      activeFile.kind === 'code'
                        ? 'ui-monospace, SFMono-Regular, Menlo, monospace'
                        : 'inherit',
                    fontSize: activeFile.kind === 'code' ? 12.5 : 14,
                    lineHeight: 1.65,
                    color: 'var(--text)',
                  }}
                >
                  {textContent || ''}
                </pre>
              )}
            </div>
          )}

          {activeFile.kind === 'folder' && (
            <div style={{ width: '100%', maxWidth: 820, margin: '0 auto' }}>
              {dirLoading ? (
                <p style={{ fontSize: 13, color: 'var(--muted)' }}>Loading folder…</p>
              ) : !dirListing || dirListing.entries.length === 0 ? (
                <p style={{ fontSize: 13, color: 'var(--muted)' }}>This folder is empty.</p>
              ) : (
                <div
                  style={{
                    border: '1.5px solid var(--rule)',
                    borderRadius: 16,
                    overflow: 'hidden',
                  }}
                >
                  {dirListing.entries.map((entry, i) => (
                    <button
                      key={entry.relPath}
                      type="button"
                      onClick={() => setStack((prev) => [...prev, entry])}
                      style={{
                        width: '100%',
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        gap: 12,
                        padding: '12px 16px',
                        textAlign: 'left',
                        borderBottom:
                          i === dirListing.entries.length - 1 ? 'none' : '1px solid var(--rule)',
                        background: 'transparent',
                        cursor: 'pointer',
                      }}
                      className="hover:bg-white/[0.03]"
                    >
                      <div style={{ display: 'flex', alignItems: 'center', gap: 10, minWidth: 0 }}>
                        {entry.kind === 'image' || entry.kind === 'svg' ? (
                          <img
                            src={entry.previewUrl}
                            alt=""
                            style={{
                              width: 34,
                              height: 24,
                              objectFit: 'cover',
                              borderRadius: 5,
                              border: '1px solid var(--rule)',
                              background: '#111114',
                              flex: 'none',
                            }}
                          />
                        ) : (
                          <span style={{ color: 'var(--muted)', display: 'inline-flex', flex: 'none' }}>
                            <DeliverableIcon kind={entry.kind} size={15} />
                          </span>
                        )}
                        <span
                          style={{
                            fontSize: 14,
                            color: 'var(--text)',
                            whiteSpace: 'nowrap',
                            overflow: 'hidden',
                            textOverflow: 'ellipsis',
                          }}
                        >
                          {entry.name}
                        </span>
                      </div>
                      <span className="r-mono" style={{ fontSize: 11, color: 'var(--muted)', flex: 'none' }}>
                        {entry.kind === 'folder' ? 'Folder' : formatBytes(entry.size)}
                      </span>
                    </button>
                  ))}
                </div>
              )}
            </div>
          )}

          {activeFile.kind === 'file' && (
            <div
              style={{
                margin: 'auto',
                textAlign: 'center',
                display: 'flex',
                flexDirection: 'column',
                alignItems: 'center',
                gap: 12,
              }}
            >
              <FileText size={32} style={{ color: 'var(--muted)' }} />
              <div style={{ fontSize: 14, color: 'var(--text)' }}>{activeFile.name}</div>
              <div style={{ fontSize: 12, color: 'var(--muted)' }}>
                Preview not available for this file type.
              </div>
              <a
                href={activeFile.downloadUrl}
                download={activeFile.name}
                className="r-btn-primary"
                style={{ textDecoration: 'none' }}
              >
                <Download size={14} />
                <span className="lbl">Download file</span>
              </a>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
