/**
 * Background KVM "virtual window" driven by a CUA-style model loop.
 *
 * The model never sees or operates the host desktop. It receives a full-resolution
 * screenshot of the remote target as tool-result content and sends only window
 * operations (click/drag/move/scroll/press_key/type_text) in screenshot pixels.
 * Every input goes through the same Recorder and device-control path as recorded
 * manual input, so the session is directly reviewable as a normal recording.
 */
import { setTimeout as delay } from 'node:timers/promises';
import { message, recordingData } from './agent-sdk.js';
import { recordUsage, visionImage, visionRoute } from './model.js';
import { observe, observationStats } from './observation.js';
import { StoreError } from './store.js';
import { CUA_WRITE } from './recorder.js';
import { normalizeKey, validateEvent } from './linkr.js';
import { jpegSize } from './image.js';
import { frameToTarget } from './view.js';
import { stageRoute } from '../shared/models.js';
const MAX_ACTIONS = 80;
const BUTTONS = { left: 1, right: 2, middle: 4 };
const INPUT_ACTIONS = new Set(['click', 'drag', 'move', 'scroll', 'press_key', 'type_text']);
function hintText(value, max) {
    if (typeof value !== 'string')
        return undefined;
    const clean = value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, ' ').trim();
    // Do not let a descriptive hint become a workflow template or an
    // interpolation. Missing/unsafe hints stay absent.
    if (clean === '' || clean.includes('{{') || clean.includes('}}'))
        return undefined;
    return clean.length > max ? clean.slice(0, max) : clean;
}
/** Error text is model-visible and logged; never repeat an input's text back. */
function redactInput(message, args) {
    const text = typeof args?.text === 'string' && args.text !== '' ? args.text : '';
    return text === '' ? message : message.split(text).join('[redacted]');
}
const TOOL = {
    name: 'kvm_window',
    description: 'Operate the remote KVM screen as one virtual window. One call performs one action and returns a fresh full-resolution screenshot. Coordinates are pixels in the most recent screenshot.',
    parameters: {
        type: 'object', additionalProperties: false, required: ['action'],
        properties: {
            action: { type: 'string', enum: ['screenshot', 'click', 'drag', 'move', 'scroll', 'press_key', 'type_text', 'wait', 'done', 'blocked'] },
            x: { type: 'number', description: 'Screenshot pixel X for click/move/scroll, or drag start X.' },
            y: { type: 'number', description: 'Screenshot pixel Y for click/move/scroll, or drag start Y.' },
            toX: { type: 'number', description: 'Drag end X in screenshot pixels.' },
            toY: { type: 'number', description: 'Drag end Y in screenshot pixels.' },
            button: { type: 'string', enum: ['left', 'right', 'middle'], description: 'Mouse button, default left.' },
            count: { type: 'integer', minimum: 1, maximum: 3, description: 'Click count, default 1.' },
            deltaX: { type: 'number', description: 'Horizontal wheel steps for scroll (-20..20).' },
            deltaY: { type: 'number', description: 'Vertical wheel steps for scroll (positive scrolls down).' },
            key: { type: 'string', description: 'Named key or shortcut, e.g. Enter, Escape, Tab, Backspace, ArrowDown, or a chord such as ctrl+c / alt+tab. Do NOT use press_key for letters, digits or spaces: use type_text instead.' },
            modifiers: { type: 'array', items: { type: 'string' }, description: 'Held keys for press_key, e.g. ["ctrl","shift"].' },
            text: { type: 'string', description: 'Printable ASCII (1-240 chars) sent through the KVM text channel. This is the ONLY way to enter text. Never put passwords or secrets here.' },
            ms: { type: 'number', description: 'Milliseconds for wait (max 5000).' },
            reason: { type: 'string', description: 'Why human help is needed (blocked).' },
            summary: { type: 'string', description: 'Final result summary (done).' },
            target: { type: 'string', description: 'Exact visible label or function of the control for click/drag/scroll, or the field for type_text. Put its window, row or dialog owner in context. Never use coordinates as a target; omit when uncertain.' },
            context: { type: 'string', description: 'Window, row or dialog that owns the target. Omit when uncertain.' },
            intent: { type: 'string', description: 'Short reusable name for this step, e.g. Open Settings. Omit when uncertain.' },
            navigation: { type: 'boolean', description: 'True only for a single left click that reversibly opens a menu/page or focuses a field. Never for submitting or changing state.' },
            kind: { type: 'string', enum: ['demonstration', 'exploration', 'correction'], description: 'Whether the step belongs to the demonstrated route, is an exploration, or corrects a mistake.' },
            observed: { type: 'string', description: 'What the PREVIOUS action visibly produced in the screenshot returned by its tool call. Describe the immediate foreground state; never predict later results, copy private values or supply this when the after screenshot was missing.' },
            sensitive: { type: 'boolean', description: 'True when this input would contain a password, verification code, token or other secret. Never put the secret in text; the Host blocks sensitive input before capture, sending or recording.' },
        },
    },
};
function policy(deviceName) {
    return [
        'You operate a real remote computer through one virtual KVM window. The actual host desktop is not your target; never try to control it. Your only tool is kvm_window.',
        `Target device: ${deviceName}. The screenshot returned by the tool is the full-resolution remote screen. Interact with it only through kvm_window.`,
        'Call kvm_window with one action at a time. Each call returns the result of that action and a fresh screenshot of the screen. Always base your next action on the latest screenshot. Coordinates are pixels in that screenshot (origin top-left).',
        'For click/drag/move/scroll use the returned screenshot size. Keyboard: press_key is only for named keys (Enter, Escape, Tab, ArrowDown, Backspace, ...), modifier chords (ctrl+c, alt+tab, or key + modifiers) and navigation. Never use press_key for letters, digits or spaces: type_text is the only supported text entry and sends through the KVM text channel.',
        'INPUT METHOD CHECK (before every type_text): look at the taskbar input indicator in the latest screenshot (bottom-right on Windows). It must show 英 or ENG. If it shows 中, a Chinese punctuation/IME badge, or you cannot tell, switch to English first (Win+Space, or click the indicator and choose English) and take a screenshot to confirm it shows 英/ENG. Never type_text while the indicator is 中/Chinese.',
        'After type_text, read the returned screenshot carefully: the field must contain exactly the intended ASCII text and the input indicator must still show 英/ENG. If characters are missing, garbled, converted to Chinese or reordered, do not submit: switch to English input, clear the whole line (Ctrl+C at a console, Escape, or select-all + Backspace), re-observe, then retry type_text once. If it is still wrong, return blocked.',
        'For input actions add optional semantic hints: target (exact visible control label or function, never coordinates), context (window/row/dialog owner), intent (short step name), kind (demonstration, exploration or correction), and navigation:true only for a single reversible left click that opens a menu/page or focuses a field. Omit a hint when you cannot tell; the Host never invents it from coordinates.',
        'In your NEXT kvm_window call, observed describes what the PREVIOUS action visibly produced in the screenshot that action returned: a short reusable check of the immediate foreground state. Do not predict later steps, include private values, paths or templates. Omit observed if that after screenshot was missing or you cannot tell.',
        'Use normal commands, paths, URLs and names you judge non-sensitive. For passwords, verification codes, tokens or other secrets never put them in type_text: set sensitive:true (with target/context if known) or return action blocked with a short reason. The Host stops the session before capturing, sending or recording sensitive input; a human must handle it privately.',
        'If a tool result says the fresh after screenshot could not be captured or delivered, further input is locked: do not retry that action; call kvm_window with action screenshot (or wait) and receive a new image first. If the Host reports a delivery error, the session is blocked for review; never resend it.',
        'If a command or tool is not found or an action does not work, change approach (another installed mechanism, a shorter command, or the system UI) instead of retrying blindly.',
        'Call action done only when the expected result is visibly demonstrated in a fresh screenshot. Call action blocked when you are genuinely stuck, need the user to decide, or action is not allowed.',
    ].join('\n');
}
function describe(args) {
    const a = String(args?.action ?? '');
    if (a === 'click')
        return `click ${args.x},${args.y}${args.count > 1 ? ` ×${args.count}` : ''}`;
    if (a === 'drag')
        return `drag ${args.x},${args.y} → ${args.toX},${args.toY}`;
    if (a === 'move')
        return `move ${args.x},${args.y}`;
    if (a === 'scroll')
        return `scroll ${args.deltaY ?? 0},${args.deltaX ?? 0} at ${args.x},${args.y}`;
    if (a === 'press_key')
        return `key ${[...(Array.isArray(args.modifiers) ? args.modifiers : []), args.key].join('+')}`;
    if (a === 'type_text')
        return `type ${String(args.text ?? '').length} chars`;
    if (a === 'wait')
        return `wait ${args.ms ?? 500}ms`;
    return a;
}
export class KvmCuaRunner {
    session;
    deps;
    runPromise;
    starting;
    stopPromise;
    clearing;
    constructor(deps) { this.deps = deps; }
    view() {
        const s = this.session;
        if (s === undefined)
            return undefined;
        return { ...s.view, log: s.view.log.map(e => ({ ...e })), ...(s.view.observation ? { observation: { ...s.view.observation } } : {}) };
    }
    async start(args) {
        if (this.session?.view.status === 'running' || this.starting !== undefined || this.stopPromise !== undefined || this.clearing !== undefined) {
            throw new StoreError('CUA_ACTIVE', 'a background KVM CUA session is already running');
        }
        if (this.deps.recorder.current() !== undefined)
            throw new StoreError('RECORDING_ACTIVE', 'another recording is already active');
        const device = this.deps.store.getDevice(args.deviceId);
        const goal = String(args.goal ?? '').trim();
        if (goal === '')
            throw new StoreError('INVALID_INPUT', 'goal is required');
        const expected = String(args.expected ?? '').trim();
        const name = String(args.name ?? '').trim() || '后台 KVM CUA';
        let resolveStarted = () => { };
        const done = new Promise(resolve => { resolveStarted = resolve; });
        const starting = { cancelled: false, done };
        this.starting = starting;
        try {
            let route;
            try {
                const settings = await this.deps.store.getSettings();
                const pref = stageRoute(settings, 'execution');
                const choice = pref.model === undefined ? undefined : { provider: pref.model.provider, model: pref.model.model };
                const resolved = await visionRoute(this.deps.ctx, choice, pref.reasoningEffort ?? settings.reasoningEffort, AbortSignal.timeout(8000));
                route = resolved;
            }
            catch (error) {
                throw new StoreError('MODEL_REQUIRED', error instanceof Error ? error.message : String(error));
            }
            if (starting.cancelled)
                throw new StoreError('CUA_STOPPED', 'Background KVM CUA was stopped before it started.');
            const recording = await this.deps.recorder.start(device, name, goal, 'manual', { origin: 'kvm-cua', reviewRequired: true });
            const now = Date.now();
            const view = {
                id: `cua-${now.toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
                recordingId: recording.id,
                recordingName: recording.name,
                deviceId: device.id,
                goal,
                expected,
                status: 'running',
                createdAt: now,
                updatedAt: now,
                log: [],
                observation: observationStats(),
                actions: 0,
            };
            const session = { view, stopped: false, actions: 0 };
            this.session = session;
            if (starting.cancelled) {
                // stop() arrived while the recorder was taking its opening frame.
                session.stopped = true;
                session.view.status = 'stopped';
                this.log(session, 'stopped', '启动期间已停止后台 KVM CUA');
                try {
                    await this.deps.recorder.stop(CUA_WRITE);
                }
                catch (error) {
                    session.view.error = error instanceof Error ? error.message : String(error);
                    console.error('[kvmflow] background CUA cancelled-start recording stop failed:', error);
                }
                return this.view();
            }
            this.log(session, 'action', `开始后台 KVM CUA · ${device.name} · 目标：${goal}${expected === '' ? '' : ` · 预期：${expected}`}`);
            this.runPromise = this.run(session, device, route).catch(() => undefined);
            return this.view();
        }
        finally {
            if (this.starting === starting)
                this.starting = undefined;
            resolveStarted();
        }
    }
    async stop() {
        if (this.stopPromise !== undefined)
            return this.stopPromise;
        const operation = this.doStop();
        this.stopPromise = operation;
        try {
            return await operation;
        }
        finally {
            if (this.stopPromise === operation)
                this.stopPromise = undefined;
        }
    }
    async doStop() {
        const pending = this.starting;
        if (pending !== undefined) {
            pending.cancelled = true;
            await pending.done;
        }
        const session = this.session;
        if (session === undefined)
            return undefined;
        if (session.view.status === 'running')
            this.finish(session, 'stopped', '用户停止了后台 KVM CUA');
        session.stopped = true;
        session.finish?.();
        const running = this.runPromise;
        await running?.catch(() => undefined);
        const active = this.deps.recorder.current();
        if (active?.id === session.view.recordingId && active.origin === 'kvm-cua') {
            // A failed final flush must not leave a CUA-owned recording that generic
            // stop controls are forbidden to close. Retry the only permitted stop.
            try {
                await this.deps.recorder.stop(CUA_WRITE);
            }
            catch (error) {
                session.view.error = error instanceof Error ? error.message : String(error);
                session.view.updatedAt = Date.now();
                throw error;
            }
        }
        return this.view();
    }
    clear() {
        if (this.session?.view.status === 'running' || this.starting !== undefined || this.stopPromise !== undefined || this.clearing !== undefined) {
            throw new StoreError('CUA_ACTIVE', 'cannot clear a running background KVM CUA session');
        }
        const session = this.session;
        if (session === undefined)
            return;
        const active = this.deps.recorder.current();
        if (active?.id !== session.view.recordingId || active.origin !== 'kvm-cua') {
            // The normal path stays synchronous for existing callers.
            this.session = undefined;
            return;
        }
        const operation = Promise.resolve(this.stop()).then(() => {
            if (this.session === session)
                this.session = undefined;
        });
        this.clearing = operation;
        return operation.finally(() => {
            if (this.clearing === operation)
                this.clearing = undefined;
        });
    }
    dispose() {
        if (this.starting !== undefined)
            this.starting.cancelled = true;
        const session = this.session;
        if (session !== undefined && session.view.status === 'running') {
            this.finish(session, 'stopped', '插件停止');
            session.finish?.();
        }
        this.session = undefined;
    }
    checkActive(session, signal) {
        signal?.throwIfAborted?.();
        if (session.stopped || this.session !== session || session.view.status !== 'running') {
            throw new StoreError('CONTROL_EXPIRED', 'Background KVM CUA stopped');
        }
        if (this.deps.recorder.current()?.id !== session.view.recordingId) {
            throw new StoreError('CONTROL_EXPIRED', 'Recording changed. Discard this result.');
        }
    }
    semanticFor(args, action) {
        const target = hintText(args?.target, 200);
        const context = hintText(args?.context, 200);
        const intent = hintText(args?.intent, 200);
        const navigation = action === 'click' && args?.navigation === true;
        const kind = args?.kind === 'exploration' || args?.kind === 'correction' ? args.kind : 'demonstration';
        const semantic = {
            version: 1,
            action: action,
            kind,
            ...(intent ? { intent } : {}),
            ...(target ? { target } : {}),
            ...(context ? { context } : {}),
            ...(navigation ? { navigation: true } : {}),
        };
        return {
            semantic,
            ...(intent ? { intent } : {}),
            ...(target ? { target } : {}),
            ...(context ? { context } : {}),
            ...(navigation ? { navigation: true } : {}),
        };
    }
    sensitiveInput(args, action) {
        if (args?.sensitive === true)
            return true;
        if (action !== 'type_text')
            return false;
        const label = `${typeof args?.target === 'string' ? args.target : ''} ${typeof args?.context === 'string' ? args.context : ''}`;
        return /密码|口令|验证码|令牌|密钥|隐私|password|passphrase|passcode|secret|\botp\b|\bpin\b|token|verification code/i.test(label);
    }
    /** Attach observed text to the immediately previous action's real after frame only. */
    async attachObserved(session, args) {
        const pending = session.pendingObservation;
        session.pendingObservation = undefined;
        if (!pending)
            return;
        const observed = hintText(args?.observed, 500);
        if (!observed)
            return;
        try {
            await this.deps.recorder.observeStep(session.view.recordingId, pending.stepId, observed, pending.data, () => this.checkActive(session), CUA_WRITE);
        }
        catch {
            // A stopped/switched recording or a newer step discards the late result.
        }
    }
    log(session, kind, text) {
        session.view.log.push({ at: Date.now(), kind, text: text.length > 300 ? text.slice(0, 300) + '…' : text });
        if (session.view.log.length > 120)
            session.view.log = session.view.log.slice(-120);
        session.view.updatedAt = Date.now();
    }
    finish(session, status, text) {
        if (session.view.status !== 'running')
            return;
        session.view.status = status;
        session.pendingObservation = undefined;
        session.needsObservation = false;
        if (status === 'blocked')
            session.view.blockedReason = text;
        if (status === 'failed')
            session.view.error = text;
        this.log(session, status === 'completed' ? 'done' : status === 'blocked' ? 'blocked' : status === 'failed' ? 'failed' : 'stopped', text);
        session.finish?.();
    }
    async capture(session, device, signal) {
        const stats = session.view.observation;
        let lastError;
        for (let attempt = 0; attempt < 3; attempt++) {
            if (signal.aborted || session.stopped)
                throw new StoreError('CUA_STOPPED', 'Background KVM CUA stopped');
            const start = Date.now();
            try {
                const snap = await this.deps.clientFor(device).snapshot(signal);
                const data = snap.data;
                const { width, height } = jpegSize(data);
                if (stats) {
                    stats.snapshots++;
                    stats.captureMs += Date.now() - start;
                }
                const frame = { data, width, height };
                session.last = frame;
                return frame;
            }
            catch (error) {
                lastError = error;
                if (signal.aborted || attempt === 2)
                    break;
                await delay(250 * 2 ** attempt, undefined, { signal }).catch(() => undefined);
            }
        }
        throw lastError instanceof Error ? lastError : new Error(String(lastError));
    }
    /** Wait locally for a stable frame, then return it. */
    async stable(session, device, signal, settleMs = 220) {
        const stats = session.view.observation;
        if (settleMs > 0)
            await delay(settleMs, undefined, { signal }).catch(() => undefined);
        try {
            const sample = await observe({
                signal, stats, waitFor: 'stable', timeoutMs: 1800, intervalMs: 250,
                snapshot: async (s) => {
                    const frame = await this.capture(session, device, s ?? signal);
                    return { data: frame.data };
                },
                sleep: ms => delay(ms, undefined, { signal }).catch(() => undefined),
            });
            const data = sample.frame.data;
            const { width, height } = jpegSize(data);
            const frame = { data, width, height };
            session.last = frame;
            return frame;
        }
        catch (error) {
            if (signal.aborted)
                throw error;
            return this.capture(session, device, signal);
        }
    }
    /** Translate screenshot pixel coordinates into target-space HID coordinates. */
    point(device, last, x, y) {
        if (typeof x !== 'number' || typeof y !== 'number' || !Number.isFinite(x) || !Number.isFinite(y))
            throw new Error('x and y (screenshot pixels) are required');
        const px = Math.round(x), py = Math.round(y);
        if (px < 0 || py < 0 || px >= last.width || py >= last.height)
            throw new Error(`point ${px},${py} is outside the screenshot ${last.width}×${last.height}`);
        const mapped = frameToTarget(device.viewMapping, px / last.width, py / last.height);
        return { x: mapped.x, y: mapped.y };
    }
    eventsFor(session, device, args) {
        const last = session.shown ?? session.last;
        const action = String(args?.action ?? '');
        if (action === 'click') {
            const p = this.point(device, last, args.x, args.y);
            const button = BUTTONS[String(args.button ?? 'left')] ?? 1;
            const count = Math.min(3, Math.max(1, Math.trunc(Number(args.count ?? 1) || 1)));
            const events = [['mouse_abs', 0, p.x, p.y, 0, 0]];
            for (let i = 0; i < count; i++) {
                events.push(['mouse_abs', button, p.x, p.y, 0, 0], ['delay', 50], ['mouse_abs', 0, p.x, p.y, 0, 0]);
                if (i + 1 < count)
                    events.push(['delay', 80]);
            }
            return { events, note: describe(args) };
        }
        if (action === 'move') {
            const p = this.point(device, last, args.x, args.y);
            return { events: [['mouse_abs', 0, p.x, p.y, 0, 0]], note: describe(args) };
        }
        if (action === 'drag') {
            const a = this.point(device, last, args.x, args.y);
            const b = this.point(device, last, args.toX, args.toY);
            const events = [['mouse_abs', 0, a.x, a.y, 0, 0], ['delay', 50], ['mouse_abs', 1, a.x, a.y, 0, 0], ['delay', 60]];
            const steps = 10;
            for (let i = 1; i <= steps; i++) {
                const t = i / steps;
                // Keep the button held while moving; releasing between samples would
                // turn a drag into a sequence of hover moves.
                events.push(['mouse_abs', 1, a.x + (b.x - a.x) * t, a.y + (b.y - a.y) * t, 0, 0], ['delay', 30]);
            }
            events.push(['mouse_abs', 0, b.x, b.y, 0, 0]);
            return { events, note: describe(args) };
        }
        if (action === 'scroll') {
            const p = this.point(device, last, args.x, args.y);
            const dy = Math.max(-20, Math.min(20, Math.trunc(Number(args.deltaY ?? 0) || 0)));
            const dx = Math.max(-20, Math.min(20, Math.trunc(Number(args.deltaX ?? 0) || 0)));
            if (dy === 0 && dx === 0)
                throw new Error('deltaX or deltaY must be non-zero');
            return { events: [['mouse_abs', 0, p.x, p.y, dy, dx]], note: describe(args) };
        }
        if (action === 'press_key') {
            const raw = String(args?.key ?? '').trim();
            if (raw === '')
                throw new Error('key is required');
            const modifiers = Array.isArray(args?.modifiers) ? args.modifiers.map((m) => normalizeKey(String(m))) : [];
            // Accept shortcut chords written as "ctrl+c" or "win+space" as well as
            // explicit modifiers; the model often writes them either way.
            let keyName = raw;
            if (raw.includes('+')) {
                const parts = raw.split('+').map(part => part.trim()).filter(part => part !== '');
                keyName = parts.pop() ?? '';
                for (const part of parts)
                    modifiers.push(normalizeKey(part));
            }
            if (modifiers.length === 0 && keyName.length === 1 && /[ -~]/.test(keyName)) {
                throw new Error(`press_key is only for named keys and shortcuts; use type_text for the text ${JSON.stringify(keyName)} (the KVM text channel).`);
            }
            const main = normalizeKey(keyName);
            const events = [];
            for (const m of modifiers)
                events.push(['keyboard', m, true]);
            if (modifiers.length > 0)
                events.push(['delay', 40]);
            events.push(['keyboard', main, true], ['delay', 70], ['keyboard', main, false]);
            for (const m of [...modifiers].reverse())
                events.push(['keyboard', m, false]);
            return { events, note: describe(args) };
        }
        if (action === 'type_text') {
            const text = typeof args?.text === 'string' ? args.text : '';
            if (text === '' || text.length > 400 || !/^[ -~\t\r\n]+$/.test(text))
                throw new Error('text must be 1-400 printable ASCII characters');
            const events = [];
            for (let i = 0; i < text.length; i += 24) {
                if (i > 0)
                    events.push(['delay', 45]);
                events.push(['text', text.slice(i, i + 24)]);
            }
            return { events, note: describe(args) };
        }
        throw new Error(`unsupported action ${JSON.stringify(action)}`);
    }
    async run(session, device, route) {
        const { ctx, recorder } = this.deps;
        const stats = session.view.observation;
        const controller = new AbortController();
        const signal = controller.signal;
        let resolveDone = () => { };
        const done = { promise: new Promise(resolve => { resolveDone = resolve; }) };
        session.finish = () => {
            controller.abort();
            try {
                session.handle?.agent?.cancel?.({ kind: 'user' });
            }
            catch { /* ignore */ }
            resolveDone();
        };
        const finishTool = async (status, text, image) => {
            this.finish(session, status, text);
            return { content: [{ type: 'text', text }, ...(image ? [image] : [])] };
        };
        try {
            const agents = ctx.get('agents');
            const toolsApi = ctx.get('tools');
            if (typeof agents?.createFromData !== 'function' || typeof ctx.get('sessionData') === 'undefined' || typeof toolsApi?.restrict !== 'function') {
                throw new Error('DSH Agent Loop unavailable');
            }
            const data = recordingData(ctx.get('sessionData'));
            let agentRef;
            const handle = await agents.createFromData(data, {
                mode: 'create', signal, agentOptions: route,
                setup: (scope, agent) => {
                    agentRef = agent;
                    scope.tools.restrict({ allow: [] });
                    scope.systemPrompt.suppressRuntimeContext();
                    scope.systemPrompt.section({ name: 'kvmflow.kvm-cua', order: 60, complete: true, text: policy(device.name) });
                    scope.tools.guard((exec) => exec.agent?.id === agent.id && exec.name === TOOL.name && !session.stopped && session.view.status === 'running'
                        ? undefined : 'Only kvm_window on the active background KVM window is allowed.');
                    let usageStart = 0;
                    let usage;
                    let toolCount = 0;
                    scope.tools.register({
                        ...TOOL,
                        output: {
                            schema: { type: 'object', properties: { content: { type: 'array', items: { type: 'object' } } }, required: ['content'] },
                            render: (_, value) => value.content,
                        },
                        execute: async (args, exec) => {
                            if (session.view.status !== 'running' || session.stopped)
                                throw new Error('Background KVM CUA is not running');
                            exec.signal?.throwIfAborted?.();
                            const action = String(args?.action ?? '');
                            // Privacy comes before every other side effect, including
                            // attaching an earlier observation.
                            if (INPUT_ACTIONS.has(action) && this.sensitiveInput(args, action)) {
                                const reason = 'Sensitive input was blocked before capture, sending or recording. A human must enter passwords, verification codes, tokens or other secrets privately.';
                                this.log(session, 'action', '敏感输入已阻止 / Sensitive input withheld');
                                return finishTool('blocked', reason);
                            }
                            // observed belongs to the immediately preceding action's real
                            // after frame. Consume the pending context on every call so a
                            // later description can never be attached to an older frame.
                            await this.attachObserved(session, args);
                            this.checkActive(session, signal);
                            if (toolCount >= MAX_ACTIONS) {
                                return finishTool('failed', `已达到最大操作次数 ${MAX_ACTIONS}，停止执行。 / Action limit reached.`);
                            }
                            toolCount++;
                            session.actions = toolCount;
                            session.view.actions = toolCount;
                            const fresh = async (settle) => {
                                const frame = await this.stable(session, device, signal, settle);
                                const image = await visionImage(ctx, route, frame.data, stats, signal);
                                session.shown = frame;
                                session.needsObservation = false;
                                return { frame, image };
                            };
                            let sent = false;
                            let dispatched = false;
                            let note = '';
                            try {
                                if (action === 'done') {
                                    const summary = String(args?.summary ?? '').trim() || '模型声明目标已完成';
                                    let image;
                                    try {
                                        image = (await fresh(250)).image;
                                    }
                                    catch { /* final image is optional */ }
                                    this.log(session, 'action', `完成：${summary}`);
                                    return finishTool('completed', summary, image);
                                }
                                if (action === 'blocked') {
                                    const reason = String(args?.reason ?? '').trim() || '模型需要人工帮助';
                                    let image;
                                    if (args?.sensitive !== true) {
                                        try {
                                            image = (await fresh(150)).image;
                                        }
                                        catch { /* optional */ }
                                    }
                                    this.log(session, 'action', `阻塞：${reason}`);
                                    return finishTool('blocked', reason, image);
                                }
                                if (action === 'wait') {
                                    const ms = Math.max(50, Math.min(5000, Number(args?.ms ?? 500) || 500));
                                    this.log(session, 'action', `等待 ${ms}ms`);
                                    const { image } = await fresh(ms);
                                    return { content: [{ type: 'text', text: `Waited ${Math.round(ms)} ms. Fresh screenshot attached (${session.last.width}×${session.last.height} px).` }, image] };
                                }
                                if (action === 'screenshot') {
                                    const { image } = await fresh(0);
                                    return { content: [{ type: 'text', text: `Fresh screenshot attached (${session.last.width}×${session.last.height} px). Coordinates are pixels in this image.` }, image] };
                                }
                                if (!INPUT_ACTIONS.has(action))
                                    throw new Error(`unsupported action ${JSON.stringify(action)}`);
                                if (session.needsObservation) {
                                    this.log(session, 'action', '等待新观察 / Fresh observation required before more input');
                                    return { content: [{ type: 'text', text: 'Action rejected without sending input: the previous input was sent but its fresh screenshot was not delivered. Call kvm_window with action screenshot (or wait) and receive a new image before any further input. Do not resend the previous action blindly.' }] };
                                }
                                const plan = this.eventsFor(session, device, args);
                                note = plan.note;
                                const { events } = plan;
                                for (const event of events)
                                    validateEvent(event, 0);
                                const hints = this.semanticFor(args, action);
                                let result;
                                try {
                                    result = await recorder.send(device, events, 'agent', () => this.checkActive(session, signal), true, undefined, {
                                        semantic: hints.semantic,
                                        ...(hints.intent ? { name: hints.intent } : {}),
                                        before: (session.shown ?? session.last).data,
                                        onDispatch: () => { dispatched = true; },
                                        authority: CUA_WRITE,
                                    });
                                }
                                catch (error) {
                                    if (signal.aborted || session.stopped || this.session !== session)
                                        throw error;
                                    const detail = redactInput(error instanceof Error ? error.message : String(error), args);
                                    if (dispatched) {
                                        const reason = `Input delivery for ${note} was interrupted: ${detail.slice(0, 160)}. Its result is unknown and the input must not be resent blindly. The session is blocked for review.`;
                                        return finishTool('blocked', reason);
                                    }
                                    throw error;
                                }
                                sent = true;
                                this.log(session, 'action', note);
                                const settle = action === 'type_text' ? 380 : action === 'press_key' ? 300 : 260;
                                let frame;
                                try {
                                    frame = await this.stable(session, device, signal, settle);
                                }
                                catch (error) {
                                    if (signal.aborted || session.stopped || this.session !== session)
                                        throw error;
                                    const detail = redactInput(error instanceof Error ? error.message : String(error), args);
                                    session.needsObservation = true;
                                    this.log(session, 'action', '已发送，后帧不可用 / Sent; screenshot unavailable');
                                    return { content: [{ type: 'text', text: `Action ${note} was sent, but the fresh screenshot could not be captured: ${detail}. The input was NOT rejected and must not be retried blindly. Input is locked until you call kvm_window with action screenshot (or wait) and receive a new image.` }] };
                                }
                                let attached = false;
                                if (result.stepId !== undefined) {
                                    try {
                                        attached = await recorder.attachAfterFrame(session.view.recordingId, result.stepId, frame.data, () => this.checkActive(session, signal), CUA_WRITE);
                                    }
                                    catch (error) {
                                        if (signal.aborted || session.stopped || this.session !== session)
                                            throw error;
                                        attached = false;
                                    }
                                }
                                // A late after frame after stop/switch must not become evidence
                                // for the next call's observed description.
                                this.checkActive(session, signal);
                                let image;
                                try {
                                    image = await visionImage(ctx, route, frame.data, stats, signal);
                                }
                                catch (error) {
                                    if (signal.aborted || session.stopped || this.session !== session)
                                        throw error;
                                    const detail = redactInput(error instanceof Error ? error.message : String(error), args);
                                    session.needsObservation = true;
                                    return { content: [{ type: 'text', text: `Action ${note} was sent. The fresh screenshot could not be attached to the tool result: ${detail}. Do not resend it blindly. Input is locked until you call kvm_window with action screenshot (or wait) and receive a new image.` }] };
                                }
                                this.checkActive(session, signal);
                                session.shown = frame;
                                session.needsObservation = false;
                                // Only a delivered image can become the previous action's
                                // observation evidence for the next call.
                                session.pendingObservation = attached && result.stepId !== undefined
                                    ? { stepId: result.stepId, data: frame.data }
                                    : undefined;
                                const reminder = action === 'type_text'
                                    ? ' The text was sent through the KVM text channel. Check the screenshot: the field must show exactly the intended ASCII text and the taskbar input indicator must show 英/ENG. If not, do not press Enter: switch to English, clear the line and retry type_text once.'
                                    : ' Verify the result in this image before the next action.';
                                return {
                                    content: [
                                        { type: 'text', text: `Action ${note} done. Fresh screenshot attached (${frame.width}×${frame.height} px).${reminder}` },
                                        image,
                                    ],
                                };
                            }
                            catch (error) {
                                if (signal.aborted || session.stopped || this.session !== session)
                                    throw error;
                                const message = redactInput(error instanceof Error ? error.message : String(error), args);
                                if (sent) {
                                    // The input already reached the device. Never report it as
                                    // rejected/unsent or replay it automatically.
                                    return finishTool('blocked', `Action ${note} was sent, but its post-action step failed: ${message.slice(0, 160)}. The session is blocked for review; do not resend it blindly.`);
                                }
                                this.log(session, 'action', `无效操作：${message.slice(0, 160)}`);
                                let image;
                                try {
                                    image = (await this.stable(session, device, signal, 0)).data ? (await visionImage(ctx, route, session.last.data, stats, signal)) : undefined;
                                }
                                catch { /* optional */ }
                                if (image)
                                    session.shown = session.last;
                                return { content: [{ type: 'text', text: `Action rejected without sending input: ${message}. Fresh screenshot attached (${session.last?.width ?? '?'}×${session.last?.height ?? '?'} px).` }, ...(image ? [image] : [])] };
                            }
                        },
                    });
                    // restrict() covers inherited tools only. Expose just our pinned window tool.
                    const proposal = scope.tools.get(TOOL.name, agent);
                    if (!proposal)
                        throw new Error('KVM window tool not available');
                    let root;
                    const get = (name, viewer) => name === proposal.name && root?.get(name, viewer) === proposal ? proposal : undefined;
                    scope.tools.setHosts({
                        include(source) { root = source; return () => { root = undefined; }; },
                        get, getAll: (viewer) => get(proposal.name, viewer) ? [proposal] : [],
                    });
                    scope.on('agent/pre-step', async (_event, next) => {
                        const tools = scope.tools.getAll(agent);
                        if (tools.length !== 1 || tools[0].name !== TOOL.name) {
                            this.finish(session, 'blocked', 'KVM window tool scope unavailable');
                            return { kind: 'reject' };
                        }
                        return next();
                    });
                    scope.on('agent/assistant-stream', ({ frame }) => {
                        if (frame.type === 'start') {
                            usageStart = Date.now();
                            usage = undefined;
                            stats.nativeRequests++;
                            stats.modelRequests++;
                            stats.pendingSince = usageStart;
                        }
                        else if (frame.type === 'chunk' && frame.chunk?.usage)
                            usage = frame.chunk.usage;
                        else if (frame.type === 'end') {
                            recordUsage(stats, usage);
                            stats.modelMs += Date.now() - usageStart;
                            if (stats.pendingSince === usageStart)
                                delete stats.pendingSince;
                        }
                    });
                    scope.on('agent/error', (event) => {
                        const detail = event?.error instanceof Error ? event.error.message : String(event?.error ?? '');
                        console.error('[kvmflow] background CUA agent error:', event?.error);
                        this.finish(session, 'failed', '模型调用失败或会话出错 / Agent request failed' + (detail === '' ? '' : `: ${detail.slice(0, 200)}`));
                    });
                },
            });
            session.handle = handle;
            if (session.stopped || session.view.status !== 'running') {
                await handle.dispose().catch(() => undefined);
                return;
            }
            // Initial observation is delivered directly to the model together with the task.
            const first = await this.stable(session, device, signal, 0);
            const firstImage = await visionImage(ctx, route, first.data, stats, signal);
            session.shown = first;
            const prompt = [
                `Goal: ${session.view.goal}`,
                ...(session.view.expected === '' ? [] : [`Expected result: ${session.view.expected}`]),
                'The first screenshot is attached. Its pixel size is ' + `${first.width}×${first.height}.`,
                'Use kvm_window to perform one action at a time. Screenshots returned by the tool are fresh; coordinates are pixels in the latest screenshot.',
            ].join('\n');
            agentRef.followup(message([{ type: 'text', text: prompt }, firstImage]));
            void agentRef.whenIdle().then(() => {
                if (session.view.status === 'running')
                    this.finish(session, 'blocked', '模型结束了回合但没有声明完成。 / Model ended without done.');
            }, () => {
                if (session.view.status === 'running')
                    this.finish(session, 'failed', '模型会话被中断 / Agent interrupted');
            });
            await done.promise;
        }
        catch (error) {
            if (session.view.status === 'running') {
                console.error('[kvmflow] background CUA failed:', error);
                const text = error instanceof Error ? error.message : String(error);
                this.finish(session, session.stopped ? 'stopped' : 'failed', text);
            }
        }
        finally {
            try {
                controller.abort();
            }
            catch { /* ignore */ }
            await session.handle?.dispose?.().catch((e) => console.error('CUADBG dispose err', e));
            if (this.deps.recorder.current()?.id === session.view.recordingId) {
                try {
                    await this.deps.recorder.stop(CUA_WRITE);
                }
                catch (error) {
                    console.error('[kvmflow] background CUA recording stop failed:', error);
                    session.view.error = error instanceof Error ? error.message : String(error);
                }
            }
            session.view.updatedAt = Date.now();
        }
    }
}
