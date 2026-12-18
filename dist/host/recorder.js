import { captureFrame, observationStats } from './observation.js';
import { DeviceControl } from './control.js';
import { StoreError } from './store.js';
const BEFORE_MIN_GAP_MS = 900;
const AFTER_DEBOUNCE_MS = 700;
/**
 * Private capability presented only by the background KVM CUA runner. Generic
 * RPC/tool/manual callers never have it, so they cannot write to or stop a
 * CUA-owned recording even though its stored mode stays "manual".
 */
export const CUA_WRITE = Symbol('kvmflow.cuaRecordingWrite');
function defaultSemanticName(action) {
    switch (action) {
        case 'click': return '点击 / Click';
        case 'press_key': return '按键 / Key';
        case 'type_text': return '输入文本 / Type text';
        case 'scroll': return '滚轮 / Scroll';
        case 'drag': return '拖动 / Drag';
        case 'move': return '移动 / Move';
    }
}
/** Durable write spacing while events stream in; boundaries always flush. */
const FLUSH_INTERVAL_MS = 500;
/** One active recording shared by both entry points. */
export class Recorder {
    store;
    clientFor;
    active;
    controls = new DeviceControl();
    release;
    tail = Promise.resolve();
    open;
    lastCaptureAt = 0;
    held = new Set();
    mouseDown = false;
    closing = false;
    /** Keep evidence and device input in order across RPCs, tools and timer callbacks. */
    serial(operation) {
        const next = this.tail.then(operation);
        this.tail = next.then(() => { }, () => { });
        return next;
    }
    afterTimer;
    afterDevice;
    flushTimer;
    dirty = false;
    disposed = false;
    stopListeners = new Set();
    constructor(deps) {
        this.store = deps.store;
        this.clientFor = deps.clientFor;
    }
    /** Mark interrupted recordings as stopped after a Host restart. */
    async recover() {
        const recordings = await this.store.listRecordings();
        for (const recording of recordings) {
            if (recording.status === 'recording' && recording.id !== this.active?.id) {
                if (recording.ai)
                    recording.ai.status = 'stopped';
                recording.status = 'stopped';
                recording.error = 'Recording was interrupted when the plugin restarted.';
                await this.store.saveRecording(recording);
            }
        }
    }
    current() {
        return this.active;
    }
    /**
     * Start one recording.
     * @param device - target device.
     * @param name - recording name.
     * @param description - optional purpose.
     * @returns the new recording.
     */
    async start(device, name, description = '', mode = 'manual', options) {
        if (this.release) {
            throw new StoreError('RECORDING_ACTIVE', 'a recording is already active or starting');
        }
        const now = Date.now();
        const recording = {
            id: `rec-${now.toString(36)}-${Math.random().toString(36).slice(2, 7)}`,
            name: name.trim() || `Recording ${new Date(now).toLocaleString()}`,
            description,
            deviceId: device.id,
            status: 'recording',
            mode,
            ...(options?.origin === undefined ? {} : { origin: options.origin }),
            ...(mode === 'ai' || options?.reviewRequired ? { reviewRequired: true } : {}),
            createdAt: now,
            updatedAt: now,
            observation: observationStats(),
            events: [],
            steps: [],
        };
        const source = options?.origin === 'kvm-cua' ? 'kvm-cua' : mode === 'ai' ? 'smart' : 'manual';
        this.release = this.controls.acquire(device.id, 'recording', undefined, undefined, source);
        this.lastCaptureAt = 0;
        try {
            const shot = await this.shot(recording, device, 'start');
            if (shot)
                recording.startShot = shot;
            else
                recording.error = 'Start screen capture unavailable';
            await this.store.saveRecording(recording);
            this.active = recording;
            return recording;
        }
        catch (error) {
            this.release();
            this.release = undefined;
            throw error;
        }
    }
    async shot(recording, device, tag) {
        try {
            const frame = await captureFrame(recording.observation, () => this.clientFor(device).snapshot());
            if (this.disposed)
                return;
            this.lastCaptureAt = Date.now();
            return await this.store.saveRecordingShot(recording.id, frame.data, tag);
        }
        catch {
            return undefined;
        }
    }
    cancelAfter() {
        clearTimeout(this.afterTimer);
        this.afterTimer = undefined;
    }
    /** A CUA-origin recording is writable only with its private capability. */
    assertCuaWrite(recording, authority, action) {
        if (recording?.origin === 'kvm-cua') {
            if (authority !== CUA_WRITE) {
                throw new StoreError('CUA_ACTIVE', `Background KVM CUA owns this recording. ${action} is managed by cua.stop until it finishes.`);
            }
            return;
        }
        if (authority === CUA_WRITE && recording !== undefined) {
            throw new StoreError('CONTROL_EXPIRED', 'Background KVM CUA recording changed. Discard this result.');
        }
    }
    /** One control batch has one before frame. Never record a rejected send. */
    async send(device, events, actor, guard, capture = true, aim, options) {
        const active = this.active;
        const recording = active?.deviceId === device.id ? active : undefined;
        this.assertCuaWrite(recording, options?.authority, 'Input');
        if (options?.authority === CUA_WRITE && recording === undefined) {
            throw new StoreError('CONTROL_EXPIRED', 'Background KVM CUA recording changed. Discard this result.');
        }
        const paused = actor === 'panel' ? this.controls.manualPause(device.id) : undefined;
        const check = () => {
            if (this.disposed || (paused && !paused()) || (recording && (this.active !== recording || this.closing))) {
                throw new StoreError('CONTROL_EXPIRED', 'Control changed. Observe the screen again.');
            }
            guard();
        };
        check();
        if (!recording) {
            const release = paused ? undefined : this.controls.acquire(device.id, actor);
            try {
                options?.onDispatch?.();
                await this.clientFor(device).control(events, check);
            }
            finally {
                release?.();
            }
            return {};
        }
        return this.serial(async () => {
            check();
            this.cancelAfter();
            let before;
            if (capture && options?.before !== undefined) {
                // The actual frame the caller showed the model. Never replace it with
                // a throttled snapshot taken at a different moment.
                before = await this.store.saveRecordingShot(recording.id, options.before, 'before');
            }
            else if (capture && aim) {
                before = await this.store.saveRecordingShot(recording.id, aim.data, 'target');
            }
            else if (capture && Date.now() - this.lastCaptureAt >= BEFORE_MIN_GAP_MS) {
                before = await this.shot(recording, device, 'before');
            }
            check();
            options?.onDispatch?.();
            await this.clientFor(device).control(events, check);
            for (const event of events) {
                if (event[0] === 'keyboard') {
                    if (event[2])
                        this.held.add(event[1]);
                    else
                        this.held.delete(event[1]);
                }
                else if (event[0] === 'mouse_abs' || event[0] === 'mouse_rel')
                    this.mouseDown = event[1] !== 0;
            }
            if (!capture)
                return {};
            const source = actor === 'panel' ? 'human' : 'ai';
            const at = Date.now();
            if (options?.semantic !== undefined) {
                // One explicit model action is one reviewable step. The after frame
                // is attached later from the frame the model actually receives; a
                // missing frame leaves after/observed absent instead of guessing.
                const semantic = options.semantic;
                const pureMove = semantic.action === 'move';
                let stepId;
                if (!pureMove) {
                    const name = (options.name ?? semantic.intent ?? '').trim() || defaultSemanticName(semantic.action);
                    const step = {
                        id: `st-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
                        name,
                        startSeq: recording.events.length + 1,
                        endSeq: recording.events.length + events.length,
                        source,
                        ...(before === undefined ? {} : { before }),
                        semantic,
                        createdAt: at,
                    };
                    recording.steps.push(step);
                    stepId = step.id;
                }
                for (const [index, event] of events.entries()) {
                    recording.events.push({
                        seq: recording.events.length + 1,
                        at,
                        event,
                        source,
                        ...(index === 0 && before ? { before } : {}),
                    });
                }
                this.dirty = true;
                this.flushTimer ??= setTimeout(() => {
                    void this.serial(() => this.flush()).catch(error => console.error('[kvmflow] recording flush failed', error));
                }, FLUSH_INTERVAL_MS);
                // A bare move is not a business step; its raw events stay recorded.
                return stepId === undefined ? {} : { stepId };
            }
            if (recording.mode === 'ai' && !this.open) {
                const previous = recording.steps.at(-1);
                this.begin(recording, source === 'ai' ? 'AI 操作' : '人工接管', '', source, before ?? (previous ? previous.after : recording.startShot));
            }
            for (const [index, event] of events.entries()) {
                recording.events.push({ seq: recording.events.length + 1, at, event, source, ...(index === 0 && aim ? { clickTarget: aim.intent } : {}), ...(index === 0 && before ? { before } : {}) });
            }
            if (this.open)
                this.open.endSeq = recording.events.length;
            this.afterDevice = device;
            const last = recording.events.at(-1);
            const step = this.open;
            this.afterTimer = setTimeout(() => {
                void this.serial(async () => {
                    if (this.disposed || this.active !== recording || this.open !== step || last !== recording.events.at(-1) || this.afterDevice !== device)
                        return;
                    const path = await this.shot(recording, device, 'after');
                    if (!path)
                        return;
                    last.after = path;
                    if (step)
                        step.after = path;
                    this.dirty = true;
                    await this.flush();
                }).catch(error => console.error('[kvmflow] after frame failed', error));
            }, AFTER_DEBOUNCE_MS);
            this.dirty = true;
            this.flushTimer ??= setTimeout(() => {
                void this.serial(() => this.flush()).catch(error => console.error('[kvmflow] recording flush failed', error));
            }, FLUSH_INTERVAL_MS);
            return {};
        });
    }
    /**
     * Attach the real post-action frame for a semantic step. Caller-supplied
     * frames avoid the automatic after debounce. A result arriving after the
     * recording stopped or switched is discarded.
     */
    async attachAfterFrame(recordingId, stepId, data, guard, authority) {
        return this.serial(async () => {
            this.assertCuaWrite(this.active, authority, 'Step evidence');
            const live = () => {
                const rec = this.active;
                if (!rec || rec.id !== recordingId || this.closing || this.disposed)
                    return undefined;
                const step = rec.steps.at(-1);
                if (!step || step.id !== stepId || step.source !== 'ai' || !step.semantic ||
                    step.after !== undefined || step.endSeq !== rec.events.length || this.open !== undefined)
                    return undefined;
                return { rec, step };
            };
            if (!live())
                return false;
            guard();
            if (!live())
                return false;
            const shot = await this.store.saveRecordingShot(recordingId, data, 'after');
            // A stop or a new recording may have happened while the shot was saved.
            guard();
            const state = live();
            if (!state)
                return false;
            const last = state.rec.events[state.step.endSeq - 1];
            if (last)
                last.after = shot;
            state.step.after = shot;
            this.dirty = true;
            await this.flush();
            return true;
        });
    }
    async flush() {
        clearTimeout(this.flushTimer);
        this.flushTimer = undefined;
        if (this.active && this.dirty && !this.disposed) {
            await this.store.saveRecording(this.active);
            this.dirty = false;
        }
    }
    begin(recording, name, description, source, before) {
        const boundary = recording.events.length;
        this.open = {
            id: `st-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
            name: name.trim() || `Step ${recording.steps.length + 1}`, description,
            startSeq: boundary + 1, endSeq: boundary, source, before, createdAt: Date.now(),
        };
        recording.steps.push(this.open);
        return this.open;
    }
    async closeStep(recording, device, tag, capture) {
        this.cancelAfter();
        const path = capture ? await this.shot(recording, device, tag) : undefined;
        if (path && this.afterDevice && recording.events.length)
            recording.events.at(-1).after = path;
        if (path && this.open)
            this.open.after = path;
        this.open = undefined;
        this.afterDevice = undefined;
        return path;
    }
    /** Manual marks open a new step. AI reports name the already executed step. */
    async markStep(device, name, description = '', source) {
        const recording = this.active;
        if (!recording || recording.deviceId !== device.id || this.closing)
            throw new StoreError('NO_RECORDING', 'no recording on this device');
        this.assertCuaWrite(recording, undefined, 'Marking steps');
        return this.serial(async () => {
            const current = this.open;
            const shot = await this.closeStep(recording, device, 'step-' + recording.steps.length, true);
            let step;
            if (source === 'ai') {
                step = current ?? this.begin(recording, name, description, source);
                Object.assign(step, { name, description, after: shot ?? step.after });
                this.open = undefined;
            }
            else {
                step = this.begin(recording, name, description, source, shot);
            }
            this.dirty = true;
            await this.flush();
            return step;
        });
    }
    /** Attach evidence only to the most recent closed AI step in this recording. */
    async observeStep(id, stepId, text, data, guard, authority) {
        return this.serial(async () => {
            this.assertCuaWrite(this.active, authority, 'Step evidence');
            guard();
            const rec = this.active;
            const step = rec?.steps.at(-1);
            if (!rec || rec.id !== id || this.closing || this.open || step?.id !== stepId ||
                step.source !== 'ai' || step.endSeq !== rec.events.length || step.observed)
                return;
            // CUA already persisted the exact frame returned by this action. Its
            // observation must not create a second copy or fill a missing frame.
            const shot = step.semantic ? step.after : await this.store.saveRecordingShot(id, data, 'observed');
            if (!shot)
                return;
            guard();
            step.observed = { text, shot };
            // A background CUA step has no predicted result. Its observed text is
            // the postcondition shown by the real after frame, so reuse it as the
            // authoring description only when one was explicitly supplied.
            if (step.semantic !== undefined && !step.description)
                step.description = text;
            this.dirty = true;
            await this.flush();
        });
    }
    async releaseHeld(device) {
        const events = [...this.held].map(key => ['keyboard', key, false]);
        if (this.mouseDown)
            events.push(['mouse_rel', 0, 0, 0, 0, 0]);
        if (events.length) {
            await this.clientFor(device).control(events);
            // Close recorded presses in their original range. Excluded input has no afterDevice.
            const recording = this.active;
            if (recording && this.afterDevice) {
                const source = recording.events.at(-1)?.source;
                for (const event of events)
                    recording.events.push({ seq: recording.events.length + 1, at: Date.now(), event, source });
                if (this.open)
                    this.open.endSeq = recording.events.length;
            }
        }
        this.held.clear();
        this.mouseDown = false;
    }
    /** Wait for already submitted input, release held keys, then change owners. */
    async handoff(device, direction, demo, note) {
        await this.serial(async () => {
            const recording = this.active;
            if (recording?.deviceId !== device.id)
                throw new StoreError('NO_RECORDING', 'no recording on this device');
            this.assertCuaWrite(recording, undefined, 'Control handoff');
            await this.releaseHeld(device);
            const path = await this.closeStep(recording, device, 'handoff-' + recording.steps.length, demo);
            if (direction === 'human' && demo)
                this.begin(recording, '人工接管', note, 'human', path);
            if (!demo)
                this.lastCaptureAt = 0;
            this.dirty = true;
            await this.flush();
        });
    }
    /** Update a step's human description. */
    async updateStep(stepId, patch) {
        if (this.active === undefined)
            throw new StoreError('NO_RECORDING', 'no recording is active');
        this.assertCuaWrite(this.active, undefined, 'Editing steps');
        const step = this.active.steps.find(entry => entry.id === stepId);
        if (step === undefined)
            throw new StoreError('STEP_NOT_FOUND', `step ${JSON.stringify(stepId)} not found`);
        if (typeof patch.name === 'string' && patch.name.trim() !== '')
            step.name = patch.name.trim();
        if (typeof patch.description === 'string')
            step.description = patch.description;
        this.dirty = true;
        await this.serial(() => this.flush());
        return step;
    }
    /** Remove the latest step boundary. */
    async removeLastStep() {
        if (this.active === undefined)
            throw new StoreError('NO_RECORDING', 'no recording is active');
        this.assertCuaWrite(this.active, undefined, 'Removing steps');
        const removed = this.active.steps.pop();
        if (removed === undefined)
            return;
        const previous = this.active.steps[this.active.steps.length - 1];
        this.open = previous;
        if (previous !== undefined)
            previous.endSeq = this.active.events.length;
        this.dirty = true;
        await this.serial(() => this.flush());
    }
    /** Merge smart-recording context into the active recording. */
    async annotateActive(patch) {
        if (this.active === undefined)
            throw new StoreError('NO_RECORDING', 'no recording is active');
        this.assertCuaWrite(this.active, undefined, 'Annotating the recording');
        if (patch.mode !== undefined)
            this.active.mode = patch.mode;
        if (patch.ai !== undefined)
            this.active.ai = patch.ai;
        if (typeof patch.description === 'string')
            this.active.description = patch.description;
        this.dirty = true;
        await this.serial(() => this.flush());
    }
    /** Subscribe to recordings that finish, whether by user, tool, or smart session. */
    onStop(listener) {
        this.stopListeners.add(listener);
        return () => { this.stopListeners.delete(listener); };
    }
    /**
     * Stop the active recording.
     * @returns the finished recording.
     */
    async stop(authority) {
        const finished = this.active;
        if (!finished)
            throw new StoreError('NO_RECORDING', 'no recording is active');
        this.assertCuaWrite(finished, authority, 'Stopping the recording');
        if (this.closing)
            throw new StoreError('NO_RECORDING', 'no recording is active');
        this.closing = true;
        try {
            await this.serial(async () => {
                const device = this.store.getDevice(finished.deviceId);
                await this.releaseHeld(device);
                await this.closeStep(finished, device, 'end', !!this.afterDevice);
                finished.status = 'stopped';
                this.dirty = true;
                await this.flush();
                this.active = undefined;
                this.release?.();
                this.release = undefined;
            });
        }
        catch (error) {
            finished.status = 'recording';
            throw error;
        }
        finally {
            this.closing = false;
        }
        for (const listener of [...this.stopListeners]) {
            try {
                await listener(finished);
            }
            catch (error) {
                console.error('[kvmflow] recording stop listener failed:', error);
            }
        }
        return finished;
    }
    /** Release timers when the Host plugin unloads. */
    dispose() {
        this.disposed = true;
        if (this.afterTimer !== undefined) {
            clearTimeout(this.afterTimer);
            this.afterTimer = undefined;
        }
        if (this.flushTimer !== undefined) {
            clearTimeout(this.flushTimer);
            this.flushTimer = undefined;
        }
    }
}
