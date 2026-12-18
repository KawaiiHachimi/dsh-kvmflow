/**
 * Schema v1 → v2 conversion.
 *
 * A v1 workflow is a list of steps, which is exactly a linear chain of action
 * nodes. The failure strategy becomes part of the chain rather than a property:
 * `retry` stays node-level, `continue` routes `error` forward, `abort` routes it
 * to a failing end node, and `pause` leaves `error` unconnected so the run stops
 * for a human as it did before.
 */
import { normalizeFlow } from './normalize.js';
import { preparationFor, type Preparation } from './preparation.js';
import type { FlowDocument, FlowNode } from './schema.js';

/** Anything shaped like a v1 step; kept structural so no v1-only type is needed. */
interface V1Step {
  id?: unknown;
  name?: unknown;
  description?: unknown;
  action?: unknown;
  precondition?: unknown;
  verify?: unknown;
  onFailure?: { strategy?: unknown; retries?: unknown; message?: unknown } | null;
}

interface V1Document {
  id?: unknown;
  name?: unknown;
  description?: unknown;
  deviceId?: unknown;
  sourceRecording?: unknown;
  createdAt?: unknown;
  bios?: unknown;
  variables?: unknown;
  steps: V1Step[];
}

/** Node ids must match `[A-Za-z][A-Za-z0-9_-]*`; v1 step ids were free text. */
function toNodeId(raw: unknown, index: number, taken: Set<string>): string {
  const base = typeof raw === 'string' ? raw.trim().replace(/[^A-Za-z0-9_-]/g, '-').replace(/^[^A-Za-z]+/, '') : '';
  let candidate = base !== '' ? base : `step${index + 1}`;
  if (!/^[A-Za-z]/.test(candidate)) candidate = `step${candidate}`;
  let unique = candidate;
  let suffix = 2;
  while (taken.has(unique)) {
    unique = `${candidate}-${suffix}`;
    suffix += 1;
  }
  taken.add(unique);
  return unique;
}

/**
 * Convert a v1 document into a v2 graph.
 * @param input - parsed v1 document.
 * @param options - id and clock.
 * @returns the graph document plus the issues normalization found.
 */
export function upgradeV1(
  input: V1Document,
  options: { fallbackId?: string; now?: number } = {},
): { document: FlowDocument; issues: ReturnType<typeof normalizeFlow>['issues']; upgradedFrom: 1 } {
  const taken = new Set<string>();
  const chains: Array<{ node: FlowNode; step: V1Step; strategy: string }> = [];
  input.steps.forEach((step, index) => {
    const id = toNodeId(step.id, index, taken);
    const action = step.action as { type?: unknown } | undefined;
    const type = typeof action?.type === 'string' ? action.type : 'sequence';
    const config: Record<string, unknown> = { ...(action as Record<string, unknown> | undefined) };
    delete config.type;
    const strategy = typeof step.onFailure?.strategy === 'string' ? step.onFailure.strategy : 'pause';
    const node: FlowNode = {
      id,
      type: type as FlowNode['type'],
      name: typeof step.name === 'string' && step.name !== '' ? step.name : `Step ${index + 1}`,
      config,
      next: {},
      retry: {
        times: strategy === 'retry' ? Math.max(1, Math.floor(typeof step.onFailure?.retries === 'number' ? step.onFailure.retries : 1)) : 0,
        delayMs: 0,
      },
      maxVisits: 100,
    };
    if (typeof step.description === 'string' && step.description !== '') node.description = step.description;
    if (step.precondition !== undefined && step.precondition !== null) node.precondition = step.precondition as FlowNode['precondition'];
    if (step.verify !== undefined && step.verify !== null) node.verify = step.verify as FlowNode['verify'];
    chains.push({ node, step, strategy });
  });

  const doneId = taken.has('done') ? 'flow-done' : 'done';
  taken.add(doneId);
  const failId = taken.has('fail') ? 'flow-fail' : 'fail';
  taken.add(failId);

  const nodes: Record<string, FlowNode> = {};
  for (const { node } of chains) nodes[node.id] = node;
  const needsFail = chains.some(entry => entry.strategy === 'abort');
  nodes[doneId] = { id: doneId, type: 'end', name: 'Done', config: { result: 'success' }, next: {}, retry: { times: 0, delayMs: 0 }, maxVisits: 100 };
  if (needsFail) {
    nodes[failId] = {
      id: failId,
      type: 'end',
      name: 'Failed',
      config: { result: 'failure', reason: 'a step failed and its onFailure strategy was abort' },
      next: {},
      retry: { times: 0, delayMs: 0 },
      maxVisits: 100,
    };
  }

  chains.forEach((entry, index) => {
    const nextStep = chains[index + 1];
    const forward = nextStep !== undefined ? nextStep.node.id : doneId;
    entry.node.next.next = forward;
    if (entry.strategy === 'continue') entry.node.next.error = forward;
    if (entry.strategy === 'abort') entry.node.next.error = failId;
  });

  const { document, issues } = normalizeFlow({
    version: 2,
    id: typeof input.id === 'string' ? input.id : '',
    name: input.name,
    description: input.description,
    deviceId: input.deviceId,
    sourceRecording: input.sourceRecording,
    createdAt: input.createdAt,
    start: chains[0]?.node.id ?? doneId,
    vars: input.variables,
    bios: input.bios,
    nodes,
  }, options);
  return { document, issues, upgradedFrom: 1 };
}

export type DraftNode = Omit<FlowNode, 'next' | 'retry' | 'maxVisits'> &
  Partial<Pick<FlowNode, 'retry' | 'maxVisits'>> & { guard?: Preparation; review?: string };

/**
 * Compile only the original actions and host-owned branches.
 * @param options - document identity and the ordered nodes.
 * @returns a normalized document.
 */
export function linearFlow(options: {
  prepare?: boolean;
  id: string;
  name: string;
  description?: string;
  deviceId?: string;
  sourceRecording?: string;
  inputs?: Record<string, unknown>;
  bios?: unknown;
  nodes: DraftNode[];
}): { document: FlowDocument; issues: ReturnType<typeof normalizeFlow>['issues'] } {
  const taken = new Set<string>(options.nodes.map(node => node.id));
  const allocate = (base: string) => {
    let id = base;
    while (taken.has(id)) id += '_';
    taken.add(id);
    return id;
  };
  const doneId = allocate('done');
  const nodes: Record<string, unknown> = {};
  const checks = options.nodes.map(node => {
    if (node.precondition || node.verify?.mode !== 'vision') return;
    const prep = node.guard ?? (options.prepare && !JSON.stringify(node.config).includes('{{')
      ? preparationFor({ ...node.config, type: node.type }, node.name, node.verify.prompt ?? '') : undefined);
    if (prep) return { ...prep, id: allocate('check_' + node.id), help: allocate('review_' + node.id) };
  });
  const reviews = options.nodes.map(n => n.review ? allocate('confirm_' + n.id) : undefined);
  const entry = (index: number) => reviews[index] ?? checks[index]?.id ?? options.nodes[index]?.id ?? doneId;
  options.nodes.forEach((node, index) => {
    const forward = entry(index + 1);
    const check = checks[index];
    if (reviews[index]) {
      nodes[reviews[index]!] = {
        type: 'human', name: '审阅步骤 / Review step',
        config: { operatorOnly: true, message: node.review + ' · ' + node.name,
          options: [{ name: 'keep', label: '确认执行原步骤 / Perform recorded step' }] },
        next: { keep: check?.id ?? node.id },
      };
    }
    if (check) {
      let ready = forward;
      if (check.alternative) {
        const noop = check.alternative === 'noop';
        const accepted = noop ? allocate('noop_' + node.id) : forward;
        if (noop) nodes[accepted] = { type:'end', name:'无需操作 / No action needed', config:{ result:'noop' }, next:{} };
        ready = allocate('alternative_' + node.id);
        nodes[ready] = {
          type:'human', name:'核对候选分支 / Review alternative',
          config:{ operatorOnly:true, message: check.ready + ' · ' + node.name, options:[
            { name:'accept', label:noop ? '确认无需操作 / Confirm no action needed' : '确认跳过此步 / Confirm skip' },
            { name:'recheck', label:'重新检查 / Recheck' },
          ] },
          next:{ accept:accepted, recheck:check.id },
        };
      }
      nodes[check.id] = {
        type: 'vision_classify', name: check.title,
        config: {
          prompt: 'Identify the exact active window, object and state. Require positive evidence. Unknown for ambiguity, unrelated overlays, disabled controls or incomplete input. Never infer ready from absence or loading. ' + (check.context ?? ''),
          labels: { ready: check.ready, needed: check.needed }, share: true,
        },
        next: { ready, needed: node.id, unknown: check.help }, maxVisits: 4,
      };
      nodes[check.help] = {
        type: 'human', name: '核对状态 / Check state',
        config: { operatorOnly: true, message: '无法确定当前状态，请核对后重新检查。 / Check the current state before retrying. ' + node.name,
          options: [{ name: 'recheck', label: '重新检查 / Recheck' }] },
        next: { recheck: check.id },
      };
    }
    const next = checks[index + 1];
    // An optional dialog may never appear. Permit its *positive* alternate
    // evidence to reach the classifier, where bypass still requires an operator.
    const verify = next?.alternative && node.verify?.mode === 'vision'
      ? { ...node.verify, prompt: 'Require either recorded state (' + node.verify.prompt +
          ') or the following explicit alternative (' + next.ready + '). Never infer absence from loading or a missing control.' }
      : node.verify;
    nodes[node.id] = {
      type: node.type,
      name: node.name,
      ...(node.description === undefined ? {} : { description: node.description }),
      config: node.config,
      next: { next: forward },
      ...(node.precondition === undefined ? {} : { precondition: node.precondition }),
      ...(verify === undefined ? {} : { verify }),
      ...(node.retry === undefined ? {} : { retry: node.retry }),
      ...(node.maxVisits === undefined ? {} : { maxVisits: node.maxVisits }),
    };
  });
  nodes[doneId] = { type: 'end', name: 'Done', config: { result: 'success' }, next: {} };
  return normalizeFlow({
    version: 2,
    id: options.id,
    name: options.name,
    description: options.description,
    deviceId: options.deviceId,
    sourceRecording: options.sourceRecording,
    inputs: options.inputs,
    bios: options.bios,
    start: entry(0),
    nodes,
  }, { fallbackId: options.id });
}
