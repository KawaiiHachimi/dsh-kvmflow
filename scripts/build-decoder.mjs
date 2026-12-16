// Ship the decoder with the desktop plugin. No node_modules, native addon or network at runtime.
import { build } from 'esbuild';
import { copyFile, mkdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const root = new URL('../', import.meta.url);
const out = new URL('dist/host/', root);
const jpeg = new URL('node_modules/@jsquash/jpeg/', root);
await mkdir(out, { recursive: true });
await build({
  entryPoints: ['jpeg-worker', 'point-worker'].map(name => fileURLToPath(new URL('src/host/' + name + '.ts', root))),
  outdir: fileURLToPath(out),
  bundle: true, platform: 'node', format: 'esm', target: 'es2022', minify: true,
  banner: { js: '// Bundled from @jsquash/jpeg. See jpeg.LICENSE and jpeg.codec.LICENSE.md.' },
});
for (const [source, destination] of [
  ['codec/dec/mozjpeg_dec.wasm', 'mozjpeg_dec.wasm'],
  ['codec/enc/mozjpeg_enc.wasm', 'mozjpeg_enc.wasm'],
  ['LICENSE', 'jpeg.LICENSE'],
  ['codec/LICENSE.codec.md', 'jpeg.codec.LICENSE.md'],
]) await copyFile(new URL(source, jpeg), new URL(destination, out));

await copyFile(new URL('src/host/text-point.swift', root), new URL('text-point.swift', out));
