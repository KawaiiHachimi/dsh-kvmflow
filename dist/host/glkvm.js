import { setTimeout as delay } from 'node:timers/promises';
import { UncertainInput } from './device.js';
import { GlError } from './gl-transport.js';
import { GlVideo } from './gl-video.js';
import { glEdids, glKeys, glSettings, validateSetting } from './video-settings.js';
import { jpegSize } from './image.js';
import { validateEvent } from './linkr.js';
const buttons = ['left', 'right', 'middle'];
const coordinate = (value) => Math.round(value * 65535 - 32768);
const delta = (value) => Math.max(-127, Math.min(127, Math.round(value)));
function supportsMouseModes(hid) {
    const outputs = hid?.mouse?.outputs?.available;
    return Array.isArray(outputs) && outputs.includes('usb') && outputs.includes('usb_rel');
}
/** Convert once, at the hardware boundary. No frame mapping is applied here. */
export function hidPackets(event, held) {
    if (event[0] === 'keyboard')
        return [Buffer.concat([Buffer.from([1, +event[2]]), Buffer.from(event[1], 'ascii')])];
    if (event[0] !== 'mouse_abs' && event[0] !== 'mouse_rel')
        return [];
    const [type, mask, x, y, wheelY, wheelX] = event;
    const packets = [];
    if (type === 'mouse_abs') {
        const move = Buffer.alloc(5);
        move[0] = 3;
        move.writeInt16BE(coordinate(x), 1);
        move.writeInt16BE(coordinate(y), 3);
        packets.push(move);
    }
    else if (x || y)
        packets.push(Buffer.from([4, 0, delta(x), delta(y)]));
    buttons.forEach((name, index) => {
        const bit = 1 << index;
        if ((held ^ mask) & bit)
            packets.push(Buffer.concat([Buffer.from([2, mask & bit ? 1 : 0]), Buffer.from(name)]));
    });
    if (wheelX || wheelY)
        packets.push(Buffer.from([5, 0, delta(-wheelX), delta(-wheelY)]));
    return packets;
}
/** KVMD replies to a binary ping after consuming the preceding messages. This
 * verifies the transport, not the outcome on the computer. */
function barrier(socket) {
    return new Promise((resolve, reject) => {
        const stop = (error) => {
            clearTimeout(timer);
            socket.off('close', fail).off('message', receive);
            if (error)
                reject(error);
            else
                resolve();
        };
        const fail = () => stop(new UncertainInput());
        const receive = (data, binary) => {
            if (binary && data[0] === 255)
                stop();
        };
        const timer = setTimeout(fail, 3000);
        socket.once('close', fail);
        socket.on('message', receive);
        socket.send(Buffer.from([0]), err => { if (err)
            fail(); });
    });
}
/** One KVMD WebSocket per physical device. Opening/closing it resets firmware HID state. */
export class GlKvmClient {
    transport;
    ws;
    connecting;
    idle;
    heart;
    tail = Promise.resolve();
    mask = 0;
    generation = 0;
    hid;
    source;
    disposed = false;
    videos = new Map();
    lastPong = 0;
    status;
    pendingStatus;
    constructor(transport) {
        this.transport = transport;
    }
    async probe() {
        // Do not wake the streamer or disturb an existing HID session just to test connectivity.
        await this.transport.get('auth/check');
        return { reachable: true, authenticated: true, video: this.source?.online === true, driver: 'glkvm' };
    }
    async capabilities() {
        // Share discovery across panels. Live changes come over the KVMD channel
        // that is already required for input and video, without opening one here.
        if (this.ws?.readyState === 1 && this.status && Date.now() < this.status.expires) {
            const value = this.status.value;
            return {
                ...value,
                absolute: this.hid?.mouse?.absolute ?? value.absolute,
                mouseModes: this.hid?.mouse?.outputs ? supportsMouseModes(this.hid) : value.mouseModes,
                keyboard: this.hid?.keyboard?.online ?? value.keyboard,
                mouse: this.hid?.mouse?.online ?? value.mouse,
                source: this.source?.real_resolution ?? value.source,
                fps: this.source?.captured_fps ?? value.fps,
            };
        }
        return this.pendingStatus ??= this.loadStatus().finally(() => { this.pendingStatus = undefined; });
    }
    async loadStatus() {
        const [version, hid, stream, ocr, presets] = await Promise.all([
            this.transport.get('upgrade/version'), this.transport.get('hid'), this.transport.get('streamer'),
            this.transport.get('streamer/ocr').catch(() => undefined),
            this.displayPresets().catch(() => undefined),
        ]);
        if (this.ws)
            this.hid = hid;
        const source = stream?.streamer?.source ?? this.source;
        const value = {
            model: version?.model || 'GLKVM', firmware: version?.version ?? '',
            mouseModes: supportsMouseModes(hid),
            absolute: hid?.mouse?.absolute === true, keyboard: hid?.keyboard?.online === true, mouse: hid?.mouse?.online === true,
            source: source?.real_resolution, fps: source?.captured_fps,
            videoSettings: [...(presets ? [presets.setting] : []), ...glSettings(stream)],
            h264: !!stream?.features?.h264, h265: !!stream?.features?.h265, preview: true,
            ...(ocr?.ocr?.enabled ? { ocr: ocr.ocr.engine || 'OCR' } : {}),
        };
        this.status = { value, expires: Date.now() + 60000 };
        return value;
    }
    async setMouseMode(absolute) {
        const hid = await this.transport.get('hid');
        if (!supportsMouseModes(hid))
            throw new GlError('UNSUPPORTED', 'GLKVM does not offer both USB mouse outputs.');
        if (hid.mouse.absolute === absolute)
            return;
        this.status = this.hid = undefined;
        await this.transport.setMouseOutput(absolute ? 'usb' : 'usb_rel');
        for (let i = 0; i < 4; i++) {
            if (i)
                await delay(250);
            const current = await this.transport.get('hid');
            if (current?.mouse?.absolute === absolute) {
                this.hid = current;
                return;
            }
        }
        throw new GlError('MOUSE_MODE', '未确认鼠标模式切换。 / Mouse mode not confirmed.');
    }
    async displayPresets() {
        const [list, current] = await Promise.all([this.transport.edidList(), this.transport.get('upgrade/get_edid')]);
        return glEdids(list, current?.edid);
    }
    async setVideo(key, value) {
        if (key === 'edid') {
            const profile = (await this.displayPresets())?.profiles.get(value);
            if (!profile)
                throw new GlError('INVALID_INPUT', 'Unknown GLKVM HDMI preset.');
            try {
                await this.transport.applyEdid(profile);
            }
            finally {
                this.status = undefined;
            }
            return;
        }
        const settings = glSettings(await this.transport.get('streamer'));
        const option = validateSetting(settings, key, value);
        if (option === 'edid')
            throw new GlError('UNSUPPORTED', 'Invalid GLKVM video option.');
        try {
            await this.transport.setStream(glKeys[option], value);
        }
        finally {
            this.status = undefined;
        }
    }
    touch() {
        clearTimeout(this.idle);
        this.idle = setTimeout(() => {
            if (!this.videos.size)
                this.ws?.close();
            else
                this.touch();
        }, 30000);
        this.idle.unref();
    }
    async connect() {
        const socket = await this.transport.socket('api/ws?stream=1');
        if (this.disposed) {
            socket.close();
            throw new GlError('CLOSED', 'Device connection closed.');
        }
        this.ws = socket;
        this.mask = 0;
        this.hid = undefined;
        this.source = undefined;
        this.lastPong = Date.now();
        socket.on('message', (data, binary) => {
            if (this.ws !== socket)
                return;
            if (binary) {
                if (Buffer.isBuffer(data) && data[0] === 255)
                    this.lastPong = Date.now();
                return;
            }
            try {
                const msg = JSON.parse(data.toString());
                if (msg.event_type === 'hid')
                    this.hid = msg.event;
                if (msg.event_type === 'streamer' && msg.event?.params)
                    this.status = undefined;
                if (msg.event_type === 'streamer' && msg.event && 'streamer' in msg.event) {
                    this.source = msg.event.streamer?.source;
                    if (!this.source)
                        this.status = undefined;
                }
                if (msg.event_type === 'ocr' && this.status) {
                    this.status.value.ocr = msg.event?.enabled ? msg.event.engine || 'OCR' : undefined;
                }
            }
            catch { /* unrelated server notifications */ }
        });
        socket.once('close', () => {
            if (this.ws !== socket)
                return;
            this.ws = undefined;
            this.status = undefined;
            this.generation++;
            this.source = undefined;
            clearInterval(this.heart);
            for (const video of this.videos.values())
                video.close();
        });
        clearInterval(this.heart);
        this.heart = setInterval(() => {
            if (Date.now() - this.lastPong > 25000)
                socket.terminate();
            else if (socket.readyState === 1)
                socket.send(Buffer.from([0]));
        }, 8000);
        this.heart.unref();
        this.touch();
        return socket;
    }
    channel() {
        if (this.disposed)
            throw new GlError('CLOSED', 'Device connection closed.');
        if (this.ws?.readyState === 1) {
            this.touch();
            return Promise.resolve(this.ws);
        }
        return this.connecting ??= this.connect().finally(() => { this.connecting = undefined; });
    }
    async snapshot(signal, previewWidth) {
        signal?.throwIfAborted();
        await this.channel();
        const path = previewWidth ? 'streamer/snapshot?preview=true&preview_max_width=' + previewWidth + '&preview_quality=75' : 'streamer/snapshot';
        for (let attempt = 0;; attempt++) {
            signal?.throwIfAborted();
            try {
                const data = await this.transport.image(path, signal);
                if (!data.length || data.at(-2) !== 0xff || data.at(-1) !== 0xd9)
                    throw new GlError('BAD_FRAME', 'GLKVM did not return a complete JPEG.');
                jpegSize(data);
                return { data, capturedAt: Date.now(), mediaType: 'image/jpeg' };
            }
            catch (error) {
                if (error?.status !== 503 || attempt >= 4)
                    throw error;
                await delay(200 * (attempt + 1), undefined, { signal });
            }
        }
    }
    async readText(signal) {
        signal?.throwIfAborted();
        await this.channel();
        signal?.throwIfAborted();
        const text = await this.transport.get('streamer/snapshot?ocr=true', signal);
        if (typeof text !== 'string')
            throw new GlError('OCR', 'Device OCR unavailable.');
        return text;
    }
    async openVideo() {
        await this.channel();
        const socket = await this.transport.socket('janus/ws', 'janus-protocol');
        const video = new GlVideo(socket, () => this.videos.delete(video.id));
        this.videos.set(video.id, video);
        try {
            return { id: video.id, offer: await video.offer() };
        }
        catch (e) {
            video.close();
            throw e;
        }
    }
    video(id) {
        const video = this.videos.get(id);
        if (!video)
            throw new GlError('VIDEO', 'GLKVM video session expired.');
        return video;
    }
    answerVideo(id, answer) { return this.video(id).answer(answer); }
    keepVideo(id) { this.video(id).touch(); }
    closeVideo(id) { this.videos.get(id)?.close(); }
    control(events, beforeSend) {
        const generation = this.generation;
        const next = this.tail.then(async () => {
            beforeSend?.();
            if (generation !== this.generation)
                throw new UncertainInput();
            const batch = events.map((event, i) => validateEvent(event, i));
            if (!batch.length || batch.some(e => e[0] === 'keyboard' && !/^[A-Za-z0-9]{1,32}$/.test(e[1]))) {
                throw new GlError('INVALID_EVENT', 'Invalid GLKVM input or keyboard code.');
            }
            const socket = await this.channel();
            const hid = this.hid?.mouse && this.hid?.keyboard ? this.hid : await this.transport.get('hid');
            if (batch.some(e => e[0] === 'text' || (e[0] === 'keyboard' && e[2])) && !hid?.keyboard?.online) {
                throw new GlError('HID_OFFLINE', 'GLKVM keyboard offline.');
            }
            const absolute = batch.some(e => e[0] === 'mouse_abs');
            const relative = batch.some(e => e[0] === 'mouse_rel' && (e[2] || e[3]));
            if ((absolute && hid?.mouse?.absolute !== true) || (relative && hid?.mouse?.absolute !== false)) {
                throw new GlError('MOUSE_MODE', 'GLKVM mouse mode mismatch. Select the matching mode in the device console.');
            }
            if ((absolute || relative) && !hid?.mouse?.online)
                throw new GlError('HID_OFFLINE', 'GLKVM mouse offline.');
            const check = () => {
                beforeSend?.();
                if (this.disposed || generation !== this.generation || this.ws !== socket || socket.readyState !== 1)
                    throw new UncertainInput();
            };
            let sent = false;
            try {
                for (const event of batch) {
                    check();
                    this.touch();
                    if (event[0] === 'delay') {
                        for (let rest = event[1]; rest > 0; rest -= 100) {
                            await delay(Math.min(100, rest));
                            check();
                            this.touch();
                        }
                    }
                    else if (event[0] === 'text') {
                        sent = true;
                        await this.transport.print(event[1], check);
                    }
                    else {
                        for (const packet of hidPackets(event, this.mask)) {
                            check();
                            sent = true;
                            await new Promise((resolve, reject) => socket.send(packet, err => err ? reject(new GlError('SEND', 'GLKVM send failed.')) : resolve()));
                        }
                        if (event[0] !== 'keyboard')
                            this.mask = event[1];
                    }
                }
                if (sent)
                    await barrier(socket);
            }
            catch (error) {
                // A partially delivered batch must never be replayed. KVMD releases held input on disconnect.
                if (sent) {
                    this.generation++;
                    socket.terminate();
                    throw new UncertainInput();
                }
                throw error;
            }
        });
        this.tail = next.catch(() => { });
        return next;
    }
    dispose() {
        this.disposed = true;
        clearTimeout(this.idle);
        clearInterval(this.heart);
        for (const video of this.videos.values())
            video.close();
        this.ws?.close();
        this.transport.dispose();
    }
}
