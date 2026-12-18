/** Per-task accounting. No frame bytes, prompts or credentials enter these records. */
import { sha256 } from './image.js';
import { visuallySimilar, type VisualFrame } from './similarity.js';

export function observationStats() {
  return {
    snapshots: 0, captureMs: 0, waitMs: 0, localSamples: 0,
    locateMs: 0, focusMs: 0, verifyMs: 0, stateMs: 0, relocations: 0,
    inputBatches: 0, loadingChecks: 0, blockedChecks: 0, uncertainInputs: 0,
    pixelChecks: 0, pixelMs: 0, pixelFallbacks: 0, noiseMatches: 0, deferredChecks: 0,
    agentImages: 0, duplicates: 0, cacheHits: 0, ocrChecks: 0, ocrDeferred: 0,
    nativeRequests: 0, plannerFallbacks: 0, modelRequests: 0, modelMs: 0, usageReports: 0, tokens: 0,
    cacheReadTokens: 0, cacheWriteTokens: 0, estimatedImageTokens: 0, pricedImages: 0,
  };
}
export type ObservationStats = ReturnType<typeof observationStats> & { pendingSince?: number };

export async function captureFrame<T>(stats: ObservationStats | undefined, capture: () => Promise<T>): Promise<T> {
  const start = Date.now();
  try {
    const frame = await capture();
    if (stats) stats.snapshots++;
    return frame;
  } finally {
    if (stats) stats.captureMs += Date.now() - start;
  }
}

export async function waitLocally(stats: ObservationStats | undefined, sleep: () => Promise<void>): Promise<void> {
  const start = Date.now();
  try {
    await sleep();
  } finally {
    if (stats) stats.waitMs += Date.now() - start;
  }
}

async function equivalent(a: VisualFrame, b: VisualFrame, signal?: AbortSignal, stats?: ObservationStats) {
  if (a.hash === b.hash) return true;
  const start = Date.now();
  const similar = await visuallySimilar(a, b, signal);
  if (stats) {
    stats.pixelChecks++;
    stats.pixelMs += Date.now() - start;
    if (similar === undefined) stats.pixelFallbacks++;
    else if (similar) stats.noiseMatches++;
  }
  return similar === true;
}

export type WaitFor = 'now' | 'stable' | 'change' | 'change_then_stable';

/**
 * Only a scheduling hint. Matching pixels never prove a business condition.
 * Intermediate samples stay in memory and never reach attachments or the gallery.
 */
export async function observe<T extends { data: Uint8Array }>(options: {
  snapshot: (signal?: AbortSignal) => Promise<T>;
  sleep: (ms: number) => Promise<void>;
  signal?: AbortSignal;
  stats?: ObservationStats;
  waitFor: WaitFor;
  timeoutMs: number;
  previousHash?: string;
  /** Last delivered attachment or last frame actually judged in this polling loop. */
  reference?: VisualFrame;
  exact?: boolean;
  intervalMs?: number;
  lastPollHash?: string;
}) {
  const { waitFor, signal, stats } = options;
  const interval = options.intervalMs ?? 300;
  const deadline = Date.now() + options.timeoutMs;
  const maxSamples = waitFor === 'now' ? 1 : 1 + Math.ceil(options.timeoutMs / interval);
  const timer = waitFor === 'now' ? undefined : AbortSignal.timeout(Math.max(1, Math.ceil(options.timeoutMs)));
  const combined = signal && timer ? AbortSignal.any([signal, timer]) : signal ?? timer;
  let baseline: VisualFrame | undefined = options.reference;
  let previous = options.lastPollHash === options.reference?.hash ? options.reference : undefined;
  let last: { frame: T; hash: string; changed: boolean; stable: boolean; samples: number; timedOut: boolean } | undefined;
  for (let i = 0; i < maxSamples; i++) {
    signal?.throwIfAborted();
    if (last && Date.now() >= deadline) break;
    let frame: T;
    try {
      frame = await options.snapshot(combined);
    } catch (error) {
      signal?.throwIfAborted();
      if (last && timer?.aborted) break;
      throw error;
    }
    signal?.throwIfAborted();
    const hash = sha256(frame.data);
    const current = { hash, data: frame.data };
    const matches = (ref: VisualFrame) => options.exact ? ref.hash === hash : equivalent(current, ref, combined, stats);
    if (!baseline && !options.previousHash) baseline = current;
    // Always compare to the delivered frame, not a drifting chain of adjacent near matches.
    const changed = baseline ? !(await matches(baseline)) : hash !== options.previousHash;
    const stable = previous ? (previous === baseline ? !changed : await matches(previous)) : hash === options.lastPollHash;
    signal?.throwIfAborted();
    const ready = waitFor === 'now' || (waitFor === 'stable' ? stable : waitFor === 'change' ? changed : changed && stable);
    last = { frame, hash, changed, stable, samples: i + 1, timedOut: !ready };
    if (ready || i + 1 >= maxSamples || Date.now() + interval >= deadline) break;
    previous = current;
    await options.sleep(interval);
  }
  if (!last) throw new Error('No screen sample available');
  if (stats) stats.localSamples += last.samples - 1;
  return last;
}
