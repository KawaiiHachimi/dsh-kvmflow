// Ship the Node WebSocket client alongside the compiled host, without optional native addons.
import { build } from 'esbuild';
import { copyFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
const root = new URL('../', import.meta.url);
await build({
  entryPoints: [fileURLToPath(new URL('node_modules/ws/index.js', root))],
  outfile: fileURLToPath(new URL('dist/host/ws.cjs', root)),
  bundle: true, platform: 'node', format: 'cjs', target: 'es2022', minify: true,
  define: { 'process.env.WS_NO_BUFFER_UTIL': 'true', 'process.env.WS_NO_UTF_8_VALIDATE': 'true' },
  banner: { js: '// Bundled ws. See ws.LICENSE.' },
});
await copyFile(new URL('node_modules/ws/LICENSE', root), new URL('dist/host/ws.LICENSE', root));
