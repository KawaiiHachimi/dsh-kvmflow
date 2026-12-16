import { randomUUID } from 'node:crypto';
import { validateEvent } from './linkr.js';
import { linkrPacket } from './linkr-wire.js';
import { StoreError } from './store.js';
/** Standalone live operator only. No authority to act during an owned session.
 * Retain control from press to release, including the final browser send. */
export class LiveInput {
    controls;
    clientFor;
    channels = new Map();
    constructor(controls, clientFor) {
        this.controls = controls;
        this.clientFor = clientFor;
    }
    open(device) {
        const id = randomUUID();
        const channel = { device, keys: new Set(), buttons: 0, cleanup: [] };
        this.channels.set(id, channel);
        this.arm(id, channel, 600_000);
        return id;
    }
    arm(id, channel, delay) {
        clearTimeout(channel.timer);
        channel.timer = setTimeout(() => { void this.close(id); }, delay);
        channel.timer.unref?.();
    }
    get(id, deviceId) {
        const channel = this.channels.get(id);
        if (!channel || channel.device.id !== deviceId)
            throw new StoreError('STALE_CHANNEL', '视频通道已失效，请重新连接。 / Reconnect the video channel.');
        return channel;
    }
    keep(id, deviceId) {
        const channel = this.get(id, deviceId);
        // A preview heartbeat never extends a held-button or pending-send deadline.
        if (!channel.release)
            this.arm(id, channel, 600_000);
    }
    begin(id, deviceId, events) {
        const channel = this.get(id, deviceId);
        if (channel.releasing || channel.ticket || !events.length || events.length > 32)
            throw new StoreError('INVALID_INPUT', 'Invalid or overlapping live input');
        const keys = new Set(channel.keys), potentiallyHeld = new Set(keys);
        let buttons = channel.buttons, mouseHeld = !!buttons, wait = 0;
        const packets = events.map((raw, i) => {
            const event = validateEvent(raw, i);
            if (event[0] === 'delay' && (wait += event[1]) <= 250)
                return { delay: event[1] };
            if (event[0] === 'keyboard' && /^[A-Za-z0-9]{1,32}$/.test(event[1])) {
                if (event[2]) {
                    keys.add(event[1]);
                    potentiallyHeld.add(event[1]);
                }
                else
                    keys.delete(event[1]);
            }
            else if ((event[0] === 'mouse_abs' || event[0] === 'mouse_rel') && Number.isInteger(event[4]) && Number.isInteger(event[5])) {
                mouseHeld ||= !!event[1];
            }
            else
                throw new StoreError('INVALID_INPUT', 'Unsupported live event');
            const data = linkrPacket(event, buttons);
            if (event[0] === 'mouse_abs' || event[0] === 'mouse_rel')
                buttons = event[1];
            return { data };
        });
        channel.release ??= this.controls.acquire(deviceId, 'native');
        channel.keys = keys;
        channel.buttons = buttons;
        channel.cleanup = releases(potentiallyHeld, mouseHeld);
        channel.ticket = randomUUID();
        this.arm(id, channel, 2500);
        return { ticket: channel.ticket, packets };
    }
    ack(id, deviceId, ticket) {
        const channel = this.get(id, deviceId);
        if (!ticket || channel.ticket !== ticket)
            throw new StoreError('STALE_CHANNEL', 'Expired input ticket');
        channel.ticket = undefined;
        channel.cleanup = releases(channel.keys, !!channel.buttons);
        if (!channel.cleanup.length) {
            channel.release?.();
            channel.release = undefined;
        }
        this.arm(id, channel, channel.release ? 30000 : 600_000);
    }
    /** Relinquish held HID when the preview is hidden. Keep its negotiated
     * channel, but expire any grant that the panel did not finish sending. */
    async release(id, deviceId) {
        const channel = this.get(id, deviceId);
        await this.neutralize(channel);
        if (this.channels.get(id) === channel)
            this.arm(id, channel, 600_000);
    }
    async neutralize(channel) {
        if (channel.releasing)
            return channel.releasing;
        if (!channel.release)
            return;
        clearTimeout(channel.timer);
        channel.ticket = undefined;
        const cleanup = channel.cleanup;
        channel.cleanup = [];
        channel.keys.clear();
        channel.buttons = 0;
        // Never replay the original batch. Only neutral releases are allowed.
        channel.releasing = Promise.resolve().then(async () => {
            if (cleanup.length)
                await this.clientFor(channel.device).control(cleanup);
        }).finally(() => {
            channel.release?.();
            channel.release = undefined;
            channel.releasing = undefined;
        });
        return channel.releasing;
    }
    async close(id, deviceId) {
        const channel = this.channels.get(id);
        if (!channel || (deviceId && channel.device.id !== deviceId))
            return;
        this.channels.delete(id);
        clearTimeout(channel.timer);
        await this.neutralize(channel).catch(() => { });
    }
    forget(deviceId) {
        for (const [id, c] of this.channels)
            if (!deviceId || c.device.id === deviceId)
                void this.close(id);
    }
}
function releases(keys, mouse) {
    const events = [...keys].reverse().map(code => ['keyboard', code, false]);
    if (mouse)
        events.push(['mouse_rel', 0, 0, 0, 0, 0]);
    return events;
}
