import { clickEvents, keyChord, keyTap } from './linkr.js';
import { StoreError } from './store.js';
/** Preserve sequence numbers. Never split a held chord or drag at a time gap. */
export function keySteps(recording) {
    const starts = new Map();
    for (const step of recording.steps)
        if (step.endSeq >= step.startSeq)
            starts.set(step.startSeq, step);
    const steps = [];
    const held = new Set();
    let dragging = false;
    let mark;
    let current;
    let previousAt = 0;
    let meaningful = false;
    const flush = () => {
        if (current && meaningful) {
            current.id = 'range-' + current.startSeq + '-' + current.endSeq;
            if (mark?.endSeq === current.endSeq && mark.after)
                current.after = mark.after;
            if (mark?.endSeq === current.endSeq && mark.startSeq === current.startSeq && mark.observed) {
                current.observed = mark.observed;
                current.after = mark.observed.shot;
                current.description = mark.observed.text;
            }
            steps.push(current);
        }
        current = undefined;
        meaningful = false;
    };
    for (const entry of recording.events) {
        const boundary = starts.get(entry.seq);
        const source = entry.source ?? boundary?.source ?? mark?.source ?? 'human';
        const gap = !mark && (current?.after || entry.at - previousAt > 1500);
        if (current && !held.size && !dragging && (boundary || source !== current.source || (mark && entry.seq > mark.endSeq) || gap))
            flush();
        if (!current) {
            mark = boundary;
            current = {
                id: '', createdAt: entry.at, startSeq: entry.seq, endSeq: entry.seq, source,
                name: mark?.name || '', description: mark?.description,
                before: entry.before ?? mark?.before ?? (entry.seq === 1 ? recording.startShot : undefined),
            };
        }
        const event = entry.event;
        if (event[0] === 'keyboard') {
            if (event[2])
                held.add(event[1]);
            else
                held.delete(event[1]);
            meaningful = true;
        }
        else if (event[0] === 'mouse_abs' || event[0] === 'mouse_rel') {
            dragging = event[1] !== 0;
            if (dragging || event[4] || event[5])
                meaningful = true;
        }
        else if (event[0] === 'text')
            meaningful = true;
        current.endSeq = entry.seq;
        current.after = entry.after;
        previousAt = entry.at;
    }
    flush();
    return steps;
}
export function review(recording, ids) {
    if (recording.status !== 'stopped' || !Array.isArray(ids) || !ids.length)
        throw new StoreError('INVALID_REVIEW', 'Select at least one step from a stopped recording.');
    const chosen = new Set(ids);
    const selected = keySteps(recording).filter(step => chosen.has(step.id));
    if (selected.length !== ids.length)
        throw new StoreError('INVALID_REVIEW', 'Recording changed. Review the steps again.');
    return { ...recording, review: { ids: selected.map(step => step.id), at: Date.now() } };
}
/** Apply the operator's opt-in to this completed demonstration only. This
 * projection is private to one draft and never grants general record access. */
export function reviewConfirmedSteps(recording) {
    const steps = keySteps(recording);
    const ai = recording.ai;
    const safe = recording.status === 'stopped' && recording.mode === 'ai' && !recording.error &&
        !recording.review && !ai?.workflowId && ai?.status === 'completed' && !!ai.verification?.shot &&
        ai.verification.condition === (ai.expected || ai.goal) &&
        !ai.log.some(e => ['guidance', 'takeover', 'handback', 'blocked', 'failed', 'stopped'].includes(e.kind)) &&
        ai.log.filter(e => e.kind === 'note').length === steps.length &&
        steps.length > 0 && steps.length === recording.steps.length &&
        steps.at(-1)?.endSeq === recording.events.length &&
        steps.every((s, i) => s.source === 'ai' && s.startSeq === (steps[i - 1]?.endSeq ?? 0) + 1 &&
            !!s.observed?.text && !!s.observed.shot && !!s.before) &&
        recording.events.every(e => e.source === 'ai') &&
        summarizeSteps(recording, steps).every(s => s.proposal || (s.activity.inputs && !s.activity.clicks && !s.activity.keys && !s.activity.scrolls));
    if (!safe)
        throw new StoreError('REVIEW_REQUIRED', '请先核对录制中的接管、试错或未确认步骤。 / Review handoffs, detours or unconfirmed steps first.');
    return review(recording, steps.map(s => s.id));
}
/** Only the authoring projection is filtered. The operator retains the original evidence. */
export function forAuthoring(recording) {
    if (!recording.review) {
        if (recording.reviewRequired)
            throw new StoreError('REVIEW_REQUIRED', 'Review the recording in the Recordings tab before generating a workflow.');
        return recording;
    }
    const chosen = new Set(recording.review.ids);
    const steps = keySteps(recording).filter(step => chosen.has(step.id));
    if (!steps.length || steps.length !== chosen.size)
        throw new StoreError('INVALID_REVIEW', 'Review the recording again.');
    let index = 0;
    const events = recording.events.filter(event => {
        while (index < steps.length && event.seq > steps[index].endSeq)
            index++;
        return index < steps.length && event.seq >= steps[index].startSeq;
    });
    const ai = recording.ai && { ...recording.ai, log: recording.ai.log.filter(entry => entry.kind !== 'step') };
    return { ...recording, steps, events, ai };
}
/** Compress only gestures the recorder can identify unambiguously. All offsets refer to original events. */
export function summarizeSteps(recording, steps = recording.steps) {
    const index = new Map(recording.events.map((event, i) => [event.seq, i]));
    return steps.map(step => {
        const start = index.get(step.startSeq);
        const size = step.endSeq - step.startSeq + 1;
        const rows = start === undefined || size <= 0 ? [] : recording.events.slice(start, start + size);
        const events = rows.map(row => row.event);
        const actions = [];
        const matches = (at, pattern) => pattern.every((e, i) => JSON.stringify(e) === JSON.stringify(events[at + i]));
        let complete = !!rows.length && rows.length === size && rows.every((r, i) => r.seq === step.startSeq + i);
        let clicks = 0, scrolls = 0, inputs = 0, keys = 0;
        let held = false;
        for (const [type, state, , , wheelY, wheelX] of events) {
            if (type === 'keyboard')
                keys++;
            if (type === 'text')
                inputs++;
            if (type === 'mouse_abs' || type === 'mouse_rel') {
                if (state && !held)
                    clicks++;
                held = !!state;
                if (wheelY || wheelX)
                    scrolls++;
            }
        }
        // A single chord is meaningful, while arbitrary typed key streams should stay out of the summary.
        if (complete && keys && events.every(e => e[0] === 'delay' || e[0] === 'keyboard')) {
            const codes = events.flatMap(e => e[0] === 'keyboard' && e[2] ? [e[1]] : []);
            const duration = events.find(e => e[0] === 'delay')?.[1];
            if (typeof duration === 'number' && codes.length && codes.length <= 6 && events.length === codes.length * 2 + 1 &&
                (codes.length > 1 || !/^(Key|Digit|Numpad)/.test(codes[0])) && matches(0, keyChord(codes, duration))) {
                actions.push(codes.length === 1 ? { type: 'key', key: codes[0], holdMs: duration } : { type: 'shortcut', keys: codes, holdMs: duration });
            }
        }
        for (let i = actions.length ? rows.length : 0; complete && i < rows.length;) {
            const event = events[i];
            const intent = rows[i].clickTarget;
            const press = events[i + 2];
            if (!intent || event[0] !== 'mouse_abs' || press?.[0] !== 'mouse_abs' || ![1, 2, 4].includes(press[1])) {
                complete = false;
                break;
            }
            const mask = press[1];
            const pattern = (count) => clickEvents(event[2], event[3], mask, count);
            const count = matches(i, pattern(2)) ? 2 : 1;
            if (!matches(i, pattern(count))) {
                complete = false;
                break;
            }
            i += pattern(count).length;
            let selectAll;
            if (mask === 1 && count === 1 && intent.navigation) {
                for (const modifier of ['ControlLeft', 'MetaLeft']) {
                    const chord = keyChord([modifier, 'KeyA']);
                    if (matches(i, chord)) {
                        selectAll = modifier === 'MetaLeft' ? 'meta' : 'ctrl';
                        i += chord.length;
                        break;
                    }
                }
                if (events[i]?.[0] === 'text') {
                    // This projection contains a placeholder only. Raw evidence stays separately addressable.
                    const input = 'value' + rows[i].seq;
                    while (events[i]?.[0] === 'text')
                        i++;
                    const submit = events[i]?.[0] === 'delay' && matches(i + 1, keyTap('Enter'));
                    if (submit)
                        i += 1 + keyTap('Enter').length;
                    actions.push({ type: 'text', target: intent.target, context: intent.context, text: '{{inputs.' + input + '}}', selectAll, submit });
                    if (submit && i !== rows.length)
                        complete = false;
                    continue;
                }
                if (selectAll) {
                    complete = false;
                    break;
                }
            }
            if (i < rows.length && (!intent.navigation || count !== 1 || mask !== 1))
                complete = false;
            actions.push({ type: 'click', ...intent, button: mask === 1 ? 'left' : mask === 2 ? 'right' : 'middle', count });
        }
        const proposal = complete && actions.length && actions.length <= 12
            ? actions.length === 1 ? actions[0] : { type: 'task', actions } : undefined;
        return { ...step, activity: { clicks, scrolls, inputs, keys }, ...(proposal ? { proposal } : {}) };
    });
}
