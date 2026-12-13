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
