import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { aiRepairScope, continuation, permitsAiRepair, repairAttemptKey, supportsHot } from './flow/hot.js';
import { UncertainInput } from './device.js';
/**
 * The run supervisor: one active run at a time, the BIOS prelude, the pause
 * protocol, and the run record the panel reads.
 *
 * Execution itself lives in `flow/interp.ts`; this file owns everything that
 * touches the store, the device client, DSH's model, and the human.
 */
import { LinkrError, keyTap, } from './linkr.js';
import { captureFrame, observationStats, waitLocally } from './observation.js';
import { imageFacts, sha256 } from './image.js';
import { confirmPointWithVision, askVision, classifyWithVision, extractWithVision, locateWithVision, parseJsonObject, verifyWithVision } from './model.js';
import { StoreError } from './store.js';
import { analyzeFlow, hasErrors, toGraph } from './flow/graph.js';
import { repairDigest, RunRepairs } from './repair.js';
import { RepairIssue, sourceDigest, portableChecks } from './flow/repair.js';
import { FlowService } from './flow/service.js';
import { fingerprint, isFixed, routeImage, snapshotGraph, snapshotRoute, strictDocument } from './flow/route.js';
import { applyPatch } from './flow/patch.js';
import { Interpreter, releaseEvents } from './flow/interp.js';
import { executionRoute, stageRoute } from '../shared/models.js';
function sleep(ms, signal) {
    return new Promise((resolve, reject) => {
        if (signal?.aborted === true) {
            reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
            return;
        }
        const timer = setTimeout(() => {
            signal?.removeEventListener('abort', onAbort);
            resolve();
        }, Math.max(0, ms));
        const onAbort = () => {
            clearTimeout(timer);
            reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
        };
        signal?.addEventListener('abort', onAbort, { once: true });
    });
}
function describeError(error) {
    if (error instanceof LinkrError)
        return `${error.code}: ${error.message}`;
    if (error instanceof StoreError)
        return `${error.code}: ${error.message}`;
    return error instanceof Error ? error.message : String(error);
}
function isAbort(error) {
    return error instanceof Error && (error.name === 'AbortError' || error.message === 'aborted');
}
/** Node rows for the panel: every node in the document, plus their latest state. */
function initialNodes(document) {
    return Object.values(document.nodes).map((node, index) => ({
        index,
        id: node.id,
        name: node.name,
        type: node.type,
        status: 'pending',
        attempts: 0,
    }));
}
/** One workflow run at a time, with a deterministic, inspectable node trace. */
export class Runner {
    ctx;
    store;
    clientFor;
    onChange;
    runtimes = new Map();
    starting = false;
    controls;
    /** Reusable non-secret inputs only. The worker owns the private values for this run. */
    lastInputs = new Map();
    lastRunId;
    repairs;
    constructor(deps) {
        this.repairs = new RunRepairs(deps.store, deps.ctx);
        this.ctx = deps.ctx;
        this.controls = deps.controls;
        this.store = deps.store;
        this.clientFor = deps.clientFor;
        this.onChange = deps.onChange;
    }
    activeRun() {
        for (const runtime of this.runtimes.values()) {
            if (!runtime.finished)
                return runtime.run;
        }
        return undefined;
    }
    /** Use the executing snapshot for the run canvas, even if the draft is
     * being edited in parallel. Layout remains independent of execution. */
    async runGraph(runId, workflowId) {
        const runtime = this.runtimes.get(runId);
        if (!runtime)
            return;
        const document = runtime.document;
        if (document.id !== workflowId)
            throw new StoreError('STALE_PREVIEW', '工作流版本已切换。 / The run changed versions.');
        return { document, graph: toGraph(document, await this.store.readLayout(workflowId)) };
    }
    async latestRun() {
        const active = this.activeRun();
        if (active !== undefined)
            return active;
        try {
            const id = this.lastRunId ?? (await this.store.listRunSummaries(1))[0]?.id;
            return id === undefined ? undefined : await this.store.getRun(id);
        }
        catch {
            return undefined;
        }
    }
    /**
     * Start one workflow.
     * @param workflowId - workflow file id.
     * @param deviceId - optional device override.
     * @param options - BIOS arming and input values.
     * @returns the run record as soon as it is armed or running.
     */
    async start(workflowId, deviceId, options = {}) {
        if (this.starting)
            throw new StoreError('RUN_ACTIVE', 'Another run is starting');
        this.starting = true;
        try {
            return await this.startRun(workflowId, deviceId, options);
        }
        finally {
            this.starting = false;
        }
    }
    async startRun(workflowId, deviceId, options) {
        const active = this.activeRun();
        if (active !== undefined) {
            throw new StoreError('RUN_ACTIVE', `run ${active.id} is still active; control it before starting another`);
        }
        const fixed = isFixed(workflowId) ? await this.store.readFixed(workflowId) : undefined;
        const route = fixed?.route ?? (options.strictReplay ? await snapshotRoute(this.store, workflowId, options.expected ?? '') : undefined);
        const document = fixed?.document ?? (route ? strictDocument(route, route.root) : await this.store.loadFlow(workflowId));
        if (options.autoHot && (fixed || route)) {
            throw new StoreError('HOT_INCOMPATIBLE', fixed
                ? '此工作流不支持 AI 热修复。 / AI hot repair is unavailable for this workflow.'
                : '严格试跑不接受自动热修复授权。请改用辅助调试运行，或在暂停点逐次审阅修复。 / Strict replay does not accept automatic hot repair authorization. Use an assisted debug run or review each repair at the pause.');
        }
        if (options.autoHot && !supportsHot(document)) {
            throw new StoreError('HOT_INCOMPATIBLE', '此工作流不支持 AI 热修复。 / AI hot repair is unavailable for this workflow.');
        }
        if (route && (options.startNode || (document.bios && options.armBios === false))) {
            throw new StoreError('STRICT_ROUTE', 'Strict replay must start at the approved entry.');
        }
        const issues = analyzeFlow(document);
        if (hasErrors(issues)) {
            const first = issues.find(issue => issue.severity === 'error');
            throw new StoreError('INVALID_FLOW', `workflow ${workflowId} has errors: ${first?.message ?? 'unknown'}`);
        }
        const device = this.store.getDevice(deviceId ?? document.deviceId);
        const inputs = this.collectInputs(document, options.inputs ?? {});
        const finalCondition = route?.expected.replace(/\{\{(.*?)\}\}/g, (_, expr) => {
            const field = /^inputs\.([a-zA-Z][a-zA-Z0-9_-]*)$/.exec(expr.trim())?.[1];
            if (!field || document.inputs[field]?.type === 'secret' || inputs.values[field] == null) {
                throw new StoreError('STRICT_ROUTE', 'Final conditions may only reference provided non-secret inputs.');
            }
            return String(inputs.values[field]);
        });
        if (options.startNode !== undefined && document.nodes[options.startNode] === undefined) {
            throw new StoreError('NODE_NOT_FOUND', `start node ${JSON.stringify(options.startNode)} does not exist in ${document.id}`);
        }
        const now = Date.now();
        const nodes = initialNodes(document);
        const run = {
            id: `run-${now.toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
            workflowId: document.id,
            ...(options.autoHot ? { autoHot: true } : {}),
            ...(route ? { route: { digest: fingerprint(route), expected: route.expected, fixed: !!fixed } } : { sourceDigest: sourceDigest(document) }),
            workflowName: document.name,
            deviceId: device.id,
            status: 'starting',
            phase: 'prepare',
            createdAt: now,
            updatedAt: now,
            currentStepIndex: 0,
            schema: 2,
            ...(options.startNode === undefined ? {} : { startNode: options.startNode }),
            steps: nodes,
            log: [],
            trace: [],
            vars: { ...document.vars },
            inputs: Object.fromEntries(Object.entries(document.inputs).map(([name, spec]) => [name, {
                    provided: inputs.values[name] !== undefined,
                    secret: spec.type === 'secret',
                    ...(spec.type === 'secret' ? {} : { value: inputs.values[name] }),
                }])),
            visits: 0,
            visionCalls: 0,
            observation: observationStats(),
        };
        if (document.bios !== undefined && options.armBios !== false) {
            run.status = 'armed';
            run.phase = 'bios: waiting for power';
        }
        const settings = await this.store.getSettings();
        const { model: visionModel, reasoningEffort } = executionRoute(settings, options.visionModel ?? document.visionModel);
        const runtime = {
            route, finalCondition,
            run,
            document,
            device,
            ...(visionModel === undefined ? {} : { visionModel }),
            ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
            controller: new AbortController(),
            finished: false,
        };
        const release = this.controls.acquire(device.id, 'run', () => runtime.run.status === 'paused' && !!runtime.waiter && (!runtime.route || runtime.run.awaiting?.kind === 'human'), () => {
            const hot = run.awaiting?.hot;
            if (hot && (hot.ai === 'pending' || runtime.applying))
                this.reviewPause(run.id, hot.id);
        });
        this.lastInputs.set(document.id, Object.fromEntries(Object.entries(inputs.values)
            .filter(([name]) => document.inputs[name]?.type !== 'secret')));
        this.runtimes.set(run.id, runtime);
        this.lastRunId = run.id;
        this.log(runtime, 'info', `Starting workflow "${document.name}" on ${device.name} (${Object.keys(document.nodes).length} nodes)${options.startNode === undefined ? '' : ` from node ${options.startNode}`}${visionModel === undefined ? '' : ` · vision model ${visionModel.provider}/${visionModel.model}`}${reasoningEffort === undefined ? '' : ` (${reasoningEffort})`}`);
        try {
            await this.persist(runtime);
        }
        catch (error) {
            this.runtimes.delete(run.id);
            release();
            throw error;
        }
        // The interpreter reads `inputs.<name>` directly, so hand it the values map
        // itself, not the `{ values }` wrapper `collectInputs` returns.
        void this.worker(runtime, { armBios: options.armBios, inputs: inputs.values, ...(options.startNode === undefined ? {} : { startNode: options.startNode }) }).catch(error => {
            console.error('[kvmflow] run worker crashed:', error);
        }).finally(release);
        return run;
    }
    /**
     * Fill and check the document's declared inputs.
     * @param document - workflow document.
     * @param provided - caller-supplied values.
     * @returns values by input name.
     */
    collectInputs(document, provided) {
        const values = {};
        const missing = [];
        for (const [name, spec] of Object.entries(document.inputs)) {
            const value = provided[name] ?? spec.default;
            if (value === undefined || value === null || value === '') {
                if (spec.required)
                    missing.push(name);
                continue;
            }
            values[name] = spec.type === 'number' ? Number(value) : spec.type === 'boolean' ? Boolean(value) : String(value);
        }
        if (missing.length > 0) {
            throw new StoreError('MISSING_INPUT', `workflow ${document.id} needs inputs: ${missing.join(', ')}`);
        }
        return { values };
    }
    /** Public inputs of the latest run, never the live input map. */
    rememberedInputs(workflowId) {
        const values = this.lastInputs.get(workflowId);
        return values === undefined ? undefined : { ...values };
    }
    /**
     * Apply a human control action to a paused or running run.
     * @param runId - run id.
     * @param action - control verb.
     * @param options - port or option for `route` / `choose`.
     * @returns the run record.
     */
    async control(runId, action, options = {}) {
        const runtime = this.runtimes.get(runId);
        if (runtime === undefined || runtime.finished) {
            throw new StoreError('RUN_NOT_ACTIVE', `run ${JSON.stringify(runId)} is not active`);
        }
        this.log(runtime, 'info', `Operator action: ${action}${options.port === undefined ? '' : ` ${options.port}`}${options.option === undefined ? '' : ` ${options.option}`}`);
        if (action === 'abort') {
            runtime.analysis?.abort();
            runtime.controller.abort();
            if (runtime.autoTimer !== undefined)
                clearTimeout(runtime.autoTimer);
            runtime.autoTimer = undefined;
            runtime.waiter?.({ action: 'abort' });
            runtime.waiter = undefined;
            await this.persist(runtime);
            return runtime.run;
        }
        if (action === 'pause') {
            const hot = runtime.run.awaiting?.hot;
            if (hot && (hot.ai === 'pending' || runtime.applying) && runtime.waiter)
                this.reviewPause(runId, hot.id);
            else
                runtime.run.pauseRequested = true;
            await this.persist(runtime);
            return runtime.run;
        }
        const waiter = runtime.waiter;
        if (waiter === undefined) {
            throw new StoreError('RUN_NOT_WAITING', `run ${JSON.stringify(runId)} is not waiting for a decision`);
        }
        const awaiting = runtime.run.awaiting;
        if ((runtime.route || awaiting?.operatorOnly) && !(action === 'choose' && awaiting?.kind === 'human' && awaiting.options?.some(item => item.name === options.option)) &&
            !((action === 'resume' || action === 'confirm_bios') && awaiting?.actions.includes(action))) {
            throw new StoreError('STRICT_ROUTE', 'Strict replay allows only the approved human choices, resume after pause, or abort.');
        }
        const decision = this.toDecision(action, options, awaiting);
        if (action === 'jump' && !runtime.run.awaiting?.jumpTargets?.some(target => target.id === options.nodeId)) {
            throw new StoreError('NODE_NOT_FOUND', `jump target ${JSON.stringify(options.nodeId ?? '')} is unavailable at this pause`);
        }
        return this.resume(runtime, decision);
    }
    async resume(runtime, decision) {
        const waiter = runtime.waiter;
        runtime.hotPreview = undefined;
        if (runtime.autoTimer !== undefined)
            clearTimeout(runtime.autoTimer);
        runtime.analysis?.abort();
        runtime.autoTimer = undefined;
        runtime.waiter = undefined;
        runtime.run.pauseRequested = false;
        runtime.run.awaiting = undefined;
        runtime.run.reason = undefined;
        if (runtime.run.status === 'paused') {
            runtime.run.status = 'running';
            const next = decision.action === 'hot' ? decision.entry : runtime.run.currentNodeId;
            runtime.run.phase = runtime.document.nodes[next ?? '']?.name || 'running';
        }
        waiter(decision);
        await this.persist(runtime);
        return runtime.run;
    }
    waiting(runId, pauseId) {
        const runtime = this.runtimes.get(runId);
        if (!pauseId || !runtime?.waiter || runtime.finished || runtime.controller.signal.aborted ||
            runtime.run.status !== 'paused' || runtime.run.awaiting?.hot?.id !== pauseId || runtime.run.route?.fixed) {
            throw new StoreError('STALE_PAUSE', '暂停点已失效，请刷新执行状态。 / This pause has expired. Refresh the run.');
        }
        return runtime;
    }
    reviewPause(runId, pauseId) {
        const runtime = this.waiting(runId, pauseId);
        if (runtime.autoTimer)
            clearTimeout(runtime.autoTimer);
        runtime.autoTimer = undefined;
        runtime.analysis?.abort();
        runtime.applying?.abort();
        runtime.reviewing = true;
        const pause = runtime.run.awaiting;
        if (pause.hot?.ai === 'pending') {
            delete pause.hot.ai;
            pause.analysisMessage = '已取消本次 AI 热修复，等待你处理。 / AI hot repair cancelled for this pause.';
        }
        if (pause.analysis === 'scheduled' || pause.analysis === 'analyzing')
            delete pause.analysis;
        return runtime;
    }
    /** Only copies made for this exact pause are eligible for substitution. */
    async editPaused(runId, pauseId) {
        const runtime = this.reviewPause(runId, pauseId);
        const route = runtime.route ?? await snapshotGraph(this.store, runtime.document.id);
        if (!runtime.route && runtime.run.sourceDigest !== sourceDigest(route.documents[route.root])) {
            throw new StoreError('CHANGED_ROUTE', '原稿已修改，请先预览已保存的版本。 / Draft changed. Preview the saved version first.');
        }
        this.waiting(runId, pauseId);
        const { document } = await new FlowService(this.store).copyRoute(route, route.root, { key: route.root, document: route.documents[route.root] });
        const draft = { id: document.id, name: document.name };
        this.waiting(runId, pauseId).run.awaiting.hot.candidates.push(draft);
        await this.persist(runtime);
        return draft;
    }
    async saveRepair(runId, ticket) {
        const runtime = this.runtimes.get(runId);
        const pause = runtime?.run.awaiting?.hot;
        const { draft, reason, changes, digest } = await this.repairs.saveCandidate(runId, ticket);
        if (pause && runtime?.waiter && runtime.run.awaiting?.hot === pause) {
            pause.candidates.push({ ...draft, repairDigest: digest });
            const run = runtime.run;
            delete run.awaiting.analysisMessage;
            run.awaiting.analysis = 'ready';
            (run.repairs ??= []).push({ at: Date.now(), workflowId: run.awaiting.workflowId, nodeId: run.awaiting.nodeId,
                candidateId: draft.id, summary: reason, changes, ops: [] });
            await this.persist(runtime);
        }
        return draft;
    }
    /** Apply the proposal already shown in the panel. Saving by itself
     * remains inert. Never substitute a later edit for the reviewed copy. */
    async applyRepair(runId, pauseId, proposal) {
        const runtime = this.waiting(runId, pauseId);
        if (!!proposal.ticket === !!proposal.workflowId || runtime.applying || runtime.run.awaiting?.hot?.ai === 'pending') {
            throw new StoreError('INVALID_REPAIR', '请选择一个已预览的修复方案。 / Choose one reviewed repair.');
        }
        this.reviewPause(runId, pauseId);
        const applying = runtime.applying = new AbortController();
        try {
            const id = proposal.ticket ? (await this.saveRepair(runId, proposal.ticket)).id : proposal.workflowId;
            const pause = this.waiting(runId, pauseId).run.awaiting;
            const expected = pause.hot.candidates.find(c => c.id === id)?.repairDigest;
            const stale = () => new StoreError('STALE_PREVIEW', '修复稿已改变，请重新预览。 / Repair changed. Review it again.');
            if (!expected || applying.signal.aborted)
                throw stale();
            const { route, entry, changes } = await this.hotPlan(runId, pauseId, id);
            this.waiting(runId, pauseId);
            if (applying.signal.aborted || repairDigest(route.documents[route.root], route.assets[route.root]) !== expected)
                throw stale();
            runtime.run.autoHot = true;
            return this.continueHot(runtime, route, entry, changes.map(c => c.id), 'reviewed');
        }
        finally {
            if (runtime.applying === applying)
                runtime.applying = undefined;
        }
    }
    async hotPlan(runId, pauseId, workflowId) {
        const runtime = this.waiting(runId, pauseId);
        const { run, document } = runtime;
        const checkpoint = run.awaiting.hot;
        if (workflowId !== document.id && !checkpoint.candidates.some(c => c.id === workflowId)) {
            throw new StoreError('INVALID_DRAFT', '请选择本次暂停的草稿。 / Select a draft from this pause.');
        }
        const route = await snapshotGraph(this.store, workflowId, run.route?.expected);
        this.waiting(runId, pauseId);
        const before = runtime.route ? runtime.route.documents[runtime.route.root] : document;
        const plan = continuation(before, route.documents[route.root], run, checkpoint);
        if (runtime.route && !isDeepStrictEqual(runtime.route.assets[runtime.route.root], route.assets[route.root])) {
            throw new StoreError('CHANGED_ROUTE', '引用图片有变化，请从头试跑。 / Images changed. Start a new trial.');
        }
        return { ...plan, route, digest: fingerprint(route) };
    }
    async previewHot(runId, pauseId, workflowId) {
        this.reviewPause(runId, pauseId);
        const { route, digest, ...plan } = await this.hotPlan(runId, pauseId, workflowId);
        const ticket = randomUUID();
        const document = route.documents[route.root];
        const graph = toGraph(document, await this.store.readLayout(workflowId));
        this.waiting(runId, pauseId).hotPreview = { ticket, workflowId, digest };
        return { ...plan, ticket, workflowId, workflow: document.name, view: { document, graph } };
    }
    /** Panel-only, single-use approval. Do not yield between validating the
     * exact waiter and consuming it. A concurrent abort/resume always wins. */
    async applyHot(runId, pauseId, ticket) {
        const runtime = this.waiting(runId, pauseId);
        const preview = runtime.hotPreview;
        const stale = () => new StoreError('STALE_PREVIEW', '预览已变化，请重新核对。 / Preview expired. Review the draft again.');
        if (!preview || ticket !== preview.ticket)
            throw stale();
        const { route, digest, entry, changes } = await this.hotPlan(runId, pauseId, preview.workflowId);
        this.waiting(runId, pauseId);
        if (preview !== runtime.hotPreview || digest !== preview.digest)
            throw stale();
        return this.continueHot(runtime, route, entry, changes.map(c => c.id));
    }
    continueHot(runtime, route, entry, changedNodes, source = 'manual') {
        const automatic = source === 'automatic';
        const { run } = runtime;
        const digest = fingerprint(route);
        const pause = run.awaiting;
        const mode = pause.hot.mode;
        const document = strictDocument(route, route.root);
        (run.hotChanges ??= []).push({ at: Date.now(), from: run.workflowId, to: document.id,
            nodeId: pause.nodeId, entry, mode, digest, changedNodes, automatic, reviewedRepair: source === 'reviewed', previousDigest: run.route?.digest ?? run.sourceDigest, evidence: pause.evidence });
        const inputs = this.rememberedInputs(run.workflowId);
        if (inputs)
            this.lastInputs.set(document.id, inputs);
        run.workflowId = document.id;
        run.workflowName = document.name;
        if (run.route)
            run.route.digest = digest;
        else
            run.sourceDigest = sourceDigest(route.documents[route.root]);
        const steps = new Map(run.steps.map(step => [step.id, step]));
        run.steps = initialNodes(document).map(step => {
            const old = steps.get(step.id);
            return old && old.type === step.type ? { ...old, name: step.name, index: step.index } : step;
        });
        runtime.document = document;
        runtime.route = route;
        this.log(runtime, 'info', `${automatic ? "AI" : "Operator"} debug continuation · ${mode} · ${pause.nodeId} → ${entry} · ${digest.slice(0, 8)}`);
        return this.resume(runtime, { action: 'hot', document, entry, mode, automatic });
    }
    toDecision(action, options, awaiting) {
        if (awaiting?.kind === 'bios_confirm')
            return { action: action === 'abort' ? 'abort' : 'resume' };
        switch (action) {
            case 'retry':
                return { action: 'retry' };
            case 'resume':
                return { action: 'resume' };
            case 'skip':
            case 'continue':
                return { action: 'skip' };
            case 'finish':
                return { action: 'finish' };
            case 'route':
                if (options.port === undefined || options.port === '')
                    throw new StoreError('INVALID_ROUTE', 'route needs a port');
                return { action: 'route', port: options.port };
            case 'jump':
                if (options.nodeId === undefined || options.nodeId === '')
                    throw new StoreError('INVALID_CONTROL', 'jump needs a nodeId');
                return { action: 'jump', nodeId: options.nodeId };
            case 'choose':
                if (options.option === undefined || options.option === '')
                    throw new StoreError('INVALID_CHOICE', 'choose needs an option');
                return { action: 'choose', option: options.option };
            default:
                throw new StoreError('INVALID_CONTROL', `control ${JSON.stringify(action)} cannot answer a paused run`);
        }
    }
    /** Abort any live run when the plugin unloads. */
    dispose() {
        this.repairs.dispose();
        for (const runtime of this.runtimes.values()) {
            if (runtime.autoTimer !== undefined)
                clearTimeout(runtime.autoTimer);
            runtime.autoTimer = undefined;
            runtime.controller.abort();
            runtime.waiter?.({ action: 'abort' });
            runtime.waiter = undefined;
        }
        this.runtimes.clear();
    }
    log(runtime, level, message) {
        runtime.run.log.push({ at: Date.now(), level, message: message.slice(0, 2000) });
        if (runtime.run.log.length > 200)
            runtime.run.log.splice(0, runtime.run.log.length - 200);
        runtime.run.updatedAt = Date.now();
    }
    async persist(runtime) {
        runtime.run.updatedAt = Date.now();
        await this.store.saveRun(runtime.run);
        this.onChange?.(runtime.run);
    }
    /** Copy interpreter state back into the run record. */
    syncState(runtime, state) {
        const run = runtime.run;
        run.vars = state.vars;
        run.visits = Object.values(state.visits).reduce((sum, count) => sum + count, 0);
        run.visionCalls = state.visionCalls;
        run.trace = state.trace;
        run.currentNodeId = state.currentNodeId;
        if (state.phase !== '')
            run.phase = state.phase;
        for (const node of run.steps) {
            const result = state.results[node.id];
            if (result === undefined)
                continue;
            node.attempts = result.visits;
            node.port = result.port;
            node.output = result.output;
            if (result.status === 'running')
                node.status = 'acting';
            else if (result.status === 'passed')
                node.status = 'passed';
            else if (result.status === 'failed')
                node.status = 'failed';
            else if (result.status === 'pending')
                node.status = 'pending';
        }
        const change = run.hotChanges?.at(-1);
        if (change?.mode === 'verify' && state.results[change.nodeId]?.status === 'passed')
            delete run.disposition;
        const seek = run.trace[run.trace.length - 1];
        if (seek !== undefined) {
            const node = run.steps.find(step => step.id === seek.nodeId);
            if (node !== undefined) {
                if (seek.before !== undefined)
                    node.before = seek.before;
                if (seek.after !== undefined)
                    node.after = seek.after;
                if (seek.reason !== undefined)
                    node.verify = { mode: 'vision', passed: seek.status === 'ok' || seek.status === 'retried', reason: seek.reason };
            }
        }
        run.currentStepIndex = Math.max(0, run.steps.findIndex(step => step.id === run.currentNodeId));
    }
    async requestDecision(runtime, request, flow) {
        if (runtime.controller.signal.aborted)
            return { action: 'abort' };
        const kind = request.kind === 'human' ? 'human' : request.kind === 'unrouted' ? 'unrouted' : 'failure';
        const manualPause = runtime.run.pauseRequested;
        runtime.run.pauseRequested = false;
        runtime.hotPreview = undefined;
        runtime.reviewing = false;
        runtime.run.status = 'paused';
        runtime.run.phase = request.kind === 'human' ? 'awaiting operator' : 'awaiting intervention';
        runtime.run.reason = request.message;
        runtime.run.awaiting = {
            kind,
            ...(flow ? { workflowId: flow.id } : {}),
            ...(request.checkpoint && flow === runtime.document && !runtime.run.route?.fixed && supportsHot(flow)
                ? { hot: { ...request.checkpoint, id: randomUUID(), candidates: [] } } : {}),
            ...(request.evidence ? { evidence: request.evidence } : {}),
            ...(request.operatorOnly ? { operatorOnly: true } : {}),
            message: request.message,
            nodeId: request.nodeId,
            actions: runtime.route ? request.actions.filter(action => ['resume', 'abort'].includes(action)) : request.actions,
            ...(flow && !runtime.route && !request.operatorOnly ? { jumpTargets: Object.values(flow.nodes).map(({ id, name }) => ({ id, name })) } : {}),
            ...(runtime.route || request.routes === undefined || request.routes.length === 0 ? {} : { routes: request.routes }),
            ...(request.options === undefined || request.options.length === 0 ? {} : { options: request.options }),
        };
        const pause = runtime.run.awaiting;
        const attempted = runtime.aiAttempts;
        const limited = !!pause.hot && attempted?.has(repairAttemptKey(runtime.document, pause)) === true;
        const scope = pause.hot && aiRepairScope(runtime.document, pause);
        // A business result is never editable by automatic repair. One fresh
        // read may establish the original condition without resending input.
        if (pause.hot?.mode === 'verify' && !scope && runtime.run.autoHot && !manualPause && !limited &&
            (runtime.run.visionCalls ?? 0) < runtime.document.limits.maxVisionCalls) {
            (runtime.aiAttempts ??= new Set()).add(repairAttemptKey(runtime.document, pause));
            this.log(runtime, 'info', '正在复核原结果，不重复输入 / Rechecking without input · ' + request.nodeId);
            runtime.run.awaiting = undefined;
            runtime.run.status = 'running';
            runtime.run.phase = '正在核验 / Rechecking';
            runtime.run.reason = undefined;
            return { action: 'hot', mode: 'verify', entry: request.nodeId, document: runtime.document };
        }
        if (pause.hot?.mode === 'verify')
            runtime.run.disposition = 'uncertain';
        if (scope) {
            pause.hot.guided = true;
            if (limited)
                pause.analysisMessage = '该步骤修复后仍未通过，已停止重复尝试。请核对画面。 / AI repair limit reached for this step. Review the screen.';
            else
                pause.hot.ai = runtime.run.autoHot && !manualPause ? 'pending' : 'available';
        }
        this.log(runtime, 'warn', request.message);
        await this.persist(runtime);
        const settings = await this.store.getSettings();
        return new Promise(resolve => {
            if (runtime.controller.signal.aborted) {
                resolve({ action: 'abort' });
                return;
            }
            runtime.waiter = resolve;
            const failure = request.kind === 'failure' || request.kind === 'unrouted' ||
                (request.kind === 'human' && request.operatorOnly && request.options?.some(o => o.name === 'relocate'));
            if (manualPause || limited || runtime.reviewing)
                return;
            const diagnose = flow && failure && (settings.aiAutoRepair || pause.hot?.ai === 'pending');
            if (diagnose) {
                pause.analysis = 'scheduled';
                // The panel already delegated this repair. Only background diagnosis
                // and supervision need to wait for the operator's idle timer.
                if (pause.hot?.ai === 'pending') {
                    void this.diagnose(runtime, resolve).catch(() => { });
                    return;
                }
                pause.analysisAt = Date.now() + settings.aiDecideAfterSec * 1000;
            }
            if (flow && (diagnose || (!runtime.route && !request.operatorOnly && (settings.aiAutoDecide || settings.aiAutoRepair)))) {
                runtime.autoTimer = setTimeout(() => {
                    runtime.autoTimer = undefined;
                    if (diagnose) {
                        void this.diagnose(runtime, resolve).catch(() => { });
                        return;
                    }
                    void this.autoDecide(runtime, request, flow, resolve).catch(error => {
                        this.log(runtime, 'warn', `AI 自动判断失败：${error instanceof Error ? error.message : String(error)}`);
                    });
                }, settings.aiDecideAfterSec * 1000);
            }
            // Both control('abort') and dispose() settle runtime.waiter. Keeping a
            // second abort listener per hot pause would retain every past waiter.
        });
    }
    /** Panel delegation lasts until cancelled or this run ends. */
    async aiHot(runId, pauseId, hint) {
        const runtime = this.waiting(runId, pauseId);
        const pause = runtime.run.awaiting;
        const retryWithGuidance = pause.hot?.guided && !pause.hot.ai && !!hint.trim();
        if ((pause.hot?.ai !== 'available' && !retryWithGuidance) || !aiRepairScope(runtime.document, pause)) {
            throw new StoreError('HOT_INCOMPATIBLE', '此暂停点需要人工审阅。 / Review this pause manually.');
        }
        this.reviewPause(runId, pauseId);
        runtime.hotPreview = undefined;
        runtime.run.autoHot = true;
        pause.hot.ai = 'pending';
        pause.analysis = 'scheduled';
        delete pause.analysisMessage;
        void this.diagnose(runtime, runtime.waiter, hint).catch(() => { });
        return runtime.run;
    }
    async stopAiHot(runId, pauseId) {
        const runtime = this.reviewPause(runId, pauseId);
        runtime.run.autoHot = false;
        // Stop is sticky until another explicit delegation by the operator.
        const pause = runtime.run.awaiting;
        if (aiRepairScope(runtime.document, pause))
            pause.hot.ai = 'available';
        await this.persist(runtime);
        return runtime.run;
    }
    /** Manual guidance supersedes the scheduled proposal, never the operator's pause. */
    async previewRepair(runId, hint) {
        const runtime = this.runtimes.get(runId);
        const hot = runtime?.run.awaiting?.hot;
        if (hot?.ai === 'pending')
            this.reviewPause(runId, hot.id);
        if (runtime?.run.awaiting?.analysis) {
            if (runtime.autoTimer)
                clearTimeout(runtime.autoTimer);
            runtime.autoTimer = undefined;
            runtime.analysis?.abort();
            delete runtime.run.awaiting.analysis;
            delete runtime.run.awaiting.analysisMessage;
        }
        return this.repairs.preview(runId, hint, runtime && !runtime.finished ? {
            source: 'manual', signal: runtime.controller.signal, execution: { model: runtime.visionModel, reasoningEffort: runtime.reasoningEffort },
        } : undefined);
    }
    /** Diagnosis is draft-only unless this live pause was explicitly delegated. */
    async diagnose(runtime, waiter, hint = '') {
        const run = runtime.run, pause = run.awaiting;
        if (!pause || runtime.finished || runtime.waiter !== waiter || pause.analysis !== 'scheduled')
            return;
        const controller = runtime.analysis = new AbortController();
        const signal = AbortSignal.any([runtime.controller.signal, controller.signal]);
        const valid = () => !signal.aborted && runtime.waiter === waiter && run.awaiting === pause && !runtime.finished;
        const auto = pause.hot?.ai === 'pending' ? aiRepairScope(runtime.document, pause) : undefined;
        try {
            if (!auto && !(await this.store.getSettings()).aiAutoRepair) {
                if (valid())
                    delete pause.analysis;
                return;
            }
            if (!valid())
                return;
            if (auto)
                (runtime.aiAttempts ??= new Set()).add(repairAttemptKey(runtime.document, pause));
            pause.analysis = 'analyzing';
            pause.analysisAt = Date.now();
            const preview = await this.repairs.preview(run.id, hint, {
                source: 'automatic', signal, execution: { model: runtime.visionModel, reasoningEffort: runtime.reasoningEffort },
                live: auto ? { mode: auto, capture: runtime.captureRepair, observation: run.observation } : undefined,
            });
            if (!valid())
                return;
            if (!('ticket' in preview) || !preview.ticket) {
                pause.analysis = 'none';
                pause.analysisMessage = preview.reason;
                return;
            }
            const { draft, digest, view } = await this.repairs.saveCandidate(run.id, preview.ticket, signal);
            if (!valid())
                return;
            pause.hot?.candidates.push({ ...draft, repairDigest: digest });
            (run.repairs ??= []).push({ at: Date.now(), workflowId: pause.workflowId, nodeId: pause.nodeId,
                candidateId: draft.id, summary: preview.reason, changes: preview.changes, ops: [] });
            pause.analysis = 'ready';
            if (!auto)
                return;
            // Keep the original action and the exact in-memory checkpoint. Never
            // replay an earlier preparation click for a locator-only correction.
            const { route, changes, entry } = await this.hotPlan(run.id, pause.hot.id, draft.id);
            if (!valid())
                return;
            const before = runtime.route ? runtime.route.documents[runtime.route.root] : runtime.document;
            const after = route.documents[route.root];
            if (repairDigest(after, route.assets[route.root]) !== digest ||
                !permitsAiRepair(before, after, pause, view)) {
                pause.analysisMessage = '改动超出本次授权，已另存草稿。请预览后决定是否继续。 / The edit needs approval. Review the saved draft.';
                return;
            }
            await this.continueHot(runtime, route, view ? entry : pause.nodeId, changes.map(c => c.id), 'automatic');
        }
        catch (error) {
            if (valid()) {
                if (pause.analysis !== 'ready')
                    pause.analysis = 'failed';
                pause.analysisMessage = error instanceof RepairIssue || error instanceof StoreError ? error.message :
                    '无法自动应用，请核对暂停点和草稿。 / Cannot apply automatically. Review the pause and draft.';
            }
        }
        finally {
            if (valid()) {
                if (pause.hot?.ai === 'pending')
                    delete pause.hot.ai;
                await this.persist(runtime);
            }
        }
    }
    /**
     * Nobody answered a pause within the configured delay: classify the live
     * screen against the graph's own expectations and pick the next step.
     */
    async autoDecide(runtime, request, flow, waiter) {
        if (runtime.finished || runtime.waiter !== waiter || runtime.run.awaiting === undefined)
            return;
        const settings = await this.store.getSettings();
        this.log(runtime, 'info', `等待人工超时，AI 开始分析暂停原因并${settings.aiAutoRepair ? '尝试修复工作流' : '判断下一步'}（节点 ${request.nodeId}）`);
        const supervised = await this.aiSupervise(runtime, request, flow, settings);
        if (runtime.finished || runtime.reviewing || runtime.waiter !== waiter)
            return;
        if (settings.aiAutoRepair && supervised?.repair) {
            await this.saveRepairCandidate(runtime, request, flow, supervised.repair);
            // The running graph has not changed. Do not retry or jump based on a new draft.
            return;
        }
        const picked = supervised?.picked;
        if (!settings.aiAutoDecide || !picked) {
            this.log(runtime, 'info', '继续等待人工处理。');
            return;
        }
        runtime.waiter = undefined;
        runtime.run.awaiting = undefined;
        runtime.run.reason = undefined;
        if (runtime.run.status === 'paused') {
            runtime.run.status = 'running';
            runtime.run.phase = 'running';
        }
        this.log(runtime, 'info', `AI 自动决定：${picked.summary}`);
        waiter(picked.decision);
        await this.persist(runtime);
    }
    /** Legacy supervision may propose descriptive edits, never reroute a running graph. */
    async saveRepairCandidate(runtime, request, flow, repair) {
        const pending = runtime.waiter;
        try {
            const ops = repair.ops;
            if (!ops.length || ops.length > 6 || ops.some(op => {
                if (op.op !== 'update_node' || !Object.hasOwn(flow.nodes, op.id) ||
                    Object.keys(op).some(k => !['op', 'id', 'name', 'verify', 'config'].includes(k)))
                    return true;
                const n = flow.nodes[op.id];
                if (op.config && (n.type !== 'click' || !n.config.target ||
                    Object.keys(op.config).some(k => k !== 'context') || typeof op.config.context !== 'string'))
                    return true;
                if (op.verify !== undefined) {
                    const v = op.verify;
                    if (n.verify?.mode !== 'vision' || !v || v.mode !== 'vision' || typeof v.prompt !== 'string' ||
                        n.verify.prompt?.includes('{{') || Object.keys(v).some(k => !['mode', 'prompt'].includes(k)))
                        return true;
                    op.verify = { ...n.verify, prompt: v.prompt };
                }
                return JSON.stringify(op).includes('{{');
            }))
                throw new Error('Invalid repair');
            const route = await snapshotGraph(this.store, runtime.run.workflowId);
            if (!route.documents[flow.id] || sourceDigest(flow) !== sourceDigest(route.documents[flow.id]) ||
                sourceDigest(route.documents[route.root]) !== runtime.run.sourceDigest)
                throw new Error('Source changed');
            const { document, issues } = applyPatch(flow, ops);
            if (issues.length || hasErrors(analyzeFlow(document)))
                throw new Error('Invalid graph');
            if (runtime.waiter !== pending || runtime.controller.signal.aborted)
                return;
            const copy = await new FlowService(this.store).copyRoute(route, route.root, { key: flow.id, document });
            const summary = repair.reason.trim().slice(0, 600) || '已生成修复草稿 / Repair draft created';
            runtime.run.repairs = [...(runtime.run.repairs ?? []), { at: Date.now(), workflowId: flow.id, nodeId: request.nodeId,
                    candidateId: copy.document.id, summary, ops }];
            this.log(runtime, 'info', '已另存修复草稿，原流程保持暂停。');
            await this.persist(runtime);
        }
        catch {
            this.log(runtime, 'warn', '修复方案未通过校验或原图已变化，未应用修复。');
        }
    }
    async aiSupervise(runtime, request, document, settings) {
        const current = document.nodes[request.nodeId];
        let snapshot;
        try {
            snapshot = await captureFrame(runtime.run.observation, () => this.clientFor(runtime.device).snapshot(runtime.controller.signal));
            await this.store.saveRunShot(runtime.run.id, snapshot.data, 'ai-decide').catch(() => undefined);
        }
        catch (error) {
            this.log(runtime, 'warn', `AI 判断截图失败：${error instanceof Error ? error.message : String(error)}`);
            const fallback = this.aiFallback(request);
            return fallback === undefined ? undefined : { picked: fallback };
        }
        const labels = {};
        const targets = new Map();
        const forwardPort = (node) => {
            const order = ['next', 'ok', 'success', 'true', 'found', 'body', 'done', 'default'];
            return order.find(port => node.next[port] !== undefined) ?? Object.keys(node.next).find(port => port !== 'error');
        };
        const add = (key, text, target) => {
            if (text.trim() === '')
                return;
            labels[key] = text.trim().slice(0, 260);
            targets.set(key, target);
        };
        for (const node of Object.values(document.nodes)) {
            if (node.type === 'human') {
                if (node.id !== request.nodeId)
                    continue;
                const options = (node.config.options ?? []);
                for (const option of options) {
                    const next = node.next[option.name];
                    if (next === undefined)
                        continue;
                    add(`o_${option.name}`, option.label ?? option.name, { action: 'jump', nodeId: next });
                }
                continue;
            }
            if (node.type === 'end')
                continue;
            const verifyPrompt = node.verify?.mode === 'vision' ? node.verify.prompt : undefined;
            if (verifyPrompt !== undefined && verifyPrompt.trim() !== '') {
                const port = forwardPort(node);
                const target = port === undefined ? undefined : node.next[port];
                if (target !== undefined)
                    add(`n_${node.id}`, `${node.name} 完成之后的画面：${verifyPrompt}`, { action: 'jump', nodeId: target });
            }
            if (node.type === 'if' || node.type === 'vision_check') {
                const raw = node.type === 'vision_check' ? node.config.prompt : node.config.condition?.vision;
                if (typeof raw === 'string' && raw !== '' && node.next.true !== undefined) {
                    add(`c_${node.id}`, raw, { action: 'jump', nodeId: node.next.true });
                }
            }
            if (node.type === 'wait_until') {
                const raw = node.config.condition?.vision;
                if (typeof raw === 'string' && raw !== '' && node.next.ok !== undefined) {
                    add(`w_${node.id}`, raw, { action: 'jump', nodeId: node.next.ok });
                }
            }
        }
        if (Object.keys(labels).length === 0 && !settings.aiAutoRepair) {
            const fallback = this.aiFallback(request);
            return fallback === undefined ? undefined : { picked: fallback };
        }
        // Keep the classify request compact: list the current node's immediate
        // successors' screens first, then the rest, up to 40 labels.
        const currentNode = document.nodes[request.nodeId];
        const nearby = new Set(currentNode === undefined ? [] : Object.values(currentNode.next));
        const ordered = Object.entries(labels).sort(([a], [b]) => {
            const aNear = targets.get(a)?.action === 'jump' && nearby.has(targets.get(a).nodeId) ? 0 : 1;
            const bNear = targets.get(b)?.action === 'jump' && nearby.has(targets.get(b).nodeId) ? 0 : 1;
            return aNear - bNear;
        });
        const limited = Object.fromEntries(ordered.slice(0, 40));
        let label = '';
        let reason = '';
        let repair;
        try {
            if (settings.aiAutoRepair) {
                const nodeView = current === undefined ? {} : {
                    id: current.id,
                    type: current.type,
                    name: current.name,
                    description: current.description ?? '',
                    config: current.config,
                    next: current.next,
                    verify: current.verify ?? null,
                    precondition: current.precondition ?? null,
                    retry: current.retry,
                };
                const prompt = [
                    'You supervise a paused IP-KVM automation run and may repair its workflow graph so the next run passes this step.',
                    `Paused node (${request.kind}): ${request.nodeId}`,
                    `Pause message: ${request.message}`,
                    `Node JSON: ${JSON.stringify(nodeView).slice(0, 3000)}`,
                    settings.aiAutoDecide
                        ? 'Also pick which screen label matches the CURRENT screenshot so the run can continue; return "unknown" when none matches.'
                        : 'Screen labels are for context only.',
                    'Reply with only a JSON object: {"label": "<candidate key or unknown>", "reason": "<short>", "repair": null | {"reason": "<what you fixed and why>", "ops": [<patch ops>]}}',
                    portableChecks,
                    'Only suggest update_node ops for a separate candidate draft. Each op has id and one of name, verify:{mode:"vision",prompt:"..."}, or config:{context:"..."}. Do not change the action, identity, variables, permissions, route or retry policy. No secrets or templates. Return null for repair if a safe edit is not possible.',
                    '',
                    'Screen labels (for label field):',
                    ...Object.entries(limited).map(([key, text]) => `- ${key}: ${text}`),
                    '- unknown: none of the above',
                ].join('\n');
                const raw = await askVision(this.ctx, {
                    data: snapshot.data,
                    prompt,
                    maxTokens: 1200,
                    ...stageRoute(settings, 'repair', { model: runtime.visionModel, reasoningEffort: runtime.reasoningEffort }),
                    signal: runtime.controller.signal,
                    observation: runtime.run.observation,
                });
                const parsed = parseJsonObject(raw);
                label = typeof parsed?.label === 'string' ? parsed.label.trim() : '';
                reason = typeof parsed?.reason === 'string' ? parsed.reason.slice(0, 400) : raw.slice(0, 300);
                if (parsed !== undefined && parsed.repair !== null && typeof parsed.repair === 'object' && !Array.isArray(parsed.repair)) {
                    const rawRepair = parsed.repair;
                    if (Array.isArray(rawRepair.ops) && rawRepair.ops.length > 0) {
                        repair = {
                            ops: rawRepair.ops,
                            reason: typeof rawRepair.reason === 'string' ? rawRepair.reason : '',
                        };
                    }
                }
            }
            else {
                const verdict = await classifyWithVision(this.ctx, {
                    data: snapshot.data,
                    labels: limited,
                    prompt: `工作流在节点“${current?.name ?? request.nodeId}”暂停：${request.message}。请判断当前屏幕最符合下面哪条描述，并返回对应标签；都不符合返回 unknown。`,
                    ...(runtime.visionModel === undefined ? {} : { model: runtime.visionModel }),
                    ...(runtime.reasoningEffort === undefined ? {} : { reasoningEffort: runtime.reasoningEffort }),
                    signal: runtime.controller.signal,
                    observation: runtime.run.observation,
                });
                label = verdict.label;
                reason = verdict.reason;
            }
            if (!settings.aiAutoDecide) {
                return { ...(repair === undefined ? {} : { repair }) };
            }
            const decision = targets.get(label);
            if (decision !== undefined) {
                const name = decision.action === 'jump' ? document.nodes[decision.nodeId]?.name ?? decision.nodeId : label;
                return { picked: { decision, summary: `跳到「${name}」（${reason}）` }, ...(repair === undefined ? {} : { repair }) };
            }
            this.log(runtime, 'info', `AI 未匹配到已知页面（${label || 'unknown'}：${reason}），采用默认处理`);
        }
        catch (error) {
            this.log(runtime, 'warn', `AI 判断视觉调用失败：${error instanceof Error ? error.message : String(error)}`);
        }
        if (!settings.aiAutoDecide)
            return { ...(repair === undefined ? {} : { repair }) };
        const fallback = this.aiFallback(request);
        return { ...(fallback === undefined ? {} : { picked: fallback }), ...(repair === undefined ? {} : { repair }) };
    }
    aiFallback(request) {
        if (request.kind === 'human' && request.options !== undefined && request.options.length > 0) {
            const option = request.options[0];
            return { decision: { action: 'choose', option: option.name }, summary: `选择默认选项「${option.label ?? option.name}」` };
        }
        if (request.actions.includes('skip'))
            return { decision: { action: 'skip' }, summary: '沿主路径跳过当前节点' };
        if (request.routes !== undefined && request.routes.length > 0) {
            return { decision: { action: 'route', port: request.routes[0] }, summary: `改走出口「${request.routes[0]}」` };
        }
        if (request.actions.includes('retry'))
            return { decision: { action: 'retry' }, summary: '重试当前节点' };
        return undefined;
    }
    async worker(runtime, options) {
        const { run, document } = runtime;
        const state = {
            vars: { ...document.vars },
            inputs: options.inputs,
            visits: {},
            trace: [],
            visionCalls: 0,
            phase: '',
            results: {},
        };
        const host = this.buildHost(runtime, state);
        host.pauseUncertain = true;
        host.canRecheck = !run.route?.fixed && supportsHot(document);
        if (host.canRecheck)
            runtime.captureRepair = async (signal) => {
                signal.throwIfAborted();
                if (state.visionCalls >= document.limits.maxVisionCalls) {
                    throw new StoreError('VISION_BUDGET', '本次视觉调用已达上限。 / Vision budget exhausted.');
                }
                const frame = await host.device.snapshot(signal);
                signal.throwIfAborted();
                run.visionCalls = ++state.visionCalls;
                return frame.data;
            };
        try {
            run.startedAt = Date.now();
            if (!(document.bios !== undefined && options.armBios !== false)) {
                run.status = 'running';
                run.phase = 'running';
            }
            await this.persist(runtime);
            if (document.bios !== undefined && options.armBios !== false) {
                const proceed = await this.biosPhase(runtime);
                if (!proceed)
                    return;
            }
            if (document.bios !== undefined && options.armBios === false) {
                this.log(runtime, 'info', 'BIOS prelude skipped by operator');
            }
            const interpreter = new Interpreter(document, host, state, {
                inputs: options.inputs,
                secretInputs: Object.entries(document.inputs).filter(([, spec]) => spec.type === 'secret').map(([name]) => name),
            });
            const outcome = await interpreter.run(options.startNode);
            if (run.route && outcome.result === 'success') {
                // A fresh, independent observation is required even for a graph that ends unconditionally.
                if (state.visionCalls >= document.limits.maxVisionCalls)
                    throw new Error('Vision budget exhausted before final verification');
                runtime.controller.signal.throwIfAborted();
                run.phase = 'verifying';
                await this.persist(runtime);
                const { data } = await host.device.snapshot();
                const at = Date.now();
                const shot = await host.saveShot('final', data);
                state.visionCalls++;
                const result = await host.vision.check({ data, condition: runtime.finalCondition });
                runtime.controller.signal.throwIfAborted();
                const passed = result.passed && /^\s*(?:PASS\b|通过(?:\s|$))/i.test(result.raw);
                run.route.verification = { passed, at, shot, reason: result.reason };
                if (!passed)
                    throw new Error('Final result not verified: ' + result.reason);
            }
            this.syncState(runtime, state);
            run.status = outcome.result === 'success' ? 'succeeded' : 'failed';
            if (outcome.disposition)
                run.disposition = outcome.disposition;
            run.phase = outcome.result === 'success' ? 'done' : 'failed';
            run.reason = outcome.reason;
            run.outputs = outcome.outputs;
            run.endedAt = Date.now();
            this.log(runtime, outcome.result === 'success' ? 'info' : 'warn', `Workflow ${outcome.result}${outcome.reason === undefined ? '' : `: ${outcome.reason}`}`);
            await this.persist(runtime);
        }
        catch (error) {
            this.syncState(runtime, state);
            if (isAbort(error) || runtime.controller.signal.aborted) {
                run.status = 'aborted';
                run.phase = 'aborted';
                run.reason = 'aborted';
                run.endedAt = Date.now();
                this.log(runtime, 'warn', 'Run aborted');
            }
            else {
                run.status = 'failed';
                run.phase = 'failed';
                if (error instanceof UncertainInput)
                    run.disposition = 'uncertain';
                run.reason = describeError(error);
                run.endedAt = Date.now();
                this.log(runtime, 'error', `Run failed: ${run.reason}`);
            }
            await this.persist(runtime);
        }
        finally {
            // Whatever happened, the target must not be left with a key held down.
            try {
                await host.releaseAll();
            }
            catch {
                // best effort
            }
            runtime.route = undefined;
            runtime.captureRepair = undefined;
            runtime.finished = true;
            runtime.waiter = undefined;
            this.lastRunId = run.id;
        }
    }
    buildHost(runtime, state) {
        const device = runtime.device;
        const client = this.clientFor(device);
        const runId = runtime.run.id;
        // Never carry a candidate across input, operator intervention or a stage boundary.
        const locateCache = new Map();
        async function timed(key, work) {
            const start = Date.now();
            try {
                return await work();
            }
            finally {
                if (runtime.run.observation)
                    runtime.run.observation[key] += Date.now() - start;
            }
        }
        return {
            invalidate: () => locateCache.clear(),
            signal: runtime.controller.signal,
            observation: runtime.run.observation,
            device: {
                ...(client.readText ? {
                    ocrContains: async (hint, signal) => {
                        const supported = (await client.capabilities?.())?.ocr;
                        if (!supported || signal.aborted)
                            return undefined;
                        const text = await client.readText(signal);
                        return text.trim() ? text.includes(hint) : undefined;
                    },
                } : {}),
                snapshot: signal => captureFrame(runtime.run.observation, () => client.snapshot(signal ?? runtime.controller.signal)),
                control: async (events) => {
                    locateCache.clear();
                    if (events.length > 0)
                        await client.control(events, () => runtime.controller.signal.throwIfAborted());
                },
                ...(device.viewMapping === undefined ? {} : { viewMapping: device.viewMapping }),
            },
            vision: {
                check: request => timed('verifyMs', () => verifyWithVision(this.ctx, {
                    data: request.data,
                    condition: request.condition,
                    nextTarget: request.nextTarget,
                    ...(request.context === undefined ? {} : { context: request.context }),
                    ...(runtime.visionModel === undefined ? {} : { model: runtime.visionModel }),
                    ...(runtime.reasoningEffort === undefined ? {} : { reasoningEffort: runtime.reasoningEffort }),
                    signal: runtime.controller.signal,
                    observation: runtime.run.observation,
                })),
                classify: request => timed('stateMs', () => classifyWithVision(this.ctx, {
                    targets: request.targets, fields: request.fields, strict: request.strict,
                    data: request.data,
                    labels: request.labels,
                    ...(request.prompt === undefined ? {} : { prompt: request.prompt }),
                    ...(runtime.visionModel === undefined ? {} : { model: runtime.visionModel }),
                    ...(runtime.reasoningEffort === undefined ? {} : { reasoningEffort: runtime.reasoningEffort }),
                    signal: runtime.controller.signal,
                    observation: runtime.run.observation,
                })),
                extract: async (request) => extractWithVision(this.ctx, {
                    data: request.data,
                    fields: request.fields,
                    prompt: request.prompt,
                    ...(runtime.visionModel === undefined ? {} : { model: runtime.visionModel }),
                    ...(runtime.reasoningEffort === undefined ? {} : { reasoningEffort: runtime.reasoningEffort }),
                    signal: runtime.controller.signal,
                    observation: runtime.run.observation,
                }),
                confirmPoint: request => timed('locateMs', () => confirmPointWithVision(this.ctx, {
                    ...request, model: runtime.visionModel, reasoningEffort: runtime.reasoningEffort,
                    signal: runtime.controller.signal, observation: runtime.run.observation,
                })),
                locate: request => timed(request.focus ? 'focusMs' : 'locateMs', async () => {
                    const key = `${sha256(request.data)}|${JSON.stringify([
                        request.target, request.context ?? '', request.navigation === true, request.focus === true,
                        request.scrollArea ?? '', request.correction ?? '',
                    ])}`;
                    const cached = request.focus ? undefined : locateCache.get(key);
                    if (cached !== undefined)
                        return cached;
                    const located = await locateWithVision(this.ctx, {
                        correction: request.correction, navigation: request.navigation, focus: request.focus, scrollArea: request.scrollArea,
                        data: request.data,
                        target: request.target,
                        ...(request.context === undefined ? {} : { context: request.context }),
                        ...(runtime.visionModel === undefined ? {} : { model: runtime.visionModel }),
                        ...(runtime.reasoningEffort === undefined ? {} : { reasoningEffort: runtime.reasoningEffort }),
                        signal: runtime.controller.signal,
                        observation: runtime.run.observation,
                    });
                    // Only a positive location is memoized. Negative/ambiguous answers
                    // may be repeated after an operator repairs the workflow or its
                    // conditions on the same frame, where a fresh look is expected.
                    if (!request.focus && located.found && !located.ambiguous) {
                        if (locateCache.size >= 64) {
                            const oldest = locateCache.keys().next().value;
                            if (oldest !== undefined)
                                locateCache.delete(oldest);
                        }
                        locateCache.set(key, located);
                    }
                    return located;
                }),
            },
            saveShot: async (tag, data) => {
                const rel = await this.store.saveRunShot(runId, data, tag);
                return `runs/${runId}/${rel}`;
            },
            readAsset: async (workflowId, relative) => runtime.route
                ? routeImage(runtime.route, workflowId === runtime.document.id ? runtime.route.root : workflowId, relative)
                : this.store.readWorkflowAsset(workflowId, relative),
            loadSubflow: async (id) => runtime.route ? strictDocument(runtime.route, id) : this.store.loadFlow(id),
            log: (level, message) => this.log(runtime, level, message),
            flush: async () => {
                this.syncState(runtime, state);
                await this.persist(runtime);
            },
            pauseRequested: () => !!runtime.run.pauseRequested,
            decide: (request, flow) => this.requestDecision(runtime, request, flow),
            sleep: ms => waitLocally(runtime.run.observation, () => sleep(ms, runtime.controller.signal)),
            releaseAll: async () => {
                try {
                    await client.control(releaseEvents());
                }
                catch {
                    // Releasing is best effort; the run is already stopping.
                }
            },
        };
    }
    /**
     * Run one node against the live target without starting a full run, so an
     * author can check a vision prompt or a click before wiring the graph.
     * @param workflowId - workflow the node belongs to.
     * @param nodeId - node to execute.
     * @param deviceId - optional device override.
     * @returns the node's ports, reason and saved frames.
     */
    async nodeTest(workflowId, nodeId, deviceId) {
        if (this.activeRun() !== undefined) {
            throw new StoreError('RUN_ACTIVE', 'finish or abort the active run before testing single nodes');
        }
        const document = await this.store.loadFlow(workflowId);
        const node = document.nodes[nodeId];
        if (node === undefined)
            throw new StoreError('NODE_NOT_FOUND', `node ${JSON.stringify(nodeId)} does not exist in ${workflowId}`);
        const device = this.store.getDevice(deviceId ?? document.deviceId);
        const testId = `test-${Date.now().toString(36)}`;
        // Route every port at a synthetic end node so the interpreter stops after
        // this one node instead of pausing at an unconnected port.
        const stopId = 'test-end';
        const testNode = { ...node, next: Object.fromEntries(Object.keys(node.next).map(port => [port, stopId])) };
        if (Object.keys(testNode.next).length === 0)
            testNode.next = { next: stopId };
        const documentForTest = {
            ...document,
            start: nodeId,
            nodes: {
                ...document.nodes,
                [nodeId]: testNode,
                [stopId]: { id: stopId, type: 'end', name: 'Test end', config: { result: 'success' }, next: {}, retry: { times: 0, delayMs: 0 }, maxVisits: 1 },
            },
        };
        const state = {
            vars: { ...document.vars },
            inputs: {},
            visits: {},
            trace: [],
            visionCalls: 0,
            phase: '',
            results: {},
        };
        const controller = new AbortController();
        const testSettings = await this.store.getSettings();
        const { model: testModel, reasoningEffort: testEffort } = executionRoute(testSettings, document.visionModel);
        const runtime = {
            run: {
                id: testId,
                observation: observationStats(),
                workflowId: document.id,
                workflowName: document.name,
                deviceId: device.id,
                status: 'running',
                phase: `test ${nodeId}`,
                createdAt: Date.now(),
                updatedAt: Date.now(),
                currentStepIndex: 0,
                steps: [],
                log: [],
            },
            document: documentForTest,
            device,
            ...(testModel === undefined ? {} : { visionModel: testModel }),
            ...(testEffort === undefined ? {} : { reasoningEffort: testEffort }),
            controller,
            finished: false,
        };
        const host = this.buildHost(runtime, state);
        // A single-node test must never block the caller on a human decision.
        const decider = host.decide;
        host.decide = async (request) => {
            if (request.operatorOnly)
                throw new Error(request.message);
            this.log(runtime, 'warn', `node test paused: ${request.message}`);
            return { action: 'finish' };
        };
        const interpreter = new Interpreter(documentForTest, host, state, {
            secretInputs: Object.entries(document.inputs).filter(([, spec]) => spec.type === 'secret').map(([name]) => name),
        });
        const started = Date.now();
        let outcome;
        const release = this.controls.acquire(device.id, 'test');
        let entry;
        try {
            outcome = await interpreter.run();
            entry = state.trace.find(item => item.nodeId === nodeId);
            // The synthetic end always succeeds, even when the tested node took its error port.
            runtime.run.status = outcome.result === 'success' && entry?.status !== 'failed' ? 'succeeded' : 'failed';
            runtime.run.reason = entry?.reason ?? outcome.reason;
        }
        catch (error) {
            if (error instanceof UncertainInput)
                runtime.run.disposition = 'uncertain';
            runtime.run.status = isAbort(error) ? 'aborted' : 'failed';
            runtime.run.reason = describeError(error);
            throw error;
        }
        finally {
            host.decide = decider;
            runtime.finished = true;
            try {
                await host.releaseAll();
            }
            catch {
                // best effort
            }
            finally {
                release();
            }
            this.syncState(runtime, state);
            runtime.run.currentNodeId = nodeId;
            runtime.run.phase = `test ${nodeId}`;
            runtime.run.endedAt = Date.now();
            await this.persist(runtime);
        }
        return {
            nodeId,
            ...(entry?.port === undefined ? {} : { port: entry.port }),
            ...(entry?.reason === undefined ? {} : { reason: entry.reason }),
            ...(entry?.output === undefined ? {} : { output: entry.output }),
            ...(entry?.before === undefined ? {} : { before: entry.before }),
            ...(entry?.after === undefined ? {} : { after: entry.after }),
            durationMs: Date.now() - started,
            visionCalls: state.visionCalls,
            observation: runtime.run.observation,
            ...(entry === undefined ? { reason: outcome.reason ?? 'the node produced no trace entry' } : {}),
        };
    }
    async biosPhase(runtime) {
        const { run, document, device } = runtime;
        const bios = document.bios ?? { hotkey: 'F2', intervalMs: 1200, timeoutSec: 180, requireConfirm: false, settleSec: 2 };
        const hotkey = bios.hotkey?.trim() || 'F2';
        const intervalMs = Math.max(300, bios.intervalMs ?? 1200);
        const timeoutSec = Math.max(5, bios.timeoutSec ?? 180);
        const requireConfirm = bios.requireConfirm ?? false;
        const settleSec = Math.max(0, bios.settleSec ?? 2);
        run.status = 'armed';
        run.phase = 'bios: waiting for power';
        run.bios = {
            hotkey,
            intervalMs,
            timeoutSec,
            requireConfirm,
            armedAt: Date.now(),
        };
        this.log(runtime, 'info', `BIOS prelude armed: tapping ${hotkey} every ${intervalMs}ms, waiting up to ${timeoutSec}s for the target power button`);
        await this.persist(runtime);
        while (true) {
            if (runtime.controller.signal.aborted)
                throw Object.assign(new Error('aborted'), { name: 'AbortError' });
            const started = Date.now();
            let nextTap = 0;
            let lastPoll = 0;
            let detected = false;
            while (Date.now() - started < timeoutSec * 1000) {
                if (runtime.controller.signal.aborted)
                    throw Object.assign(new Error('aborted'), { name: 'AbortError' });
                if (runtime.run.pauseRequested) {
                    await this.pauseForOperator(runtime);
                    if (runtime.controller.signal.aborted)
                        return false;
                    run.status = 'armed';
                    run.phase = 'bios: waiting for power';
                    run.awaiting = undefined;
                    await this.persist(runtime);
                    nextTap = 0;
                    lastPoll = 0;
                    continue;
                }
                if (Date.now() >= nextTap) {
                    try {
                        await this.clientFor(device).control(keyTap(hotkey), () => runtime.controller.signal.throwIfAborted());
                        this.log(runtime, 'info', `Injected ${hotkey} while waiting for power`);
                    }
                    catch (error) {
                        this.log(runtime, 'warn', `Hotkey injection failed: ${describeError(error)}`);
                    }
                    nextTap = Date.now() + intervalMs;
                }
                if (Date.now() - lastPoll >= 1000) {
                    lastPoll = Date.now();
                    try {
                        const snapshot = await captureFrame(run.observation, () => this.clientFor(device).snapshot(runtime.controller.signal));
                        const facts = imageFacts(snapshot.data);
                        const rel = await this.store.saveRunShot(run.id, snapshot.data, 'bios');
                        run.bios.baseline = `runs/${run.id}/${rel}`;
                        run.bios.detectedAt = Date.now();
                        this.log(runtime, 'info', `Video signal detected after power-on (${facts.width}x${facts.height}); BIOS prelude complete`);
                        detected = true;
                        break;
                    }
                    catch (error) {
                        if (!(error instanceof LinkrError) || !error.code.startsWith('SNAPSHOT')) {
                            this.log(runtime, 'warn', `Waiting for video signal: ${describeError(error)}`);
                        }
                    }
                }
                await waitLocally(run.observation, () => sleep(200, runtime.controller.signal));
            }
            if (!detected) {
                const decision = await this.requestDecision(runtime, {
                    nodeId: '',
                    kind: 'failure',
                    message: `BIOS prelude timed out after ${timeoutSec}s without a video signal. Power on the target, check HDMI/USB, then retry or abort.`,
                    actions: ['retry', 'abort'],
                });
                if (decision.action === 'abort')
                    throw Object.assign(new Error('aborted'), { name: 'AbortError' });
                run.status = 'armed';
                run.phase = 'bios: waiting for power';
                run.reason = undefined;
                await this.persist(runtime);
                continue;
            }
            if (settleSec > 0)
                await waitLocally(run.observation, () => sleep(settleSec * 1000, runtime.controller.signal));
            if (requireConfirm) {
                runtime.run.status = 'paused';
                runtime.run.phase = 'bios: confirm';
                runtime.run.awaiting = {
                    kind: 'bios_confirm',
                    message: 'Video signal detected. Confirm that the target is in BIOS to continue, or abort.',
                    actions: ['confirm_bios', 'abort'],
                };
                this.log(runtime, 'info', 'Waiting for operator confirmation that BIOS is visible');
                await this.persist(runtime);
                const decision = await new Promise(resolve => {
                    runtime.waiter = resolve;
                    // Both control('abort') and dispose() settle runtime.waiter. Keeping a
                    // second abort listener per hot pause would retain every past waiter.
                });
                runtime.run.awaiting = undefined;
                runtime.waiter = undefined;
                if (decision.action === 'abort')
                    throw Object.assign(new Error('aborted'), { name: 'AbortError' });
            }
            run.status = 'running';
            run.phase = 'bios: entered';
            await this.persist(runtime);
            return true;
        }
    }
    async pauseForOperator(runtime) {
        runtime.run.pauseRequested = false;
        const decision = await this.requestDecision(runtime, {
            nodeId: runtime.run.currentNodeId ?? '',
            kind: 'failure',
            message: 'Paused by operator. Resume to continue, or abort the run.',
            actions: ['resume', 'abort'],
        });
        runtime.run.awaiting = undefined;
        if (decision.action === 'abort') {
            runtime.run.status = 'aborted';
            throw Object.assign(new Error('aborted'), { name: 'AbortError' });
        }
        runtime.run.status = 'running';
        runtime.run.phase = 'running';
        runtime.run.reason = undefined;
        await this.persist(runtime);
    }
}
