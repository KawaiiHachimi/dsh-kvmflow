/**
 * The run supervisor: one active run at a time, the BIOS prelude, the pause
 * protocol, and the run record the panel reads.
 *
 * Execution itself lives in `flow/interp.ts`; this file owns everything that
 * touches the store, the device client, DSH's model, and the human.
 */
import { LinkrError, keyTap, } from './linkr.js';
import { captureFrame, observationStats, waitLocally } from './observation.js';
import { imageFacts } from './image.js';
import { askVision, classifyWithVision, extractWithVision, locateWithVision, parseJsonObject, verifyWithVision } from './model.js';
import { StoreError } from './store.js';
import { analyzeFlow, hasErrors } from './flow/graph.js';
import { isDeepStrictEqual } from 'node:util';
import { fingerprint, isFixed, routeImage, snapshotRoute, strictDocument } from './flow/route.js';
import { flowToYaml } from './flow/normalize.js';
import { applyPatch, PATCH_OPS_HELP } from './flow/patch.js';
import { Interpreter, releaseEvents } from './flow/interp.js';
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
    /** Last inputs per workflow, kept in memory so a rerun can prefill without storing secrets on disk. */
    lastInputs = new Map();
    lastRunId;
    constructor(deps) {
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
    async latestRun() {
        const active = this.activeRun();
        if (active !== undefined)
            return active;
        if (this.lastRunId !== undefined) {
            try {
                return await this.store.getRun(this.lastRunId);
            }
            catch {
                return undefined;
            }
        }
        return undefined;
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
            ...(route ? { route: { digest: fingerprint(route), expected: route.expected, fixed: !!fixed } } : {}),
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
        const visionModel = options.visionModel ?? (document.visionModel === undefined ? undefined : { ...document.visionModel }) ?? (settings.defaultModel === undefined ? undefined : { ...settings.defaultModel });
        const reasoningEffort = settings.reasoningEffort !== undefined && settings.reasoningEffort !== '' ? settings.reasoningEffort : undefined;
        const runtime = {
            route, finalCondition,
            run,
            document,
            device,
            ...(visionModel === undefined ? {} : { visionModel }),
            ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
            controller: new AbortController(),
            pauseRequested: false,
            finished: false,
        };
        const release = this.controls.acquire(device.id, 'run', () => runtime.run.status === 'paused' && !!runtime.waiter && (!route || runtime.run.awaiting?.kind === 'human'));
        this.lastInputs.set(document.id, { ...inputs.values });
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
    /** Inputs of the latest run of a workflow, including secrets, held only in memory. */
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
            runtime.pauseRequested = true;
            await this.persist(runtime);
            return runtime.run;
        }
        const waiter = runtime.waiter;
        if (waiter === undefined) {
            throw new StoreError('RUN_NOT_WAITING', `run ${JSON.stringify(runId)} is not waiting for a decision`);
        }
        const awaiting = runtime.run.awaiting;
        if (runtime.route && !(action === 'choose' && awaiting?.kind === 'human' && awaiting.options?.some(item => item.name === options.option)) &&
            !((action === 'resume' || action === 'confirm_bios') && awaiting?.actions.includes(action))) {
            throw new StoreError('STRICT_ROUTE', 'Strict replay allows only the approved human choices, resume after pause, or abort.');
        }
        const decision = this.toDecision(action, options, awaiting);
        if (action === 'jump' && !runtime.run.awaiting?.jumpTargets?.some(target => target.id === options.nodeId)) {
            throw new StoreError('NODE_NOT_FOUND', `jump target ${JSON.stringify(options.nodeId ?? '')} is unavailable at this pause`);
        }
        if (runtime.autoTimer !== undefined)
            clearTimeout(runtime.autoTimer);
        runtime.autoTimer = undefined;
        runtime.waiter = undefined;
        runtime.pauseRequested = false;
        runtime.run.awaiting = undefined;
        runtime.run.reason = undefined;
        if (runtime.run.status === 'paused') {
            runtime.run.status = 'running';
            runtime.run.phase = 'running';
        }
        waiter(decision);
        await this.persist(runtime);
        return runtime.run;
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
        const seek = run.trace[run.trace.length - 1];
        if (seek !== undefined) {
            const node = run.steps.find(step => step.id === seek.nodeId);
            if (node !== undefined) {
                if (seek.before !== undefined)
                    node.before = seek.before;
                if (seek.after !== undefined)
                    node.after = seek.after;
                if (seek.reason !== undefined)
                    node.verify = { mode: 'vision', passed: seek.status === 'ok', reason: seek.reason };
            }
        }
        run.currentStepIndex = Math.max(0, run.steps.findIndex(step => step.id === run.currentNodeId));
    }
    async requestDecision(runtime, request, flow) {
        if (runtime.controller.signal.aborted)
            return { action: 'abort' };
        const kind = request.kind === 'human' ? 'human' : request.kind === 'unrouted' ? 'unrouted' : 'failure';
        runtime.run.status = 'paused';
        runtime.run.phase = request.kind === 'human' ? 'awaiting operator' : 'awaiting intervention';
        runtime.run.reason = request.message;
        runtime.run.awaiting = {
            kind,
            message: request.message,
            nodeId: request.nodeId,
            actions: runtime.route ? request.actions.filter(action => ['resume', 'abort'].includes(action)) : request.actions,
            ...(flow && !runtime.route ? { jumpTargets: Object.values(flow.nodes).map(({ id, name }) => ({ id, name })) } : {}),
            ...(runtime.route || request.routes === undefined || request.routes.length === 0 ? {} : { routes: request.routes }),
            ...(request.options === undefined || request.options.length === 0 ? {} : { options: request.options }),
        };
        this.log(runtime, 'warn', request.message);
        await this.persist(runtime);
        const settings = await this.store.getSettings();
        return new Promise(resolve => {
            if (runtime.controller.signal.aborted) {
                resolve({ action: 'abort' });
                return;
            }
            runtime.waiter = resolve;
            if (!runtime.route && flow && (settings.aiAutoDecide || settings.aiAutoRepair)) {
                runtime.autoTimer = setTimeout(() => {
                    runtime.autoTimer = undefined;
                    void this.autoDecide(runtime, request, flow, resolve).catch(error => {
                        this.log(runtime, 'warn', `AI 自动判断失败：${error instanceof Error ? error.message : String(error)}`);
                    });
                }, settings.aiDecideAfterSec * 1000);
            }
            runtime.controller.signal.addEventListener('abort', () => resolve({ action: 'abort' }), { once: true });
        });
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
        if (runtime.finished || runtime.waiter !== waiter)
            return;
        let repaired = false;
        if (settings.aiAutoRepair && supervised?.repair !== undefined) {
            repaired = await this.applyRepair(runtime, request, flow, supervised.repair);
            if (runtime.finished || runtime.waiter !== waiter)
                return;
        }
        let picked = supervised?.picked;
        if (!settings.aiAutoDecide) {
            if (repaired && request.kind !== 'human') {
                picked = request.actions.includes('retry') ? { decision: { action: 'retry' }, summary: '重试修复后的节点' } : this.aiFallback(request);
            }
            else if (!repaired) {
                this.log(runtime, 'info', 'AI 未修改工作流，继续等待人工处理');
                return;
            }
            else {
                picked = undefined;
            }
        }
        if (picked === undefined) {
            if (repaired) {
                this.log(runtime, 'info', 'AI 已修复并保存工作流，等待人工选择下一步');
                await this.persist(runtime);
                return;
            }
            this.log(runtime, 'warn', 'AI 无法从画面判断下一步，继续等待人工处理');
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
    /** Validate and apply an AI patch to the live workflow document, then persist it. */
    async applyRepair(runtime, request, flow, repair) {
        try {
            if (!Array.isArray(repair.ops) || repair.ops.length === 0 || repair.ops.length > 10) {
                this.log(runtime, 'warn', 'AI 修复未包含有效的修改操作，已忽略');
                return false;
            }
            const pending = runtime.waiter;
            const saved = await this.store.loadFlow(flow.id);
            if (runtime.waiter !== pending || runtime.controller.signal.aborted)
                return false;
            if (!isDeepStrictEqual(flowToYaml(saved), flowToYaml(flow))) {
                this.log(runtime, 'warn', '工作流已在运行期间被修改，保留已保存的版本');
                return false;
            }
            const { document: next, issues } = applyPatch(flow, repair.ops);
            const problems = [
                ...issues.map(issue => `${issue.path}: ${issue.message}`),
                ...analyzeFlow(next).filter(issue => issue.severity === 'error').map(issue => `${issue.path}: ${issue.message}`),
            ];
            if (problems.length > 0) {
                this.log(runtime, 'warn', `AI 修复会使工作流失效，已忽略：${problems.slice(0, 3).join('; ')}`);
                return false;
            }
            // Mutate in place so the running interpreter (which holds the same
            // document reference) sees the repaired nodes on its next step.
            await this.store.saveFlow(next);
            const target = flow;
            for (const key of Object.keys(target))
                delete target[key];
            Object.assign(target, next);
            const summary = repair.reason.trim() !== '' ? repair.reason.trim().slice(0, 600) : `修改 ${repair.ops.length} 处节点配置`;
            runtime.run.repairs = [...(runtime.run.repairs ?? []), { at: Date.now(), workflowId: flow.id, nodeId: request.nodeId, summary, ops: repair.ops }];
            if (flow === runtime.document)
                this.syncDocumentSteps(runtime);
            this.log(runtime, 'info', `AI 已修复并保存工作流：${summary}`);
            await this.persist(runtime);
            return true;
        }
        catch (error) {
            this.log(runtime, 'warn', `AI 修复工作流失败：${error instanceof Error ? error.message : String(error)}`);
            return false;
        }
    }
    /** Keep run.steps in step with nodes added or renamed by a repair. */
    syncDocumentSteps(runtime) {
        const byId = new Map(runtime.run.steps.map(step => [step.id, step]));
        for (const node of Object.values(runtime.document.nodes)) {
            const existing = byId.get(node.id);
            if (existing !== undefined) {
                existing.name = node.name;
                existing.type = node.type;
                continue;
            }
            const step = { index: runtime.run.steps.length, id: node.id, name: node.name, type: node.type, status: 'pending', attempts: 0 };
            runtime.run.steps.push(step);
            byId.set(node.id, step);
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
                    'Repair rules: only fix the root cause so this step/next run succeeds (e.g. correct a verify/precondition prompt that names the wrong UI text, fix a wrong coordinate, add/adjust a verify, raise retry/timeoutSec, connect or redirect a next/error port, add a skip/continue node after node). Use 1-6 ops. Never put secrets or literal passwords in ops. Return repair: null if the workflow needs no change.',
                    'Patch ops (JSON arrays of these objects):',
                    PATCH_OPS_HELP,
                    '',
                    'Screen labels (for label field):',
                    ...Object.entries(limited).map(([key, text]) => `- ${key}: ${text}`),
                    '- unknown: none of the above',
                ].join('\n');
                const raw = await askVision(this.ctx, {
                    data: snapshot.data,
                    prompt,
                    maxTokens: 1200,
                    ...(runtime.visionModel === undefined ? {} : { model: runtime.visionModel }),
                    ...(runtime.reasoningEffort === undefined ? {} : { reasoningEffort: runtime.reasoningEffort }),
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
            runtime.finished = true;
            runtime.waiter = undefined;
            this.lastRunId = run.id;
        }
    }
    buildHost(runtime, state) {
        const device = runtime.device;
        const client = this.clientFor(device);
        const runId = runtime.run.id;
        return {
            signal: runtime.controller.signal,
            observation: runtime.run.observation,
            device: {
                snapshot: signal => captureFrame(runtime.run.observation, () => client.snapshot(signal ?? runtime.controller.signal)),
                control: async (events) => {
                    if (events.length > 0)
                        await client.control(events, () => runtime.controller.signal.throwIfAborted());
                },
                ...(device.viewMapping === undefined ? {} : { viewMapping: device.viewMapping }),
            },
            vision: {
                check: async (request) => verifyWithVision(this.ctx, {
                    data: request.data,
                    condition: request.condition,
                    ...(request.context === undefined ? {} : { context: request.context }),
                    ...(runtime.visionModel === undefined ? {} : { model: runtime.visionModel }),
                    ...(runtime.reasoningEffort === undefined ? {} : { reasoningEffort: runtime.reasoningEffort }),
                    signal: runtime.controller.signal,
                    observation: runtime.run.observation,
                }),
                classify: async (request) => classifyWithVision(this.ctx, {
                    data: request.data,
                    labels: request.labels,
                    ...(request.prompt === undefined ? {} : { prompt: request.prompt }),
                    ...(runtime.visionModel === undefined ? {} : { model: runtime.visionModel }),
                    ...(runtime.reasoningEffort === undefined ? {} : { reasoningEffort: runtime.reasoningEffort }),
                    signal: runtime.controller.signal,
                    observation: runtime.run.observation,
                }),
                extract: async (request) => extractWithVision(this.ctx, {
                    data: request.data,
                    fields: request.fields,
                    prompt: request.prompt,
                    ...(runtime.visionModel === undefined ? {} : { model: runtime.visionModel }),
                    ...(runtime.reasoningEffort === undefined ? {} : { reasoningEffort: runtime.reasoningEffort }),
                    signal: runtime.controller.signal,
                    observation: runtime.run.observation,
                }),
                locate: async (request) => locateWithVision(this.ctx, {
                    data: request.data,
                    target: request.target,
                    ...(request.context === undefined ? {} : { context: request.context }),
                    ...(runtime.visionModel === undefined ? {} : { model: runtime.visionModel }),
                    ...(runtime.reasoningEffort === undefined ? {} : { reasoningEffort: runtime.reasoningEffort }),
                    signal: runtime.controller.signal,
                    observation: runtime.run.observation,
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
        const testModel = document.visionModel === undefined ? (testSettings.defaultModel === undefined ? undefined : { ...testSettings.defaultModel }) : { ...document.visionModel };
        const testEffort = testSettings.reasoningEffort !== undefined && testSettings.reasoningEffort !== '' ? testSettings.reasoningEffort : undefined;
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
            pauseRequested: false,
            finished: false,
        };
        const host = this.buildHost(runtime, state);
        // A single-node test must never block the caller on a human decision.
        const decider = host.decide;
        host.decide = async (request) => {
            this.log(runtime, 'warn', `node test paused: ${request.message}`);
            return { action: 'finish' };
        };
        const interpreter = new Interpreter(documentForTest, host, state, {
            secretInputs: Object.entries(document.inputs).filter(([, spec]) => spec.type === 'secret').map(([name]) => name),
        });
        const started = Date.now();
        let outcome;
        const release = this.controls.acquire(device.id, 'test');
        try {
            outcome = await interpreter.run();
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
        }
        const entry = state.trace.find(item => item.nodeId === nodeId);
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
                if (runtime.pauseRequested) {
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
                    runtime.controller.signal.addEventListener('abort', () => resolve({ action: 'abort' }), { once: true });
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
        runtime.pauseRequested = false;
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
