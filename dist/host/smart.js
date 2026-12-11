/**
 * AI smart-recording session controller.
 *
 * A smart recording is still a normal recording: all HID events and step
 * screenshots are stored by Recorder. This controller adds the AI conversation
 * state on top — progress check-ins, blocking questions, supplemental user
 * prompts, and manual takeover/handback — so an agent can finish a task with
 * human help in the middle and the same recording stays usable for workflow
 * generation.
 */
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
        ...(input.expected === undefined || input.expected.trim() === '' ? [] : ['', '预期结果（完成后画面必须满足）：', input.expected.trim()]),
        ...(input.deviceName === undefined ? [] : ['', `目标设备：${input.deviceName}`]),
        '',
        '执行要求：',
        '1. 每一步都先 kvmflow_snapshot 观察画面，再发送最少的键鼠/文本操作；动作后再次截图或 kvmflow_verify 确认，不要凭空假设。坐标使用截图归一化 0..1。',
        '2. 每个有意义的阶段（一次页面跳转或完成一个界面操作）调用 kvmflow_smart_checkin，传 note 和 step {name, description}。description 要写清“这一步完成后画面应出现的独有标题或文字”，它会直接用于后续工作流的 vision verify。不要再用 kvmflow_record_mark_step；Host 会标记步骤和截图。',
        '3. 如果卡住、不确定、需要用户决策/输入/密码，或同一操作连续两次无效，不要继续盲试：调用 kvmflow_smart_checkin({status:"blocked", reason:"具体问题和需要的帮助"})，然后等待返回。返回里可能有用户补充提示（guidance），也可能用户接管了目标机（返回前会等待交接）。收到结果后按 guidance 继续，并重新截图确认画面。',
        '4. 用户可以在任意时刻接管目标机；接管期间你的操作工具会被 Host 暂停并在恢复前等待。收到恢复结果（包含用户人工操作事件数量和说明）时，先重新截图，确认用户已经完成的部分，不要重复操作。',
        '5. 只有当预期结果真的达成，并且用 kvmflow_verify 验证通过后，才调用 kvmflow_smart_checkin({status:"done", note:"结果与验证说明"})。Host 会自动停止录制并返回 generate 指示。',
        '6. 收到 generate 指示后，立即把这次录制转成可复现工作流：先 kvmflow_record_get 查看事件、步骤、截图和 ai 上下文（目标、预期、补充提示、人工接管记录），再用 kvmflow_workflow_generate 生成主干，每个动作节点都要有 verify: {mode:"vision", prompt:"新页面独有标题/文字", timeoutSec:20-180}，不要用 change；慢页面、分支和可选弹窗用 kvmflow_flow_patch 补充。可变输入改为工作流 inputs，密码用 secret，禁止把密码明文写入工作流或聊天。人工接管/用户补充提示必须体现在 verify prompt 或分支里。',
        '7. 工作流生成并校验成功后，调用 kvmflow_smart_checkin({status:"workflow", workflowId:"生成的工作流 id", note:"简短说明"}) 上报。若确实无法完成任务，调用 kvmflow_smart_checkin({status:"failed", reason:"原因"})，Host 会停止录制并保留记录。',
        '',
        '不要把录制的原始键鼠逐键回放当最终工作流；优先按画面跳转合并步骤。',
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
            recordingId: session.recordingId,
            recordingName: session.recordingName,
            deviceId: session.deviceId,
            goal: session.goal,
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
            goal: session.goal,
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
            expected,
            status: 'running',
            createdAt: now,
            updatedAt: now,
            log: [],
            pendingGuidance: [],
        };
        this.session = session;
        this.appendLog(session, 'start', expected === '' ? `目标：${goal}` : `目标：${goal}\n预期：${expected}`);
        await this.syncActive(session);
        const prompt = buildSmartRecordingPrompt({
            recordingId: recording.id,
            goal,
            expected,
            deviceName: options.device.name,
        });
        return { session: this.view(), recording, prompt };
    }
    /**
     * Pause AI-owned HID/vision tools until the session is running again.
     * Called before every AI action so a manual takeover or a blocking question
     * stops the agent at the next safe boundary.
     */
    async gate(deviceId) {
        const session = this.session;
        if (session === undefined || session.deviceId !== deviceId)
            return;
        while (true) {
            if (this.session !== session)
                throw new StoreError('SMART_ENDED', 'the smart recording session ended');
            if (isTerminal(session.status))
                throw new StoreError('SMART_ENDED', `the smart recording is ${session.status}`);
            if (session.status === 'running')
                return;
            await this.waitWhile(session, () => this.session !== session || isTerminal(session.status) || session.status === 'running');
        }
    }
    /** Whether an agent tool action belongs to an active smart recording for this device. */
    sourceForDevice(deviceId) {
        const session = this.session;
        if (session === undefined || session.deviceId !== deviceId)
            return undefined;
        return isTerminal(session.status) ? undefined : 'ai';
    }
    /** Human input is allowed only during a manual takeover (or with no smart session). */
    canHumanControl(deviceId) {
        const session = this.session;
        if (session === undefined || session.deviceId !== deviceId)
            return { allowed: true };
        if (isTerminal(session.status))
            return { allowed: true };
        if (session.status === 'human')
            return { allowed: true };
        return {
            allowed: false,
            status: session.status,
            reason: session.status === 'blocked'
                ? 'AI 正在等待你的处理，请先在录制面板补充提示词或点击“人工接管”。'
                : 'AI 正在操作目标机，请先在录制面板点击“人工接管”。',
        };
    }
    async checkin(raw = {}) {
        const session = this.requireSession();
        const statusArg = trimText(raw.status) || 'progress';
        const note = trimText(raw.note);
        if (statusArg === 'workflow')
            return this.reportWorkflow(session, raw);
        if (isTerminal(session.status)) {
            return {
                control: session.status === 'completed' ? 'generate' : 'stop',
                status: session.status,
                recordingId: session.recordingId,
                message: `smart recording is already ${session.status}`,
                session: this.view(),
            };
        }
        // If the human currently owns the controls, the agent waits here before
        // doing anything else (including marking a step).
        if (session.status === 'human') {
            await this.waitWhile(session, () => this.session !== session || isTerminal(session.status) || session.status !== 'human');
            if (this.session !== session)
                return { control: 'stop', status: 'stopped', message: 'smart recording session ended' };
            const resumedStatus = session.status;
            if (isTerminal(resumedStatus)) {
                return {
                    control: resumedStatus === 'completed' ? 'generate' : 'stop',
                    status: resumedStatus,
                    recordingId: session.recordingId,
                    message: `smart recording is ${resumedStatus}`,
                    session: this.view(),
                };
            }
        }
        if (raw.step !== undefined && raw.step !== null && typeof raw.step === 'object') {
            const stepName = trimText(raw.step.name);
            if (stepName !== '')
                await this.markStep(session, stepName, trimText(raw.step.description), 'ai');
        }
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
                    control: wakeStatus === 'completed' ? 'generate' : 'stop',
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
            if (note !== '')
                session.note = note;
            const summary = trimText(raw.summary) || note || 'AI 认为目标已完成';
            session.status = 'completed';
            session.outcome = summary;
            this.appendLog(session, 'done', summary);
            await this.finishRecording(session, summary);
            this.notify();
            return {
                control: 'generate',
                status: 'completed',
                recordingId: session.recordingId,
                message: '录制已停止，AI 上下文已保存。现在请立即用 kvmflow_record_get 读取录制，并用 kvmflow_workflow_generate / kvmflow_flow_patch 生成可复现工作流；完成后调用 kvmflow_smart_checkin({status:"workflow", workflowId:"..."}) 上报。',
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
        if (message === '')
            throw new StoreError('INVALID_INPUT', 'guidance text is required');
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
    /** Pause AI at its next safe point and give the human the controls. */
    async takeover() {
        const session = this.requireActive();
        if (session.status === 'human')
            return this.view();
        const reason = session.blockedReason ?? '用户手动接管目标机';
        try {
            const device = this.store.getDevice(session.deviceId);
            await this.recorder.markStep(device, '人工接管', reason, 'human');
        }
        catch {
            // The takeover still works without a boundary screenshot.
        }
        session.humanEventsBase = this.recorder.current()?.events.length ?? 0;
        session.humanEvents = 0;
        session.status = 'human';
        this.appendLog(session, 'takeover', reason);
        await this.syncActive(session);
        this.notify();
        return this.view();
    }
    /** End a manual takeover and let the agent continue with a fresh view of the screen. */
    async handback(note) {
        const session = this.session;
        if (session === undefined)
            throw new StoreError('NO_SMART_SESSION', 'no smart recording session');
        if (session.status !== 'human')
            throw new StoreError('INVALID_STATE', `smart recording is ${session.status}, not in manual takeover`);
        const events = Math.max(0, (this.recorder.current()?.events.length ?? 0) - (session.humanEventsBase ?? 0));
        const description = trimText(note);
        session.humanEvents = events;
        try {
            const device = this.store.getDevice(session.deviceId);
            await this.recorder.markStep(device, 'AI 继续', description || '人工处理完成，AI 继续执行', 'ai');
        }
        catch {
            // Boundary screenshots are best effort.
        }
        const guidance = `用户已人工接管并执行了 ${events} 个键鼠/输入事件${description === '' ? '' : `，补充说明：${description}`}。请重新截图确认当前画面，不要重复已完成的步骤，然后按目标继续。`;
        session.pendingGuidance.push(guidance);
        this.appendLog(session, 'handback', description === '' ? `人工接管结束（记录 ${events} 个事件）` : `${description}（记录 ${events} 个事件）`);
        session.status = 'running';
        session.blockedReason = undefined;
        await this.syncActive(session);
        this.notify();
        return this.view();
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
        const text = trimText(note) || '用户停止了 AI 智能录制';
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
            ...(session.expected === '' ? {} : { expected: session.expected }),
            status: session.status,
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
        let finished;
        if (active !== undefined && active.id === session.recordingId) {
            this.stoppingSelf = true;
            try {
                finished = await this.recorder.stop();
            }
            catch {
                finished = undefined;
            }
            finally {
                this.stoppingSelf = false;
            }
        }
        else {
            try {
                finished = await this.store.getRecording(session.recordingId);
            }
            catch {
                finished = undefined;
            }
        }
        if (finished !== undefined) {
            finished.mode = 'ai';
            finished.ai = this.aiContext(session);
            try {
                await this.store.saveRecording(finished);
            }
            catch {
                // Best effort; the recording was already saved by Recorder.
            }
        }
        return finished;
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
    async reportWorkflow(session, raw) {
        const workflowId = trimText(raw.workflowId);
        if (workflowId === '')
            throw new StoreError('INVALID_INPUT', 'workflowId is required for status workflow');
        if (!isTerminal(session.status)) {
            throw new StoreError('INVALID_STATE', 'finish the smart recording before reporting its workflow');
        }
        const note = trimText(raw.note) || trimText(raw.summary) || `已生成工作流 ${workflowId}`;
        session.workflowId = workflowId;
        this.appendLog(session, 'workflow', note, workflowId);
        await this.updateRecordingContext(session);
        return { control: 'ok', status: session.status, workflowId, session: this.view() };
    }
}
