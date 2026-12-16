// Background KVM "virtual window" CUA-style runner: screenshots come directly
// from the Host, inputs go through the Recorder, and the model never touches
// the host desktop.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../dist/host/store.js';
import { Recorder } from '../dist/host/recorder.js';
import { KvmCuaRunner } from '../dist/host/kvm-cua.js';
import { recordingAgent } from './support/recording-agent.mjs';
import { desktop } from './support/jpeg.mjs';

async function fixture(t, script, { buttons = 3, settings } = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), 'kvmflow-cua-'));
  const store = new Store({ dataDir });
  store.initSync();
  const added = await store.addDevice({ name: 'Remote', baseUrl: 'http://remote.invalid', token: 'fixture' });
  const device = store.getDevice(added.id);
  if (settings) await store.saveSettings(settings);
  const images = await Promise.all([0, 1, 2, 3].map(button => desktop(80, { button })));
  let screenPicture = 0;
  const trace = { controls: [], snapshots: 0 };
  const client = {
    async snapshot() {
      trace.snapshots++;
      const data = images[Math.min(screenPicture, images.length - 1)];
      return { data, capturedAt: Date.now() };
    },
    async control(events, check) {
      check?.();
      trace.controls.push(events);
      // Every input changes the remote screen a little for the next observation.
      screenPicture = (screenPicture + 1) % buttons;
      screenPicture = screenPicture === 0 ? 1 : screenPicture;
    },
  };
  const clientFor = d => { assert.equal(d.id, device.id); return client; };
  const pictures = [];
  const services = {
    attachments: { saveImage: async ({ data }) => { pictures.push(data); return { attachmentId: 'img' + pictures.length, width: 640, height: 360, mediaType: 'image/jpeg', bytes: data.length }; } },
    agentDefaultModel: { currentSelection: () => ({ provider: 'mock', model: 'mock' }) },
    llm: { resolveModelInfo: async () => ({ inputModalities: ['text', 'image'], reasoning: { efforts: [] } }) },
  };
  const native = recordingAgent(script);
  Object.assign(services, native.services);
  const ctx = { get: key => services[key] };
  const recorder = new Recorder({ store, clientFor });
  const cua = new KvmCuaRunner({ ctx, store, recorder, clientFor });
  t.after(() => { cua.dispose(); recorder.dispose(); rmSync(dataDir, { recursive: true, force: true }); });
  const until = async status => {
    for (let i = 0; i < 800; i++) {
      const view = cua.view();
      if (view?.status === status && (status === 'running' || recorder.current() === undefined)) return;
      await new Promise(r => setTimeout(r, 15));
    }
    assert.fail(JSON.stringify({ view: cua.view(), status, controls: trace.controls.length, recording: recorder.current()?.id ?? null }));
  };
  return { cua, recorder, store, device, trace, pictures, images, native, until, ctx, clientFor };
}

test('background KVM CUA sends screenshot-pixel clicks and text through the recorder and finishes the recording', async t => {
  const f = await fixture(t, [
    { action: 'click', x: 320, y: 180 },
    { action: 'type_text', text: 'winget list' },
    { action: 'done', summary: 'Verified on screen' },
  ]);
  const start = await f.cua.start({ deviceId: f.device.id, goal: 'List packages', expected: 'Package list visible' });
  assert.equal(start.status, 'running');
  await f.until('completed');
  const view = f.cua.view();
  assert.equal(view.status, 'completed');
  assert.equal(view.actions, 3);
  assert.equal(view.log.at(-1).kind, 'done');
  // The click is an absolute target-space pointer press, not host input.
  const click = f.trace.controls.find(events => events.some(e => e[0] === 'mouse_abs' && e[1] === 1));
  assert.ok(click, 'a mouse press reached the device client');
  assert.ok(click.some(e => e[0] === 'mouse_abs' && e[1] === 0 && e[2] === 0.5 && e[3] === 0.5), 'click maps 320,180 in a 640x360 frame to the target center');
  const typing = f.trace.controls.find(events => events.some(e => e[0] === 'text'));
  assert.ok(typing.some(e => e[0] === 'text' && e[1] === 'winget list'), 'text goes through the KVM text channel');
  // Screenshots delivered to the model are raw device frames, not browser captures.
  assert.ok(f.pictures.length >= 4, 'each tool result carries a fresh screenshot');
  assert.deepEqual(f.pictures[0], f.images[0], 'the model receives the device JPEG bytes directly');
  assert.equal(f.pictures[0][0], 0xff); assert.equal(f.pictures[0][1], 0xd8);
  // The recorded session is a normal reviewable manual recording.
  const stored = await f.store.getRecording(view.recordingId);
  assert.equal(stored.status, 'stopped');
  assert.ok(stored.events.length >= 3, 'inputs were recorded as events');
  assert.ok(stored.events.some(e => e.event[0] === 'text'), 'recorded the text input');
  assert.deepEqual(f.native.trace.allow, [], 'the host tools are restricted, then only kvm_window is exposed');
});

test('background KVM CUA maps screenshot pixels through the device view mapping', async t => {
  const f = await fixture(t, [
    { action: 'click', x: 320, y: 180 },
    { action: 'done', summary: 'ok' },
  ]);
  await f.store.updateDevice(f.device.id, { viewMapping: { left: 0, top: 0.05, right: 1, bottom: 0.95 } });
  await f.cua.start({ deviceId: f.device.id, goal: 'Click center' });
  await f.until('completed');
  const click = f.trace.controls.find(events => events.some(e => e[0] === 'mouse_abs' && e[1] === 1));
  const down = click.find(e => e[0] === 'mouse_abs' && e[1] === 1);
  assert.ok(Math.abs(down[2] - 0.5) < 1e-6, 'horizontal stays centered');
  assert.ok(Math.abs(down[3] - 0.5) < 1e-6, 'vertical maps the letterboxed band to the target center');
});

test('background KVM CUA rejects invalid coordinates without sending input and reports blocked state', async t => {
  const f = await fixture(t, [
    { action: 'click', x: 5000, y: 10 },
    { action: 'blocked', reason: 'Needs a decision' },
  ]);
  await f.cua.start({ deviceId: f.device.id, goal: 'Try invalid click' });
  await f.until('blocked');
  const view = f.cua.view();
  assert.equal(view.status, 'blocked');
  assert.match(view.blockedReason, /Needs a decision/);
  assert.ok(!f.trace.controls.some(events => events.some(e => e[0] === 'mouse_abs' && e[1] !== 0)), 'no pointer press was sent');
  assert.ok(view.log.some(entry => entry.text.includes('outside the screenshot')), 'the model saw the rejection reason');
  const stored = await f.store.getRecording(view.recordingId);
  assert.equal(stored.status, 'stopped');
});

test('background KVM CUA rejects non-ASCII text without sending it and then reports blocked', async t => {
  const f = await fixture(t, [
    { action: 'type_text', text: '卸载腾讯会议' },
    { action: 'blocked', reason: 'Non-ASCII text needs a human' },
  ]);
  await f.cua.start({ deviceId: f.device.id, goal: 'Type a non-ASCII name' });
  await f.until('blocked');
  assert.equal(f.cua.view().status, 'blocked');
  assert.ok(f.cua.view().log.some(entry => entry.text.includes('无效操作')), 'the model saw why the action was rejected');
  assert.ok(!f.trace.controls.some(events => events.some(e => e[0] === 'text')), 'non-ASCII text was never sent');
});

test('press_key accepts chords like ctrl+c and rejects plain characters so text must use the KVM text channel', async t => {
  const f = await fixture(t, [
    { action: 'press_key', key: 'ctrl+c' },
    { action: 'press_key', key: 'a' },
    { action: 'blocked', reason: 'Text must use type_text' },
  ]);
  await f.cua.start({ deviceId: f.device.id, goal: 'Test keys' });
  await f.until('blocked');
  const chord = f.trace.controls.find(events => events.some(e => e[0] === 'keyboard' && e[1] === 'KeyC'));
  assert.ok(chord, 'ctrl+c was parsed into a real ControlLeft + KeyC chord');
  assert.deepEqual(chord.filter(e => e[0] === 'keyboard').map(e => [e[1], e[2]]), [
    ['ControlLeft', true], ['KeyC', true], ['KeyC', false], ['ControlLeft', false],
  ]);
  assert.ok(!f.trace.controls.some(events => events.length === 1 && events[0][0] === 'keyboard' && events[0][1] === 'KeyA'), 'a bare letter was rejected by press_key');
  assert.ok(f.cua.view().log.some(entry => entry.text.includes('use type_text for the text')), 'the rejection tells the model to use type_text');
});

test('before typing the prompt requires confirming the English input indicator and verifying the text', async t => {
  const f = await fixture(t, [
    { action: 'type_text', text: 'cmd' },
    { action: 'blocked', reason: 'done for test' },
  ]);
  await f.cua.start({ deviceId: f.device.id, goal: 'Open cmd' });
  await f.until('blocked');
  const policy = f.native.trace.section.text;
  assert.match(policy, /INPUT METHOD CHECK/, 'the preset prompt contains the IME check rule');
  assert.match(policy, /KVM text channel/, 'the prompt says text goes through the KVM text channel');
  assert.match(policy, /do not submit/i, 'the prompt forbids submitting garbled text');
  assert.match(policy, /Never use press_key for letters/, 'the prompt steers text entry to type_text');
  // The tool result after typing carries the verification reminder.
  const messages = f.native.trace.inputs;
  assert.match(messages[1], /KVM text channel/, 'the type_text result reminds about the text channel');
});
