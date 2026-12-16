import { setTimeout as delay } from 'node:timers/promises';
import { UncertainInput } from './device.js';
import { NanoError } from './nano-transport.js';
import { emptyHid, nanoReports, neutralPointer } from './nano-hid.js';
import { NanoVideo } from './nano-video.js';
import { nanoSettings, validateSetting } from './video-settings.js';
import { NanoRtc } from './nano-rtc.js';
async function send(socket, packet) {
    await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new UncertainInput()), 3000);
        socket.send(packet, err => { clearTimeout(timer); err ? reject(err) : resolve(); });
    });
}
// The websocket pong confirms delivery to the transport, not task success.
function barrier(socket) {
    return new Promise((resolve, reject) => {
        const finish = (err) => {
            clearTimeout(timer);
            socket.off('pong', pong);
            socket.off('close', closed);
            err ? reject(err) : resolve();
        };
        const pong = () => finish();
        const closed = () => finish(new UncertainInput());
        const timer = setTimeout(closed, 3000);
        socket.once('pong', pong);
        socket.once('close', closed);
        try {
            socket.ping();
        }
        catch {
            closed();
        }
    });
}
export class NanoKvmClient {
    transport;
    video;
    rtc;
    info;
    socket;
    heart;
    tail = Promise.resolve();
    held = emptyHid();
    generation = 0;
    keyDown = false;
    mouseRelease;
    disposed = false;
    constructor(transport) {
        this.transport = transport;
        this.rtc = new NanoRtc(transport);
        this.video = new NanoVideo(async (signal) => {
            await this.identify();
            signal.throwIfAborted();
            await this.rtc.close();
            return this.transport.stream(signal);
        });
    }
    identify() {
        if (this.disposed)
            throw new NanoError('CLOSED', 'NanoKVM connection closed.');
        return this.info ??= Promise.all([this.transport.get('vm/hardware'), this.transport.get('vm/info')])
            .then(([board, info]) => {
            if (board?.version !== 'Pro')
                throw new NanoError('UNSUPPORTED', 'Expected a Sipeed NanoKVM Pro.');
            return { model: 'NanoKVM Pro', firmware: String(info?.application ?? ''), imageVersion: String(info?.image ?? '') };
        }).catch(error => { this.info = undefined; throw error; });
    }
    async probe() {
        await this.identify();
        const capture = await this.transport.get('vm/hdmi/capture');
        return { driver: 'nanokvm', reachable: true, authenticated: true, video: capture?.enabled === true };
    }
    async capabilities() {
        const info = await this.identify();
        const [capture, hid, display] = await Promise.all([
            this.transport.get('vm/hdmi/capture').catch(() => undefined),
            this.transport.get('hid/mode').catch(() => undefined),
            this.transport.get('vm/edid').catch(() => undefined),
        ]);
        return { ...info, absolute: true, keyboard: true, mouse: true, preview: false, h264: true, h265: true,
            captureEnabled: capture?.enabled, hidMode: typeof hid?.mode === 'string' ? hid.mode : undefined,
            source: this.video.resolution, fps: this.video.fps, videoSettings: nanoSettings(display?.edid) };
    }
    async setVideo(key, value) {
        await this.identify();
        const display = key === 'edid' ? await this.transport.get('vm/edid') : undefined;
        const setting = validateSetting(nanoSettings(display?.edid), key, value);
        if (setting === 'edid')
            return this.transport.configure('vm/edid', { edid: value });
        if (setting === 'fps')
            return this.transport.configure('stream/fps', { fps: Number(value) });
        if (setting === 'quality')
            return this.transport.configure('stream/quality', { quality: Number(value) });
        if (setting === 'bitrate') {
            await this.transport.configure('stream/rate-control', { mode: value === '0' ? 'vbr' : 'cbr' });
            try {
                await this.transport.configure('stream/quality', { quality: Number(value) || 8000 });
            }
            catch {
                throw new NanoError('PARTIAL', '码率模式已切换，码率数值未确认。 / Rate mode changed. Bitrate unconfirmed.');
            }
        }
    }
    snapshot(signal) { return this.video.snapshot(signal); }
    subscribeJpeg(frame, error) { return this.video.subscribe(frame, error); }
    async offerVideo(offer) {
        await this.identify();
        this.video.releaseIdle();
        return this.rtc.offer(offer);
    }
    keepVideo(id) { this.rtc.keep(id); }
    closeVideo(id) { void this.rtc.close(id); }
    async channel() {
        await this.identify();
        if (this.socket?.readyState === 1)
            return this.socket;
        const socket = await this.transport.socket();
        if (this.disposed) {
            socket.terminate();
            throw new NanoError('CLOSED', 'NanoKVM connection closed.');
        }
        this.socket = socket;
        socket.once('close', () => {
            if (this.socket !== socket)
                return;
            clearInterval(this.heart);
            this.socket = undefined;
            this.held = emptyHid();
            this.generation++;
        });
        this.heart = setInterval(() => {
            if (socket.readyState === 1)
                socket.send(Buffer.from([0]), err => { if (err)
                    socket.terminate(); });
        }, 10000);
        this.heart.unref();
        if (this.keyDown || this.mouseRelease) {
            this.release(socket);
            this.generation++;
            throw new UncertainInput('NanoKVM reconnected after an interrupted input. Verify the screen first.');
        }
        return socket;
    }
    release(socket) {
        // Track every individual dispatch, even a partially completed click.
        // Do not send a neutral absolute report to a guessed pointer position.
        if (socket.readyState !== 1)
            return;
        try {
            if (this.keyDown)
                socket.send(Buffer.from([1, 0, 0, 0, 0, 0, 0, 0, 0]));
            if (this.mouseRelease)
                socket.send(this.mouseRelease);
            this.keyDown = false;
            this.mouseRelease = undefined;
        }
        catch { /* the transport may already be gone */ }
    }
    control(events, beforeSend) {
        const generation = this.generation;
        const job = this.tail.then(async () => {
            const check = () => {
                beforeSend?.();
                if (this.disposed || generation !== this.generation)
                    throw new UncertainInput();
            };
            check();
            const { packets, next } = nanoReports(events, this.held);
            if (!packets.length)
                return;
            const socket = await this.channel();
            let sent = false;
            try {
                for (const packet of packets) {
                    check();
                    if (typeof packet === 'number') {
                        for (let rest = packet; rest > 0; rest -= 100) {
                            await delay(Math.min(100, rest));
                            check();
                        }
                        continue;
                    }
                    if (this.socket !== socket || socket.readyState !== 1)
                        throw new UncertainInput();
                    sent = true;
                    if (packet[0] === 1 && packet.subarray(1).some(Boolean))
                        this.keyDown = true;
                    if (packet[0] === 2 && packet[1])
                        this.mouseRelease = neutralPointer(packet);
                    await send(socket, packet);
                    if (packet[0] === 1 && !packet.subarray(1).some(Boolean))
                        this.keyDown = false;
                    if (packet[0] === 2 && !packet[1])
                        this.mouseRelease = undefined;
                }
                if (sent)
                    await barrier(socket);
                check();
                this.held = next;
            }
            catch (error) {
                if (!sent)
                    throw error;
                this.generation++;
                // A partial key sequence is uncertain. Only release held input, never
                // replay it or automatically re-open a connection to send it again.
                this.release(socket);
                socket.close();
                this.held = emptyHid();
                throw new UncertainInput();
            }
        });
        this.tail = job.catch(() => { });
        return job;
    }
    dispose() {
        this.disposed = true;
        this.generation++;
        clearInterval(this.heart);
        if (this.socket?.readyState === 1) {
            this.release(this.socket);
            this.socket.close();
        }
        this.video.dispose();
        void this.rtc.close();
        this.transport.dispose();
    }
}
