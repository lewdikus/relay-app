import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  createHaceReviewRecord,
  getHaceReview,
  getProject,
  getSettings,
  getStage,
  listHaceReviewsForStage,
  updateHaceReview,
} from '../db/index.js';
import {
  ensureDownloadedIfNeeded,
  getMimeType,
  resolveSafeClientsPath,
  resolveStageDeliverables,
} from './dropbox-preview.js';
import type {
  HaceCanvasSpec,
  HaceFileCheck,
  HaceReviewComment,
  HaceReviewLink,
  HaceReviewRecord,
  HaceStatusInfo,
  ProjectRecord,
  StageRecord,
} from '../../shared/types.js';

export type HaceMode = 'real' | 'test';

interface HaceCredEntry {
  base_url: string;
  project_name?: string;
  project_id: string;
  token: string;
  hmac_key_hex: string;
}

interface HaceCredStore {
  real?: HaceCredEntry;
  test?: HaceCredEntry;
}

export interface HaceSignedPayload {
  review_id: string;
  status: 'completed' | 'expired' | 'canceled';
  decision?: 'approved' | 'approved_with_changes' | 'changes_requested';
  decided_at?: string;
  reviewer?: string;
  identity?: string;
  summary?: string;
  comments: HaceReviewComment[];
  canceled_at?: string;
  replaced_by?: string;
  expired_at?: string;
}

const CREDS_PATH = path.resolve(process.cwd(), 'data', 'hace-credentials.json');
const USER_AGENT = 'relay/1';
const SIGN_PREFIX = 'hace-review-result-v1\n';
const TERMINAL_STATUSES = new Set(['completed', 'expired', 'canceled']);
const MAX_SINGLE_FILE_BYTES = 25 * 1024 * 1024;
const MAX_TOTAL_REVIEW_BYTES = 50 * 1024 * 1024;
const MAX_VIDEO_FILE_BYTES = 50 * 1024 * 1024 * 1024; // 50 GiB native video cap (Phase V)
const MAX_INLINE_FILE_BYTES = 256 * 1024;
const MAX_INLINE_TOTAL_BYTES = 1_800_000; // comfortably under 4 MB JSON body limit after base64 expansion
const RASTER_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.avif', '.bmp', '.ico']);
const HTML_EXTS = new Set(['.html', '.htm']);
const PREVIEW_EXTS = new Set([
  '.html',
  '.htm',
  '.css',
  '.js',
  '.mjs',
  '.json',
  '.map',
  '.txt',
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.webp',
  '.avif',
  '.svg',
  '.ico',
  '.woff',
  '.woff2',
  '.ttf',
  '.otf',
  '.mp4',
  '.webm',
]);
const NATIVE_VIDEO_EXTS = new Set(['.mp4', '.webm']);
const VIDEO_EXTS = new Set(['.mp4', '.webm', '.mov', '.m4v', '.ogv', '.mkv', '.avi']);
const PREVIEW_SKIP_DIRS = new Set([
  'node_modules',
  '.git',
  '.next',
  '.cache',
  'target',
  '__pycache__',
  '_archive',
  'archive',
  '_working',
  'source',
  'src',
  'review-frames',
  'qa',
  'tmp',
]);
const ARCHIVED_PATH_RE = /(?:^|\/)(?:_archive|archive|_working|source|review-frames|qa|round-\d+)(?:\/|$)/i;
const QA_WALKTHROUGH_VIDEO_RE = /(?:^|\/)(?:motion|qa|review-frames|reviews|assets)(?:\/|$)|walkthrough|capture|screen-?rec/i;
const MAX_PREVIEW_FILES = 2000;
const CANVAS_ID_RE = /^[A-Za-z0-9_-]{1,120}$/;

export class HaceBuildCheckError extends Error {
  readonly reviewId: string;
  readonly fileCheck: HaceFileCheck | null;
  readonly problems: string[];
  constructor(message: string, reviewId: string, fileCheck: HaceFileCheck | null, problems: string[]) {
    super(message);
    this.name = 'HaceBuildCheckError';
    this.reviewId = reviewId;
    this.fileCheck = fileCheck;
    this.problems = problems;
  }
}

interface HaceManifest {
  type?: 'web' | 'video' | 'screenshots';
  entry?: string;
  file?: string;
  exclude?: string[];
  canvases?: HaceCanvasSpec[];
}

function loadHaceManifestForStage(
  project: ProjectRecord,
  stage: StageRecord,
  deliverables: Array<{ relPath: string; name: string }>
): { manifest: HaceManifest; dirAbs: string } | null {
  const candidateDirs = new Set<string>();
  const scopeRel = String(stage.write_scope || '')
    .replace(/^clients\//i, '')
    .replace(/^\/+|\/+$/g, '');
  if (scopeRel) {
    const resolved = resolveSafeClientsPath(scopeRel);
    if (resolved) {
      candidateDirs.add(resolved.stat.isDirectory() ? resolved.absPath : path.dirname(resolved.absPath));
    }
  }
  for (const d of deliverables) {
    if (ARCHIVED_PATH_RE.test(d.relPath)) continue;
    const resolved = resolveSafeClientsPath(d.relPath);
    if (resolved && !resolved.stat.isDirectory()) {
      candidateDirs.add(path.dirname(resolved.absPath));
    }
  }
  if (project.folder_path) {
    const resolvedProj = resolveSafeClientsPath(project.folder_path);
    if (resolvedProj && resolvedProj.stat.isDirectory()) {
      candidateDirs.add(resolvedProj.absPath);
    }
  }
  for (const dirAbs of candidateDirs) {
    const manifestPath = path.join(dirAbs, 'hace.json');
    if (!fs.existsSync(manifestPath)) continue;
    try {
      const parsed = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as HaceManifest;
      if (parsed && typeof parsed === 'object' && (parsed.type === 'web' || parsed.type === 'video' || parsed.type === 'screenshots')) {
        return { manifest: parsed, dirAbs };
      }
    } catch {
      // Ignore malformed manifest and fall back safely
    }
  }
  return null;
}

export interface HaceVideoMetadata {
  fps: string;
  frameCount: number;
  durationSeconds: number;
  startTimecode: string;
  width: number;
  height: number;
  codec: 'h264' | 'vp9' | 'av1';
  container: 'mp4' | 'webm';
  mediaStartSeconds?: number;
}

export function resolveFfprobeBin(): string {
  const candidates = [
    process.env.FFPROBE_BIN || '',
    '/opt/homebrew/bin/ffprobe',
    '/usr/local/bin/ffprobe',
    path.join(os.homedir(), '.hace', 'install', 'ffmpeg', 'bin', 'ffprobe'),
  ].filter(Boolean);
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return 'ffprobe';
}

export function parseRationalFps(raw: string): number {
  const s = String(raw || '').trim();
  if (!s) return 0;
  if (s.includes('/')) {
    const [numStr, denStr] = s.split('/');
    const num = Number(numStr);
    const den = Number(denStr);
    if (!Number.isFinite(num) || !Number.isFinite(den) || den <= 0 || num <= 0) return 0;
    return num / den;
  }
  const n = Number(s);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function normalizeRationalFps(raw: string): string {
  const s = String(raw || '').trim();
  if (!s) return '';
  if (s.includes('/')) {
    const [numStr, denStr] = s.split('/');
    const num = Number(numStr);
    const den = Number(denStr);
    if (!Number.isFinite(num) || !Number.isFinite(den) || den <= 0 || num <= 0) return '';
    if (den === 1) return String(Math.round(num));
    if (num % den === 0) return String(Math.round(num / den));
    return `${Math.round(num)}/${Math.round(den)}`;
  }
  const n = Number(s);
  if (!Number.isFinite(n) || n <= 0) return '';
  return Number.isInteger(n) ? String(n) : String(n);
}

function normalizeStartTimecode(raw: unknown): string {
  const s = String(raw || '').trim();
  const m = s.match(/^(\d{2}):(\d{2}):(\d{2})[:;](\d{2})$/);
  return m ? `${m[1]}:${m[2]}:${m[3]}:${m[4]}` : '00:00:00:00';
}

export function probeHaceVideoMetadata(absPath: string): HaceVideoMetadata {
  const ext = path.extname(absPath).toLowerCase();
  if (!NATIVE_VIDEO_EXTS.has(ext)) {
    throw new Error(`Unsupported native video container '${ext}'. Hace native video review accepts .mp4 (H.264/VP9/AV1) or .webm (VP9/AV1).`);
  }
  const container: 'mp4' | 'webm' = ext === '.webm' ? 'webm' : 'mp4';
  const ffprobe = resolveFfprobeBin();
  let stdout = '';
  try {
    stdout = execFileSync(
      ffprobe,
      [
        '-v',
        'error',
        '-select_streams',
        'v:0',
        '-show_entries',
        'stream=codec_name,width,height,avg_frame_rate,r_frame_rate,nb_frames,duration,start_time:stream_tags=timecode:format=duration,start_time:format_tags=timecode',
        '-of',
        'json',
        absPath,
      ],
      { encoding: 'utf8', timeout: 20_000, maxBuffer: 2 * 1024 * 1024 }
    );
  } catch (err) {
    throw new Error(
      `Failed to probe video metadata with ffprobe (${ffprobe}): ${(err as Error).message}`
    );
  }

  const parsed = JSON.parse(stdout) as {
    streams?: Array<{
      codec_name?: string;
      width?: number;
      height?: number;
      avg_frame_rate?: string;
      r_frame_rate?: string;
      nb_frames?: string | number;
      duration?: string | number;
      start_time?: string | number;
      tags?: Record<string, string>;
    }>;
    format?: {
      duration?: string | number;
      start_time?: string | number;
      tags?: Record<string, string>;
    };
  };

  const stream = parsed.streams?.[0];
  if (!stream) {
    throw new Error(`No video stream found in ${path.basename(absPath)}.`);
  }

  const rawCodec = String(stream.codec_name || '').toLowerCase();
  let codec: 'h264' | 'vp9' | 'av1';
  if (rawCodec === 'h264' || rawCodec === 'avc1') {
    codec = 'h264';
  } else if (rawCodec === 'vp9') {
    codec = 'vp9';
  } else if (rawCodec === 'av1' || rawCodec === 'av01') {
    codec = 'av1';
  } else {
    throw new Error(
      `Unsupported video codec '${rawCodec}' in ${path.basename(absPath)}. Hace requires H.264 (MP4) or VP9/AV1 (MP4/WebM).`
    );
  }
  if (codec === 'h264' && container !== 'mp4') {
    throw new Error(`Codec h264 is only allowed in .mp4 containers (got .${container}).`);
  }

  const width = Number(stream.width || 0);
  const height = Number(stream.height || 0);
  if (!Number.isInteger(width) || width <= 0 || !Number.isInteger(height) || height <= 0) {
    throw new Error(`Invalid video dimensions (${width}x${height}) in ${path.basename(absPath)}.`);
  }

  const fps =
    normalizeRationalFps(stream.avg_frame_rate || '') ||
    normalizeRationalFps(stream.r_frame_rate || '');
  const fpsVal = parseRationalFps(fps);
  if (!fps || fpsVal <= 0) {
    throw new Error(`Could not determine frame rate for ${path.basename(absPath)}.`);
  }

  const durationSeconds = Number(stream.duration ?? parsed.format?.duration ?? 0);
  if (!Number.isFinite(durationSeconds) || durationSeconds <= 0) {
    throw new Error(`Could not determine duration for ${path.basename(absPath)}.`);
  }

  const nbFrames = Number(stream.nb_frames);
  const frameCount =
    Number.isInteger(nbFrames) && nbFrames > 0
      ? nbFrames
      : Math.max(1, Math.round(durationSeconds * fpsVal));

  const startTimecode = normalizeStartTimecode(
    stream.tags?.timecode ?? parsed.format?.tags?.timecode
  );
  const rawStart = Number(stream.start_time ?? parsed.format?.start_time ?? 0);
  const meta: HaceVideoMetadata = {
    fps,
    frameCount,
    durationSeconds: Number(durationSeconds.toFixed(6)),
    startTimecode,
    width,
    height,
    codec,
    container,
  };
  if (Number.isFinite(rawStart) && rawStart > 0) {
    meta.mediaStartSeconds = Number(rawStart.toFixed(6));
  }
  return meta;
}

export async function sha256FileStreaming(absPath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(absPath, { highWaterMark: 4 * 1024 * 1024 });
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

function normalizeStageScopeRel(raw: string | null | undefined): string {
  return String(raw || '')
    .trim()
    .replace(/\\/g, '/')
    .replace(/^clients\//i, '')
    .replace(/^\/+|\/+$/g, '');
}

/**
 * Keeps only deliverables inside the current stage's dedicated write_scope folder when that
 * stage owns a specific subfolder (for example `.../Output/07-master/`), preventing an empty
 * or blocked stage from accidentally picking up earlier stages' files mentioned in prose.
 */
export function filterDeliverablesToStageScope<T extends { relPath: string; kind?: string }>(
  project: ProjectRecord,
  stage: StageRecord,
  deliverables: T[]
): T[] {
  const scopeRel = normalizeStageScopeRel(stage.write_scope);
  if (!scopeRel) return deliverables;

  const projectRel = normalizeStageScopeRel(project.folder_path);
  const isDedicatedStageSubfolder =
    Boolean(projectRel && scopeRel.toLowerCase().startsWith(`${projectRel.toLowerCase()}/`)) ||
    /\/(output|design)\/[^/]+/i.test(scopeRel);
  if (!isDedicatedStageSubfolder) return deliverables;

  const scopePrefix = `${scopeRel.toLowerCase()}/`;
  return deliverables.filter((item) => {
    const rel = normalizeStageScopeRel(item.relPath).toLowerCase();
    return rel === scopeRel.toLowerCase() || rel.startsWith(scopePrefix);
  });
}

export function stageHasOwnOutputFiles(project: ProjectRecord, stage: StageRecord): boolean {
  const scoped = filterDeliverablesToStageScope(
    project,
    stage,
    resolveStageDeliverables(project, stage).filter((d) => d.kind !== 'folder')
  );
  if (scoped.length > 0) return true;

  const scopeRel = normalizeStageScopeRel(stage.write_scope);
  if (!scopeRel) return false;
  const resolved = resolveSafeClientsPath(scopeRel);
  if (!resolved) return false;
  if (!resolved.stat.isDirectory()) return resolved.stat.size > 0;
  try {
    return fs.readdirSync(resolved.absPath).some((name) => !name.startsWith('.'));
  } catch {
    return false;
  }
}

export function hasVisualHaceDeliverables(project: ProjectRecord, stage: StageRecord): boolean {
  const deliverables = filterDeliverablesToStageScope(
    project,
    stage,
    resolveStageDeliverables(project, stage)
  );
  return deliverables.some((item) => {
    if (item.kind === 'folder') return false;
    const ext = path.extname(item.name).toLowerCase();
    return RASTER_EXTS.has(ext) || HTML_EXTS.has(ext) || NATIVE_VIDEO_EXTS.has(ext);
  });
}

function isValidPreviewRelPath(relPosix: string): boolean {
  if (!relPosix || relPosix.length > 512 || relPosix.startsWith('/')) return false;
  if (/[\x00-\x1f\x7f%?#]/.test(relPosix)) return false;
  const segments = relPosix.split('/');
  return segments.every((seg) => seg && seg !== '.' && seg !== '..');
}

function loadCredStore(): HaceCredStore {
  if (!fs.existsSync(CREDS_PATH)) return {};
  try {
    return JSON.parse(fs.readFileSync(CREDS_PATH, 'utf8')) as HaceCredStore;
  } catch {
    return {};
  }
}

export function getHaceCreds(mode: HaceMode = 'real'): HaceCredEntry | null {
  const store = loadCredStore();
  const entry = store[mode];
  if (!entry?.base_url || !entry?.project_id || !entry?.token || !entry?.hmac_key_hex) {
    return null;
  }
  return {
    ...entry,
    base_url: entry.base_url.replace(/\/+$/, ''),
  };
}

export function isHaceConfigured(mode: HaceMode = 'real'): boolean {
  return Boolean(getHaceCreds(mode));
}

export function getHaceStatusInfo(): HaceStatusInfo {
  const real = getHaceCreds('real');
  const test = getHaceCreds('test');
  const settings = getSettings();
  return {
    configured: Boolean(real),
    base_url: real?.base_url || 'https://review.hace.cloud',
    project_id: real?.project_id || null,
    project_name: real?.project_name || null,
    test_configured: Boolean(test),
    test_project_id: test?.project_id || null,
    default_reviewer_email: settings.hace_default_reviewer_email || 'luke@joinamply.com',
  };
}

/**
 * Exact Section 4 verifier from HACE-API-CONTRACT.md.
 * Never re-serializes payload; uses exact wire string and constant-time MAC check.
 */
export function verifyHaceResult(
  body: unknown,
  hmacKeyHex: string,
  expectedReviewId: string
): HaceSignedPayload {
  if (body === null || typeof body !== 'object') {
    throw new Error('Hace result body is not an object');
  }
  const obj = body as Record<string, unknown>;
  const status = String(obj.status || '');
  if (!TERMINAL_STATUSES.has(status)) {
    throw new Error(`Not a signed terminal result: status ${status}`);
  }
  if (typeof obj.payload !== 'string') {
    throw new Error('Hace result payload must be a string');
  }
  if (typeof obj.sig !== 'string' || !/^[0-9a-f]{64}$/.test(obj.sig)) {
    throw new Error('Hace result sig must be 64 lowercase hex characters');
  }
  const key = Buffer.from(hmacKeyHex, 'hex');
  if (key.length < 32) {
    throw new Error('Hace HMAC key must be at least 32 bytes');
  }
  const expected = crypto
    .createHmac('sha256', key)
    .update(SIGN_PREFIX + obj.payload, 'utf8')
    .digest();
  const given = Buffer.from(obj.sig, 'hex');
  if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) {
    throw new Error('Hace result signature mismatch');
  }
  const parsed = JSON.parse(obj.payload) as HaceSignedPayload;
  if (parsed.review_id !== expectedReviewId) {
    throw new Error('Hace result review_id mismatch');
  }
  if (parsed.status !== status) {
    throw new Error('Hace result status mismatch');
  }
  if (!Array.isArray(parsed.comments)) {
    parsed.comments = [];
  }
  return parsed;
}

export function hmacEmailHex(hmacKeyHex: string, email: string): string {
  const key = Buffer.from(hmacKeyHex, 'hex');
  return crypto.createHmac('sha256', key).update(email.trim().toLowerCase(), 'utf8').digest('hex');
}

export function matchReviewerEmail(
  hmacKeyHex: string,
  reviewerHash: string | undefined,
  links: HaceReviewLink[]
): string | null {
  if (!reviewerHash) return null;
  const target = reviewerHash.trim().toLowerCase();
  for (const link of links) {
    if (hmacEmailHex(hmacKeyHex, link.email) === target) {
      return link.email;
    }
  }
  return null;
}

export function parseReviewerEmails(raw: string | string[] | undefined): string[] {
  const list = Array.isArray(raw)
    ? raw
    : String(raw || '')
        .split(/[\s,;]+/)
        .map((s) => s.trim())
        .filter(Boolean);
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of list) {
    const email = item.trim().toLowerCase();
    if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) continue;
    if (seen.has(email)) continue;
    seen.add(email);
    out.push(email);
    if (out.length >= 20) break;
  }
  return out;
}

export function resolveReviewersForProject(
  project: ProjectRecord,
  override?: string | string[]
): string[] {
  const fromOverride = parseReviewerEmails(override);
  if (fromOverride.length > 0) return fromOverride;

  const fromProject = parseReviewerEmails(project.reviewer_email);
  if (fromProject.length > 0) return fromProject;

  const settings = getSettings();
  const fromDefault = parseReviewerEmails(
    settings.hace_default_reviewer_email || 'luke@joinamply.com'
  );
  return fromDefault.length > 0 ? fromDefault : ['luke@joinamply.com'];
}

function cleanOneLine(text: string, maxChars: number): string {
  const cleaned = String(text || '')
    .replace(/[\r\n\t\x00-\x1f\x7f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return 'Review';
  return cleaned.length <= maxChars ? cleaned : cleaned.slice(0, maxChars - 1) + '…';
}

function cleanMultiLine(text: string, maxChars: number): string {
  const cleaned = String(text || '').replace(/\0/g, '').trim();
  if (!cleaned) return 'Review deliverables against stage requirements.';
  return cleaned.length <= maxChars ? cleaned : cleaned.slice(0, maxChars - 1) + '…';
}

function inferImageWidth(fileName: string, buf: Buffer): number {
  // Check PNG IHDR width (bytes 16..20)
  if (
    buf.length >= 24 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47
  ) {
    const w = buf.readUInt32BE(16);
    if (w >= 1 && w <= 16384) return w;
  }
  const lower = fileName.toLowerCase();
  if (lower.includes('390') || lower.includes('mobile') || lower.includes('phone')) return 390;
  if (lower.includes('768') || lower.includes('tablet')) return 768;
  return 1440;
}

function baseMimeType(filePath: string): string {
  return getMimeType(filePath).split(';')[0].trim() || 'application/octet-stream';
}

export async function pingHace(mode: HaceMode = 'real'): Promise<{
  ok: boolean;
  project?: string;
  error?: string;
}> {
  const creds = getHaceCreds(mode);
  if (!creds) return { ok: false, error: `Hace (${mode}) credentials not configured.` };
  try {
    const res = await fetch(`${creds.base_url}/v1/ping`, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${creds.token}`,
        'User-Agent': USER_AGENT,
      },
    });
    const text = await res.text();
    if (!res.ok) {
      return { ok: false, error: `HTTP ${res.status}: ${text.slice(0, 200)}` };
    }
    const json = JSON.parse(text) as { ok?: boolean; project?: string };
    return { ok: Boolean(json.ok), project: json.project };
  } catch (err) {
    return { ok: false, error: (err as Error).message };
  }
}

export async function openHaceReviewForStage(params: {
  projectId: string;
  stageId: string;
  reviewers?: string | string[];
  mode?: HaceMode;
  audience?: 'internal' | 'client';
  expiresDays?: number;
}): Promise<HaceReviewRecord> {
  const mode: HaceMode = params.mode || 'real';
  const audience: 'internal' | 'client' = params.audience === 'client' ? 'client' : 'internal';
  const creds = getHaceCreds(mode);
  if (!creds) {
    throw new Error(`Hace (${mode}) credentials are not configured.`);
  }

  const project = getProject(params.projectId);
  const stage = getStage(params.stageId);
  if (!project || !stage || stage.project_id !== project.id) {
    throw new Error('Project or stage not found.');
  }

  const reviewers = resolveReviewersForProject(project, params.reviewers);
  if (reviewers.length === 0) {
    throw new Error('At least one valid reviewer email is required.');
  }

  // Track previous round in the same mode + audience (client reviews never cancel internal rounds)
  const priorSameMode = listHaceReviewsForStage(stage.id).filter(
    (r) => r.mode === mode && r.audience === audience
  );
  const latestPrior = priorSameMode[priorSameMode.length - 1] || null;
  const roundNumber = latestPrior ? latestPrior.round_number + 1 : 1;

  // Gather verified Studio Drive / Clients deliverable files for this stage, strictly scoped to this stage's write_scope when present
  const rawDeliverables = filterDeliverablesToStageScope(
    project,
    stage,
    resolveStageDeliverables(project, stage).filter((d) => d.kind !== 'folder')
  );
  const nonArchived = rawDeliverables.filter((d) => !ARCHIVED_PATH_RE.test(d.relPath));
  const deliverables = nonArchived.length > 0 ? nonArchived : rawDeliverables;
  const manifestHit = loadHaceManifestForStage(project, stage, deliverables);
  const manifest = manifestHit?.manifest || null;
  const manifestExclude = new Set(
    (manifest?.exclude || []).map((x) => String(x || '').replace(/^\/+|\/+$/g, '').toLowerCase()).filter(Boolean)
  );
  const screenshots: Array<{
    width: number;
    name: string;
    sha256: string;
    size: number;
    base64?: string;
  }> = [];
  const attachments: Array<{
    n: number;
    name: string;
    mime: string;
    sha256: string;
    size: number;
    base64?: string;
    video?: HaceVideoMetadata;
  }> = [];
  const fileBuffersBySha = new Map<string, Buffer>();
  let totalUniqueBytes = 0;
  let totalInlineBytes = 0;
  let attachmentIndex = 1;
  let nativeVideoUpload: { absPath: string; size: number; name: string } | null = null;

  // If the stage produced a static HTML page, bundle its folder into Hace's live `preview`
  let preview: {
    commit: string;
    page: string;
    files: Array<{ path: string; sha256: string; size: number; base64?: string }>;
  } | null = null;
  let previewRootDir: string | null = null;
  let validatedCanvases: HaceCanvasSpec[] = [];

  const videoCandidates = deliverables
    .filter((d) => NATIVE_VIDEO_EXTS.has(path.extname(d.name).toLowerCase()))
    .map((d) => {
      const resolved = resolveSafeClientsPath(d.relPath);
      return resolved && !resolved.stat.isDirectory()
        ? { d, absPath: resolved.absPath, size: resolved.stat.size, mtimeMs: resolved.stat.mtimeMs }
        : null;
    })
    .filter((x): x is NonNullable<typeof x> => Boolean(x && x.size > 0 && x.size <= MAX_VIDEO_FILE_BYTES))
    .sort((a, b) => b.mtimeMs - a.mtimeMs);

  const isBuildHarnessHtml = (relPath: string, name: string): boolean => {
    const lowerName = name.toLowerCase();
    const lowerRel = relPath.toLowerCase().replace(/\\/g, '/');
    if (['stage.html', 'render.html', 'harness.html', 'canvas.html'].includes(lowerName)) {
      return true;
    }
    return /\/(project|source|src|render|build|harness)\/[^/]+\.html?$/.test(lowerRel);
  };

  const allHtmlDeliverables = deliverables.filter((d) =>
    HTML_EXTS.has(path.extname(d.name).toLowerCase())
  );
  // When a real playable video exists, never let an internal build/render harness HTML (e.g. project/stage.html)
  // hijack the review away from Phase V native video upload.
  const htmlDeliverables =
    videoCandidates.length > 0
      ? allHtmlDeliverables.filter((d) => !isBuildHarnessHtml(d.relPath, d.name))
      : allHtmlDeliverables;

  const stageIsWebOrDesign =
    /\b(website|homepage|landing\s+page|web\s+app|design\s+system|creative\s+direction|mood\s*board|page\s+template|concept\s+direction|ui\s+design|prototype|web\s+preview)\b/i.test(
      `${stage.title} ${stage.deliverables.join(' ')}`
    );

  // Exclude internal QA walkthrough videos (e.g. motion/homepage-ab-walkthrough-390.mp4) when HTML exists
  const primaryVideoCandidates =
    htmlDeliverables.length > 0
      ? videoCandidates.filter((v) => !QA_WALKTHROUGH_VIDEO_RE.test(v.d.relPath))
      : videoCandidates;

  const stageLooksLikeVideoDeliverable =
    primaryVideoCandidates.length > 0 &&
    !stageIsWebOrDesign &&
    /\b(mp4|video|film|reel|explainer|rough\s+cut|final\s+cut|animatic|master\s+render|video\s+export)\b/i.test(
      `${stage.title} ${stage.deliverables.join(' ')}`
    );

  // Pick the entry HTML page: honor explicit hace.json first; otherwise prefer index.html or newest HTML.
  const rankedHtml = htmlDeliverables
    .map((d) => {
      const r = resolveSafeClientsPath(d.relPath);
      return { d, mtimeMs: r && !r.stat.isDirectory() ? r.stat.mtimeMs : 0 };
    })
    .filter((x) => x.mtimeMs > 0);
  const newestMtime = rankedHtml.reduce((m, x) => Math.max(m, x.mtimeMs), 0);
  const recentIndex = rankedHtml.find(
    (x) => x.d.name.toLowerCase() === 'index.html' && newestMtime - x.mtimeMs <= 60_000
  );
  const newestHtml = [...rankedHtml].sort((a, b) => b.mtimeMs - a.mtimeMs)[0];
  const candidateEntryHtml =
    recentIndex?.d ||
    htmlDeliverables.find((d) => d.name.toLowerCase() === 'index.html') ||
    newestHtml?.d ||
    htmlDeliverables[0];

  const htmlIsExplicitReviewBoard = Boolean(
    candidateEntryHtml &&
      /\b(storyboard|board|showcase|hace|review|preview|page|site|website|homepage|index)\b/i.test(
        `${candidateEntryHtml.relPath} ${candidateEntryHtml.name}`
      )
  );

  let explicitEntryAbs: string | null = null;
  let explicitVideoAbs: string | null = null;
  if (manifest && manifestHit) {
    if (manifest.type === 'web') {
      const targetEntry = path.resolve(manifestHit.dirAbs, manifest.entry || 'index.html');
      if (targetEntry.startsWith(manifestHit.dirAbs) && fs.existsSync(targetEntry) && fs.statSync(targetEntry).isFile()) {
        explicitEntryAbs = targetEntry;
      }
    } else if (manifest.type === 'video' && manifest.file) {
      const targetVid = path.resolve(manifestHit.dirAbs, manifest.file);
      if (targetVid.startsWith(manifestHit.dirAbs) && fs.existsSync(targetVid) && fs.statSync(targetVid).isFile()) {
        explicitVideoAbs = targetVid;
      }
    }
  }

  const entryHtml =
    manifest?.type === 'video' || manifest?.type === 'screenshots'
      ? undefined
      : explicitEntryAbs
        ? { relPath: '', name: path.basename(explicitEntryAbs) }
        : stageLooksLikeVideoDeliverable && !htmlIsExplicitReviewBoard
          ? undefined
          : candidateEntryHtml;

  if (entryHtml) {
    const resolvedEntryAbs = explicitEntryAbs
      ? explicitEntryAbs
      : (() => {
          const r = resolveSafeClientsPath(entryHtml.relPath);
          return r && !r.stat.isDirectory() ? r.absPath : null;
        })();
    if (resolvedEntryAbs) {
      // When hace.json is present, anchor preview root at the folder containing hace.json so nested canvas paths (e.g. ads/300x250.html) stay intact
      const rootDir =
        manifestHit && resolvedEntryAbs.startsWith(manifestHit.dirAbs + path.sep)
          ? manifestHit.dirAbs
          : path.dirname(resolvedEntryAbs);
      previewRootDir = rootDir;
      const entryPage = path.relative(rootDir, resolvedEntryAbs).split(path.sep).join('/');
      const previewFiles: Array<{ path: string; sha256: string; size: number; base64?: string }> = [];
      const seenPaths = new Set<string>();
      const collectedPaths: Array<{ abs: string; relPosix: string; priority: number; size: number }> = [];

      const collectPreview = (dir: string, depth: number) => {
        if (depth > 5 || collectedPaths.length >= MAX_PREVIEW_FILES * 2) return;
        let entries: fs.Dirent[];
        try {
          entries = fs.readdirSync(dir, { withFileTypes: true });
        } catch {
          return;
        }
        for (const ent of entries) {
          if (ent.name.startsWith('.') || ent.name.startsWith('_')) continue;
          const lowerName = ent.name.toLowerCase();
          if (PREVIEW_SKIP_DIRS.has(lowerName) || /^round-\d+$/i.test(ent.name)) continue;
          const abs = path.join(dir, ent.name);
          const relPosix = path.relative(rootDir, abs).split(path.sep).join('/');
          if (manifestExclude.has(lowerName) || manifestExclude.has(relPosix.toLowerCase())) continue;
          if (ent.isDirectory()) {
            collectPreview(abs, depth + 1);
            continue;
          }
          if (!ent.isFile()) continue;
          const fileExt = path.extname(ent.name).toLowerCase();
          if (!PREVIEW_EXTS.has(fileExt)) continue;
          if (!isValidPreviewRelPath(relPosix)) continue;
          try {
            const st = fs.statSync(abs);
            if (st.size <= 0 || st.size > MAX_SINGLE_FILE_BYTES) continue;
            // Priority order guarantees entry HTML, companion HTML/CSS/JS, fonts, and assets ALWAYS fit before large MP4s.
            let priority = 4;
            if (relPosix === entryPage) priority = 0;
            else if (!relPosix.includes('/') && (fileExt === '.html' || fileExt === '.css' || fileExt === '.js')) priority = 1;
            else if (relPosix.startsWith('fonts/') || relPosix.startsWith('assets/')) priority = 2;
            else if (fileExt === '.mp4' || fileExt === '.webm') priority = 5;
            else priority = 3;
            collectedPaths.push({ abs, relPosix, priority, size: st.size });
          } catch {
            // Skip unreadable asset
          }
        }
      };

      collectPreview(rootDir, 0);
      collectedPaths.sort((a, b) => a.priority - b.priority || a.size - b.size || a.relPosix.localeCompare(b.relPosix));

      for (const item of collectedPaths) {
        if (previewFiles.length >= MAX_PREVIEW_FILES) break;
        if (seenPaths.has(item.relPosix)) continue;
        try {
          ensureDownloadedIfNeeded(item.abs);
          const buf = fs.readFileSync(item.abs);
          if (buf.length <= 0 || buf.length > MAX_SINGLE_FILE_BYTES) continue;

          const sha256 = crypto.createHash('sha256').update(buf).digest('hex');
          const isNewSha = !fileBuffersBySha.has(sha256);
          if (isNewSha) {
            if (totalUniqueBytes + buf.length > MAX_TOTAL_REVIEW_BYTES) continue;
            totalUniqueBytes += buf.length;
            fileBuffersBySha.set(sha256, buf);
          }

          const canInline =
            buf.length <= MAX_INLINE_FILE_BYTES &&
            totalInlineBytes + buf.length <= MAX_INLINE_TOTAL_BYTES;
          const inlineB64 = canInline ? buf.toString('base64') : undefined;
          if (inlineB64) totalInlineBytes += buf.length;

          seenPaths.add(item.relPosix);
          const fEntry: { path: string; sha256: string; size: number; base64?: string } = {
            path: item.relPosix,
            sha256,
            size: buf.length,
          };
          if (inlineB64) fEntry.base64 = inlineB64;
          previewFiles.push(fEntry);
        } catch {
          // Skip unreadable asset cleanly
        }
      }

      if (previewFiles.length > 0 && seenPaths.has(entryPage)) {
        preview = {
          commit: `${stage.id}-r${roundNumber}`,
          page: entryPage,
          files: previewFiles,
        };
        if (Array.isArray(manifest?.canvases) && manifest.canvases.length > 0) {
          const seenPairs = new Set<string>();
          for (const raw of manifest.canvases) {
            if (validatedCanvases.length >= 2000) break;
            const pageId = String(raw?.page_id || '').trim();
            const canvasId = String(raw?.canvas_id || '').trim();
            const title = cleanOneLine(String(raw?.title || ''), 200);
            const file = String(raw?.file || '')
              .replace(/\\/g, '/')
              .replace(/^\.\//, '')
              .trim();
            const width = Math.round(Number(raw?.width));
            const heightRaw = raw?.height !== undefined && raw?.height !== null ? Math.round(Number(raw?.height)) : undefined;
            if (!CANVAS_ID_RE.test(pageId) || !CANVAS_ID_RE.test(canvasId) || !title) continue;
            if (!file || !seenPaths.has(file) || !HTML_EXTS.has(path.extname(file).toLowerCase())) continue;
            if (!Number.isFinite(width) || width < 1 || width > 16384) continue;
            const pairKey = `${pageId}/${canvasId}`;
            if (seenPairs.has(pairKey)) continue;
            seenPairs.add(pairKey);
            const spec: HaceCanvasSpec = {
              page_id: pageId,
              canvas_id: canvasId,
              title,
              file,
              width,
            };
            if (raw.page_title && String(raw.page_title).trim()) {
              spec.page_title = cleanOneLine(String(raw.page_title), 200);
            }
            if (heightRaw !== undefined && Number.isFinite(heightRaw) && heightRaw >= 1 && heightRaw <= 16384) {
              spec.height = heightRaw;
            }
            validatedCanvases.push(spec);
          }
        }
      }
    }
  }

  // Phase V native frame-accurate video review: when there is no HTML showcase preview,
  // pick the explicit hace.json video file or the newest non-walkthrough .mp4/.webm deliverable.
  if (!preview && manifest?.type !== 'screenshots') {
    const primaryVideo = explicitVideoAbs
      ? { absPath: explicitVideoAbs, d: { name: path.basename(explicitVideoAbs) } }
      : primaryVideoCandidates[0] || videoCandidates[0];
    if (primaryVideo) {
      ensureDownloadedIfNeeded(primaryVideo.absPath);
      const stat = fs.statSync(primaryVideo.absPath);
      if (stat.size > 0 && stat.size <= MAX_VIDEO_FILE_BYTES) {
        const videoMeta = probeHaceVideoMetadata(primaryVideo.absPath);
        const videoSha256 = await sha256FileStreaming(primaryVideo.absPath);
        const safeName = cleanOneLine(primaryVideo.d.name, 500);
        attachments.push({
          n: attachmentIndex++,
          name: safeName,
          mime: videoMeta.container === 'mp4' ? 'video/mp4' : 'video/webm',
          sha256: videoSha256,
          size: stat.size,
          video: videoMeta,
        });
        nativeVideoUpload = { absPath: primaryVideo.absPath, size: stat.size, name: safeName };
      }
    }
  }

  for (const item of deliverables) {
    const ext = path.extname(item.name).toLowerCase();
    // Skip video files in the ordinary attachment loop (handled above as native video or inside HTML preview.files)
    if (VIDEO_EXTS.has(ext)) continue;

    const resolved = resolveSafeClientsPath(item.relPath);
    if (!resolved || resolved.stat.isDirectory()) continue;
    if (resolved.stat.size <= 0 || resolved.stat.size > MAX_SINGLE_FILE_BYTES) continue;

    try {
      ensureDownloadedIfNeeded(resolved.absPath);
      const buf = fs.readFileSync(resolved.absPath);
      if (buf.length <= 0 || buf.length > MAX_SINGLE_FILE_BYTES) continue;

      const sha256 = crypto.createHash('sha256').update(buf).digest('hex');
      const isNewSha = !fileBuffersBySha.has(sha256);
      if (isNewSha) {
        if (totalUniqueBytes + buf.length > MAX_TOTAL_REVIEW_BYTES) continue;
        totalUniqueBytes += buf.length;
        fileBuffersBySha.set(sha256, buf);
      }

      const canInline =
        buf.length <= MAX_INLINE_FILE_BYTES &&
        totalInlineBytes + buf.length <= MAX_INLINE_TOTAL_BYTES;
      const inlineB64 = canInline ? buf.toString('base64') : undefined;
      if (inlineB64) totalInlineBytes += buf.length;

      const safeName = cleanOneLine(item.name, 500);

      if (RASTER_EXTS.has(ext) && !nativeVideoUpload && screenshots.length < 100) {
        const entry: {
          width: number;
          name: string;
          sha256: string;
          size: number;
          base64?: string;
        } = {
          width: inferImageWidth(safeName, buf),
          name: safeName,
          sha256,
          size: buf.length,
        };
        if (inlineB64) entry.base64 = inlineB64;
        screenshots.push(entry);
      } else if (attachments.length < 100) {
        const entry: {
          n: number;
          name: string;
          mime: string;
          sha256: string;
          size: number;
          base64?: string;
        } = {
          n: attachmentIndex++,
          name: safeName,
          mime: baseMimeType(safeName),
          sha256,
          size: buf.length,
        };
        if (inlineB64) entry.base64 = inlineB64;
        attachments.push(entry);
      }
    } catch {
      // Skip unreadable file cleanly
    }
  }

  if (screenshots.length === 0 && !preview && !nativeVideoUpload) {
    throw new Error(
      'Hace review needs a web preview (.html), screenshots (.png, .jpg, .webp, .gif), or a native video (.mp4 H.264/VP9/AV1 or .webm VP9/AV1).'
    );
  }

  // Compute a deterministic bundle hash so Relay never silently uploads the exact same Round N bundle as Round N+1.
  const bundleHasher = crypto.createHash('sha256');
  if (nativeVideoUpload) {
    const vidHash = crypto.createHash('sha256').update(fs.readFileSync(nativeVideoUpload.absPath)).digest('hex');
    bundleHasher.update(`video:${nativeVideoUpload.name}:${nativeVideoUpload.size}:${vidHash}\n`);
  }
  if (preview) {
    bundleHasher.update(`preview:${preview.page}\n`);
    for (const f of [...preview.files].sort((a, b) => a.path.localeCompare(b.path))) {
      bundleHasher.update(`pf:${f.path}:${f.sha256}\n`);
    }
  }
  for (const s of [...screenshots].sort((a, b) => a.name.localeCompare(b.name))) {
    bundleHasher.update(`ss:${s.name}:${s.sha256}\n`);
  }
  const bundleSha256 = bundleHasher.digest('hex');
  if (
    latestPrior &&
    latestPrior.bundle_sha256 &&
    latestPrior.bundle_sha256 === bundleSha256
  ) {
    throw new Error(
      `Refused to open Hace Round ${roundNumber}: the review files are byte-for-byte identical to Round ${latestPrior.round_number} (${bundleSha256.slice(0, 12)}). Check whether the agent wrote to the wrong folder or failed to rebuild the files.`
    );
  }

  const expiresDays = Math.min(Math.max(Number(params.expiresDays) || 14, 1), 89);
  const expiresAt = new Date(Date.now() + expiresDays * 24 * 3600 * 1000).toISOString();

  const doneWhen = cleanMultiLine(
    stage.deliverables.length > 0
      ? stage.deliverables.join('\n')
      : stage.description || `Reviewer approves ${stage.title}`,
    9000
  );

  const specParts: string[] = [
    `Project: ${project.title}${project.client ? ` (${project.client})` : ''}`,
    `Stage ${stage.position}: ${stage.title}`,
  ];
  if (project.brief?.summary) {
    specParts.push('', 'Brief:', project.brief.summary);
  }
  if (project.brief?.requirements?.length) {
    specParts.push('', 'Requirements:', ...project.brief.requirements.map((r) => `- ${r}`));
  }
  if (stage.description) {
    specParts.push('', 'Stage goal:', stage.description);
  }
  if (stage.output_summary) {
    specParts.push('', 'Agent summary:', stage.output_summary);
  }
  if (stage.export_check) {
    const ec = stage.export_check;
    const dims = ec.width && ec.height ? `${ec.width}x${ec.height}` : 'unknown';
    const fps = ec.fps ? `${ec.fps}fps` : 'unknown';
    const dur = ec.duration_sec !== null ? `${ec.duration_sec}s` : 'unknown';
    specParts.push(
      '',
      'Verified video export:',
      `- File: ${ec.file_name} (${dims} @ ${fps}, ${dur}, video=${ec.video_codec || 'unknown'}, audio=${ec.has_audio ? ec.audio_codec || 'present' : 'none'})`,
      `- Export SHA-256: ${ec.sha256}`,
      `- Technical check: ${ec.ok ? 'PASS' : `ISSUES: ${ec.issues.join('; ')}`}`
    );
  }
  const spec = cleanMultiLine(specParts.join('\n'), 180_000);

  const title = cleanOneLine(
    `${stage.title} — ${project.title}${roundNumber > 1 ? ` (Round ${roundNumber})` : ''}`,
    900
  );

  // Never send null for optional fields (per contract section 7.9)
  const body: Record<string, unknown> = {
    project: creds.project_id,
    title,
    expires_at: expiresAt,
    stage: {
      id: cleanOneLine(stage.id, 200),
      name: cleanOneLine(stage.title, 200),
      done_when: doneWhen,
    },
    reviewers,
    spec,
    screenshots,
    files: attachments,
  };
  if (preview) {
    body.preview = preview;
    body.on_missing = 'block';
    if (validatedCanvases.length > 0) {
      body.canvases = validatedCanvases;
    }
  } else if (nativeVideoUpload) {
    body.preview_omitted =
      'Native video review — watch and leave frame-accurate comments directly on the video timeline.';
  } else if (screenshots.length === 0) {
    body.preview_omitted =
      'No screenshots or static web build in this stage; review the attached files in Details.';
  }
  if (latestPrior) {
    body.previous_review_id = latestPrior.id;
  }

  const idempotencyKey = `relay-${stage.id}-r${roundNumber}-${Date.now()}-${crypto
    .randomBytes(4)
    .toString('hex')}`;

  const createRes = await fetch(`${creds.base_url}/v1/reviews`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${creds.token}`,
      'Content-Type': 'application/json',
      'Idempotency-Key': idempotencyKey,
      'User-Agent': USER_AGENT,
    },
    body: JSON.stringify(body),
  });

  const createText = await createRes.text();
  if (!createRes.ok) {
    if (createRes.status === 402 && createText.includes('video_required')) {
      throw new Error(
        `Hace video review requires the Video review add-on (or a plan-exempt account): ${createText.slice(0, 240)}`
      );
    }
    if (createRes.status === 402 && createText.includes('storage_full')) {
      throw new Error(`Hace account storage is full for this video upload: ${createText.slice(0, 240)}`);
    }
    throw new Error(`Hace create failed (HTTP ${createRes.status}): ${createText.slice(0, 300)}`);
  }

  const created = JSON.parse(createText) as {
    review_id: string;
    status?: string;
    file_check?: HaceFileCheck;
    links: HaceReviewLink[];
    upload_urls: Array<{ sha256: string; url: string }>;
    upload?: {
      uploadId: string;
      partSize: number;
      partCount: number;
      received?: number[];
    };
  };

  let status: HaceReviewRecord['status'] =
    (created.status as HaceReviewRecord['status'] | undefined) ||
    ((created.upload_urls && created.upload_urls.length > 0) || created.upload
      ? 'uploading'
      : 'open');
  let fileCheck: HaceFileCheck | null = created.file_check || null;

  // Upload any non-inline files via PUT /v1/reviews/{id}/files/{sha256}
  for (const up of created.upload_urls || []) {
    const buf = fileBuffersBySha.get(up.sha256);
    if (!buf) continue;
    const uploadUrl = up.url.startsWith('http') ? up.url : `${creds.base_url}${up.url}`;
    const putRes = await fetch(uploadUrl, {
      method: 'PUT',
      headers: {
        Authorization: `Bearer ${creds.token}`,
        'Content-Type': 'application/octet-stream',
        'Content-Length': String(buf.length),
        'User-Agent': USER_AGENT,
      },
      body: new Uint8Array(buf),
    });
    const putText = await putRes.text();
    if (!putRes.ok) {
      throw new Error(
        `Hace file upload failed for ${up.sha256.slice(0, 12)} (HTTP ${putRes.status}): ${putText.slice(0, 200)}`
      );
    }
    try {
      const putJson = JSON.parse(putText) as {
        status?: string;
        files_complete?: boolean;
        file_check?: HaceFileCheck;
      };
      if (putJson.file_check) fileCheck = putJson.file_check;
      if (putJson.status) {
        status = putJson.status as HaceReviewRecord['status'];
      } else if (putJson.files_complete && !created.upload) {
        status = 'open';
      }
    } catch {
      // ignore
    }
  }

  // Upload Phase V native video in chunked parts (64 MiB default) and finalize via /complete
  if (created.upload && nativeVideoUpload) {
    status = await uploadHaceVideoParts({
      baseUrl: creds.base_url,
      token: creds.token,
      upload: created.upload,
      absPath: nativeVideoUpload.absPath,
      fileSize: nativeVideoUpload.size,
    });
  }

  // For HTML previews, fetch review state if file_check wasn't included yet, try uploading local missing files once,
  // and block/cancel before sending any reviewer links if file_check reports missing, external, root/outside, or identical files.
  if (preview) {
    const pollCheck = async (): Promise<void> => {
      const checkRes = await fetch(`${creds.base_url}/v1/reviews/${created.review_id}`, {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${creds.token}`,
          'User-Agent': USER_AGENT,
        },
      });
      if (checkRes.ok) {
        try {
          const checkJson = JSON.parse(await checkRes.text()) as {
            status?: string;
            file_check?: HaceFileCheck;
          };
          if (checkJson.status) status = checkJson.status as HaceReviewRecord['status'];
          if (checkJson.file_check) fileCheck = checkJson.file_check;
        } catch {
          // ignore
        }
      }
    };

    if (!fileCheck || status === 'uploading') {
      await pollCheck();
    }

    // Auto-supply genuinely missing local files that exist inside previewRootDir via POST /v1/reviews/{id}/files
    if (
      status === 'needs_files' &&
      previewRootDir &&
      Array.isArray(fileCheck?.missing) &&
      fileCheck.missing.length > 0
    ) {
      const extraMeta: Array<{ path: string; sha256: string; size: number }> = [];
      const extraBufs = new Map<string, Buffer>();
      for (const m of fileCheck.missing) {
        if (m.kind && m.kind !== 'missing') continue;
        const rel = String(m.path || '').replace(/\\/g, '/').replace(/^\.\//, '');
        if (!isValidPreviewRelPath(rel)) continue;
        const abs = path.resolve(previewRootDir, rel);
        if (!abs.startsWith(previewRootDir + path.sep) || !fs.existsSync(abs)) continue;
        try {
          const st = fs.statSync(abs);
          if (!st.isFile() || st.size <= 0 || st.size > MAX_SINGLE_FILE_BYTES) continue;
          if (totalUniqueBytes + st.size > MAX_TOTAL_REVIEW_BYTES) continue;
          const buf = fs.readFileSync(abs);
          const sha = crypto.createHash('sha256').update(buf).digest('hex');
          totalUniqueBytes += buf.length;
          extraMeta.push({ path: rel, sha256: sha, size: buf.length });
          extraBufs.set(sha, buf);
        } catch {
          // skip
        }
      }
      if (extraMeta.length > 0) {
        const addRes = await fetch(`${creds.base_url}/v1/reviews/${created.review_id}/files`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${creds.token}`,
            'Content-Type': 'application/json',
            'User-Agent': USER_AGENT,
          },
          body: JSON.stringify({ files: extraMeta }),
        });
        if (addRes.ok) {
          const addJson = JSON.parse(await addRes.text()) as {
            status?: string;
            file_check?: HaceFileCheck;
            upload_urls?: Array<{ sha256: string; url: string }>;
          };
          if (addJson.status) status = addJson.status as HaceReviewRecord['status'];
          if (addJson.file_check) fileCheck = addJson.file_check;
          for (const up of addJson.upload_urls || []) {
            const buf = extraBufs.get(up.sha256);
            if (!buf) continue;
            const uploadUrl = up.url.startsWith('http') ? up.url : `${creds.base_url}${up.url}`;
            const putRes = await fetch(uploadUrl, {
              method: 'PUT',
              headers: {
                Authorization: `Bearer ${creds.token}`,
                'Content-Type': 'application/octet-stream',
                'Content-Length': String(buf.length),
                'User-Agent': USER_AGENT,
              },
              body: new Uint8Array(buf),
            });
            if (putRes.ok) {
              try {
                const pj = JSON.parse(await putRes.text()) as {
                  status?: string;
                  file_check?: HaceFileCheck;
                };
                if (pj.status) status = pj.status as HaceReviewRecord['status'];
                if (pj.file_check) fileCheck = pj.file_check;
              } catch {
                // ignore
              }
            }
          }
          await pollCheck();
        }
      }
    }

    const problems = collectHaceFileCheckProblems(status, fileCheck);
    if (problems.length > 0 || status !== 'open') {
      const reason = `Blocked before opening due to Hace file_check: ${problems.join('; ') || `status=${status}`}`;
      try {
        await fetch(`${creds.base_url}/v1/reviews/${created.review_id}/cancel`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${creds.token}`,
            'Content-Type': 'application/json',
            'User-Agent': USER_AGENT,
          },
          body: JSON.stringify({ reason: reason.slice(0, 400) }),
        });
      } catch {
        // Non-fatal
      }
      throw new HaceBuildCheckError(reason, created.review_id, fileCheck, problems);
    }
  }

  // If there was a still-open prior review in the same mode, cancel it with replaced_by pointing to this new round
  if (latestPrior && (latestPrior.status === 'open' || latestPrior.status === 'uploading')) {
    try {
      await cancelHaceReview(latestPrior.id, `Superseded by round ${roundNumber}`, created.review_id);
    } catch {
      // Non-fatal
    }
  }

  const record = createHaceReviewRecord({
    id: created.review_id,
    project_id: project.id,
    stage_id: stage.id,
    mode,
    audience,
    round_number: roundNumber,
    previous_review_id: latestPrior?.id || null,
    status,
    links: created.links || [],
    bundle_sha256: bundleSha256,
    expires_at: expiresAt,
  });

  return record;
}

export async function fetchHaceReviewStatus(reviewId: string): Promise<{
  record: HaceReviewRecord;
  justBecameTerminal: boolean;
  payload?: HaceSignedPayload;
}> {
  const existing = getHaceReview(reviewId);
  if (!existing) throw new Error(`Hace review '${reviewId}' not found.`);

  if (TERMINAL_STATUSES.has(existing.status)) {
    return { record: existing, justBecameTerminal: false };
  }

  const creds = getHaceCreds(existing.mode);
  if (!creds) throw new Error(`Hace (${existing.mode}) credentials missing.`);

  const res = await fetch(`${creds.base_url}/v1/reviews/${existing.id}`, {
    method: 'GET',
    headers: {
      Authorization: `Bearer ${creds.token}`,
      'User-Agent': USER_AGENT,
    },
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`Hace poll failed (HTTP ${res.status}): ${text.slice(0, 200)}`);
  }

  const body = JSON.parse(text) as { status?: string; payload?: string; sig?: string };
  const status = String(body.status || '');

  if (status === 'uploading' || status === 'needs_files' || status === 'open') {
    const updated =
      status !== existing.status
        ? updateHaceReview(existing.id, { status: status as 'uploading' | 'needs_files' | 'open' })!
        : existing;
    return { record: updated, justBecameTerminal: false };
  }

  // Terminal: MUST verify HMAC-SHA256 signature BEFORE trusting or storing
  const payload = verifyHaceResult(body, creds.hmac_key_hex, existing.id);
  const reviewerEmail = matchReviewerEmail(creds.hmac_key_hex, payload.reviewer, existing.links);

  const updated = updateHaceReview(existing.id, {
    status: payload.status,
    decision: payload.decision || null,
    reviewer_email: reviewerEmail,
    identity: payload.identity || null,
    summary: payload.summary || null,
    comments: payload.comments || [],
    decided_at: payload.decided_at || payload.expired_at || payload.canceled_at || null,
  })!;

  return { record: updated, justBecameTerminal: true, payload };
}

export async function cancelHaceReview(
  reviewId: string,
  reason?: string,
  replacedBy?: string
): Promise<HaceReviewRecord> {
  const existing = getHaceReview(reviewId);
  if (!existing) throw new Error(`Hace review '${reviewId}' not found.`);

  const creds = getHaceCreds(existing.mode);
  if (!creds) throw new Error(`Hace (${existing.mode}) credentials missing.`);

  const body: Record<string, unknown> = {};
  if (reason && reason.trim()) body.reason = reason.trim();
  if (replacedBy && replacedBy.trim()) body.replaced_by = replacedBy.trim();

  const hasBody = Object.keys(body).length > 0;
  const res = await fetch(`${creds.base_url}/v1/reviews/${existing.id}/cancel`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${creds.token}`,
      'User-Agent': USER_AGENT,
      ...(hasBody ? { 'Content-Type': 'application/json' } : {}),
    },
    ...(hasBody ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  const parsed = JSON.parse(text) as Record<string, unknown>;

  if (res.status === 409) {
    // Already completed or expired: verify signed result in error.details (contract section 5)
    const errObj = parsed.error as { details?: unknown } | undefined;
    if (errObj?.details) {
      const payload = verifyHaceResult(errObj.details, creds.hmac_key_hex, existing.id);
      const reviewerEmail = matchReviewerEmail(creds.hmac_key_hex, payload.reviewer, existing.links);
      return updateHaceReview(existing.id, {
        status: payload.status,
        decision: payload.decision || null,
        reviewer_email: reviewerEmail,
        identity: payload.identity || null,
        summary: payload.summary || null,
        comments: payload.comments || [],
        decided_at: payload.decided_at || payload.expired_at || null,
      })!;
    }
    throw new Error(`Hace cancel conflict: ${text.slice(0, 200)}`);
  }

  if (!res.ok) {
    throw new Error(`Hace cancel failed (HTTP ${res.status}): ${text.slice(0, 200)}`);
  }

  const payload = verifyHaceResult(parsed, creds.hmac_key_hex, existing.id);
  return updateHaceReview(existing.id, {
    status: 'canceled',
    decided_at: payload.canceled_at || new Date().toISOString(),
  })!;
}

export async function uploadHaceVideoParts(params: {
  baseUrl: string;
  token: string;
  upload: {
    uploadId: string;
    partSize: number;
    partCount: number;
    received?: number[];
  };
  absPath: string;
  fileSize: number;
  fetchImpl?: typeof fetch;
}): Promise<HaceReviewRecord['status']> {
  const doFetch = params.fetchImpl || fetch;
  const { uploadId, partSize, partCount } = params.upload;
  const received = new Set<number>(params.upload.received || []);
  const fd = fs.openSync(params.absPath, 'r');
  try {
    for (let partNum = 1; partNum <= partCount; partNum++) {
      if (received.has(partNum)) continue;
      const offset = (partNum - 1) * partSize;
      const remaining = Math.max(0, params.fileSize - offset);
      const len = Math.min(partSize, remaining);
      if (len <= 0) break;

      const chunk = Buffer.allocUnsafe(len);
      let bytesReadTotal = 0;
      while (bytesReadTotal < len) {
        const n = fs.readSync(fd, chunk, bytesReadTotal, len - bytesReadTotal, offset + bytesReadTotal);
        if (n <= 0) break;
        bytesReadTotal += n;
      }
      const slice = bytesReadTotal === len ? chunk : chunk.subarray(0, bytesReadTotal);
      const partSha256 = crypto.createHash('sha256').update(slice).digest('hex');

      const partRes = await doFetch(`${params.baseUrl}/v1/uploads/${uploadId}/parts/${partNum}`, {
        method: 'PUT',
        headers: {
          Authorization: `Bearer ${params.token}`,
          'Content-Type': 'application/octet-stream',
          'Content-Length': String(slice.length),
          'X-Hace-Part-Sha256': partSha256,
          'User-Agent': USER_AGENT,
        },
        body: new Uint8Array(slice),
      });
      const partText = await partRes.text();
      if (!partRes.ok) {
        throw new Error(
          `Hace video part ${partNum}/${partCount} upload failed (HTTP ${partRes.status}): ${partText.slice(0, 220)}`
        );
      }
    }
  } finally {
    fs.closeSync(fd);
  }

  const completeRes = await doFetch(`${params.baseUrl}/v1/uploads/${uploadId}/complete`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${params.token}`,
      'User-Agent': USER_AGENT,
    },
  });
  const completeText = await completeRes.text();
  if (!completeRes.ok) {
    throw new Error(
      `Hace video upload complete failed (HTTP ${completeRes.status}): ${completeText.slice(0, 220)}`
    );
  }
  try {
    const json = JSON.parse(completeText) as { status?: string; files_complete?: boolean };
    if (json.status === 'open' || json.files_complete) return 'open';
  } catch {
    // Default to open once complete succeeds
  }
  return 'open';
}

export function collectHaceFileCheckProblems(
  status: string,
  fileCheck: HaceFileCheck | null | undefined
): string[] {
  const problems: string[] = [];
  if (fileCheck?.same_as_previous === true) {
    problems.push('New round has the exact same files as the previous round (same_as_previous: true)');
  }
  for (const ext of fileCheck?.external || []) {
    const by = Array.isArray(ext.used_by) && ext.used_by.length > 0 ? ` (used by ${ext.used_by.join(', ')})` : '';
    problems.push(`Blocked external URL: ${ext.url}${by}`);
  }
  for (const m of fileCheck?.missing || []) {
    const by = Array.isArray(m.used_by) && m.used_by.length > 0 ? ` (used by ${m.used_by.join(', ')})` : '';
    if (m.kind === 'root') {
      problems.push(`Root-relative path starting with "/": ${m.path}${by} — use a relative path instead`);
    } else if (m.kind === 'outside') {
      problems.push(`Path leaves preview folder: ${m.path}${by}`);
    } else if (m.kind === 'case') {
      problems.push(`Case mismatch: ${m.path}${m.actual ? ` (actual file: ${m.actual})` : ''}${by}`);
    } else {
      problems.push(`Missing file: ${m.path}${by}`);
    }
  }
  if (status === 'needs_files' && problems.length === 0) {
    problems.push('Review held in needs_files status');
  }
  return problems;
}

/** Explicit human-approved override: opens a `needs_files` review with allow_missing: true. */
export async function openHaceReviewAllowMissing(reviewId: string): Promise<HaceReviewRecord> {
  const existing = getHaceReview(reviewId);
  if (!existing) throw new Error(`Hace review '${reviewId}' not found.`);
  const creds = getHaceCreds(existing.mode);
  if (!creds) throw new Error(`Hace (${existing.mode}) credentials missing.`);
  const res = await fetch(`${creds.base_url}/v1/reviews/${existing.id}/open`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${creds.token}`,
      'Content-Type': 'application/json',
      'User-Agent': USER_AGENT,
    },
    body: JSON.stringify({ allow_missing: true }),
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`Hace open(allow_missing) failed (HTTP ${res.status}): ${text.slice(0, 200)}`);
  }
  return updateHaceReview(existing.id, { status: 'open' })!;
}

export function formatHacePin(pin: HaceReviewComment['pin']): string {
  if (!pin) return 'general';
  if ('element' in pin) return `element "${pin.element}"`;
  if (typeof pin.width === 'number') return `region (${pin.x}, ${pin.y}, width ${pin.width})`;
  return `point (${pin.x}, ${pin.y})`;
}

export function formatHaceCommentLocation(comment: HaceReviewComment): string {
  if (comment.anchor) {
    const a = comment.anchor;
    const fpsVal = parseRationalFps(a.fps);
    const fmtSec = (frame: number) => (fpsVal > 0 ? `${(frame / fpsVal).toFixed(2)}s` : '');
    const framePart =
      typeof a.frameEnd === 'number' && a.frameEnd > a.frame
        ? fpsVal > 0
          ? `frames ${a.frame}–${a.frameEnd} (${fmtSec(a.frame)}–${fmtSec(a.frameEnd)} @ ${a.fps} fps)`
          : `frames ${a.frame}–${a.frameEnd}`
        : fpsVal > 0
          ? `frame ${a.frame} (${fmtSec(a.frame)} @ ${a.fps} fps)`
          : `frame ${a.frame}`;

    const extras: string[] = [framePart];
    if (a.point) {
      extras.push(`point (${a.point.x}, ${a.point.y})`);
    }
    if (a.rect) {
      extras.push(`rect (${a.rect.x}, ${a.rect.y}, ${a.rect.w}×${a.rect.h})`);
    }
    if (Array.isArray(a.drawing) && a.drawing.length > 0) {
      const shapes = a.drawing.map((d) => {
        const prefix = d.color ? `${d.color} ${d.tool}` : d.tool;
        if (d.tool === 'label' && d.text) {
          const at = d.at ? ` at (${d.at.x}, ${d.at.y})` : '';
          return `${prefix} "${d.text}"${at}`;
        }
        if ((d.tool === 'arrow' || d.tool === 'line') && d.from && d.to) {
          return `${prefix} (${d.from.x},${d.from.y})->(${d.to.x},${d.to.y})`;
        }
        if ((d.tool === 'box' || d.tool === 'ellipse') && d.rect) {
          return `${prefix} (${d.rect.x},${d.rect.y},${d.rect.w}×${d.rect.h})`;
        }
        if (d.tool === 'pen' && Array.isArray(d.points)) {
          return `${prefix} (${d.points.length} pts)`;
        }
        return prefix;
      });
      extras.push(`drawings: ${shapes.join('; ')}`);
    }
    return extras.join(' · ');
  }
  const parts: string[] = [];
  if (comment.canvas?.file) {
    if (comment.canvas.page_id && comment.canvas.canvas_id) {
      parts.push(`board ${comment.canvas.page_id}/${comment.canvas.canvas_id} (${comment.canvas.file})`);
    } else {
      parts.push(`page ${comment.canvas.file}`);
    }
  }
  if (typeof comment.viewport_width === 'number' && comment.viewport_width > 0) {
    parts.push(`${comment.viewport_width}px`);
  }
  parts.push(formatHacePin(comment.pin));
  return parts.join(' · ');
}

export function formatHaceChangesFeedback(review: HaceReviewRecord): string {
  const who = review.reviewer_email || 'Reviewer';
  const lines: string[] = [
    `Hace review Round ${review.round_number} (${review.id}) requested changes from ${who}.`,
  ];
  if (review.summary) {
    lines.push('', `Reviewer summary: ${review.summary}`);
  }
  if (review.comments && review.comments.length > 0) {
    const hasVideo = review.comments.some((c) => Boolean(c.anchor));
    lines.push('', hasVideo ? 'Frame-accurate video comments to address:' : 'Pinned comments to address:');
    review.comments.forEach((c, idx) => {
      lines.push(`${idx + 1}. [${formatHaceCommentLocation(c)}] ${c.text}`);
    });
  }
  lines.push(
    '',
    'Address every comment above, update the deliverable files inside $RELAY_CLIENTS_DIR (Studio Drive ~/Studio/Clients, never Dropbox), and summarize what changed for the next review round.'
  );
  return lines.join('\n');
}
