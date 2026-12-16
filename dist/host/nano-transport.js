/** NanoKVM Pro's web session is scoped to one HTTPS origin. The panel never
 * sees the session cookie and cannot choose an arbitrary upstream URL. */
import { createRequire } from 'node:module';
import https from 'node:https';
import { deviceAgent, DeviceTlsError } from './device-tls.js';
import { secureOrigin } from './device.js';
const requireLocal = createRequire(import.meta.url);
const timeout = 10000;
export class NanoError extends Error {
    code;
    status;
    constructor(code, message, status) {
        super(message);
        this.code = code;
        this.status = status;
    }
}
export class NanoSession {
    device;
    origin;
    agent;
    lifetime = new AbortController();
    login;
    token = '';
    rejected = false;
    constructor(device) {
        this.device = device;
        this.origin = new URL(secureOrigin(device.baseUrl));
        this.agent = deviceAgent(this.origin, device.fingerprint);
    }
    request(path, token, signal, body) {
        const login = path === 'auth/login';
        if (login)
            body = { username: this.device.username || 'admin', password: this.device.password };
        const stop = this.lifetime.signal;
        stop.throwIfAborted();
        signal?.throwIfAborted();
        return new Promise((resolve, reject) => {
            const req = https.request(new URL('/api/' + path, this.origin), {
                agent: this.agent, method: body ? 'POST' : 'GET',
                headers: { ...(body && { 'Content-Type': 'application/json' }), ...(!login && { Cookie: 'nano-kvm-token=' + token }) },
                signal: signal ? AbortSignal.any([stop, signal]) : stop,
            }, response => {
                if (response.statusCode === 200) {
                    resolve(response);
                    return;
                }
                response.destroy();
                reject(new NanoError('HTTP', 'NanoKVM HTTP ' + response.statusCode, response.statusCode));
            });
            req.setTimeout(timeout, () => req.destroy(new NanoError('TIMEOUT', 'NanoKVM request timed out.')));
            req.once('error', error => reject(signal?.aborted ? signal.reason :
                error instanceof NanoError || error instanceof DeviceTlsError ? error :
                    new NanoError('NETWORK', 'NanoKVM HTTPS connection failed. Check the address and certificate.')));
            req.end(body ? JSON.stringify(body) : undefined);
        });
    }
    async json(response) {
        const chunks = [];
        let bytes = 0;
        for await (const chunk of response) {
            bytes += chunk.length;
            if (bytes > 512 * 1024)
                throw new NanoError('BAD_RESPONSE', 'NanoKVM response too large.');
            chunks.push(chunk);
        }
        let payload;
        try {
            payload = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        }
        catch { /* never print device responses */ }
        if (payload?.code !== 0)
            throw new NanoError('BAD_RESPONSE', 'NanoKVM rejected the request.');
        return payload.data;
    }
    authenticate() {
        this.lifetime.signal.throwIfAborted();
        if (this.rejected)
            throw new NanoError('AUTH', 'NanoKVM login rejected. Check credentials in Devices.');
        if (this.token)
            return Promise.resolve(this.token);
        return this.login ??= this.request('auth/login').then(res => this.json(res)).then(data => {
            if (typeof data?.token !== 'string' || !/^[A-Za-z0-9_.=-]+$/.test(data.token))
                throw new NanoError('AUTH', 'Invalid NanoKVM session.');
            this.lifetime.signal.throwIfAborted();
            return this.token = data.token;
        }).catch(error => {
            if (error instanceof DeviceTlsError || error.code === 'NETWORK' || error.code === 'TIMEOUT')
                throw error;
            this.rejected = true;
            throw new NanoError('AUTH', 'NanoKVM login rejected. Check credentials in Devices.');
        }).finally(() => { this.login = undefined; });
    }
    // Only reads and a rejected opening handshake may be repeated, never HID.
    async authorized(operation) {
        const token = await this.authenticate();
        try {
            return await operation(token);
        }
        catch (error) {
            if (![401, 403].includes(error?.status))
                throw error;
            if (this.token === token)
                this.token = '';
            return operation(await this.authenticate());
        }
    }
    async get(path, signal) {
        return this.json(await this.authorized(token => this.request(path, token, signal)));
    }
    async stream(signal) {
        const res = await this.authorized(token => this.request('stream/mjpeg', token, signal));
        if (!/^multipart\/x-mixed-replace\b/i.test(res.headers['content-type'] ?? '')) {
            res.destroy();
            throw new NanoError('BAD_FRAME', 'NanoKVM returned no MJPEG stream.');
        }
        return res;
    }
    async configure(path, body) {
        // An interrupted write may have succeeded. Do not automatically replay it.
        await this.json(await this.request(path, await this.authenticate(), undefined, body));
    }
    socket(path = 'ws') {
        return this.authorized(token => new Promise((resolve, reject) => {
            this.lifetime.signal.throwIfAborted();
            const WebSocket = requireLocal('./ws.cjs');
            const url = new URL('/api/' + path, this.origin);
            url.protocol = 'wss:';
            const ws = new WebSocket(url, {
                agent: this.agent, headers: { Cookie: 'nano-kvm-token=' + token },
                handshakeTimeout: timeout, maxPayload: 1024 * 1024, perMessageDeflate: false,
            });
            ws.on('error', error => reject(error instanceof DeviceTlsError ? error : new NanoError('WS', 'NanoKVM WebSocket connection failed.')));
            ws.once('unexpected-response', (_, res) => {
                reject(new NanoError('WS', 'NanoKVM WebSocket handshake rejected.', res.statusCode));
                res.destroy();
                ws.terminate();
            });
            ws.once('close', () => reject(new NanoError('WS', 'NanoKVM WebSocket closed.')));
            ws.once('open', () => {
                if (this.lifetime.signal.aborted) {
                    ws.terminate();
                    reject(this.lifetime.signal.reason);
                }
                else
                    resolve(ws);
            });
        }));
    }
    dispose() {
        this.lifetime.abort();
        this.token = '';
        this.agent.destroy();
        // The firmware's logout may revoke other clients' sessions too.
    }
}
