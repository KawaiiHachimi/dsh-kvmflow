import type { ClientFor } from './device.js';
import { captureFrame, observationStats } from './observation.js';
/** Shared recorder: keeps HID events and screenshot evidence for workflow generation. */
import { type LinkrEvent } from './linkr.js';
import type { ClickTarget } from './flow/target.js';
import { DeviceControl } from './control.js';
import { Store, StoreError } from './store.js';
import type { DeviceRecord, RecordingAiContext, RecordingMode, RecordingRecord, RecordingStepRecord } from './types.js';

const BEFORE_MIN_GAP_MS = 900;
const AFTER_DEBOUNCE_MS = 700;

export interface RecorderDeps {
  store: Store;
  clientFor: ClientFor;
}

/** Durable write spacing while events stream in; boundaries always flush. */
const FLUSH_INTERVAL_MS = 500;

/** One active recording shared by both entry points. */
export class Recorder {
  private readonly store: Store;
  private readonly clientFor: ClientFor;
  private active: RecordingRecord | undefined;
  readonly controls = new DeviceControl();
  private release?: () => void;
  private tail = Promise.resolve();
  private open?: RecordingStepRecord;
  private lastCaptureAt = 0;
  private held = new Set<string>();
  private mouseDown = false;
  private closing = false;

  /** Keep evidence and device input in order across RPCs, tools and timer callbacks. */
  private serial<T>(operation: () => Promise<T>): Promise<T> {
    const next = this.tail.then(operation);
    this.tail = next.then(() => {}, () => {});
    return next;
  }

  private afterTimer: NodeJS.Timeout | undefined;
  private afterDevice: DeviceRecord | undefined;
  private flushTimer: NodeJS.Timeout | undefined;
  private dirty = false;
  private disposed = false;
  private readonly stopListeners = new Set<(recording: RecordingRecord) => void | Promise<void>>();

  constructor(deps: RecorderDeps) {
    this.store = deps.store;
    this.clientFor = deps.clientFor;
  }

  /** Mark interrupted recordings as stopped after a Host restart. */
  async recover(): Promise<void> {
    const recordings = await this.store.listRecordings();
    for (const recording of recordings) {
      if (recording.status === 'recording' && recording.id !== this.active?.id) {
        if (recording.ai) recording.ai.status = 'stopped';
        recording.status = 'stopped';
        recording.error = 'Recording was interrupted when the plugin restarted.';
        await this.store.saveRecording(recording);
      }
    }
  }

  current(): RecordingRecord | undefined {
    return this.active;
  }

  /**
   * Start one recording.
   * @param device - target device.
   * @param name - recording name.
   * @param description - optional purpose.
   * @returns the new recording.
   */
  async start(device: DeviceRecord, name: string, description = '', mode: RecordingMode = 'manual'): Promise<RecordingRecord> {
    if (this.release) {
      throw new StoreError('RECORDING_ACTIVE', 'a recording is already active or starting');
    }
    const now = Date.now();
    const recording: RecordingRecord = {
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
      if (shot) recording.startShot = shot;
      else recording.error = 'Start screen capture unavailable';
      await this.store.saveRecording(recording);
      this.active = recording;
      return recording;
    } catch (error) {
      this.release();
      this.release = undefined;
      throw error;
    }
  }

  private async shot(recording: RecordingRecord, device: DeviceRecord, tag: string): Promise<string | undefined> {
    try {
      const frame = await captureFrame(recording.observation, () => this.clientFor(device).snapshot());
      if (this.disposed) return;
      this.lastCaptureAt = Date.now();
      return await this.store.saveRecordingShot(recording.id, frame.data, tag);
    } catch {
      return undefined;
    }
  }

  private cancelAfter(): void {
    clearTimeout(this.afterTimer);
    this.afterTimer = undefined;
  }

  /** One control batch has one before frame. Never record a rejected send. */
  async send(device: DeviceRecord, events: LinkrEvent[], actor: 'panel' | 'agent', guard: () => void, capture = true, aim?: { intent: ClickTarget; data: Uint8Array }): Promise<void> {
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
      } finally {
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
          if (event[2]) this.held.add(event[1]);
          else this.held.delete(event[1]);
        } else if (event[0] === 'mouse_abs' || event[0] === 'mouse_rel') this.mouseDown = event[1] !== 0;
      }
      if (!capture) return;
      const source = actor === 'panel' ? 'human' : 'ai';
      if (recording.mode === 'ai' && !this.open) {
        const previous = recording.steps.at(-1);
        this.begin(recording, source === 'ai' ? 'AI 操作' : '人工接管', '', source,
          before ?? (previous ? previous.after : recording.startShot));
      }
      const at = Date.now();
      for (const [index, event] of events.entries()) {
        recording.events.push({ seq: recording.events.length + 1, at, event, source, ...(index === 0 && aim ? { clickTarget: aim.intent } : {}), ...(index === 0 && before ? { before } : {}) });
      }
      if (this.open) this.open.endSeq = recording.events.length;
      this.afterDevice = device;
      const last = recording.events.at(-1)!;
      const step = this.open;
      this.afterTimer = setTimeout(() => {
        void this.serial(async () => {
          if (this.disposed || this.active !== recording || this.open !== step || last !== recording.events.at(-1) || this.afterDevice !== device) return;
          const path = await this.shot(recording, device, 'after');
          if (!path) return;
          last.after = path;
          if (step) step.after = path;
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

  private async flush(): Promise<void> {
    clearTimeout(this.flushTimer);
    this.flushTimer = undefined;
    if (this.active && this.dirty && !this.disposed) {
      await this.store.saveRecording(this.active);
      this.dirty = false;
    }
  }

  private begin(recording: RecordingRecord, name: string, description: string, source?: 'ai' | 'human', before?: string): RecordingStepRecord {
    const boundary = recording.events.length;
    this.open = {
      id: `st-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
      name: name.trim() || `Step ${recording.steps.length + 1}`, description,
      startSeq: boundary + 1, endSeq: boundary, source, before, createdAt: Date.now(),
    };
    recording.steps.push(this.open);
    return this.open;
  }

  private async closeStep(recording: RecordingRecord, device: DeviceRecord, tag: string, capture: boolean): Promise<string | undefined> {
    this.cancelAfter();
    const path = capture ? await this.shot(recording, device, tag) : undefined;
    if (path && this.afterDevice && recording.events.length) recording.events.at(-1)!.after = path;
    if (path && this.open) this.open.after = path;
    this.open = undefined;
    this.afterDevice = undefined;
    return path;
  }

  /** Manual marks open a new step. AI reports name the already executed step. */
  async markStep(device: DeviceRecord, name: string, description = '', source?: 'ai' | 'human'): Promise<RecordingStepRecord> {
    const recording = this.active;
    if (!recording || recording.deviceId !== device.id || this.closing) throw new StoreError('NO_RECORDING', 'no recording on this device');
    return this.serial(async () => {
      const current = this.open;
      const shot = await this.closeStep(recording, device, 'step-' + recording.steps.length, true);
      let step: RecordingStepRecord;
      if (source === 'ai') {
        step = current ?? this.begin(recording, name, description, source);
        Object.assign(step, { name, description, after: shot ?? step.after });
        this.open = undefined;
      } else {
        step = this.begin(recording, name, description, source, shot);
      }
      this.dirty = true;
      await this.flush();
      return step;
    });
  }

  /** Attach evidence only to the most recent closed AI step in this recording. */
  async observeStep(id: string, stepId: string, text: string, data: Uint8Array, guard: () => void) {
    return this.serial(async () => {
      guard();
      const rec = this.active;
      const step = rec?.steps.at(-1);
      if (!rec || rec.id !== id || this.closing || this.open || step?.id !== stepId ||
          step.source !== 'ai' || step.endSeq !== rec.events.length || step.observed) return;
      const shot = await this.store.saveRecordingShot(id, data, 'observed');
      guard();
      step.observed = { text, shot };
      this.dirty = true;
      await this.flush();
    });
  }

  private async releaseHeld(device: DeviceRecord): Promise<void> {
    const events: LinkrEvent[] = [...this.held].map(key => ['keyboard', key, false]);
    if (this.mouseDown) events.push(['mouse_rel', 0, 0, 0, 0, 0]);
    if (events.length) {
      await this.clientFor(device).control(events);
      // Close recorded presses in their original range. Excluded input has no afterDevice.
      const recording = this.active;
      if (recording && this.afterDevice) {
        const source = recording.events.at(-1)?.source;
        for (const event of events) recording.events.push({ seq: recording.events.length + 1, at: Date.now(), event, source });
        if (this.open) this.open.endSeq = recording.events.length;
      }
    }
    this.held.clear();
    this.mouseDown = false;
  }

  /** Wait for already submitted input, release held keys, then change owners. */
  async handoff(device: DeviceRecord, direction: 'human' | 'ai', demo: boolean, note: string): Promise<void> {
    await this.serial(async () => {
      const recording = this.active;
      if (recording?.deviceId !== device.id) throw new StoreError('NO_RECORDING', 'no recording on this device');
      await this.releaseHeld(device);
      const path = await this.closeStep(recording, device, 'handoff-' + recording.steps.length, demo);
      if (direction === 'human' && demo) this.begin(recording, '人工接管', note, 'human', path);
      if (!demo) this.lastCaptureAt = 0;
      this.dirty = true;
      await this.flush();
    });
  }

  /** Update a step's human description. */
  async updateStep(stepId: string, patch: { name?: string; description?: string }): Promise<RecordingStepRecord> {
    if (this.active === undefined) throw new StoreError('NO_RECORDING', 'no recording is active');
    const step = this.active.steps.find(entry => entry.id === stepId);
    if (step === undefined) throw new StoreError('STEP_NOT_FOUND', `step ${JSON.stringify(stepId)} not found`);
    if (typeof patch.name === 'string' && patch.name.trim() !== '') step.name = patch.name.trim();
    if (typeof patch.description === 'string') step.description = patch.description;
    this.dirty = true;
    await this.serial(() => this.flush());
    return step;
  }

  /** Remove the latest step boundary. */
  async removeLastStep(): Promise<void> {
    if (this.active === undefined) throw new StoreError('NO_RECORDING', 'no recording is active');
    const removed = this.active.steps.pop();
    if (removed === undefined) return;
    const previous = this.active.steps[this.active.steps.length - 1];
    this.open = previous;
    if (previous !== undefined) previous.endSeq = this.active.events.length;
    this.dirty = true;
    await this.serial(() => this.flush());
  }

  /** Merge smart-recording context into the active recording. */
  async annotateActive(patch: { mode?: RecordingMode; ai?: RecordingAiContext; description?: string }): Promise<void> {
    if (this.active === undefined) throw new StoreError('NO_RECORDING', 'no recording is active');
    if (patch.mode !== undefined) this.active.mode = patch.mode;
    if (patch.ai !== undefined) this.active.ai = patch.ai;
    if (typeof patch.description === 'string') this.active.description = patch.description;
    this.dirty = true;
    await this.serial(() => this.flush());
  }

  /** Subscribe to recordings that finish, whether by user, tool, or smart session. */
  onStop(listener: (recording: RecordingRecord) => void | Promise<void>): () => void {
    this.stopListeners.add(listener);
    return () => { this.stopListeners.delete(listener); };
  }

  /**
   * Stop the active recording.
   * @returns the finished recording.
   */
  async stop(): Promise<RecordingRecord> {
    const finished = this.active;
    if (!finished || this.closing) throw new StoreError('NO_RECORDING', 'no recording is active');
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
    } catch (error) {
      finished.status = 'recording';
      throw error;
    } finally {
      this.closing = false;
    }
    for (const listener of [...this.stopListeners]) {
      try {
        await listener(finished);
      } catch (error) {
        console.error('[kvmflow] recording stop listener failed:', error);
      }
    }
    return finished;
  }

  /** Release timers when the Host plugin unloads. */
  dispose(): void {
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
