/** Durable KVMFlow state: devices, recordings, YAML workflows, and runs. */
import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { mkdir, readFile, readdir, rm, stat, writeFile, chmod, rename } from 'node:fs/promises';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { parseYaml, dumpYaml, YamlError } from './yaml.js';
import { flowToYaml, looksLikeV1, normalizeFlow, nodeCounts } from './flow/normalize.js';
import { fingerprint, isFixed, strictDocument } from './flow/route.js';
import { upgradeV1 } from './flow/convert.js';
import { analyzeFlow } from './flow/graph.js';
import { secureOrigin, normalizeFingerprint } from './device.js';
import { validateEvent } from './linkr.js';
import { normalizeViewMapping } from './view.js';
import { DEFAULT_SETTINGS } from './types.js';
import { modelFields } from '../shared/models.js';
function modelPreferences(raw, current = {}) {
    const result = {};
    const fields = [['defaultModel', 'reasoningEffort'], ...Object.values(modelFields)];
    for (const [key, effortKey] of fields) {
        const value = raw[key] === undefined ? current[key] : raw[key];
        if (value === 'dsh' && key !== 'defaultModel')
            result[key] = 'dsh';
        else if (isRecord(value) && typeof value.provider === 'string' && value.provider.trim() &&
            typeof value.model === 'string' && value.model.trim()) {
            result[key] = { provider: value.provider.trim(), model: value.model.trim() };
        }
        const changed = JSON.stringify(result[key]) !== JSON.stringify(current[key]);
        const effort = raw[effortKey] === undefined && !changed ? current[effortKey] : raw[effortKey];
        if (typeof effort === 'string' && effort.trim())
            result[effortKey] = effort.trim().slice(0, 32);
        else if (effort === null && effortKey !== 'reasoningEffort')
            result[effortKey] = null;
    }
    return result;
}
function recordingSummaryOf(recording) {
    return {
        id: recording.id,
        name: recording.name,
        status: recording.status,
        eventCount: recording.events.length,
        stepCount: recording.steps.length,
        updatedAt: recording.updatedAt,
        ...(recording.mode === undefined ? {} : { mode: recording.mode }),
        ...(recording.ai?.status === undefined ? {} : { aiStatus: recording.ai.status }),
        ...(recording.origin === undefined ? {} : { origin: recording.origin }),
    };
}
function runSummaryOf(run) {
    return {
        id: run.id,
        workflowId: run.workflowId,
        workflowName: run.workflowName,
        deviceId: run.deviceId,
        status: run.status,
        phase: run.phase,
        ...(run.reason !== undefined ? { reason: run.reason } : {}),
        createdAt: run.createdAt,
        updatedAt: run.updatedAt,
        currentStepIndex: run.currentStepIndex,
        totalSteps: run.steps.length,
    };
}
async function writeStateFile(path, text) {
    const temporary = path + '.' + randomUUID() + '.tmp';
    try {
        await writeFile(temporary, text, { flag: 'wx', mode: 0o600 });
        await rename(temporary, path);
    }
    finally {
        await rm(temporary, { force: true });
    }
}
function newId(prefix) {
    return `${prefix}-${Date.now().toString(36)}-${randomUUID().slice(0, 6)}`;
}
function isRecord(value) {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function asString(value, fallback = '') {
    return typeof value === 'string' ? value : fallback;
}
function asNumber(value, fallback) {
    return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}
function asBoolean(value, fallback) {
    return typeof value === 'boolean' ? value : fallback;
}
/**
 * Coerce a typed device origin into an absolute http(s) base URL.
 *
 * An IP-KVM on a LAN is reached by bare address in practice ("192.168.1.100",
 * "kvm.lan:8080"), and a scheme-less value cannot be used as a URL base, so a
 * missing scheme defaults to http://. A path prefix is preserved because a
 * reverse proxy may serve the device under one.
 * @param raw - value typed by a human or an agent.
 * @returns the normalized origin, or '' when there is no host to keep.
 */
export function normalizeBaseUrl(raw) {
    const text = asString(raw, '').trim();
    if (text === '')
        return '';
    const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `http://${text}`;
    try {
        const url = new URL(withScheme);
        if (url.hostname === '')
            return text;
        const path = url.pathname === '/' ? '' : url.pathname.replace(/\/+$/, '');
        return `${url.protocol}//${url.host}${path}`;
    }
    catch {
        // Let an unusable value reach the store unchanged so the error names it.
        return text;
    }
}
function storedDevice(entry) {
    const driver = entry.driver === 'glkvm' || entry.driver === 'nanokvm' ? entry.driver : 'linkr';
    const secure = driver !== 'linkr';
    return {
        id: asString(entry.id, '') || newId('dev'),
        name: asString(entry.name, 'IP-KVM'),
        driver,
        baseUrl: secure ? secureOrigin(entry.baseUrl) : normalizeBaseUrl(entry.baseUrl),
        token: secure ? '' : asString(entry.token, ''),
        ...(secure ? { fingerprint: normalizeFingerprint(entry.fingerprint), username: asString(entry.username, '') || 'admin' }
            : typeof entry.username === 'string' ? { username: entry.username } : {}),
        ...(typeof entry.password === 'string' ? { password: entry.password } : {}),
        ...(entry.preview === 'video' || entry.preview === 'snapshot' ? { preview: entry.preview } : {}),
        ...(typeof entry.notes === 'string' ? { notes: entry.notes } : {}),
        viewMapping: normalizeViewMapping(entry.viewMapping),
        createdAt: asNumber(entry.createdAt, Date.now()),
        updatedAt: asNumber(entry.updatedAt, Date.now()),
    };
}
function publicDevice(device) {
    const { token: _token, password: _password, ...rest } = device;
    return {
        ...rest,
        hasToken: device.token.length > 0,
        hasWebCredentials: (device.username ?? '').trim() !== '' && (device.password ?? '') !== '',
    };
}
export class StoreError extends Error {
    code;
    constructor(code, message) {
        super(message);
        this.name = 'StoreError';
        this.code = code;
    }
}
/**
 * Resolve the on-disk data root.
 * @param config - plugin configuration.
 * @returns absolute data directory.
 */
export function resolveDataDir(config) {
    if (typeof config.dataDir === 'string' && config.dataDir.trim() !== '') {
        const configured = config.dataDir.trim();
        return isAbsolute(configured) ? configured : resolve(process.cwd(), configured);
    }
    const home = process.env.DSH_HOME?.trim() || join(homedir(), '.dsh');
    return join(home, 'kvmflow');
}
function normalizeVerify(input, fallbackMode) {
    if (input === undefined || input === null)
        return { mode: fallbackMode };
    if (!isRecord(input))
        throw new StoreError('INVALID_WORKFLOW', 'verify/precondition must be a mapping');
    const mode = asString(input.mode, fallbackMode ?? 'change');
    if (!['change', 'image', 'vision', 'none'].includes(mode)) {
        throw new StoreError('INVALID_WORKFLOW', `unsupported verify mode ${JSON.stringify(mode)}`);
    }
    return {
        mode,
        ...(typeof input.prompt === 'string' ? { prompt: input.prompt } : {}),
        ...(typeof input.image === 'string' ? { image: input.image } : {}),
        settleMs: Math.max(0, asNumber(input.settleMs, 800)),
        timeoutSec: Math.max(1, asNumber(input.timeoutSec, 12)),
        pollMs: Math.max(100, asNumber(input.pollMs, 600)),
        ...(typeof input.changed === 'boolean' ? { changed: input.changed } : {}),
        ...(typeof input.maxByteDelta === 'number' ? { maxByteDelta: Math.max(0, input.maxByteDelta) } : {}),
    };
}
function normalizeAction(input) {
    if (!isRecord(input) || typeof input.type !== 'string') {
        throw new StoreError('INVALID_WORKFLOW', 'each step needs an action mapping with a type');
    }
    switch (input.type) {
        case 'key':
            if (typeof input.key !== 'string' || input.key.trim() === '') {
                throw new StoreError('INVALID_WORKFLOW', 'key action requires a non-empty key');
            }
            return {
                type: 'key',
                key: input.key,
                holdMs: Math.max(1, asNumber(input.holdMs, 60)),
                repeat: Math.max(1, Math.floor(asNumber(input.repeat, 1))),
                intervalMs: Math.max(0, asNumber(input.intervalMs, 120)),
            };
        case 'shortcut': {
            if (!Array.isArray(input.keys) || input.keys.length === 0 || input.keys.some(key => typeof key !== 'string')) {
                throw new StoreError('INVALID_WORKFLOW', 'shortcut action requires string keys');
            }
            return { type: 'shortcut', keys: input.keys, holdMs: Math.max(1, asNumber(input.holdMs, 80)) };
        }
        case 'text':
            if (typeof input.text !== 'string')
                throw new StoreError('INVALID_WORKFLOW', 'text action requires text');
            return {
                type: 'text',
                text: input.text,
                submit: asBoolean(input.submit, false),
                chunkSize: Math.max(1, Math.floor(asNumber(input.chunkSize, 120))),
            };
        case 'click': {
            const x = asNumber(input.x, Number.NaN);
            const y = asNumber(input.y, Number.NaN);
            if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || x > 1 || y < 0 || y > 1) {
                throw new StoreError('INVALID_WORKFLOW', 'click action requires normalized x/y between 0 and 1');
            }
            const button = input.button === 'right' ? 'right' : input.button === 'middle' ? 'middle' : 'left';
            return { type: 'click', x, y, button, count: Math.max(1, Math.floor(asNumber(input.count, 1))) };
        }
        case 'move': {
            const x = asNumber(input.x, Number.NaN);
            const y = asNumber(input.y, Number.NaN);
            if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || x > 1 || y < 0 || y > 1) {
                throw new StoreError('INVALID_WORKFLOW', 'move action requires normalized x/y between 0 and 1');
            }
            return { type: 'move', x, y };
        }
        case 'scroll':
            return {
                type: 'scroll',
                x: Math.min(1, Math.max(0, asNumber(input.x, 0.5))),
                y: Math.min(1, Math.max(0, asNumber(input.y, 0.5))),
                wheelY: Math.max(-20, Math.min(20, asNumber(input.wheelY, 0))),
                wheelX: Math.max(-20, Math.min(20, asNumber(input.wheelX, 0))),
            };
        case 'delay':
            return { type: 'delay', ms: Math.max(0, asNumber(input.ms, 500)) };
        case 'sequence': {
            if (!Array.isArray(input.events) || input.events.length === 0) {
                throw new StoreError('INVALID_WORKFLOW', 'sequence action requires a non-empty events array');
            }
            return { type: 'sequence', events: input.events.map((event, index) => validateEvent(event, index)) };
        }
        default:
            throw new StoreError('INVALID_WORKFLOW', `unsupported action type ${JSON.stringify(input.type)}`);
    }
}
function normalizeFailure(input) {
    if (input === undefined || input === null)
        return { strategy: 'pause', retries: 0 };
    if (!isRecord(input))
        throw new StoreError('INVALID_WORKFLOW', 'onFailure must be a mapping');
    const strategy = asString(input.strategy, 'pause');
    if (!['pause', 'retry', 'continue', 'abort'].includes(strategy)) {
        throw new StoreError('INVALID_WORKFLOW', `unsupported onFailure strategy ${JSON.stringify(strategy)}`);
    }
    return {
        strategy: strategy,
        retries: Math.max(0, Math.floor(asNumber(input.retries, 1))),
        ...(typeof input.message === 'string' ? { message: input.message } : {}),
    };
}
function normalizeStep(input, index) {
    if (!isRecord(input))
        throw new StoreError('INVALID_WORKFLOW', `steps[${index}] must be a mapping`);
    const action = normalizeAction(input.action);
    const defaultVerify = action.type === 'delay' ? 'none' : 'change';
    return {
        id: asString(input.id, '') || newId('step'),
        name: asString(input.name, '') || `Step ${index + 1}`,
        ...(typeof input.description === 'string' && input.description !== '' ? { description: input.description } : {}),
        ...(input.precondition !== undefined ? { precondition: normalizeVerify(input.precondition, 'none') } : {}),
        action,
        verify: normalizeVerify(input.verify, defaultVerify),
        onFailure: normalizeFailure(input.onFailure),
    };
}
/**
 * Validate a schema v1 workflow and fill its defaults. Only the upgrade path
 * and the recording generator use this; everything else works on v2 graphs.
 * @param input - parsed YAML value.
 * @param fallbackId - id to use when the document omits one.
 * @returns a complete workflow record.
 */
export function normalizeWorkflow(input, fallbackId = '') {
    if (!isRecord(input))
        throw new StoreError('INVALID_WORKFLOW', 'workflow document must be a mapping');
    if (!Array.isArray(input.steps) || input.steps.length === 0) {
        throw new StoreError('INVALID_WORKFLOW', 'workflow must contain at least one step');
    }
    const now = Date.now();
    const biosInput = isRecord(input.bios) ? input.bios : undefined;
    const steps = input.steps.map((step, index) => normalizeStep(step, index));
    return {
        version: 1,
        id: asString(input.id, '') || fallbackId || newId('wf'),
        name: asString(input.name, '') || 'Untitled workflow',
        ...(typeof input.description === 'string' && input.description !== '' ? { description: input.description } : {}),
        ...(typeof input.deviceId === 'string' && input.deviceId !== '' ? { deviceId: input.deviceId } : {}),
        ...(typeof input.sourceRecording === 'string' && input.sourceRecording !== '' ? { sourceRecording: input.sourceRecording } : {}),
        createdAt: asNumber(input.createdAt, now),
        updatedAt: now,
        ...(biosInput !== undefined ? {
            bios: {
                hotkey: asString(biosInput.hotkey, 'F2') || 'F2',
                intervalMs: Math.max(300, asNumber(biosInput.intervalMs, 1200)),
                timeoutSec: Math.max(5, asNumber(biosInput.timeoutSec, 180)),
                requireConfirm: asBoolean(biosInput.requireConfirm, false),
                settleSec: Math.max(0, asNumber(biosInput.settleSec, 2)),
            },
        } : {}),
        ...(isRecord(input.variables) ? { variables: input.variables } : {}),
        steps,
    };
}
function flowSummary(document, path, upgraded) {
    const counts = nodeCounts(document);
    const issues = analyzeFlow(document);
    return {
        id: document.id,
        name: document.name,
        ...(document.description !== undefined ? { description: document.description } : {}),
        ...(document.deviceId !== undefined ? { deviceId: document.deviceId } : {}),
        stepCount: counts.total,
        version: 2,
        branchCount: counts.branches,
        issueCount: issues.length,
        hasBios: document.bios !== undefined,
        updatedAt: document.updatedAt,
        path,
        ...(upgraded ? { upgradedFrom: 1 } : {}),
    };
}
const FLOW_HEADER = [
    'KVMFlow workflow (schema v2): a graph of nodes.',
    'Each node has a type, a config, and `next` mapping output ports to node ids.',
    'Edit it on the KVMFlow canvas, here, or let the agent patch it with kvmflow_flow_patch.',
].join('\n');
/** One KVMFlow data root with lazy directory creation. */
export class Store {
    config;
    dataDir;
    recordingsDir;
    workflowsDir;
    runsDir;
    tmpDir;
    devices = [];
    recordingCache = new Map();
    recordingSummaryCache = new Map();
    runSummaryCache = new Map();
    workflowCache = new Map();
    constructor(config) {
        this.config = config;
        this.dataDir = resolveDataDir(config);
        this.recordingsDir = join(this.dataDir, 'recordings');
        this.workflowsDir = join(this.dataDir, 'workflows');
        this.runsDir = join(this.dataDir, 'runs');
        this.tmpDir = join(this.dataDir, 'tmp');
    }
    /** Create the data root and load devices synchronously so tools exist after apply returns. */
    initSync() {
        for (const dir of [this.dataDir, this.recordingsDir, this.workflowsDir, this.runsDir, this.tmpDir]) {
            mkdirSync(dir, { recursive: true, mode: 0o700 });
        }
        if (existsSync(this.devicesPath)) {
            try {
                const parsed = JSON.parse(readFileSync(this.devicesPath, 'utf8'));
                if (Array.isArray(parsed)) {
                    this.devices = parsed.filter(isRecord).map(storedDevice);
                }
            }
            catch (error) {
                throw new StoreError('DEVICES_READ_FAILED', `cannot read ${this.devicesPath}: ${error instanceof Error ? error.message : String(error)}`);
            }
        }
        const seed = this.config.device;
        if (this.devices.length === 0 && seed !== undefined && typeof seed.baseUrl === 'string' && typeof seed.token === 'string') {
            const now = Date.now();
            const device = {
                id: newId('dev'),
                name: seed.name ?? 'IP-KVM',
                driver: 'linkr',
                baseUrl: seed.baseUrl,
                token: seed.token,
                ...(seed.username === undefined ? {} : { username: seed.username }),
                ...(seed.password === undefined ? {} : { password: seed.password }),
                ...(seed.notes === undefined ? {} : { notes: seed.notes }),
                createdAt: now,
                updatedAt: now,
            };
            this.devices.push(device);
            writeFileSync(this.devicesPath, `${JSON.stringify(this.devices, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
        }
    }
    /** Create the data root and load devices. */
    async init() {
        for (const dir of [this.dataDir, this.recordingsDir, this.workflowsDir, this.runsDir, this.tmpDir]) {
            await mkdir(dir, { recursive: true, mode: 0o700 });
        }
        await this.loadDevices();
        const seed = this.config.device;
        if (this.devices.length === 0 && seed !== undefined && typeof seed.baseUrl === 'string' && typeof seed.token === 'string') {
            await this.addDevice({
                name: seed.name ?? 'IP-KVM',
                baseUrl: seed.baseUrl,
                token: seed.token,
                username: seed.username,
                password: seed.password,
                notes: seed.notes,
            });
        }
    }
    get devicesPath() {
        return join(this.dataDir, 'devices.json');
    }
    async loadDevices() {
        try {
            const text = await readFile(this.devicesPath, 'utf8');
            const parsed = JSON.parse(text);
            if (!Array.isArray(parsed))
                throw new Error('devices.json must contain an array');
            this.devices = parsed.filter(isRecord).map(storedDevice);
        }
        catch (error) {
            if (error.code === 'ENOENT') {
                this.devices = [];
                return;
            }
            throw new StoreError('DEVICES_READ_FAILED', `cannot read ${this.devicesPath}: ${error instanceof Error ? error.message : String(error)}`);
        }
    }
    async saveDevices() {
        await writeStateFile(this.devicesPath, `${JSON.stringify(this.devices, null, 2)}\n`);
        await chmod(this.devicesPath, 0o600).catch(() => { });
    }
    listDevices() {
        return this.devices.map(publicDevice);
    }
    rawDevices() {
        return this.devices.map(device => ({ ...device }));
    }
    getDevice(id) {
        const resolved = id?.trim() || this.config.defaultDeviceId?.trim() || this.devices[0]?.id;
        const device = this.devices.find(entry => entry.id === resolved);
        if (device === undefined) {
            throw new StoreError('DEVICE_NOT_FOUND', id === undefined || id === '' ? 'no KVM device configured' : `device ${JSON.stringify(id)} not found`);
        }
        return { ...device };
    }
    defaultDeviceId() {
        return this.config.defaultDeviceId?.trim() || this.devices[0]?.id;
    }
    async addDevice(input) {
        if (input.driver !== undefined && !['linkr', 'glkvm', 'nanokvm'].includes(String(input.driver)))
            throw new StoreError('INVALID_DEVICE', 'Unsupported driver');
        const device = storedDevice({ ...input, id: newId('dev'), createdAt: Date.now(), updatedAt: Date.now() });
        if (device.baseUrl === '')
            throw new StoreError('INVALID_DEVICE', 'baseUrl is required');
        device.name = asString(input.name, '').trim() || device.baseUrl;
        device.token = device.token.trim();
        if (device.driver === 'linkr' && !device.token)
            throw new StoreError('INVALID_DEVICE', 'access token is required');
        if (device.driver !== 'linkr') {
            if (!device.password)
                throw new StoreError('INVALID_DEVICE', 'Device password is required');
            if (this.devices.some(other => other.baseUrl === device.baseUrl))
                throw new StoreError('INVALID_DEVICE', 'Device already configured');
        }
        this.devices.push(device);
        await this.saveDevices();
        return publicDevice(device);
    }
    async updateDevice(id, patch) {
        const existing = this.devices.find(entry => entry.id === id);
        if (!existing)
            throw new StoreError('DEVICE_NOT_FOUND', `device ${JSON.stringify(id)} not found`);
        const device = { ...existing };
        if (patch.driver !== undefined && patch.driver !== device.driver)
            throw new StoreError('INVALID_DEVICE', 'Create a new device to change driver');
        if (typeof patch.name === 'string' && patch.name.trim() !== '')
            device.name = patch.name.trim();
        if (typeof patch.baseUrl === 'string' && patch.baseUrl.trim() !== '')
            device.baseUrl = device.driver !== 'linkr' ? secureOrigin(patch.baseUrl) : normalizeBaseUrl(patch.baseUrl);
        if (typeof patch.token === 'string' && patch.token.trim() !== '')
            device.token = patch.token.trim();
        if (typeof patch.username === 'string')
            device.username = patch.username;
        if (typeof patch.password === 'string')
            device.password = patch.password;
        if (device.driver !== 'linkr') {
            device.token = '';
            device.username ||= 'admin';
            if ('fingerprint' in patch)
                device.fingerprint = normalizeFingerprint(patch.fingerprint);
            if ((device.baseUrl !== existing.baseUrl || device.fingerprint !== existing.fingerprint) && !patch.password) {
                throw new StoreError('INVALID_DEVICE', 'Re-enter the device password to change the address or certificate.');
            }
            if (!device.password || this.devices.some(other => other.id !== id && other.baseUrl === device.baseUrl))
                throw new StoreError('INVALID_DEVICE', 'Invalid device credentials or duplicate address');
        }
        if (patch.preview === 'video' || patch.preview === 'snapshot')
            device.preview = patch.preview;
        if (typeof patch.notes === 'string')
            device.notes = patch.notes;
        if ('viewMapping' in patch) {
            const mapping = normalizeViewMapping(patch.viewMapping);
            if (mapping === undefined)
                delete device.viewMapping;
            else
                device.viewMapping = mapping;
        }
        device.updatedAt = Date.now();
        this.devices[this.devices.indexOf(existing)] = device;
        await this.saveDevices();
        return publicDevice(device);
    }
    async removeDevice(id) {
        const before = this.devices.length;
        this.devices = this.devices.filter(entry => entry.id !== id);
        if (this.devices.length === before)
            throw new StoreError('DEVICE_NOT_FOUND', `device ${JSON.stringify(id)} not found`);
        await this.saveDevices();
    }
    recordingDir(id) {
        return join(this.recordingsDir, id);
    }
    async listRecordingFiles() {
        try {
            return (await readdir(this.recordingsDir)).filter(name => name.endsWith('.json')).map(name => name.slice(0, -5));
        }
        catch {
            return [];
        }
    }
    async getRecording(id) {
        const path = join(this.recordingsDir, `${id}.json`);
        try {
            const info = await stat(path);
            const cached = this.recordingCache.get(id);
            if (cached !== undefined && cached.mtimeMs === info.mtimeMs && cached.size === info.size)
                return cached.record;
            const parsed = JSON.parse(await readFile(path, 'utf8'));
            if (!isRecord(parsed))
                throw new Error('recording must be an object');
            const record = parsed;
            this.recordingCache.set(id, { mtimeMs: info.mtimeMs, size: info.size, record });
            this.recordingSummaryCache.set(id, { mtimeMs: info.mtimeMs, size: info.size, summary: recordingSummaryOf(record) });
            return record;
        }
        catch (error) {
            throw new StoreError('RECORDING_NOT_FOUND', `recording ${JSON.stringify(id)} not found: ${error instanceof Error ? error.message : String(error)}`);
        }
    }
    async listRecordings() {
        const files = await this.listRecordingFiles();
        const records = [];
        for (const id of files) {
            try {
                records.push(await this.getRecording(id));
            }
            catch {
                // A partially written or manually removed recording is skipped; the UI
                // lists only complete records.
            }
        }
        for (const id of [...this.recordingCache.keys()]) {
            if (!files.includes(id)) {
                this.recordingCache.delete(id);
                this.recordingSummaryCache.delete(id);
            }
        }
        records.sort((a, b) => b.updatedAt - a.updatedAt);
        return records;
    }
    async saveRecording(recording, options = {}) {
        if (options.keepTimestamp !== true)
            recording.updatedAt = Math.max(Date.now(), recording.updatedAt + 1);
        const dir = this.recordingDir(recording.id);
        await mkdir(join(dir, 'shots'), { recursive: true, mode: 0o700 });
        const path = join(this.recordingsDir, `${recording.id}.json`);
        await writeFile(path, `${JSON.stringify(recording, null, 2)}\n`, 'utf8');
        const info = await stat(path);
        this.recordingCache.set(recording.id, { mtimeMs: info.mtimeMs, size: info.size, record: recording });
        this.recordingSummaryCache.set(recording.id, { mtimeMs: info.mtimeMs, size: info.size, summary: recordingSummaryOf(recording) });
    }
    async deleteRecording(id) {
        this.recordingCache.delete(id);
        this.recordingSummaryCache.delete(id);
        await rm(join(this.recordingsDir, `${id}.json`), { force: true });
        await rm(this.recordingDir(id), { recursive: true, force: true });
    }
    /**
     * Lightweight list for state polling: summaries are cached per file
     * modification and parsed recordings are read again only when a file changes.
     * @param excludeId - skip the active recording, whose live state is already in memory.
     * @returns summaries ordered by most recent update.
     */
    async listRecordingSummaries(excludeId) {
        const allFiles = await this.listRecordingFiles();
        const files = allFiles.filter(id => id !== excludeId);
        const summaries = [];
        for (const id of files) {
            try {
                const info = await stat(join(this.recordingsDir, `${id}.json`));
                const cached = this.recordingSummaryCache.get(id);
                if (cached !== undefined && cached.mtimeMs === info.mtimeMs && cached.size === info.size) {
                    summaries.push(cached.summary);
                    continue;
                }
                const record = await this.getRecording(id);
                summaries.push(recordingSummaryOf(record));
            }
            catch {
                // A partially written or removed recording is skipped.
            }
        }
        const present = new Set(allFiles);
        for (const id of [...this.recordingSummaryCache.keys()]) {
            if (!present.has(id))
                this.recordingSummaryCache.delete(id);
        }
        summaries.sort((a, b) => b.updatedAt - a.updatedAt);
        return summaries;
    }
    recordingShotPath(id, relative) {
        const root = this.recordingDir(id);
        const target = resolve(root, relative);
        if (!target.startsWith(`${resolve(root)}${sep}`))
            throw new StoreError('INVALID_PATH', 'image path escapes the recording directory');
        return target;
    }
    async saveRecordingShot(id, data, tag) {
        const name = `shots/${Date.now().toString(36)}-${tag.replace(/[^a-zA-Z0-9_-]/g, '-').slice(0, 40)}.jpg`;
        const target = this.recordingShotPath(id, name);
        await mkdir(dirname(target), { recursive: true, mode: 0o700 });
        await writeFile(target, data);
        return name;
    }
    async readRecordingShot(id, relative) {
        return readFile(this.recordingShotPath(id, relative));
    }
    /** Draft progress is stored next to the recording evidence, separate from the
     * review/updated timestamps of the recording itself. */
    draftPath(id) {
        if (!/^[A-Za-z0-9_-]+$/.test(id))
            throw new StoreError('INVALID_INPUT', 'Invalid recording id');
        return join(this.recordingDir(id), 'draft.json');
    }
    async readDraftText(id) {
        try {
            return await readFile(this.draftPath(id), 'utf8');
        }
        catch (error) {
            if (error?.code === 'ENOENT')
                return undefined;
            throw error;
        }
    }
    async writeDraftText(id, text) {
        const path = this.draftPath(id);
        await mkdir(this.recordingDir(id), { recursive: true, mode: 0o700 });
        await writeStateFile(path, text);
    }
    fixedPath(id) {
        if (!isFixed(id))
            throw new StoreError('INVALID_INPUT', 'Invalid fixed version ID');
        return join(this.workflowsDir, id + '.json');
    }
    async saveFixed(route, trialId) {
        const id = 'fixed-' + fingerprint(route);
        const path = this.fixedPath(id);
        if (!existsSync(path))
            await writeStateFile(path, JSON.stringify({ route, trialId, publishedAt: Date.now() }));
        await this.readFixed(id);
        return id;
    }
    async readFixed(id) {
        const { route, trialId, publishedAt } = JSON.parse(await readFile(this.fixedPath(id), 'utf8'));
        if (id !== 'fixed-' + fingerprint(route))
            throw new StoreError('INVALID_ROUTE', 'Fixed version integrity check failed');
        const document = strictDocument(route, route.root, id);
        document.updatedAt = publishedAt;
        document.name += ' · ' + id.slice(6, 14);
        return { route, trialId, document };
    }
    workflowPath(id) {
        const safe = id.replace(/[^a-zA-Z0-9._-]/g, '_');
        return join(this.workflowsDir, `${safe}.yaml`);
    }
    workflowAssetDir(id) {
        return join(this.workflowsDir, `${id.replace(/[^a-zA-Z0-9._-]/g, '_')}.assets`);
    }
    async workflowAssetPath(id, relative) {
        const root = this.workflowAssetDir(id);
        const target = resolve(root, relative);
        if (!target.startsWith(`${resolve(root)}${sep}`))
            throw new StoreError('INVALID_PATH', 'workflow asset path escapes the asset directory');
        return target;
    }
    async saveWorkflowAsset(id, name, data) {
        const safe = name.replace(/[^a-zA-Z0-9._-]/g, '_');
        const relative = `assets/${safe}`;
        await this.copyRouteImage(id, relative, data);
        return relative;
    }
    async copyRouteImage(id, relative, data) {
        const target = await this.workflowAssetPath(id, relative);
        await mkdir(dirname(target), { recursive: true, mode: 0o700 });
        await writeFile(target, data, { mode: 0o600 });
    }
    async readWorkflowAsset(id, relative) {
        return readFile(await this.workflowAssetPath(id, relative));
    }
    async readWorkflowYaml(id) {
        try {
            return await readFile(this.workflowPath(id), 'utf8');
        }
        catch (error) {
            throw new StoreError('WORKFLOW_NOT_FOUND', `workflow ${JSON.stringify(id)} not found: ${error instanceof Error ? error.message : String(error)}`);
        }
    }
    /** Path of the canvas coordinates beside a workflow. */
    layoutPath(id) {
        return join(this.workflowsDir, `${id.replace(/[^a-zA-Z0-9._-]/g, '_')}.layout.json`);
    }
    /** Where the original of an upgraded v1 workflow is kept. */
    backupPath(id) {
        return join(this.workflowsDir, '.backup', `${id.replace(/[^a-zA-Z0-9._-]/g, '_')}.v1.yaml`);
    }
    /**
     * Parse YAML text into a graph document without saving it.
     * @param text - YAML source.
     * @param id - id to assign.
     * @returns the document, its normalization problems, and whether it was v1.
     */
    parseFlowText(text, id) {
        let parsed;
        try {
            parsed = parseYaml(text);
        }
        catch (error) {
            throw new StoreError('INVALID_WORKFLOW', error instanceof YamlError ? error.message : `cannot parse workflow: ${String(error)}`);
        }
        if (looksLikeV1(parsed)) {
            // Normalize as v1 first so v1 defaults (a `change` verify on every action,
            // `pause` on failure) survive the upgrade explicitly.
            const legacy = normalizeWorkflow(parsed, id);
            // normalizeWorkflow invents random ids for steps that had none; keep the
            // author's ids and let the upgrade number the rest (step1, step2, …).
            const rawSteps = parsed.steps ?? [];
            legacy.steps = legacy.steps.map((step, index) => {
                const raw = rawSteps[index];
                return { ...step, id: typeof raw?.id === 'string' ? raw.id : '' };
            });
            const { document, issues } = upgradeV1(legacy, { fallbackId: id });
            document.id = id;
            return { document, problems: issues, upgraded: true };
        }
        const { document, issues } = normalizeFlow(parsed, { fallbackId: id });
        document.id = id;
        return { document, problems: issues, upgraded: false };
    }
    /**
     * Load a workflow as a graph. A v1 file is upgraded once: the original goes to
     * `.backup/<id>.v1.yaml` and the v2 document replaces it.
     * @param id - workflow id.
     * @returns the normalized document.
     */
    async loadFlow(id) {
        if (isFixed(id))
            throw new StoreError('FIXED_ROUTE', 'Fixed versions can only run from their approved start. Make a draft to edit, compose or test.');
        const text = await this.readWorkflowYaml(id);
        const { document, problems, upgraded } = this.parseFlowText(text, id);
        if (problems.length > 0) {
            throw new StoreError('INVALID_WORKFLOW', problems.map(problem => `${problem.path}: ${problem.message}`).join('; '));
        }
        if (upgraded) {
            const backup = this.backupPath(id);
            await mkdir(dirname(backup), { recursive: true, mode: 0o700 });
            if (!existsSync(backup))
                await writeFile(backup, text, 'utf8');
            await this.saveFlow(document, { keepTimestamp: true, upgraded: true });
        }
        return document;
    }
    /**
     * Write a graph document as YAML.
     * @param document - normalized document.
     * @param options - keep the updatedAt stamp (upgrades), and mark an upgrade in the summary.
     * @returns the file path.
     */
    async saveFlow(document, options = {}) {
        if (isFixed(document.id))
            throw new StoreError('FIXED_ROUTE', 'Fixed version is read-only. Make a draft to edit.');
        if (options.keepTimestamp !== true)
            document.updatedAt = Date.now();
        const target = this.workflowPath(document.id);
        const value = flowToYaml(document);
        const yaml = dumpYaml({ ...value, createdAt: document.createdAt, updatedAt: document.updatedAt }, FLOW_HEADER);
        await writeStateFile(target, yaml);
        const info = await stat(target);
        this.workflowCache.set(document.id, { mtimeMs: info.mtimeMs, summary: flowSummary(document, target, options.upgraded === true) });
        return target;
    }
    async readLayout(id) {
        try {
            const parsed = JSON.parse(await readFile(this.layoutPath(id), 'utf8'));
            if (!isRecord(parsed) || !isRecord(parsed.nodes))
                return undefined;
            const nodes = {};
            for (const [key, point] of Object.entries(parsed.nodes)) {
                if (isRecord(point) && typeof point.x === 'number' && typeof point.y === 'number' && Number.isFinite(point.x) && Number.isFinite(point.y)) {
                    nodes[key] = { x: Math.round(point.x), y: Math.round(point.y) };
                }
            }
            return { version: typeof parsed.version === 'number' ? parsed.version : 1, nodes };
        }
        catch {
            return undefined;
        }
    }
    async saveLayout(id, layout) {
        const nodes = {};
        for (const [key, point] of Object.entries(layout.nodes ?? {})) {
            if (typeof point?.x === 'number' && typeof point?.y === 'number' && Number.isFinite(point.x) && Number.isFinite(point.y)) {
                nodes[key] = { x: Math.round(point.x), y: Math.round(point.y) };
            }
        }
        await writeStateFile(this.layoutPath(id), `${JSON.stringify({ version: layout.version ?? 1, nodes }, null, 2)}\n`);
    }
    async listWorkflows() {
        let names = [];
        try {
            names = (await readdir(this.workflowsDir)).filter(name => name.endsWith('.yaml') || (name.endsWith('.json') && isFixed(name.slice(0, -5))));
        }
        catch {
            return [];
        }
        const summaries = [];
        for (const name of names) {
            const id = name.slice(0, -5);
            const fixed = isFixed(id);
            const path = fixed ? this.fixedPath(id) : this.workflowPath(id);
            try {
                const info = await stat(path);
                const cached = this.workflowCache.get(id);
                if (cached !== undefined && cached.mtimeMs === info.mtimeMs) {
                    summaries.push(cached.summary);
                    continue;
                }
                const document = fixed ? (await this.readFixed(id)).document : await this.loadFlow(id);
                const fresh = await stat(path);
                const summary = fixed ? { ...flowSummary(document, path, false), fixed } : this.workflowCache.get(id)?.summary ?? flowSummary(document, path, false);
                this.workflowCache.set(id, { mtimeMs: fresh.mtimeMs, summary });
                summaries.push(summary);
            }
            catch (error) {
                summaries.push({
                    id,
                    name: id,
                    stepCount: 0,
                    hasBios: false,
                    updatedAt: 0,
                    path,
                    error: error instanceof Error ? error.message : String(error),
                });
            }
        }
        summaries.sort((a, b) => b.updatedAt - a.updatedAt);
        return summaries;
    }
    async deleteWorkflow(id) {
        this.workflowCache.delete(id);
        await rm(isFixed(id) ? this.fixedPath(id) : this.workflowPath(id), { force: true });
        await rm(this.layoutPath(id), { force: true });
        await rm(this.workflowAssetDir(id), { recursive: true, force: true });
    }
    async saveRun(run) {
        run.updatedAt = Date.now();
        const dir = join(this.runsDir, run.id);
        await mkdir(join(dir, 'shots'), { recursive: true, mode: 0o700 });
        const path = join(this.runsDir, `${run.id}.json`);
        await writeStateFile(path, `${JSON.stringify(run, null, 2)}\n`);
        const info = await stat(path);
        this.runSummaryCache.set(run.id, { mtimeMs: info.mtimeMs, size: info.size, summary: runSummaryOf(run) });
        await mkdir(this.tmpDir, { recursive: true, mode: 0o700 });
    }
    runDir(id) {
        return join(this.runsDir, id);
    }
    /** Legacy pauses can precede the first trace entry. Never substitute another
     * node's screenshot for a missing failure frame. */
    async failureShot(run) {
        const id = run.awaiting?.nodeId;
        if (run.awaiting?.kind !== 'failure' || !id || !/^[A-Za-z][A-Za-z0-9_-]{0,27}$/.test(id) ||
            !/^run-[a-zA-Z0-9_-]+$/.test(run.id) || run.awaiting.actions.includes('resume'))
            return;
        const names = await readdir(join(this.runDir(run.id), 'shots')).catch(() => []);
        const prefix = 'node-' + id + '-';
        const found = names.filter(name => /^[a-z0-9]+-/.test(name) &&
            ['after', 'precondition'].some(tag => name.slice(name.indexOf('-') + 1) === prefix + tag + '.jpg') &&
            parseInt(name, 36) <= run.updatedAt).sort().at(-1);
        return found ? 'runs/' + run.id + '/shots/' + found : undefined;
    }
    async saveRunShot(id, data, tag) {
        const relative = `shots/${Date.now().toString(36)}-${tag.replace(/[^a-zA-Z0-9_-]/g, '-').slice(0, 40)}.jpg`;
        const root = this.runDir(id);
        const target = resolve(root, relative);
        if (!target.startsWith(`${resolve(root)}${sep}`))
            throw new StoreError('INVALID_PATH', 'run image path escaped its directory');
        await mkdir(dirname(target), { recursive: true, mode: 0o700 });
        await writeFile(target, data);
        return relative;
    }
    async getRun(id) {
        try {
            const parsed = JSON.parse(await readFile(join(this.runsDir, `${id}.json`), 'utf8'));
            return parsed;
        }
        catch {
            throw new StoreError('RUN_NOT_FOUND', `run ${JSON.stringify(id)} not found`);
        }
    }
    /** Remove one stored run record and its screenshot directory. */
    async deleteRun(id) {
        const safe = id.trim();
        if (safe === '' || safe.includes('/') || safe.includes('\\') || safe.includes('..')) {
            throw new StoreError('INVALID_PATH', 'invalid run id');
        }
        const root = `${resolve(this.runsDir)}${sep}`;
        const jsonPath = resolve(this.runsDir, `${safe}.json`);
        const dirPath = resolve(this.runsDir, safe);
        if (!jsonPath.startsWith(root) || !dirPath.startsWith(root)) {
            throw new StoreError('INVALID_PATH', 'run path escaped the runs directory');
        }
        await rm(jsonPath, { force: true });
        await rm(dirPath, { recursive: true, force: true });
        this.runSummaryCache.delete(safe);
    }
    /** Remove every stored run except an optional active run id. */
    async clearRuns(excludeId) {
        let entries = [];
        try {
            entries = await readdir(this.runsDir);
        }
        catch {
            return 0;
        }
        const ids = new Set();
        for (const name of entries) {
            const id = name.endsWith('.json') ? name.slice(0, -5) : name;
            if (id !== '' && id !== excludeId)
                ids.add(id);
        }
        for (const id of ids)
            await this.deleteRun(id);
        return ids.size;
    }
    async listRuns(limit = 30) {
        return this.listRunSummaries(limit);
    }
    /**
     * Cached run list for state polling. A run file is re-read only after its
     * modification time or size changes; unchanged history costs one stat per file.
     * @param limit - maximum recent runs.
     * @param excludeId - skip the active run, which the caller supplies from memory.
     */
    async listRunSummaries(limit = 30, excludeId) {
        let names = [];
        try {
            names = (await readdir(this.runsDir)).filter(name => name.endsWith('.json'));
        }
        catch {
            return [];
        }
        const present = new Set(names.map(name => name.slice(0, -5)));
        for (const id of [...this.runSummaryCache.keys()]) {
            if (!present.has(id))
                this.runSummaryCache.delete(id);
        }
        const runs = [];
        for (const name of names.slice(-limit * 2)) {
            const id = name.slice(0, -5);
            if (id === excludeId)
                continue;
            try {
                const path = join(this.runsDir, name);
                const info = await stat(path);
                const cached = this.runSummaryCache.get(id);
                if (cached !== undefined && cached.mtimeMs === info.mtimeMs && cached.size === info.size) {
                    runs.push(cached.summary);
                    continue;
                }
                const run = await this.getRun(id);
                const summary = runSummaryOf(run);
                this.runSummaryCache.set(id, { mtimeMs: info.mtimeMs, size: info.size, summary });
                runs.push(summary);
            }
            catch {
                // Skip an unreadable run file.
            }
        }
        runs.sort((a, b) => b.updatedAt - a.updatedAt);
        return runs.slice(0, limit);
    }
    /** Path of the persisted ASCII text history file (one command per line, like .bash_history). */
    get textHistoryPath() {
        return join(this.dataDir, 'text-history.txt');
    }
    async readTextHistory() {
        try {
            const raw = await readFile(this.textHistoryPath, 'utf8');
            return raw.split('\n').map(line => line.replace(/\r$/, '')).filter(line => line !== '');
        }
        catch {
            return [];
        }
    }
    async writeTextHistory(items) {
        const clean = items
            .map(item => item.replace(/[\r\n]+/g, ' '))
            .filter(item => item !== '')
            .slice(0, 100);
        await writeFile(this.textHistoryPath, clean.length === 0 ? '' : `${clean.join('\n')}\n`, { encoding: 'utf8', mode: 0o600 });
        try {
            await chmod(this.textHistoryPath, 0o600);
        }
        catch {
            // Ignore chmod on filesystems that do not support POSIX modes.
        }
        return clean;
    }
    async addTextHistory(text) {
        const entry = text.replace(/[\r\n]+/g, ' ');
        if (entry === '')
            return this.readTextHistory();
        const current = await this.readTextHistory();
        return this.writeTextHistory([entry, ...current.filter(item => item !== entry)]);
    }
    async removeTextHistory(text) {
        const current = await this.readTextHistory();
        return this.writeTextHistory(current.filter(item => item !== text));
    }
    async clearTextHistory() {
        return this.writeTextHistory([]);
    }
    /** Read a JPEG/PNG below the data root as bytes. */
    async readImage(relativePath) {
        const target = resolve(this.dataDir, relativePath);
        if (!target.startsWith(`${resolve(this.dataDir)}${sep}`)) {
            throw new StoreError('INVALID_PATH', 'image path escapes the KVMFlow data directory');
        }
        if (!/\.(?:jpe?g|png)$/i.test(target))
            throw new StoreError('INVALID_PATH', 'only JPEG and PNG images can be read');
        const info = await stat(target);
        if (!info.isFile())
            throw new StoreError('INVALID_PATH', 'image path is not a file');
        return readFile(target);
    }
    /** Build the snapshot shown by the UI. */
    async state(active = {}) {
        // The active objects are authoritative and already in memory; do not
        // re-parse their files on every poll.
        const recordings = await this.listRecordingSummaries(active.recording?.id);
        if (active.recording !== undefined)
            recordings.push(recordingSummaryOf(active.recording));
        recordings.sort((a, b) => b.updatedAt - a.updatedAt);
        const workflows = await this.listWorkflows();
        const runs = await this.listRunSummaries(30, active.run?.id);
        if (active.run !== undefined)
            runs.push(runSummaryOf(active.run));
        runs.sort((a, b) => b.updatedAt - a.updatedAt);
        return {
            dataDir: this.dataDir,
            devices: this.listDevices(),
            ...(this.defaultDeviceId() !== undefined ? { defaultDeviceId: this.defaultDeviceId() } : {}),
            recordings,
            ...(active.recording !== undefined ? {
                activeRecording: {
                    id: active.recording.id,
                    deviceId: active.recording.deviceId,
                    name: active.recording.name,
                    eventCount: active.recording.events.length,
                    stepCount: active.recording.steps.length,
                    startedAt: active.recording.createdAt,
                    ...(active.recording.mode === undefined ? {} : { mode: active.recording.mode }),
                    ...(active.recording.ai?.status === undefined ? {} : { aiStatus: active.recording.ai.status }),
                    ...(active.recording.origin === undefined ? {} : { origin: active.recording.origin }),
                },
            } : {}),
            controls: {},
            workflows,
            ...(active.run !== undefined ? { activeRun: active.run } : {}),
            recentRuns: runs,
            settings: await this.getSettings(),
        };
    }
    /** Where panel-wide settings are persisted. */
    get settingsPath() {
        return join(this.dataDir, 'settings.json');
    }
    /** Read panel settings, filling defaults. */
    async getSettings() {
        try {
            const raw = JSON.parse(await readFile(this.settingsPath, 'utf8'));
            if (raw !== null && typeof raw === 'object' && !Array.isArray(raw)) {
                return {
                    aiAutoDecide: raw.aiAutoDecide === true,
                    aiAutoRepair: raw.aiAutoRepair !== false,
                    aiDecideAfterSec: clampNumber(raw.aiDecideAfterSec, DEFAULT_SETTINGS.aiDecideAfterSec, 3, 600),
                    ...(raw.nodeStyle === 'tint' || raw.nodeStyle === 'border' ? { nodeStyle: raw.nodeStyle } : {}),
                    ...modelPreferences(raw),
                };
            }
        }
        catch {
            // Missing or unreadable settings fall back to defaults.
        }
        return { ...DEFAULT_SETTINGS };
    }
    /** Persist panel settings. */
    async saveSettings(input) {
        const raw = input !== null && typeof input === 'object' && !Array.isArray(input) ? input : {};
        const current = await this.getSettings();
        const next = {
            aiAutoDecide: typeof raw.aiAutoDecide === 'boolean' ? raw.aiAutoDecide : current.aiAutoDecide,
            aiAutoRepair: typeof raw.aiAutoRepair === 'boolean' ? raw.aiAutoRepair : current.aiAutoRepair,
            aiDecideAfterSec: raw.aiDecideAfterSec === undefined ? current.aiDecideAfterSec : clampNumber(raw.aiDecideAfterSec, current.aiDecideAfterSec, 3, 600),
            ...(current.nodeStyle ? { nodeStyle: current.nodeStyle } : {}),
            ...modelPreferences(raw, current),
        };
        await mkdir(this.dataDir, { recursive: true, mode: 0o700 });
        await writeStateFile(this.settingsPath, JSON.stringify(next, null, 2) + '\n');
        return next;
    }
}
function clampNumber(value, fallback, min, max) {
    const number = typeof value === 'number' ? value : typeof value === 'string' && value.trim() !== '' ? Number(value) : Number.NaN;
    if (!Number.isFinite(number))
        return fallback;
    return Math.min(max, Math.max(min, Math.round(number)));
}
