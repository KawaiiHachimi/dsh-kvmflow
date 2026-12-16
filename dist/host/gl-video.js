import { randomUUID } from 'node:crypto';
import { GlError } from './gl-transport.js';
/** GLKVM's Janus ustreamer sends the offer. The panel only sees SDP and a local lease ID. */
export class GlVideo {
    socket;
    onClose;
    id = randomUUID();
    session;
    handle;
    keepalive;
    expiry;
    closed = false;
    pending;
    constructor(socket, onClose) {
        this.socket = socket;
        this.onClose = onClose;
        socket.on('message', data => {
            let m;
            try {
                m = JSON.parse(data.toString());
            }
            catch {
                return;
            }
            if (['error', 'hangup', 'detached', 'timeout'].includes(m.janus) || m.plugindata?.data?.error_code)
                this.close();
            else if (this.pending?.accept(m))
                this.pending.resolve(m);
        });
        socket.on('close', () => this.close());
        socket.on('error', () => this.close());
        this.touch();
    }
    send(janus, fields = {}) {
        this.socket.send(JSON.stringify({ janus, transaction: randomUUID(), session_id: this.session, handle_id: this.handle, ...fields }));
    }
    exchange(janus, fields, accept) {
        if (this.pending || this.closed)
            throw new GlError('VIDEO', 'Video session unavailable.');
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => this.close(), 8000);
            const finish = () => { clearTimeout(timer); this.pending = undefined; };
            this.pending = {
                accept, resolve: m => { finish(); resolve(m); },
                reject: err => { finish(); reject(err); },
            };
            this.send(janus, fields);
        });
    }
    async offer() {
        const created = (m) => m.janus === 'success' && Number.isSafeInteger(m.data?.id);
        this.session = (await this.exchange('create', {}, created)).data.id;
        this.handle = (await this.exchange('attach', { plugin: 'janus.plugin.ustreamer' }, created)).data.id;
        const reply = await this.exchange('message', {
            body: { request: 'watch', params: { orientation: 0, audio: false, mic: false, camera: false, video: true } },
        }, m => m.jsep?.type === 'offer' && typeof m.jsep.sdp === 'string');
        return reply.jsep.sdp;
    }
    async answer(sdp) {
        if (this.keepalive)
            throw new GlError('VIDEO', 'GLKVM video already started.');
        await this.exchange('message', { body: { request: 'start' }, jsep: { type: 'answer', sdp, trickle: false } }, m => m.plugindata?.data?.result?.status === 'started' || m.janus === 'webrtcup');
        this.keepalive = setInterval(() => this.send('keepalive', { handle_id: undefined }), 15000);
        this.keepalive.unref();
        this.touch();
    }
    touch() {
        clearTimeout(this.expiry);
        this.expiry = setTimeout(() => this.close(), 35000);
        this.expiry.unref();
    }
    close() {
        if (this.closed)
            return;
        this.closed = true;
        this.pending?.reject(new GlError('VIDEO', 'GLKVM video unavailable. Using snapshots.'));
        clearInterval(this.keepalive);
        clearTimeout(this.expiry);
        if (this.socket.readyState === 1) {
            if (this.session)
                this.send('destroy', { handle_id: undefined });
            this.socket.close();
        }
        this.onClose();
    }
}
