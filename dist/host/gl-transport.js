/** GLKVM LAN transport. Session cookies and the password never leave the host. */
import { createRequire } from 'node:module';
import https from 'node:https';
import { secureOrigin } from './device.js';
import { deviceAgent, DeviceTlsError } from './device-tls.js';
export { inspectCertificate } from './device-tls.js';
const requireLocal = createRequire(import.meta.url);
const TIMEOUT = 8000;
export class GlError extends Error {
    code;
    status;
    constructor(code, message, status) {
        super(message);
        this.code = code;
        this.status = status;
    }
}
export class GlSession {
    device;
    origin;
    agent;
    token = '';
    login;
    blocked;
    disposed = false;
    constructor(device) {
        this.device = device;
        this.origin = new URL(secureOrigin(device.baseUrl));
        this.agent = deviceAgent(this.origin, device.fingerprint);
    }
    request(path, token, body, signal) {
        if (this.disposed)
            throw new GlError('CLOSED', 'Device connection closed.');
        signal?.throwIfAborted();
        const timeout = AbortSignal.timeout(TIMEOUT);
        return new Promise((resolve, reject) => {
            const req = https.request(new URL('/api/' + path, this.origin), {
                method: body === undefined ? 'GET' : 'POST', agent: this.agent,
                signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
                headers: { ...(token ? { Token: token } : {}),
                    ...(body === undefined ? {} : { 'Content-Type': path === 'hid/print' ? 'text/plain; charset=utf-8' : 'application/x-www-form-urlencoded' }) },
            }, response => {
                const chunks = [];
                let bytes = 0;
                response.on('data', chunk => {
                    bytes += chunk.length;
                    if (bytes > 16 * 1024 * 1024)
                        response.destroy(new Error('response too large'));
                    else
                        chunks.push(chunk);
                });
                response.on('error', () => reject(new GlError('BAD_RESPONSE', 'Incomplete GLKVM response.')));
                response.on('end', () => {
                    const status = response.statusCode ?? 0;
                    if (status !== 200)
                        return reject(new GlError('HTTP', 'GLKVM HTTP ' + status, status));
                    if (response.headers['x-ustreamer-online'] === 'false')
                        return reject(new GlError('NO_SIGNAL', 'GLKVM video input is offline.'));
                    resolve(Buffer.concat(chunks));
                });
            });
            req.on('error', error => reject(signal?.aborted ? signal.reason : error instanceof DeviceTlsError ? new GlError(error.code, error.message) : error instanceof GlError ? error :
                new GlError('NETWORK', 'GLKVM HTTPS connection failed. Check the address and certificate.')));
            req.end(body);
        });
    }
    json(data) {
        let payload;
        try {
            payload = JSON.parse(data.toString('utf8'));
        }
        catch { /* do not expose device output */ }
        if (payload?.ok !== true)
            throw new GlError('BAD_RESPONSE', 'GLKVM rejected the request.');
        return payload.result;
    }
    async authenticate() {
        if (this.disposed)
            throw new GlError('CLOSED', 'Device connection closed.');
        if (this.blocked)
            throw this.blocked;
        if (this.token)
            return this.token;
        if (!this.login) {
            const body = new URLSearchParams({ user: this.device.username || 'admin', passwd: this.device.password ?? '' });
            this.login = this.request('auth/login', '', body.toString()).then(bytes => {
                const result = this.json(bytes);
                if (result?.two_step_required || !result?.token)
                    throw new GlError('AUTH', 'GLKVM requires interactive approval.');
                return this.token = result.token;
            }).catch(error => {
                if (error.code === 'AUTH' || [400, 401, 403, 429].includes(error.status)) {
                    this.blocked = new GlError('AUTH', 'GLKVM login rejected or approval required. Check credentials in Devices.', error.status);
                    throw this.blocked;
                }
                throw error;
            }).finally(() => { this.login = undefined; });
        }
        return this.login;
    }
    async read(path, signal) {
        const token = await this.authenticate();
        try {
            return await this.request(path, token, undefined, signal);
        }
        catch (error) {
            if (![401, 403].includes(error?.status))
                throw error;
            if (this.token === token)
                this.token = '';
            signal?.throwIfAborted();
            return this.request(path, await this.authenticate(), undefined, signal);
        }
    }
    async get(path, signal) { return this.json(await this.read(path, signal)); }
    async image(path, signal) { return this.read(path, signal); }
    async setStream(name, value) {
        this.json(await this.request('streamer/set_params?' + new URLSearchParams({ [name]: value }), await this.authenticate(), ''));
    }
    async setMouseOutput(output) {
        this.json(await this.request('hid/set_params?mouse_output=' + output, await this.authenticate(), ''));
    }
    async edidList() {
        // The list is a raw JSON file, unlike KVMD's usual {ok,result} response.
        const data = await this.read('upgrade/edid_list');
        try {
            return JSON.parse(data.toString('utf8'));
        }
        catch {
            throw new GlError('BAD_RESPONSE', 'Invalid GLKVM display preset list.');
        }
    }
    async applyEdid(edid) {
        this.json(await this.request('upgrade/edid', await this.authenticate(), new URLSearchParams({ edid }).toString()));
    }
    async print(text, check) {
        // Never retry a POST, even on session expiry.
        const token = await this.authenticate();
        check();
        this.json(await this.request('hid/print', token, text));
    }
    async socket(path, protocol) {
        const token = await this.authenticate();
        try {
            return await this.openSocket(path, token, protocol);
        }
        catch (error) {
            // Only retry an explicitly rejected handshake, before any input is sent.
            if (![401, 403].includes(error?.status))
                throw error;
            if (this.token === token)
                this.token = '';
            return this.openSocket(path, await this.authenticate(), protocol);
        }
    }
    openSocket(path, token, protocol) {
        if (this.disposed)
            throw new GlError('CLOSED', 'Device connection closed.');
        const url = new URL('/' + path, this.origin);
        url.protocol = 'wss:';
        return new Promise((resolve, reject) => {
            const WebSocket = requireLocal('./ws.cjs');
            const socket = new WebSocket(url, protocol ? [protocol] : [], {
                headers: { Token: token }, agent: this.agent, handshakeTimeout: TIMEOUT, maxPayload: 2 * 1024 * 1024, perMessageDeflate: false,
            });
            socket.on('error', () => reject(new GlError('WS', 'GLKVM WebSocket connection failed.')));
            socket.once('unexpected-response', (_, response) => {
                reject(new GlError('WS', 'GLKVM WebSocket handshake rejected.', response.statusCode));
                response.destroy();
                socket.terminate();
            });
            socket.once('close', () => reject(new GlError('WS', 'GLKVM WebSocket closed.')));
            socket.once('open', () => {
                if (this.disposed) {
                    socket.terminate();
                    reject(new GlError('CLOSED', 'Device connection closed.'));
                }
                else
                    resolve(socket);
            });
        });
    }
    dispose() {
        if (this.disposed)
            return;
        if (this.token)
            void this.request('auth/logout', this.token, '').catch(() => { }).finally(() => this.agent.destroy());
        else
            this.agent.destroy();
        this.disposed = true;
        this.token = '';
    }
}
