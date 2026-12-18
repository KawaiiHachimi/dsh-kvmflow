import { stillCurrent, TargetUnavailable } from './target.js';
/** Whether a text action names a field that can be located and checked. */
export function assertTextField(config, message) {
    if (typeof config.target !== 'string' || !config.target.trim()) {
        throw new TargetUnavailable(message);
    }
}
/** The locator must positively identify this field and report keyboard focus
 * inside the active display. Missing bounds or a negative result is not focus. */
export function fieldFocused(location, bounds) {
    return location.found === true && location.focused === true &&
        Number.isFinite(location.x) && Number.isFinite(location.y) &&
        location.x > bounds.left && location.x < bounds.right &&
        location.y > bounds.top && location.y < bounds.bottom;
}
export async function confirmTypingFocus(options) {
    let reason = 'Keyboard focus is unconfirmed.';
    for (let attempt = 0; attempt < 2; attempt++) {
        const frame = await options.observedFrame();
        options.takeVision();
        const field = await options.locate({ ...options.intent, data: frame.data, focus: true });
        options.signal.throwIfAborted();
        if (field.ambiguous || field.composing) {
            if (field.composing)
                reason = 'An input method is composing text.';
            break;
        }
        const focused = fieldFocused(field, options.bounds);
        const current = await stillCurrent(frame, () => options.freshFrame(), options.signal, options.sleep);
        if (focused && current.match)
            return;
        reason = focused ? 'Screen changed during focus verification.' : 'Keyboard focus is unconfirmed.';
        if (!attempt) {
            await options.sleep(350);
            if (!focused && current.match && (await options.freshFrame()).hash === frame.hash)
                break;
        }
    }
    throw new TargetUnavailable(reason + ' No text was sent.');
}
