import { build } from 'esbuild';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const { metafile } = await build({
  entryPoints: ['src/host/agent-sdk.ts'], outfile: 'dist/host/agent-sdk.js',
  platform: 'node', format: 'esm', target: 'es2022', bundle: true, minify: true, metafile: true,
  banner: { js: '// DSH session primitives. See agent-sdk.LICENSE.' },
});
const packages = new Set();
for (const [path, info] of Object.entries(metafile.outputs['dist/host/agent-sdk.js'].inputs)) {
  if (!info.bytesInOutput || !path.startsWith('node_modules/')) continue;
  const parts = path.split('/');
  packages.add(parts.slice(0, parts[1].startsWith('@') ? 3 : 2).join('/'));
}
const licenses = [];
for (const dir of [...packages].sort()) {
  const { name, version } = JSON.parse(await readFile(join(dir, 'package.json'), 'utf8'));
  const license = await readFile(join(dir, 'LICENSE'), 'utf8');
  licenses.push(name + ' ' + version + '\n' + license.trim());
}
await writeFile('dist/host/agent-sdk.LICENSE', licenses.join('\n\n') + '\n');

// Keep the protobuf writer independent from the DSH session bundle.
await build({
  entryPoints: ['src/host/linkr-wire.ts'], outfile:'dist/host/linkr-wire.js',
  bundle:true, platform:'node', format:'esm', target:'es2022', minify:true,
  banner:{js:'// @bufbuild/protobuf. See linkr-wire.LICENSE.'},
});
const varint = await readFile('node_modules/@bufbuild/protobuf/dist/esm/wire/varint.js', 'utf8');
const copyright = varint.match(/^(?:\/\/.*\n)+/)?.[0];
if (!copyright?.includes('Google Inc.')) throw new Error('Check the protobuf wire license');
await writeFile('dist/host/linkr-wire.LICENSE', 'Copyright 2021-2026 Buf Technologies, Inc.\n' +
  await readFile('scripts/bufbuild.LICENSE', 'utf8') + '\n' + copyright);
