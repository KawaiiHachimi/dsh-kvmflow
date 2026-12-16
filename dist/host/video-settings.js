import { createHash } from 'node:crypto';
import { nanoEdids, validVideoValue, videoPresets } from '../shared/hardware.js';
import { StoreError } from './store.js';
export function validateSetting(settings, key, value) {
    const setting = settings.find(s => s.key === key);
    if (!setting || !validVideoValue(setting, value))
        throw new StoreError('INVALID_INPUT', 'Unsupported video setting or value.');
    return setting.key;
}
export function linkrSettings(quality, edid) {
    return videoPresets.linkr.flatMap(setting => {
        const value = setting.key === 'quality' ? quality : edid;
        return setting.choices.includes(String(value)) || (setting.key === 'edid' && value === 0)
            ? [{ ...setting, current: String(value) }] : [];
    });
}
// The Pro exposes setters only for stream parameters. Do not report the
// panel's last request as current hardware state.
export function nanoSettings(edid) {
    return videoPresets.nanokvm.flatMap(setting => {
        if (setting.key !== 'edid')
            return [setting];
        if (typeof edid !== 'string' || !edid)
            return [];
        return [{ ...setting, current: Object.hasOwn(nanoEdids, edid) ? edid : 'custom' }];
    });
}
export const glKeys = { resolution: 'resolution', fps: 'desired_fps', bitrate: 'h264_bitrate', quality: 'quality', zeroDelay: 'zero_delay' };
// The GLKVM API requires complete EDID bytes. Expose only a preset name
// and stable ID, and resolve that ID from the device again before writing.
export function glEdids(list, current) {
    if (!Array.isArray(list) || typeof current !== 'string')
        return;
    const profiles = new Map();
    const labels = {};
    const normalize = (text) => text.replace(/\s/g, '').toUpperCase();
    const active = normalize(current);
    let selected = active ? 'custom' : 'default';
    for (const row of list.slice(0, 128)) {
        const label = row?.name ?? row?.label ?? row?.title;
        const raw = row?.edid ?? row?.data ?? row?.value;
        if (typeof label !== 'string' || !label.trim() || label.length > 100 || typeof raw !== 'string')
            continue;
        const hex = normalize(raw);
        if (!/^00FFFFFFFFFFFF00[0-9A-F]{240}(?:[0-9A-F]{256})?$/.test(hex))
            continue;
        const id = createHash('sha256').update(hex).digest('hex');
        profiles.set(id, hex);
        labels[id] = label.trim();
        if (active === hex)
            selected = id;
    }
    if (!profiles.size)
        return;
    const setting = { key: 'edid', choices: [...profiles.keys()], current: selected, labels };
    return { setting, profiles };
}
// KVMD models expose different encoders, ranges and available resolutions.
export function glSettings(stream) {
    const { features: f = {}, limits: l = {}, params: p = {} } = stream ?? {};
    const settings = [];
    const range = (key, presets) => {
        const name = glKeys[key], limits = l[name], current = p[name];
        if (!Number.isInteger(current) || !Number.isInteger(limits?.min) || !Number.isInteger(limits?.max))
            return;
        const choices = [...new Set([...presets, current, limits.min, limits.max])]
            .filter(v => v >= 0 && v >= limits.min && v <= limits.max).sort((a, b) => a - b).map(String);
        if (choices.length > 1)
            settings.push({ key, choices, current: String(current), range: { min: limits.min, max: limits.max } });
    };
    if (f.resolution && Array.isArray(l.available_resolutions) && typeof p.resolution === 'string') {
        const choices = l.available_resolutions.filter((r) => typeof r === 'string' && /^\d{2,5}x\d{2,5}$/.test(r));
        if (choices.length)
            settings.push({ key: 'resolution', choices, current: p.resolution });
    }
    range('fps', [15, 24, 30, 45, 60, 90, 120]);
    if (f.h264)
        range('bitrate', [1000, 2000, 4000, 8000, 12000, 16000, 24000]);
    if (f.quality && Number.isInteger(p.quality) && stream?.streamer?.encoder?.quality !== 0)
        settings.push({ key: 'quality', choices: ['50', '60', '70', '80', '90', '100'], current: String(p.quality), range: { min: 5, max: 100 } });
    if (f.zero_delay && typeof p.zero_delay === 'boolean')
        settings.push({ key: 'zeroDelay', choices: ['true', 'false'], current: String(p.zero_delay) });
    return settings;
}
