import { randomUUID } from 'node:crypto';
import { NanoError } from './nano-transport.js';
const unavailable = () => new NanoError('VIDEO', 'NanoKVM H.264 session unavailable.');
/** The firmware uses a dedicated signaling socket for the life of the peer.
 * KVMFlow gathers local ICE before the RPC and returns the LAN candidates
 * together with the answer. No device cookies or HID travel over this peer. */
export class NanoRtc {
    transport;
    peer;
    constructor(transport) {
        this.transport = transport;
    }
    async offer(offer) {
        if (offer.length > 65536 || !/^m=video /m.test(offer) || !/^a=recvonly\r?$/m.test(offer) ||
            (offer.match(/^m=/gm) ?? []).length !== 1)
            throw new NanoError('INVALID_INPUT', 'Invalid video offer.');
        if (this.peer)
            throw new NanoError('VIDEO_BUSY', 'NanoKVM WebRTC is in use.');
        const id = randomUUID();
        const peer = this.peer = { id, socket: this.transport.socket('stream/h264/webrtc') };
        try {
            const ws = await peer.socket;
            if (this.peer !== peer || ws.readyState !== 1)
                throw unavailable();
            ws.once('close', () => { void this.close(id); });
            const result = await new Promise((resolve, reject) => {
                let answer = '';
                const candidates = [];
                let settled;
                const finish = (error) => {
                    clearTimeout(deadline);
                    clearTimeout(settled);
                    ws.off('message', receive);
                    ws.off('close', failed);
                    if (error)
                        reject(error);
                    else
                        resolve({ answer, candidates });
                };
                const failed = () => finish(unavailable());
                const receive = (raw) => {
                    try {
                        const { event, data } = JSON.parse(raw.toString());
                        if (event === 'video-answer') {
                            const description = JSON.parse(data);
                            if (description.type !== 'answer' || typeof description.sdp !== 'string' ||
                                !/^m=video [1-9]/m.test(description.sdp))
                                return failed();
                            answer = description.sdp;
                        }
                        else if (event === 'video-candidate' && candidates.length < 32) {
                            const candidate = JSON.parse(data);
                            if (typeof candidate.candidate === 'string' && candidate.candidate.startsWith('candidate:'))
                                candidates.push({ candidate: candidate.candidate, sdpMLineIndex: 0 });
                        }
                        if (answer && (candidates.length || /^a=candidate:/m.test(answer)))
                            settled ??= setTimeout(() => finish(), 150);
                    }
                    catch {
                        failed();
                    }
                };
                const deadline = setTimeout(failed, 6000);
                ws.on('message', receive).once('close', failed);
                ws.send(JSON.stringify({ event: 'video-offer', data: JSON.stringify({ type: 'offer', sdp: offer }) }), err => { if (err)
                    failed(); });
            });
            this.keep(id);
            return { id, ...result };
        }
        catch (error) {
            await this.close(id);
            throw error;
        }
    }
    keep(id) {
        const current = this.peer;
        if (!current || id !== current.id)
            throw unavailable();
        clearTimeout(current.expiry);
        current.expiry = setTimeout(() => void this.close(id), 30000);
        current.expiry.unref();
        void current.socket.then(ws => {
            if (ws.readyState === 1)
                ws.send(JSON.stringify({ event: 'heartbeat', data: '' }), err => { if (err)
                    ws.terminate(); });
        });
    }
    async close(id) {
        const peer = this.peer;
        if (!peer || (id && id !== peer.id))
            return;
        this.peer = undefined;
        clearTimeout(peer.expiry);
        const ws = await peer.socket.catch(() => undefined);
        if (ws?.readyState === 1)
            ws.close();
    }
}
