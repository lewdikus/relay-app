import type { StageRecord, StageStep } from '@shared/types';

// eslint-disable-next-line no-control-regex
const ANSI_RE = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;

export function truncateWordBoundary(text: string, maxLen = 220): string {
  const clean = text.trim();
  if (clean.length <= maxLen) return clean;
  const slice = clean.slice(0, maxLen);
  const lastSpace = slice.lastIndexOf(' ');
  const cut = lastSpace >= Math.floor(maxLen * 0.6) ? slice.slice(0, lastSpace) : slice;
  return `${cut.replace(/[,;:\-]+$/, '').trim()}…`;
}

function cleanLogLine(raw: string): string {
  const stripped = raw
    .replace(ANSI_RE, '')
    .replace(/^\[[^\]]+\]\s*/, '')
    .replace(/^#{1,6}\s+/, '')
    .replace(/^[-*•]\s+/, '')
    .replace(/\*\*(.+?)\*\*/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
  if (!stripped) return '';
  if (/^[-=_*#•·~.\s`]+$/.test(stripped)) return '';
  if (/^[{[\]}]+$/.test(stripped)) return '';
  if (/^```/.test(stripped)) return '';
  return truncateWordBoundary(stripped, 220);
}

/**
 * Detects legacy/unbuffered streaming chunks saved as individual rows
 * (e.g. "udio to the subagent). W", "aiting for i", "ce").
 */
export function isFragmentedStepList(steps: StageStep[]): boolean {
  if (!steps || steps.length < 4) return false;
  let brokenCount = 0;
  for (let i = 0; i < steps.length; i++) {
    const t = String(steps[i]?.text || '').trim();
    if (!t) continue;
    if (/^(Started |Finished |Stopped |In queue |Output or lock )/.test(t)) continue;
    const startsMidWord = /^[a-z),.;:!?]/.test(t);
    const endsMidWord = t.length < 42 && !/[.!?:)]$/.test(t);
    if (startsMidWord || endsMidWord) brokenCount += 1;
  }
  return brokenCount >= 3 && brokenCount / steps.length >= 0.3;
}

/**
 * Returns clean, readable stage steps. If a stage has legacy mid-word streaming
 * fragments saved in `steps`, reconstructs complete lines from `live_log` when
 * available, or stitches broken fragments back together.
 */
export function getReadableStageSteps(
  stage: Pick<StageRecord, 'steps' | 'live_log' | 'title' | 'started_at' | 'completed_at'>,
  formatFallbackTime?: (iso: string) => string
): StageStep[] {
  const rawSteps = Array.isArray(stage.steps) ? stage.steps : [];

  if (rawSteps.length === 0) {
    if (stage.started_at || stage.completed_at) {
      const fmt = formatFallbackTime || ((iso: string) => iso.slice(11, 16));
      return [
        ...(stage.started_at
          ? [{ time: fmt(stage.started_at), text: `Started ${stage.title.toLowerCase()}` }]
          : []),
        ...(stage.completed_at
          ? [{ time: fmt(stage.completed_at), text: `Finished ${stage.title.toLowerCase()}` }]
          : []),
      ];
    }
    return [];
  }

  if (!isFragmentedStepList(rawSteps)) {
    return rawSteps;
  }

  // Reconstruct complete, legible lines from live_log when available
  const liveLog = String(stage.live_log || '');
  if (liveLog.trim()) {
    const logLines = liveLog
      .replace(/\r\n?/g, '\n')
      .split('\n')
      .map(cleanLogLine)
      .filter((line) => line.length >= 8 && !line.startsWith('Dispatching "'));

    if (logLines.length > 0) {
      const recent = logLines.slice(-12);
      const lastStep = rawSteps[rawSteps.length - 1];
      const hasFinishedStep =
        lastStep && /^(Finished |Stopped )/.test(String(lastStep.text || '').trim());

      // Match known timestamps where a fragment came from the tail of a line
      const findTimeForLine = (line: string): string => {
        const lower = line.toLowerCase();
        for (let i = rawSteps.length - 1; i >= 0; i--) {
          const frag = String(rawSteps[i]?.text || '').trim().toLowerCase();
          if (frag.length >= 6 && lower.includes(frag)) {
            return rawSteps[i].time;
          }
        }
        return '·';
      };

      const rebuilt: StageStep[] = recent.map((text) => ({
        time: findTimeForLine(text),
        text,
      }));
      if (hasFinishedStep) {
        rebuilt.push(lastStep);
      }
      return rebuilt;
    }
  }

  // Fallback when live_log is empty: stitch fragmented rows sharing a timestamp
  const stitched: StageStep[] = [];
  for (const st of rawSteps) {
    const txt = String(st.text || '').trim();
    if (!txt) continue;
    const prev = stitched[stitched.length - 1];
    const isLifecycle = /^(Started |Finished |Stopped |In queue )/.test(txt);
    const prevIsLifecycle = prev && /^(Started |Finished |Stopped |In queue )/.test(prev.text);
    if (prev && !isLifecycle && !prevIsLifecycle && prev.time === st.time && !/[.!?]$/.test(prev.text)) {
      const needsSpace = !/^[.,;:!?)\]]/.test(txt) && !/^[a-z]/.test(txt);
      prev.text = truncateWordBoundary(`${prev.text}${needsSpace ? ' ' : ''}${txt}`, 240);
    } else {
      stitched.push({ time: st.time, text: txt });
    }
  }
  return stitched;
}
