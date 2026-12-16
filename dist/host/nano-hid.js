import { validateEvent } from './linkr.js';
import { NanoError } from './nano-transport.js';
// USB keyboard usage IDs. NanoKVM Pro prefixes each complete report with
// the websocket message type. Modifiers occupy a bitmap, never a key slot.
const codes = new Map();
function range(start, names) {
    names.forEach((name, i) => codes.set(name, start + i));
}
range(4, Array.from('ABCDEFGHIJKLMNOPQRSTUVWXYZ', c => 'Key' + c));
range(30, Array.from('1234567890', c => 'Digit' + c));
range(40, 'Enter Escape Backspace Tab Space Minus Equal BracketLeft BracketRight Backslash IntlHash Semicolon Quote Backquote Comma Period Slash CapsLock'.split(' '));
range(58, Array.from({ length: 12 }, (_, i) => 'F' + (i + 1)));
range(70, 'PrintScreen ScrollLock Pause Insert Home PageUp Delete End PageDown ArrowRight ArrowLeft ArrowDown ArrowUp NumLock NumpadDivide NumpadMultiply NumpadSubtract NumpadAdd NumpadEnter'.split(' '));
range(89, Array.from('1234567890', c => 'Numpad' + c));
range(99, 'NumpadDecimal IntlBackslash ContextMenu'.split(' '));
range(103, ['NumpadEqual']);
range(104, Array.from({ length: 12 }, (_, i) => 'F' + (i + 13)));
range(224, 'ControlLeft ShiftLeft AltLeft MetaLeft ControlRight ShiftRight AltRight MetaRight'.split(' '));
const printable = new Map();
const rows = [
    ['abcdefghijklmnopqrstuvwxyz1234567890', 'ABCDEFGHIJKLMNOPQRSTUVWXYZ!@#$%^&*()', 4],
    ['-=[]\\', '_+{}|', 45],
    [";'\x60,./", ':"~<>?', 51],
];
for (const [plain, shifted, offset] of rows) {
    for (let i = 0; i < plain.length; i++) {
        printable.set(plain[i], [0, offset + i]);
        printable.set(shifted[i], [2, offset + i]);
    }
}
printable.set(' ', [0, 44]);
printable.set('\t', [0, 43]);
printable.set('\n', [0, 40]);
export const emptyHid = () => ({ keys: new Set() });
export function neutralPointer(packet) {
    const neutral = packet.length === 7 ? Buffer.from(packet) : Buffer.from([2, 0, 0, 0, 0]);
    neutral[1] = neutral[neutral.length - 1] = 0;
    return neutral;
}
function keyboard(keys) {
    const packet = Buffer.alloc(9);
    packet[0] = 1;
    let index = 3;
    for (const code of keys) {
        if (code >= 224)
            packet[1] |= 1 << (code - 224);
        else if (index === 9)
            throw new NanoError('INVALID_KEY', 'NanoKVM supports at most six simultaneous non-modifier keys.');
        else
            packet[index++] = code;
    }
    return packet;
}
/** Preflight a whole batch before dispatch. Input points are in target space
 * already. A neutral relative release must not move an absolute pointer. */
export function nanoReports(events, held) {
    const next = { keys: new Set(held.keys), pointer: held.pointer };
    const packets = [];
    for (const [i, raw] of events.entries()) {
        const e = validateEvent(raw, i);
        if (e[0] === 'delay') {
            packets.push(e[1]);
            continue;
        }
        if (e[0] === 'text') {
            if (next.keys.size)
                throw new NanoError('INVALID_KEY', 'Release held keys before sending text.');
            for (const char of e[1]) {
                const [mod, code] = printable.get(char);
                packets.push(Buffer.from([1, mod, 0, code, 0, 0, 0, 0, 0]), 12, keyboard(next.keys), 8);
            }
            continue;
        }
        if (e[0] === 'keyboard') {
            const key = codes.get(e[1]);
            if (!key)
                throw new NanoError('INVALID_KEY', 'Unsupported NanoKVM keyboard code.');
            if (e[2])
                next.keys.add(key);
            else if (!next.keys.delete(key))
                continue;
            packets.push(keyboard(next.keys));
            continue;
        }
        const [type, buttons, x, y, wheelY, wheelX] = e;
        if (wheelX)
            throw new NanoError('INVALID_EVENT', 'NanoKVM does not support horizontal scrolling.');
        const wheel = -Math.round(wheelY);
        let report;
        if (type === 'mouse_abs') {
            report = Buffer.alloc(7);
            report[0] = 2;
            report[1] = buttons;
            report.writeUInt16LE(Math.round(x * 32767), 2);
            report.writeUInt16LE(Math.round(y * 32767), 4);
            report.writeInt8(wheel, 6);
        }
        else {
            if (!x && !y && !buttons && !wheel) {
                if (next.pointer)
                    packets.push(next.pointer);
                next.pointer = undefined;
                continue;
            }
            if (Math.abs(x) > 127 || Math.abs(y) > 127)
                throw new NanoError('INVALID_EVENT', 'Relative pointer delta exceeds the NanoKVM range.');
            report = Buffer.from([2, buttons, Math.round(x), Math.round(y), wheel]);
        }
        if (next.pointer && next.pointer.length !== report.length)
            throw new NanoError('INVALID_EVENT', 'Release mouse buttons before switching pointer modes.');
        packets.push(report);
        next.pointer = buttons ? neutralPointer(report) : undefined;
    }
    return { packets, next };
}
