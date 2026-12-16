/** Near matches may reduce polling, but must never select a branch or prove success. */
import { Worker } from 'node:worker_threads';
import { jpegSize, MAX_FRAME_PIXELS } from './image.js';
import { inspectionBand } from './point-geometry.js';

export interface VisualFrame {
  hash: string;
  data: Uint8Array;
}

const MAX_JPEG_BYTES = 10 * 1024 * 1024;
export const RECHECK_MS = 4000;
// Distances are on 8-bit channel means. These are conservative scheduling
// thresholds, not an OCR confidence score or an exact-match substitute.
const MAX_AVERAGE = 2;
const LARGE_CHANGE = 20;
const CLUSTER_CHANGE = 8;
const signatures = new WeakMap<Uint8Array, { hash: string; means: Uint8Array }>();
let decoder: Worker | undefined;
let idle: NodeJS.Timeout | undefined;
let busy = false;
let retryAt = 0;

export function disposeDecoder(): void {
  clearTimeout(idle);
  void decoder?.terminate();
  decoder = undefined;
}

function signature(frame: VisualFrame, width: number, height: number, signal?: AbortSignal): Promise<Uint8Array | null> {
  const cached = signatures.get(frame.data);
  if (cached?.hash === frame.hash) return Promise.resolve(cached.means);
  // Do not queue screen data behind a slow decode. Under contention use exact comparisons.
  if (busy || signal?.aborted || Date.now() < retryAt) return Promise.resolve(null);
  clearTimeout(idle);
  // A host that cannot start workers should not repeatedly attempt startup on every frame.
  try {
    decoder ??= new Worker(new URL('./jpeg-worker.js', import.meta.url), { execArgv: [] });
  } catch {
    retryAt = Date.now() + 30_000;
    return Promise.resolve(null);
  }
  const worker = decoder;
  busy = true;
  return new Promise(resolve => {
    const fail = () => finish(null);
    const unavailable = () => {
      retryAt = Date.now() + 30_000;
      fail();
    };
    const finish = (result: Uint8Array | null) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', fail);
      worker.off('message', finish).off('error', unavailable).off('exit', fail);
      busy = false;
      if (result) {
        signatures.set(frame.data, { hash: frame.hash, means: result });
        idle = setTimeout(disposeDecoder, 5000);
        idle.unref();
        worker.unref();
      } else {
        disposeDecoder();
      }
      resolve(result);
    };
    const timer = setTimeout(fail, 650);
    worker.ref();
    worker.once('message', finish).once('error', unavailable).once('exit', fail);
    signal?.addEventListener('abort', fail, { once: true });
    try {
      const bytes = Uint8Array.from(frame.data).buffer;
      worker.postMessage({ bytes, width, height }, [bytes]);
    } catch {
      fail();
    }
  });
}

/** Reject a large isolated change, a cluster of smaller changes or a global shift. */
function withinNoise(a: Uint8Array, b: Uint8Array, width: number): boolean {
  const cols = Math.ceil(width / 4);
  const tiles = new Uint8Array(Math.ceil(cols / 4));
  let total = 0;
  // Four rows of 4x4 means form one 16px high strip of tiles.
  for (let i = 0, row = 0; i < a.length; row++) {
    if (row % 4 === 0) tiles.fill(0);
    for (let x = 0; x < cols; x++, i += 3) {
      const delta = Math.max(Math.abs(a[i] - b[i]), Math.abs(a[i + 1] - b[i + 1]), Math.abs(a[i + 2] - b[i + 2]));
      if (delta >= LARGE_CHANGE || (delta >= CLUSTER_CHANGE && ++tiles[x >> 2] >= 4)) return false;
      total += delta;
    }
  }
  return total <= MAX_AVERAGE * (a.length / 3);
}

/** Only during grounded navigation: tolerate at most one thin caret and
 * one tiny corner indicator, never inside the full-width inspection band.
 * A changed button or wider cluster elsewhere invalidates the candidate.
 * These exceptions do not apply to caching, success checks or approvals. */
function distantIndicators(a: Uint8Array, b: Uint8Array, width: number, height: number, row: number): boolean {
  const cols = Math.ceil(width / 4);
  const band = inspectionBand(height, Math.round(row * (height - 1)));
  const caret = { left: width, top: height, right: 0, bottom: 0 };
  const corner = { ...caret };
  let total = 0;
  for (let i = 0; i < a.length; i += 3) {
    const d = Math.max(Math.abs(a[i]-b[i]), Math.abs(a[i+1]-b[i+1]), Math.abs(a[i+2]-b[i+2]));
    total += d;
    if (d < CLUSTER_CHANGE) continue;
    const x = (i/3 % cols) * 4, y = Math.floor(i/3 / cols) * 4;
    if (y + 4 > band.top && y < band.top + band.rows) return false;
    const edge = (y < height * .06 || y >= height * .94) && (x < width * .15 || x >= width * .85);
    const box = edge ? corner : caret;
    box.left = Math.min(box.left, x);
    box.top = Math.min(box.top, y);
    box.right = Math.max(box.right, x + 4);
    box.bottom = Math.max(box.bottom, y + 4);
    if (box.right - box.left > (edge ? 40 : 8) || box.bottom - box.top > (edge ? 24 : 48)) return false;
  }
  const cw = caret.right - caret.left;
  return (cw <= 0 || caret.bottom - caret.top >= 2 * cw) && total <= MAX_AVERAGE * (a.length / 3);
}

/** Return undefined when comparison is unavailable. The caller keeps the exact hash result. */
export async function visuallySimilar(a: VisualFrame, b: VisualFrame, signal?: AbortSignal, navigationRow?: number): Promise<boolean | undefined> {
  if (a.hash === b.hash) return true;
  try {
    for (const { data } of [a, b]) {
      if (data.length > MAX_JPEG_BYTES || data.at(-2) !== 0xff || data.at(-1) !== 0xd9) return;
    }
    const { width, height } = jpegSize(a.data);
    const other = jpegSize(b.data);
    if (width !== other.width || height !== other.height) return false;
    if (!width || !height || width * height > MAX_FRAME_PIXELS) return;
    const first = await signature(a, width, height, signal);
    if (!first || signal?.aborted) return;
    const second = await signature(b, width, height, signal);
    if (!second || signal?.aborted) return;
    return withinNoise(first, second, width) ||
      (navigationRow !== undefined && navigationRow > 0 && navigationRow < 1 &&
        distantIndicators(first, second, width, height, navigationRow));
  } catch {
    return undefined;
  }
}
