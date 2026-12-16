/** One in-memory review image. The top panel retains the full row including
 * its labels. The lower panel magnifies the very same point for inspection. */
import { readFileSync } from 'node:fs';
import { parentPort, workerData } from 'node:worker_threads';
import decode, { init as initDecoder } from '@jsquash/jpeg/decode.js';
import encode, { init as initEncoder } from '@jsquash/jpeg/encode.js';
import { ellipsisCenter, inspectionBand } from './point-geometry.js';

const wasm = (file: string) => ({
  noInitialRun: true, printErr: () => {},
  wasmBinary: readFileSync(new URL(file, import.meta.url)),
});
await initDecoder(wasm('./mozjpeg_dec.wasm'));
await initEncoder(wasm('./mozjpeg_enc.wasm'));
const { bytes, x, y, ellipsis } = workerData;
const image = await decode(bytes);
const width = image.width;
const raw = {x: Math.round(x * (width - 1)), y: Math.round(y * (image.height - 1))};
const refined = ellipsis ? ellipsisCenter(image, raw.x, raw.y) : undefined;
const { x:cx, y:cy } = refined ?? raw;
const { rows: split, outputHeight: height, top: bandTop } = inspectionBand(image.height, cy);
const pixels = new Uint8ClampedArray(width * height * 4);
const original = new Uint32Array(image.data.buffer, image.data.byteOffset, image.width * image.height);
const output = new Uint32Array(pixels.buffer);
function panel(first: number, rows: number, scale: number) {
  const left = Math.max(0, Math.min(width - Math.ceil(width/scale), cx - Math.floor(width/(2*scale))));
  const top = scale === 1 ? bandTop : Math.max(0, Math.min(image.height - Math.ceil(rows/scale), cy - Math.floor(rows/(2*scale))));
  for (let row=0; row<rows; row++) {
    const offset = (top + Math.floor(row/scale)) * width + left;
    const dest = (first + row) * width;
    if (scale === 1) output.set(original.subarray(offset,offset+width),dest);
    else for (let col=0; col<width; col++) output[dest+col] = original[offset+Math.floor(col/scale)];
  }
  const centerX = (cx-left)*scale + Math.floor(scale/2);
  const centerY = (cy-top)*scale + Math.floor(scale/2);
  // Keep the entire central icon exposed. The old seven-pixel gap painted
  // over the outer dots of common menu buttons.
  const arm = 36 * scale;
  for (let d=18*scale; d<=arm; d++) for (const sign of [-1,1]) {
    for (let s=-3; s<=3; s++) {
      const color = Math.abs(s) <= 1 && d > 18*scale && d < arm ? [255,0,48,255] : [255,255,255,255];
      for (const [dx,dy] of [[sign*d,s],[s,sign*d]]) {
        const col = centerX+dx, row = centerY+dy;
        if (col>=0 && col<width && row>=0 && row<rows) pixels.set(color, ((first+row)*width+col)*4);
      }
    }
  }
}
panel(0,split,1);
if (height > split) {
  panel(split+4,height-split-4,3);
  output.fill(0xff808080,split*width,(split+4)*width);
}
const result = await encode(new ImageData(pixels, width, height), { quality: 94, progressive: false, trellis_multipass: false });
parentPort!.postMessage({ result, refined }, [result]);
