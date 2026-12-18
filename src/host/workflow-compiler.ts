/** Shared Host compile, validate and save service for generated workflows.
 * The agent tool and panel drafts both go through this path. */
import { StoreError, type Store } from './store.js';
import { FlowInvalidError, type FlowService } from './flow/service.js';
import { analyzeFlow, hasErrors, type FlowIssue } from './flow/graph.js';
import { linearFlow, type DraftNode } from './flow/convert.js';
import { flowToYaml } from './flow/normalize.js';
import { forAuthoring, keySteps, summarizeSteps } from './review.js';
import { arrange, type DraftJob } from './orchestration.js';
import { hasPointerPress } from './flow/target.js';
import type { FlowDocument } from './flow/schema.js';
import type { SmartRecorder } from './smart.js';
import type { LinkrEvent } from './linkr.js';
import type { RecordingRecord, VerifySpec } from './types.js';

export interface WorkflowCompilerDeps {
  ctx: any;
  store: Store;
  flows: FlowService;
  smart?: Pick<SmartRecorder, 'linkDraft'>;
  /** Replace only for tests; production compiles with Host-owned orchestration. */
  arrange?: typeof arrange;
}

export interface GenerateWorkflowOptions {
  job?: DraftJob;
}

export interface GeneratedWorkflow {
  id: string;
  nodeCount: number;
  checks: number;
  parameters: number;
  issues: FlowIssue[];
  yaml: string;
}

function isRecord(value: unknown): value is Record<string, any> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function requireString(value: unknown, name: string): string {
  if (typeof value !== 'string' || value.trim() === '') throw new Error(`${name} is required`);
  return value.trim();
}

function optionalString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined;
}

function asVerifySpec(value: unknown, fallback: VerifySpec = { mode: 'change' }): VerifySpec {
  if (!isRecord(value)) return { ...fallback };
  const mode = typeof value.mode === 'string' ? value.mode : fallback.mode;
  if (!['change', 'image', 'vision', 'none'].includes(mode as string)) {
    throw new Error(`unsupported verify mode ${JSON.stringify(mode)}`);
  }
  return {
    mode: mode as VerifySpec['mode'],
    ...(typeof value.prompt === 'string' ? { prompt: value.prompt } : {}),
    ...(typeof value.image === 'string' ? { image: value.image } : {}),
    ...(typeof value.settleMs === 'number' ? { settleMs: value.settleMs } : {}),
    ...(typeof value.timeoutSec === 'number' ? { timeoutSec: value.timeoutSec } : {}),
    ...(typeof value.pollMs === 'number' ? { pollMs: value.pollMs } : {}),
    ...(typeof value.changed === 'boolean' ? { changed: value.changed } : {}),
    ...(typeof value.maxByteDelta === 'number' ? { maxByteDelta: value.maxByteDelta } : {}),
  };
}

function hasRecordedText(events: unknown): boolean {
  return Array.isArray(events) && events.some(event => Array.isArray(event) && event[0] === 'text');
}

function actionFromRecorded(recording: RecordingRecord, stepInput: Record<string, unknown>): { action: any; firstSeq?: number; lastSeq?: number } {
  if (isRecord(stepInput.action)) {
    const action = stepInput.action;
    if (action.type === 'click' && !optionalString(action.target)) {
      throw new Error('Recorded clicks require an explicit click action with target and optional context. Do not replay fixed pointer presses.');
    }
    if (action.type === 'sequence' && hasPointerPress(action.events)) {
      throw new Error('Recorded clicks require an explicit click action with target and optional context. Do not replay fixed pointer presses.');
    }
    if (action.type === 'sequence' && hasRecordedText(action.events)) {
      throw new Error('Raw recorded text cannot be copied into a workflow. Bind it to a workflow input.');
    }
    return { action };
  }
  const explicit = stepInput.events;
  const range = stepInput.eventRange;
  const seqs: number[] = [];
  if (Array.isArray(explicit)) {
    for (const value of explicit) {
      if (typeof value !== 'number' || !Number.isInteger(value)) throw new Error('events must be integer sequence numbers');
      seqs.push(value);
    }
  } else if (Array.isArray(range) && range.length === 2 && typeof range[0] === 'number' && typeof range[1] === 'number') {
    if (!range.every(Number.isSafeInteger) || range[0] < 1 || range[1] - range[0] >= recording.events.length) throw new Error('Invalid event range or excluded events');
    for (let seq = range[0]; seq <= range[1]; seq++) seqs.push(seq);
  }
  if (seqs.length === 0) throw new Error('each generated step needs event sequence numbers or an explicit action');
  const intents = [];
  const events: LinkrEvent[] = [];
  for (const seq of seqs) {
    const found = recording.events.find(event => event.seq === seq);
    if (found === undefined) throw new Error(`recording has no event ${seq}`);
    events.push(found.event);
    if (found.clickTarget) intents.push(found.clickTarget);
  }
  if (hasPointerPress(events)) {
    const target = optionalString(stepInput.target) ?? (intents.length === 1 ? intents[0].target : undefined);
    const context = optionalString(stepInput.context) ?? (intents.length === 1 ? intents[0].context : undefined);
    const presses = events.filter((event): event is Extract<LinkrEvent, ['mouse_abs', ...unknown[]]> => event[0] === 'mouse_abs' && event[1] > 0);
    const first = presses[0];
    const buttons = events.filter(e => e[0] === 'mouse_abs').map(e => e[1]);
    if (buttons[0] === 0) buttons.shift(); // optional hover
    const simple = first && [1, 2, 4].includes(first[1]) && intents.length <= 1 &&
      seqs.every((seq, i) => i === 0 || seq === seqs[i - 1] + 1) &&
      (presses.length === 1 || (presses.length === 2 && (intents.length === 1 || stepInput.count === 2))) &&
      buttons.length === presses.length * 2 && buttons.every((mask, i) => mask === (i % 2 ? 0 : first[1])) &&
      events.every(e => e[0] === 'delay' || (e[0] === 'mouse_abs' && !e[4] && !e[5] &&
        e[2] === first[2] && e[3] === first[3] && (!e[1] || e[1] === first[1])));
    if (!simple || !target) throw new Error('Split this range into explicit actions. For each click supply target, context (window/row) and a visual verify. Do not copy recorded coordinates.');
    const button = first[1] === 1 ? 'left' : first[1] === 2 ? 'right' : 'middle';
    return { action: { type: 'click', target, context, button, count: presses.length }, firstSeq: seqs[0], lastSeq: seqs.at(-1) };
  }
  if (hasRecordedText(events)) {
    throw new Error('Raw recorded text cannot be copied into a workflow. Supply an explicit text action bound to a workflow input.');
  }
  return { action: { type: 'sequence', events }, firstSeq: Math.min(...seqs), lastSeq: Math.max(...seqs) };
}

/** Pre-action shots of the same recording. An image postcondition must never
 * point at one of these, even when no post-action shot exists. */
function beforeReferences(recording: RecordingRecord, firstSeq?: number, lastSeq?: number): Set<string> {
  const before = new Set<string>();
  if (recording.startShot) before.add(recording.startShot);
  const ranged = firstSeq !== undefined && lastSeq !== undefined;
  for (const entry of recording.events) {
    if (!entry.before) continue;
    if (!ranged || (entry.seq >= firstSeq && entry.seq <= lastSeq)) before.add(entry.before);
  }
  for (const step of recording.steps) {
    if (!step.before) continue;
    if (!ranged || (step.endSeq >= firstSeq && step.startSeq <= lastSeq)) before.add(step.before);
  }
  return before;
}

/** Only an after/observed frame captured at the final event of this step can
 * satisfy an image postcondition. Earlier frames are not result evidence. */
function resultReferences(recording: RecordingRecord, firstSeq?: number, lastSeq?: number): string[] {
  if (lastSeq === undefined) return [];
  const step = recording.steps.find(entry => entry.endSeq === lastSeq &&
    (firstSeq === undefined || (firstSeq >= entry.startSeq && firstSeq <= entry.endSeq)));
  const event = recording.events.find(entry => entry.seq === lastSeq);
  const before = beforeReferences(recording, firstSeq, lastSeq);
  const result: string[] = [];
  for (const candidate of [step?.observed?.shot, event?.after, step?.after]) {
    if (candidate && !before.has(candidate) && candidate !== step?.before && candidate !== event?.before && !result.includes(candidate)) {
      result.push(candidate);
    }
  }
  return result;
}

function findResultReference(recording: RecordingRecord, firstSeq?: number, lastSeq?: number): string | undefined {
  return resultReferences(recording, firstSeq, lastSeq)[0];
}

function recordingShotPaths(recording: RecordingRecord): Set<string> {
  const paths = new Set<string>();
  const add = (value: unknown): void => { if (typeof value === 'string' && value !== '') paths.add(value); };
  add(recording.startShot);
  add(recording.ai?.verification?.shot);
  for (const event of recording.events) { add(event.before); add(event.after); }
  for (const step of recording.steps) { add(step.before); add(step.after); add(step.observed?.shot); }
  return paths;
}

function prepareInputs(raw: unknown): Record<string, any> {
  const inputs: Record<string, any> = {};
  if (raw === undefined || raw === null) return inputs;
  if (!isRecord(raw)) throw new Error('Invalid input declaration.');
  for (const [key, spec] of Object.entries(raw)) {
    if (!/^[A-Za-z][A-Za-z0-9_-]*$/.test(key)) throw new Error('Invalid input name.');
    if (!isRecord(spec) || !['string', 'boolean', 'number', 'secret'].includes(String(spec.type))) throw new Error('Invalid input declaration.');
    if (spec.type === 'secret' && spec.default !== undefined) throw new Error('Never include secret defaults.');
    inputs[key] = { ...spec };
  }
  return inputs;
}

function stepSignature(steps: RecordingRecord['steps']): string {
  return steps.map(step => [step.id, step.startSeq, step.endSeq, step.source ?? ''].join(':')).join('|');
}

function eventSignature(events: RecordingRecord['events']): string {
  return events.map(event => event.seq).join(',');
}

/** What the source projection should look like in the latest raw recording. */
function projectedSelection(recording: RecordingRecord, automatic: boolean): { steps: RecordingRecord['steps']; events: RecordingRecord['events'] } | undefined {
  if (automatic) {
    if (recording.review !== undefined) return undefined;
    return { steps: keySteps(recording), events: recording.events };
  }
  if (recording.review !== undefined) {
    try {
      const projection = forAuthoring(recording);
      return { steps: projection.steps, events: projection.events };
    } catch {
      return undefined;
    }
  }
  return { steps: recording.steps, events: recording.events };
}

/** Compare the recording version and selected review range against the snapshot
 * this draft was compiled from. */
function reviewStillMatches(source: RecordingRecord, latest: RecordingRecord, automatic: boolean): boolean {
  if (latest.status !== source.status || latest.updatedAt !== source.updatedAt) return false;
  if (automatic) {
    if (latest.review !== undefined) return false;
  } else if (latest.review?.at !== source.review?.at ||
      JSON.stringify(latest.review?.ids ?? []) !== JSON.stringify(source.review?.ids ?? [])) {
    return false;
  }
  const selection = projectedSelection(latest, automatic);
  if (selection === undefined) return false;
  return stepSignature(selection.steps) === stepSignature(source.steps) &&
    eventSignature(selection.events) === eventSignature(source.events);
}

/**
 * Validation shared by every generated draft. It runs after arrangement, so
 * smart click+text merges and public-search input bindings are already the
 * final actions. In addition to graph analysis it rejects raw text, unbound
 * text fields, literal pointer replay and raw recorded text.
 */
export function validateGeneratedDocument(document: FlowDocument): FlowIssue[] {
  return validateGeneratedDocumentWith(document, {});
}

interface ValidateGeneratedOptions {
  /** Host-only compatibility: a non-smart draft may reuse a non-sensitive
   * public search term that both the goal and acceptance text name. */
  publicLiteral?: (nodeId: string, action: Record<string, unknown>, path: string) => boolean;
}

function validateGeneratedActions(
  nodes: Array<{ id: string; name?: string; type: string; config: Record<string, any> }>,
  inputs: Record<string, unknown>,
  options: ValidateGeneratedOptions,
): FlowIssue[] {
  const issues: FlowIssue[] = [];
  const add = (nodeId: string, path: string, code: string, message: string): void => {
    issues.push({ severity: 'error', nodeId, path, code, message });
  };
  const checkText = (nodeId: string, action: Record<string, unknown>, path: string, name: string): void => {
    const target = typeof action.target === 'string' ? action.target.trim() : '';
    if (target === '') {
      add(nodeId, `${path}.target`, 'unbound-text', `${nodeId}: Text needs a named target field before replay. / 文本需要绑定目标输入框。`);
    }
    const match = typeof action.text === 'string'
      ? /^\{\{\s*inputs\.([A-Za-z][A-Za-z0-9_-]*)\s*\}\}$/.exec(action.text)
      : null;
    if (!match) {
      if (options.publicLiteral?.(nodeId, { ...action, name }, path) === true) return;
      add(nodeId, `${path}.text`, 'raw-text', `${nodeId}: Literal text must be bound to a workflow input; recorded text cannot be copied. / 文本必须绑定为工作流输入。`);
      return;
    }
    if (!Object.hasOwn(inputs, match[1])) {
      add(nodeId, `${path}.text`, 'missing-input', `${nodeId}: Text references undeclared input ${JSON.stringify(match[1])}.`);
    }
  };
  const checkSequence = (nodeId: string, action: Record<string, unknown>, path: string): void => {
    if (hasPointerPress(action.events)) {
      add(nodeId, `${path}.events`, 'raw-pointer', `${nodeId}: Fixed recorded pointer events cannot be replayed. Use a named click target.`);
    }
    if (hasRecordedText(action.events)) {
      add(nodeId, `${path}.events`, 'raw-text', `${nodeId}: Recorded text cannot be copied into a workflow. Bind it to a workflow input.`);
    }
  };
  for (const node of nodes) {
    if (node.type === 'sequence') checkSequence(node.id, node.config, `nodes.${node.id}.config`);
    if (node.type === 'text') checkText(node.id, node.config, `nodes.${node.id}.config`, node.name ?? '');
    if (node.type === 'task' && Array.isArray(node.config.actions)) {
      node.config.actions.forEach((action, index) => {
        if (!isRecord(action)) return;
        const path = `nodes.${node.id}.config.actions[${index}]`;
        if (action.type === 'sequence') checkSequence(node.id, action, path);
        if (action.type === 'text') checkText(node.id, action, path, node.name ?? '');
      });
    }
  }
  return issues;
}

function validateGeneratedDocumentWith(document: FlowDocument, options: ValidateGeneratedOptions): FlowIssue[] {
  return [
    ...analyzeFlow(document),
    ...validateGeneratedActions(Object.values(document.nodes), document.inputs, options),
  ];
}

function publicLiteralAllowed(job: DraftJob | undefined, nodeId: string, action: Record<string, unknown>, path: string): boolean {
  if ((job?.mode !== 'standard' && job?.mode !== 'sequence') || path !== `nodes.${nodeId}.config`) return false;
  const text = typeof action.text === 'string' ? action.text : '';
  const target = typeof action.target === 'string' ? action.target.trim() : '';
  if (text === '' || target === '' || !/搜索|查找|\bsearch\b/i.test(target)) return false;
  if (!/^(?=.*[A-Za-z])[A-Za-z0-9][A-Za-z0-9 ._-]{1,39}$/.test(text)) return false;
  const ai = job.source?.ai;
  if (!ai) return false;
  const sensitive = /密码|密钥|验证码|令牌|口令|隐私|password|token|secret|passcode|\bpin\b|\botp\b/i;
  if (sensitive.test([target, action.name, ai.goal, ai.expected].filter(Boolean).join(' '))) return false;
  return [ai.goal, ai.expected].every(value => typeof value === 'string' && value.toLowerCase().includes(text.toLowerCase()));
}

/**
 * Compile reviewed steps into a v2 draft, arrange if requested, validate the
 * final graph, and save only while the reviewed recording is still current.
 */
export async function generateWorkflow(
  deps: WorkflowCompilerDeps,
  args: Record<string, any>,
  options: GenerateWorkflowOptions = {},
): Promise<GeneratedWorkflow> {
  const { ctx, store, flows, smart } = deps;
  const arrangeDraft = deps.arrange ?? arrange;
  const job = options.job;
  const sourceRecording = job?.source ?? forAuthoring(await store.getRecording(requireString(args?.recordingId, 'recordingId')));
  // Never let a concurrent save mutate the snapshot used for the conflict check.
  const recording: RecordingRecord = structuredClone(sourceRecording);
  const automatic = job?.progress?.automatic === true;
  const stepsInput = args?.steps;
  if (!Array.isArray(stepsInput) || stepsInput.length === 0) throw new Error('steps must be a non-empty array');

  const now = Date.now();
  const workflowId = `wf-${now.toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  const taken = new Set<string>();
  const proposals = new Map(summarizeSteps(recording).map(step => [step.id, step]));
  const inputs = prepareInputs(args?.inputs);
  const nodes: DraftNode[] = [];

  const assertFresh = async (): Promise<void> => {
    const latest = await store.getRecording(recording.id);
    job?.signal?.throwIfAborted();
    if (!reviewStillMatches(recording, latest, automatic)) {
      throw new StoreError('STALE_REVIEW', '审阅已改变，请重新生成 / Review changed.');
    }
  };

  let view: Awaited<ReturnType<FlowService['save']>>;
  try {
    for (let index = 0; index < stepsInput.length; index += 1) {
      const input = stepsInput[index];
      if (!isRecord(input)) throw new Error(`steps[${index}] must be an object`);
      const step = typeof input.stepId === 'string' ? proposals.get(input.stepId) : undefined;
      if (input.stepId !== undefined && !step?.proposal) throw new Error('No safe proposal for this step. Inspect the reviewed range and provide an explicit action.');
      if (step && (input.action || input.events || input.eventRange)) throw new Error('Use either a reviewed stepId or an explicit action/range.');
      const resolved: { action: any; firstSeq?: number; lastSeq?: number } = step
        ? { action: step.proposal, firstSeq: step.startSeq, lastSeq: step.endSeq }
        : actionFromRecorded(recording, input);
      if (step) {
        const list = resolved.action.type === 'task' ? resolved.action.actions : [resolved.action];
        for (const item of list) if (item.type === 'text') {
          const key = /^\{\{inputs\.(value\d+)\}\}$/.exec(item.text)?.[1];
          if (key) inputs[key] = { type: 'string', description: item.target, ...(inputs[key] as object), required: true };
        }
      }
      let verify = asVerifySpec(input.verify, { mode: 'change', settleMs: 800, timeoutSec: 12 });
      if (resolved.action.type === 'scroll' && resolved.action.until && !input.verify) verify = { mode: 'none' };
      if ((resolved.action.type === 'task' || resolved.action.type === 'click' || (resolved.action.type === 'text' && resolved.action.target)) && verify.mode !== 'vision' && verify.mode !== 'image') {
        throw new Error(`steps[${index}] needs a visual postcondition (verify.mode vision or image) for its click.`);
      }
      if (verify.mode === 'image') {
        const before = beforeReferences(recording, resolved.firstSeq, resolved.lastSeq);
        if (typeof verify.image === 'string' && verify.image.trim() !== '') {
          const explicit = verify.image.trim();
          if (before.has(explicit)) throw new Error(`steps[${index}] image verification cannot use a pre-action frame.`);
          if (recordingShotPaths(recording).has(explicit)) {
            const references = resultReferences(recording, resolved.firstSeq, resolved.lastSeq);
            if (!references.includes(explicit)) {
              throw new Error(`steps[${index}] image verification must use this step's result frame, not another recorded frame.`);
            }
            try {
              const data = await store.readRecordingShot(recording.id, explicit);
              const relative = await store.saveWorkflowAsset(workflowId, `step-${index + 1}.jpg`, data);
              verify = { ...verify, image: relative };
            } catch {
              throw new Error(`steps[${index}] result frame is unavailable for image verification.`);
            }
          }
        } else {
          const reference = findResultReference(recording, resolved.firstSeq, resolved.lastSeq);
          if (reference === undefined || before.has(reference)) {
            throw new Error(`steps[${index}] needs a fresh result frame for image verification; pre-action frames are not accepted.`);
          }
          try {
            const data = await store.readRecordingShot(recording.id, reference);
            const relative = await store.saveWorkflowAsset(workflowId, `step-${index + 1}.jpg`, data);
            verify = { ...verify, image: relative };
          } catch {
            throw new Error(`steps[${index}] result frame is unavailable for image verification.`);
          }
        }
      }
      const { type, ...config } = resolved.action as Record<string, unknown>;
      let id = typeof input.id === 'string' && /^[A-Za-z][A-Za-z0-9_-]*$/.test(input.id) ? input.id : `step${index + 1}`;
      while (taken.has(id)) id = `${id}-x`;
      taken.add(id);
      const strategy = isRecord(input.onFailure) ? input.onFailure.strategy : undefined;
      nodes.push({
        id,
        type,
        name: typeof input.name === 'string' && input.name !== '' ? input.name : step?.name || `Step ${index + 1}`,
        ...(typeof input.description === 'string' && input.description !== '' ? { description: input.description } : {}),
        config,
        ...(input.precondition === undefined ? {} : { precondition: asVerifySpec(input.precondition, { mode: 'none' }) }),
        verify,
        ...(strategy === 'retry' ? { retry: { times: Math.max(1, Number((input.onFailure as any).retries ?? 1)), delayMs: 0 } } : {}),
      } as DraftNode);
    }
    const arranged = job?.mode === 'smart' ? await arrangeDraft(ctx, job, nodes, inputs) : nodes;
    const publicLiteral = (nodeId: string, action: Record<string, unknown>, path: string): boolean =>
      publicLiteralAllowed(job, nodeId, action, path);
    // Validate binding before normalization: task text actions without a
    // target must surface as FIELD_REQUIRED, not a generic graph error.
    const actionProblems = validateGeneratedActions(arranged, inputs, { publicLiteral });
    const fieldProblems = actionProblems.filter(issue => issue.code === 'unbound-text' ||
      issue.code === 'missing-input' || (issue.code === 'raw-text' && /\.(?:text|target)$/.test(issue.path)));
    if (fieldProblems.length > 0) {
      throw new StoreError('FIELD_REQUIRED', fieldProblems.map(issue => issue.message).join('; '));
    }
    if (hasErrors(actionProblems)) throw new FlowInvalidError(actionProblems);
    const { document, issues } = linearFlow({
      prepare: job?.mode === 'standard',
      id: workflowId,
      name: requireString(args?.name, 'name'),
      ...(optionalString(args?.description) === undefined ? {} : { description: optionalString(args?.description) }),
      ...(optionalString(args?.deviceId) === undefined ? {} : { deviceId: optionalString(args?.deviceId) }),
      sourceRecording: recording.id,
      inputs,
      ...(isRecord(args?.bios) ? { bios: args.bios } : {}),
      nodes: arranged,
    });
    if (issues.length > 0) throw new Error(issues.map(issue => `${issue.path}: ${issue.message}`).join('; '));
    document.limits.smartWait = true;
    // Arrange first, then validate the final nodes: smart merges and public
    // search bindings can turn a safe literal into an input placeholder.
    const validation = validateGeneratedDocumentWith(document, { publicLiteral });
    const fieldIssues = validation.filter(issue => issue.severity === 'error' && (
      issue.code === 'unbound-text' || issue.code === 'missing-input' ||
      (issue.code === 'raw-text' && /\.(?:text|target)$/.test(issue.path))
    ));
    if (fieldIssues.length > 0) {
      throw new StoreError('FIELD_REQUIRED', fieldIssues.map(issue => issue.message).join('; '));
    }
    if (hasErrors(validation)) throw new FlowInvalidError(validation);
    await assertFresh();
    view = await flows.save({ id: workflowId, document: flowToYaml(document), strict: true });
    // A review saved while flows.save was running must not become this draft.
    await assertFresh();
  } catch (error) {
    // This generated id is new; remove any assets/workflow written for it so
    // a failed validation or stale review leaves no partial draft behind.
    await store.deleteWorkflow(workflowId).catch(() => undefined);
    throw error;
  }
  if (recording.ai && recording.review && smart !== undefined) {
    await smart.linkDraft(recording.id, view.document.id);
  }
  const checks = Object.values(view.document.nodes).filter(node => node.type === 'vision_classify').length;
  return {
    id: view.document.id,
    nodeCount: Object.keys(view.document.nodes).length,
    checks,
    parameters: Object.keys(view.document.inputs).length,
    issues: view.issues,
    yaml: view.yaml,
  };
}
