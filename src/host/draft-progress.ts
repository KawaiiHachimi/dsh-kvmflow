/** Offline evidence checks and recoverable progress for panel drafting.
 * This module never talks to a device and never calls a model. */
import type { DraftMode, DraftProgress } from './orchestration.js';
import { summarizeSteps } from './review.js';
import { sha256 } from './image.js';
import {
  containsSensitive, inputBindingKey, isSearchField, publicSearchLiteral, reviewSelectionMatches,
  selectAllModifier, stepsContiguous,
} from './draft-rules.js';
import { StoreError, type Store } from './store.js';
import type { RecordingRecord, RecordingStepRecord } from './types.js';

const DRAFT_COMPILER_VERSION = 'draft-v1';
export type DraftItem = NonNullable<DraftProgress['items']>[number];
const SUPPLEMENT_FIELDS = ['target', 'context', 'expect', 'area', 'until'] as const;
type DraftSupplementField = typeof SUPPLEMENT_FIELDS[number];
export type DraftSupplement = Partial<Pick<DraftItem, DraftSupplementField>>;

export const DRAFT_REASONS = [
  'BEFORE_REQUIRED', 'FIELD_REQUIRED', 'SCROLL_REQUIRED', 'NEEDS_REVIEW',
  'MISSING_RESULT', 'TARGET_REQUIRED', 'MODEL', 'PRIVATE_INPUT', 'CANCELLED',
] as const;

const DRAFT_PHASES = ['evidence', 'planning', 'validating', 'review', 'failed', 'ready'] as const;
export const ACTIVE_DRAFT_PHASES = ['evidence', 'planning', 'validating'] as const;
const ITEM_STATUSES = ['ready', 'pending', 'review', 'failed', 'running'] as const;

export interface DraftStepResult {
  name: string;
  stepId?: string;
  action?: Record<string, unknown>;
  verify?: Record<string, unknown>;
  input?: { key: string; spec: Record<string, unknown> };
}

export interface PersistedStepCache {
  fingerprint: string;
  result: DraftStepResult;
}

export interface PersistedDraftState {
  version: 1;
  /** Hash of evidence and narration, excluding volatile review timestamps. */
  sourceRevision?: string;
  revision: number;
  reviewAt: number;
  reviewIds: string[];
  automatic: boolean;
  updatedAt: number;
  startedAt: number;
  elapsedMs: number;
  requests: number;
  /** Content-only step keys; supplements are discarded when a step changes. */
  contentKeys: Record<string, string>;
  cache: Record<string, PersistedStepCache>;
  progress: DraftProgress;
}

export const NO_DRAFT = (): DraftProgress => ({ phase: 'review', automatic: false, reason: 'NO_DRAFT' });

function normalizeProgress(value: unknown, automatic = false): DraftProgress | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const raw = value as Partial<DraftProgress>;
  if (typeof raw.phase !== 'string' || !DRAFT_PHASES.includes(raw.phase as any) || !Array.isArray(raw.items)) return undefined;
  const items = raw.items.filter(item => item && typeof item.stepId === 'string' &&
    Number.isInteger(item.index) && item.index >= 1).map(item => ({
    ...item,
    status: ITEM_STATUSES.includes(item.status as any) ? item.status : 'pending',
  }));
  return {
    ...raw,
    automatic: raw.automatic ?? automatic,
    items,
  } as DraftProgress;
}

export function parsePersistedDraft(text: string | undefined): PersistedDraftState | undefined {
  if (text === undefined || text.trim() === '') return undefined;
  try {
    const raw = JSON.parse(text) as Partial<PersistedDraftState>;
    if (!raw || raw.version !== 1 || typeof raw.revision !== 'number' ||
        typeof raw.reviewAt !== 'number' || !Array.isArray(raw.reviewIds)) return undefined;
    const progress = normalizeProgress(raw.progress);
    if (!progress) return undefined;
    const cache: Record<string, PersistedStepCache> = {};
    if (raw.cache && typeof raw.cache === 'object' && !Array.isArray(raw.cache)) {
      for (const [id, entry] of Object.entries(raw.cache)) {
        if (entry && typeof entry.fingerprint === 'string' && entry.result && typeof entry.result.name === 'string')
          cache[id] = { fingerprint: entry.fingerprint, result: entry.result };
      }
    }
    const contentKeys: Record<string, string> = {};
    if (raw.contentKeys && typeof raw.contentKeys === 'object' && !Array.isArray(raw.contentKeys)) {
      for (const [id, key] of Object.entries(raw.contentKeys)) if (typeof key === 'string') contentKeys[id] = key;
    }
    return {
      version: 1,
      ...(typeof raw.sourceRevision === 'string' ? { sourceRevision: raw.sourceRevision } : {}),
      revision: Math.max(0, Math.floor(raw.revision)),
      reviewAt: raw.reviewAt,
      reviewIds: raw.reviewIds.filter((id): id is string => typeof id === 'string'),
      automatic: raw.automatic === true,
      updatedAt: typeof raw.updatedAt === 'number' ? raw.updatedAt : 0,
      startedAt: typeof raw.startedAt === 'number' ? raw.startedAt : 0,
      elapsedMs: typeof raw.elapsedMs === 'number' ? raw.elapsedMs : 0,
      requests: typeof raw.requests === 'number' ? raw.requests : 0,
      contentKeys,
      cache,
      progress,
    };
  } catch {
    return undefined;
  }
}

function hasBareText(action: Record<string, unknown> | undefined): boolean {
  if (!action) return false;
  if (action.type === 'text') return typeof action.text === 'string' && inputBindingKey(action.text) === undefined;
  if (action.type === 'task' && Array.isArray(action.actions))
    return action.actions.some(a => a && typeof a === 'object' && hasBareText(a as Record<string, unknown>));
  return false;
}

/** Never store a typed literal in progress. Deterministic text steps can be
 * rebuilt from the recording after a restart without a model call. */
export function isCacheableResult(result: DraftStepResult): boolean {
  return !hasBareText(result.action);
}

function plainSuggestion(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const text = value.trim();
  if (text === '' || text.length > 400 || /[\x00-\x1f]/.test(text) || text.includes('{{') || text.includes('}}')) return undefined;
  return text;
}

export function suggestionText(value: unknown): string | undefined {
  return plainSuggestion(value);
}

/** Validate one operator supplement. Sensitive values are rejected and never
 * echoed, persisted or placed in progress. */
function cleanSupplement(value: unknown, field: DraftSupplementField): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') throw new StoreError('INVALID_INPUT', `Invalid ${field}`);
  const text = value.trim();
  if (text === '') return undefined;
  const cleaned = plainSuggestion(text);
  if (cleaned === undefined)
    throw new StoreError('INVALID_INPUT', `${field} must be a short plain description without templates.`);
  if (containsSensitive(cleaned))
    throw new StoreError('PRIVATE_INPUT', '请移除敏感信息后再补充。 / Remove private information before supplementing.');
  return cleaned;
}

export function cleanSupplementPatch(patch: DraftSupplement): DraftSupplement {
  const out: DraftSupplement = {};
  for (const field of SUPPLEMENT_FIELDS) {
    const cleaned = cleanSupplement((patch as Record<string, unknown>)[field], field);
    if (cleaned !== undefined) out[field] = cleaned;
  }
  return out;
}

type RecordingEventRow = RecordingRecord['events'][number];
type RecordingEventIndex = Map<number, RecordingEventRow>;

function indexRecordingEvents(recording: RecordingRecord): RecordingEventIndex {
  return new Map(recording.events.map(entry => [entry.seq, entry]));
}

function eventRows(step: RecordingStepRecord, events: RecordingEventIndex): RecordingEventRow[] {
  const rows: RecordingEventRow[] = [];
  for (let seq = step.startSeq; seq <= step.endSeq; seq++) {
    const row = events.get(seq);
    if (row !== undefined) rows.push(row);
  }
  return rows;
}

function eventDigest(rows: RecordingEventRow[]) {
  return rows.map(entry => ({
    seq: entry.seq,
    source: entry.source,
    event: entry.event,
    clickTarget: entry.clickTarget,
    before: entry.before,
    after: entry.after,
  }));
}

function shotHash(store: Store, recordingId: string, path: string | undefined, cache: Map<string, string>): Promise<string> {
  if (!path) return Promise.resolve('');
  const found = cache.get(path);
  if (found !== undefined) return Promise.resolve(found);
  return store.readRecordingShot(recordingId, path)
    .then(data => 'sha256:' + sha256(data))
    .catch(() => 'missing:' + path)
    .then(value => { cache.set(path, value); return value; });
}

/** Stable, timestamp-free content of a step for cache invalidation and adjacency. */
async function stepContentKey(
  store: Store,
  recording: RecordingRecord,
  step: RecordingStepRecord,
  index: number,
  shots: Map<string, string> = new Map(),
  events: RecordingEventIndex = indexRecordingEvents(recording),
): Promise<string> {
  const rows = eventRows(step, events);
  const before = await shotHash(store, recording.id, step.before ?? rows[0]?.before, shots);
  const after = await shotHash(store, recording.id, step.after ?? step.observed?.shot, shots);
  const observed = await shotHash(store, recording.id, step.observed?.shot, shots);
  return sha256(Buffer.from(JSON.stringify({
    compiler: DRAFT_COMPILER_VERSION,
    recording: recording.id,
    index,
    step: {
      id: step.id,
      startSeq: step.startSeq,
      endSeq: step.endSeq,
      source: step.source,
      name: step.name,
      description: step.description,
      semantic: step.semantic,
      observed: step.observed,
      before: step.before,
      after: step.after,
    },
    events: eventDigest(rows),
    shots: { before, after, observed },
  })));
}

function neighborKey(
  step: RecordingStepRecord | undefined,
  item: ({ stepId: string } & DraftSupplement) | undefined,
  events: RecordingEventIndex,
): string {
  if (!step) return '';
  return sha256(Buffer.from(JSON.stringify({
    compiler: DRAFT_COMPILER_VERSION,
    step: [step.id, step.startSeq, step.endSeq, step.source, step.name, step.description, step.before, step.after, step.observed, step.semantic],
    events: eventDigest(eventRows(step, events)),
    supplement: item ? [item.target, item.context, item.expect, item.area, item.until] : [],
  })));
}

export async function stepFingerprint(options: {
  store: Store;
  recording: RecordingRecord;
  reviewed: RecordingStepRecord[];
  index: number;
  items: Array<{ stepId: string } & DraftSupplement>;
  model: unknown;
  mode: DraftMode;
  shots?: Map<string, string>;
  analysis: StepAnalysis;
  content: string;
  events?: RecordingEventIndex;
}): Promise<string> {
  const { recording, reviewed, index, items, model, mode, content, analysis } = options;
  const events = options.events ?? indexRecordingEvents(recording);
  const prev = reviewed[index - 1];
  const next = reviewed[index + 1];
  return sha256(Buffer.from(JSON.stringify({
    content,
    supplement: [items[index]?.target, items[index]?.context, items[index]?.expect, items[index]?.area, items[index]?.until],
    previous: analysis.fieldSource === 'predecessor' && analysis.kind === 'text'
      ? [neighborKey(reviewed[index - 2], items[index - 2], events), neighborKey(prev, items[index - 1], events)]
      : '',
    next: analysis.transition ? [neighborKey(next, items[index + 1], events), options.shots?.get(analysis.transition)] : '',
    binding: [analysis.fieldSource,analysis.sensitive,analysis.search,!!analysis.fixedText],
    model,
    mode,
    compiler: DRAFT_COMPILER_VERSION,
  })));
}

function contiguous(recording: RecordingRecord, a: RecordingStepRecord | undefined, b: RecordingStepRecord | undefined): boolean {
  return stepsContiguous(recording, a, b);
}

function adjacentAi(recording: RecordingRecord, reviewed: RecordingStepRecord[], index: number): boolean {
  const a = reviewed[index], b = reviewed[index + 1];
  return !!a && !!b && a.source === 'ai' && b.source === 'ai' && contiguous(recording, a, b);
}

export interface StepAnalysis {
  kind: 'proposal' | 'text' | 'scroll' | 'click' | 'complex';
  reason?: string;
  /** Status used when the item cannot be drafted automatically. */
  blockedStatus: 'pending' | 'review' | 'failed';
  proposal?: Record<string, unknown>;
  before?: string;
  after?: string;
  transition?: string;
  expect?: string;
  /** Target used for field binding/description, independent of whether the
   * action itself is edited (smart mode leaves it for arrange to merge). */
  field?: string;
  fieldContext?: string;
  fieldSource?: 'supplement' | 'predecessor';
  sensitive?: boolean;
  search?: boolean;
  fixedText?: string;
  direction?: number;
  down?: Record<string, unknown>;
  name?: string;
  button?: 'left' | 'right' | 'middle';
}

export function meaningfulText(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const text = value.trim();
  if (text === '' || text.includes('{{') || text.includes('}}')) return undefined;
  return text;
}

function wheelDirection(rows: ReturnType<typeof eventRows>): number | undefined {
  let vertical = 0, horizontal = 0;
  const signs = new Set<number>();
  for (const row of rows) {
    const event = row.event;
    if (event[0] !== 'mouse_abs' && event[0] !== 'mouse_rel') continue;
    const y = Number(event[4] ?? 0), x = Number(event[5] ?? 0);
    if (y !== 0) { vertical += y; signs.add(Math.sign(y)); }
    horizontal += x;
  }
  if (horizontal !== 0 || vertical === 0 || signs.size !== 1) return undefined;
  const sign = Math.sign(vertical);
  const magnitude = Math.min(12, Math.max(3, Math.min(20, Math.round(Math.abs(vertical)) || 3)));
  return sign * magnitude;
}

/** Drags never become one click; mixed gestures need operator review. */
function dragGesture(step: RecordingStepRecord, rows: ReturnType<typeof eventRows>, proposal: Record<string, unknown> | undefined): boolean {
  if (step.semantic?.action === 'drag') return true;
  if (proposal?.type === 'sequence' && Array.isArray(proposal.events)) {
    return (proposal.events as unknown[][]).some(event => Array.isArray(event) &&
      (event[0] === 'mouse_abs' || event[0] === 'mouse_rel') && Number(event[1]) > 0);
  }
  let pressed = false, downX = 0, downY = 0;
  for (const row of rows) {
    const event = row.event;
    if (event[0] === 'mouse_rel') {
      if (pressed || Number(event[1]) > 0) return true;
      continue;
    }
    if (event[0] !== 'mouse_abs') continue;
    if (event[4] || event[5]) continue;
    const state = Number(event[1]);
    if (state > 0) {
      if (pressed) return true;
      pressed = true;
      downX = Number(event[2]); downY = Number(event[3]);
    } else if (pressed) {
      if (Number(event[2]) !== downX || Number(event[3]) !== downY) return true;
      pressed = false;
    }
  }
  return false;
}

function pureScrollGesture(rows: ReturnType<typeof eventRows>): boolean {
  const pointer = rows.filter(row => row.event[0] !== 'delay');
  if (!pointer.some(row => Number(row.event[4]) !== 0 || Number(row.event[5]) !== 0)) return false;
  return pointer.every(row => {
    const event = row.event;
    return (event[0] === 'mouse_abs' || event[0] === 'mouse_rel') && Number(event[1]) === 0 &&
      Number(event[5] ?? 0) === 0;
  });
}

/** One pass over all reviewed steps, without any model or device access. */
export function analyzeSteps(
  recording: RecordingRecord,
  reviewed: RecordingStepRecord[],
  items: DraftItem[],
): StepAnalysis[] {
  const summarized = summarizeSteps(recording, reviewed);
  const events = indexRecordingEvents(recording);
  return reviewed.map((step, index) => {
    const item = items[index] ?? ({} as DraftItem);
    const summary = summarized[index];
    const activity = summary.activity;
    const proposal = summary.proposal as Record<string, unknown> | undefined;
    const rows = eventRows(step, events);
    const before = step.before ?? rows[0]?.before ?? (step.startSeq === 1 ? recording.startShot : undefined);
    const after = step.after ?? rows.at(-1)?.after;
    const next = reviewed[index + 1];
    const transition = !item.expect && !step.observed && activity.clicks && adjacentAi(recording, reviewed, index) &&
      proposalOf(summarized[index + 1])?.type === 'click'
      ? recording.events.find(entry => entry.seq === next.startSeq)?.before
      : undefined;
    const resultShot = after ?? step.observed?.shot;
    const expect = meaningfulText(item.expect) ?? meaningfulText(step.description);
    const supplementTarget = meaningfulText(item.target);
    const supplementContext = meaningfulText(item.context);
    const prev = reviewed[index - 1];
    const prevProposal = proposalOf(summarized[index - 1]);
    const previous = (() => {
      if (!contiguous(recording, prev, step)) return undefined;
      if (prevProposal?.type === 'click' && prevProposal.navigation === true) {
        const prevItem = items[index - 1];
        return {
          target: meaningfulText(prevItem?.target) ?? meaningfulText(prevProposal.target),
          context: meaningfulText(prevItem?.context) ?? meaningfulText(prevProposal.context),
        };
      }
      // A Select All shortcut between the focus click and the text belongs to
      // the same field action. Absorbing it into text.selectAll keeps one focus.
      if (prevProposal?.type === 'shortcut' && selectAllModifier(prevProposal.keys)
          && contiguous(recording, reviewed[index - 2], prev)) {
        const focus = summarized[index - 2]?.proposal as Record<string, unknown> | undefined;
        if (focus?.type === 'click' && focus.navigation === true) {
          const focusItem = items[index - 2];
          return {
            target: meaningfulText(focusItem?.target) ?? meaningfulText(focus.target),
            context: meaningfulText(focusItem?.context) ?? meaningfulText(focus.context),
          };
        }
      }
      return undefined;
    })();
    const field = supplementTarget ?? previous?.target;
    const fieldContext = supplementContext ?? (supplementTarget ? undefined : previous?.context);
    const fieldSource = supplementTarget ? 'supplement' : previous?.target ? 'predecessor' : undefined;

    const hasResultEvidence = !expect && (!!transition || !!resultShot);
    const hasWheel = activity.scrolls > 0 || rows.some(row => Number(row.event[4] ?? 0) !== 0 || Number(row.event[5] ?? 0) !== 0);
    const scrollOnly = pureScrollGesture(rows);
    if (hasWheel && !scrollOnly) {
      return {
        kind: 'complex', reason: 'NEEDS_REVIEW', blockedStatus: 'review',
        before, after, transition, expect, name: meaningfulText(step.name),
      };
    }
    if (scrollOnly) {
      const direction = wheelDirection(rows);
      const area = meaningfulText(item.area) ?? meaningfulText(step.semantic?.target);
      const until = meaningfulText(item.until);
      const reason = direction === undefined ? 'NEEDS_REVIEW'
        : !area || !until ? 'SCROLL_REQUIRED' : undefined;
      return {
        kind: 'scroll', reason, blockedStatus: reason === 'NEEDS_REVIEW' ? 'review' : 'pending',
        before, after, transition, expect, name: meaningfulText(step.name), direction,
      };
    }
    if (dragGesture(step, rows, proposal)) {
      return {
        kind: 'complex', reason: 'NEEDS_REVIEW', blockedStatus: 'review',
        before, after, transition, expect, name: meaningfulText(step.name),
      };
    }
    if (proposal) {
      if (proposal.type === 'scroll') {
        return {
          kind: 'complex', reason: 'NEEDS_REVIEW', blockedStatus: 'review',
          before, after, transition, expect, name: meaningfulText(step.name),
        };
      }
      const textActions = proposal.type === 'text' && !meaningfulText(proposal.target) ? [proposal]
        : proposal.type === 'task' && Array.isArray(proposal.actions)
          ? (proposal.actions as Array<Record<string, unknown>>).filter(action => action?.type === 'text' && !meaningfulText(action.target))
          : [];
      const unbound = textActions.length > 0 && !field;
      const reason = unbound ? 'FIELD_REQUIRED'
        : !expect && !hasResultEvidence ? 'MISSING_RESULT' : undefined;
      return {
        kind: 'proposal', proposal, reason,
        blockedStatus: 'pending',
        before, after, transition, expect, field, fieldContext, fieldSource, sensitive: false,
        name: meaningfulText(step.name),
      };
    }

    if (rows.length > 0 && rows.every(row => row.event[0] === 'text' || row.event[0] === 'delay') && activity.inputs) {
      const text = rows.map(row => row.event[0] === 'text' ? row.event[1] : '').join('');
      const search = isSearchField(field);
      const privateText = containsSensitive(field, step.name, step.description, recording.ai?.goal, recording.ai?.expected);
      const fixed = publicSearchLiteral({
        text, field, goal: recording.ai?.goal, expected: recording.ai?.expected,
        context: [step.name, step.description],
      });
      const reason = !field ? 'FIELD_REQUIRED'
        : !expect && !hasResultEvidence ? 'MISSING_RESULT' : undefined;
      return {
        kind: 'text', reason, blockedStatus: 'pending',
        before, after, transition, expect, field, fieldContext, fieldSource,
        sensitive: privateText, search, fixedText: fixed,
        name: meaningfulText(step.name),
      };
    }

    if (activity.clicks === 1 && !activity.scrolls && !activity.keys && !activity.inputs) {
      const down = rows.find(row => row.event[0] === 'mouse_abs' && row.event[1] > 0)?.event as unknown[] | undefined;
      if (!down) {
        return { kind: 'complex', reason: 'NEEDS_REVIEW', blockedStatus: 'review', before, after, transition, expect, name: meaningfulText(step.name) };
      }
      const button = down[1] === 2 ? 'right' : down[1] === 4 ? 'middle' : 'left';
      let reason: string | undefined;
      if (!before && !(supplementTarget && supplementContext)) {
        reason = supplementTarget || supplementContext ? 'TARGET_REQUIRED' : 'BEFORE_REQUIRED';
      } else if (!expect && !hasResultEvidence) reason = 'MISSING_RESULT';
      return {
        kind: 'click', reason, blockedStatus: 'pending', before, after, transition, expect,
        field, fieldContext, fieldSource, name: meaningfulText(step.name), button,
        down: { x: down[2], y: down[3], button },
      };
    }

    return { kind: 'complex', reason: 'NEEDS_REVIEW', blockedStatus: 'review', before, after, transition, expect, name: meaningfulText(step.name) };
  });
}

function proposalOf(summary: ReturnType<typeof summarizeSteps>[number] | undefined): Record<string, unknown> | undefined {
  const proposal = summary?.proposal as Record<string, unknown> | undefined;
  return proposal;
}

export function refreshDraftCounts(progress: DraftProgress, items: DraftItem[] = progress.items ?? []): void {
  progress.completed = items.filter(item => item.status === 'ready').length;
  progress.pending = items.filter(item => item.reason !== undefined).length;
}

/** Move an in-flight draft to the stable cancelled state. Running items become
 * pending so a restart never resumes or displays a phantom worker. */
export function markDraftCancelled(progress: DraftProgress, items: DraftItem[] = progress.items ?? []): DraftProgress {
  for (const item of items) if (item.status !== 'ready') {
    if (item.status === 'running') item.status = 'pending';
    if (!item.reason) item.reason = 'CANCELLED';
  }
  progress.items = items;
  progress.phase = 'review';
  progress.reason = 'CANCELLED';
  progress.total = items.length;
  progress.completed = items.filter(item => item.status === 'ready').length;
  progress.pending = items.filter(item => item.reason !== undefined || item.status !== 'ready').length;
  return progress;
}

export function recordingDraftSourceKey(recording: RecordingRecord): string {
  return sha256(Buffer.from(stableStringify({
    status: recording.status,
    reviewRequired: recording.reviewRequired ?? false,
    events: recording.events,
    steps: recording.steps,
    stepAnnotations: recording.stepAnnotations ?? {},
    ai: recording.ai ?? null,
  })));
}

function stableStringify(value: unknown): string {
  return JSON.stringify(value, (_key, current) => {
    if (current && typeof current === 'object' && !Array.isArray(current)) {
      const sorted: Record<string, unknown> = {};
      for (const key of Object.keys(current as Record<string, unknown>).sort()) {
        sorted[key] = (current as Record<string, unknown>)[key];
      }
      return sorted;
    }
    return current;
  });
}

/** Content identity of persisted progress, ignoring write timestamps, revisions
 * and elapsed counters so repeated saves with no state change are skipped. */
export function draftStateSignature(state: PersistedDraftState): string {
  return stableStringify({
    version: state.version,
    sourceRevision: state.sourceRevision,
    reviewAt: state.reviewAt,
    reviewIds: state.reviewIds,
    automatic: state.automatic,
    contentKeys: state.contentKeys,
    cache: state.cache,
    progress: { ...state.progress, elapsedMs: 0, requests: 0 },
  });
}

/** Offline preflight: mark blockers while leaving processable items pending. */
export function preflightProgress(
  recording: RecordingRecord,
  reviewed: RecordingStepRecord[],
  previous: DraftProgress | undefined,
  automatic = false,
): { progress: DraftProgress; items: DraftItem[]; analysis: StepAnalysis[] } {
  const oldItems = new Map((previous?.items ?? []).map(item => [item.stepId, item]));
  const items: DraftItem[] = reviewed.map((step, index) => {
    const old = oldItems.get(step.id);
    const item: DraftItem = {
      stepId: step.id,
      index: index + 1,
      status: 'pending',
      ...(old?.target === undefined ? {} : { target: old.target }),
      ...(old?.context === undefined ? {} : { context: old.context }),
      ...(old?.expect === undefined ? {} : { expect: old.expect }),
      ...(old?.area === undefined ? {} : { area: old.area }),
      ...(old?.until === undefined ? {} : { until: old.until }),
    };
    return item;
  });
  const analysis = analyzeSteps(recording, reviewed, items);
  for (const [index, item] of items.entries()) {
    const check = analysis[index];
    if (check.reason) {
      item.status = check.blockedStatus;
      item.reason = check.reason;
    } else {
      item.status = 'pending';
      delete item.reason;
    }
  }
  const progress: DraftProgress = {
    ...(previous ?? {}),
    phase: 'review',
    automatic,
    reason: 'PREFLIGHT',
    total: reviewed.length,
    items,
  };
  refreshDraftCounts(progress, items);
  for (const key of ['workflowId', 'steps', 'checks', 'parameters', 'branches', 'merged', 'reused'] as const)
    delete progress[key];
  return { progress, items, analysis };
}

export function firstItemReason(progress: DraftProgress): string {
  return (progress.items ?? []).find(item => item.reason)?.reason ?? 'NEEDS_REVIEW';
}

export async function prepareItems(
  store: Store,
  rec: RecordingRecord,
  reviewed: RecordingStepRecord[],
  persisted: PersistedDraftState | undefined,
  patch?: { stepId: string; fields: DraftSupplement },
) {
  const shots = new Map<string, string>();
  const events = indexRecordingEvents(rec);
  const contentKeys: Record<string, string> = {};
  const cache: Record<string, PersistedStepCache> = {};
  const oldItems = new Map((persisted?.progress.items ?? []).map(item => [item.stepId, item]));
  const items: DraftItem[] = [];
  for (const [index, step] of reviewed.entries()) {
    const content = await stepContentKey(store, rec, step, index, shots, events);
    contentKeys[step.id] = content;
    const old = oldItems.get(step.id);
    const same = persisted?.contentKeys[step.id] === content;
    items.push({
      stepId: step.id,
      index: index + 1,
      status: 'pending',
      ...(same && old?.target !== undefined ? { target: old.target } : {}),
      ...(same && old?.context !== undefined ? { context: old.context } : {}),
      ...(same && old?.expect !== undefined ? { expect: old.expect } : {}),
      ...(same && old?.area !== undefined ? { area: old.area } : {}),
      ...(same && old?.until !== undefined ? { until: old.until } : {}),
    });
    if (same && persisted?.cache[step.id]) cache[step.id] = persisted.cache[step.id];
  }
  if (patch) {
    const item = items.find(entry => entry.stepId === patch.stepId);
    if (!item) throw new StoreError('STEP_NOT_FOUND', `step ${JSON.stringify(patch.stepId)} not found in the reviewed range`);
    Object.assign(item, patch.fields);
  }
  return { items, contentKeys, cache, shots, events };
}

export async function assertReviewCurrent(
  store: Store, id: string, rec: RecordingRecord, sourceUpdatedAt: number, automatic: boolean,
): Promise<void> {
  const latest = await store.getRecording(id);
  if (latest.status !== 'stopped' || latest.updatedAt !== sourceUpdatedAt)
    throw new StoreError('STALE_REVIEW', '审阅已改变，请重新生成 / Review changed.');
  if (automatic) {
    if (!reviewSelectionMatches(latest, undefined, true)) throw new StoreError('STALE_REVIEW', '审阅已改变，请重新生成 / Review changed.');
  } else if (!rec.review || !reviewSelectionMatches(latest, rec.review, false)) {
    throw new StoreError('STALE_REVIEW', '审阅已改变，请重新生成 / Review changed.');
  }
}
