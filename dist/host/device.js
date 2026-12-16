import { hardwareFeatures } from '../shared/hardware.js';
export class UncertainInput extends Error {
    before;
    after;
    constructor(message = 'Input delivery is uncertain. Check the target screen before starting again.', before, after) {
        super(message);
        this.before = before;
        this.after = after;
    }
}
export function deviceFeatures(device) {
    return hardwareFeatures(device.driver, !!device.username?.trim() && !!device.password);
}
export async function deviceCapabilities(device, client) {
    const features = deviceFeatures(device);
    const status = await client.capabilities?.();
    return {
        deviceId: device.id, driver: device.driver,
        capabilities: { ...features, ...status, snapshotWidths: status?.preview ? features.snapshotWidths : [] },
    };
}
export function secureOrigin(input) {
    const raw = typeof input === 'string' ? input.trim() : '';
    if (raw) {
        try {
            const url = new URL(raw.includes('://') ? raw : 'https://' + raw);
            if (url.protocol === 'https:' && !url.username && !url.password && url.pathname === '/' && !url.search && !url.hash)
                return url.origin;
        }
        catch { /* report a generic validation error, never echo credentials */ }
    }
    throw new Error('This KVM requires an HTTPS origin without a path or credentials.');
}
export function normalizeFingerprint(value) {
    if (!value)
        return undefined;
    const hex = String(value).replace(/[:\s]/g, '').toUpperCase();
    if (!/^[A-F0-9]{64}$/.test(hex))
        throw new Error('Invalid SHA-256 certificate fingerprint');
    return hex.match(/../g).join(':');
}
