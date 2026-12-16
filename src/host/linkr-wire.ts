/** Linkr 1.6.0 WebRTC chat packets. Absolute points are target fractions,
 * relative movement uses independent delta fields. */
import { BinaryWriter } from '@bufbuild/protobuf/wire';
import type { LinkrEvent } from './linkr.js';

function keyLabel(code: string) {
  if (/^Key[A-Z]$/.test(code)) return code.slice(-1).toLowerCase();
  if (/^Digit[0-9]$/.test(code)) return code.slice(-1);
  if (code === 'Space') return ' ';
  return code.replace(/^(Control|Shift|Alt|Meta)(Left|Right)$/, '$1');
}

export function linkrPacket(event: LinkrEvent, previousButtons: number): number[] {
  const w = new BinaryWriter();
  if (event[0] === 'keyboard') {
    const [,code,pressed] = event;
    return Array.from(w.uint32(1).uint32(8).bool(pressed).uint32(18).string(keyLabel(code)).uint32(26).string(code).finish());
  }
  if (event[0] !== 'mouse_abs' && event[0] !== 'mouse_rel') throw new Error('Unsupported Linkr live event');
  const [,buttons,x,y,vertical,horizontal] = event;
  const relative = event[0] === 'mouse_rel';
  const kind = vertical || horizontal ? 3 : previousButtons === buttons ? 1 : buttons ? 2 : 4;
  return Array.from(w.uint32(2).uint32(8).int64(kind).uint32(16).int64(buttons)
    .uint32(25).double(relative ? 0 : x).uint32(33).double(relative ? 0 : y)
    .uint32(41).double(relative ? x : 0).uint32(49).double(relative ? y : 0)
    .uint32(56).int64(vertical).uint32(64).int64(horizontal).finish());
}
