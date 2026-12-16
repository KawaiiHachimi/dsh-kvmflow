import { createHash, randomUUID } from 'node:crypto';
import type { ObservationStats } from './observation.js';
import type { ModelChoice } from './model.js';
import type { ViewAdjustment } from './flow/repair-path.js';
import { askModel, ToolReplyError, VisionServiceBlocked } from './model.js';
import { compileRepair, failureOf, RepairIssue, repairRequest, sourceDigest, type RepairChange } from './flow/repair.js';
import { fingerprint, isFixed, snapshotGraph } from './flow/route.js';
import { FlowService } from './flow/service.js';
import type { FlowDocument } from './flow/schema.js';
import { StoreError, type Store } from './store.js';

// Bind an approved preview to its compiled contents, not to the mutable
// copy currently on disk. Timestamps and canvas placement are immaterial.
export function repairDigest(document: FlowDocument, assets: Record<string, string>) {
  return createHash('sha256').update(sourceDigest(document)).update(JSON.stringify(assets)).digest('hex');
}

interface Proposal {
  runId: string;
  source: string;
  failure: string;
  expires: number;
  document: FlowDocument;
  reason: string;
  changes: RepairChange[];
  view?: ViewAdjustment;
}

const changed = () => new StoreError('STALE_REPAIR', '执行现场或工作流已变化，请重新分析。 / Run or workflow changed. Analyze again.');

/** No device client or execution controls. A one-use host ticket binds the
 * exact reviewed edits to the failed run, graph, dependencies and assets. */
export class RunRepairs {
  private readonly lifetime = new AbortController();
  private readonly proposals = new Map<string, Proposal>();
  constructor(private readonly store: Store, private readonly ctx: any) {}

  dispose() {
    this.lifetime.abort();
    this.proposals.clear();
  }

  private async source(runId: string) {
    if (!/^run-[a-zA-Z0-9_-]+$/.test(runId)) throw changed();
    const run = await this.store.getRun(runId);
    const failure = failureOf(run);
    if (run.id !== runId || !failure?.nodeId || !failure.reason) throw changed();
    const route = isFixed(run.workflowId) ? (await this.store.readFixed(run.workflowId)).route
      : await snapshotGraph(this.store, run.workflowId, run.route?.expected);
    const digest = fingerprint(route);
    if ((run.route && run.route.digest !== digest) ||
        (run.sourceDigest && run.sourceDigest !== sourceDigest(route.documents[route.root]))) throw changed();
    const key = failure.workflowId === run.workflowId ? route.root : failure.workflowId;
    const document = route.documents[key];
    if (!document || !Object.hasOwn(document.nodes,failure.nodeId)) throw changed();
    const stamp = JSON.stringify([run.status, run.awaiting?.hot?.id, key, failure.nodeId, failure.reason, failure.shot, run.visits, run.trace?.length]);
    return { run, route, digest, key, document, failure, stamp };
  }

  async preview(runId: string, hint: string, diagnosis?: {
    signal: AbortSignal;
    live?: {
      mode: 'context' | 'verify'; capture: (signal: AbortSignal) => Promise<Uint8Array>;
      observation?: ObservationStats; model?: ModelChoice; reasoningEffort?: string;
    };
  }) {
    const live = diagnosis?.live, cancel = diagnosis?.signal;
    if (hint.length>1000) throw new StoreError('INVALID_INPUT','补充说明限 1000 字。 / Limit guidance to 1000 characters.');
    const { document, failure, stamp, digest, run } = await this.source(runId);
    const settings = await this.store.getSettings();
    const { prompt, tool, ids, viewTarget } = repairRequest(document, failure, hint, run.trace, live?.mode);
    if (!ids.size) return {reason:'阻塞附近没有可安全调整的校验或控件。 / No eligible check or control near this failure.',changes:[],workflow:document.name};
    const signal = AbortSignal.any([this.lifetime.signal, AbortSignal.timeout(90000),...(cancel ? [cancel] : [])]);
    // An active, delegated pause supplies one fresh observation through the
    // same vision model as the run. Offline/history analysis has no frame.
    signal.throwIfAborted();
    const data = await live?.capture(signal);
    signal.throwIfAborted();
    // Retry proposal generation only. Never feed the rejected output back to
    // the model, retry HID, or relax the validation on the second response.
    const analyze = async (correction?: string) => {
      const instruction = correction
        ? prompt+'\nHost validation feedback: '+correction+' Return one corrected minimal proposal. If unsure, return no edits.'
        : prompt;
      let raw: string;
      try {
        raw = await askModel(this.ctx,{ prompt:instruction, tool, signal, data, observation:live?.observation,
          model:live?.model ?? document.visionModel ?? settings.defaultModel, reasoningEffort:live?.reasoningEffort ?? settings.reasoningEffort });
      } catch (error) {
        signal.throwIfAborted();
        if (error instanceof VisionServiceBlocked) throw error;
        if (error instanceof ToolReplyError) throw new RepairIssue('format');
        throw new StoreError('REPAIR_MODEL','修复分析失败，请检查模型后重试。 / Repair analysis unavailable. Check the model.');
      }
      signal.throwIfAborted();
      return compileRepair(document,raw,ids,viewTarget);
    };
    let result:ReturnType<typeof compileRepair>, corrected = false;
    try {
      result = await analyze();
    } catch (error) {
      if (!(error instanceof RepairIssue) || !error.correction) throw error;
      corrected = true;
      result = await analyze(error.correction);
    }
    // Never let an unattended diagnosis undo a previously approved prerequisite.
    // A user can still request a different route through explicit guidance.
    if (diagnosis && !result.view && !hint.trim() && result.changes.some(c => c.kind === 'prepare' && c.previous?.length &&
        (c.previous.length !== c.stages?.length || c.previous.some((stage, i) =>
          stage.target !== c.stages?.[i]?.target || stage.readyNext !== c.stages?.[i]?.readyNext)))) {
      return { reason:'已保留确认过的前置步骤。请核对当前画面，或补充说明后调整路径。 / Kept the approved prerequisites. Check the screen or specify a route change.',
        changes:[], workflow:document.name, corrected };
    }
    const preview = { reason:result.reason, changes:result.changes, workflow:document.name, corrected };
    if (!result.document) return preview;
    for (const [key,item] of this.proposals) {
      if (item.expires <= Date.now() || item.runId === runId || this.proposals.size >= 12) this.proposals.delete(key);
    }
    const ticket = randomUUID();
    this.proposals.set(ticket, {runId,source:digest,failure:stamp,document:result.document,reason:result.reason,changes:result.changes,view:result.view,expires:Date.now()+600000});
    return {...preview,ticket};
  }

  async save(runId:string, ticket:string, cancel?:AbortSignal) {
    return (await this.saveCandidate(runId, ticket, cancel)).draft;
  }

  async saveCandidate(runId:string, ticket:string, cancel?:AbortSignal) {
    const pending = this.proposals.get(ticket);
    if (!pending || pending.runId !== runId || pending.expires<=Date.now()) throw changed();
    this.proposals.delete(ticket);
    const {run, route, key, stamp, digest} = await this.source(runId);
    this.lifetime.signal.throwIfAborted();
    cancel?.throwIfAborted();
    if (pending.source!==digest || pending.failure!==stamp) throw changed();
    const view = await new FlowService(this.store).copyRoute(route,run.workflowId,{key,document:pending.document});
    const draft = {id:view.document.id,name:view.document.name};
    // For automatic continuation bind the compiled proposal, not a later read
    // of the editable copy. No document or assets cross the panel RPC.
    return {draft, view:pending.view, reason:pending.reason, changes:pending.changes, digest:repairDigest({...pending.document,name:draft.name}, route.assets[key])};
  }
}
