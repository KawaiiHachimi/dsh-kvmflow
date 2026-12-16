/** NanoKVM Pro's web session is scoped to one HTTPS origin. The panel never
 * sees the session cookie and cannot choose an arbitrary upstream URL. */
import { createRequire } from 'node:module';
import https from 'node:https';
import type { IncomingMessage } from 'node:http';
import type Socket from 'ws';
import { deviceAgent, DeviceTlsError } from './device-tls.js';
import { secureOrigin } from './device.js';
import type { DeviceRecord } from './types.js';

const requireLocal = createRequire(import.meta.url);
const timeout = 10000;

export class NanoError extends Error {
  constructor(readonly code: string, message: string, readonly status?: number) { super(message); }
}

export interface NanoTransport {
  get(path: string, signal?: AbortSignal): Promise<any>;
  stream(signal: AbortSignal): Promise<AsyncIterable<Uint8Array>>;
  socket(path?: 'ws' | 'stream/h264/webrtc'): Promise<Socket>;
  configure(path: 'vm/edid' | 'stream/quality' | 'stream/fps' | 'stream/rate-control', body: object): Promise<void>;
  dispose(): void;
}

export class NanoSession implements NanoTransport {
  private readonly origin: URL;
  private readonly agent: https.Agent;
  private readonly lifetime = new AbortController();
  private login?: Promise<string>;
  private token = '';
  private rejected = false;

  constructor(private readonly device: DeviceRecord) {
    this.origin = new URL(secureOrigin(device.baseUrl));
    this.agent = deviceAgent(this.origin, device.fingerprint);
  }

  private request(path: string, token?: string, signal?: AbortSignal, body?: object): Promise<IncomingMessage> {
    const login = path === 'auth/login';
    if (login) body = { username: this.device.username || 'admin', password: this.device.password };
    const stop = this.lifetime.signal;
    stop.throwIfAborted();
    signal?.throwIfAborted();
    return new Promise((resolve, reject) => {
      const req = https.request(new URL('/api/' + path, this.origin), {
        agent: this.agent, method: body ? 'POST' : 'GET',
        headers: { ...(body && { 'Content-Type': 'application/json' }), ...(!login && { Cookie: 'nano-kvm-token=' + token }) },
        signal: signal ? AbortSignal.any([stop, signal]) : stop,
      }, response => {
        if (response.statusCode === 200) { resolve(response); return; }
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

  private async json(response: IncomingMessage) {
    const chunks: Buffer[] = [];
    let bytes = 0;
    for await (const chunk of response) {
      bytes += chunk.length;
      if (bytes > 512 * 1024) throw new NanoError('BAD_RESPONSE', 'NanoKVM response too large.');
      chunks.push(chunk);
    }
    let payload;
    try { payload = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { /* never print device responses */ }
    if (payload?.code !== 0) throw new NanoError('BAD_RESPONSE', 'NanoKVM rejected the request.');
    return payload.data;
  }

  private authenticate(): Promise<string> {
    this.lifetime.signal.throwIfAborted();
    if (this.rejected) throw new NanoError('AUTH', 'NanoKVM login rejected. Check credentials in Devices.');
    if (this.token) return Promise.resolve(this.token);
    return this.login ??= this.request('auth/login').then(res => this.json(res)).then(data => {
      if (typeof data?.token !== 'string' || !/^[A-Za-z0-9_.=-]+$/.test(data.token))
        throw new NanoError('AUTH', 'Invalid NanoKVM session.');
      this.lifetime.signal.throwIfAborted();
      return this.token = data.token;
    }).catch(error => {
      if (error instanceof DeviceTlsError || error.code === 'NETWORK' || error.code === 'TIMEOUT') throw error;
      this.rejected = true;
      throw new NanoError('AUTH', 'NanoKVM login rejected. Check credentials in Devices.');
    }).finally(() => { this.login = undefined; });
  }

  // Only reads and a rejected opening handshake may be repeated, never HID.
  private async authorized<T>(operation: (token: string) => Promise<T>) {
    const token = await this.authenticate();
    try { return await operation(token); }
    catch (error) {
      if (![401,403].includes(error?.status)) throw error;
      if (this.token === token) this.token = '';
      return operation(await this.authenticate());
    }
  }

  async get(path: string, signal?: AbortSignal) {
    return this.json(await this.authorized(token => this.request(path, token, signal)));
  }

  async stream(signal: AbortSignal) {
    const res = await this.authorized(token => this.request('stream/mjpeg', token, signal));
    if (!/^multipart\/x-mixed-replace\b/i.test(res.headers['content-type'] ?? '')) {
      res.destroy();
      throw new NanoError('BAD_FRAME', 'NanoKVM returned no MJPEG stream.');
    }
    return res;
  }

  async configure(path: Parameters<NanoTransport['configure']>[0], body: object) {
    // An interrupted write may have succeeded. Do not automatically replay it.
    await this.json(await this.request(path, await this.authenticate(), undefined, body));
  }

  socket(path: 'ws' | 'stream/h264/webrtc' = 'ws'): Promise<Socket> {
    return this.authorized(token => new Promise<Socket>((resolve,reject) => {
      this.lifetime.signal.throwIfAborted();
      const WebSocket: typeof Socket = requireLocal('./ws.cjs');
      const url = new URL('/api/' + path, this.origin);
      url.protocol = 'wss:';
      const ws = new WebSocket(url, {
        agent: this.agent, headers: {Cookie:'nano-kvm-token=' + token},
        handshakeTimeout: timeout, maxPayload: 1024*1024, perMessageDeflate:false,
      });
      ws.on('error', error => reject(error instanceof DeviceTlsError ? error : new NanoError('WS', 'NanoKVM WebSocket connection failed.')));
      ws.once('unexpected-response', (_,res) => {
        reject(new NanoError('WS','NanoKVM WebSocket handshake rejected.',res.statusCode));
        res.destroy(); ws.terminate();
      });
      ws.once('close', () => reject(new NanoError('WS','NanoKVM WebSocket closed.')));
      ws.once('open', () => {
        if (this.lifetime.signal.aborted) { ws.terminate(); reject(this.lifetime.signal.reason); }
        else resolve(ws);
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
