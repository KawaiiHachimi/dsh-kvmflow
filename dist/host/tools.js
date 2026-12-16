import { deviceCapabilities } from './device.js';
/** Agent-facing KVMFlow tools over the same Host operations used by the panel. */
import { normalizeKey, validateEvent } from './linkr.js';
import { forAuthoring, summarizeSteps } from './review.js';
import { setTimeout as delay } from 'node:timers/promises';
import { captureFrame, observe, waitLocally } from './observation.js';
import { RECHECK_MS } from './similarity.js';
import { jpegSize, sha256 } from './image.js';
import { StoreError } from './store.js';
import { linearFlow } from './flow/convert.js';
import { arrange } from './orchestration.js';
import { flowToYaml } from './flow/normalize.js';
import { PATCH_OPS_HELP } from './flow/patch.js';
import { frameToTarget, isFullFrame, mappingExtent, targetToFrame } from './view.js';
import { groundClick, hasPointerPress } from './flow/target.js';
import { actionEvents } from './flow/actions.js';
import { confirmPointWithVision, locateWithVision, verifyWithVision } from './model.js';
const IMAGE_VALUE_SCHEMA = {
    type: 'object',
    additionalProperties: false,
    required: ['attachmentId', 'mediaType', 'bytes', 'width', 'height'],
    properties: {
        attachmentId: { type: 'string' },
        mediaType: { type: 'string' },
        bytes: { type: 'number' },
        width: { type: 'number' },
        height: { type: 'number' },
        name: { type: 'string' },
    },
};
const IMAGE_OUTPUT_SCHEMA = {
    type: 'object',
    additionalProperties: false,
    properties: {
        image: IMAGE_VALUE_SCHEMA,
        deviceId: { type: 'string' },
        width: { type: 'number' },
        height: { type: 'number' },
        bytes: { type: 'number' },
        sha256: { type: 'string' },
        capturedAt: { type: 'number' },
        samples: { type: 'integer' },
        timedOut: { type: 'boolean' },
        changed: { type: 'boolean' },
        stable: { type: 'boolean' },
        duplicate: { type: 'boolean' },
        nearDuplicate: { type: 'boolean' },
        guidance: { type: 'array', items: { type: 'string' } },
        note: { type: 'string' },
        targetArea: {
            type: 'object',
            additionalProperties: false,
            properties: {
                left: { type: 'number' },
                top: { type: 'number' },
                right: { type: 'number' },
                bottom: { type: 'number' },
            },
        },
        targetExtent: {
            type: 'object',
            additionalProperties: false,
            properties: { width: { type: 'number' }, height: { type: 'number' } },
        },
    },
};
function objectSchema(properties, required = []) {
    return { type: 'object', additionalProperties: false, properties, ...(required.length > 0 ? { required } : {}) };
}
function anyObjectSchema() {
    return { type: 'object', additionalProperties: true };
}
function textBlock(text) {
    return { type: 'text', text };
}
function imageBlock(value) {
    return {
        type: 'image',
        attachment: {
            attachmentId: value.attachmentId,
            mediaType: value.mediaType,
            bytes: value.bytes,
            width: value.width,
            height: value.height,
            ...(value.name === undefined ? {} : { name: value.name }),
        },
    };
}
async function saveImageValue(ctx, data, name) {
    const attachments = ctx.get('attachments');
    if (attachments === undefined || typeof attachments.saveImage !== 'function')
        return undefined;
    const saved = await attachments.saveImage({ data, mediaType: 'image/jpeg', name });
    return {
        attachmentId: saved.attachmentId,
        mediaType: saved.mediaType,
        bytes: saved.bytes,
        width: saved.width,
        height: saved.height,
        ...(saved.name === undefined ? {} : { name: saved.name }),
    };
}
/** Strip `undefined` members so a tool result is lossless JSON. */
function jsonSafe(value) {
    if (value === undefined)
        return null;
    return JSON.parse(JSON.stringify(value));
}
function isRecord(value) {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function requireString(value, name) {
    if (typeof value !== 'string' || value.trim() === '')
        throw new Error(`${name} is required`);
    return value.trim();
}
function optionalString(value) {
    return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined;
}
function asVerifySpec(value, fallback = { mode: 'change' }) {
    if (!isRecord(value))
        return { ...fallback };
    const mode = typeof value.mode === 'string' ? value.mode : fallback.mode;
    if (!['change', 'image', 'vision', 'none'].includes(mode)) {
        throw new Error(`unsupported verify mode ${JSON.stringify(mode)}`);
    }
    return {
        mode: mode,
        ...(typeof value.prompt === 'string' ? { prompt: value.prompt } : {}),
        ...(typeof value.image === 'string' ? { image: value.image } : {}),
        ...(typeof value.settleMs === 'number' ? { settleMs: value.settleMs } : {}),
        ...(typeof value.timeoutSec === 'number' ? { timeoutSec: value.timeoutSec } : {}),
        ...(typeof value.pollMs === 'number' ? { pollMs: value.pollMs } : {}),
        ...(typeof value.changed === 'boolean' ? { changed: value.changed } : {}),
        ...(typeof value.maxByteDelta === 'number' ? { maxByteDelta: value.maxByteDelta } : {}),
    };
}
function actionFromRecorded(recording, stepInput) {
    if (isRecord(stepInput.action)) {
        const action = stepInput.action;
        if ((action.type === 'click' && !optionalString(action.target)) ||
            (action.type === 'sequence' && hasPointerPress(action.events))) {
            throw new Error('Recorded clicks require an explicit click action with target and optional context. Do not replay fixed pointer presses.');
        }
        return { action };
    }
    const explicit = stepInput.events;
    const range = stepInput.eventRange;
    const seqs = [];
    if (Array.isArray(explicit)) {
        for (const value of explicit) {
            if (typeof value !== 'number' || !Number.isInteger(value))
                throw new Error('events must be integer sequence numbers');
            seqs.push(value);
        }
    }
    else if (Array.isArray(range) && range.length === 2 && typeof range[0] === 'number' && typeof range[1] === 'number') {
        if (!range.every(Number.isSafeInteger) || range[0] < 1 || range[1] - range[0] >= recording.events.length)
            throw new Error('Invalid event range or excluded events');
        for (let seq = range[0]; seq <= range[1]; seq++)
            seqs.push(seq);
    }
    if (seqs.length === 0)
        throw new Error('each generated step needs event sequence numbers or an explicit action');
    const intents = [];
    const events = [];
    for (const seq of seqs) {
        const found = recording.events.find(event => event.seq === seq);
        if (found === undefined)
            throw new Error(`recording has no event ${seq}`);
        events.push(found.event);
        if (found.clickTarget)
            intents.push(found.clickTarget);
    }
    if (hasPointerPress(events)) {
        const target = optionalString(stepInput.target) ?? (intents.length === 1 ? intents[0].target : undefined);
        const context = optionalString(stepInput.context) ?? (intents.length === 1 ? intents[0].context : undefined);
        const presses = events.filter((event) => event[0] === 'mouse_abs' && event[1] > 0);
        const first = presses[0];
        const buttons = events.filter(e => e[0] === 'mouse_abs').map(e => e[1]);
        if (buttons[0] === 0)
            buttons.shift(); // optional hover
        const simple = first && [1, 2, 4].includes(first[1]) && intents.length <= 1 &&
            seqs.every((seq, i) => i === 0 || seq === seqs[i - 1] + 1) &&
            (presses.length === 1 || (presses.length === 2 && (intents.length === 1 || stepInput.count === 2))) &&
            buttons.length === presses.length * 2 && buttons.every((mask, i) => mask === (i % 2 ? 0 : first[1])) &&
            events.every(e => e[0] === 'delay' || (e[0] === 'mouse_abs' && !e[4] && !e[5] &&
                e[2] === first[2] && e[3] === first[3] && (!e[1] || e[1] === first[1])));
        if (!simple || !target)
            throw new Error('Split this range into explicit actions. For each click supply target, context (window/row) and a visual verify. Do not copy recorded coordinates.');
        const button = first[1] === 1 ? 'left' : first[1] === 2 ? 'right' : 'middle';
        return { action: { type: 'click', target, context, button, count: presses.length }, firstSeq: seqs[0], lastSeq: seqs.at(-1) };
    }
    return { action: { type: 'sequence', events }, firstSeq: Math.min(...seqs), lastSeq: Math.max(...seqs) };
}
function findRecordingReference(recording, firstSeq, lastSeq) {
    if (firstSeq === undefined)
        return undefined;
    const step = recording.steps.find(entry => firstSeq >= entry.startSeq && firstSeq <= entry.endSeq);
    const after = recording.events.find(entry => entry.seq === lastSeq)?.after;
    if (after)
        return after;
    if (step?.after !== undefined)
        return step.after;
    if (step?.before !== undefined)
        return step.before;
    const event = recording.events.find(entry => entry.seq === firstSeq);
    return event?.before ?? event?.after;
}
const panelHooks = Symbol('panelHooks');
export function registerTools(deps) {
    const handlers = new Map();
    const { ctx, store, recorder, smart, runner, flows, clientFor } = deps;
    const caller = (exec) => optionalString(exec?.agent?.sessionId) ?? optionalString(exec?.sessionId) ?? optionalString(exec?.agent?.id);
    const recordingId = { type: 'string', description: 'Required during AI smart recording. Use the recordingId from the launch prompt.' };
    const register = (definition) => {
        const execute = definition.execute;
        handlers.set(definition.name, execute);
        ctx.tools.register({
            ...definition,
            async execute(args, exec) {
                return jsonSafe(await execute(args, exec));
            },
        });
    };
    register({
        name: 'kvmflow_device_list',
        description: 'List configured IP-KVM devices for KVMFlow. Tokens are never returned. Use a deviceId in other KVMFlow tools when more than one device exists.',
        parameters: objectSchema({}),
        output: {
            schema: anyObjectSchema(),
            render: (_args, value) => [textBlock(JSON.stringify(value, null, 2))],
        },
        async execute() {
            return {
                dataDir: store.dataDir,
                defaultDeviceId: store.defaultDeviceId() ?? null,
                devices: store.listDevices(),
            };
        },
    });
    register({
        name: 'kvmflow_device_add',
        description: 'Add a Radxa Linkr, GL.iNet GLKVM or Sipeed NanoKVM Pro device. Credentials are stored locally with mode 0600. Use the panel to verify a self-signed device certificate. Use this only when the user asks to configure a device; prefer the KVMFlow panel for editing.',
        parameters: objectSchema({
            driver: { type: 'string', enum: ['linkr', 'glkvm', 'nanokvm'], description: 'Default linkr. GLKVM or NanoKVM Pro requires an HTTPS origin and web password.' },
            fingerprint: { type: 'string', description: 'GLKVM or NanoKVM Pro. SHA-256 certificate pin explicitly verified by the operator.' },
            name: { type: 'string', description: 'Display name, for example "Lab Linkr".' },
            baseUrl: { type: 'string', description: 'Device origin, for example http://192.168.1.100.' },
            token: { type: 'string', description: 'Linkr API access token (sent as Authorization: token ...).' },
            username: { type: 'string', description: 'GLKVM or NanoKVM Pro username (default admin) or Linkr web video account.' },
            password: { type: 'string', description: 'Required for GLKVM or NanoKVM Pro, optional for Linkr video. Prefer entering credentials through Devices.' },
            notes: { type: 'string', description: 'Optional note.' },
        }, ['name', 'baseUrl']),
        output: {
            schema: anyObjectSchema(),
            render: (_args, value) => [textBlock(`Added device ${value.device?.name ?? ''} (${value.device?.id ?? ''}).`)],
        },
        async execute(args) {
            const device = await store.addDevice(args ?? {});
            return { device, defaultDeviceId: store.defaultDeviceId() ?? null };
        },
    });
    register({
        name: 'kvmflow_device_capabilities',
        description: 'Read video protocol, still-image options and hardware-specific input/OCR status. Does not start a video session or send input.',
        parameters: objectSchema({ deviceId: { type: 'string' } }),
        output: { schema: anyObjectSchema(), render: (_args, value) => [textBlock(JSON.stringify(value))] },
        async execute(args) {
            const device = store.getDevice(args?.deviceId);
            return deviceCapabilities(device, clientFor(device));
        },
    });
    register({
        name: 'kvmflow_snapshot',
        description: 'Capture the current screen of the KVM target as a JPEG and show it to you. Use one bounded local wait for transitions. Reuse its final frame to plan the next action. A change, timeout or stable screen does not verify success. A no-signal error means the target is off or HDMI is disconnected.',
        parameters: objectSchema({
            recordingId,
            deviceId: { type: 'string', description: 'Device id; omit for the configured default.' },
            includeImage: { type: 'boolean', description: 'Attach the final JPEG (default true). False returns metadata only.' },
            waitFor: { type: 'string', enum: ['now', 'stable', 'change', 'change_then_stable'], description: 'Sample locally every 300 ms. Compare with the last image in this smart session, otherwise with the first sample.' },
            timeoutMs: { type: 'integer', minimum: 300, maximum: 15000, description: 'Local observation window in ms (default 3600).' },
            forceImage: { type: 'boolean', description: 'Always attach the current image, even when a previous one looks similar.' },
            exact: { type: 'boolean', description: 'Compare exact JPEG bytes only, disabling compression noise tolerance.' },
        }),
        output: {
            schema: IMAGE_OUTPUT_SCHEMA,
            render: (_args, value) => {
                const lines = [
                    `KVM snapshot ${value.width}x${value.height}, ${value.bytes} bytes, sha256 ${value.sha256}.`,
                    ...(value.note === undefined ? [] : [value.note]),
                    `${value.samples} sample(s), changed=${value.changed}, stable=${value.stable}, timedOut=${value.timedOut}. These are not success checks.`,
                    ...(value.duplicate ? [value.nearDuplicate
                            ? 'Likely compression noise. Attachment omitted. Use forceImage=true to inspect small changes.'
                            : 'Same frame as the previous attachment. Use forceImage=true to see it again.'] : []),
                    ...(value.guidance ?? []).map((item) => 'User guidance: ' + item),
                ];
                return value.image === undefined ? [textBlock(lines.join('\n'))] : [textBlock(lines.join('\n')), imageBlock(value.image)];
            },
        },
        async execute(args, exec) {
            const access = smart.agent(args ?? {}, caller(exec), exec?.signal);
            const { device } = access;
            const waitFor = args?.waitFor ?? (access.lastImage ? 'stable' : 'now');
            if (!['now', 'stable', 'change', 'change_then_stable'].includes(waitFor))
                throw new Error('Invalid waitFor mode');
            const timeoutMs = args?.timeoutMs ?? 3600;
            if (!Number.isInteger(timeoutMs) || timeoutMs < 300 || timeoutMs > 15000)
                throw new Error('timeoutMs must be 300..15000');
            const { frame, hash, changed, stable, samples, timedOut } = await observe({
                signal: access.signal, stats: access.stats, waitFor, timeoutMs, reference: access.lastImage, exact: args?.exact === true,
                snapshot: async (signal) => {
                    access.check();
                    return captureFrame(access.stats, () => clientFor(device).snapshot(signal));
                },
                sleep: ms => waitLocally(access.stats, () => delay(ms, undefined, { signal: access.signal })),
            });
            access.check();
            const facts = { ...jpegSize(frame.data), sha256: hash, bytes: frame.data.length };
            const nearDuplicate = !!access.lastImage && hash !== access.lastImage.hash && !changed;
            // New input and expired references always get a fresh look, even for subtle differences.
            const recent = access.lastImage && access.sameInput && Date.now() - access.lastImage.at < RECHECK_MS;
            const duplicate = args?.includeImage !== false && !args?.forceImage && !access.needsImage &&
                (hash === access.lastImage?.hash || (nearDuplicate && !!recent));
            const attach = args?.includeImage !== false && !duplicate;
            const image = attach ? await saveImageValue(ctx, frame.data, `kvmflow-${device.id}-${Date.now()}.jpg`) : undefined;
            access.check();
            if (access.stats && duplicate)
                access.stats.duplicates++;
            if (access.stats && image)
                access.stats.agentImages++;
            const guidance = image ? access.observed({ hash, data: frame.data }) : [];
            return {
                deviceId: device.id, ...facts, capturedAt: frame.capturedAt,
                samples, timedOut, changed, stable, duplicate, nearDuplicate,
                ...(guidance.length ? { guidance } : {}),
                ...(isFullFrame(device.viewMapping) ? {} : {
                    targetArea: device.viewMapping,
                    targetExtent: mappingExtent(device.viewMapping, facts.width, facts.height),
                    note: 'The target screen occupies targetArea of this image; coordinates you measure on the image are converted automatically.',
                }),
                ...(attach && !image ? { note: 'Image attachment service unavailable; metadata only.' } : {}),
                ...(image === undefined ? {} : { image }),
            };
        },
    });
    register({
        name: 'kvmflow_control',
        description: 'Send one ordered batch of USB HID events to the KVM target. Prefer the keyboard, mouse, and text tools; use this for complex sequences and for replaying recorded events. Pointer presses are not allowed here. Use kvmflow_mouse with a target. Each event is a KVMFlow event array: ["keyboard", code, pressed], ["mouse_abs", button, x, y, wheelY, wheelX], ["mouse_rel", button, dx, dy, wheelY, wheelX], ["text", value], or ["delay", milliseconds]. mouse_abs coordinates are raw target-screen absolute values and are NOT converted like kvmflow_mouse.',
        parameters: objectSchema({
            recordingId,
            deviceId: { type: 'string', description: 'Device id; omit for the configured default.' },
            events: { type: 'array', description: 'KVMFlow event arrays in execution order.', items: { type: 'array', items: {} } },
        }, ['events']),
        output: {
            schema: anyObjectSchema(),
            render: (_args, value) => [textBlock(`Sent ${value.sent} HID events to ${value.deviceId}.`)],
        },
        async execute(args, exec) {
            if (!Array.isArray(args?.events) || args.events.length === 0)
                throw new Error('events must be a non-empty array');
            const events = args.events.map((event, index) => validateEvent(event, index));
            if (hasPointerPress(events))
                throw new Error('Use kvmflow_mouse with target and context for clicks. Raw button presses are disabled.');
            const access = smart.agent(args ?? {}, caller(exec), exec?.signal);
            const { device } = access;
            await access.send(events);
            return { deviceId: device.id, sent: events.length };
        },
    });
    register({
        name: 'kvmflow_keyboard',
        description: 'Press one key or a keyboard shortcut on the KVM target. Key names use KeyboardEvent.code (F2, Enter, Escape, ArrowDown, KeyA, Digit1) and common aliases (Esc, Del, Ctrl, Alt, Shift, Win). Example shortcut keys: ["ControlLeft","AltLeft","Delete"].',
        parameters: objectSchema({
            recordingId,
            deviceId: { type: 'string' },
            key: { type: 'string', description: 'Single key to tap. Ignored when keys is provided.' },
            keys: { type: 'array', description: 'Shortcut keys, pressed together in order and released in reverse.', items: { type: 'string' } },
            holdMs: { type: 'number', description: 'Hold duration in milliseconds (default 60 for a tap, 80 for a shortcut).' },
            repeat: { type: 'integer', description: 'Number of taps (single key only, default 1).' },
            intervalMs: { type: 'number', description: 'Delay between repeated taps (default 120).' },
        }),
        output: {
            schema: anyObjectSchema(),
            render: (_args, value) => [textBlock(`Keyboard: ${value.description} (${value.deviceId}).`)],
        },
        async execute(args, exec) {
            const access = smart.agent(args ?? {}, caller(exec), exec?.signal);
            const { device } = access;
            const events = [];
            let description = '';
            if (Array.isArray(args?.keys) && args.keys.length > 0) {
                const codes = args.keys.map((key) => normalizeKey(key));
                const holdMs = Math.max(1, Number(args.holdMs) || 80);
                for (const code of codes)
                    events.push(['keyboard', code, true]);
                events.push(['delay', holdMs]);
                for (const code of [...codes].reverse())
                    events.push(['keyboard', code, false]);
                description = codes.join('+');
            }
            else if (typeof args?.key === 'string' && args.key.trim() !== '') {
                const key = normalizeKey(args.key);
                const holdMs = Math.max(1, Number(args.holdMs) || 60);
                const repeat = Math.max(1, Math.floor(Number(args.repeat) || 1));
                const intervalMs = Math.max(0, Number(args.intervalMs) || 120);
                for (let index = 0; index < repeat; index += 1) {
                    events.push(['keyboard', key, true], ['delay', holdMs], ['keyboard', key, false]);
                    if (index < repeat - 1)
                        events.push(['delay', intervalMs]);
                }
                description = repeat > 1 ? `${key} x${repeat}` : key;
            }
            else {
                throw new Error('provide key or keys');
            }
            exec?.[panelHooks]?.phase?.('send');
            await access.send(events);
            return { deviceId: device.id, description, sent: events.length };
        },
    });
    register({
        name: 'kvmflow_mouse',
        description: 'Click a named, unique visible control, scoped to its window and row. The host locates it and checks the point as needed. Observe after each click. Continue from an open menu to the authorized item. Check its owner. Do not repeat the trigger or an uncertain submission. Only move and scroll use x/y.',
        parameters: objectSchema({
            recordingId,
            deviceId: { type: 'string' },
            action: { type: 'string', enum: ['move', 'click', 'double_click', 'right_click', 'scroll'], description: 'Default click.' },
            navigation: { type: 'boolean', description: 'Opt in for reversible page/menu navigation, active window layout or field focus only. Never for submissions or changes to data or settings.' },
            target: { type: 'string', description: 'Required for clicks. Exact label or distinctive control.' },
            context: { type: 'string', description: 'Window, section, dialog, exact row identity or other required anchors.' },
            x: { type: 'number', description: 'Move/scroll only. Normalized X in [0,1].' },
            y: { type: 'number', description: 'Move/scroll only. Normalized Y in [0,1].' },
            wheelY: { type: 'number', description: 'Vertical scroll amount for action=scroll, -20..20.' },
            wheelX: { type: 'number', description: 'Horizontal scroll amount for action=scroll, -20..20.' },
        }),
        output: {
            schema: anyObjectSchema(),
            render: (_args, value) => [textBlock(`${value.description} on ${value.deviceId}. ${value.attempts ? 'Input sent. Check the resulting screen before continuing.' : ''}`)],
        },
        async execute(args, exec) {
            const action = optionalString(args?.action) ?? 'click';
            if (!['click', 'double_click', 'right_click', 'move', 'scroll'].includes(action))
                throw new Error('Unsupported mouse action');
            const access = smart.agent(args ?? {}, caller(exec), exec?.signal);
            const { device } = access;
            if (action !== 'move' && action !== 'scroll') {
                const navigation = action === 'click' && args?.navigation === true;
                const intent = { target: requireString(args?.target, 'target'), context: optionalString(args?.context) };
                access.requireObservation();
                const { defaultModel, reasoningEffort } = await store.getSettings();
                const options = { signal: access.signal, observation: access.stats, model: defaultModel, reasoningEffort };
                const panel = exec?.[panelHooks];
                const prior = panel?.prior;
                // The proposed point belongs to the image just shown to the planner.
                // groundClick checks a new capture before AND after independent inspection.
                const result = await groundClick({
                    prior, initial: prior && access.lastImage?.hash === prior.hash ? access.lastImage : undefined,
                    intent, navigation, mapping: device.viewMapping, signal: access.signal, guard: access.check,
                    sleep: ms => waitLocally(access.stats, () => delay(ms, undefined, { signal: access.signal })),
                    capture: async () => {
                        const snapshot = await captureFrame(access.stats, () => clientFor(device).snapshot(access.signal));
                        return { data: snapshot.data, hash: sha256(snapshot.data) };
                    },
                    vision: {
                        locate: req => {
                            panel?.phase?.('locate');
                            return locateWithVision(ctx, { ...req, ...options, checkLabel: panel?.surface === 'menu' });
                        },
                        confirmPoint: req => {
                            panel?.phase?.('confirm');
                            return confirmPointWithVision(ctx, { ...req, ...options });
                        },
                    },
                });
                const events = actionEvents({
                    type: 'click', ...result.point, button: action === 'right_click' ? 'right' : 'left',
                    count: action === 'double_click' ? 2 : 1,
                }, device.viewMapping);
                exec?.[panelHooks]?.phase?.('send');
                await access.send(events, { intent: navigation && result.navigation ? { ...intent, navigation: true } : intent, data: result.frame.data });
                return { deviceId: device.id, description: action, attempts: result.attempts, navigation: navigation && result.navigation === true, sent: events.length };
            }
            const x = args?.x, y = args?.y;
            if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || x > 1 || y < 0 || y > 1) {
                throw new Error('Move and scroll require normalized x and y.');
            }
            const { x: tx, y: ty } = frameToTarget(device.viewMapping, x, y);
            const wheelY = action === 'scroll' ? Math.max(-20, Math.min(20, Number(args?.wheelY) || 0)) : 0;
            const wheelX = action === 'scroll' ? Math.max(-20, Math.min(20, Number(args?.wheelX) || 0)) : 0;
            const events = [['mouse_abs', 0, tx, ty, wheelY, wheelX]];
            const description = action;
            await access.send(events);
            return {
                deviceId: device.id,
                description,
                x,
                y,
                ...(isFullFrame(device.viewMapping) ? {} : { targetX: tx, targetY: ty }),
                sent: events.length,
            };
        },
    });
    register({
        name: 'kvmflow_text',
        description: 'Type printable ASCII text into the focused field on the KVM target. The shared text channel does not support non-ASCII characters; use keyboard key codes for shortcuts. Set submit to press Enter afterwards.',
        parameters: objectSchema({
            recordingId,
            deviceId: { type: 'string' },
            text: { type: 'string', description: 'Printable ASCII, Tab, and Enter only.' },
            submit: { type: 'boolean', description: 'Press Enter after typing (default false).' },
        }, ['text']),
        output: {
            schema: anyObjectSchema(),
            render: (_args, value) => [textBlock(`Typed ${value.characters} characters on ${value.deviceId}${value.submitted ? ' and pressed Enter' : ''}.`)],
        },
        async execute(args, exec) {
            const text = String(args?.text ?? '');
            if (text === '')
                throw new Error('text is required');
            const access = smart.agent(args ?? {}, caller(exec), exec?.signal);
            const { device } = access;
            const events = [];
            // The interactive panel sends shorter text chunks with a short pause so
            // long commands survive IME/composition timing on the target. Other
            // callers keep their original batching.
            const interactive = exec?.[panelHooks] !== undefined;
            const chunk = interactive ? 24 : 120;
            for (let index = 0; index < text.length; index += chunk) {
                if (interactive && index > 0)
                    events.push(['delay', 45]);
                events.push(['text', text.slice(index, index + chunk)]);
            }
            // Linkr types the event key by key on the target, so Enter must not be
            // queued right behind a long string or the command submits early.
            if (args?.submit === true) {
                events.push(['delay', Math.min(30_000, 400 + text.length * 60)]);
                events.push(['keyboard', 'Enter', true], ['delay', 60], ['keyboard', 'Enter', false]);
            }
            validateEvent(['text', text.slice(0, 120)], 0);
            exec?.[panelHooks]?.phase?.('send');
            await access.send(events);
            return { deviceId: device.id, characters: text.length, submitted: args?.submit === true };
        },
    });
    register({
        name: 'kvmflow_verify',
        description: 'Capture the KVM screen and ask the KVMFlow settings vision model (DSH default only when following DSH) whether a success condition is satisfied. Use this to validate a screen state before or after an action. Returns PASS/FAIL and a reason; a vision failure is an error, not a silent pass.',
        parameters: objectSchema({
            recordingId,
            deviceId: { type: 'string' },
            final: { type: 'boolean', description: 'Verify the original expected outcome for this smart recording before done.' },
            condition: { type: 'string', description: 'What must be visible on the screen, in concrete visual terms.' },
            context: { type: 'string', description: 'Optional step context for the verifier.' },
        }, ['condition']),
        output: {
            schema: anyObjectSchema(),
            render: (_args, value) => [textBlock(`${value.passed ? 'PASS' : 'FAIL'}: ${value.reason}`)],
        },
        async execute(args, exec) {
            const access = smart.agent(args ?? {}, caller(exec), exec?.signal);
            const { device } = access;
            const condition = args?.final && access.expected ? access.expected : requireString(args?.condition, 'condition');
            access.beginVerification(condition);
            const snapshot = await captureFrame(access.stats, () => clientFor(device).snapshot(access.signal));
            access.check();
            const settings = await store.getSettings();
            const verdict = await verifyWithVision(ctx, {
                model: settings.defaultModel, reasoningEffort: settings.reasoningEffort,
                data: snapshot.data,
                condition,
                signal: access.signal,
                observation: access.stats,
                context: condition === access.expected ? undefined : optionalString(args?.context),
            });
            if (condition === access.expected && verdict.passed && !/^\s*(?:PASS\b|通过(?:\s|$))/i.test(verdict.raw)) {
                throw new Error('Final verification needs an explicit PASS verdict. Verify again.');
            }
            await access.verified(condition, verdict.passed, verdict.reason, snapshot.data, snapshot.capturedAt ?? Date.now());
            const image = access.expected ? undefined : await saveImageValue(ctx, snapshot.data, 'kvmflow-verify.jpg');
            return { passed: verdict.passed, reason: verdict.reason, ...(image === undefined ? {} : { image }) };
        },
    });
    register({
        name: 'kvmflow_record_start',
        description: 'Start a manual recording on the KVM target. Subsequent keyboard, mouse, text, and control actions are stored as HID events with before/after screen captures. Mark human steps with kvmflow_record_mark_step.',
        parameters: objectSchema({
            deviceId: { type: 'string' },
            name: { type: 'string', description: 'Recording name.' },
            description: { type: 'string', description: 'What the recording is meant to demonstrate.' },
        }, ['name']),
        output: {
            schema: anyObjectSchema(),
            render: (_args, value) => [textBlock(`Recording ${value.recording.id} started on ${value.recording.deviceId}.`)],
        },
        async execute(args) {
            const device = store.getDevice(args?.deviceId);
            smart.clearFinished();
            const recording = await recorder.start(device, requireString(args?.name, 'name'), optionalString(args?.description) ?? '');
            return { recording };
        },
    });
    register({
        name: 'kvmflow_record_mark_step',
        description: 'Close the current human step and start the next one at the current event boundary, saving a boundary screenshot. Optionally rename and describe the step.',
        parameters: objectSchema({
            name: { type: 'string', description: 'Step name.' },
            description: { type: 'string', description: 'What this step accomplishes and what the screen should show.' },
            deviceId: { type: 'string', description: 'Device for the boundary screenshot; omit for the configured default.' },
        }, ['name']),
        output: {
            schema: anyObjectSchema(),
            render: (_args, value) => [textBlock(`Marked step "${value.step.name}" (${value.step.id}) at event ${value.step.startSeq}.`)],
        },
        async execute(args) {
            const device = store.getDevice(args?.deviceId);
            if (recorder.current()?.mode === 'ai')
                throw new Error('Use kvmflow_smart_checkin during smart recording.');
            const step = await recorder.markStep(device, requireString(args?.name, 'name'), optionalString(args?.description) ?? '');
            return { step };
        },
    });
    register({
        name: 'kvmflow_record_stop',
        description: 'Stop the active KVMFlow recording and return its event and step counts. Use kvmflow_record_get to inspect the result before generating a workflow.',
        parameters: objectSchema({}),
        output: {
            schema: anyObjectSchema(),
            render: (_args, value) => [textBlock(`Recording ${value.recording.id} stopped with ${value.recording.events.length} events and ${value.recording.steps.length} steps.`)],
        },
        async execute() {
            if (recorder.current()?.mode === 'ai')
                throw new Error('Use kvmflow_smart_checkin during smart recording.');
            const recording = await recorder.stop();
            return { recording };
        },
    });
    register({
        name: 'kvmflow_record_status',
        description: 'Report the active recording, if any, and recent finished recordings.',
        parameters: objectSchema({}),
        output: {
            schema: anyObjectSchema(),
            render: (_args, value) => [textBlock(JSON.stringify(value, null, 2))],
        },
        async execute() {
            const recordings = await store.listRecordings();
            return {
                active: recorder.current() ?? null,
                smartSession: smart.view() ?? null,
                recordings: recordings.slice(0, 10).map(recording => ({
                    id: recording.id,
                    name: recording.name,
                    status: recording.status,
                    eventCount: recording.events.length,
                    stepCount: recording.steps.length,
                    updatedAt: recording.updatedAt,
                })),
            };
        },
    });
    register({
        name: 'kvmflow_record_get',
        description: 'Read compact reviewed steps with original ranges and proposed actions. Use stepId for a proposal. Inspect selected before/after images only if needed. Raw events need includeEvents=true.',
        parameters: objectSchema({
            recordingId: { type: 'string', description: 'Recording id; omit for the active recording.' },
            includeEvents: { type: 'boolean', description: 'Include reviewed HID events only for detailed inspection.' },
            includeImages: { type: 'boolean', description: 'Attach evidence. Defaults to false for reviewed recordings, true for older recordings.' },
            stepIds: { type: 'array', items: { type: 'string' }, description: 'Limit attached images to these reviewed step IDs.' },
        }),
        output: {
            schema: anyObjectSchema(),
            render: (_args, value) => {
                const blocks = [textBlock(JSON.stringify(value.summary))];
                for (const image of value.images ?? [])
                    blocks.push(imageBlock(image));
                return blocks;
            },
        },
        async execute(args) {
            const id = optionalString(args?.recordingId) ?? recorder.current()?.id;
            if (id === undefined)
                throw new Error('no recording id and no active recording');
            const recording = forAuthoring(await store.getRecording(id));
            const images = [];
            const imagePaths = [];
            let mapping;
            try {
                mapping = store.getDevice(recording.deviceId).viewMapping;
            }
            catch {
                mapping = undefined;
            }
            const round4 = (value) => Math.round(value * 10_000) / 10_000;
            const detailed = args?.includeEvents === true;
            const summary = {
                id: recording.id,
                name: recording.name,
                description: recording.description ?? '',
                status: recording.status,
                mode: recording.mode ?? 'manual',
                ...(recording.ai === undefined ? {} : { ai: detailed ? recording.ai : {
                        goal: recording.ai.goal, expected: recording.ai.expected, routeHint: recording.ai.routeHint,
                        guidance: recording.ai.log.filter(entry => entry.kind === 'guidance').map(entry => entry.text),
                    } }),
                eventCount: recording.events.length,
                ...(detailed ? {
                    eventCoordinateSpace: 'target',
                    coordinateNote: 'Raw mouse_abs is target space. The frame point is for review only. Never replay coordinates.',
                } : {}),
                steps: summarizeSteps(recording).map(step => ({
                    activity: step.activity, ...(step.proposal ? { proposal: step.proposal } : {}),
                    id: step.id,
                    name: step.name,
                    description: step.description ?? '',
                    ...(step.source === undefined ? {} : { source: step.source }),
                    startSeq: step.startSeq,
                    endSeq: step.endSeq,
                    before: step.before === undefined ? null : `recordings/${recording.id}/${step.before}`,
                    after: step.after === undefined ? null : `recordings/${recording.id}/${step.after}`,
                })),
                ...(detailed ? { events: recording.events.map(event => ({
                        seq: event.seq,
                        at: event.at,
                        event: event.event,
                        ...(event.clickTarget ? { clickTarget: event.clickTarget } : {}),
                        ...(event.source === undefined ? {} : { source: event.source }),
                        ...(event.event[0] === 'mouse_abs' && typeof event.event[2] === 'number' && typeof event.event[3] === 'number'
                            ? (() => { const point = targetToFrame(mapping, event.event[2], event.event[3]); return { frame: [round4(point.x), round4(point.y)] }; })()
                            : {}),
                        before: event.before === undefined ? null : `recordings/${recording.id}/${event.before}`,
                        after: event.after === undefined ? null : `recordings/${recording.id}/${event.after}`,
                    })) } : {}),
            };
            if (args?.includeImages ?? !recording.review) {
                const selected = Array.isArray(args?.stepIds) ? new Set(args.stepIds) : undefined;
                const shots = [];
                if (!selected && recording.ai?.verification)
                    shots.push(recording.ai.verification.shot);
                for (const step of recording.steps) {
                    if (selected && !selected.has(step.id))
                        continue;
                    if (step.before !== undefined)
                        shots.push(step.before);
                    if (step.after !== undefined)
                        shots.push(step.after);
                }
                if (!selected) {
                    for (const event of recording.events) {
                        if (event.before !== undefined)
                            shots.push(event.before);
                        if (event.after !== undefined)
                            shots.push(event.after);
                    }
                }
                const seen = new Set();
                for (const shot of [...new Set(shots)].slice(0, 48)) {
                    if (images.length >= 12)
                        break;
                    try {
                        const data = await store.readRecordingShot(recording.id, shot);
                        const hash = sha256(data);
                        if (seen.has(hash))
                            continue;
                        seen.add(hash);
                        const image = await saveImageValue(ctx, data, `record-${recording.id}-${shot.split('/').pop()}`);
                        if (image !== undefined) {
                            images.push(image);
                            imagePaths.push(`recordings/${recording.id}/${shot}`);
                        }
                    }
                    catch {
                        // A missing screenshot does not invalidate the event list.
                    }
                }
            }
            return { summary: { ...summary, attachedImages: images.length, imagePaths }, images };
        },
    });
    register({
        name: 'kvmflow_smart_checkin',
        description: 'Report progress in an AI smart recording and receive user guidance. Call with note and step {name, description} at each meaningful stage (description: unique screen title/text after the step, used as workflow verify). Call {status:"blocked", reason:"..."} whenever you are stuck, uncertain, need a decision/input, or an action failed twice; the call waits until the user supplies guidance or takes over and hands back, returning guidance and the resulting control state. Call {status:"done"} only after kvmflow_verify with final=true passes for the original goal; Host stops the recording and returns control "review". Wait for the operator to select key steps in Recordings. Call {status:"failed", reason} if the task cannot be completed.',
        parameters: objectSchema({
            recordingId,
            status: { type: 'string', enum: ['progress', 'blocked', 'done', 'failed', 'workflow'], description: 'Default progress.' },
            note: { type: 'string', description: 'What just happened or what you are about to do.' },
            reason: { type: 'string', description: 'Why you are blocked or failed.' },
            step: {
                type: 'object',
                additionalProperties: false,
                properties: {
                    name: { type: 'string' },
                    description: { type: 'string', description: 'What this step accomplishes and the unique screen text that should appear afterwards.' },
                },
                description: 'Optional step boundary to mark in the recording before continuing.',
            },
            workflowId: { type: 'string', description: 'Generated workflow id when status is workflow.' },
            summary: { type: 'string', description: 'Optional completion summary.' },
        }, ['recordingId']),
        output: {
            schema: anyObjectSchema(),
            render: (_args, value) => {
                const lines = [`smart control: ${value.control ?? value.status ?? 'ok'}`];
                if (value.status !== undefined)
                    lines.push(`status: ${value.status}`);
                if (value.message !== undefined)
                    lines.push(String(value.message));
                if (Array.isArray(value.guidance) && value.guidance.length > 0) {
                    lines.push('User guidance:');
                    for (const item of value.guidance)
                        lines.push(`- ${item}`);
                }
                if (value.workflowId !== undefined)
                    lines.push(`workflowId: ${value.workflowId}`);
                return [textBlock(lines.join('\n'))];
            },
        },
        async execute(args, exec) {
            smart.bind(args?.recordingId, caller(exec));
            return smart.checkin({
                ...(typeof args?.status === 'string' ? { status: args.status } : {}),
                ...(typeof args?.note === 'string' ? { note: args.note } : {}),
                ...(typeof args?.reason === 'string' ? { reason: args.reason } : {}),
                ...(isRecord(args?.step) ? { step: args.step } : {}),
                ...(typeof args?.workflowId === 'string' ? { workflowId: args.workflowId } : {}),
                ...(typeof args?.summary === 'string' ? { summary: args.summary } : {}),
            });
        },
    });
    register({
        name: 'kvmflow_smart_status',
        description: 'Read the active or latest AI smart-recording session, including its status, goal, expected outcome, blocked reason, transcript, pending guidance, and generated workflow id.',
        parameters: objectSchema({}),
        output: {
            schema: anyObjectSchema(),
            render: (_args, value) => [textBlock(JSON.stringify(value, null, 2))],
        },
        async execute() {
            return { session: smart.view() ?? null };
        },
    });
    register({
        name: 'kvmflow_cua_status',
        description: 'Read the background KVM CUA session: status, goal, expected outcome, action count, log tail, model usage. This loop reads full-resolution device frames on the Host and drives the target through the normal recorder; it does not operate the host desktop.',
        parameters: objectSchema({}),
        output: {
            schema: anyObjectSchema(),
            render: (_args, value) => [textBlock(JSON.stringify(value, null, 2))],
        },
        async execute() {
            return { session: deps.cua?.view() ?? null };
        },
    });
    /** A run record trimmed for the model: the latest trace entries instead of the whole history. */
    const runForAgent = (run) => {
        if (run === undefined || run === null)
            return null;
        const trace = (run.trace ?? []).slice(-15).map(entry => ({
            seq: entry.seq,
            node: entry.nodeId,
            type: entry.nodeType,
            status: entry.status,
            port: entry.port,
            target: entry.target,
            reason: entry.reason,
            ...(entry.output === undefined ? {} : { output: entry.output }),
            ...(entry.after === undefined ? {} : { screenshot: entry.after }),
        }));
        return {
            id: run.id,
            workflowId: run.workflowId,
            workflowName: run.workflowName,
            route: run.route,
            status: run.status,
            phase: run.phase,
            ...(run.reason === undefined ? {} : { reason: run.reason }),
            currentNode: run.currentNodeId ?? null,
            ...(run.awaiting === undefined ? {} : { awaiting: { ...run.awaiting, hot: undefined,
                    ...(run.awaiting.hot?.ai === 'pending' ? { aiRepairPending: true } : {}) } }),
            visits: run.visits ?? 0,
            visionCalls: run.visionCalls ?? 0,
            observation: run.observation,
            vars: run.vars ?? {},
            ...(run.outputs === undefined ? {} : { outputs: run.outputs }),
            trace,
            log: run.log.slice(-8).map(entry => `${entry.level}: ${entry.message}`),
        };
    };
    const issueLines = (issues) => issues.length === 0 ? 'No issues.' : issues.map(issue => `- ${issue.severity} ${issue.path}: ${issue.message}`).join('\n');
    register({
        name: 'kvmflow_workflow_list',
        description: 'List KVMFlow workflows (schema v2 graphs) with node counts, branch counts, issue counts, and the BIOS prelude flag.',
        parameters: objectSchema({}),
        output: {
            schema: anyObjectSchema(),
            render: (_args, value) => [textBlock(JSON.stringify(value, null, 2))],
        },
        async execute() {
            return { workflows: await store.listWorkflows() };
        },
    });
    register({
        name: 'kvmflow_flow_catalog',
        description: 'Describe every KVMFlow node type: category, output ports, and config fields. Read this before writing or patching a workflow graph.',
        parameters: objectSchema({}),
        output: {
            schema: anyObjectSchema(),
            render: (_args, value) => [textBlock(value.text)],
        },
        async execute() {
            const nodes = flows.catalog();
            const lines = nodes.map(spec => {
                const ports = spec.dynamicPorts === 'labels'
                    ? (spec.type === 'task' ? 'next, error or <one per label>, unknown, error' : '<one per label>, unknown, error')
                    : spec.dynamicPorts === 'cases'
                        ? '<one per case>, default'
                        : spec.dynamicPorts === 'options'
                            ? '<one per option>'
                            : spec.ports.map((port) => port.name).join(', ') || '(none)';
                const fields = spec.fields.map((field) => `${field.key}${field.required ? '*' : ''}:${field.kind}`).join(', ');
                return `${spec.type} [${spec.category}] ports: ${ports}; config: ${spec.action ? 'the action fields (see below)' : fields || '(none)'}`;
            });
            const text = [
                'Node types (config fields marked * are required):',
                ...lines,
                '',
                'Action node config fields:',
                'task {actions:[{type:"click",target,context,navigation:true}, ...]} executes a fixed order. Intermediate clicks require reversible navigation. A leading key/shortcut requires expect before the next action. Use a visual verify or config {prompt,labels} for result branches including unknown. No nested tasks or raw events.',
                'click {target,context?,navigation?,button?,count?}. Use navigation:true only for reversible, single, left navigation. text {text,target?,context?,selectAll?:"ctrl"|"meta",submit?} focuses and checks a named field. Targeted text needs a visual result. Submit only at the end.',
                'key {key}, shortcut {keys[]}, move {x,y}, scroll {area,until,wheelY,maxScrolls?}, delay {ms}. vision_classify {prompt,labels,fields?,share?:true} returns output.label and optional output.values, and can locate an immediate named click on the same image.',
                'Use x/y only for move and scroll (0..1 of frame, or space: target for raw device space). Never generate raw pointer presses. Fixed clicks require individual operator approval. Named clicks require a visible result in verify ({mode: vision, prompt, timeoutSec} or exact image). A rejected point can be relocated before sending. A click with an uncertain result stops the run. Other actions also accept verify modes none/change, precondition, retry {times, delayMs}, maxVisits.',
                '',
                'Strict runs disable recovery, retry and jumps. Tasks and targeted actions stop on uncertain delivery. Use smartWait for bounded local sampling and optional wait_until.ocrHint for visible readiness text. end.result is success, noop, failure or uncertain. Do not use frame change as proof of success.',
                '',
                'Conditions: {vision: "..."} | {image: "assets/x.jpg", maxByteDelta?} | {change: true} | {expr: "vars.n < 3"} | {all: [...]} | {any: [...]} | {not: {...}}.',
                'Expressions read vars.*, inputs.*, nodes.<id>.output.*, nodes.<id>.visits, last.*, run.visits; functions: len contains startsWith endsWith lower upper trim number string round floor ceil abs min max coalesce.',
                'Any config string may contain {{expression}} templates.',
                '',
                'Document: version: 2, name, start: <node id>, inputs?, vars?, limits? {maxNodeVisits, timeoutSec, maxVisionCalls, autoRecover?, smartWait?, actionSettleMs?}, bios?, nodes: {<id>: {type, name?, config, next: {<port>: <node id>}}}.',
                'Every path should reach an end node {type: end, config: {result: success|failure, reason?, outputs?}}. An unconnected port pauses the run for the operator.',
            ].join('\n');
            return { nodes, text };
        },
    });
    register({
        name: 'kvmflow_workflow_get',
        description: 'Read one workflow: its YAML source, the decorated graph (nodes with ports, edges), and validation issues.',
        parameters: objectSchema({ id: { type: 'string', description: 'Workflow id.' } }, ['id']),
        output: {
            schema: anyObjectSchema(),
            render: (_args, value) => [textBlock(`Workflow ${value.id}: ${value.name}\n\nIssues:\n${issueLines(value.issues)}\n\n${value.yaml}`)],
        },
        async execute(args) {
            const view = await flows.view(requireString(args?.id, 'id'));
            return { id: view.document.id, name: view.document.name, fixed: view.fixed, yaml: view.yaml, issues: view.issues, edges: view.graph.edges };
        },
    });
    register({
        name: 'kvmflow_workflow_save',
        description: 'Validate and save a complete workflow from YAML. Schema v2 graph documents are preferred; a v1 `steps:` list is accepted and upgraded to a linear graph. Saving is refused while the document has errors; warnings are reported. For small edits to an existing workflow, prefer kvmflow_flow_patch.',
        parameters: objectSchema({
            yaml: { type: 'string', description: 'Complete workflow YAML.' },
            id: { type: 'string', description: 'Existing workflow id to overwrite; omit to create a new workflow.' },
        }, ['yaml']),
        output: {
            schema: anyObjectSchema(),
            render: (_args, value) => [textBlock(`Saved workflow ${value.id} (${value.name}), ${value.nodeCount} nodes.\n\nIssues:\n${issueLines(value.issues)}`)],
        },
        async execute(args) {
            const requestedId = optionalString(args?.id);
            const view = await flows.save({ yaml: requireString(args?.yaml, 'yaml'), ...(requestedId === undefined ? {} : { id: requestedId }), strict: true });
            return { id: view.document.id, name: view.document.name, nodeCount: Object.keys(view.document.nodes).length, issues: view.issues, path: view.path, yaml: view.yaml };
        },
    });
    register({
        name: 'kvmflow_flow_patch',
        description: `Edit an existing workflow graph with a batch of operations, applied in order and validated together; nothing is saved if the result has errors. Operations:\n${PATCH_OPS_HELP}`,
        parameters: objectSchema({
            id: { type: 'string', description: 'Workflow id.' },
            ops: {
                type: 'array',
                description: 'Operations, each an object with an `op` field.',
                items: { type: 'object', additionalProperties: true },
            },
        }, ['id', 'ops']),
        output: {
            schema: anyObjectSchema(),
            render: (_args, value) => [textBlock(`Patched ${value.id}; added ${value.added.length === 0 ? 'no nodes' : value.added.join(', ')}.\n\nIssues:\n${issueLines(value.issues)}\n\n${value.yaml}`)],
        },
        async execute(args) {
            if (!Array.isArray(args?.ops))
                throw new Error('ops must be a list');
            const view = await flows.patch(requireString(args?.id, 'id'), args.ops, true);
            return { id: view.document.id, added: view.added, issues: view.issues, yaml: view.yaml };
        },
    });
    register({
        name: 'kvmflow_flow_validate',
        description: 'Check workflow YAML without saving it: structure errors, unreachable nodes, unconnected ports, unbounded cycles.',
        parameters: objectSchema({ yaml: { type: 'string' } }, ['yaml']),
        output: {
            schema: anyObjectSchema(),
            render: (_args, value) => [textBlock(`${value.valid ? 'Valid' : 'Invalid'}${value.upgraded ? ' (v1, will be upgraded)' : ''}.\n${issueLines(value.issues)}`)],
        },
        async execute(args) {
            const result = flows.check({ yaml: requireString(args?.yaml, 'yaml') });
            return { valid: result.document !== undefined && !result.issues.some(issue => issue.severity === 'error'), upgraded: result.upgraded, issues: result.issues };
        },
    });
    register({
        name: 'kvmflow_node_test',
        description: 'Run a single node of a saved workflow against the live KVM target and report the port it would take, its reason, output, and screenshot. Use it to check a vision prompt, a locate target, or a click before wiring the graph. Action nodes really send HID input.',
        parameters: objectSchema({
            workflowId: { type: 'string' },
            nodeId: { type: 'string' },
            deviceId: { type: 'string' },
        }, ['workflowId', 'nodeId']),
        output: {
            schema: anyObjectSchema(),
            render: (_args, value) => [textBlock(`Node ${value.nodeId} → port ${value.port ?? '(none)'}: ${value.reason ?? ''}${value.output === undefined ? '' : `\noutput: ${JSON.stringify(value.output)}`}`)],
        },
        async execute(args) {
            return runner.nodeTest(requireString(args?.workflowId, 'workflowId'), requireString(args?.nodeId, 'nodeId'), optionalString(args?.deviceId));
        },
    });
    register({
        name: 'kvmflow_flow_compose',
        description: 'Combine several saved workflows in a chosen order into one new workflow. Use mode="subflow" to chain subflow nodes (compact, stays linked to child edits) or mode="inline" to flatten every node into one standalone editable graph.',
        parameters: objectSchema({
            name: { type: 'string', description: 'Name for the new composed workflow.' },
            description: { type: 'string' },
            deviceId: { type: 'string' },
            mode: { type: 'string', enum: ['subflow', 'inline'], description: 'subflow (default) or inline.' },
            items: {
                type: 'array',
                description: 'Ordered stages. Each item has workflowId and optional onFailure (pause | continue | abort).',
                items: {
                    type: 'object',
                    additionalProperties: false,
                    required: ['workflowId'],
                    properties: {
                        workflowId: { type: 'string' },
                        onFailure: { type: 'string', enum: ['pause', 'continue', 'abort'] },
                    },
                },
            },
        }, ['name', 'items']),
        output: {
            schema: anyObjectSchema(),
            render: (_args, value) => [textBlock(`Composed workflow ${value.id} (${value.name}, ${value.mode}) with ${value.nodeCount} nodes.\n\nIssues:\n${issueLines(value.issues)}`)],
        },
        async execute(args) {
            if (!Array.isArray(args?.items) || args.items.length === 0)
                throw new Error('items must be a non-empty list');
            const mode = args?.mode === 'inline' ? 'inline' : 'subflow';
            const view = await flows.compose({
                name: requireString(args?.name, 'name'),
                ...(optionalString(args?.description) === undefined ? {} : { description: optionalString(args?.description) }),
                ...(optionalString(args?.deviceId) === undefined ? {} : { deviceId: optionalString(args?.deviceId) }),
                mode,
                items: args.items.map((item) => ({
                    workflowId: requireString(item?.workflowId, 'items[].workflowId'),
                    ...(item?.onFailure === 'pause' || item?.onFailure === 'continue' || item?.onFailure === 'abort' ? { onFailure: item.onFailure } : {}),
                })),
            });
            return { id: view.document.id, name: view.document.name, mode, nodeCount: Object.keys(view.document.nodes).length, issues: view.issues, yaml: view.yaml };
        },
    });
    register({
        name: 'kvmflow_workflow_generate',
        description: 'Build a v2 draft from reviewed key steps. Give each step a proposed stepId, explicit action, or reviewed eventRange. Tasks, targeted fields and clicks need a visual result. Add branches with flow_patch. Use secret inputs for sensitive values.',
        parameters: objectSchema({
            recordingId: { type: 'string' },
            name: { type: 'string' },
            description: { type: 'string' },
            deviceId: { type: 'string' },
            inputs: { type: 'object', additionalProperties: true, description: 'Workflow input declarations by name. Mark sensitive fields type secret. Never set secret defaults.' },
            bios: {
                type: 'object',
                description: 'Optional BIOS prelude: tap hotkey before power-on and wait for the video signal.',
                additionalProperties: false,
                properties: {
                    hotkey: { type: 'string' },
                    intervalMs: { type: 'number' },
                    timeoutSec: { type: 'number' },
                    requireConfirm: { type: 'boolean' },
                },
            },
            steps: {
                type: 'array',
                description: 'Ordered reviewed steps, each {name, stepId, verify:{mode:"vision",prompt}} or {name, action:{type:"task",actions:[...]},verify}. Use a reviewed stepId only when proposal is present. Use observed outcomes. Add state branches separately with flow_patch, retain operator review for uncertain alternatives. Do not run the draft.',
                items: { type: 'object', additionalProperties: true },
            },
        }, ['recordingId', 'name', 'steps']),
        output: {
            schema: anyObjectSchema(),
            render: (_args, value) => [textBlock(`Generated workflow ${value.id} with ${value.nodeCount} nodes.\n\nIssues:\n${issueLines(value.issues)}\n\n${value.yaml}`)],
        },
        async execute(args, exec) {
            const job = exec?.[panelHooks]?.draft;
            const recording = job?.source ?? forAuthoring(await store.getRecording(requireString(args?.recordingId, 'recordingId')));
            if (!Array.isArray(args?.steps) || args.steps.length === 0)
                throw new Error('steps must be a non-empty array');
            const now = Date.now();
            const workflowId = `wf-${now.toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
            const taken = new Set();
            const proposals = new Map(summarizeSteps(recording).map(step => [step.id, step]));
            const inputs = {};
            for (const [key, spec] of Object.entries(args?.inputs ?? {})) {
                if (!isRecord(spec) || !['string', 'boolean', 'number', 'secret'].includes(String(spec.type)))
                    throw new Error('Invalid input declaration.');
                if (spec.type === 'secret' && spec.default !== undefined)
                    throw new Error('Never include secret defaults.');
                inputs[key] = { ...spec };
            }
            const nodes = [];
            for (let index = 0; index < args.steps.length; index += 1) {
                const input = args.steps[index];
                if (!isRecord(input))
                    throw new Error(`steps[${index}] must be an object`);
                const step = typeof input.stepId === 'string' ? proposals.get(input.stepId) : undefined;
                if (input.stepId !== undefined && !step?.proposal)
                    throw new Error('No safe proposal for this step. Inspect the reviewed range and provide an explicit action.');
                if (step && (input.action || input.events || input.eventRange))
                    throw new Error('Use either a reviewed stepId or an explicit action/range.');
                const resolved = step ? { action: step.proposal, firstSeq: step.startSeq, lastSeq: step.endSeq } : actionFromRecorded(recording, input);
                if (step) {
                    const list = resolved.action.type === 'task' ? resolved.action.actions : [resolved.action];
                    for (const item of list)
                        if (item.type === 'text') {
                            const key = /^\{\{inputs\.(value\d+)\}\}$/.exec(item.text)?.[1];
                            if (key)
                                inputs[key] = { type: 'string', description: item.target, ...inputs[key], required: true };
                        }
                }
                let verify = asVerifySpec(input.verify, { mode: 'change', settleMs: 800, timeoutSec: 12 });
                if (resolved.action.type === 'scroll' && resolved.action.until && !input.verify)
                    verify = { mode: 'none' };
                if ((resolved.action.type === 'task' || resolved.action.type === 'click' || (resolved.action.type === 'text' && resolved.action.target)) && verify.mode !== 'vision' && verify.mode !== 'image') {
                    throw new Error(`steps[${index}] needs a visual postcondition (verify.mode vision or image) for its click.`);
                }
                const reference = findRecordingReference(recording, resolved.firstSeq, resolved.lastSeq);
                if (reference !== undefined && verify.mode === 'image' && !verify.image) {
                    try {
                        const data = await store.readRecordingShot(recording.id, reference);
                        const relative = await store.saveWorkflowAsset(workflowId, `step-${index + 1}.jpg`, data);
                        if (verify.mode === 'image' && verify.image === undefined)
                            verify = { ...verify, image: relative };
                    }
                    catch {
                        // Missing evidence does not block workflow authoring.
                    }
                }
                const { type, ...config } = resolved.action;
                let id = typeof input.id === 'string' && /^[A-Za-z][A-Za-z0-9_-]*$/.test(input.id) ? input.id : `step${index + 1}`;
                while (taken.has(id))
                    id = `${id}-x`;
                taken.add(id);
                const strategy = isRecord(input.onFailure) ? input.onFailure.strategy : undefined;
                nodes.push({
                    id,
                    type,
                    name: typeof input.name === 'string' && input.name !== '' ? input.name : step?.name || `Step ${index + 1}`,
                    ...(typeof input.description === 'string' && input.description !== '' ? { description: input.description } : {}),
                    config,
                    ...(input.precondition === undefined ? {} : { precondition: asVerifySpec(input.precondition, { mode: 'none' }) }),
                    verify,
                    ...(strategy === 'retry' ? { retry: { times: Math.max(1, Number(input.onFailure.retries ?? 1)), delayMs: 0 } } : {}),
                });
            }
            const arranged = job?.mode === 'smart' ? await arrange(ctx, job, nodes, inputs) : nodes;
            const { document, issues } = linearFlow({
                prepare: job?.mode === 'standard',
                id: workflowId,
                name: requireString(args?.name, 'name'),
                ...(optionalString(args?.description) === undefined ? {} : { description: optionalString(args?.description) }),
                ...(optionalString(args?.deviceId) === undefined ? {} : { deviceId: optionalString(args?.deviceId) }),
                sourceRecording: recording.id,
                inputs,
                ...(isRecord(args?.bios) ? { bios: args.bios } : {}),
                nodes: arranged,
            });
            if (issues.length > 0)
                throw new Error(issues.map(issue => `${issue.path}: ${issue.message}`).join('; '));
            document.limits.smartWait = true;
            if (job) {
                const latest = await store.getRecording(recording.id);
                job.signal.throwIfAborted();
                if (latest.updatedAt !== recording.updatedAt ||
                    (job.progress.automatic ? !!latest.review : latest.review?.at !== recording.review.at ||
                        JSON.stringify(latest.review?.ids) !== JSON.stringify(recording.review.ids))) {
                    throw new StoreError('STALE_REVIEW', '审阅已改变，请重新生成 / Review changed.');
                }
            }
            const view = await flows.save({ id: workflowId, document: flowToYaml(document), strict: true });
            if (recording.ai && recording.review) {
                await smart.linkDraft(recording.id, view.document.id);
            }
            const checks = Object.values(view.document.nodes).filter(node => node.type === 'vision_classify').length;
            return { id: view.document.id, nodeCount: Object.keys(view.document.nodes).length, checks,
                parameters: Object.keys(view.document.inputs).length, issues: view.issues, yaml: view.yaml };
        },
    });
    register({
        name: 'kvmflow_run_start',
        description: 'Start a KVMFlow run of one workflow graph. With armBios enabled (the default when the workflow declares a BIOS prelude), KVMFlow taps the BIOS hotkey before power-on and waits for the video signal, then walks the graph node by node. Pass startNode to begin in the middle of the graph (for example after a failure or when the target is already partway through). Pass values for the workflow\'s declared inputs. Only one run may be active.',
        parameters: objectSchema({
            workflowId: { type: 'string' },
            deviceId: { type: 'string' },
            strictReplay: { type: 'boolean', description: 'Run a strict trial from the start without self-healing, retries or route overrides. Always enabled for fixed versions.' },
            expected: { type: 'string', description: 'Required final screen condition for a strict trial. A fixed version always uses its approved condition.' },
            armBios: { type: 'boolean', description: 'Run the BIOS prelude when present (default true).' },
            startNode: { type: 'string', description: 'Node id to begin at instead of the workflow start node.' },
            inputs: { type: 'object', additionalProperties: true, description: 'Values for the workflow inputs, by name.' },
        }, ['workflowId']),
        output: {
            schema: anyObjectSchema(),
            render: (_args, value) => [textBlock(`Run ${value.run.id} started for workflow ${value.run.workflowName}; status ${value.run.status}.`)],
        },
        async execute(args) {
            const run = await runner.start(requireString(args?.workflowId, 'workflowId'), optionalString(args?.deviceId), {
                armBios: args?.armBios !== false,
                strictReplay: args?.strictReplay === true, expected: optionalString(args?.expected),
                ...(optionalString(args?.startNode) === undefined ? {} : { startNode: optionalString(args?.startNode) }),
                ...(isRecord(args?.inputs) ? { inputs: args.inputs } : {}),
            });
            return { run: runForAgent(run) };
        },
    });
    register({
        name: 'kvmflow_run_status',
        description: 'Read the active or latest run: status, current node, what it is waiting for (awaiting.actions / routes / options), variables, and the latest node-visit trace with each port and reason.',
        parameters: objectSchema({ runId: { type: 'string', description: 'Run id; omit for the active/latest run.' } }),
        output: {
            schema: anyObjectSchema(),
            render: (_args, value) => [textBlock(JSON.stringify(value, null, 2))],
        },
        async execute(args) {
            const id = optionalString(args?.runId);
            const run = id === undefined ? await runner.latestRun() : await store.getRun(id);
            return { run: runForAgent(run) };
        },
    });
    register({
        name: 'kvmflow_run_control',
        description: 'Control a run. While running: pause or abort. While paused: retry the node, skip along its main path, route through a connected port (port), jump to any node in the workflow (jump + nodeId), choose a human-node option (option), finish the run, resume after a pause, confirm_bios, or abort. Use actions listed in awaiting.actions. For jump, select an id from awaiting.jumpTargets. AI hot repair is panel-only. Never override an ongoing repair or approve a new route.',
        parameters: objectSchema({
            runId: { type: 'string' },
            action: { type: 'string', enum: ['pause', 'resume', 'retry', 'skip', 'continue', 'route', 'choose', 'jump', 'finish', 'abort', 'confirm_bios'] },
            port: { type: 'string', description: 'For route: a port from awaiting.routes.' },
            option: { type: 'string', description: 'For choose: an option name from awaiting.options.' },
            nodeId: { type: 'string', description: 'For jump: target node id.' },
        }, ['runId', 'action']),
        output: {
            schema: anyObjectSchema(),
            render: (_args, value) => [textBlock(`Run ${value.run.id} is now ${value.run.status} (${value.run.phase}).`)],
        },
        async execute(args) {
            if ((runner.activeRun()?.route || runner.activeRun()?.awaiting?.operatorOnly) && !['pause', 'abort'].includes(args?.action))
                throw new Error('Only the operator can answer this pause from the panel.');
            const run = await runner.control(requireString(args?.runId, 'runId'), requireString(args?.action, 'action'), {
                ...(optionalString(args?.port) === undefined ? {} : { port: optionalString(args?.port) }),
                ...(optionalString(args?.option) === undefined ? {} : { option: optionalString(args?.option) }),
                ...(optionalString(args?.nodeId) === undefined ? {} : { nodeId: optionalString(args?.nodeId) }),
            });
            return { run: runForAgent(run) };
        },
    });
    return (name, args, exec) => handlers.get('kvmflow_' + name)(args, { ...exec, [panelHooks]: exec });
}
