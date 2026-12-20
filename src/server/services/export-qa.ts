import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ProjectRecord, StageExportCheck, StageRecord } from '../../shared/types.js';
import {
  ensureDownloadedIfNeeded,
  resolveSafeClientsPath,
  resolveStageDeliverables,
} from './dropbox-preview.js';
import { resolveFfprobeBin, sha256FileStreaming } from './hace.js';

const VIDEO_EXTS = new Set(['.mp4', '.mov', '.webm', '.m4v']);

function parseFrameRate(raw: unknown): number | null {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  const parts = raw.trim().split('/');
  if (parts.length === 2) {
    const num = Number(parts[0]);
    const den = Number(parts[1]);
    if (Number.isFinite(num) && Number.isFinite(den) && den > 0) {
      return Math.round((num / den) * 100) / 100;
    }
  }
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.round(n * 100) / 100 : null;
}

function stageExpectsAudio(stage: StageRecord): boolean {
  const hay = `${stage.title}\n${stage.description}\n${(stage.deliverables || []).join('\n')}`;
  if (/\b(silent|no\s+audio|mute|alpha\s+only|mattes?\s+only)\b/i.test(hay)) return false;
  return /\b(voiceover|\bvo\b|audio|music|mix|sound|fairlight|final\s+cut|master\s+export|edit,\s*color,\s*mix|narrat)\b/i.test(
    hay
  );
}

function pickPrimaryVideoExport(
  project: ProjectRecord,
  stage: StageRecord
): { absPath: string; relPath: string; name: string; size: number } | null {
  const deliverables = resolveStageDeliverables(project, stage);
  const candidates: Array<{
    absPath: string;
    relPath: string;
    name: string;
    size: number;
    mtimeMs: number;
    score: number;
  }> = [];

  for (const d of deliverables) {
    if (d.kind === 'folder') continue;
    const ext = path.extname(d.name).toLowerCase();
    if (!VIDEO_EXTS.has(ext)) continue;
    const resolved = resolveSafeClientsPath(d.relPath);
    if (!resolved || resolved.stat.isDirectory()) continue;

    let score = 0;
    const lowerName = d.name.toLowerCase();
    const lowerPath = d.relPath.toLowerCase();
    if (ext === '.mp4') score += 20;
    if (/\b(master|final|export|cut|reel|deliverable|complete)\b/.test(lowerName)) score += 30;
    if (/\b(proxy|temp|tmp|cache|raw|clip|scene|shot|alpha|matte)\b/.test(lowerPath)) score -= 15;
    if (resolved.stat.size > 0) score += 10;

    candidates.push({
      absPath: resolved.absPath,
      relPath: d.relPath,
      name: d.name,
      size: resolved.stat.size,
      mtimeMs: resolved.stat.mtimeMs,
      score,
    });
  }

  if (candidates.length === 0) return null;
  candidates.sort((a, b) => b.score - a.score || b.mtimeMs - a.mtimeMs);
  const best = candidates[0];
  return {
    absPath: best.absPath,
    relPath: best.relPath,
    name: best.name,
    size: best.size,
  };
}

function generateReviewFramesForVideo(
  absPath: string,
  relPath: string
): StageExportCheck['review_frames'] {
  const scriptPath = path.join(
    os.homedir(),
    'Developer',
    'skills',
    'skills',
    'video-production',
    'scripts',
    'review-frames.mjs'
  );
  if (!fs.existsSync(scriptPath)) return null;

  const outDir = path.join(path.dirname(absPath), 'review-frames');
  try {
    const stdout = execFileSync(
      process.execPath,
      [scriptPath, absPath, '--out', outDir, '--fps', '5', '--json'],
      { encoding: 'utf8', timeout: 60_000, maxBuffer: 2 * 1024 * 1024 }
    );
    const parsed = JSON.parse(stdout) as {
      cuts_sec?: number[];
      cut_pairs?: { path?: string; pairs?: number } | null;
      dense_strip?: { path?: string; fps?: number } | null;
    };
    const relDir = path.posix.join(path.posix.dirname(relPath), 'review-frames');
    return {
      cut_pairs_path: parsed.cut_pairs?.path ? path.posix.join(relDir, 'cut-pairs.jpg') : null,
      cut_pairs_count: Number(parsed.cut_pairs?.pairs || 0),
      dense_strip_path: parsed.dense_strip?.path ? path.posix.join(relDir, 'dense-strip.jpg') : null,
      dense_fps: Number(parsed.dense_strip?.fps || 5),
      cuts_sec: Array.isArray(parsed.cuts_sec) ? parsed.cuts_sec : [],
    };
  } catch {
    return null;
  }
}

export async function verifyVideoExportFile(params: {
  absPath: string;
  relPath: string;
  fileName: string;
  expectAudio?: boolean;
}): Promise<StageExportCheck> {
  const issues: string[] = [];
  const verified_at = new Date().toISOString();

  ensureDownloadedIfNeeded(params.absPath);
  let sizeBytes = 0;
  try {
    const st = fs.statSync(params.absPath);
    sizeBytes = st.size;
  } catch {
    issues.push(`Export file missing or unreadable on disk: ${params.relPath}`);
    return {
      ok: false,
      verified_at,
      file_name: params.fileName,
      rel_path: params.relPath,
      sha256: '',
      size_bytes: 0,
      duration_sec: null,
      width: null,
      height: null,
      fps: null,
      video_codec: null,
      audio_codec: null,
      has_audio: false,
      issues,
    };
  }

  if (sizeBytes <= 0) {
    issues.push(`Export file is empty (0 bytes): ${params.relPath}`);
    return {
      ok: false,
      verified_at,
      file_name: params.fileName,
      rel_path: params.relPath,
      sha256: '',
      size_bytes: 0,
      duration_sec: null,
      width: null,
      height: null,
      fps: null,
      video_codec: null,
      audio_codec: null,
      has_audio: false,
      issues,
    };
  }

  const sha256 = await sha256FileStreaming(params.absPath);

  let durationSec: number | null = null;
  let width: number | null = null;
  let height: number | null = null;
  let fps: number | null = null;
  let videoCodec: string | null = null;
  let audioCodec: string | null = null;
  let hasAudio = false;

  const ffprobeBin = resolveFfprobeBin();
  if (ffprobeBin) {
    try {
      const stdout = execFileSync(
        ffprobeBin,
        ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', params.absPath],
        { encoding: 'utf8', timeout: 15_000, maxBuffer: 2 * 1024 * 1024 }
      );
      const parsed = JSON.parse(stdout) as {
        format?: { duration?: string };
        streams?: Array<{
          codec_type?: string;
          codec_name?: string;
          width?: number;
          height?: number;
          avg_frame_rate?: string;
          r_frame_rate?: string;
          duration?: string;
        }>;
      };
      const streams = Array.isArray(parsed.streams) ? parsed.streams : [];
      const vStream = streams.find((s) => s.codec_type === 'video');
      const aStream = streams.find((s) => s.codec_type === 'audio');

      if (!vStream) {
        issues.push(`Video export has no video stream: ${params.fileName}`);
      } else {
        width = typeof vStream.width === 'number' ? vStream.width : null;
        height = typeof vStream.height === 'number' ? vStream.height : null;
        videoCodec = vStream.codec_name ? String(vStream.codec_name) : null;
        fps = parseFrameRate(vStream.avg_frame_rate) ?? parseFrameRate(vStream.r_frame_rate);
        if (!width || !height || width < 320 || height < 180) {
          issues.push(
            `Video resolution is invalid or too small (${width ?? '?'}x${height ?? '?'}): ${params.fileName}`
          );
        }
        if (fps !== null && fps <= 0) {
          issues.push(`Video frame rate is invalid (${fps}): ${params.fileName}`);
        }
      }

      const rawDur = Number(parsed.format?.duration ?? vStream?.duration ?? NaN);
      if (Number.isFinite(rawDur)) {
        durationSec = Math.round(rawDur * 100) / 100;
        if (durationSec < 0.5) {
          issues.push(`Video duration is shorter than 0.5s (${durationSec}s): ${params.fileName}`);
        }
      } else {
        issues.push(`Could not read duration from video container: ${params.fileName}`);
      }

      if (aStream) {
        hasAudio = true;
        audioCodec = aStream.codec_name ? String(aStream.codec_name) : null;
      } else if (params.expectAudio) {
        issues.push(`Stage expects audio/VO/music, but export has no audio stream: ${params.fileName}`);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!/ENOENT/.test(msg)) {
        issues.push(`ffprobe failed to parse video container (${params.fileName}): ${msg.slice(0, 180)}`);
      }
    }
  }

  let reviewFrames: StageExportCheck['review_frames'] = null;
  if (issues.length === 0) {
    reviewFrames = generateReviewFramesForVideo(params.absPath, params.relPath);
  }

  return {
    ok: issues.length === 0,
    verified_at,
    file_name: params.fileName,
    rel_path: params.relPath,
    sha256,
    size_bytes: sizeBytes,
    duration_sec: durationSec,
    width,
    height,
    fps,
    video_codec: videoCodec,
    audio_codec: audioCodec,
    has_audio: hasAudio,
    issues,
    review_frames: reviewFrames,
  };
}

export async function verifyStageVideoExports(
  project: ProjectRecord,
  stage: StageRecord
): Promise<StageExportCheck | null> {
  const target = pickPrimaryVideoExport(project, stage);
  if (!target) return null;
  return verifyVideoExportFile({
    absPath: target.absPath,
    relPath: target.relPath,
    fileName: target.name,
    expectAudio: stageExpectsAudio(stage),
  });
}

export function formatExportCheckSummary(check: StageExportCheck): string {
  const dims = check.width && check.height ? `${check.width}x${check.height}` : 'unknown res';
  const fps = check.fps ? `${check.fps}fps` : 'unknown fps';
  const dur = check.duration_sec !== null ? `${check.duration_sec}s` : 'unknown duration';
  const audio = check.has_audio ? `audio=${check.audio_codec || 'present'}` : 'no audio stream';
  const video = check.video_codec || 'unknown video codec';
  const shortHash = check.sha256 ? check.sha256.slice(0, 16) : 'none';
  const status = check.ok ? 'PASS' : `FAIL (${check.issues.join('; ')})`;
  const framesNote = check.review_frames
    ? ` | QA sheets: ${[
        check.review_frames.cut_pairs_path
          ? `cut-pairs (${check.review_frames.cut_pairs_count} cuts: Clients/${check.review_frames.cut_pairs_path})`
          : null,
        check.review_frames.dense_strip_path
          ? `dense-strip (${check.review_frames.dense_fps}fps: Clients/${check.review_frames.dense_strip_path})`
          : null,
      ]
        .filter(Boolean)
        .join(', ')}`
    : '';
  return `${check.file_name} [${status}] — ${dims} @ ${fps}, ${dur}, video=${video}, ${audio}, sha256=${shortHash}…${framesNote}`;
}
