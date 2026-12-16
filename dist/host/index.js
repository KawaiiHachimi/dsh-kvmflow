import { PanelAgent } from './panel-agent.js';
import { LiveInput } from './live-input.js';
/** KVMFlow Host plugin: IP-KVM control, recording, workflows, verified runs, and agent tools. */
import { NanoSession } from './nano-transport.js';
import { NanoKvmClient } from './nanokvm.js';
import { serveMjpeg } from './nano-video.js';
import { GlSession } from './gl-transport.js';
import { GlKvmClient } from './glkvm.js';
import { LinkrClient } from './linkr.js';
import { Store } from './store.js';
import { disposeDecoder } from './similarity.js';
import { Recorder } from './recorder.js';
import { SmartRecorder } from './smart.js';
import { KvmCuaRunner } from './kvm-cua.js';
import { Runner } from './runner.js';
import { registerTools } from './tools.js';
import { handleRpc } from './rpc.js';
import { LinkrWebSession } from './session.js';
import { FlowService } from './flow/service.js';
export const name = 'kvmflow';
/** Host services required before KVMFlow can activate. */
export const inject = ['tools', 'connection', 'webServer'];
const PROMPT_TEXT = [
    'KVMFlow controls a real computer through an IP-KVM. Its tools are kvmflow_* (device list/add, snapshot, keyboard, mouse, text, control, verify, record, workflow, flow, node test, run).',
    'Use only an authorized device and route. Check kvmflow_device_capabilities. Never change device settings to resolve a mismatch. Observe via kvmflow_snapshot, act, then reuse a stable snapshot to check results and plan the next action. Continue from an open menu toward the original goal, checking its owner and any new dialog separately. Never repeat an uncertain submission.',
    'Prefer known shortcuts. Click with kvmflow_mouse(target,context) naming the window and row. navigation=true only for reversible navigation, changing the view of the active window, or field focus. Never for changing settings. Never replay raw pointer presses. Pause on ambiguity.',
    'During smart recording include recordingId everywhere. Report meaningful transitions with kvmflow_smart_checkin. Use blocked for help. Re-observe after handoff. Require kvmflow_verify(final=true) before done. Wait for review.',
    'Author reviewed v2 drafts via kvmflow_record_get and kvmflow_workflow_generate. Preserve reviewed actions and order. Use vision_classify for already-ready, needs-action and unknown states. New routes require operator review. Never test a draft automatically.',
    'Edit drafts with kvmflow_flow_patch. Only run or test with permission. Never change a published route. Operator-only decisions and delegation of bounded AI hot repair belong to the panel. Never resume or change a paused run to bypass review.',
    'The KVM token is a credential: do not print it in messages, logs, or workflow files. Pass passwords as secret inputs, never as literal text in a workflow.',
].join('\n');
function clientKey(device, minIntervalMs) {
    return JSON.stringify([device.driver, device.baseUrl, device.token, device.username, device.password, device.fingerprint, minIntervalMs]);
}
/**
 * Activate KVMFlow in the Host composition.
 * @param ctx - plugin context.
 * @param config - data directory and default device options.
 */
export function apply(ctx, config = {}) {
    const store = new Store(config);
    store.initSync();
    const clientCache = new Map();
    const forgetDevice = (id) => {
        liveInput.forget(id);
        clientCache.get(id)?.client.dispose?.();
        clientCache.delete(id);
        for (const [key, session] of sessionCache)
            if (key.startsWith(id + '|')) {
                session.dispose();
                sessionCache.delete(key);
            }
    };
    const clientFor = (device) => {
        const key = clientKey(device, config.linkrMinIntervalMs ?? 230);
        const cached = clientCache.get(device.id);
        if (cached?.key === key)
            return cached.client;
        if (cached)
            forgetDevice(device.id);
        const client = device.driver === 'nanokvm' ? new NanoKvmClient(new NanoSession(device))
            : device.driver === 'glkvm' ? new GlKvmClient(new GlSession(device))
                : new LinkrClient(device.baseUrl, device.token, { minIntervalMs: Math.max(120, config.linkrMinIntervalMs ?? 230) });
        clientCache.set(device.id, { key, client });
        return client;
    };
    // Web sessions outlive one RPC call so a burst of signaling reuses the token.
    const sessionCache = new Map();
    const sessionFor = (device) => {
        if (device.driver !== 'linkr')
            throw new Error('This video adapter is for Linkr only.');
        const key = `${device.id}|${device.baseUrl}|${device.username ?? ''}|${device.password ?? ''}`;
        const cached = sessionCache.get(key);
        if (cached !== undefined)
            return cached;
        const session = new LinkrWebSession(device.baseUrl, device.username ?? '', device.password ?? '');
        sessionCache.set(key, session);
        if (sessionCache.size > 16) {
            const first = sessionCache.keys().next().value;
            if (first !== undefined) {
                sessionCache.get(first)?.dispose();
                sessionCache.delete(first);
            }
        }
        return session;
    };
    const recorder = new Recorder({ store, clientFor });
    const liveInput = new LiveInput(recorder.controls, clientFor);
    void recorder.recover().catch(error => {
        console.error('[kvmflow] recorder recovery failed:', error);
    });
    const smart = new SmartRecorder({ store, recorder });
    const cua = new KvmCuaRunner({ ctx, store, recorder, clientFor });
    const runner = new Runner({ ctx, store, clientFor, controls: recorder.controls });
    const flows = new FlowService(store);
    const services = { ctx, store, recorder, smart, runner, flows, clientFor };
    services.cua = cua;
    const panel = new PanelAgent(services, registerTools(services));
    ctx.effect(() => ctx.webServer.register({
        kind: 'prefix',
        path: '/kvmflow',
        // DSH 0.2.3+ admits every matched route centrally from this declaration and
        // passes the authenticated Peer to the handler. Older releases ignore the
        // field, so the handler keeps the legacy credential check below as a guard.
        auth: 'required',
        handler: async (req, res, peer) => {
            const url = new URL(req.url ?? '/', 'http://localhost');
            const video = req.method === 'GET' && url.pathname === '/kvmflow/mjpeg';
            if (!video && (req.method !== 'POST' || url.pathname !== '/kvmflow/rpc')) {
                res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
                res.end('not found');
                return;
            }
            // `requestRejection` was removed in DSH 0.2.3; calling it unchecked made
            // every RPC throw, which left the panel loading forever.
            const legacy = ctx.connection?.requestRejection;
            if (typeof legacy === 'function') {
                const rejection = legacy.call(ctx.connection, { headers: req.headers });
                if (rejection !== undefined) {
                    res.writeHead(rejection, { 'Content-Type': 'text/plain; charset=utf-8' });
                    res.end(rejection === 401 ? 'unauthorized' : 'forbidden');
                    return;
                }
            }
            else if (peer === undefined) {
                // Neither the central admission nor the legacy guard admitted this request.
                res.writeHead(401, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
                res.end('unauthorized');
                return;
            }
            if (video) {
                const id = url.searchParams.get('deviceId');
                if (id && (!req.headers['sec-fetch-site'] || req.headers['sec-fetch-site'] === 'same-origin')) {
                    const device = store.listDevices().find(entry => entry.id === id && entry.driver === 'nanokvm');
                    if (device)
                        return serveMjpeg(res, clientFor(store.getDevice(id)));
                }
                res.writeHead(404);
                res.end();
                return;
            }
            let body = '';
            for await (const chunk of req) {
                body += chunk;
                if (body.length > 4_000_000) {
                    res.writeHead(413, { 'Content-Type': 'application/json; charset=utf-8' });
                    res.end(JSON.stringify({ ok: false, error: { code: 'kvmflow/TOO_LARGE', message: 'request body too large', details: {} } }));
                    return;
                }
            }
            let envelope;
            try {
                envelope = JSON.parse(body);
            }
            catch {
                res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
                res.end(JSON.stringify({ ok: false, error: { code: 'kvmflow/BAD_REQUEST', message: 'body is not JSON', details: {} } }));
                return;
            }
            if (typeof envelope?.method !== 'string') {
                res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
                res.end(JSON.stringify({ ok: false, error: { code: 'kvmflow/BAD_REQUEST', message: 'method is required', details: {} } }));
                return;
            }
            const offer = envelope.method === 'rtc.offer' ? new AbortController() : undefined;
            if (offer)
                res.once('close', () => offer.abort());
            const result = await handleRpc({ ...services, panel, sessionFor, forgetDevice, liveInput, offerSignal: offer?.signal }, envelope.method, envelope.params);
            if (res.destroyed)
                return;
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
            res.end(JSON.stringify(result));
        },
    }), 'kvmflow: http rpc');
    const systemPrompt = ctx.get('systemPrompt');
    if (systemPrompt !== undefined && typeof systemPrompt.section === 'function') {
        ctx.effect(() => systemPrompt.section({
            name: 'kvmflow',
            order: 60,
            text: PROMPT_TEXT,
        }), 'kvmflow: prompt guidance');
    }
    ctx.effect(() => () => {
        panel.dispose();
        liveInput.forget();
        cua.dispose();
        smart.dispose();
        recorder.dispose();
        runner.dispose();
        for (const id of clientCache.keys())
            forgetDevice(id);
        for (const session of sessionCache.values())
            session.dispose();
        sessionCache.clear();
        disposeDecoder();
    }, 'kvmflow: teardown');
}
