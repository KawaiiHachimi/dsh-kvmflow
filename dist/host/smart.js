/**
 * AI smart-recording session controller.
 *
 * Recorder stores demonstration events and screenshots. Temporary fixes
 * and private input bypass capture. This controller adds the AI conversation
 * state on top — progress check-ins, blocking questions, supplemental user
 * prompts, and manual takeover/handback — so an agent can finish a task with
 * human help in the middle and the same recording stays usable for workflow
 * generation.
 */
import { hasPointerPress } from './flow/target.js';
import { analyzeFlow, hasErrors } from './flow/graph.js';
import { StoreError } from './store.js';
const TERMINAL = new Set(['completed', 'failed', 'stopped']);
function isTerminal(status) {
    return TERMINAL.has(status);
}
function trimText(value) {
    return typeof value === 'string' ? value.trim() : '';
}
export function buildSmartRecordingPrompt(input) {
    return [
        `请使用 KVMFlow 工具在目标机上完成下面的任务，这是一次「AI 智能录制」。Host 已经自动开始录制，录制 id：${input.recordingId}。`,
        '',
        '任务目标：',
        input.goal,
        ...(input.routeHint ? ['', '限定操作路线（若不适用，立即 blocked 请求用户决定，禁止自行换路）：', input.routeHint] : []),
        ...(input.expected === undefined || input.expected.trim() === '' ? [] : ['', '预期结果（完成后画面必须满足）：', input.expected.trim()]),
        ...(input.deviceName === undefined ? [] : ['', `目标设备：${input.deviceName}`]),
        '',
        `操作、截图、验证与 smart_checkin 均须传 recordingId="${input.recordingId}"。设备已绑定为 ${input.deviceId}，不要切换设备。`,
        '先用 kvmflow_snapshot 看图。按限定路线操作，优先可靠快捷键。点击用 kvmflow_mouse 指定 target 和 context（窗口、行名）。仅打开菜单、页面或聚焦输入框可设 navigation:true。',
        '补充提示只是纠偏，继续以原始目标为准。菜单已展开时直接检查所属行并选择目标菜单项，不再点开关。后续确认框需重新核对操作对象和范围。不要因单步完成就暂停。',
        '输入内容必须逐字核对，出现中文候选栏或输入不符时禁止按回车，禁止将差异解释为本地化。动作后用一次 kvmflow_snapshot({recordingId,waitFor:"stable"}) 核对结果并决定下一步。需要补图再用 forceImage:true。画面变化、静止和定位失败都不证明任务成功。',
        '每完成一个可验证的关键步骤，调用 kvmflow_smart_checkin，传 step {name,description} 写明意图与实际可见的目标状态。注明输入法、窗口或弹窗的最终状态，避免只记录开关手势。合并聚焦、全选、输入等细节。不要记录密码。',
        '遇到歧义、隐私输入、需要改道或提交结果不明，用 kvmflow_smart_checkin({status:"blocked",reason}) 等待用户。禁止盲目重发。接管后废弃旧指令，交还后重新观察。',
        '用 kvmflow_verify({final:true,recordingId,condition:"原始预期"}) 核验成功再报告 done，收到 review 后停止并等待人工审阅。无法完成报告 failed。',
    ].join('\n');
}
export class SmartRecorder {
    store;
    recorder;
    session;
    waiters = new Set();
    stoppingSelf = false;
    unsubscribeStop;
    constructor(deps) {
        this.store = deps.store;
        this.recorder = deps.recorder;
        this.unsubscribeStop = this.recorder.onStop(recording => this.onRecorderStopped(recording));
    }
    /** Snapshot for the panel or an agent tool. */
    view() {
        const session = this.session;
        if (session === undefined)
            return undefined;
        return {
            id: session.id,
            controlEpoch: session.epoch,
            ...(session.status === 'running' && session.panelPhase ? { panelPhase: session.panelPhase, recovery: session.recovery } : {}),
            waitingForAgent: session.status === 'running' && !session.connected,
            observation: session.observation,
            takeoverMode: session.takeoverMode,
            recordingId: session.recordingId,
            recordingName: session.recordingName,
            deviceId: session.deviceId,
            goal: session.goal,
            routeHint: session.routeHint,
            expected: session.expected,
            status: session.status,
            createdAt: session.createdAt,
            updatedAt: session.updatedAt,
            ...(session.note === undefined ? {} : { note: session.note }),
            ...(session.blockedReason === undefined ? {} : { blockedReason: session.blockedReason }),
            log: session.log.map(entry => ({ ...entry })),
            ...(session.workflowId === undefined ? {} : { workflowId: session.workflowId }),
            pendingGuidance: session.pendingGuidance.length,
            ...(session.status === 'human'
                ? { humanEvents: Math.max(0, (this.recorder.current()?.events.length ?? 0) - (session.humanEventsBase ?? 0)) }
                : session.humanEvents === undefined ? {} : { humanEvents: session.humanEvents }),
            ...(session.error === undefined ? {} : { error: session.error }),
        };
    }
    /** Rebuild the agent launch prompt for the current (or latest) session. */
    prompt() {
        const session = this.requireSession();
        if (isTerminal(session.status)) {
            throw new StoreError('SMART_ENDED', `smart recording is ${session.status}; start a new one first`);
        }
        let deviceName;
        try {
            deviceName = this.store.getDevice(session.deviceId).name;
        }
        catch {
            deviceName = undefined;
        }
        return buildSmartRecordingPrompt({
            recordingId: session.recordingId,
            deviceId: session.deviceId,
            goal: session.goal,
            routeHint: session.routeHint,
            expected: session.expected,
            ...(deviceName === undefined ? {} : { deviceName }),
        });
    }
    async start(options) {
        const existing = this.session;
        if (existing !== undefined && !isTerminal(existing.status)) {
            throw new StoreError('SMART_ACTIVE', 'an AI smart recording is already active');
        }
        if (this.recorder.current() !== undefined) {
            throw new StoreError('RECORDING_ACTIVE', 'a recording is already active; stop it before starting an AI smart recording');
        }
        const goal = trimText(options.goal);
        if (goal === '')
            throw new StoreError('INVALID_INPUT', 'goal is required');
        const expected = trimText(options.expected);
        const name = trimText(options.name) || `AI 智能录制 ${new Date().toLocaleString()}`;
        const description = trimText(options.description) || goal;
        const recording = await this.recorder.start(options.device, name, description, 'ai');
        const now = Date.now();
        const session = {
            id: `smart-${now.toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
            recordingId: recording.id,
            recordingName: recording.name,
            deviceId: options.device.id,
            goal,
            routeHint: trimText(options.routeHint) || undefined,
            expected,
            status: 'running',
            createdAt: now,
            updatedAt: now,
            epoch: 0,
            observation: recording.observation,
            observationController: new AbortController(),
            revision: 0,
            log: [],
            pendingGuidance: [],
        };
        this.session = session;
        this.appendLog(session, 'start', expected === '' ? `目标：${goal}` : `目标：${goal}\n预期：${expected}`);
        await this.syncActive(session);
        const prompt = buildSmartRecordingPrompt({
            recordingId: recording.id,
            goal,
            routeHint: trimText(options.routeHint) || undefined,
            expected,
            deviceName: options.device.name,
            deviceId: options.device.id,
        });
        return { session: this.view(), recording, prompt };
    }
    /** Progress is transient. Ignore late notifications after a handoff or stop. */
    phase(id, epoch, phase, recovery) {
        const s = this.session;
        if (!s || s.id !== id || s.epoch !== epoch || s.status !== 'running')
            return;
        s.panelPhase = phase;
        s.recovery = recovery;
    }
    /** Bind every smart tool to this recording and, when available, the DSH caller. */
    bind(recordingId, caller) {
        const session = this.requireSession();
        if (recordingId !== session.recordingId || (session.agentId && session.agentId !== caller)) {
            throw new StoreError('SMART_SESSION', 'Wrong session. Use the recordingId from the original smart recording prompt.');
        }
        session.connected = true;
        if (caller)
            session.agentId = caller;
    }
    /** Capture the control generation at admission, then check again at dispatch. */
    agent(args, caller, signal) {
        const current = this.session;
        const session = current && !isTerminal(current.status) ? current : undefined;
        const cua = !session && args.recordingId !== undefined && this.recorder.current()?.origin === 'kvm-cua' &&
            this.recorder.current()?.id === args.recordingId ? this.recorder.current() : undefined;
        if (!session && args.recordingId !== undefined && cua === undefined)
            throw new StoreError('SMART_ENDED', 'This recording has ended.');
        if (session && args.deviceId && args.deviceId !== session.deviceId)
            throw new StoreError('SMART_DEVICE', 'Wrong recording device.');
        if (cua && args.deviceId && args.deviceId !== cua.deviceId)
            throw new StoreError('SMART_DEVICE', 'Wrong recording device.');
        if (session)
            this.bind(args.recordingId, caller);
        const device = this.store.getDevice(session?.deviceId ?? args.deviceId ?? cua?.deviceId);
        const epoch = session?.epoch;
        const activitySignal = session?.observationController.signal;
        const observationSignal = activitySignal && signal ? AbortSignal.any([activitySignal, signal]) : activitySignal ?? signal;
        const check = () => {
            signal?.throwIfAborted();
            if (session && (session !== this.session || session.epoch !== epoch || session.status !== 'running' || session.transitioning)) {
                throw new StoreError('SMART_LOCKED', 'Control changed. Discard this action, call kvmflow_smart_checkin and take a new snapshot.');
            }
            if (!session && this.recorder.current()?.mode === 'ai' && this.recorder.current()?.deviceId === device.id) {
                throw new StoreError('SMART_LOCKED', 'AI recording owns this device.');
            }
        };
        let revision = session?.revision;
        const fresh = () => {
            check();
            if (session && (session.sending || revision !== session.revision))
                throw new StoreError('SMART_STALE', 'Screen is stale. Observe again.');
        };
        const requireObservation = () => {
            fresh();
            if (session && !session.observed)
                throw new StoreError('SMART_OBSERVE', 'Take a new kvmflow_snapshot with image before acting.');
        };
        fresh();
        return {
            device, check: fresh, requireObservation,
            signal: observationSignal,
            stats: session?.observation ?? (this.recorder.current()?.deviceId === device.id ? this.recorder.current()?.observation : undefined),
            lastImage: session?.lastImage,
            needsImage: !!session && !session.observed,
            sameInput: session?.lastImage?.revision === revision,
            expected: session?.expected || session?.goal,
            observed: (image) => {
                fresh();
                if (!session)
                    return [];
                session.observed = true;
                if (image)
                    session.lastImage = { ...image, at: Date.now(), revision: session.revision };
                return this.drainGuidance(session);
            },
            send: async (events, aim) => {
                const active = this.recorder.current();
                if (active?.deviceId === device.id && active.origin === 'kvm-cua') {
                    throw new StoreError('CUA_ACTIVE', 'Background KVM CUA owns this device. Wait for it to finish or stop it with cua.stop.');
                }
                requireObservation();
                if (!aim && hasPointerPress(events))
                    throw new StoreError('TARGET_REQUIRED', 'A verified target is required for pointer input.');
                if (session) {
                    // Even an unchanged result needs to be shown after an attempted click.
                    if (aim)
                        session.observed = false;
                    session.revision++;
                    session.sending = true;
                    this.clearVerification(session);
                }
                try {
                    await this.recorder.send(device, events, 'agent', check, true, aim);
                }
                finally {
                    if (session)
                        session.sending = false;
                }
            },
            beginVerification: (condition) => {
                fresh();
                if (session && condition === (session.expected || session.goal)) {
                    // Only the latest final verification can publish its result.
                    revision = ++session.revision;
                    this.clearVerification(session);
                }
            },
            verified: async (condition, passed, reason, data, at) => {
                fresh();
                if (!session || condition !== (session.expected || session.goal))
                    return;
                session.verification = undefined;
                if (!passed)
                    return;
                const shot = await this.store.saveRecordingShot(session.recordingId, data, 'verified');
                fresh();
                session.verification = { at, condition, reason, shot };
                await this.syncActive(session);
            },
        };
    }
    async humanInput(device, events, recordingId, epoch) {
        const current = this.session;
        const session = current && current.deviceId === device.id && !isTerminal(current.status) ? current : undefined;
        const check = () => {
            const active = this.recorder.current();
            if (active?.deviceId === device.id && active.origin === 'kvm-cua') {
                throw new StoreError('CUA_ACTIVE', 'Background KVM CUA owns this device. Wait for it to finish or stop it with cua.stop.');
            }
            if (session ? (session !== this.session || session.status !== 'human' || session.transitioning ||
                recordingId !== session.recordingId || epoch !== session.epoch) :
                (recordingId !== undefined || (this.recorder.current()?.mode === 'ai' && this.recorder.current()?.deviceId === device.id))) {
                throw new StoreError('SMART_LOCKED', '请重新接管目标机后操作。');
            }
        };
        await this.recorder.send(device, events, 'panel', check, !session || session.takeoverMode === 'demo');
    }
    get suppressHistory() {
        return this.session?.status === 'human' && this.session.takeoverMode !== 'demo';
    }
    async checkin(raw = {}) {
        const session = this.requireSession();
        const statusArg = trimText(raw.status) || 'progress';
        const note = trimText(raw.note);
        if (statusArg === 'workflow')
            return this.reportWorkflow(session, raw);
        if (isTerminal(session.status)) {
            return {
                control: session.status === 'completed' ? 'review' : 'stop',
                status: session.status,
                recordingId: session.recordingId,
                message: `smart recording is already ${session.status}`,
                session: this.view(),
            };
        }
        if (session.transitioning || session.status === 'human' || session.status === 'blocked') {
            // Never apply a pre-handoff step or completion after a new owner has acted.
            await this.waitWhile(session, () => isTerminal(session.status) || (!session.transitioning && session.status === 'running'));
            if (session !== this.session || isTerminal(session.status))
                return { control: 'stop', status: 'stopped' };
            return { control: 'continue', status: 'running', guidance: this.drainGuidance(session), message: '先重新截图，丢弃接管前计划的操作。' };
        }
        const epoch = session.epoch;
        if (statusArg === 'done' && raw.step)
            this.requireVerification(session);
        if (session.sending)
            throw new StoreError('SMART_BUSY', 'Wait for the input to finish before reporting progress.');
        if (raw.step !== undefined && raw.step !== null && typeof raw.step === 'object') {
            const stepName = trimText(raw.step.name);
            if (stepName !== '')
                await this.markStep(session, stepName, trimText(raw.step.description), 'ai');
        }
        if (this.session !== session || epoch !== session.epoch || isTerminal(session.status))
            throw new StoreError('SMART_STALE', 'Control changed during check-in.');
        if (statusArg === 'progress' || statusArg === '') {
            if (note !== '') {
                session.note = note;
                this.appendLog(session, 'note', note);
            }
            await this.syncActive(session);
            const guidance = this.drainGuidance(session);
            return {
                control: 'continue',
                status: session.status,
                goal: session.goal,
                expected: session.expected,
                recordingId: session.recordingId,
                guidance,
                ...(session.status === 'running' ? {} : { message: `当前状态：${session.status}` }),
                session: this.view(),
            };
        }
        if (statusArg === 'blocked') {
            const reason = trimText(raw.reason) || note || 'AI 需要你的帮助才能继续';
            if (note !== '')
                session.note = note;
            this.invalidate(session);
            session.status = 'blocked';
            session.blockedReason = reason;
            this.appendLog(session, 'blocked', reason);
            await this.syncActive(session);
            this.notify();
            await this.waitWhile(session, () => this.session !== session || isTerminal(session.status) || session.status === 'running');
            if (this.session !== session)
                return { control: 'stop', status: 'stopped', message: 'smart recording session ended' };
            const wakeStatus = session.status;
            if (isTerminal(wakeStatus)) {
                return {
                    control: wakeStatus === 'completed' ? 'review' : 'stop',
                    status: wakeStatus,
                    recordingId: session.recordingId,
                    message: `smart recording is ${wakeStatus}`,
                    session: this.view(),
                };
            }
            session.blockedReason = undefined;
            const guidance = this.drainGuidance(session);
            await this.syncActive(session);
            return {
                control: 'continue',
                status: 'running',
                goal: session.goal,
                expected: session.expected,
                recordingId: session.recordingId,
                guidance,
                message: guidance.length > 0 ? '用户已补充提示，请按提示继续并先截图确认画面。' : '已恢复，请继续。',
                session: this.view(),
            };
        }
        if (statusArg === 'done') {
            this.requireVerification(session);
            if (note !== '')
                session.note = note;
            const summary = trimText(raw.summary) || note || 'AI 认为目标已完成';
            session.status = 'completed';
            session.outcome = summary;
            this.appendLog(session, 'done', summary);
            await this.finishRecording(session, summary);
            this.notify();
            return {
                control: 'review',
                status: 'completed',
                recordingId: session.recordingId,
                message: '录制已停止。请在录制页审阅关键步骤后生成草稿。',
                session: this.view(),
            };
        }
        if (statusArg === 'failed') {
            if (note !== '')
                session.note = note;
            const reason = trimText(raw.reason) || note || 'AI 无法完成任务';
            session.status = 'failed';
            session.error = reason;
            session.outcome = reason;
            this.appendLog(session, 'failed', reason);
            await this.finishRecording(session, reason);
            this.notify();
            return {
                control: 'stop',
                status: 'failed',
                recordingId: session.recordingId,
                message: '录制已停止并保留了 AI 上下文和人工操作记录。',
                session: this.view(),
            };
        }
        throw new StoreError('INVALID_INPUT', `unsupported smart checkin status ${JSON.stringify(statusArg)}`);
    }
    /** User-supplied guidance while running, blocked, or during takeover. */
    async guidance(text) {
        const session = this.requireActive();
        const message = trimText(text);
        if (session.transitioning || session.takeoverMode === 'private')
            throw new StoreError('SMART_LOCKED', 'Guidance is unavailable during private input or handoff.');
        if (message === '')
            throw new StoreError('INVALID_INPUT', 'guidance text is required');
        if (session.status === 'running')
            this.invalidate(session);
        this.appendLog(session, 'guidance', message);
        session.pendingGuidance.push(message);
        if (session.status === 'blocked') {
            session.status = 'running';
            session.blockedReason = undefined;
        }
        await this.syncActive(session);
        this.notify();
        return this.view();
    }
    invalidate(session) {
        session.panelPhase = undefined;
        session.recovery = undefined;
        session.epoch++;
        session.revision++;
        session.observed = false;
        session.lastImage = undefined;
        session.observationController.abort(new StoreError('SMART_STALE', 'Control changed. Discard prior observations.'));
        session.observationController = new AbortController();
        this.clearVerification(session);
    }
    requireVerification(session) {
        if (!session.verification || Date.now() - session.verification.at > 60_000) {
            throw new StoreError('SMART_VERIFY', 'Verify the original goal with kvmflow_verify(final: true) after the last input before reporting done.');
        }
    }
    clearVerification(session) {
        session.verification = undefined;
        const context = this.recorder.current()?.ai;
        if (context)
            delete context.verification;
    }
    async takeover(mode = 'demo') {
        if (!['demo', 'temporary', 'private'].includes(mode))
            throw new StoreError('INVALID_INPUT', 'Invalid takeover mode');
        const session = this.requireActive();
        if (session.transitioning || session.status === 'human')
            throw new StoreError('INVALID_STATE', 'Control already transferred or transferring');
        const reason = session.blockedReason ?? '用户手动接管目标机';
        session.transitioning = true;
        this.invalidate(session);
        try {
            await this.recorder.handoff(this.store.getDevice(session.deviceId), 'human', mode === 'demo', reason);
            session.humanEventsBase = this.recorder.current()?.events.length ?? 0;
            session.humanEvents = 0;
            session.status = 'human';
            session.takeoverMode = mode;
            this.appendLog(session, 'takeover', mode === 'demo' ? reason : mode === 'private' ? '隐私输入，未录制' : '临时处理，未录制');
            await this.syncActive(session);
            return this.view();
        }
        finally {
            session.transitioning = false;
            this.notify();
        }
    }
    async handback(note) {
        const session = this.requireActive();
        if (session.status !== 'human' || session.transitioning)
            throw new StoreError('INVALID_STATE', 'Not in manual takeover');
        session.transitioning = true;
        this.invalidate(session);
        try {
            const demo = session.takeoverMode === 'demo';
            const description = session.takeoverMode === 'private' ? '' : trimText(note);
            await this.recorder.handoff(this.store.getDevice(session.deviceId), 'ai', demo, description);
            const events = Math.max(0, (this.recorder.current()?.events.length ?? 0) - (session.humanEventsBase ?? 0));
            session.humanEvents = events;
            const summary = demo ? `人工接管完成，记录了 ${events} 个事件` :
                session.takeoverMode === 'private' ? '隐私输入完成，工作流需使用人工或 secret 输入' : '临时处理完成，勿加入回放';
            const message = description ? `${summary}。补充说明：${description}` : summary;
            session.pendingGuidance.push(message + '。请重新截图确认当前画面，不要重复已完成的步骤。');
            this.appendLog(session, 'handback', message);
            session.status = 'running';
            session.takeoverMode = undefined;
            session.blockedReason = undefined;
            await this.syncActive(session);
            return this.view();
        }
        finally {
            session.transitioning = false;
            this.notify();
        }
    }
    /** Stop the smart recording from the panel, keeping the captured events and AI context. */
    async stop(note) {
        const session = this.requireSession();
        if (isTerminal(session.status)) {
            let recording;
            try {
                recording = await this.store.getRecording(session.recordingId);
            }
            catch {
                recording = undefined;
            }
            return { session: this.view(), ...(recording === undefined ? {} : { recording }) };
        }
        if (session.transitioning)
            throw new StoreError('INVALID_STATE', 'Control transfer in progress');
        const text = (session.takeoverMode === 'private' ? '' : trimText(note)) || '用户停止了 AI 智能录制';
        session.status = 'stopped';
        session.outcome = text;
        this.appendLog(session, 'stopped', text);
        const recording = await this.finishRecording(session, text);
        this.notify();
        return { session: this.view(), ...(recording === undefined ? {} : { recording }) };
    }
    /** Forget a finished session so the panel returns to the idle state. */
    clear() {
        const session = this.session;
        if (session !== undefined && !isTerminal(session.status)) {
            throw new StoreError('SMART_ACTIVE', 'cannot clear an active smart recording; stop it first');
        }
        this.session = undefined;
        this.notify();
    }
    /** Drop a finished session before starting manual recording. */
    clearFinished() {
        if (this.session !== undefined && isTerminal(this.session.status)) {
            this.session = undefined;
            this.notify();
        }
    }
    dispose() {
        this.session?.observationController.abort();
        this.unsubscribeStop();
        this.session = undefined;
        this.notify();
    }
    requireSession() {
        if (this.session === undefined)
            throw new StoreError('NO_SMART_SESSION', 'no AI smart recording session is active; start one from the Live screen first');
        return this.session;
    }
    requireActive() {
        const session = this.requireSession();
        if (isTerminal(session.status))
            throw new StoreError('SMART_ENDED', `smart recording is ${session.status}; start a new one first`);
        return session;
    }
    appendLog(session, kind, text, workflowId) {
        session.log.push({
            id: `log-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
            at: Date.now(),
            kind,
            text,
            ...(workflowId === undefined ? {} : { workflowId }),
        });
        if (session.log.length > 200)
            session.log = session.log.slice(-200);
        session.updatedAt = Date.now();
    }
    drainGuidance(session) {
        const guidance = session.pendingGuidance.splice(0);
        return guidance;
    }
    notify() {
        for (const waiter of [...this.waiters])
            waiter();
    }
    async waitWhile(session, done) {
        while (!done()) {
            if (this.session !== session)
                return;
            let waiter;
            const promise = new Promise(resolve => {
                waiter = () => {
                    if (done() || this.session !== session) {
                        if (waiter !== undefined)
                            this.waiters.delete(waiter);
                        resolve();
                    }
                };
            });
            if (waiter !== undefined)
                this.waiters.add(waiter);
            await promise;
        }
    }
    async markStep(session, name, description, source) {
        try {
            const device = this.store.getDevice(session.deviceId);
            await this.recorder.markStep(device, name, description, source);
            this.appendLog(session, 'step', description === '' ? name : `${name}：${description}`);
        }
        catch (error) {
            // The recording may have been stopped externally; the listener updates the session.
            if (this.session === session && !isTerminal(session.status)) {
                this.appendLog(session, 'note', `步骤记录失败：${error instanceof Error ? error.message : String(error)}`);
            }
        }
    }
    aiContext(session) {
        return {
            goal: session.goal,
            routeHint: session.routeHint,
            ...(session.expected === '' ? {} : { expected: session.expected }),
            status: session.status,
            ...(session.verification ? { verification: session.verification } : {}),
            ...(session.workflowId === undefined ? {} : { workflowId: session.workflowId }),
            ...(session.outcome === undefined ? {} : { outcome: session.outcome }),
            log: session.log.map(entry => ({
                at: entry.at,
                kind: entry.kind,
                text: entry.text,
                ...(entry.workflowId === undefined ? {} : { workflowId: entry.workflowId }),
            })),
        };
    }
    async syncActive(session) {
        const active = this.recorder.current();
        if (active === undefined || active.id !== session.recordingId)
            return;
        try {
            await this.recorder.annotateActive({ mode: 'ai', ai: this.aiContext(session) });
        }
        catch {
            // The recording could be stopped concurrently; its final listener passes save it.
        }
    }
    async updateRecordingContext(session) {
        try {
            const recording = await this.store.getRecording(session.recordingId);
            recording.mode = 'ai';
            recording.ai = this.aiContext(session);
            await this.store.saveRecording(recording);
        }
        catch {
            // Recording may have been deleted; keep the session view usable.
        }
    }
    async finishRecording(session, outcome) {
        session.outcome = outcome;
        const active = this.recorder.current();
        if (active?.id !== session.recordingId)
            throw new StoreError('NO_RECORDING', 'Recording is no longer active');
        session.lastImage = undefined;
        session.observationController.abort();
        this.stoppingSelf = true;
        // Persist the terminal context in the same write as the final event ranges.
        active.ai = this.aiContext(session);
        try {
            const finished = await this.recorder.stop();
            session.takeoverMode = undefined;
            return finished;
        }
        catch (error) {
            session.status = session.takeoverMode ? 'human' : 'blocked';
            session.blockedReason = '停止录制失败，请重试或检查设备与存储。';
            this.invalidate(session);
            active.ai = this.aiContext(session);
            throw error;
        }
        finally {
            this.stoppingSelf = false;
        }
    }
    async onRecorderStopped(recording) {
        if (this.stoppingSelf)
            return;
        const session = this.session;
        if (session === undefined || session.recordingId !== recording.id)
            return;
        if (isTerminal(session.status))
            return;
        session.status = 'stopped';
        session.lastImage = undefined;
        session.observationController.abort();
        session.outcome = '录制已被停止';
        this.appendLog(session, 'stopped', '录制已被停止');
        recording.mode = 'ai';
        recording.ai = this.aiContext(session);
        try {
            await this.store.saveRecording(recording);
        }
        catch {
            // The recording was already saved before listeners ran.
        }
        this.notify();
    }
    /** Generation may run in a new DSH conversation, after the recording session was cleared. */
    async linkDraft(recordingId, workflowId) {
        const session = this.session;
        if (session?.recordingId === recordingId && session.status === 'completed') {
            await this.reportWorkflow(session, { workflowId });
            return;
        }
        const recording = await this.store.getRecording(recordingId);
        if (!recording.ai)
            return;
        recording.ai.workflowId = workflowId;
        await this.store.saveRecording(recording);
    }
    async reportWorkflow(session, raw) {
        const workflowId = trimText(raw.workflowId);
        if (workflowId === '')
            throw new StoreError('INVALID_INPUT', 'workflowId is required for status workflow');
        if (session.status !== 'completed')
            throw new StoreError('INVALID_STATE', 'Complete the smart recording first.');
        const flow = await this.store.loadFlow(workflowId);
        if (session !== this.session || flow.sourceRecording !== session.recordingId || hasErrors(analyzeFlow(flow))) {
            throw new StoreError('SMART_WORKFLOW', 'Workflow must be valid and generated from this recording.');
        }
        const note = trimText(raw.note) || trimText(raw.summary) || `已生成工作流 ${workflowId}`;
        session.workflowId = workflowId;
        this.appendLog(session, 'workflow', note, workflowId);
        await this.updateRecordingContext(session);
        return { control: 'ok', status: session.status, workflowId, session: this.view() };
    }
}
