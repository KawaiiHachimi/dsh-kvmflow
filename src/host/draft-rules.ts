/** Pure rules shared by draft evidence analysis, orchestration and compilation.
 * Nothing here talks to a device or a model. */
import type { RecordingRecord, RecordingStepRecord } from './types.js';

const SENSITIVE_TEXT = /密码|密钥|验证码|令牌|口令|隐私|password|token|secret|passcode|\bpin\b|\botp\b/i;

/** Check any nested string evidence without echoing it back. */
export function containsSensitive(...values: unknown[]): boolean {
  return values.some(value => {
    if (typeof value === 'string') return SENSITIVE_TEXT.test(value);
    if (Array.isArray(value)) return containsSensitive(...value);
    return false;
  });
}

const INPUT_BINDING = /^\{\{\s*inputs\.([A-Za-z][A-Za-z0-9_-]*)\s*\}\}$/;

export function inputBindingKey(value: unknown): string | undefined {
  return typeof value === 'string' ? INPUT_BINDING.exec(value)?.[1] : undefined;
}

const RECORDED_VALUE_BINDING = /^\{\{inputs\.(value\d+)\}\}$/;

export function recordedValueKey(value: unknown): string | undefined {
  return typeof value === 'string' ? RECORDED_VALUE_BINDING.exec(value)?.[1] : undefined;
}

const SEARCH_FIELD = /搜索|查找|\bsearch\b/i;

export function isSearchField(value: unknown): boolean {
  return typeof value === 'string' && SEARCH_FIELD.test(value);
}

/** A literal is public only when the operator's goal and acceptance condition
 * both name it, the field is a search control, and no sensitive marker is
 * nearby. The model never supplies the default value. */
export function publicSearchLiteral(evidence: {
  text?: unknown;
  field?: unknown;
  goal?: unknown;
  expected?: unknown;
  context?: unknown;
}): string | undefined {
  const text = typeof evidence.text === 'string' ? evidence.text : '';
  const goal = typeof evidence.goal === 'string' ? evidence.goal : undefined;
  const expected = typeof evidence.expected === 'string' ? evidence.expected : undefined;
  if (goal === undefined || expected === undefined) return undefined;
  if (!/^(?=.*[A-Za-z])[A-Za-z0-9][A-Za-z0-9 ._-]{1,39}$/.test(text)) return undefined;
  if (!isSearchField(evidence.field)) return undefined;
  const lower = text.toLowerCase();
  if (!goal.toLowerCase().includes(lower) || !expected.toLowerCase().includes(lower)) return undefined;
  if (containsSensitive(evidence.field, goal, expected, evidence.context)) return undefined;
  return text;
}

/** The modifier of a recorded Select All chord, if this is exactly one. */
export function selectAllModifier(keys: unknown): 'ctrl' | 'meta' | undefined {
  if (!Array.isArray(keys) || keys.length !== 2 || keys[1] !== 'KeyA') return undefined;
  return keys[0] === 'ControlLeft' ? 'ctrl' : keys[0] === 'MetaLeft' ? 'meta' : undefined;
}

/** Two reviewed steps share one uninterrupted gesture only when nothing between
 * them (a takeover, a handback or another step) can have changed the screen. */
export function stepsContiguous(
  recording: RecordingRecord,
  previous: RecordingStepRecord | undefined,
  next: RecordingStepRecord | undefined,
): boolean {
  if (!previous || !next || previous.source !== next.source || previous.endSeq + 1 !== next.startSeq) return false;
  return !recording.ai?.log.some(entry => (entry.kind === 'takeover' || entry.kind === 'handback') &&
    entry.at >= previous.createdAt && entry.at <= next.createdAt);
}

/** Compare a recording's review selection, including the automatic projection
 * that is valid only while no general review exists. */
export function reviewSelectionMatches(
  recording: Pick<RecordingRecord, 'review'>,
  expected: { at?: number; ids?: readonly string[] } | undefined,
  automatic: boolean,
): boolean {
  if (automatic) return recording.review === undefined;
  const latest = recording.review;
  if (!expected) return latest === undefined;
  if (!latest || latest.at !== expected.at) return false;
  const ids = expected.ids ?? [];
  return latest.ids.length === ids.length && latest.ids.every((id, index) => id === ids[index]);
}
