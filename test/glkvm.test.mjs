// The synthetic transport has no connection to a real KVM.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GlKvmClient, hidPackets } from '../dist/host/glkvm.js';
import { GlError } from '../dist/host/gl-transport.js';
import { UncertainInput } from '../dist/host/device.js';
import { Store } from '../dist/host/store.js';
import { Recorder } from '../dist/host/recorder.js';
import { SmartRecorder } from '../dist/host/smart.js';
import { handleRpc } from '../dist/host/rpc.js';
import { fakeHost, run } from './support/flow-harness.mjs';

const jpg = Buffer.from([255,216,255,192,0,7,8,0,10,0,20,255,217]);

function setup(t) {
  const dataDir = mkdtempSync(join(tmpdir(), 'kvmflow-gl-'));
  const store = new Store({ dataDir });
  store.initSync();
  const requests = [], inputs = [], sockets = [];
  const hid = { keyboard: { online: true }, mouse: { absolute: true, online: true } };
  const transport = {
    async get(path) {
      requests.push(path);
      if (path === 'hid') return hid;
      if (path === 'upgrade/version') return { model: 'Example', version: 'fixture' };
      if (path === 'streamer') return { features: { h264: true }, streamer: { source: { real_resolution: '1920x1080@60', captured_fps: 60 } } };
      if (path === 'streamer/ocr') return { ocr: { enabled: true, engine: 'rknn' } };
      if (path === 'streamer/snapshot?ocr=true') return 'Example text';
      if (path === 'auth/check') return {};
      throw new Error('Unexpected request');
    },
    async socket(path, protocol) {
      requests.push(path);
      const socket = new EventEmitter();
      sockets.push(socket);
      socket.readyState = 1;
      socket.close = socket.terminate = () => { socket.readyState = 3; socket.emit('close'); };
      socket.send = (payload, complete) => {
        if (protocol === 'janus-protocol') {
          const m = JSON.parse(payload);
          const reply = m.janus === 'message'
            ? m.body.request === 'watch' ? { janus: 'event', jsep: { type: 'offer', sdp: 'fixture SDP' } } : { janus: 'webrtcup' }
            : { janus: 'success', data: { id: m.janus === 'create' ? 123 : 456 } };
          queueMicrotask(() => socket.emit('message', JSON.stringify(reply)));
        } else if (payload[0] === 0) {
          queueMicrotask(() => socket.emit('message', Buffer.from([255]), true));
        } else inputs.push([...payload]);
        complete?.();
      };
      return socket;
    },
    async image(path) { requests.push(path); return jpg; },
    async print(text, check) { check(); inputs.push(text); },
    dispose() {},
  };
  const client = new GlKvmClient(transport);
  const clientFor = () => client;
  const recorder = new Recorder({ store, clientFor });
  const smart = new SmartRecorder({ store, recorder });
  const deps = { store, recorder, smart, clientFor, runner: { activeRun: () => undefined } };
  const rpc = (method, args) => handleRpc(deps, method, args);
  const add = async () => store.addDevice({ driver: 'glkvm', baseUrl: 'comet.invalid', password: 'fixture-only', fingerprint: 'ab'.repeat(32) });
  t.after(() => {
    smart.dispose();
    recorder.dispose();
    client.dispose();
    rmSync(dataDir, { recursive: true, force: true });
  });
  return { store, add, client, transport, rpc, requests, sockets, inputs, hid, dataDir, recorder };
}

test('Linkr and GLKVM coexist after sync and async reload, with independent origins, authentication and mappings', async t => {
  const { store, add, dataDir } = setup(t);
  const first = await store.addDevice({ baseUrl: 'linkr.invalid', token: 'example' });
  const second = await add();
  assert.equal(second.baseUrl, 'https://comet.invalid');
  assert.equal(second.username, 'admin');
  assert.equal(second.hasWebCredentials, true);
  assert.equal(second.hasToken, false);
  assert.equal(second.fingerprint, Array(32).fill('AB').join(':'));
  assert.equal(second.password, undefined);
  assert.equal(second.token, undefined);
  assert.equal(first.driver, 'linkr');
  await assert.rejects(add(), /already configured/);
  await assert.rejects(store.updateDevice(second.id, { baseUrl: 'different.invalid' }), /Re-enter/);
  await assert.rejects(store.updateDevice(second.id, { driver: 'linkr' }), /driver/);
  await assert.rejects(store.addDevice({ driver: 'glkvm', baseUrl: 'http://comet.invalid', password: 'fixture' }), /HTTPS/);
  await assert.rejects(store.addDevice({ driver: 'glkvm', baseUrl: 'other.invalid', password: 'fixture', fingerprint: 'wrong' }), /fingerprint/);
  await store.updateDevice(second.id, { viewMapping: { left: 0.1, top: 0, right: 0.9, bottom: 1 }, preview: 'snapshot' });
  for (const method of ['initSync', 'init']) {
    const next = new Store({ dataDir });
    await next[method]();
    assert.equal(next.defaultDeviceId(), first.id);
    assert.equal(next.getDevice(second.id).driver, 'glkvm');
    assert.equal(next.getDevice(second.id).password, 'fixture-only');
    assert.equal(next.getDevice(second.id).preview, 'snapshot');
    assert.equal(next.getDevice(second.id).viewMapping.left, 0.1);
    assert.equal(next.getDevice(first.id).viewMapping, undefined);
    assert.ok(!JSON.stringify(next.listDevices()).includes('fixture-only'));
  }
  assert.equal(statSync(join(dataDir, 'devices.json')).mode & 0o777, 0o600);
});

test('GLKVM probes do not open HID. Concurrent captures reuse the stream and validate JPEG content', async t => {
  const { client, transport, requests, sockets } = setup(t);
  assert.equal((await client.probe()).authenticated, true);
  assert.deepEqual(requests, ['auth/check']);
  const caps = await client.capabilities();
  assert.equal(caps.ocr, 'rknn');
  assert.equal(caps.source, '1920x1080@60');
  assert.equal(sockets.length, 0);
  await Promise.all([client.snapshot(), client.snapshot(undefined, 960)]);
  assert.equal(sockets.length, 1);
  assert.ok(requests.some(path => path.includes('preview_max_width=960')));
  let tries = 0;
  transport.image = async () => { if (++tries === 1) throw new GlError('HTTP', 'warmup', 503); return jpg; };
  assert.deepEqual((await client.snapshot()).data, jpg);
  transport.image = async () => Buffer.from([0,0,0,1,2,3]);
  await assert.rejects(client.snapshot(), /JPEG/);
  sockets[0].close();
  transport.image = async () => jpg;
  await client.snapshot();
  assert.equal(sockets.length, 2);
});

test('coordinates, click masks, wheel direction, ASCII text, key down and release use the existing target-space tuples', async t => {
  const { client, inputs, hid } = setup(t);
  assert.deepEqual([...hidPackets(['mouse_abs', 0, 0, 1, 0, 0], 0)[0]], [3,128,0,127,255]);
  await client.control([['mouse_abs', 1, 0.5, 0.5, 0, 0], ['mouse_abs', 1, 0.5, 0.5, 0, 0], ['mouse_rel', 0, 0, 0, 0, 0],
    ['keyboard', 'KeyA', true], ['delay', 1], ['keyboard', 'KeyA', false], ['text', 'example'], ['mouse_abs', 0, 0.5, 0.5, 2, -1]]);
  const move = [3,0,0,0,0];
  const left = [...Buffer.from('left')], key = [...Buffer.from('KeyA')];
  assert.deepEqual(inputs, [move, [2,1,...left], move, [2,0,...left], [1,1,...key], [1,0,...key], 'example', move, [5,0,1,254]]);
  hid.mouse.absolute = false;
  await assert.rejects(client.control([['mouse_abs', 1, 0, 0, 0, 0]]), /mode mismatch/);
  await client.control([['mouse_rel', 0, -1, 3, 0, 0]]);
  assert.deepEqual(inputs.at(-1), [4,0,255,3]);
});

test('a dropped control channel invalidates later input already in the queue', async t => {
  const { client, inputs, sockets } = setup(t);
  await client.snapshot();
  const ws = sockets[0];
  ws.send = packet => {
    if (packet[0] === 0) return;
    inputs.push([...packet]);
    queueMicrotask(() => ws.terminate());
  };
  const first = client.control([['delay', 40]]);
  const second = client.control([['text', 'queued']]);
  setTimeout(() => ws.terminate(), 5);
  await Promise.all([assert.rejects(first, UncertainInput), assert.rejects(second, UncertainInput)]);
  assert.equal(inputs.length, 0);
});

test('a mismatched GLKVM certificate is rejected before sending HTTP credentials', async t => {
  const { default: tls } = await import('node:tls');
  const { GlSession } = await import('../dist/host/gl-transport.js');
  let destroyed = false;
  t.mock.method(tls, 'connect', () => {
    const socket = new EventEmitter();
    socket.setTimeout = () => {};
    socket.getPeerCertificate = () => ({ fingerprint256: 'FF'.repeat(32) });
    socket.destroy = () => { destroyed = true; };
    queueMicrotask(() => socket.emit('secureConnect'));
    return socket;
  });
  const session = new GlSession({ driver: 'glkvm', baseUrl: 'https://comet.invalid', fingerprint: 'ab'.repeat(32), password: 'fixture-only' });
  await assert.rejects(session.get('auth/check'), { code: 'CERT_CHANGED' });
  assert.equal(destroyed, true);
  session.dispose();
});
