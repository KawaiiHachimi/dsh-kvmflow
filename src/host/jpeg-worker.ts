/** Decode away from the DSH event loop. Return 4x4 RGB means, never full decoded screens. */
import { readFileSync } from 'node:fs';
import { parentPort } from 'node:worker_threads';
import decode, { init } from '@jsquash/jpeg/decode.js';

const options = {
  noInitialRun: true,
  wasmBinary: readFileSync(new URL('./mozjpeg_dec.wasm', import.meta.url)),
  printErr: () => {},
};
await init(options);

parentPort!.on('message', async ({ bytes, width, height }) => {
  try {
    const image = await decode(bytes);
    if (image.width !== width || image.height !== height) throw new Error('size mismatch');
    const pixels = image.data;
    const means = new Uint8Array(Math.ceil(width / 4) * Math.ceil(height / 4) * 3);
    let dest = 0;
    for (let y = 0; y < height; y += 4) {
      const rows = Math.min(4, height - y);
      for (let x = 0; x < width; x += 4) {
        const cols = Math.min(4, width - x);
        let r = 0, g = 0, b = 0;
        for (let dy = 0; dy < rows; dy++) {
          let pos = ((y + dy) * width + x) * 4;
          for (let dx = 0; dx < cols; dx++, pos += 4) {
            r += pixels[pos];
            g += pixels[pos + 1];
            b += pixels[pos + 2];
          }
        }
        const count = rows * cols;
        means[dest++] = Math.round(r / count);
        means[dest++] = Math.round(g / count);
        means[dest++] = Math.round(b / count);
      }
    }
    parentPort!.postMessage(means, [means.buffer]);
  } catch {
    parentPort!.postMessage(null);
  }
});
