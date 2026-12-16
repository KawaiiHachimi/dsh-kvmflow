/**
 * The graph interpreter: walks a document one node at a time, records every
 * visit, and hands control back to a human when the graph or the target cannot
 * decide.
 *
 * The interpreter owns execution semantics only. Snapshots, HID, vision calls,
 * persistence and the pause protocol arrive through `InterpreterHost`, so the
 * whole engine is testable with a fake device and no DSH context.
 */
import { groundClick, stillCurrent, hasPointerPress, locatorId, TargetUnavailable } from './target.js';
import { UncertainInput } from '../device.js';
import { RECHECK_MS, visuallySimilar } from '../similarity.js';
import { observe } from '../observation.js';
import { sha256 } from '../image.js';
import { FULL_FRAME } from '../view.js';
import { actionEvents, describeAction, releaseAllEvents } from './actions.js';
import { deepRender, evaluateExpression, evaluateTruth, parseExpression, parseTemplate } from './expr.js';
import { isActionType, portsForNode } from './schema.js';
import { normalizeCondition } from './normalize.js';
/** Conditions live in configs in their YAML shape; templates are already rendered. */
function toCondition(value, path) {
    return normalizeCondition(value, path);
}
const MAX_DEPTH = 4;
const MAX_TRACE = 500;
class VisionBudgetExceeded extends Error {
}
/** Thrown for a node-level failure that the retry policy should see. */
class NodeFailure extends Error {
    nodeId;
    /** Run-shot path of the screen that failed the check, when there was one. */
    frame;
    constructor(nodeId, message, frame) {
        super(message);
        this.name = 'NodeFailure';
        this.nodeId = nodeId;
        this.frame = frame;
    }
}
function aborted() {
    const error = new Error('aborted');
    error.name = 'AbortError';
    return error;
}
function maskSecrets(values, secretNames) {
    const out = {};
    for (const [key, value] of Object.entries(values)) {
        out[key] = secretNames.includes(key) ? '***' : value;
    }
    return out;
}
export class Interpreter {
    document;
    originalStep;
    dispatch = 'none';
    host;
    state;
    depth;
    locations = new Map();
    secretInputs;
    loops = new Map();
    bodySets = new Map();
    visionCache = new Map();
    classifyCache = new Map();
    lastInputAt;
    suggested;
    /** Node whose output `last` refers to: the node that ran before the current one. */
    lastNodeId;
    constructor(document, host, state, options = {}) {
        this.document = document;
        this.host = host;
        this.state = state;
        this.depth = options.depth ?? 0;
        this.secretInputs = options.secretInputs ?? [];
        if (options.inputs !== undefined)
            this.state.inputs = { ...options.inputs };
        this.indexLoops(document);
    }
    indexLoops(document) {
        this.bodySets.clear();
        for (const node of Object.values(document.nodes)) {
            if (node.type !== 'loop')
                continue;
            const body = new Set();
            const first = node.next.body;
            if (first === undefined)
                continue;
            const queue = [first];
            while (queue.length > 0) {
                const id = queue.shift();
                if (body.has(id) || id === node.id || !Object.hasOwn(document.nodes, id))
                    continue;
                body.add(id);
                for (const target of Object.values(document.nodes[id].next))
                    queue.push(target);
            }
            this.bodySets.set(node.id, body);
        }
    }
    clearObservations() {
        this.visionCache.clear();
        this.classifyCache.clear();
        this.suggested = undefined;
        this.state.lastFrameHash = undefined;
        this.lastInputAt = undefined;
        // Preserve the locator's intent, never reuse a previously grounded point.
        for (const located of this.locations.values())
            located.hash = '';
    }
    adopt(change) {
        // The old selector still anchors point confirmation. A superseded
        // postcondition must not be sent back to the screen verifier.
        this.originalStep = change.automatic && change.mode === 'before' ? this.document.nodes[change.entry] : undefined;
        this.document = change.document;
        this.indexLoops(change.document);
        this.clearObservations();
    }
    async sendInput(events) {
        this.dispatch = 'pending';
        await this.host.device.control(events);
        this.dispatch = 'sent';
        this.lastInputAt = Date.now();
    }
    /** The document this interpreter walks. */
    get flow() {
        return this.document;
    }
    /**
     * Run the graph from its start node.
     * @param startNode - optional node id to begin at instead of the document start.
     * @returns the terminal result.
     */
    async run(startNode) {
        if (startNode !== undefined && this.document.nodes[startNode] === undefined) {
            throw new Error(`start node ${JSON.stringify(startNode)} does not exist`);
        }
        let current = startNode ?? this.document.start;
        let previous;
        let iterations = 0;
        let verifyOnly = false;
        // Time spent waiting for a human does not count against the budget.
        const deadline = { at: Date.now() + this.document.limits.timeoutSec * 1000 };
        const decide = this.host.decide.bind(this.host);
        this.host = {
            ...this.host,
            decide: async (request, flow = this.document) => {
                const paused = Date.now();
                try {
                    return await decide(request, flow);
                }
                finally {
                    deadline.at += Date.now() - paused;
                }
            },
        };
        while (current !== undefined) {
            if (this.host.signal.aborted)
                throw aborted();
            if (Date.now() > deadline.at) {
                throw new Error(`stopped after ${this.document.limits.timeoutSec}s of execution; raise limits.timeoutSec for a longer flow`);
            }
            const node = this.document.nodes[current];
            if (node === undefined) {
                throw new Error(`node ${JSON.stringify(current)} does not exist`);
            }
            if (!verifyOnly && this.host.pauseRequested?.()) {
                this.state.currentNodeId = current;
                this.state.phase = node.name || node.type;
                await this.host.flush();
                const decision = await this.host.decide({
                    kind: 'human', nodeId: current, operatorOnly: true, actions: ['resume', 'abort'],
                    message: '已在下一步开始前暂停。 / Paused before the next step.',
                    checkpoint: { mode: 'before' },
                });
                if (decision.action === 'abort')
                    throw aborted();
                this.clearObservations();
                if (decision.action === 'hot') {
                    this.adopt(decision);
                    current = decision.entry;
                    continue;
                }
            }
            iterations += 1;
            if (iterations > this.document.limits.maxNodeVisits) {
                throw new Error(`stopped after ${this.document.limits.maxNodeVisits} node visits; raise limits.maxNodeVisits for a longer flow`);
            }
            const visit = (this.state.visits[current] ?? 0) + 1;
            // A loop node is re-entered once per iteration and bounds itself with
            // maxIterations; the document-wide visit limit still applies to it.
            if (visit > node.maxVisits && node.type !== 'loop') {
                const outcome = await this.failOverBudget(node, visit);
                if (outcome.result !== undefined)
                    return outcome.result;
                previous = current;
                current = outcome.next;
                continue;
            }
            this.state.visits[current] = visit;
            this.state.currentNodeId = current;
            this.state.phase = node.name !== '' ? node.name : node.type;
            this.bumpResult(current, { visits: visit, status: 'running' });
            await this.host.flush();
            const started = Date.now();
            this.dispatch = verifyOnly ? 'sent' : 'none';
            const outcome = await this.runWithRetries(node, previous, verifyOnly);
            if (outcome.hot) {
                // The blocked visit did not complete. Keep the global iteration and
                // vision budgets, but don't consume a second visit to a one-shot node.
                this.state.visits[current]--;
                this.bumpResult(current, { visits: visit - 1, status: 'pending' });
                this.adopt(outcome.hot);
                current = outcome.hot.entry;
                verifyOnly = outcome.hot.mode === 'verify';
                continue;
            }
            this.originalStep = undefined;
            verifyOnly = false;
            const elapsed = Date.now() - started;
            this.lastNodeId = current;
            if (outcome.end !== undefined) {
                this.recordVisit(node, outcome.port ?? '', Date.now(), elapsed, outcome);
                await this.host.flush();
                return outcome.end;
            }
            this.bumpResult(current, {
                output: outcome.output,
                port: outcome.port,
                status: outcome.port === 'error' ? 'failed' : 'passed',
            });
            this.recordVisit(node, outcome.port ?? '', Date.now(), elapsed, outcome);
            const target = outcome.jump ?? node.next[outcome.port ?? ''];
            if (target === undefined) {
                const routed = await this.pauseForRoute(node, outcome);
                if (routed.end !== undefined)
                    return routed.end;
                previous = current;
                current = routed.next;
                await this.host.flush();
                continue;
            }
            previous = current;
            current = target;
            await this.host.flush();
        }
        // Walking off the graph is not a success: an `end` node decides the result.
        return { result: 'failure', reason: 'the flow ran out of connections; add an end node' };
    }
    bumpResult(nodeId, patch) {
        const current = this.state.results[nodeId] ?? { visits: 0, status: 'pending' };
        this.state.results[nodeId] = {
            ...current,
            ...(patch.output === undefined ? {} : { output: patch.output }),
            ...(patch.visits === undefined ? {} : { visits: patch.visits }),
            ...(patch.port === undefined ? {} : { port: patch.port }),
            ...(patch.status === undefined ? {} : { status: patch.status }),
        };
    }
    recordVisit(node, port, at, durationMs, outcome) {
        // Subflows append to the same trace, so the sequence continues from its tail.
        const seq = (this.state.trace[this.state.trace.length - 1]?.seq ?? 0) + 1;
        const entry = {
            seq,
            at,
            durationMs,
            workflowId: this.document.id,
            depth: this.depth,
            nodeId: node.id,
            nodeType: node.type,
            status: port === 'error' ? 'failed' : (outcome.retried === true ? 'retried' : 'ok'),
            port,
            ...(outcome.interrupted ? {} : outcome.jump !== undefined ? { target: outcome.jump } : node.next[port] === undefined ? {} : { target: node.next[port] }),
            ...(outcome.reason === undefined ? {} : { reason: outcome.reason }),
            ...(outcome.before === undefined ? {} : { before: outcome.before }),
            ...(outcome.after === undefined ? {} : { after: outcome.after }),
            ...(outcome.output === undefined ? {} : { output: outcome.output }),
        };
        this.state.trace.push(entry);
        if (this.state.trace.length > MAX_TRACE)
            this.state.trace.splice(0, this.state.trace.length - MAX_TRACE);
    }
    /**
     * A node exceeded its own `maxVisits`: report it as a node failure instead of
     * looping forever.
     * @param node - the over-budget node.
     * @param visit - the visit count that tripped the limit.
     * @returns either a terminal result or the next node to enter.
     */
    async failOverBudget(node, visit) {
        const message = `node "${node.name}" was entered ${visit} times, over its maxVisits of ${node.maxVisits}`;
        this.host.log('warn', message);
        this.bumpResult(node.id, { status: 'failed', port: 'error' });
        const errorTarget = node.next.error;
        if (errorTarget !== undefined) {
            await this.host.flush();
            return { next: errorTarget };
        }
        const decision = await this.host.decide({
            nodeId: node.id,
            kind: 'failure',
            message,
            actions: ['retry', 'abort'],
            routes: Object.keys(node.next),
        });
        if (decision.action === 'abort')
            throw aborted();
        if (decision.action === 'route') {
            this.state.visits[node.id] = 0;
            return { next: node.next[decision.port] };
        }
        if (decision.action === 'jump') {
            this.state.visits[decision.nodeId] = 0;
            return { next: decision.nodeId };
        }
        this.state.visits[node.id] = 0;
        return { next: node.id };
    }
    async pauseForRoute(node, outcome) {
        const ports = Object.keys(node.next);
        const message = `node "${node.name}" took port ${JSON.stringify(outcome.port ?? '')}, which has no connection`;
        this.host.log('warn', message);
        while (true) {
            const decision = await this.host.decide({
                nodeId: node.id,
                kind: 'unrouted',
                checkpoint: outcome.port ? { mode: 'edge', port: outcome.port } : undefined,
                message,
                actions: ports.length > 0 ? ['retry', 'route', 'finish', 'abort'] : ['retry', 'finish', 'abort'],
                routes: ports,
            });
            if (decision.action === 'abort')
                throw aborted();
            if (decision.action === 'hot') {
                this.adopt(decision);
                return { next: decision.entry };
            }
            if (decision.action === 'finish')
                return { end: { result: 'success', reason: 'the operator finished the run at an unconnected port' } };
            if (decision.action === 'retry' || decision.action === 'resume')
                return { next: node.id };
            if (decision.action === 'route' && node.next[decision.port] !== undefined)
                return { next: node.next[decision.port] };
            if (decision.action === 'jump') {
                if (this.document.nodes[decision.nodeId] === undefined)
                    throw new NodeFailure(node.id, `jump target ${JSON.stringify(decision.nodeId)} does not exist`);
                return { next: decision.nodeId };
            }
            if (decision.action === 'skip') {
                const port = this.forwardPort(node);
                if (port !== undefined)
                    return { next: node.next[port] };
            }
            this.host.log('warn', `operator decision ${JSON.stringify(decision)} does not apply here`);
        }
    }
    checkpoint(node) {
        if (this.dispatch === 'none')
            return { mode: 'before' };
        if (this.dispatch === 'sent' && (node.verify?.mode === 'vision' || node.verify?.mode === 'image')) {
            return { mode: 'verify' };
        }
    }
    async recheck(node) {
        const frame = await this.capture(`node-${node.id}-recheck`);
        const spec = node.verify;
        const verdict = await this.judgeSpec(spec.mode === 'vision'
            ? { ...spec, prompt: this.visualText(spec.prompt) } : spec, frame, undefined, true);
        if (!verdict.passed)
            throw new NodeFailure(node.id, `verification failed: ${verdict.reason}`, frame.rel);
        return { port: 'next', retried: true, reason: verdict.reason, after: frame.rel };
    }
    async runWithRetries(node, previous, verifyOnly = false) {
        const started = Date.now();
        let attempt = 0;
        while (true) {
            attempt += 1;
            try {
                const outcome = verifyOnly ? await this.recheck(node) : await this.runNode(node, previous, attempt);
                return attempt > 1 ? { ...outcome, retried: true } : outcome;
            }
            catch (error) {
                if (error.name === 'AbortError' || this.host.signal.aborted)
                    throw aborted();
                const checkpoint = this.checkpoint(node);
                const evidence = error instanceof UncertainInput ? error.after ?? error.before :
                    error instanceof NodeFailure ? error.frame : error instanceof TargetUnavailable ? error.evidence : undefined;
                // The device acknowledged this input, but its visible effect is unknown.
                // Never run the action again or take an error loop from this checkpoint.
                if (this.host.canRecheck && this.depth === 0 && checkpoint?.mode === 'verify' &&
                    (verifyOnly || (error instanceof UncertainInput ? node.type === 'click' :
                        !node.next.error && attempt > node.retry.times))) {
                    this.bumpResult(node.id, { status: 'failed' });
                    await this.host.flush();
                    const decision = await this.host.decide({
                        nodeId: node.id, kind: 'failure', operatorOnly: true, actions: ['abort'], checkpoint, evidence,
                        message: `已发送，结果待核验 / Sent, result unconfirmed · ${node.name} · ${error instanceof Error ? error.message : String(error)}`,
                    });
                    if (decision.action === 'hot' && decision.mode === 'verify')
                        return { hot: decision };
                    throw aborted();
                }
                // This can include part of a physical HID sequence. Never implicitly repeat it.
                if (error instanceof UncertainInput) {
                    this.bumpResult(node.id, { status: 'failed' });
                    this.recordVisit(node, 'error', Date.now(), Date.now() - started, { interrupted: true, reason: error.message, before: error.before, after: error.after });
                    await this.host.flush();
                    throw error;
                }
                const message = error instanceof Error ? error.message : String(error);
                if (!(error instanceof TargetUnavailable) && !(error instanceof VisionBudgetExceeded) && attempt <= node.retry.times) {
                    this.host.log('warn', `node "${node.name}" attempt ${attempt} failed: ${message}; retrying`);
                    if (node.retry.delayMs > 0)
                        await this.host.sleep(node.retry.delayMs);
                    await this.host.flush();
                    continue;
                }
                this.host.log('error', `node "${node.name}" failed: ${message}`);
                this.bumpResult(node.id, { status: 'failed' });
                const errorTarget = node.next.error;
                const frame = evidence;
                if (errorTarget !== undefined) {
                    return { port: 'error', reason: message, output: { error: message }, retried: attempt > 1, ...(frame === undefined ? {} : { after: frame }) };
                }
                if (error instanceof TargetUnavailable) {
                    const decision = await this.host.decide({
                        nodeId: node.id, kind: 'human', operatorOnly: true, actions: ['abort'], evidence: frame,
                        message: `未点击 / No click · ${node.name} · ${message}`,
                        checkpoint: this.dispatch === 'none' ? { mode: 'before' } : undefined,
                        options: [{ name: 'relocate' }],
                    });
                    if (decision.action === 'hot')
                        return { hot: decision };
                    if (decision.action === 'choose' && decision.option === 'relocate')
                        continue;
                    throw aborted();
                }
                const routes = Object.keys(node.next);
                const forward = this.forwardPort(node);
                let chosen;
                while (chosen === undefined) {
                    const decision = await this.host.decide({
                        nodeId: node.id,
                        kind: 'failure',
                        checkpoint: error instanceof VisionBudgetExceeded ? undefined : checkpoint,
                        evidence: frame,
                        message: `node "${node.name}" failed: ${message}`,
                        actions: ['retry', ...(forward === undefined ? [] : ['skip']), ...(routes.length > 0 ? ['route'] : []), 'abort'],
                        routes,
                    });
                    if (decision.action === 'abort')
                        throw aborted();
                    if (decision.action === 'hot')
                        return { hot: decision };
                    if (decision.action === 'retry' || decision.action === 'resume')
                        break;
                    if (decision.action === 'jump') {
                        if (this.document.nodes[decision.nodeId] === undefined) {
                            this.host.log('warn', `jump target ${JSON.stringify(decision.nodeId)} does not exist`);
                            continue;
                        }
                        return { port: 'next', jump: decision.nodeId, reason: `operator jumped to ${decision.nodeId} after: ${message}`, output: { error: message }, retried: attempt > 1, ...(frame === undefined ? {} : { after: frame }) };
                    }
                    if (decision.action === 'skip' && forward !== undefined)
                        chosen = forward;
                    else if (decision.action === 'route' && node.next[decision.port] !== undefined)
                        chosen = decision.port;
                    else
                        this.host.log('warn', `operator decision ${JSON.stringify(decision)} does not apply here`);
                }
                if (chosen === undefined) {
                    attempt = 0;
                    continue;
                }
                return { port: chosen, reason: `operator routed past the failure: ${message}`, output: { error: message }, retried: attempt > 1, ...(frame === undefined ? {} : { after: frame }) };
            }
        }
    }
    /** The connected port a "skip" continues through: the node's main path. */
    forwardPort(node) {
        const order = ['next', 'ok', 'success', 'true', 'body', 'done', 'found', 'default'];
        return order.find(port => node.next[port] !== undefined)
            ?? Object.keys(node.next).find(port => port !== 'error');
    }
    /** Build the scope an expression or template can read. */
    scope(extra = {}) {
        const nodes = {};
        for (const [id, result] of Object.entries(this.state.results)) {
            nodes[id] = {
                output: result.output,
                visits: result.visits,
                port: result.port,
                status: result.status,
            };
        }
        return {
            vars: this.state.vars,
            inputs: this.state.inputs,
            nodes,
            last: this.lastNodeId === undefined ? undefined : this.state.results[this.lastNodeId]?.output,
            run: {
                visits: Object.values(this.state.visits).reduce((sum, count) => sum + count, 0),
                visionCalls: this.state.visionCalls,
                workflowId: this.document.id,
            },
            frame: this.state.lastFrameHash === undefined ? undefined : { hash: this.state.lastFrameHash },
            ...extra,
        };
    }
    renderConfig(node, extra = {}) {
        return deepRender(node.config, this.scope(extra));
    }
    async runNode(node, previous, attempt = 1) {
        // Render selectors separately so missing qualifiers cannot silently disappear.
        if (this.suggested?.nodeId !== node.id || attempt !== 1)
            this.suggested = undefined;
        if (node.type === 'task' || (node.type === 'text' && node.config.target !== undefined))
            return this.runTask(node);
        if (node.type === 'vision_classify' && (node.config.share || node.config.fields)) {
            const prompt = this.visualText(node.config.prompt);
            const labels = Object.fromEntries(Object.entries(node.config.labels).map(([k, v]) => [k, this.visualText(v)]));
            if (node.config.settleMs)
                await this.host.sleep(Number(node.config.settleMs));
            return this.readState(node, { ...node.config, prompt, labels }, await this.capture(`node-${node.id}`));
        }
        if (node.type === 'scroll' && node.config.until !== undefined)
            return this.scrollUntil(node);
        const config = node.type === 'locate' || (node.type === 'click' && node.config.target !== undefined)
            ? node.config : this.renderConfig(node);
        switch (node.type) {
            case 'key':
            case 'shortcut':
            case 'text':
            case 'click':
            case 'move':
            case 'scroll':
            case 'delay':
            case 'sequence':
                return this.runAction(node, { ...config, type: node.type }, config, previous, attempt);
            case 'if': {
                const result = await this.evaluateCondition(node, toCondition(config.condition, `${node.id}.condition`), {});
                return { port: result.passed ? 'true' : 'false', reason: result.reason, output: { result: result.passed } };
            }
            case 'switch': {
                const cases = (config.cases ?? {});
                for (const [port, condition] of Object.entries(cases)) {
                    const result = await this.evaluateCondition(node, toCondition(condition, `${node.id}.cases.${port}`), {});
                    if (result.passed)
                        return { port, reason: result.reason, output: { case: port } };
                }
                return { port: 'default', reason: 'no case matched', output: { case: 'default' } };
            }
            case 'wait_until':
                return this.runWaitUntil(node, {
                    condition: toCondition(config.condition, `${node.id}.condition`),
                    timeoutSec: Number(config.timeoutSec ?? 60),
                    pollMs: Number(config.pollMs ?? 1000),
                });
            case 'loop':
                return this.runLoop(node, config, previous);
            case 'human': {
                const options = (config.options ?? []);
                const decision = await this.host.decide({
                    nodeId: node.id,
                    kind: 'human',
                    ...(config.operatorOnly === true ? { operatorOnly: true } : {}),
                    checkpoint: config.operatorOnly && options.some(o => o.name === 'recheck') ? { mode: 'before' } : undefined,
                    message: String(config.message ?? 'Confirm to continue'),
                    actions: ['abort'],
                    options,
                });
                if (decision.action === 'abort')
                    throw aborted();
                if (decision.action === 'hot')
                    return { hot: decision };
                if (decision.action === 'jump') {
                    return { port: 'next', jump: decision.nodeId, reason: `operator jumped to ${decision.nodeId}`, output: { jump: decision.nodeId } };
                }
                const names = options.map(option => option.name);
                const option = decision.action === 'choose' && names.includes(decision.option)
                    ? decision.option
                    : decision.action === 'route' && names.includes(decision.port) ? decision.port : undefined;
                if (option === undefined)
                    throw new NodeFailure(node.id, `operator answer ${JSON.stringify(decision)} is not one of ${names.join(', ')}`);
                return { port: option, reason: `operator chose ${option}`, output: { option } };
            }
            case 'set': {
                const assign = (config.assign ?? {});
                const written = {};
                // `renderConfig` already resolved each template exactly once. Rendering the
                // result again would evaluate `{{…}}` that came from the screen as code.
                for (const [key, value] of Object.entries(assign)) {
                    this.state.vars[key] = value;
                    written[key] = value;
                }
                return { port: 'next', output: { assigned: maskSecrets(written, this.secretInputs) } };
            }
            case 'end': {
                const outputs = (config.outputs ?? {});
                const result = config.result === 'failure' || config.result === 'uncertain' ? 'failure' : 'success';
                return {
                    port: '',
                    end: {
                        result,
                        ...(config.result === 'noop' || config.result === 'uncertain' ? { disposition: config.result } : {}),
                        ...(typeof config.reason === 'string' && config.reason !== '' ? { reason: String(config.reason) } : {}),
                        ...(Object.keys(outputs).length === 0 ? {} : { outputs }),
                    },
                    reason: typeof config.reason === 'string' ? String(config.reason) : undefined,
                };
            }
            case 'vision_check': {
                const settle = Number(config.settleMs ?? 0);
                if (settle > 0)
                    await this.host.sleep(settle);
                const frame = await this.capture(`node-${node.id}`);
                const verdict = await this.visionCheck(frame, String(config.prompt ?? ''), typeof config.context === 'string' ? config.context : undefined);
                return {
                    port: verdict.passed ? 'true' : 'false',
                    reason: verdict.reason,
                    output: { passed: verdict.passed, reason: verdict.reason },
                    after: frame.rel,
                };
            }
            case 'vision_classify': {
                const settle = Number(config.settleMs ?? 0);
                if (settle > 0)
                    await this.host.sleep(settle);
                const frame = await this.capture(`node-${node.id}`);
                return this.readState(node, config, frame);
            }
            case 'vision_extract': {
                const settle = Number(config.settleMs ?? 0);
                if (settle > 0)
                    await this.host.sleep(settle);
                const frame = await this.capture(`node-${node.id}`);
                this.takeVisionBudget();
                const result = await this.host.vision.extract({
                    data: frame.data,
                    fields: (config.fields ?? []),
                    prompt: String(config.prompt ?? ''),
                });
                return { port: 'next', output: result.values, after: frame.rel, reason: 'extracted fields from the screen' };
            }
            case 'locate': {
                this.locations.delete(node.id);
                const intent = this.clickIntent(config);
                const frame = await this.capture(`node-${node.id}`);
                this.takeVisionBudget();
                const result = await this.host.vision.locate({ data: frame.data, ...intent });
                if (result.ambiguous)
                    throw new TargetUnavailable(result.reason, frame.rel);
                if (result.found)
                    this.locations.set(node.id, { intent, candidate: result, hash: frame.hash });
                return {
                    port: result.found ? 'found' : 'not_found',
                    reason: result.reason,
                    output: result.found ? { x: result.x, y: result.y, reason: result.reason } : { reason: result.reason },
                    after: frame.rel,
                };
            }
            case 'image_match':
                return this.runImageMatch(node, config);
            case 'screen_change':
                return this.runScreenChange(node, config);
            case 'subflow':
                return this.runSubflow(node, config);
            default:
                throw new NodeFailure(node.id, `unsupported node type ${JSON.stringify(node.type)}`);
        }
    }
    visualText(source) {
        if (typeof source !== 'string' || !source.trim())
            throw new TargetUnavailable('Missing visual instruction.');
        const inputs = { ...this.state.inputs };
        for (const name of this.secretInputs)
            delete inputs[name];
        const scope = this.scope({ inputs });
        const text = parseTemplate(source).parts.map(part => {
            if (part.kind === 'text')
                return part.text;
            const value = evaluateExpression(part.node, scope);
            if (!['number', 'string', 'boolean'].includes(typeof value) || !String(value).trim()) {
                throw new TargetUnavailable('A target, row or verification value is missing or private.');
            }
            return String(value);
        }).join('').trim();
        for (const name of this.secretInputs) {
            const secret = this.state.inputs[name];
            if (typeof secret === 'string' && secret && text.includes(secret))
                throw new TargetUnavailable('Private visual instruction.');
        }
        return text;
    }
    clickIntent(config) {
        return {
            target: this.visualText(config.target),
            ...(config.context === undefined ? {} : { context: this.visualText(config.context) }),
        };
    }
    /** A one-use location hint may only follow the ordinary, direct success edge.
     * Do not resolve templates ahead of their node or include private values. */
    nextClick(node) {
        const next = this.document.nodes[node.next.next];
        if (!this.document.limits.smartWait || node.verify?.mode !== 'vision' ||
            next?.type !== 'click' || !next.config.target || next.precondition || next.id === node.id ||
            JSON.stringify(next.config).includes('{{'))
            return;
        try {
            return { nodeId: next.id, intent: this.clickIntent(next.config) };
        }
        catch {
            return;
        }
    }
    async approveLegacy(node, describe) {
        const evidence = await this.capture(`node-${node.id}-legacy`);
        const decision = await this.host.decide({
            nodeId: node.id, kind: 'human', operatorOnly: true, evidence: evidence.rel, actions: ['abort'],
            options: [{ name: 'confirmCoordinates' }],
            message: `旧坐标操作，无法确认控件。请核对画面和位置。 / Legacy input without a target. Check the screen and position. · ${node.name} · ${describe}`,
        });
        if (decision.action !== 'choose' || decision.option !== 'confirmCoordinates')
            throw aborted();
        const fresh = await this.capture(`node-${node.id}-approved`);
        if (!await visuallySimilar(evidence, fresh, this.host.signal)) {
            throw new TargetUnavailable('Screen changed during approval. Confirm again.', fresh.rel);
        }
        return fresh;
    }
    /** A task has one outcome. Its ordered actions never enter graph-level retry/repair individually. */
    async runTask(node) {
        const actions = node.type === 'text' ? [{ ...node.config, type: 'text' }]
            : node.config.actions;
        const render = (spec) => spec?.mode === 'vision' ? { ...spec, prompt: this.visualText(spec.prompt) } : spec;
        const verify = render(node.verify);
        const branches = node.config.labels ? {
            labels: Object.fromEntries(Object.entries(node.config.labels).map(([key, desc]) => [key, this.visualText(desc)])),
            prompt: this.visualText(node.config.prompt),
        } : undefined;
        const reserve = branches || verify?.mode === 'vision' ? 1 : 0;
        // Resolve templates exactly once, and validate the entire step before the first physical input.
        const plan = actions.map((raw) => {
            const intent = raw.type === 'click' || raw.type === 'text' ? this.clickIntent(raw) : undefined;
            if (raw.type === 'click')
                return { raw, intent, events: [], expect: undefined };
            const { target, context, expect, ...fields } = raw;
            const content = deepRender(fields, this.scope());
            const events = [];
            if (content.type === 'text') {
                if (typeof content.text !== 'string' || !content.text.length)
                    throw new TargetUnavailable('Missing input value.');
                if (raw.selectAll)
                    events.push(...actionEvents({ type: 'shortcut', keys: [raw.selectAll === 'meta' ? 'MetaLeft' : 'ControlLeft', 'KeyA'] }));
            }
            events.push(...actionEvents(content));
            return { raw, intent, events, expect: expect ? this.visualText(expect) : undefined };
        });
        let before;
        let after;
        let sent = false;
        let relocated = false;
        let index = 0;
        try {
            for (const { raw, intent, events, expect } of plan) {
                const first = index === 0;
                const last = ++index === plan.length;
                const focus = raw.type === 'text';
                this.state.phase = `${node.name || node.id} · ${index}/${plan.length} · ${raw.type}`;
                this.host.log('info', this.state.phase);
                await this.host.flush();
                this.host.signal.throwIfAborted();
                if (raw.type === 'click' || focus) {
                    const config = focus ? { target: raw.target, context: raw.context, navigation: true } : raw;
                    const click = { ...node, type: 'click', config, verify: undefined, precondition: first ? node.precondition : undefined };
                    const result = await this.runAction(click, { ...config, type: 'click' }, config, undefined, 1, {
                        intent, intermediate: !last || focus, focus, reserve: reserve + (focus ? 1 : 0) + (plan.length - index),
                    });
                    sent = true;
                    before ??= result.before;
                    relocated ||= !!result.retried;
                    if (!focus)
                        continue;
                    await this.confirmFocus(intent, reserve + plan.length - index);
                }
                else {
                    const guard = render(node.precondition);
                    const frame = await this.observedFrame();
                    if (guard && guard.mode !== 'none' && !(await this.judgeSpec(guard, frame, undefined, true)).passed) {
                        throw new TargetUnavailable('Keyboard precondition failed.');
                    }
                    before = (await this.capture(`node-${node.id}-before`, frame, frame.hash)).rel;
                    if (guard?.mode === 'vision' && !await visuallySimilar(frame, await this.freshFrame(), this.host.signal)) {
                        throw new TargetUnavailable('Screen changed before sending keys.');
                    }
                }
                this.ensureVisionBudget(reserve + plan.length - index + (expect ? 1 : 0));
                this.host.signal.throwIfAborted();
                sent = true;
                await this.sendInput(events);
                this.visionCache.clear();
                this.classifyCache.clear();
                if (expect) {
                    const checked = await this.pollVerify({ mode: 'vision', prompt: expect }, undefined, `node-${node.id}-key`, true);
                    if (!checked.passed) {
                        after = checked.frame?.rel;
                        throw new Error('Keyboard result unconfirmed.');
                    }
                }
            }
            const output = { actions: plan.map(item => item.raw.type) };
            if (branches) {
                const frame = await this.observedFrame();
                const saved = await this.capture(`node-${node.id}-state`, frame, frame.hash);
                after = saved.rel;
                const state = await this.readState(node, branches, saved);
                if (state.port === 'unknown' && !node.next.unknown)
                    throw new Error('Unrecognized result. Review the screen.');
                return { ...state, output: { ...output, ...state.output }, before, retried: relocated };
            }
            const result = await this.pollVerify(verify, undefined, `node-${node.id}-after`, true);
            after = result.frame?.rel;
            if (!result.passed)
                throw new Error('Result unconfirmed. ' + result.reason);
            return { port: 'next', output, before, after, retried: relocated, reason: result.reason };
        }
        catch (error) {
            this.host.signal.throwIfAborted();
            if (error instanceof UncertainInput || !sent)
                throw error;
            const reason = error instanceof Error ? error.message : 'Action interrupted.';
            throw new UncertainInput(`Task stopped at ${index}/${plan.length}. Check the screen before continuing. ${reason}`, before, error instanceof TargetUnavailable ? error.evidence : after);
        }
    }
    /** Scroll only within the identified viewport. Each tick needs a fresh visible area. */
    async scrollUntil(node) {
        const { until, context, area, wheelY, maxScrolls } = node.config;
        const intent = this.clickIntent({ target: until, context });
        const scrollArea = this.visualText(area);
        const bounds = this.host.device.viewMapping ?? FULL_FRAME;
        let count = 0;
        let previous;
        let before;
        try {
            while (true) {
                const frame = await this.observedFrame();
                if (!count && node.precondition?.mode === 'vision' &&
                    !(await this.visionCheck(frame, this.visualText(node.precondition.prompt), undefined, true)).passed) {
                    throw new TargetUnavailable('Scroll precondition failed.');
                }
                this.takeVisionBudget();
                const location = await this.host.vision.locate({ ...intent, data: frame.data, scrollArea });
                if (location.ambiguous)
                    throw new TargetUnavailable('Ambiguous target or scroll area.');
                const latest = await this.freshFrame();
                if (!await visuallySimilar(frame, latest, this.host.signal))
                    throw new TargetUnavailable('Scroll area moved.');
                if (location.found) {
                    if (!(location.x > bounds.left && location.x < bounds.right && location.y > bounds.top && location.y < bounds.bottom)) {
                        throw new TargetUnavailable('Match outside the active display.');
                    }
                    const saved = await this.capture(`node-${node.id}-visible`, latest, latest.hash);
                    return { port: 'next', output: { scrolls: count }, before, after: saved.rel, reason: location.reason };
                }
                const point = location.scrollPoint;
                if (!point || !(point.x > bounds.left && point.x < bounds.right && point.y > bounds.top && point.y < bounds.bottom)
                    || count >= Number(maxScrolls) || (previous && await visuallySimilar(previous, frame, this.host.signal))) {
                    throw new TargetUnavailable('No confirmed scroll area or no progress within the scroll limit.');
                }
                before ??= (await this.capture(`node-${node.id}-before`, frame, frame.hash)).rel;
                previous = frame;
                this.ensureVisionBudget();
                this.host.signal.throwIfAborted();
                count++;
                await this.sendInput(actionEvents({ type: 'scroll', x: point.x, y: point.y, wheelY: Number(wheelY) }, this.host.device.viewMapping));
                this.visionCache.clear();
                this.classifyCache.clear();
            }
        }
        catch (error) {
            this.host.signal.throwIfAborted();
            if (error instanceof TargetUnavailable || !count)
                throw error;
            throw new UncertainInput('Scroll interrupted. Recheck the screen.', before);
        }
    }
    async readState(node, config, frame) {
        const labels = config.labels;
        const targets = {};
        if (config.share) {
            for (const label of Object.keys(labels)) {
                const next = this.document.nodes[node.next[label]];
                if (next?.type !== 'click' || !next.config.target || next.precondition)
                    continue;
                // Only prefetch literal targets. A result-dependent template is evaluated at execution.
                if (JSON.stringify(next.config).includes('{{'))
                    continue;
                targets[label] = this.clickIntent(next.config);
            }
        }
        const verdict = await this.visionClassify(frame, labels, String(config.prompt), {
            ...(Object.keys(targets).length ? { targets } : {}),
            ...(Array.isArray(config.fields) ? { fields: config.fields } : {}),
            ...(node.type === 'task' || config.share ? { strict: true } : {}),
        });
        if (verdict.candidate?.found && Object.hasOwn(targets, verdict.label)) {
            this.suggested = { nodeId: node.next[verdict.label], intent: targets[verdict.label], candidate: verdict.candidate, hash: frame.hash };
        }
        return {
            port: verdict.label, reason: verdict.reason, after: frame.rel,
            output: { label: verdict.label, reason: verdict.reason, ...(verdict.values ? { values: verdict.values } : {}) },
        };
    }
    async freshFrame() {
        const { data } = await this.host.device.snapshot(this.host.signal);
        return { data, bytes: data.length, hash: sha256(data), rel: '' };
    }
    /** A KVM may still be displaying the last pre-click frame after the HID acknowledgement. */
    async confirmFocus(intent, reserve) {
        const bounds = this.host.device.viewMapping ?? FULL_FRAME;
        let reason = 'Keyboard focus is unconfirmed.';
        for (let attempt = 0; attempt < 2; attempt++) {
            const frame = await this.observedFrame();
            this.ensureVisionBudget(reserve + 1);
            this.takeVisionBudget();
            const field = await this.host.vision.locate({ ...intent, data: frame.data, focus: true });
            this.host.signal.throwIfAborted();
            if (field.ambiguous || field.composing) {
                if (field.composing)
                    reason = 'An input method is composing text.';
                break;
            }
            const focused = field.found && field.focused && field.x > bounds.left && field.x < bounds.right &&
                field.y > bounds.top && field.y < bounds.bottom;
            const current = await stillCurrent(frame, () => this.freshFrame(), this.host.signal, ms => this.host.sleep(ms));
            if (focused && current.match)
                return;
            reason = focused ? 'Screen changed during focus verification.' : 'Keyboard focus is unconfirmed.';
            if (!attempt) {
                await this.host.sleep(350);
                if (!focused && current.match && (await this.freshFrame()).hash === frame.hash)
                    break;
            }
        }
        throw new TargetUnavailable(reason + ' No text was sent.');
    }
    async observedFrame() {
        return await this.waitForStableScreen() ?? this.freshFrame();
    }
    async runAction(node, action, config, previous, attempt = 1, within) {
        const verifying = node.verify !== undefined && (node.verify.mode ?? 'none') !== 'none';
        const describe = this.describeActionSafely(node, action);
        let prior;
        let intent;
        if (action.type === 'click') {
            const ref = locatorId(node.config);
            if (Object.hasOwn(node.config, 'target'))
                intent = within?.intent ?? this.clickIntent(config);
            else if (ref && this.document.nodes[ref]?.type === 'locate') {
                const located = this.locations.get(ref);
                if (!located)
                    throw new TargetUnavailable('The referenced locator has no current match.');
                intent = located.intent;
                if (attempt === 1)
                    prior = located;
            }
        }
        const suggestion = this.suggested;
        this.suggested = undefined;
        if (intent && suggestion?.nodeId === node.id && intent.target === suggestion.intent.target && intent.context === suggestion.intent.context) {
            prior = suggestion;
        }
        if (intent) {
            const render = (spec) => spec?.mode === 'vision' ? { ...spec, prompt: this.visualText(spec.prompt) } : spec;
            node = { ...node, precondition: render(node.precondition), verify: render(node.verify) };
        }
        const legacy = !intent && (action.type === 'click' || (action.type === 'sequence' && hasPointerPress(action.events)));
        // A retry must not repeat an action that already worked but was slow to
        // show: look first, act only when the expected screen is not there yet.
        if (!intent && attempt > 1 && verifying && (node.verify?.mode === 'vision' || node.verify?.mode === 'image')) {
            const frame = await this.capture(`node-${node.id}-recheck`);
            const verdict = await this.judgeSpec(node.verify, frame, undefined);
            if (verdict.passed) {
                return { port: 'next', reason: `${describe}; already done before the retry: ${verdict.reason}`, after: frame.rel };
            }
        }
        const looks = verifying || (node.precondition?.mode ?? 'none') !== 'none';
        const stable = action.type === 'delay' ? undefined : await this.waitForStableScreen(action.type === 'text' || action.type === 'key' ? 1000 : undefined);
        let before = intent ? stable : undefined;
        if (looks && (!intent || node.precondition?.mode === 'change'))
            before = await this.capture(`node-${node.id}-before`);
        if (node.precondition !== undefined && (node.precondition.mode ?? 'none') !== 'none') {
            const verdict = await this.pollVerify(node.precondition, before, `node-${node.id}-precondition`, !!intent);
            if (!verdict.passed) {
                if (intent)
                    throw new TargetUnavailable('Precondition failed. ' + verdict.reason, verdict.frame?.rel);
                const recovered = await this.recoverFromMismatch(node, previous, verdict.frame, 'precondition');
                if (recovered !== undefined)
                    return recovered;
                throw new NodeFailure(node.id, `precondition failed: ${verdict.reason}`, verdict.frame?.rel);
            }
            before = verdict.frame ?? before;
        }
        let relocated = false;
        const send = async () => {
            if (action.type === 'delay') {
                await this.host.sleep(Number(config.ms ?? 500));
                return;
            }
            let resolved = action;
            if (intent && action.type === 'click') {
                let latest = before;
                const saveLatest = async () => latest && !latest.rel ? this.capture(`node-${node.id}-target`, latest, latest.hash) : latest;
                try {
                    const result = await groundClick({
                        navigation: config.navigation === true, requireNavigation: config.navigationOnly === true || within?.intermediate, focus: within?.focus,
                        sleep: ms => this.host.sleep(ms),
                        confirmIntent: this.originalStep ? this.clickIntent(this.originalStep.config) : undefined,
                        intent, prior: config.navigationOnly && !prior?.candidate.navigation ? undefined : prior,
                        initial: before, mapping: this.host.device.viewMapping,
                        recheck: node.precondition && node.precondition.mode !== 'none'
                            ? async (frame) => (await this.judgeSpec(node.precondition, frame, undefined, true)).passed : undefined,
                        // Temporary comparison samples stay in memory. Persist the actual
                        // pre-click or last rejected frame, not all intermediate observations.
                        capture: async () => {
                            latest = await this.freshFrame();
                            return latest;
                        },
                        signal: this.host.signal, guard: () => this.host.signal.throwIfAborted(),
                        vision: {
                            locate: request => { this.takeVisionBudget(); return this.host.vision.locate(request); },
                            confirmPoint: request => { this.takeVisionBudget(); return this.host.vision.confirmPoint(request); },
                        },
                        onRetry: reason => this.host.log('warn', `Re-locating ${node.id} before input: ${reason}`),
                    });
                    before = await saveLatest();
                    relocated = result.attempts > 1;
                    resolved = { type: 'click', ...result.point, button: action.button, count: action.count };
                }
                catch (error) {
                    this.host.signal.throwIfAborted();
                    const evidence = await saveLatest().catch(() => undefined);
                    throw new TargetUnavailable(error instanceof Error ? error.message : 'Unable to verify target', evidence?.rel);
                }
            }
            else if (legacy) {
                before = await this.approveLegacy(node, describe);
            }
            if (within?.reserve)
                this.ensureVisionBudget(within.reserve);
            if (node.verify?.mode === 'vision')
                this.ensureVisionBudget();
            this.host.signal.throwIfAborted();
            const events = actionEvents(resolved, this.host.device.viewMapping);
            if (events.length > 0) {
                try {
                    await this.sendInput(events);
                }
                catch (error) {
                    if (intent)
                        throw new UncertainInput(undefined, before?.rel);
                    throw error;
                }
            }
        };
        await send();
        if (intent) {
            // Pre-input judgments cannot verify the effect of a new click.
            this.visionCache.clear();
            this.classifyCache.clear();
        }
        if (within)
            return { port: 'next', before: before?.rel, retried: relocated };
        if (!verifying) {
            if (intent) {
                const after = await this.capture(`node-${node.id}-after`).catch(() => undefined);
                return { port: 'next', reason: 'Click sent. Result not verified by this node.', retried: relocated, before: before?.rel, after: after?.rel };
            }
            return { port: 'next', reason: describe, ...(before === undefined ? {} : { before: before.rel }) };
        }
        if (intent) {
            // Re-observe a slow result, but never resend a click whose effect is unknown.
            let checked;
            try {
                checked = await this.pollVerify(node.verify, before, `node-${node.id}-after`, true, this.nextClick(node));
                if (checked.passed)
                    return { port: 'next', reason: 'Target click verified. ' + checked.reason, retried: relocated, before: before?.rel, after: checked.frame?.rel };
            }
            catch {
                this.host.signal.throwIfAborted();
            }
            throw new UncertainInput('Click sent. Result unconfirmed. Check the screen before acting again. ' + (checked?.reason ?? ''), before?.rel, checked?.frame?.rel);
        }
        let verdict = await this.pollVerify(node.verify, before, `node-${node.id}-after`, false, this.nextClick(node));
        // Self-healing: the screen does not show what this node expected. Find out
        // where it really is before bothering the operator.
        let repeats = 0;
        const maxRepeats = action.type === 'text' ? 1 : 2;
        while (!verdict.passed && this.autoRecover && node.verify?.mode === 'vision') {
            // An identical frame needs no model to tell: nothing happened at all.
            const diagnosis = before !== undefined && verdict.frame !== undefined && verdict.frame.hash === before.hash
                ? { kind: 'before', reason: 'the screen did not change at all' }
                : await this.diagnose(node, previous, verdict.frame);
            if (diagnosis === undefined)
                break;
            if (diagnosis.kind === 'expected') {
                return {
                    port: 'next',
                    reason: `${describe}; auto-recovered: ${diagnosis.reason}`,
                    retried: true,
                    ...(before === undefined ? {} : { before: before.rel }),
                    ...(verdict.frame === undefined ? {} : { after: verdict.frame.rel }),
                };
            }
            if (diagnosis.kind === 'ahead') {
                this.host.log('warn', `node "${node.name}": the screen is already at "${diagnosis.nodeName}"; continuing from there (${diagnosis.reason})`);
                return {
                    port: 'next',
                    jump: diagnosis.jump,
                    reason: `${describe}; auto-recovered: screen already past "${diagnosis.nodeName}" — ${diagnosis.reason}`,
                    retried: true,
                    ...(before === undefined ? {} : { before: before.rel }),
                    ...(verdict.frame === undefined ? {} : { after: verdict.frame.rel }),
                };
            }
            // Still on the screen the action should have left: it did not take
            // (clicked during an animation, focus elsewhere). Do it again.
            if (repeats >= maxRepeats)
                break;
            repeats += 1;
            this.host.log('warn', `node "${node.name}": the action did not take effect (${diagnosis.reason}); repeating it (${repeats}/${maxRepeats})`);
            await this.waitForStableScreen();
            before = await this.capture(`node-${node.id}-before`);
            await send();
            verdict = await this.pollVerify(node.verify, before, `node-${node.id}-after`);
        }
        if (!verdict.passed)
            throw new NodeFailure(node.id, `verification failed: ${verdict.reason}`, verdict.frame?.rel);
        return {
            port: 'next',
            reason: `${describe}; ${verdict.reason}${repeats > 0 ? ` (after ${repeats} automatic repeat${repeats > 1 ? 's' : ''})` : ''}`,
            ...(repeats > 0 ? { retried: true } : {}),
            ...(before === undefined ? {} : { before: before.rel }),
            ...(verdict.frame === undefined ? {} : { after: verdict.frame.rel }),
        };
    }
    get autoRecover() {
        return this.document.limits.autoRecover !== false;
    }
    /** Describe an action for the log without leaking a secret input it types. */
    describeActionSafely(node, action) {
        if (action.type === 'text' && this.secretInputs.length > 0) {
            const raw = String(node.config.text ?? '');
            if (this.secretInputs.some(name => raw.includes(`inputs.${name}`))) {
                return `text (secret, ${String(action.text ?? '').length} chars)`;
            }
        }
        return describeAction(action);
    }
    /**
     * Wait for two stable frames (byte-identical in legacy mode), so an action does not land
     * while the target is still animating. Bounded; a blinking caret or a clock
     * simply runs the budget out.
     * @param capMs - optional tighter bound for keyboard actions.
     */
    async waitForStableScreen(capMs) {
        const budget = Math.min(capMs ?? Number.POSITIVE_INFINITY, this.document.limits.actionSettleMs ?? 2000);
        if (!(budget > 0))
            return;
        const afterInput = this.lastInputAt !== undefined;
        if (afterInput) {
            const remaining = Math.min(500, budget / 2) - (Date.now() - this.lastInputAt);
            if (remaining > 0)
                await this.host.sleep(remaining);
            this.lastInputAt = undefined;
        }
        if (this.document.limits.smartWait && budget >= 300) {
            const sample = await observe({
                snapshot: signal => this.host.device.snapshot(signal), signal: this.host.signal,
                sleep: ms => this.host.sleep(ms), stats: this.host.observation,
                waitFor: 'stable', lastPollHash: afterInput ? undefined : this.state.lastFrameHash, timeoutMs: budget, intervalMs: 250,
            });
            this.state.lastFrameHash = sample.hash;
            return { data: sample.frame.data, bytes: sample.frame.data.length, hash: sample.hash, rel: '' };
        }
        const deadline = Date.now() + budget;
        let previous = afterInput ? undefined : this.state.lastFrameHash;
        let latest;
        while (Date.now() < deadline) {
            if (this.host.signal.aborted)
                throw aborted();
            latest = await this.freshFrame();
            const hash = latest.hash;
            if (hash === previous) {
                this.state.lastFrameHash = hash;
                return latest;
            }
            previous = hash;
            if (Date.now() + 250 >= deadline)
                break;
            await this.host.sleep(250);
        }
        if (previous !== undefined)
            this.state.lastFrameHash = previous;
        return latest;
    }
    /**
     * Action nodes reachable along the main path, for recognizing a screen that
     * is already a few steps ahead. Stops at the first non-action node so the
     * jump never skips a branch, a variable assignment, or a read.
     */
    lookahead(node, depth = 3) {
        const out = [];
        const seen = new Set([node.id]);
        let cursor = node;
        while (cursor !== undefined && out.length < depth) {
            const port = this.forwardPort(cursor);
            const nextId = port === undefined || port === 'error' ? undefined : cursor.next[port];
            if (nextId === undefined || seen.has(nextId))
                break;
            seen.add(nextId);
            const next = this.document.nodes[nextId];
            if (next === undefined || !isActionType(next.type))
                break;
            out.push(next);
            cursor = next;
        }
        return out;
    }
    /**
     * Ask the vision model which state the screen is really in when it does not
     * match a node's expectation.
     * @returns what to do, or undefined when the model cannot place the screen.
     */
    async diagnose(node, previous, frame) {
        const expected = node.verify?.mode === 'vision' ? node.verify.prompt?.trim() : undefined;
        if (expected === undefined || expected === '')
            return undefined;
        const labels = { expected };
        const beforeText = this.beforeDescription(node, previous);
        if (beforeText !== undefined)
            labels.before = beforeText;
        const ahead = this.lookahead(node).filter(candidate => candidate.verify?.mode === 'vision' && (candidate.verify.prompt ?? '').trim() !== '');
        ahead.forEach((candidate, index) => { labels[`ahead${index + 1}`] = String(candidate.verify?.prompt).trim(); });
        if (labels.before === undefined && ahead.length === 0)
            return undefined;
        const shot = frame ?? await this.capture(`node-${node.id}-diagnose`);
        let verdict;
        try {
            verdict = await this.visionClassify(shot, labels, `The workflow step "${node.name}" just ran. Decide which description the CURRENT screen matches best. Pick "unknown" when none clearly matches (a different page, an unexpected dialog, an error).`);
        }
        catch (error) {
            this.host.log('warn', `automatic diagnosis failed: ${error instanceof Error ? error.message : String(error)}`);
            return undefined;
        }
        this.host.log('info', `diagnosis for "${node.name}": ${verdict.label} — ${verdict.reason}`);
        if (verdict.label === 'expected')
            return { kind: 'expected', reason: verdict.reason };
        if (verdict.label === 'before')
            return { kind: 'before', reason: verdict.reason };
        const match = /^ahead(\d+)$/.exec(verdict.label);
        if (match !== null) {
            const reached = ahead[Number(match[1]) - 1];
            const port = reached === undefined ? undefined : this.forwardPort(reached);
            const jump = reached === undefined || port === undefined ? undefined : reached.next[port];
            if (reached !== undefined && jump !== undefined) {
                // Nodes the target already passed count as visited, so the run panel
                // and `nodes.<id>` expressions reflect the skip.
                for (const skipped of [node, ...ahead.slice(0, Number(match[1]))]) {
                    if (skipped.id !== node.id)
                        this.bumpResult(skipped.id, { status: 'passed', port: 'next' });
                }
                return { kind: 'ahead', jump, nodeName: reached.name, reason: verdict.reason };
            }
        }
        return undefined;
    }
    /** What the screen looked like before this node acted, when the graph says. */
    beforeDescription(node, previous) {
        if (node.precondition?.mode === 'vision' && (node.precondition.prompt ?? '').trim() !== '')
            return node.precondition.prompt?.trim();
        const prior = previous === undefined ? undefined : this.document.nodes[previous];
        if (prior === undefined)
            return undefined;
        if (prior.verify?.mode === 'vision' && (prior.verify.prompt ?? '').trim() !== '')
            return prior.verify.prompt?.trim();
        if (prior.type !== 'wait_until')
            return undefined;
        try {
            const condition = toCondition(prior.config.condition, `${prior.id}.condition`);
            return condition.kind === 'vision' ? condition.prompt : undefined;
        }
        catch {
            return undefined;
        }
    }
    /** A failed precondition may mean the target is ahead; jump when it clearly is. */
    async recoverFromMismatch(node, previous, frame, _what) {
        if (!this.autoRecover)
            return undefined;
        const diagnosis = await this.diagnose(node, previous, frame);
        if (diagnosis?.kind === 'expected') {
            // The node's own effect is already on screen: it was done earlier.
            return { port: 'next', reason: `auto-recovered: ${diagnosis.reason}`, retried: true };
        }
        if (diagnosis?.kind === 'ahead') {
            this.host.log('warn', `node "${node.name}": the screen is already at "${diagnosis.nodeName}"; continuing from there`);
            return { port: 'next', jump: diagnosis.jump, reason: `auto-recovered: screen already past "${diagnosis.nodeName}" — ${diagnosis.reason}`, retried: true };
        }
        return undefined;
    }
    async runWaitUntil(node, config) {
        const timeoutSec = Number(config.timeoutSec ?? 60);
        const pollMs = Number(config.pollMs ?? 1000);
        const deadline = Date.now() + timeoutSec * 1000;
        let last = 'condition never evaluated';
        // OCR can postpone a poll, never select a branch. Use it only after a real
        // negative judgment. Fall back on errors, periodically and near timeout.
        const ocr = this.host.device.ocrContains;
        let hint = ocr && config.condition.kind === 'vision' && node.config.ocrHint
            ? this.visualText(node.config.ocrHint) : undefined;
        let skipped = 0;
        let checked = false;
        let previous;
        while (Date.now() <= deadline) {
            if (this.host.signal.aborted)
                throw aborted();
            let result;
            const condition = config.condition;
            if (hint && checked && skipped < 2 && pollMs <= 1500 &&
                deadline - Date.now() > pollMs + 1500) {
                const signal = AbortSignal.any([this.host.signal, AbortSignal.timeout(1200)]);
                if (this.host.observation)
                    this.host.observation.ocrChecks++;
                const visible = await Promise.race([
                    ocr(hint, signal).catch(() => undefined),
                    new Promise(resolve => signal.addEventListener('abort', () => resolve(undefined), { once: true })),
                ]);
                this.host.signal.throwIfAborted();
                if (visible === undefined || signal.aborted)
                    hint = undefined;
                else if (!visible) {
                    skipped++;
                    if (this.host.observation)
                        this.host.observation.ocrDeferred++;
                    await this.host.sleep(pollMs);
                    continue;
                }
            }
            skipped = 0;
            if (this.document.limits.smartWait && condition.kind === 'vision') {
                if (condition.settleMs)
                    await this.host.sleep(Math.min(condition.settleMs, Math.max(0, deadline - Date.now())));
                if (Date.now() >= deadline)
                    break;
                const frame = await this.pollFrame(`node-${node.id}-check`, deadline, pollMs, previous);
                if (!frame) {
                    await this.host.sleep(pollMs);
                    continue;
                }
                result = await this.visionCheck(frame, condition.prompt, condition.context);
                if (!result.passed)
                    frame.negativeAt ??= Date.now();
                previous = frame;
            }
            else {
                result = await this.evaluateCondition(node, condition, {});
            }
            checked = true;
            last = result.reason;
            if (result.passed)
                return { port: 'ok', reason: result.reason, output: { waitedMs: timeoutSec * 1000 - (deadline - Date.now()) } };
            if (Date.now() + pollMs > deadline)
                break;
            await this.host.sleep(pollMs);
        }
        return { port: 'timeout', reason: `timed out after ${timeoutSec}s: ${last}`, output: { timedOut: true, reason: last } };
    }
    async runLoop(node, config, previous) {
        const body = this.bodySets.get(node.id) ?? new Set();
        const reentry = previous !== undefined && body.has(previous);
        if (!reentry) {
            this.loops.set(node.id, 0);
            if (typeof config.indexVar === 'string')
                this.state.vars[config.indexVar] = 0;
        }
        const iteration = this.loops.get(node.id) ?? 0;
        // `count` is an exact repeat count; otherwise `maxIterations` caps a while-loop.
        const max = typeof config.count === 'number' ? config.count : Number(config.maxIterations ?? 10);
        if (iteration >= max) {
            return { port: 'done', reason: `finished after ${iteration} iteration(s)`, output: { iterations: iteration } };
        }
        if (config.while !== undefined && config.while !== null) {
            const condition = await this.evaluateCondition(node, toCondition(config.while, `${node.id}.while`), {});
            if (!condition.passed) {
                return { port: 'done', reason: `while condition ended the loop: ${condition.reason}`, output: { iterations: iteration } };
            }
        }
        const next = iteration + 1;
        this.loops.set(node.id, next);
        if (typeof config.indexVar === 'string')
            this.state.vars[config.indexVar] = next;
        return { port: 'body', reason: `iteration ${next}/${max}`, output: { iteration: next, total: max } };
    }
    async runImageMatch(node, config) {
        const reference = await this.host.readAsset(this.document.id, String(config.image ?? ''));
        const frame = await this.capture(`node-${node.id}`);
        const referenceHash = sha256(reference);
        const delta = Math.abs(reference.length - frame.bytes);
        const tolerance = Number(config.maxByteDelta ?? 0);
        const passed = referenceHash === frame.hash || (tolerance > 0 && delta <= tolerance);
        return {
            port: passed ? 'true' : 'false',
            reason: passed
                ? (referenceHash === frame.hash ? 'screen matches the reference image exactly' : `screen is within ${tolerance} bytes of the reference (${delta})`)
                : `screen differs from the reference image (${delta} byte delta)`,
            output: { passed, byteDelta: delta },
            after: frame.rel,
        };
    }
    async runScreenChange(node, config) {
        const compareWith = config.compareWith === 'run-start' ? 'run-start' : 'previous';
        const reference = compareWith === 'run-start' ? this.state.runStartHash : this.state.lastFrameHash;
        const frame = await this.capture(`node-${node.id}`);
        if (reference === undefined)
            return { port: 'true', reason: 'no earlier frame to compare with; treating as changed', output: { changed: true }, after: frame.rel };
        const changed = reference !== frame.hash;
        return {
            port: changed ? 'true' : 'false',
            reason: changed ? `screen changed since the ${compareWith} frame` : `screen is identical to the ${compareWith} frame`,
            output: { changed },
            after: frame.rel,
        };
    }
    async runSubflow(node, config) {
        if (this.depth + 1 > MAX_DEPTH)
            throw new NodeFailure(node.id, `subflow depth limit ${MAX_DEPTH} reached`);
        const id = String(config.workflow ?? '');
        const child = await this.host.loadSubflow(id);
        const inputs = (config.inputs ?? {});
        const missing = Object.entries(child.inputs)
            .filter(([name, spec]) => spec.required && inputs[name] === undefined && spec.default === undefined)
            .map(([name]) => name);
        if (missing.length > 0)
            throw new NodeFailure(node.id, `subflow ${id} needs inputs: ${missing.join(', ')}`);
        const resolved = {};
        for (const [name, spec] of Object.entries(child.inputs)) {
            resolved[name] = inputs[name] ?? spec.default;
        }
        const childState = {
            vars: { ...child.vars },
            inputs: resolved,
            visits: {},
            trace: this.state.trace,
            visionCalls: this.state.visionCalls,
            phase: '',
            results: {},
        };
        const limits = { ...child.limits, maxVisionCalls: Math.min(child.limits.maxVisionCalls, this.document.limits.maxVisionCalls) };
        const interpreter = new Interpreter({ ...child, limits }, this.host, childState, {
            depth: this.depth + 1,
            inputs: resolved,
            secretInputs: Object.entries(child.inputs).filter(([, spec]) => spec.type === 'secret').map(([name]) => name),
        });
        let outcome;
        try {
            outcome = await interpreter.run();
        }
        finally {
            this.state.visionCalls = childState.visionCalls;
        }
        if (outcome.disposition === 'uncertain')
            throw new UncertainInput('Subflow result unconfirmed. Check the screen.');
        return {
            port: outcome.result === 'success' ? 'success' : 'failure',
            reason: outcome.reason ?? `subflow ${id} ${outcome.result}`,
            output: outcome.outputs ?? {},
        };
    }
    takeVisionBudget() {
        this.ensureVisionBudget();
        this.state.visionCalls += 1;
    }
    ensureVisionBudget(needed = 1) {
        if (this.state.visionCalls + needed > this.document.limits.maxVisionCalls) {
            throw new VisionBudgetExceeded(`vision budget exhausted after ${this.document.limits.maxVisionCalls} calls; raise limits.maxVisionCalls to allow more`);
        }
    }
    /** Only the last sample gets persisted and judged. Always check moving screens periodically. */
    async pollFrame(tag, deadline, pollMs, previous) {
        const remaining = deadline - Date.now();
        if (remaining < 300)
            return this.capture(tag);
        const sample = await observe({
            snapshot: signal => this.host.device.snapshot(signal), signal: this.host.signal,
            sleep: ms => this.host.sleep(ms), stats: this.host.observation,
            waitFor: 'stable', reference: previous, lastPollHash: previous?.hash, timeoutMs: Math.min(3600, remaining),
        });
        if (previous?.hash === sample.hash)
            return previous;
        // Only defer another negative poll in the same loop. Keep the judged frame
        // as the anchor, so successive small changes cannot drift indefinitely.
        if (previous?.negativeAt !== undefined && !sample.changed && !sample.timedOut &&
            Date.now() < Math.min(previous.negativeAt + RECHECK_MS, deadline - pollMs - 300)) {
            if (this.host.observation)
                this.host.observation.deferredChecks++;
            return undefined;
        }
        return this.capture(tag, sample.frame, sample.hash);
    }
    async capture(tag, supplied, digest) {
        const snapshot = supplied ?? await this.host.device.snapshot(this.host.signal);
        const hash = digest ?? sha256(snapshot.data);
        const rel = await this.host.saveShot(tag, snapshot.data);
        if (this.state.runStartHash === undefined)
            this.state.runStartHash = hash;
        this.state.lastFrameHash = hash;
        return { data: snapshot.data, hash, bytes: snapshot.data.length, rel };
    }
    async visionCheck(frame, condition, context, explicit = false, next) {
        const key = JSON.stringify([frame.hash, condition, context, explicit]);
        const cached = this.visionCache.get(key);
        if (cached !== undefined) {
            if (this.host.observation)
                this.host.observation.cacheHits++;
            return { passed: cached.verdict, reason: `${cached.reason} (cached)` };
        }
        this.takeVisionBudget();
        try {
            const verdict = await this.host.vision.check({ data: frame.data, condition, ...(context === undefined ? {} : { context }),
                ...(next ? { nextTarget: next.intent } : {}) });
            const passed = verdict.passed && (!explicit || /^\s*(?:PASS|通过)[ \t]*(?:\r?\n|$)/i.test(verdict.raw));
            if (passed && next && verdict.candidate?.found && !verdict.candidate.ambiguous && /^\s*PASS[ \t]*(?:\r?\n|$)/i.test(verdict.raw)) {
                this.suggested = { ...next, candidate: { ...verdict.candidate, simple: false, navigation: false }, hash: frame.hash };
            }
            this.visionCache.set(key, { verdict: passed, reason: verdict.reason });
            return { passed, reason: verdict.reason };
        }
        catch (error) {
            throw new Error(`vision check failed: ${error instanceof Error ? error.message : String(error)}`);
        }
    }
    async visionClassify(frame, labels, prompt, query = {}) {
        const key = JSON.stringify([frame.hash, labels, prompt, query]);
        const cached = query.targets || query.strict ? undefined : this.classifyCache.get(key);
        if (cached !== undefined) {
            if (this.host.observation)
                this.host.observation.cacheHits++;
            return cached;
        }
        this.takeVisionBudget();
        try {
            const verdict = await this.host.vision.classify({ ...query, data: frame.data, labels, ...(prompt === undefined ? {} : { prompt }) });
            const label = Object.hasOwn(labels, verdict.label) ? verdict.label : 'unknown';
            const value = { label, reason: verdict.reason, candidate: verdict.candidate, values: verdict.values };
            if (!query.targets && !query.strict)
                this.classifyCache.set(key, value);
            return value;
        }
        catch (error) {
            throw new Error(`vision classify failed: ${error instanceof Error ? error.message : String(error)}`);
        }
    }
    /**
     * Poll one verification spec until it passes or its budget runs out.
     * @param spec - the verification.
     * @param before - frame captured before the action, for `change`.
     * @param tag - run-shot tag.
     * @returns the verdict and the last frame.
     */
    async pollVerify(spec, before, tag, explicit = false, next) {
        const mode = spec.mode ?? 'none';
        if (mode === 'none')
            return { passed: true, reason: 'no verification requested' };
        const settleMs = Math.max(0, spec.settleMs ?? 800);
        if (settleMs > 0)
            await this.host.sleep(settleMs);
        const timeoutSec = Math.max(1, spec.timeoutSec ?? 12);
        const pollMs = Math.max(100, spec.pollMs ?? 600);
        const deadline = Date.now() + timeoutSec * 1000;
        let last = { passed: false, reason: 'no frame captured' };
        while (Date.now() <= deadline) {
            if (this.host.signal.aborted)
                throw aborted();
            const frame = mode === 'vision' && this.document.limits.smartWait
                ? await this.pollFrame(tag, deadline, pollMs, last.frame)
                : await this.capture(tag);
            if (!frame) {
                await this.host.sleep(pollMs);
                continue;
            }
            try {
                last = { ...(await this.judgeSpec(spec, frame, before, explicit, next)), frame };
                if (!last.passed)
                    frame.negativeAt ??= Date.now();
            }
            catch (error) {
                if (error.name === 'AbortError' || this.host.signal.aborted)
                    throw aborted();
                if (error instanceof VisionBudgetExceeded)
                    throw error;
                // One failed model call (timeout, truncated reply) is one failed poll,
                // not a failed node: keep polling until the check's own budget ends.
                const message = error instanceof Error ? error.message : String(error);
                this.host.log('warn', `${tag}: ${message}; checking again`);
                last = { passed: false, reason: message, frame };
            }
            if (last.passed)
                return last;
            if (Date.now() + pollMs > deadline)
                break;
            await this.host.sleep(pollMs);
        }
        return last;
    }
    async judgeSpec(spec, frame, before, explicit = false, next) {
        const mode = spec.mode ?? 'none';
        if (mode === 'change') {
            const requireChange = spec.changed ?? true;
            const reference = before?.hash ?? this.state.lastFrameHash;
            if (reference === undefined)
                return { passed: requireChange, reason: 'no prior frame to compare; treating as passed' };
            // `state.lastFrameHash` was just replaced by this frame, so compare against
            // the explicit reference captured before the action.
            const changed = reference !== frame.hash;
            return { passed: changed === requireChange, reason: changed ? 'screen changed' : 'screen did not change' };
        }
        if (mode === 'image') {
            const reference = await this.host.readAsset(this.document.id, spec.image ?? '');
            const referenceHash = sha256(reference);
            if (referenceHash === frame.hash)
                return { passed: true, reason: 'screen matches the reference image' };
            const delta = Math.abs(reference.length - frame.bytes);
            if (!explicit && spec.maxByteDelta !== undefined && delta <= spec.maxByteDelta) {
                return { passed: true, reason: `screen is similar to the reference image (${delta} byte delta)` };
            }
            return { passed: false, reason: `screen differs from the reference image (${delta} byte delta)` };
        }
        if (mode === 'vision') {
            const verdict = await this.visionCheck(frame, spec.prompt?.trim() || 'the screen shows progress away from the previous state', undefined, explicit, next);
            return { passed: verdict.passed, reason: verdict.reason };
        }
        return { passed: false, reason: `unsupported verification mode ${JSON.stringify(mode)}` };
    }
    async evaluateCondition(node, condition, extra) {
        switch (condition.kind) {
            case 'expr': {
                const parsed = parseExpression(condition.expr);
                const value = evaluateExpression(parsed, this.scope(extra));
                return { passed: evaluateTruth(parsed, this.scope(extra)), reason: `expression ${JSON.stringify(condition.expr)} = ${JSON.stringify(value)}` };
            }
            case 'vision': {
                if ((condition.settleMs ?? 0) > 0)
                    await this.host.sleep(condition.settleMs ?? 0);
                const frame = await this.capture(`node-${node.id}-check`);
                const verdict = await this.visionCheck(frame, condition.prompt, condition.context);
                return { passed: verdict.passed, reason: verdict.reason };
            }
            case 'image': {
                const frame = await this.capture(`node-${node.id}-check`);
                const verdict = await this.judgeSpec({ mode: 'image', image: condition.image, maxByteDelta: condition.maxByteDelta }, frame, undefined);
                return verdict;
            }
            case 'change': {
                const reference = this.state.lastFrameHash;
                const frame = await this.capture(`node-${node.id}-check`);
                if (reference === undefined)
                    return { passed: condition.changed, reason: 'no earlier frame to compare; treating as changed' };
                const changed = reference !== frame.hash;
                return { passed: changed === condition.changed, reason: changed ? 'screen changed' : 'screen did not change' };
            }
            case 'all': {
                for (const item of condition.items) {
                    const verdict = await this.evaluateCondition(node, item, extra);
                    if (!verdict.passed)
                        return { passed: false, reason: verdict.reason };
                }
                return { passed: true, reason: 'every condition held' };
            }
            case 'any': {
                let last = 'no condition held';
                for (const item of condition.items) {
                    const verdict = await this.evaluateCondition(node, item, extra);
                    if (verdict.passed)
                        return { passed: true, reason: verdict.reason };
                    last = verdict.reason;
                }
                return { passed: false, reason: last };
            }
            case 'not': {
                const verdict = await this.evaluateCondition(node, condition.item, extra);
                return { passed: !verdict.passed, reason: `not (${verdict.reason})` };
            }
            default:
                return { passed: false, reason: 'unsupported condition' };
        }
    }
}
/** Ports a node exposes; re-exported for the runner's awaiting UI. */
export function nodePorts(node) {
    return portsForNode(node.type, node.config).map(port => port.name);
}
/** Release events, re-exported so the runner does not import the action module. */
export function releaseEvents() {
    return releaseAllEvents();
}
