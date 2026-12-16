/**
 * The Linkr web session: password login, session token, and the WHEP signaling
 * exchange that turns on real-time video.
 *
 * Two credentials exist on a Linkr:
 * - the API access token (`Authorization: token …`), which only reaches
 *   `/api/public/*` — snapshots and HID control;
 * - the web session (`Authorization: Bearer …`), obtained by logging in, which
 *   reaches the whole `/api/*` surface including `/api/rtc/whep`.
 *
 * The device answers WHEP with a `sendonly` H.264 answer whose candidate is the
 * device's own LAN address, so a browser on the same network receives the media
 * peer to peer. Only the JSON signaling crosses HTTP, and the device sends no
 * CORS headers, which is why the Host relays it.
 */
import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { linkrSettings, validateSetting } from './video-settings.js';
import { LinkrError } from './linkr.js';
/** Hidden salt the Linkr web client prepends before hashing the password. */
const PASSWORD_SALT = 'RADXA_FIXED_SALT_v1';
/** Hash a web password the way the device's own client does. */
export function hashWebPassword(password) {
    return createHash('sha256').update(`${PASSWORD_SALT}${password}`).digest('hex');
}
function isRecord(value) {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}
const WHEP = '/api/rtc/whep';
const HEALTH = '/api/rtc/health';
const OFFER_GAP_MS = 1100;
// Some firmware reports a fractional Go duration inside a JSON error with
// HTTP 200. Other releases use HTTP 429 and the standard Retry-After header.
function offerCooldown(response, message) {
    const retry = response.headers.get('retry-after')?.trim();
    const headerMs = !retry ? 0 : /^\d+(\.\d+)?$/.test(retry) ? Number(retry) * 1000 : Date.parse(retry) - Date.now();
    const duration = /try again in\s+(\d+(?:\.\d+)?)\s*(ms|s)\b/i.exec(message);
    const bodyMs = duration ? Number(duration[1]) * (duration[2].toLowerCase() === 's' ? 1000 : 1) : 0;
    return Math.max(OFFER_GAP_MS, Math.ceil(Math.max(headerMs || 0, bodyMs)) + 100);
}
/** One device's web session, with lazy login and one silent re-login per call. */
export class LinkrWebSession {
    baseUrl;
    username;
    password;
    session;
    pending;
    lifetime = new AbortController();
    offerQueue = Promise.resolve();
    nextOfferAt = 0;
    videos = new Map();
    constructor(baseUrl, username, password) {
        this.baseUrl = String(baseUrl ?? '').trim().replace(/\/+$/, '');
        this.username = String(username ?? '').trim();
        this.password = String(password ?? '');
    }
    /** Whether enough configuration exists to attempt a login. */
    hasCredentials() {
        return this.username !== '' && this.password !== '';
    }
    /** Drop the cached token so the next call logs in again. */
    invalidate() {
        this.session = undefined;
    }
    /**
     * Log in and cache the bearer token.
     * @returns the active session.
     */
    async login() {
        if (!this.hasCredentials()) {
            throw new LinkrError('WEB_LOGIN_REQUIRED', 'no Linkr web username/password is configured for this device');
        }
        const response = await fetch(`${this.baseUrl}/api/account/login`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ username: this.username, passwd: hashWebPassword(this.password) }),
            signal: AbortSignal.timeout(15000),
        });
        let body;
        try {
            body = await response.json();
        }
        catch {
            throw new LinkrError('WEB_LOGIN_FAILED', `Linkr login returned HTTP ${response.status}`, response.status);
        }
        if (!isRecord(body)) {
            throw new LinkrError('WEB_LOGIN_FAILED', 'Linkr login returned an unexpected body', response.status, body);
        }
        const message = typeof body.message === 'string' ? body.message : '';
        if (body.code !== 0) {
            if (/password incorrect/i.test(message)) {
                throw new LinkrError('WEB_LOGIN_REJECTED', 'Linkr rejected the web username or password', response.status, body);
            }
            throw new LinkrError('WEB_LOGIN_FAILED', `Linkr login failed: ${message || `code ${String(body.code)}`}`, response.status, body);
        }
        const data = isRecord(body.data) ? body.data : {};
        const token = typeof data.token === 'string' ? data.token : '';
        const requireTwoFactor = data.require_two_factor === true;
        if (token === '') {
            throw new LinkrError(requireTwoFactor ? 'WEB_TWO_FACTOR_REQUIRED' : 'WEB_LOGIN_FAILED', requireTwoFactor
                ? 'this Linkr account requires two-factor login, which KVMFlow cannot complete'
                : 'Linkr login succeeded without a session token', response.status, body);
        }
        this.session = { token, obtainedAt: Date.now(), requireTwoFactor };
        return this.session;
    }
    /** Reuse the cached token, or log in once for concurrent callers. */
    async ensure() {
        if (this.session !== undefined)
            return this.session;
        if (this.pending === undefined) {
            this.pending = this.login().finally(() => { this.pending = undefined; });
        }
        return this.pending;
    }
    async request(path, init) {
        const session = await this.ensure();
        const call = async (token) => {
            if (path === WHEP) {
                const wait = this.nextOfferAt - Date.now();
                if (wait > 5000)
                    throw new LinkrError('WHEP_RATE_LIMITED', 'Linkr video is temporarily rate limited.');
                if (wait > 0)
                    await delay(wait, undefined, { signal: init.signal });
                init.signal?.throwIfAborted();
                this.nextOfferAt = Date.now() + OFFER_GAP_MS;
            }
            return fetch(`${this.baseUrl}${path}`, {
                ...init,
                headers: {
                    ...(init.headers ?? {}),
                    Authorization: `Bearer ${token}`,
                },
                signal: init.signal ?? AbortSignal.timeout(20000),
            });
        };
        let response = await call(session.token);
        if ((response.status === 401 || response.status === 403) && (init.method === 'GET' || path === WHEP || path === HEALTH)) {
            // The web token expired: one silent re-login, then report the failure.
            this.invalidate();
            const renewed = await this.ensure();
            response = await call(renewed.token);
        }
        if (path === HEALTH && response.status === 204)
            return;
        let body;
        try {
            body = await response.json();
        }
        catch {
            if (path !== WHEP || response.status !== 429)
                throw new LinkrError('WEB_BAD_RESPONSE', `Linkr ${path} returned HTTP ${response.status} without JSON`, response.status);
        }
        const message = isRecord(body) && typeof body.message === 'string' ? body.message : `HTTP ${response.status}`;
        if (path === WHEP && (response.status === 429 || (isRecord(body) && body.code === 429) || /too many requests/i.test(message))) {
            this.nextOfferAt = Date.now() + offerCooldown(response, message);
            throw new LinkrError('WHEP_RATE_LIMITED', 'Linkr video is temporarily rate limited.', response.status);
        }
        if (!isRecord(body) || body.code !== 0) {
            throw new LinkrError('WEB_REQUEST_FAILED', `Linkr ${path} failed: ${message}`, response.status, body);
        }
        return body.data;
    }
    /**
     * Exchange one SDP offer for the device's answer.
     * @param offer - local description SDP from the browser.
     * @returns the answer SDP and the device-side stream id.
     */
    whep(offer, cancelled) {
        const timeout = AbortSignal.timeout(11500);
        const signal = AbortSignal.any([this.lifetime.signal, timeout, ...(cancelled ? [cancelled] : [])]);
        // Each peer needs its own SDP. Serialize per device, independently of
        // snapshots, stream configuration and HID. Only retry explicit rejections.
        const job = this.offerQueue.then(async () => {
            for (let attempt = 0;; attempt++) {
                signal.throwIfAborted();
                try {
                    const answer = await this.exchange(offer, signal);
                    signal.throwIfAborted();
                    return answer;
                }
                catch (error) {
                    if (error.code !== 'WHEP_RATE_LIMITED' || attempt >= 2 || this.nextOfferAt - Date.now() > 5000)
                        throw error;
                }
            }
        });
        this.offerQueue = job.then(() => { }, () => { });
        return job;
    }
    async exchange(offer, signal) {
        const data = await this.request(WHEP, {
            method: 'POST', signal,
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ offer }),
        });
        const answer = isRecord(data) && typeof data.answer === 'string' ? data.answer : '';
        if (answer === '') {
            throw new LinkrError('WEB_WHEP_FAILED', 'Linkr returned no SDP answer', undefined, data);
        }
        const id = isRecord(data) ? data.stream_id : undefined;
        const streamId = typeof id === 'string' && /^\d+$/.test(id) ? Number(id) : id;
        return { answer, ...(typeof streamId === 'number' && Number.isSafeInteger(streamId) && streamId >= 0 ? { streamId: String(streamId) } : {}) };
    }
    // Only a locally negotiated peer can keep its device stream alive. A
    // crashed viewer cannot create a permanent heartbeat in the Host.
    openVideo(streamId, channel) {
        const now = Date.now();
        for (const [id, v] of this.videos)
            if (v.expires <= now)
                this.closeVideo(id);
        const id = randomUUID();
        this.videos.set(id, { streamId: streamId === undefined ? undefined : Number(streamId), channel,
            expires: now + 180000, stop: new AbortController() });
        return id;
    }
    video(id) {
        const video = this.videos.get(id);
        if (!video || video.expires <= Date.now()) {
            this.closeVideo(id);
            throw new LinkrError('STALE_VIDEO', 'Linkr preview expired.');
        }
        return video;
    }
    async keepVideo(id) {
        const video = this.video(id);
        video.expires = Date.now() + 180000;
        if (video.streamId === undefined)
            return;
        return video.pending ??= this.request(HEALTH, {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ stream_id: video.streamId }),
            signal: AbortSignal.any([video.stop.signal, AbortSignal.timeout(8000)]),
        }).then(() => { }).finally(() => { video.pending = undefined; });
    }
    // Issuing a replacement is conditional on the original, interactive
    // negotiation still being current after release of any held input.
    async replaceInput(id, previous, release, open) {
        const video = this.video(id);
        if (!previous || video.channel !== previous)
            throw new LinkrError('STALE_CHANNEL', 'Linkr input has changed.');
        await release();
        if (this.video(id) !== video || video.channel !== previous)
            throw new LinkrError('STALE_CHANNEL', 'Linkr input has changed.');
        return video.channel = open();
    }
    closeVideo(id) {
        const video = this.videos.get(id);
        this.videos.delete(id);
        video?.stop.abort();
        return video?.channel;
    }
    dispose() {
        this.lifetime.abort();
        for (const id of this.videos.keys())
            this.closeVideo(id);
        this.invalidate();
    }
    /** Read the negotiated codec and bitrate mode for display. */
    async videoInfo() {
        const result = {};
        // Resolve the mouse mode before optional metadata. Avoid a six-request
        // burst immediately after WHEP, even if multiple fields are unavailable.
        const read = (path) => this.request('/api/' + path, { method: 'GET', signal: AbortSignal.timeout(2200) }).catch(() => undefined);
        const [mouse, version] = await Promise.all([read('mouse'), read('device/version')]);
        const [quality, edid] = await Promise.all([read('video/quality'), read('video/edid')]);
        const [codec, device] = await Promise.all([read('video/codec'), read('device/info')]);
        if (isRecord(version) && typeof version.version === 'string')
            result.firmware = version.version;
        if (isRecord(device) && typeof device.model === 'string')
            result.model = device.model;
        if (isRecord(mouse)) {
            if (mouse.coordinate_mode === 0 || mouse.coordinate_mode === 1)
                result.absolute = mouse.coordinate_mode === 0;
            if (typeof mouse.enable_mouse === 'number' || typeof mouse.enable_mouse === 'boolean')
                result.mouse = !!mouse.enable_mouse;
            if (typeof mouse.send_interval === 'number')
                result.mouseIntervalMs = mouse.send_interval;
        }
        if (isRecord(codec) && typeof codec.video_codec === 'number')
            result.codecMode = codec.video_codec;
        if (isRecord(quality) && typeof quality.bitrate_mode === 'number')
            result.bitrateMode = quality.bitrate_mode;
        const videoSettings = linkrSettings(result.bitrateMode, isRecord(edid) ? edid.edid_mode : undefined);
        return videoSettings.length ? { ...result, videoSettings } : result;
    }
    async setVideo(key, value) {
        if (key !== 'quality' && key !== 'edid')
            throw new LinkrError('INVALID_INPUT', 'Unsupported Linkr video setting.');
        const path = '/api/video/' + key;
        const current = await this.request(path, { method: 'GET' });
        const prop = key === 'quality' ? 'bitrate_mode' : 'edid_mode';
        const mode = isRecord(current) ? current[prop] : undefined;
        validateSetting(key === 'quality' ? linkrSettings(mode, undefined) : linkrSettings(undefined, mode), key, value);
        await this.request(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ [prop]: Number(value) }) });
    }
    async setMouseMode(absolute) {
        const path = '/api/mouse';
        const current = await this.request(path, { method: 'GET' });
        if (!isRecord(current) || ![0, 1].includes(current.coordinate_mode))
            throw new LinkrError('MOUSE_MODE', 'Linkr did not report its mouse mode.');
        const coordinate_mode = absolute ? 0 : 1;
        if (current.coordinate_mode === coordinate_mode)
            return;
        // Linkr's settings endpoint replaces the full mouse configuration.
        // Preserve sensitivity, wheel direction and the device's event pacing.
        await this.request(path, {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ ...current, coordinate_mode, move_event_ttl: current.move_event_ttl ?? 32,
                queue_limit: current.queue_limit ?? 8, send_interval: current.send_interval ?? 6 }),
        });
        const actual = await this.request(path, { method: 'GET' });
        if (!isRecord(actual) || actual.coordinate_mode !== coordinate_mode)
            throw new LinkrError('MOUSE_MODE', '未确认鼠标模式切换。 / Mouse mode not confirmed.');
    }
}
