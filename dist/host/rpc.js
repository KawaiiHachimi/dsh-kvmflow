import { deviceCapabilities, deviceFeatures } from './device.js';
/** Authenticated browser RPC surface for the KVMFlow panel. */
import { keySteps, review, summarizeSteps, updateKeyStep } from './review.js';
import { GlError } from './gl-transport.js';
import { DeviceTlsError, inspectCertificate } from './device-tls.js';
import { NanoError } from './nano-transport.js';
import { LinkrError, validateEvent } from './linkr.js';
import { imageFacts, toBase64 } from './image.js';
import { StoreError } from './store.js';
import { YamlError } from './yaml.js';
import { FlowInvalidError } from './flow/service.js';
import { describeModel, listAvailableModels } from './model.js';
import { recordingOwnerOf } from '../shared/ownership.js';
function fail(code, message, details = {}) {
    return { ok: false, error: { code, message, details } };
}
function isRecord(value) {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function str(value) {
    return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined;
}
function describe(error) {
    if (error instanceof FlowInvalidError)
        return fail('kvmflow/INVALID_FLOW', error.message, { issues: error.issues });
    if (error instanceof DeviceTlsError)
        return fail('kvmflow/' + error.code, error.message);
    if (error instanceof NanoError)
        return fail('kvmflow/nanokvm/' + error.code, error.message);
    if (error instanceof GlError)
        return fail(`kvmflow/glkvm/${error.code}`, error.message);
    if (error instanceof LinkrError)
        return fail(`kvmflow/linkr/${error.code}`, error.message);
    if (error instanceof StoreError)
        return fail(`kvmflow/${error.code}`, error.message);
    if (error instanceof YamlError)
        return fail('kvmflow/yaml', error.message);
    return fail('kvmflow/internal', error instanceof Error ? error.message : String(error));
}
/** One authority per busy device: the same source the Host enforces on input and recording calls. */
function controlStates(deps) {
    const recording = deps.recorder.current();
    const smart = deps.smart.view();
    const states = {};
    for (const claim of deps.recorder.controls.snapshot()) {
        let source = 'idle';
        let humanInput = claim.paused;
        let recordingId;
        switch (claim.kind) {
            case 'recording': {
                const current = recording?.deviceId === claim.deviceId ? recording : undefined;
                source = recordingOwnerOf(current) ?? claim.source ?? 'manual';
                humanInput = source === 'manual' ||
                    (source === 'smart' && smart?.status === 'human' && smart.deviceId === claim.deviceId);
                if (current !== undefined)
                    recordingId = current.id;
                break;
            }
            case 'run':
                source = 'run';
                break;
            case 'test':
                source = 'test';
                break;
            case 'panel':
                source = 'manual';
                humanInput = true;
                break;
            case 'agent':
                source = 'smart';
                break;
            case 'native':
                source = 'live';
                humanInput = true;
                break;
            case 'display':
                source = 'display';
                break;
        }
        states[claim.deviceId] = {
            source,
            deviceId: claim.deviceId,
            ...(recordingId === undefined ? {} : { recordingId }),
            humanInput,
        };
    }
    return states;
}
/**
 * Handle one KVMFlow RPC endpoint.
 * @param deps - store, recorder, runner, and KVM client factory.
 * @param endpoint - method name.
 * @param payload - JSON payload.
 * @returns a Connection RPC result.
 */
export async function handleRpc(deps, endpoint, payload) {
    const args = isRecord(payload) ? payload : {};
    try {
        if (['record.review', 'record.delete', 'record.updateStep'].includes(endpoint) &&
            deps.panel?.draftingNow(str(args.id) ?? str(args.recordingId) ?? ''))
            return fail('kvmflow/BUSY', '正在生成草稿，请稍后再编辑录制。 / Draft in progress. Edit the recording afterwards.');
        if (endpoint.startsWith('smart.') && args.recordingId !== undefined) {
            const session = deps.smart.view();
            if (args.recordingId !== session?.recordingId || (endpoint !== 'smart.stop' && args.controlEpoch !== undefined && args.controlEpoch !== session.controlEpoch)) {
                return fail('kvmflow/SMART_SESSION', 'The smart session changed. Refresh the panel.');
            }
        }
        switch (endpoint) {
            case 'state': {
                // `activeRun` is only a live run; finished runs remain in `recentRuns`
                // so the panel never disables "Run" because of a previous attempt.
                const state = await deps.store.state({ recording: deps.recorder.current(), run: deps.runner.activeRun() });
                const smartSession = deps.smart.view();
                const cuaSession = deps.cua?.view() ?? null;
                const drafts = deps.panel?.draftStatus();
                return { ok: true, value: { ...state, controls: controlStates(deps), nativePlanner: deps.panel?.nativeAvailable() ?? false, drafts, ...(smartSession === undefined ? {} : { smartSession }), cuaSession } };
            }
            case 'device.certificate': {
                return { ok: true, value: { fingerprint: await inspectCertificate(args.baseUrl) } };
            }
            case 'device.capabilities': {
                const device = deps.store.getDevice(str(args.deviceId));
                const client = deps.clientFor(device);
                return { ok: true, value: await deviceCapabilities(device, client) };
            }
            case 'device.add': {
                const device = await deps.store.addDevice({
                    name: args.name,
                    driver: args.driver, fingerprint: args.fingerprint,
                    baseUrl: args.baseUrl,
                    token: args.token,
                    username: args.username,
                    password: args.password,
                    notes: args.notes,
                });
                return { ok: true, value: { device, defaultDeviceId: deps.store.defaultDeviceId() ?? null } };
            }
            case 'device.update': {
                const id = str(args.id);
                if (id === undefined)
                    return fail('kvmflow/INVALID_INPUT', 'id is required');
                const reconnect = ['baseUrl', 'token', 'username', 'password', 'fingerprint'].some(key => key in args);
                if (reconnect)
                    deps.recorder.controls.assertIdle(id);
                const device = await deps.store.updateDevice(id, args);
                if (reconnect)
                    deps.forgetDevice?.(id);
                return { ok: true, value: { device } };
            }
            case 'device.remove': {
                const id = str(args.id);
                if (id === undefined)
                    return fail('kvmflow/INVALID_INPUT', 'id is required');
                deps.recorder.controls.assertIdle(id);
                await deps.store.removeDevice(id);
                deps.forgetDevice?.(id);
                return { ok: true, value: { removed: id } };
            }
            case 'device.probe': {
                const device = deps.store.getDevice(str(args.deviceId));
                const probe = await deps.clientFor(device).probe();
                return { ok: true, value: { deviceId: device.id, probe } };
            }
            case 'screen.snapshot': {
                const device = deps.store.getDevice(str(args.deviceId));
                if (args.polling === true && !deviceFeatures(device).snapshotPolling)
                    return { ok: true, value: { skipped: true } };
                const width = typeof args.previewWidth === 'number' && deviceFeatures(device).snapshotWidths.includes(args.previewWidth) ? args.previewWidth : undefined;
                const client = deps.clientFor(device);
                const snapshot = args.polling === true && client.pollPreview ? await client.pollPreview() : await client.snapshot(undefined, width);
                if (!snapshot)
                    return { ok: true, value: { skipped: true } };
                const facts = imageFacts(snapshot.data);
                return {
                    ok: true,
                    value: {
                        deviceId: device.id,
                        width: facts.width,
                        height: facts.height,
                        bytes: facts.bytes,
                        sha256: facts.sha256,
                        capturedAt: snapshot.capturedAt,
                        mediaType: 'image/jpeg',
                        data: toBase64(snapshot.data),
                    },
                };
            }
            case 'screen.ocr': {
                const device = deps.store.getDevice(str(args.deviceId));
                deps.recorder.controls.assertIdle(device.id);
                const client = deps.clientFor(device);
                if (!client.readText)
                    return fail('kvmflow/UNSUPPORTED', 'Device OCR unavailable');
                const release = deps.recorder.controls.acquire(device.id, 'test');
                try {
                    if (!(await client.capabilities?.())?.ocr)
                        return fail('kvmflow/UNSUPPORTED', 'Device OCR not enabled');
                    return { ok: true, value: { text: await client.readText() } };
                }
                finally {
                    release();
                }
            }
            case 'screen.control': {
                if (!Array.isArray(args.events) || args.events.length === 0)
                    return fail('kvmflow/INVALID_INPUT', 'events must be a non-empty array');
                const events = args.events.map((event, index) => validateEvent(event, index));
                const device = deps.store.getDevice(str(args.deviceId));
                if (events.some(event => event[0] === 'mouse_rel' && event.slice(1).some(Boolean)) &&
                    (deps.recorder.current()?.deviceId === device.id || deps.runner.activeRun()?.deviceId === device.id)) {
                    return fail('kvmflow/DEVICE_BUSY', '相对移动仅用于手动预览。 / Relative movement is for manual preview only.');
                }
                if (args.previewMove === true) {
                    const [move] = events;
                    if (device.driver !== 'nanokvm' || events.length !== 1 || move[0] !== 'mouse_abs' || move[1] || move[4] || move[5])
                        return fail('kvmflow/INVALID_INPUT', 'Invalid preview move');
                    // A delayed hover must never become a recorded event or a manual takeover.
                    deps.recorder.controls.assertIdle(device.id);
                }
                await deps.smart.humanInput(device, events, str(args.recordingId), typeof args.controlEpoch === 'number' ? args.controlEpoch : undefined);
                return { ok: true, value: { deviceId: device.id, sent: events.length } };
            }
            case 'record.start': {
                const device = deps.store.getDevice(str(args.deviceId));
                deps.smart.clearFinished();
                const recording = await deps.recorder.start(device, str(args.name) ?? `录制 ${new Date().toLocaleString()}`, str(args.description) ?? '');
                return { ok: true, value: { recording } };
            }
            case 'record.stop': {
                if (deps.recorder.current()?.mode === 'ai')
                    return fail('kvmflow/SMART_ACTIVE', 'Use smart.stop.');
                const recording = await deps.recorder.stop();
                return { ok: true, value: { recording } };
            }
            case 'record.markStep': {
                const device = deps.store.getDevice(str(args.deviceId));
                if (deps.recorder.current()?.mode === 'ai')
                    return fail('kvmflow/SMART_ACTIVE', 'Smart recording manages its own steps.');
                const step = await deps.recorder.markStep(device, str(args.name) ?? '步骤', str(args.description) ?? '');
                return { ok: true, value: { step } };
            }
            case 'record.updateStep': {
                const stepId = str(args.stepId);
                if (stepId === undefined)
                    return fail('kvmflow/INVALID_INPUT', 'stepId is required');
                const patch = {
                    name: str(args.name),
                    description: typeof args.description === 'string' ? args.description : undefined,
                };
                try {
                    const step = await deps.recorder.updateStep(stepId, patch);
                    if (str(args.recordingId) === undefined || deps.recorder.current()?.id === str(args.recordingId))
                        deps.panel?.invalidateDraft(str(args.recordingId) ?? deps.recorder.current()?.id ?? '');
                    return { ok: true, value: { step } };
                }
                catch (error) {
                    const recordingId = str(args.recordingId);
                    if (error instanceof StoreError && error.code === 'CUA_ACTIVE' &&
                        (recordingId === undefined || recordingId === deps.recorder.current()?.id))
                        throw error;
                    if (recordingId === undefined)
                        throw error;
                    const recording = await deps.store.getRecording(recordingId);
                    const step = updateKeyStep(recording, stepId, patch);
                    await deps.store.saveRecording(recording);
                    deps.panel?.invalidateDraft(recording.id);
                    return { ok: true, value: { step } };
                }
            }
            case 'record.removeLastStep': {
                if (deps.recorder.current()?.mode === 'ai')
                    return fail('kvmflow/SMART_ACTIVE', 'Smart recording manages its own steps.');
                await deps.recorder.removeLastStep();
                return { ok: true, value: { ok: true } };
            }
            case 'record.get': {
                const id = str(args.id) ?? deps.recorder.current()?.id;
                if (id === undefined)
                    return fail('kvmflow/NO_RECORDING', 'no recording id and no active recording');
                const recording = await deps.store.getRecording(id);
                return { ok: true, value: { recording, candidates: summarizeSteps(recording, keySteps(recording)) } };
            }
            case 'record.review': {
                const id = str(args.id) ?? '';
                if (deps.recorder.current()?.origin === 'kvm-cua' && deps.recorder.current()?.id === id)
                    return fail('kvmflow/CUA_ACTIVE', 'Background KVM CUA owns this recording. Stop it with cua.stop before reviewing it.');
                const recording = review(await deps.store.getRecording(id), args.ids);
                await deps.store.saveRecording(recording);
                deps.panel?.invalidateDraft(recording.id);
                return { ok: true, value: { recording } };
            }
            case 'record.delete': {
                const id = str(args.id);
                if (id === undefined)
                    return fail('kvmflow/INVALID_INPUT', 'id is required');
                if (deps.recorder.current()?.id === id)
                    return fail('kvmflow/RECORDING_ACTIVE', 'Stop the active recording before deleting it.');
                await deps.store.deleteRecording(id);
                deps.panel?.invalidateDraft(id);
                return { ok: true, value: { removed: id } };
            }
            case 'record.draft': {
                if (!deps.panel || !str(args.id))
                    return fail('kvmflow/UNAVAILABLE', 'Panel drafting unavailable');
                if (args.mode !== undefined && args.mode !== 'smart' && args.mode !== 'sequence')
                    return fail('kvmflow/INVALID_INPUT', 'Unknown draft mode');
                if (args.retryStepId !== undefined && (typeof args.retryStepId !== 'string' || args.retryStepId.trim() === ''))
                    return fail('kvmflow/INVALID_INPUT', 'retryStepId must be a step id');
                return { ok: true, value: await deps.panel.draft(str(args.id), args.mode, false, str(args.retryStepId)) };
            }
            case 'record.preflight': {
                if (!deps.panel || !str(args.id))
                    return fail('kvmflow/UNAVAILABLE', 'Panel drafting unavailable');
                return { ok: true, value: await deps.panel.preflight(str(args.id), args.mode === 'sequence' ? 'sequence' : 'smart') };
            }
            case 'record.draftStatus': {
                if (!deps.panel || !str(args.id))
                    return fail('kvmflow/UNAVAILABLE', 'Panel drafting unavailable');
                return { ok: true, value: await deps.panel.draftStatusOf(str(args.id)) };
            }
            case 'record.supplement': {
                if (!deps.panel || !str(args.id))
                    return fail('kvmflow/UNAVAILABLE', 'Panel drafting unavailable');
                const stepId = str(args.stepId);
                if (stepId === undefined)
                    return fail('kvmflow/INVALID_INPUT', 'stepId is required');
                return { ok: true, value: await deps.panel.supplement(str(args.id), stepId, {
                        ...(args.target === undefined ? {} : { target: args.target }),
                        ...(args.context === undefined ? {} : { context: args.context }),
                        ...(args.expect === undefined ? {} : { expect: args.expect }),
                        ...(args.area === undefined ? {} : { area: args.area }),
                        ...(args.until === undefined ? {} : { until: args.until }),
                    }) };
            }
            case 'record.cancelDraft': {
                if (!deps.panel || !str(args.id))
                    return fail('kvmflow/UNAVAILABLE', 'Panel drafting unavailable');
                return { ok: true, value: await deps.panel.cancelDraft(str(args.id)) };
            }
            case 'smart.start': {
                const embedded = args.mode === 'panel';
                if (embedded && !deps.panel)
                    return fail('kvmflow/UNAVAILABLE', 'Panel recording unavailable');
                const limit = args.maxInputs;
                if (limit !== undefined && (!embedded || typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > 40))
                    return fail('kvmflow/INVALID_INPUT', 'AI 输入次数上限须为 1 到 40 的整数 / Expected 1–40 actions.');
                if (args.planner !== undefined && (!embedded || !['native', 'single', 'auto'].includes(String(args.planner))))
                    return fail('kvmflow/INVALID_INPUT', '请选择有效的录制模式 / Invalid recording mode.');
                const native = embedded && args.planner !== 'single' && deps.panel.nativeAvailable();
                if (args.planner === 'native' && !native)
                    return fail('kvmflow/UNAVAILABLE', '当前 DSH 未提供 Agent Loop / DSH Agent Loop unavailable.');
                if (embedded)
                    await deps.panel.ready();
                const device = deps.store.getDevice(str(args.deviceId));
                const result = await deps.smart.start({
                    device,
                    ...(str(args.name) === undefined ? {} : { name: str(args.name) }),
                    ...(str(args.description) === undefined ? {} : { description: str(args.description) }),
                    goal: str(args.goal) ?? '',
                    routeHint: str(args.routeHint),
                    ...(str(args.expected) === undefined ? {} : { expected: str(args.expected) }),
                });
                if (embedded) {
                    deps.panel.launch(result.session, typeof limit === 'number' ? limit : undefined, native, args.autoArrange === true);
                    return { ok: true, value: { session: deps.smart.view(), recording: result.recording } };
                }
                return { ok: true, value: result };
            }
            case 'cua.start': {
                if (!deps.cua)
                    return fail('kvmflow/UNAVAILABLE', 'Background KVM CUA unavailable');
                const view = await deps.cua.start({
                    deviceId: str(args.deviceId),
                    ...(str(args.name) === undefined ? {} : { name: str(args.name) }),
                    goal: str(args.goal) ?? '',
                    ...(str(args.expected) === undefined ? {} : { expected: str(args.expected) }),
                });
                return { ok: true, value: { session: view } };
            }
            case 'cua.status': {
                return { ok: true, value: { session: deps.cua?.view() ?? null } };
            }
            case 'cua.stop': {
                if (!deps.cua)
                    return fail('kvmflow/UNAVAILABLE', 'Background KVM CUA unavailable');
                return { ok: true, value: { session: await deps.cua.stop() ?? null } };
            }
            case 'cua.clear': {
                await deps.cua?.clear();
                return { ok: true, value: { session: null } };
            }
            case 'smart.status': {
                return { ok: true, value: { session: deps.smart.view() ?? null } };
            }
            case 'smart.prompt': {
                return { ok: true, value: { prompt: deps.smart.prompt() } };
            }
            case 'smart.guidance': {
                const text = str(args.text);
                if (text === undefined)
                    return fail('kvmflow/INVALID_INPUT', 'text is required');
                return { ok: true, value: { session: await deps.smart.guidance(text) } };
            }
            case 'smart.takeover': {
                return { ok: true, value: { session: await deps.smart.takeover(args.mode) } };
            }
            case 'smart.handback': {
                return { ok: true, value: { session: await deps.smart.handback(str(args.note)) } };
            }
            case 'smart.stop': {
                return { ok: true, value: await deps.smart.stop(str(args.note)) };
            }
            case 'smart.clear': {
                deps.smart.clear();
                return { ok: true, value: { ok: true } };
            }
            case 'workflow.list': {
                return { ok: true, value: { workflows: await deps.store.listWorkflows() } };
            }
            case 'workflow.get':
            case 'flow.get': {
                const id = str(args.id);
                if (id === undefined)
                    return fail('kvmflow/INVALID_INPUT', 'id is required');
                const runId = str(args.runId);
                const snapshot = runId && await deps.runner.runGraph(runId, id);
                return { ok: true, value: snapshot || await deps.flows.view(id) };
            }
            case 'flow.publish':
                return { ok: true, value: await deps.flows.publish(str(args.runId) ?? '') };
            case 'flow.fork':
                return { ok: true, value: await deps.flows.fork(str(args.id) ?? '') };
            case 'flow.catalog':
                return { ok: true, value: { nodes: deps.flows.catalog() } };
            case 'flow.check': {
                const result = deps.flows.check({
                    ...(typeof args.yaml === 'string' ? { yaml: args.yaml } : {}),
                    ...(args.document === undefined ? {} : { document: args.document }),
                    ...(str(args.id) === undefined ? {} : { id: str(args.id) }),
                });
                return { ok: true, value: result };
            }
            case 'workflow.save':
            case 'flow.save': {
                const id = str(args.id);
                const yaml = typeof args.yaml === 'string' && args.yaml.trim() !== '' ? args.yaml : undefined;
                if (yaml === undefined && args.document === undefined) {
                    return fail('kvmflow/INVALID_INPUT', 'yaml or document is required');
                }
                const view = await deps.flows.save({
                    ...(id === undefined ? {} : { id }),
                    ...(typeof args.expectedUpdatedAt === 'number' && Number.isFinite(args.expectedUpdatedAt) ? { expectedUpdatedAt: args.expectedUpdatedAt } : {}),
                    ...(yaml === undefined ? {} : { yaml }),
                    ...(args.document === undefined ? {} : { document: args.document }),
                    ...(isRecord(args.layout) ? { layout: args.layout } : {}),
                    strict: args.strict === true,
                });
                return { ok: true, value: view };
            }
            case 'flow.patch': {
                const id = str(args.id);
                if (id === undefined)
                    return fail('kvmflow/INVALID_INPUT', 'id is required');
                if (!Array.isArray(args.ops))
                    return fail('kvmflow/INVALID_INPUT', 'ops must be a list');
                return { ok: true, value: await deps.flows.patch(id, args.ops, args.strict !== false) };
            }
            case 'flow.layout': {
                const id = str(args.id);
                if (id === undefined || !isRecord(args.layout))
                    return fail('kvmflow/INVALID_INPUT', 'id and layout are required');
                await deps.flows.saveLayout(id, args.layout);
                return { ok: true, value: { saved: id } };
            }
            case 'flow.testNode': {
                const id = str(args.id);
                const nodeId = str(args.nodeId);
                if (id === undefined || nodeId === undefined)
                    return fail('kvmflow/INVALID_INPUT', 'id and nodeId are required');
                return { ok: true, value: await deps.runner.nodeTest(id, nodeId, str(args.deviceId)) };
            }
            case 'flow.compose': {
                if (!Array.isArray(args.items) || args.items.length === 0) {
                    return fail('kvmflow/INVALID_INPUT', 'items must be a non-empty list of { workflowId, onFailure? }');
                }
                const mode = args.mode === 'inline' ? 'inline' : 'subflow';
                const items = args.items.map((item) => ({
                    workflowId: typeof item === 'string' ? item : String(item?.workflowId ?? ''),
                    ...(item?.onFailure === 'continue' || item?.onFailure === 'abort' || item?.onFailure === 'pause'
                        ? { onFailure: item.onFailure }
                        : {}),
                })).filter((item) => item.workflowId !== '');
                if (items.length === 0)
                    return fail('kvmflow/INVALID_INPUT', 'each item needs a workflowId');
                const view = await deps.flows.compose({
                    name: str(args.name) ?? 'Composed workflow',
                    ...(str(args.description) === undefined ? {} : { description: str(args.description) }),
                    ...(str(args.deviceId) === undefined ? {} : { deviceId: str(args.deviceId) }),
                    mode,
                    items,
                });
                return { ok: true, value: view };
            }
            case 'workflow.create': {
                const view = await deps.flows.create({
                    name: str(args.name) ?? 'New workflow',
                    ...(str(args.description) === undefined ? {} : { description: str(args.description) }),
                    ...(str(args.deviceId) === undefined ? {} : { deviceId: str(args.deviceId) }),
                    ...(str(args.recordingId) === undefined ? {} : { recordingId: str(args.recordingId) }),
                });
                return { ok: true, value: view };
            }
            case 'workflow.delete': {
                const id = str(args.id);
                if (id === undefined)
                    return fail('kvmflow/INVALID_INPUT', 'id is required');
                await deps.store.deleteWorkflow(id);
                return { ok: true, value: { removed: id } };
            }
            case 'model.list': {
                return { ok: true, value: await listAvailableModels(deps.ctx) };
            }
            case 'model.describe': {
                const choice = str(args.provider) && str(args.model) ? { provider: str(args.provider), model: str(args.model) } : undefined;
                return { ok: true, value: await describeModel(deps.ctx, choice, AbortSignal.timeout(8000)) };
            }
            case 'run.start': {
                const vm = isRecord(args.visionModel) && typeof args.visionModel.provider === 'string' && typeof args.visionModel.model === 'string' && args.visionModel.provider !== '' && args.visionModel.model !== ''
                    ? { provider: args.visionModel.provider, model: args.visionModel.model }
                    : undefined;
                const run = await deps.runner.start(str(args.workflowId) ?? '', str(args.deviceId), {
                    armBios: args.armBios !== false,
                    autoHot: args.autoHot === true,
                    strictReplay: args.strictReplay === true, expected: str(args.expected),
                    ...(str(args.startNode) === undefined || str(args.startNode) === '' ? {} : { startNode: str(args.startNode) }),
                    ...(isRecord(args.inputs) ? { inputs: args.inputs } : {}),
                    ...(vm === undefined ? {} : { visionModel: vm }),
                });
                return { ok: true, value: { run } };
            }
            case 'run.repair.preview': {
                const id = str(args.id);
                if (!id)
                    return fail('kvmflow/INVALID_INPUT', 'Run id required');
                return { ok: true, value: await deps.runner.previewRepair(id, str(args.hint) ?? '') };
            }
            case 'run.repair.apply': {
                const id = str(args.id) ?? '', pause = str(args.pause) ?? '';
                const run = await deps.runner.applyRepair(id, pause, { ticket: str(args.ticket), workflowId: str(args.workflowId) });
                return { ok: true, value: { run } };
            }
            case 'run.repair.save': {
                const id = str(args.id), ticket = str(args.ticket);
                if (!id || !ticket)
                    return fail('kvmflow/INVALID_INPUT', 'Run id and proposal required');
                return { ok: true, value: await deps.runner.saveRepair(id, ticket) };
            }
            case 'run.hot.ai':
            case 'run.hot.stop':
            case 'run.hot.edit':
            case 'run.hot.preview':
            case 'run.hot.apply': {
                const id = str(args.id) ?? '', pause = str(args.pause) ?? '';
                if (endpoint === 'run.hot.ai')
                    return { ok: true, value: { run: await deps.runner.aiHot(id, pause, str(args.hint) ?? '') } };
                if (endpoint === 'run.hot.stop')
                    return { ok: true, value: { run: await deps.runner.stopAiHot(id, pause) } };
                if (endpoint === 'run.hot.edit')
                    return { ok: true, value: await deps.runner.editPaused(id, pause) };
                if (endpoint === 'run.hot.preview')
                    return { ok: true, value: await deps.runner.previewHot(id, pause, str(args.workflowId) ?? '') };
                return { ok: true, value: { run: await deps.runner.applyHot(id, pause, str(args.ticket) ?? '') } };
            }
            case 'run.get': {
                const id = str(args.id);
                const active = deps.runner.activeRun();
                const run = id === undefined ? await deps.runner.latestRun() : active?.id === id ? active : await deps.store.getRun(id);
                if (run?.awaiting?.kind === 'failure' && !run.awaiting.evidence && !run.awaiting.workflowId) {
                    const evidence = await deps.store.failureShot(run);
                    if (evidence)
                        return { ok: true, value: { run: { ...run, awaiting: { ...run.awaiting, evidence } } } };
                }
                return { ok: true, value: { run: run ?? null } };
            }
            case 'run.lastInputs': {
                const id = str(args.workflowId);
                if (id === undefined)
                    return fail('kvmflow/INVALID_INPUT', 'workflowId is required');
                return { ok: true, value: { inputs: deps.runner.rememberedInputs(id) ?? null } };
            }
            case 'run.control': {
                const id = str(args.id);
                if (id === undefined)
                    return fail('kvmflow/INVALID_INPUT', 'id is required');
                const action = str(args.action);
                if (action === undefined)
                    return fail('kvmflow/INVALID_INPUT', 'action is required');
                const run = await deps.runner.control(id, action, {
                    ...(str(args.port) === undefined ? {} : { port: str(args.port) }),
                    ...(str(args.option) === undefined ? {} : { option: str(args.option) }),
                    ...(str(args.nodeId) === undefined ? {} : { nodeId: str(args.nodeId) }),
                });
                return { ok: true, value: { run } };
            }
            case 'settings.set': {
                const settings = await deps.store.saveSettings(args.settings);
                return { ok: true, value: { settings } };
            }
            case 'run.list': {
                return { ok: true, value: { runs: await deps.store.listRuns(30) } };
            }
            case 'run.delete': {
                const id = str(args.id);
                if (id === undefined)
                    return fail('kvmflow/INVALID_INPUT', 'id is required');
                if (deps.runner.activeRun()?.id === id) {
                    return fail('kvmflow/RUN_ACTIVE', 'cannot delete an active run; abort it first');
                }
                await deps.store.deleteRun(id);
                return { ok: true, value: { removed: id } };
            }
            case 'run.clear': {
                const removed = await deps.store.clearRuns(deps.runner.activeRun()?.id);
                return { ok: true, value: { removed } };
            }
            case 'history.list': {
                return { ok: true, value: { items: await deps.store.readTextHistory(), path: deps.store.textHistoryPath } };
            }
            case 'history.add': {
                if (deps.smart.suppressHistory)
                    return fail('kvmflow/HISTORY_PAUSED', 'Text history is paused during this takeover.');
                const text = typeof args.text === 'string' ? args.text : '';
                if (text === '')
                    return fail('kvmflow/INVALID_INPUT', 'text is required');
                return { ok: true, value: { items: await deps.store.addTextHistory(text) } };
            }
            case 'history.remove': {
                const text = typeof args.text === 'string' ? args.text : '';
                if (text === '')
                    return fail('kvmflow/INVALID_INPUT', 'text is required');
                return { ok: true, value: { items: await deps.store.removeTextHistory(text) } };
            }
            case 'history.clear': {
                return { ok: true, value: { items: await deps.store.clearTextHistory() } };
            }
            case 'mouse.mode': {
                const id = str(args.deviceId);
                if (!id || typeof args.absolute !== 'boolean')
                    return fail('kvmflow/INVALID_INPUT', 'Device and mouse mode required.');
                const device = deps.store.getDevice(id);
                const target = device.driver === 'linkr' ? deps.sessionFor(device) : deps.clientFor(device);
                if (!target.setMouseMode)
                    return fail('kvmflow/UNSUPPORTED', 'Device has no mouse mode setting.');
                const release = deps.recorder.controls.acquire(id, 'display');
                try {
                    await target.setMouseMode(args.absolute);
                    return { ok: true, value: { deviceId: id, absolute: args.absolute } };
                }
                finally {
                    release();
                }
            }
            case 'video.set': {
                const id = str(args.deviceId), key = str(args.key), value = str(args.value);
                if (!id || !key || !value || args.confirmed !== true)
                    return fail('kvmflow/INVALID_INPUT', 'Confirm the video setting for a specific device first.');
                const device = deps.store.getDevice(id);
                const target = device.driver === 'linkr' ? deps.sessionFor(device) : deps.clientFor(device);
                if (!target.setVideo)
                    return fail('kvmflow/UNSUPPORTED', 'Video settings unavailable.');
                const release = deps.recorder.controls.acquire(id, 'display');
                try {
                    await target.setVideo(key, value);
                    return { ok: true, value: { deviceId: id, key, value } };
                }
                finally {
                    release();
                }
            }
            case 'rtc.open':
            case 'rtc.answer':
            case 'rtc.keep':
            case 'rtc.close': {
                const device = deps.store.getDevice(str(args.deviceId));
                if (device.driver === 'linkr' && (endpoint === 'rtc.keep' || endpoint === 'rtc.close')) {
                    const id = str(args.id);
                    if (!id || !str(args.deviceId))
                        return fail('kvmflow/INVALID_INPUT', 'Linkr preview ID required.');
                    const session = deps.sessionFor(device);
                    if (endpoint === 'rtc.keep')
                        await session.keepVideo(id);
                    else {
                        const channel = session.closeVideo(id);
                        if (channel)
                            await deps.liveInput?.close(channel, device.id);
                    }
                    return { ok: true, value: {} };
                }
                const client = deps.clientFor(device);
                if (!client.keepVideo || !client.closeVideo)
                    return fail('kvmflow/UNSUPPORTED', 'Device does not provide video sessions');
                if (endpoint === 'rtc.open' || endpoint === 'rtc.answer') {
                    if (!client.openVideo || !client.answerVideo)
                        return fail('kvmflow/UNSUPPORTED', 'Device does not provide a video offer');
                    if (endpoint === 'rtc.open')
                        return { ok: true, value: await client.openVideo() };
                }
                const id = str(args.id);
                if (!id)
                    return fail('kvmflow/INVALID_INPUT', 'Video session ID required');
                if (endpoint === 'rtc.answer') {
                    if (typeof args.sdp !== 'string' || !args.sdp.trim())
                        return fail('kvmflow/INVALID_INPUT', 'Video answer required');
                    await client.answerVideo(id, args.sdp);
                }
                else if (endpoint === 'rtc.keep')
                    client.keepVideo(id);
                else
                    client.closeVideo(id);
                return { ok: true, value: {} };
            }
            case 'video.status': {
                const device = deps.store.getDevice(str(args.deviceId));
                const { protocol } = deviceFeatures(device);
                if (protocol === 'janus' || protocol === 'mjpeg')
                    return { ok: true, value: { available: true, protocol } };
                if (!protocol) {
                    return { ok: true, value: { available: false, reason: 'no_web_credentials' } };
                }
                try {
                    const info = await deps.sessionFor(device).videoInfo();
                    return { ok: true, value: { available: true, protocol, ...info } };
                }
                catch (error) {
                    return {
                        ok: true,
                        value: {
                            available: false,
                            reason: 'web_session_failed',
                            message: error instanceof Error ? error.message : String(error),
                        },
                    };
                }
            }
            case 'rtc.rebind': {
                const deviceId = str(args.deviceId), id = str(args.id), channel = str(args.channel);
                const input = deps.liveInput;
                if (!deviceId || !id || !channel || !input)
                    return fail('kvmflow/INVALID_INPUT', 'Linkr preview and channel required.');
                const device = deps.store.getDevice(deviceId);
                if (device.driver !== 'linkr')
                    return fail('kvmflow/UNSUPPORTED', 'Linkr input only.');
                const next = await deps.sessionFor(device).replaceInput(id, channel, () => input.close(channel, deviceId), () => input.open(device));
                return { ok: true, value: { channel: next } };
            }
            case 'rtc.input':
            case 'rtc.release':
            case 'rtc.inputKeep':
            case 'rtc.sent':
            case 'rtc.detach': {
                const channel = str(args.channel), deviceId = str(args.deviceId);
                if (!deps.liveInput || !deviceId || !channel || deps.store.getDevice(deviceId).driver !== 'linkr')
                    return fail('kvmflow/INVALID_INPUT', 'Invalid Linkr channel');
                if (endpoint === 'rtc.detach')
                    await deps.liveInput.close(channel, deviceId);
                else if (endpoint === 'rtc.release')
                    await deps.liveInput.release(channel, deviceId);
                else if (endpoint === 'rtc.inputKeep')
                    deps.liveInput.keep(channel, deviceId);
                else if (endpoint === 'rtc.sent')
                    deps.liveInput.ack(channel, deviceId, str(args.ticket) ?? '');
                else {
                    if (!Array.isArray(args.events))
                        return fail('kvmflow/INVALID_INPUT', 'Missing input');
                    return { ok: true, value: deps.liveInput.begin(channel, deviceId, args.events) };
                }
                return { ok: true, value: {} };
            }
            case 'rtc.offer': {
                const device = deps.store.getDevice(str(args.deviceId));
                if (device.driver === 'nanokvm') {
                    const client = deps.clientFor(device);
                    if (!client.offerVideo || typeof args.offer !== 'string' || args.input)
                        return fail('kvmflow/INVALID_INPUT', 'A receive-only offer is required.');
                    deps.recorder.controls.assertIdle(device.id);
                    return { ok: true, value: await client.offerVideo(args.offer) };
                }
                if (device.driver !== 'linkr')
                    return fail('kvmflow/UNSUPPORTED', 'WHEP is only supported on Linkr');
                const offer = str(args.offer);
                if (offer === undefined)
                    return fail('kvmflow/INVALID_INPUT', 'offer is required');
                if (!device.username || !device.password) {
                    return fail('kvmflow/NO_WEB_CREDENTIALS', 'this device has no Linkr web username/password, so real-time video is unavailable');
                }
                const session = deps.sessionFor(device);
                const answer = await session.whep(offer, deps.offerSignal);
                deps.offerSignal?.throwIfAborted();
                const channel = args.input === true && /^m=application [1-9]/m.test(answer.answer)
                    ? deps.liveInput?.open(device) : undefined;
                return { ok: true, value: { answer: answer.answer, id: session.openVideo(answer.streamId, channel), channel } };
            }
            case 'image.read': {
                const path = str(args.path);
                if (path === undefined)
                    return fail('kvmflow/INVALID_INPUT', 'path is required');
                const data = await deps.store.readImage(path);
                return { ok: true, value: { path, mediaType: path.toLowerCase().endsWith('.png') ? 'image/png' : 'image/jpeg', data: toBase64(data) } };
            }
            default:
                return fail('kvmflow/UNKNOWN_METHOD', `unknown KVMFlow RPC method ${JSON.stringify(endpoint)}`);
        }
    }
    catch (error) {
        if (error instanceof StoreError && error.code === 'INVALID_PATH')
            return fail('kvmflow/INVALID_PATH', error.message);
        if (error?.code === 'ENOENT')
            return fail('kvmflow/NOT_FOUND', `file not found: ${error instanceof Error ? error.message : String(error)}`);
        return describe(error);
    }
}
