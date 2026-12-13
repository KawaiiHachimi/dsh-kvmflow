// Ship the decoder with the desktop plugin. No node_modules, native addon or network at runtime.
import { build } from 'esbuild';
import { copyFile, mkdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const root = new URL('../', import.meta.url);
const out = new URL('dist/host/', root);
const jpeg = new URL('node_modules/@jsquash/jpeg/', root);
await mkdir(out, { recursive: true });
await build({
  entryPoints: [fileURLToPath(new URL('src/host/jpeg-worker.ts', root))],
  outfile: fileURLToPath(new URL('jpeg-worker.js', out)),
  bundle: true, platform: 'node', format: 'esm', target: 'es2022', minify: true,
  banner: { js: '// Bundled from @jsquash/jpeg. See jpeg.LICENSE and jpeg.codec.LICENSE.md.' },
});
for (const [source, destination] of [
  ['codec/dec/mozjpeg_dec.wasm', 'mozjpeg_dec.wasm'],
  ['LICENSE', 'jpeg.LICENSE'],
  ['codec/LICENSE.codec.md', 'jpeg.codec.LICENSE.md'],
]) await copyFile(new URL(source, jpeg), new URL(destination, out));
