/** A panel recording owns one smart session. The model never receives tool names,
 * device identifiers, raw HID, or the ability to change the replay graph. */
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { stillCurrent, TargetUnavailable } from './flow/target.js';
import { sha256 } from './image.js';
import { askVision, verifyWithVision, visionRoute, VisionServiceBlocked } from './model.js';
import { NativePlanner, nativeAvailable } from './native-planner.js';
import { captureFrame, observe, waitLocally } from './observation.js';
import { forAuthoring } from './review.js';
import { StoreError } from './store.js';
import { clean, decisionTool, distinctConfirmation, inputPlan, parsePanelPlan, plannerPolicy } from './panel-plan.js';
import { ACTIVE_DRAFT_PHASES, assertReviewCurrent, cleanSupplementPatch, draftStateSignature, markDraftCancelled, recordingDraftSourceKey, NO_DRAFT, parsePersistedDraft, preflightProgress, prepareItems, } from './draft-progress.js';
import { reviewSelectionMatches } from './draft-rules.js';
import { cloneProgress, executeDraft } from './draft-run.js';
function failureReason(stage) {
    switch (stage) {
        case 'observe':
        case 'wait': return '读取设备画面失败。 / Could not capture the screen.';
        case 'plan': return '模型未返回有效决策。 / No valid decision from the vision model.';
        case 'locate':
        case 'confirm': return '定位或落点复核失败，未发送输入。 / Target check failed before input.';
        case 'verify': return '视觉核验不可用，请核对结果。 / Visual verification unavailable.';
        default: return '请核对当前画面。 / Check the screen.';
    }
}
export class PanelAgent {
    deps;
    call;
    lifetime = new AbortController();
    drafting = new Set();
    drafts = new Map();
    runs = new Map();
    preparing = new Set();
    starting = new Map();
    constructor(deps, call) {
        this.deps = deps;
        this.call = call;
    }
    dispose() {
        this.lifetime.abort();
        for (const run of this.runs.values())
            run.controller.abort();
    }
    draftStatus() { return Object.fromEntries(this.drafts); }
    draftingNow(id) { return this.drafting.has(id) || this.preparing.has(id); }
    invalidateDraft(id) { this.drafts.delete(id); }
    async readPersisted(id) {
        const text = await this.deps.store.readDraftText(id).catch(() => undefined);
        const persisted = parsePersistedDraft(text);
        if (!persisted)
            return undefined;
        const latest = await this.deps.store.getRecording(id);
        if (latest.status !== 'stopped')
            return undefined;
        const sourceRevision = recordingDraftSourceKey(latest);
        if (persisted.sourceRevision === undefined) {
            // Legacy v1 progress has no content version. Adopt it once under the
            // current source, then future narration edits can invalidate it.
            persisted.sourceRevision = sourceRevision;
            await this.deps.store.writeDraftText(id, JSON.stringify(persisted)).catch(() => undefined);
        }
        else if (persisted.sourceRevision !== sourceRevision)
            return undefined;
        return persisted;
    }
    async draftStatusOf(id) {
        const current = this.drafts.get(id);
        if (current !== undefined)
            return cloneProgress(current);
        const persisted = await this.readPersisted(id);
        if (!persisted)
            return NO_DRAFT();
        const latest = await this.deps.store.getRecording(id);
        const expected = { at: persisted.reviewAt, ids: persisted.reviewIds };
        if (latest.status !== 'stopped' || !reviewSelectionMatches(latest, expected, persisted.automatic))
            return NO_DRAFT();
        // A persisted in-flight job has no workers after a Host restart. Do not
        // leave the UI polling forever or reissue a request on the user's behalf.
        if (ACTIVE_DRAFT_PHASES.includes(persisted.progress.phase)) {
            const before = draftStateSignature(persisted);
            markDraftCancelled(persisted.progress, persisted.progress.items ?? []);
            persisted.revision += 1;
            persisted.updatedAt = Date.now();
            if (draftStateSignature(persisted) !== before)
                await this.deps.store.writeDraftText(id, JSON.stringify(persisted)).catch(() => undefined);
        }
        if (this.drafts.has(id))
            return cloneProgress(this.drafts.get(id));
        this.drafts.set(id, persisted.progress);
        return cloneProgress(persisted.progress);
    }
    /** Offline preflight and supplement share this path. It never calls a model
     * and never changes the recording or its review timestamp. */
    async offlineProgress(id, source, patch, mode) {
        const rec = forAuthoring(source);
        if (!rec.review || rec.status !== 'stopped')
            throw new StoreError('REVIEW_REQUIRED', '请先审阅 / Review first');
        const persisted = await this.readPersisted(id);
        const prepared = await prepareItems(this.deps.store, rec, rec.steps, persisted, patch);
        const before = persisted
            ? { ...persisted.progress, items: prepared.items }
            : { phase: 'review', automatic: false, items: prepared.items };
        const checked = preflightProgress(rec, rec.steps, before, false);
        checked.progress.completed = 0;
        checked.progress.mode = mode ?? persisted?.progress.mode;
        checked.progress.reused = 0;
        await assertReviewCurrent(this.deps.store, id, rec, source.updatedAt, false);
        const state = {
            version: 1,
            sourceRevision: recordingDraftSourceKey(source),
            revision: (persisted?.revision ?? 0) + 1,
            reviewAt: rec.review.at,
            reviewIds: [...rec.review.ids],
            automatic: false,
            updatedAt: Date.now(),
            startedAt: persisted?.startedAt ?? Date.now(),
            elapsedMs: persisted?.elapsedMs ?? 0,
            requests: persisted?.requests ?? 0,
            contentKeys: prepared.contentKeys,
            cache: prepared.cache,
            progress: cloneProgress(checked.progress),
        };
        if (!persisted || draftStateSignature(state) !== draftStateSignature(persisted))
            await this.deps.store.writeDraftText(id, JSON.stringify(state));
        this.drafts.set(id, checked.progress);
        return cloneProgress(checked.progress);
    }
    async preflight(id, mode) {
        if (this.draftingNow(id))
            throw new StoreError('BUSY', 'Draft in progress');
        this.preparing.add(id);
        try {
            return await this.offlineProgress(id, await this.deps.store.getRecording(id), undefined, mode);
        }
        finally {
            this.preparing.delete(id);
        }
    }
    async supplement(id, stepId, patch) {
        if (this.draftingNow(id))
            throw new StoreError('BUSY', '正在生成草稿 / Draft in progress');
        const cleaned = cleanSupplementPatch(patch ?? {});
        this.preparing.add(id);
        try {
            return await this.offlineProgress(id, await this.deps.store.getRecording(id), { stepId, fields: cleaned });
        }
        finally {
            this.preparing.delete(id);
        }
    }
    async cancelDraft(id) {
        const run = this.runs.get(id);
        if (!run && this.starting.has(id)) {
            this.starting.get(id).abort();
            const current = this.drafts.get(id);
            if (!current)
                return NO_DRAFT();
            markDraftCancelled(current, current.items ?? []);
            return cloneProgress(current);
        }
        if (run) {
            if (run.progress.phase === 'ready')
                return cloneProgress(run.progress);
            run.cancelled = true;
            run.controller.abort();
            markDraftCancelled(run.progress, run.items);
            await run.persist?.('cancel').catch(() => undefined);
            return cloneProgress(run.progress);
        }
        const persisted = await this.readPersisted(id);
        if (!persisted)
            return NO_DRAFT();
        if (persisted.progress.phase === 'ready')
            return cloneProgress(persisted.progress);
        const before = draftStateSignature(persisted);
        markDraftCancelled(persisted.progress, persisted.progress.items ?? []);
        try {
            const latest = await this.deps.store.getRecording(id);
            if (latest.status === 'stopped' &&
                reviewSelectionMatches(latest, { at: persisted.reviewAt, ids: persisted.reviewIds }, persisted.automatic)) {
                persisted.revision += 1;
                persisted.updatedAt = Date.now();
                if (draftStateSignature(persisted) !== before)
                    await this.deps.store.writeDraftText(id, JSON.stringify(persisted));
            }
        }
        catch { /* a stale review must not be overwritten */ }
        this.drafts.set(id, persisted.progress);
        return cloneProgress(persisted.progress);
    }
    nativeAvailable() { return nativeAvailable(this.deps.ctx); }
    async ready() {
        if (!this.deps.ctx.get('llm')?.stream || !this.deps.ctx.get('attachments')?.saveImage)
            throw new StoreError('MODEL_REQUIRED', '请先配置 DSH 视觉模型 / Configure a DSH vision model first.');
        const settings = await this.deps.store.getSettings();
        try {
            await visionRoute(this.deps.ctx, settings.defaultModel, settings.reasoningEffort, AbortSignal.timeout(8000));
        }
        catch (error) {
            throw new StoreError('MODEL_REQUIRED', error instanceof VisionServiceBlocked ? error.message :
                '无法获取视觉模型信息，请检查模型设置。 / Cannot resolve the vision model. Check Settings.');
        }
    }
    launch(session, maxInputs, native = false, automatic = false) {
        const owner = randomUUID();
        const { smart } = this.deps;
        smart.bind(session.recordingId, owner);
        void this.drive(session, owner, maxInputs, native).then(async () => {
            if (!automatic || this.lifetime.signal.aborted)
                return;
            const finished = smart.view();
            if (finished?.id !== session.id || finished.status !== 'completed')
                return;
            // A draft failure must not turn a successfully recorded task into a failed one.
            await this.draft(session.recordingId, 'smart', true).catch(() => { });
        }).catch(async () => {
            if (!this.lifetime.signal.aborted && smart.view()?.id === session.id)
                await smart.checkin({ status: 'failed', reason: '面板录制中断，已停止操作。 / Panel recording interrupted.' });
        }).catch(() => { });
    }
    async drive(session, owner, maxInputs, native) {
        const { ctx, store, smart, clientFor } = this.deps;
        const { recordingId, goal, expected, routeHint } = session;
        const scope = { recordingId, deviceId: session.deviceId };
        const active = () => {
            const current = smart.view();
            return !this.lifetime.signal.aborted && current?.id === session.id &&
                ['running', 'human', 'blocked'].includes(current.status);
        };
        const history = [];
        const guidance = [];
        let freshGuidance = [];
        let last;
        let useTool = true;
        let planner;
        let pendingText = '';
        let inputs = 0;
        let waits = 0, remaining = 40;
        let feedback = '';
        let retries = 0;
        let awaitingChange = false;
        const receive = (messages = []) => {
            guidance.push(...messages);
            freshGuidance.push(...messages);
        };
        const reset = () => {
            feedback = '';
            retries = 0;
            waits = 0;
            awaitingChange = false;
        };
        const block = async (reason) => {
            if (!active())
                return;
            const result = await smart.checkin({ status: 'blocked', reason });
            receive(result.guidance);
            reset();
        };
        // Re-observe and re-plan once before asking for help. Never replay a tool
        // invocation: only errors before the delivery boundary can use this path.
        const recover = async (reason, hint) => {
            if (!active())
                return;
            if (retries++ >= 1)
                return block(reason);
            feedback = hint;
            smart.phase(session.id, smart.view().controlEpoch, 'recover', feedback);
        };
        try {
            while (active()) {
                const state = smart.view();
                if (state.status !== 'running') {
                    const result = await smart.checkin();
                    receive(result.guidance);
                    reset();
                    continue;
                }
                if (--remaining < 0) {
                    await block('已达到本轮观察上限，请确认是否继续。 / Observation limit reached. Give guidance to continue.');
                    remaining = 40;
                    continue;
                }
                const epoch = state.controlEpoch;
                let delivering = false;
                let onDispatch;
                let stage = 'observe';
                const phase = (value) => {
                    stage = value;
                    if (value === 'send' && !delivering) {
                        if (native && !planner?.canDispatch())
                            throw new StoreError('SMART_STALE', 'Recording proposal canceled.');
                        if (maxInputs && inputs >= maxInputs)
                            throw new StoreError('INPUT_LIMIT', 'Input limit reached');
                        inputs++;
                        delivering = true;
                        onDispatch?.();
                    }
                    smart.phase(session.id, epoch, value, feedback || undefined);
                };
                try {
                    const access = smart.agent(scope, owner, this.lifetime.signal);
                    const { signal, stats } = access;
                    const settings = await store.getSettings();
                    const sleep = (ms) => waitLocally(stats, () => delay(ms, undefined, { signal }));
                    // A capture failure is often a transient transport hiccup. Retry it
                    // a bounded number of times before asking the model to re-plan, and
                    // keep the real error text for the blocked reason instead of hiding
                    // it behind a generic message.
                    const capture = async (s) => {
                        let lastError;
                        for (let attempt = 0; attempt < 3; attempt++) {
                            access.check();
                            try {
                                return await captureFrame(stats, () => clientFor(access.device).snapshot(s));
                            }
                            catch (error) {
                                lastError = error;
                                if (s.aborted || attempt === 2)
                                    break;
                                await delay(250 * 2 ** attempt, undefined, { signal: s }).catch(() => undefined);
                            }
                        }
                        throw lastError;
                    };
                    let frameHash;
                    const invoke = (tool, args, candidate, surface) => this.call(tool, { ...args, ...scope }, {
                        sessionId: owner, signal: AbortSignal.any([signal, AbortSignal.timeout(90000)]), phase, surface,
                        ...(candidate && frameHash ? { prior: { hash: frameHash, candidate } } : {}),
                    });
                    const finish = async (atLimit) => {
                        phase('verify');
                        const verdict = await invoke('verify', { final: true, condition: expected || goal });
                        if (!active() || epoch !== smart.view()?.controlEpoch)
                            return;
                        if (verdict.passed)
                            await smart.checkin({ status: 'done', summary: verdict.reason });
                        else if (atLimit)
                            await smart.stop('达到输入上限，结果未确认。 / Input limit reached. Outcome not verified.');
                        else
                            await recover('最终核验仍未通过，请核对结果。 / Final check still failed.', '原目标尚未通过独立核验，重新检查进度，禁止重发提交。 / Final check failed. Reassess without resubmitting.');
                    };
                    if (maxInputs && inputs >= maxInputs) {
                        await finish(true);
                        continue;
                    }
                    phase(awaitingChange ? 'wait' : 'observe');
                    const sample = await observe({
                        signal, stats, waitFor: awaitingChange && access.lastImage ? 'change_then_stable' : 'stable',
                        reference: access.lastImage, timeoutMs: 3500, snapshot: capture, sleep,
                    });
                    // An unchanged loading screen gets another bounded local wait, not
                    // another model request on the same pixels.
                    if (awaitingChange && sample.timedOut && !sample.changed && waits < 3) {
                        waits++;
                        continue;
                    }
                    awaitingChange = false;
                    frameHash = sample.hash;
                    access.check();
                    if (last && access.lastImage) {
                        if (last.before === sample.hash)
                            last.changed = false;
                        else if (access.lastImage.hash === last.before || sample.changed)
                            last.changed = sample.changed;
                    }
                    receive(access.observed({ data: sample.frame.data, hash: sample.hash }));
                    const newHints = freshGuidance.slice(-6);
                    const context = {
                        goal, expected, routeHint,
                        guidance: newHints,
                        earlierGuidance: guidance.slice(0, guidance.length - freshGuidance.length).slice(-4),
                        history: history.slice(-8),
                        lastDispatched: last?.attempt,
                        frameChangedSinceInput: last?.changed,
                        deliveryUncertain: last?.uncertain || undefined,
                        feedback: feedback || undefined,
                    };
                    phase('plan');
                    if (native && !planner?.canContinue()) {
                        await planner?.close();
                        planner = new NativePlanner(ctx);
                    }
                    const response = native ? await planner.decide({
                        data: sample.frame.data, model: settings.defaultModel, reasoningEffort: settings.reasoningEffort,
                        stats, signal, context,
                    }) : await askVision(ctx, {
                        data: sample.frame.data, model: settings.defaultModel, reasoningEffort: settings.reasoningEffort,
                        observation: stats, signal: AbortSignal.any([signal, AbortSignal.timeout(60000)]),
                        tool: useTool ? decisionTool : undefined,
                        prompt: plannerPolicy(useTool) + '\n' + JSON.stringify(context),
                    });
                    access.check();
                    const plan = parsePanelPlan(response);
                    const kind = clean(plan?.action);
                    if (!plan || !kind) {
                        useTool = false;
                        if (native) {
                            // The native Agent Loop produced no usable proposal. Do not keep
                            // re-asking it in the same session: fall back to the single-frame
                            // planner on the next observation, exactly as for a failed call.
                            await planner?.close().catch(() => { });
                            native = false;
                            if (state.observation)
                                state.observation.plannerFallbacks++;
                        }
                        const excerpt = typeof response === 'string' ? response.replace(/\s+/g, ' ').trim().slice(0, 140) : '';
                        await recover('连续两次未取得有效决策，未发送输入。 / Invalid model output. No input sent.' + (excerpt === '' ? '' : ` (${excerpt})`), '请根据新画面返回一条有效 JSON 决策。 / Return a single valid action object.');
                        continue;
                    }
                    freshGuidance = [];
                    const observed = clean(plan.observed);
                    if (last?.stepId && last.epoch === epoch && !last.uncertain && sample.stable && observed &&
                        !observed.includes('{{') && plan.outcome === 'met' && ['click', 'key', 'text', 'done'].includes(kind)) {
                        await this.deps.recorder.observeStep(recordingId, last.stepId, observed, sample.frame.data, access.check);
                        access.check();
                    }
                    if (kind === 'done') {
                        await finish(false);
                        continue;
                    }
                    if (kind === 'wait' || (kind === 'blocked' ? plan.blocker === 'loading' : last && plan.outcome === 'pending')) {
                        if (++waits > 3)
                            await block('界面仍未就绪，请核对当前状态。 / Screen not ready after waiting.');
                        else
                            awaitingChange = true;
                        continue;
                    }
                    if (kind === 'blocked') {
                        const reason = clean(plan.reason) || '请核对当前画面 / Check current screen';
                        if (plan.blocker === 'missing') {
                            await recover(reason, '目标暂未出现，检查当前菜单或弹窗。 / Recheck current menu or dialog.');
                        }
                        else
                            await block(reason);
                        continue;
                    }
                    const input = inputPlan(plan);
                    if (!input) {
                        if (kind === 'text' && plan.sensitive === true) {
                            await block('这段文本包含密码或敏感信息，请人工接管后输入。 / Sensitive text needs a private takeover.');
                        }
                        else if (kind === 'text' && typeof plan.text === 'string' && plan.text !== '') {
                            // An invalid text proposal (usually non-ASCII app names) is a
                            // planning mistake, not a stuck task: show the proposed text,
                            // ask for an ASCII route, and let the model try once more. Only
                            // an explicit sensitive declaration goes straight to takeover.
                            const proposed = plan.text.length > 80 ? plan.text.slice(0, 80) + '…' : plan.text;
                            const reason = '无法输入这段文本 ' + JSON.stringify(proposed) + '：文字通道仅支持 1–240 个可打印 ASCII 字符。 / Cannot type this text: only 1–240 printable ASCII characters are supported. Use an ASCII identifier or take over.';
                            await recover(reason, '这段文本无法通过文字通道发送（只支持 printable ASCII）。不要重复它：改用 ASCII 应用 ID / 英文关键词，或用键盘快捷键；确需中文或隐私输入请说明并等待人工接管。 / The text channel accepts printable ASCII only. Choose an ASCII identifier, English keyword or keyboard shortcut; if unavailable, explain what the user must type. / Prior proposal: ' + JSON.stringify(proposed));
                        }
                        else if (kind === 'click' || kind === 'key') {
                            await recover('操作目标仍不明确，未发送输入。 / Incomplete action. No input sent.', '请提供确切控件和所属窗口、行或弹窗，或有效按键。 / Include the exact target and context or valid keys.');
                        }
                        else
                            await block('未得到支持的操作，未发送输入。 / Unsupported action. No input sent.');
                        continue;
                    }
                    if (last && input.signature === last.signature &&
                        (last.uncertain || !distinctConfirmation(last.attempt, input.attempt, last.changed === true, plan.outcome))) {
                        await recover('重复操作已拦截，请核实上一步的结果。 / Repeated input withheld.', '上次操作已经发出，未重复执行。菜单已展开时选择所属菜单中的下一项。 / Previous action sent. Choose the next control, not the trigger. Do not resubmit.');
                        continue;
                    }
                    if (input.submit && pendingText) {
                        phase('verify');
                        const verdict = await verifyWithVision(ctx, {
                            data: sample.frame.data, signal: AbortSignal.any([signal, AbortSignal.timeout(45000)]),
                            model: settings.defaultModel, reasoningEffort: settings.reasoningEffort, observation: stats,
                            condition: 'The focused field contains exactly ' + JSON.stringify(pendingText) + '. No translation, unfinished composition or candidate popup.',
                        });
                        access.check();
                        if (!verdict.passed || !/^\s*PASS\b/i.test(verdict.raw)) {
                            // Keep the Enter withheld, but let the model repair an IME-composed
                            // text (switch to English, clear the line, retype) on its own.
                            await recover('输入内容不匹配，未按回车。 / Text mismatch. Enter withheld.', 'Do not press Enter. The visible text does not match the intended ASCII input; the IME may have composed or garbled it. Switch the input method to English, clear the current line (Esc or Ctrl+C, or select all), retype the exact ASCII text, confirm it is visible, then submit again. / 不要按回车。先切到英文输入法并清空当前行，再重新输入并确认画面文字正确后提交。');
                            continue;
                        }
                    }
                    if (input.tool !== 'mouse') {
                        const latest = await stillCurrent({ data: sample.frame.data, hash: sample.hash }, async () => {
                            const { data } = await capture(signal);
                            return { data, hash: sha256(data) };
                        }, signal, sleep);
                        if (!latest.match) {
                            if (++waits > 3)
                                await block('画面持续变化，请核对。 / Screen still changing.');
                            continue;
                        }
                    }
                    const update = await smart.checkin({ note: input.attempt.name });
                    receive(update.guidance);
                    access.check();
                    if (freshGuidance.length)
                        continue;
                    // Retain the attempt even when the device disconnects mid-send or
                    // control changes before the receipt arrives.
                    onDispatch = () => {
                        if (input.tool === 'text')
                            pendingText = String(input.args.text);
                        if (input.submit)
                            pendingText = '';
                        if (last)
                            history.push({ ...last.attempt, observed: observed || undefined });
                        last = { signature: input.signature, attempt: input.attempt, before: sample.hash, uncertain: true, epoch };
                    };
                    if (input.tool === 'mouse')
                        phase('locate');
                    const result = await invoke(input.tool, input.args, input.candidate, input.attempt.surface);
                    last.uncertain = false;
                    if (input.tool === 'mouse')
                        input.attempt.navigation = result.navigation === true;
                    reset();
                    phase('wait');
                    await sleep(650);
                    if (active() && epoch === smart.view()?.controlEpoch) {
                        const marked = await smart.checkin({ step: { name: input.attempt.name, description: input.attempt.expect } });
                        if (epoch === smart.view()?.controlEpoch)
                            last.stepId = this.deps.recorder.current()?.steps.at(-1)?.id;
                        receive(marked.guidance);
                    }
                }
                catch (error) {
                    if (!active())
                        return;
                    if (epoch !== smart.view()?.controlEpoch) {
                        reset();
                        continue;
                    }
                    if (maxInputs && inputs >= maxInputs) {
                        await smart.stop('达到输入上限，操作结果未确认。 / Input limit reached. Check the result.');
                        return;
                    }
                    if (delivering) {
                        await block('输入可能已发出，请核实结果，系统不会重发。 / Input may have been delivered. Check the result.');
                    }
                    else if (error instanceof VisionServiceBlocked) {
                        await block(error.message);
                    }
                    else if (error instanceof TargetUnavailable) {
                        if (error.causeCode === 'ambiguous') {
                            await block('目标有歧义或被遮挡，未点击。请指定窗口、行名或所属菜单。 / Ambiguous or covered target. No click sent.');
                        }
                        else {
                            const reason = error.causeCode === 'motion' ? '定位期间画面变化，未点击。 / Screen moved. No click sent.'
                                : error.causeCode === 'point' ? '落点复核未通过，未点击。 / Point rejected. No click sent.'
                                    : '未找到可用目标，未点击。 / Target missing. No click sent.';
                            await recover(reason, reason + ' Re-plan the same goal from this fresh screen.');
                        }
                    }
                    else {
                        if (stage === 'plan' && native) {
                            await planner?.close().catch(() => { });
                            if (state.observation)
                                state.observation.plannerFallbacks++;
                            native = false;
                            await recover(failureReason(stage), 'Agent Loop 不可用，已切回单帧决策。 / Agent Loop unavailable. Returning to single-frame decisions.');
                            continue;
                        }
                        if (stage === 'plan')
                            useTool = false;
                        const detail = (error instanceof Error ? error.message : String(error ?? '')).replace(/\s+/g, ' ').trim().slice(0, 180);
                        const reason = failureReason(stage) + (detail === '' || !['observe', 'wait'].includes(stage) ? '' : ` (${detail})`);
                        await recover(reason, reason);
                    }
                }
            }
        }
        finally {
            await planner?.close();
        }
    }
    /** Generate only from reviewed events. Incomplete work returns a progress
     * summary instead of saving a graph; only shared compilation may save. */
    async draft(id, mode = 'standard', automatic = false, retryStepId) {
        if (this.draftingNow(id))
            throw new StoreError('BUSY', '正在生成草稿 / Draft in progress');
        this.drafting.add(id);
        const start = new AbortController();
        this.starting.set(id, start);
        try {
            return await executeDraft({
                deps: this.deps,
                call: this.call,
                lifetime: AbortSignal.any([this.lifetime.signal, start.signal]),
                drafts: this.drafts,
                runs: this.runs,
                readPersisted: id => this.readPersisted(id),
            }, id, mode, automatic, retryStepId);
        }
        catch (error) {
            if (!start.signal.aborted)
                throw error;
            const current = this.drafts.get(id);
            if (!current)
                return { summary: cloneProgress(NO_DRAFT()) };
            markDraftCancelled(current, current.items ?? []);
            return { summary: cloneProgress(current) };
        }
        finally {
            this.starting.delete(id);
            this.drafting.delete(id);
            for (const key of this.drafts.keys()) {
                if (this.drafts.size <= 24)
                    break;
                if (!this.drafting.has(key))
                    this.drafts.delete(key);
            }
        }
    }
}
