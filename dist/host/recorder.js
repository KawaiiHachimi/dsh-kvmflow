import { captureFrame, observationStats } from './observation.js';
import { DeviceControl } from './control.js';
import { StoreError } from './store.js';
const BEFORE_MIN_GAP_MS = 900;
const AFTER_DEBOUNCE_MS = 700;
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
    async start(device, name, description = '', mode = 'manual') {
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
            ...(mode === 'ai' ? { reviewRequired: true } : {}),
            createdAt: now,
            updatedAt: now,
            observation: observationStats(),
            events: [],
            steps: [],
        };
        this.release = this.controls.acquire(device.id, 'recording');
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
    /** One control batch has one before frame. Never record a rejected send. */
    async send(device, events, actor, guard, capture = true, aim) {
        const recording = this.active?.deviceId === device.id ? this.active : undefined;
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
                await this.clientFor(device).control(events, check);
            }
            finally {
                release?.();
            }
            return;
        }
        await this.serial(async () => {
            check();
            this.cancelAfter();
            const before = capture && aim
                ? await this.store.saveRecordingShot(recording.id, aim.data, 'target')
                : capture && Date.now() - this.lastCaptureAt >= BEFORE_MIN_GAP_MS ? await this.shot(recording, device, 'before') : undefined;
            check();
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
                return;
            const source = actor === 'panel' ? 'human' : 'ai';
            if (recording.mode === 'ai' && !this.open) {
                const previous = recording.steps.at(-1);
                this.begin(recording, source === 'ai' ? 'AI 操作' : '人工接管', '', source, before ?? (previous ? previous.after : recording.startShot));
            }
            const at = Date.now();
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
    async observeStep(id, stepId, text, data, guard) {
        return this.serial(async () => {
            guard();
            const rec = this.active;
            const step = rec?.steps.at(-1);
            if (!rec || rec.id !== id || this.closing || this.open || step?.id !== stepId ||
                step.source !== 'ai' || step.endSeq !== rec.events.length || step.observed)
                return;
            const shot = await this.store.saveRecordingShot(id, data, 'observed');
            guard();
            step.observed = { text, shot };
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
    async stop() {
        const finished = this.active;
        if (!finished || this.closing)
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
