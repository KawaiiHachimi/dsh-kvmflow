// Synthetic desktop: the only difference between runs is encoding quality or a small control.
import { readFileSync } from 'node:fs';
import encode, { init } from '@jsquash/jpeg/encode.js';

await init({ wasmBinary: readFileSync(new URL('../../node_modules/@jsquash/jpeg/codec/enc/mozjpeg_enc.wasm', import.meta.url)) });

export async function desktop(quality, { width = 640, height = 360, button = 0, tint = 0 } = {}) {
  const data = new Uint8ClampedArray(width * height * 4).fill(255);
  const rect = (x, y, w, h, color) => {
    for (let row = y; row < y + h; row++) {
      for (let col = x; col < x + w; col++) data.set(color, (row * width + col) * 4);
    }
  };
  rect(0, 0, 146, height, [234 + tint, 239, 246]);
  rect(0, 0, width, 48, [37, 93, 192]);
  for (let y = 72; y < height - 40; y += 39) {
    for (let i = 0; 180 + i * 12 < width - 150; i++) {
      rect(180 + i * 12, y, 1 + i % 7, 6 + i % 9, [28, 40, 53]);
    }
    rect(width - 112, y, 80, 30, [60, 117 + (y === 72 ? button : 0), 189]);
  }
  return new Uint8Array(await encode({ width, height, data }, { quality, progressive: false, trellis_multipass: false }));
}
