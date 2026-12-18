/** Resolve a click from the current screen. No HID is sent by this module. */
import { visuallySimilar } from '../similarity.js';
import { isEllipsisTarget } from '../point-geometry.js';
/** Sample again after inference. A confirmed click can tolerate isolated
 * indicator changes outside the inspected row; nothing inside the row may differ. */
export async function stillCurrent(reference, capture, signal, sleep, navigationRow) {
    let frame = await capture();
    signal?.throwIfAborted();
    if (await visuallySimilar(reference, frame, signal, navigationRow))
        return { match: true, frame };
    if (sleep) {
        for (const delay of [220, 300]) {
            signal?.throwIfAborted();
            await sleep(delay);
            frame = await capture();
            signal?.throwIfAborted();
            if (await visuallySimilar(reference, frame, signal, navigationRow))
                return { match: true, frame };
        }
    }
    return { match: false, frame };
}
export class TargetUnavailable extends Error {
    evidence;
    causeCode;
    constructor(message, evidence, causeCode = 'other') {
        super(message);
        this.evidence = evidence;
        this.causeCode = causeCode;
    }
}
/** Recognize the existing locate → click binding without interpreting arbitrary templates as locators. */
export function locatorId(config) {
    const x = /^\{\{\s*nodes\.([A-Za-z][A-Za-z0-9_-]*)\.output\.x\s*\}\}$/.exec(String(config.x));
    const y = /^\{\{\s*nodes\.([A-Za-z][A-Za-z0-9_-]*)\.output\.y\s*\}\}$/.exec(String(config.y));
    return x && y && x[1] === y[1] ? x[1] : undefined;
}
export function hasPointerPress(events) {
    return Array.isArray(events) && events.some(e => Array.isArray(e) && (e[0] === 'mouse_abs' || e[0] === 'mouse_rel') && e[1] > 0);
}
export async function groundClick(options) {
    const { intent, vision, guard, signal, mapping } = options;
    const icon = isEllipsisTarget(intent.target ?? '');
    if (!intent.target?.trim())
        throw new TargetUnavailable('Click target is empty.');
    const bounds = mapping ?? { left: 0, top: 0, right: 1, bottom: 1 };
    let correction = '';
    let causeCode = 'other';
    let retryFrame;
    let nearby;
    for (let attempt = 1; attempt <= 2; attempt++) {
        if (attempt > 1)
            options.onRetry?.(correction);
        guard();
        const frame = (attempt === 1 ? options.initial : retryFrame) ?? await options.capture();
        retryFrame = undefined;
        guard();
        if (attempt > 1 && options.recheck && !await options.recheck(frame)) {
            throw new TargetUnavailable('Precondition no longer holds on the current screen.');
        }
        guard();
        // A prior locate can save one call only on a byte-identical fresh frame.
        // It still has to pass an independent point check on this visit.
        const candidate = attempt === 1 && options.prior?.hash === frame.hash
            ? options.prior.candidate
            : nearby && await visuallySimilar(nearby.frame, frame, signal)
                ? nearby.candidate
                : await vision.locate({ ...intent, data: frame.data, ...(options.navigation ? { navigation: true } : {}), ...(options.focus ? { focus: true } : {}), ...(correction ? { correction } : {}) });
        guard();
        if (candidate.ambiguous)
            throw new TargetUnavailable('Ambiguous or obstructed target: ' + candidate.reason, undefined, 'ambiguous');
        if (!candidate.found) {
            causeCode = 'missing';
            correction = 'Target not found. Recheck the requested window and row. ' + candidate.reason;
            continue;
        }
        if (options.requireNavigation && candidate.navigation !== true) {
            throw new TargetUnavailable('This action is not clearly reversible navigation. Review the step.');
        }
        const { x, y } = candidate;
        if (!Number.isFinite(x) || !Number.isFinite(y) || x <= bounds.left || x >= bounds.right || y <= bounds.top || y >= bounds.bottom) {
            causeCode = 'point';
            correction = 'Candidate was outside the active display. Locate the centre of the requested control.';
            continue;
        }
        // A confirmed point is valid on the current frame as long as nothing in
        // the inspected full-width band changed. Tiny indicators elsewhere (a
        // blinking caret, a corner icon) must not force a full re-localization,
        // whether or not this control is a reversible navigation one. The fast
        // path that skips independent point inspection stays navigation-only.
        const observed = await stillCurrent(frame, options.capture, signal, options.sleep, y);
        const current = observed.frame;
        guard();
        if (!observed.match) {
            retryFrame = current;
            causeCode = 'motion';
            correction = 'The screen moved during localization. Locate again on the new frame.';
            continue;
        }
        guard();
        // Never use the short path after a correction, on mere JPEG similarity,
        // for a focus field, or when the model cannot rule out an ambiguous or
        // committing control. A focus click is the start of text input, not a
        // reversible navigation control, so it always receives point inspection.
        if (!icon && !options.focus && !options.confirmIntent && options.navigation && candidate.navigation === true && candidate.simple === true && attempt === 1 && current.hash === frame.hash) {
            return { point: { x, y }, frame: current, attempts: attempt, navigation: true };
        }
        const verdict = await vision.confirmPoint({ ...(options.confirmIntent ?? intent), x, y, data: current.data, ...(nearby ? { refine: false } : {}) });
        guard();
        if (!verdict.confirmed) {
            // A local correction consumes the second attempt. It cannot authorize
            // a click, reuse the fast path, or survive a changed screen.
            if (attempt === 1 && verdict.suggestion) {
                const { x: sx, y: sy } = verdict.suggestion;
                if (sx > bounds.left && sx < bounds.right && sy > bounds.top && sy < bounds.bottom) {
                    nearby = { frame: current, candidate: { ...candidate, x: sx, y: sy, simple: false } };
                }
            }
            causeCode = 'point';
            correction = `The marked point (${x}, ${y}) failed inspection. Check for a neighbouring row or control. ${verdict.reason}`;
            continue;
        }
        // A model response can take seconds. A new observation can invalidate a
        // candidate, but pixel similarity alone never grants permission to click.
        const point = verdict.inspected ?? { x, y };
        if (!(point.x > bounds.left && point.x < bounds.right && point.y > bounds.top && point.y < bounds.bottom)) {
            throw new TargetUnavailable('Marked point lies outside the active display.');
        }
        const finalCheck = await stillCurrent(current, options.capture, signal, options.sleep, point.y);
        const latest = finalCheck.frame;
        guard();
        if (!finalCheck.match) {
            retryFrame = latest;
            causeCode = 'motion';
            correction = 'The screen moved during point verification. Discard the old point.';
            continue;
        }
        guard();
        return { point, frame: latest, attempts: attempt, navigation: candidate.navigation };
    }
    guard();
    throw new TargetUnavailable('Could not confirm the requested control. ' + correction, undefined, causeCode);
}
