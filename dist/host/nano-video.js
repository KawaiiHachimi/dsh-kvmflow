import { jpegSize, MAX_FRAME_PIXELS } from './image.js';
import { NanoError } from './nano-transport.js';
const maxImage = 10 * 1024 * 1024;
const invalid = () => new NanoError('BAD_FRAME', 'Malformed NanoKVM MJPEG frame.');
/** The Pro stream is a multipart response with a Content-Length per frame.
 * Never rely on TCP chunk boundaries or search inside JPEG data. */
export async function* jpegFrames(stream) {
    let header = Buffer.alloc(0), offset = 0;
    let data;
    for await (const raw of stream) {
        let chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
        while (chunk.length) {
            if (!data) {
                const take = Math.min(4096 - header.length, chunk.length);
                const prefix = Buffer.concat([header, chunk.subarray(0, take)]);
                const end = prefix.indexOf('\r\n\r\n');
                if (end < 0) {
                    if (prefix.length >= 4096)
                        throw invalid();
                    header = prefix;
                    break;
                }
                const text = prefix.toString('ascii', 0, end);
                const size = Number(/^content-length:\s*(\d+)\s*$/im.exec(text)?.[1]);
                if (!/^--[^\r\n]+/m.test(text) || !/^content-type:\s*image\/jpeg\s*$/im.test(text) ||
                    !Number.isSafeInteger(size) || size < 4 || size > maxImage)
                    throw invalid();
                chunk = chunk.subarray(end + 4 - header.length);
                data = Buffer.allocUnsafe(size);
                header = Buffer.alloc(0);
                offset = 0;
            }
            const copied = chunk.copy(data, offset);
            offset += copied;
            chunk = chunk.subarray(copied);
            if (offset === data.length) {
                if (data.at(-2) !== 0xff || data.at(-1) !== 0xd9)
                    throw invalid();
                try {
                    const { width, height } = jpegSize(data);
                    if (!width || !height || width * height > MAX_FRAME_PIXELS)
                        throw invalid();
                }
                catch {
                    throw invalid();
                }
                yield data;
                data = undefined;
            }
        }
    }
    if (data)
        throw invalid();
}
/** NanoKVM selects one encoder globally. Share one reader between live
 * preview, the run monitor and callers requesting fresh screenshot evidence. */
export class NanoVideo {
    open;
    consumers = new Set();
    upstream;
    idle;
    closed = false;
    warmUntil = 0;
    resolution;
    fps;
    constructor(open) {
        this.open = open;
    }
    releaseIdle() {
        if (this.consumers.size)
            throw new NanoError('VIDEO_BUSY', 'MJPEG is in use.');
        this.stop();
    }
    subscribe(frame, error) {
        if (this.closed)
            throw new NanoError('CLOSED', 'NanoKVM connection closed.');
        clearTimeout(this.idle);
        const sub = { frame, error };
        this.consumers.add(sub);
        if (!this.upstream)
            void this.read(this.upstream = new AbortController());
        return () => {
            if (!this.consumers.delete(sub) || this.consumers.size)
                return;
            this.idle = setTimeout(() => this.stop(), Math.max(1500, this.warmUntil - Date.now()));
            this.idle.unref();
        };
    }
    async snapshot(signal) {
        signal?.throwIfAborted();
        // Waking the HDMI receiver can take several seconds. Keep it available
        // between related observations, without storing the previous JPEG.
        this.warmUntil = Date.now() + 20000;
        return new Promise((resolve, reject) => {
            // An in-progress part may have been captured before the last click.
            let skip = !!this.upstream;
            const unsubscribe = this.subscribe(frame => {
                if (skip) {
                    skip = false;
                    return;
                }
                finish();
                resolve(frame);
            }, error => { finish(); reject(error); });
            const cancel = () => { finish(); reject(signal.reason); };
            const timer = setTimeout(() => { finish(); reject(new NanoError('NO_SIGNAL', 'Timed out waiting for NanoKVM video.')); }, 15000);
            const finish = () => {
                clearTimeout(timer);
                signal?.removeEventListener('abort', cancel);
                unsubscribe();
            };
            signal?.addEventListener('abort', cancel, { once: true });
        });
    }
    async read(controller) {
        const { signal } = controller;
        const opened = Date.now();
        let start = 0, count = 0, readyAt = 0;
        try {
            const stream = await this.open(signal);
            for await (const data of jpegFrames(stream)) {
                if (signal.aborted)
                    return;
                const capturedAt = Date.now();
                // A cold HDMI lock can produce several differently letterboxed
                // images at the same nominal resolution before the scaler settles.
                if (!readyAt)
                    readyAt = capturedAt + (capturedAt - opened > 1500 ? 2500 : 0);
                if (capturedAt < readyAt)
                    continue;
                if (!start)
                    start = capturedAt;
                const { width, height } = jpegSize(data);
                this.resolution = width + ' × ' + height;
                count++;
                if (capturedAt - start >= 1000) {
                    this.fps = Math.round(count * 1000 / (capturedAt - start));
                    start = capturedAt;
                    count = 0;
                }
                const frame = { data, mediaType: 'image/jpeg', capturedAt };
                for (const sub of [...this.consumers])
                    sub.frame(frame);
            }
            throw new NanoError('NO_SIGNAL', 'NanoKVM stream ended.');
        }
        catch (error) {
            if (signal.aborted)
                return;
            this.stop(error instanceof Error ? error : invalid());
        }
    }
    stop(error) {
        clearTimeout(this.idle);
        this.upstream?.abort();
        this.upstream = undefined;
        this.resolution = undefined;
        this.fps = undefined;
        this.warmUntil = 0;
        const subscribers = [...this.consumers];
        this.consumers.clear();
        if (error)
            for (const sub of subscribers)
                sub.error(error);
    }
    dispose() {
        this.closed = true;
        this.stop(new NanoError('CLOSED', 'NanoKVM connection closed.'));
    }
}
/** Same-origin DSH proxy. The client never receives the device's cookie.
 * Dropping whole frames under backpressure keeps a slow viewer bounded. */
export function serveMjpeg(res, client) {
    if (!client.subscribeJpeg) {
        res.writeHead(404);
        res.end();
        return;
    }
    let unsubscribe;
    const done = () => { unsubscribe?.(); unsubscribe = undefined; };
    res.once('close', done);
    res.once('error', done);
    const failure = () => {
        done();
        if (!res.headersSent) {
            res.writeHead(502, { 'Cache-Control': 'no-store' });
            res.end();
        }
        else
            res.destroy();
    };
    try {
        unsubscribe = client.subscribeJpeg(({ data }) => {
            if (res.destroyed || res.writableEnded || res.writableNeedDrain)
                return;
            if (!res.headersSent)
                res.writeHead(200, {
                    'Content-Type': 'multipart/x-mixed-replace; boundary=kvmflow',
                    'Cache-Control': 'no-store', 'Cross-Origin-Resource-Policy': 'same-origin',
                    'X-Content-Type-Options': 'nosniff',
                });
            res.write('--kvmflow\r\nContent-Type: image/jpeg\r\nContent-Length: ' + data.length + '\r\n\r\n');
            res.write(data);
            res.write('\r\n');
        }, failure);
    }
    catch {
        failure();
    }
}
