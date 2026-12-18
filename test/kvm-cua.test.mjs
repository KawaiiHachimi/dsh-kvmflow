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
import { keySteps, summarizeSteps } from '../dist/host/review.js';
import { analyzeSteps } from '../dist/host/draft-progress.js';
import { recordingAgent } from './support/recording-agent.mjs';
import { desktop } from './support/jpeg.mjs';

async function fixture(t, script, { buttons = 3, settings, snapshot, control } = {}) {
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
    async snapshot(signal) {
      trace.snapshots++;
      if (snapshot) {
        const custom = await snapshot({ signal, trace, picture: screenPicture, images });
        if (custom !== undefined) return custom;
      }
      const data = images[Math.min(screenPicture, images.length - 1)];
      return { data, capturedAt: Date.now() };
    },
    async control(events, check) {
      check?.();
      trace.controls.push(events);
      if (control) await control({ events, trace, images });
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

test('CUA records versioned semantics, reuses its real frames and turns gestures into reviewed proposals', async t => {
  const command = 'winget list --source winget';
  const f = await fixture(t, [
    { action: 'click', x: 320, y: 180, target: 'Settings', context: 'Start menu', intent: 'Open Settings', navigation: true, kind: 'demonstration' },
    { action: 'type_text', text: command, target: 'Search box', context: 'Start menu', intent: 'Search packages', observed: 'Start menu is open with Settings highlighted' },
    { action: 'press_key', key: 'ctrl+a', intent: 'Select all', observed: 'Search box contains the command' },
    { action: 'press_key', key: 'Enter', intent: 'Run search', observed: 'Search box is still focused' },
    { action: 'done', summary: 'Verified on target', observed: 'Package results are visible' },
  ]);
  await f.cua.start({ deviceId: f.device.id, goal: 'Search packages', expected: 'Package list visible' });
  await f.until('completed');
  const view = f.cua.view();
  assert.equal(view.status, 'completed');
  const stored = await f.store.getRecording(view.recordingId);
  assert.equal(stored.origin, 'kvm-cua');
  assert.equal(stored.mode, 'manual');
  assert.equal(stored.reviewRequired, true);
  assert.equal(stored.steps.length, 4);
  assert.deepEqual(stored.steps.map(step => step.semantic?.action), ['click', 'type_text', 'press_key', 'press_key']);
  for (const step of stored.steps) {
    assert.equal(step.semantic.version, 1);
    assert.equal(step.source, 'ai');
    assert.equal(step.semantic.kind, 'demonstration');
  }
  assert.ok(stored.events.every(entry => entry.clickTarget === undefined), 'CUA stores targets only as semantic hints, never as verified clickTarget');
  assert.equal(stored.steps[0].semantic.target, 'Settings');
  assert.equal(stored.steps[0].semantic.context, 'Start menu');
  assert.equal(stored.steps[0].semantic.navigation, true);

  const shot = path => f.store.readRecordingShot(stored.id, path);
  const frame = index => new Uint8Array(f.pictures[index]);
  assert.equal(f.pictures.length >= 5, true, 'initial observation, each action result and the final observation reached the model');
  for (const [index, step] of stored.steps.entries()) {
    assert.deepEqual(new Uint8Array(await shot(step.before)), frame(index), `step ${index + 1} before is the frame the model acted on`);
    assert.deepEqual(new Uint8Array(await shot(step.after)), frame(index + 1), `step ${index + 1} after is the frame returned to the model`);
  }
  assert.equal(stored.steps[0].observed.text, 'Start menu is open with Settings highlighted');
  assert.equal(stored.steps[0].description, stored.steps[0].observed.text);
  assert.deepEqual(new Uint8Array(await shot(stored.steps[0].observed.shot)), frame(1), 'observed is tied to the previous action real after frame');
  assert.equal(stored.steps[1].observed.text, 'Search box contains the command');
  assert.equal(stored.steps[2].observed.text, 'Search box is still focused');
  assert.equal(stored.steps[3].observed.text, 'Package results are visible');
  assert.deepEqual(new Uint8Array(await shot(stored.steps[3].observed.shot)), frame(4));
  assert.equal(stored.events.at(-1).after, stored.steps.at(-1).after, 'stopping does not overwrite the real last after frame');

  // Raw events keep their real chunked/timed sequence.
  const textStep = stored.steps[1];
  const rawText = stored.events
    .filter(entry => entry.seq >= textStep.startSeq && entry.seq <= textStep.endSeq && entry.event[0] === 'text')
    .map(entry => entry.event[1]).join('');
  assert.equal(rawText, command);
  assert.ok(textStep.endSeq - textStep.startSeq >= 2, 'chunked text keeps its separate events and delays');

  const reviewed = summarizeSteps(stored, keySteps(stored));
  assert.equal(reviewed.length, 4);
  assert.equal(reviewed[0].proposal.type, 'click');
  assert.equal(reviewed[0].proposal.target, 'Settings');
  assert.equal(reviewed[0].proposal.context, 'Start menu');
  assert.equal(reviewed[0].proposal.navigation, true);
  assert.equal(reviewed[0].proposal.button, 'left');
  assert.equal(reviewed[0].proposal.count, 1);
  assert.ok(!('x' in reviewed[0].proposal) && !('y' in reviewed[0].proposal), 'coordinates are not a verified target');
  assert.equal(reviewed[0].observed.text, stored.steps[0].observed.text);
  assert.equal(reviewed[0].semantic.target, 'Settings');
  assert.equal(reviewed[1].proposal.type, 'text');
  assert.equal(reviewed[1].proposal.target, 'Search box');
  assert.match(reviewed[1].proposal.text, /^\{\{inputs\.value\d+\}\}$/);
  assert.equal(reviewed[1].proposal.chunkSize, 24);
  assert.ok(!JSON.stringify(reviewed[1].proposal).includes(command), 'typed text is parameterized, not copied into the proposal');
  assert.equal(reviewed[2].proposal.type, 'shortcut');
  assert.deepEqual(reviewed[2].proposal.keys, ['ControlLeft', 'KeyA']);
  assert.equal(reviewed[2].proposal.holdMs, 70);
  assert.equal(reviewed[3].proposal.type, 'key');
  assert.equal(reviewed[3].proposal.key, 'Enter');
  assert.equal(reviewed[3].proposal.holdMs, 70);

  // Typed content is not written to the CUA log or tool result text.
  assert.ok(!JSON.stringify(view).includes(command));
  assert.ok(view.log.some(entry => entry.text.includes(`type ${command.length} chars`)));
  assert.ok(f.native.trace.inputs.every(text => !text.includes(command)));
});

test('CUA never invents missing targets and keeps bare moves as raw events without a step', async t => {
  const f = await fixture(t, [
    { action: 'click', x: 100, y: 100, navigation: true },
    { action: 'move', x: 200, y: 120, observed: 'A panel appeared' },
    { action: 'done', summary: 'Done' },
  ]);
  await f.cua.start({ deviceId: f.device.id, goal: 'Click an unnamed control' });
  await f.until('completed');
  const stored = await f.store.getRecording(f.cua.view().recordingId);
  assert.equal(stored.steps.length, 1);
  assert.equal(stored.steps[0].semantic.action, 'click');
  assert.equal(stored.steps[0].semantic.target, undefined);
  assert.equal(stored.steps[0].semantic.navigation, true);
  assert.ok(stored.events.every(entry => entry.clickTarget === undefined), 'no click target was fabricated from coordinates');
  assert.equal(stored.steps[0].observed.text, 'A panel appeared', 'an explicit observation still belongs to the previous after frame');
  assert.equal(stored.steps[0].description, 'A panel appeared');
  // The bare move remains raw evidence but is neither a step nor a proposal.
  assert.ok(stored.events.length > stored.steps[0].endSeq);
  const moveEvent = stored.events.at(-1).event;
  assert.equal(moveEvent[0], 'mouse_abs');
  assert.equal(moveEvent[1], 0);
  assert.equal(moveEvent[4], 0);
  assert.equal(moveEvent[5], 0);
  assert.equal(keySteps(stored).length, 1);
  const reviewed = summarizeSteps(stored, keySteps(stored));
  assert.equal(reviewed.length, 1);
  assert.equal(reviewed[0].proposal, undefined, 'a click without a named target stays without a proposal');
});

test('CUA after-send screenshot failure keeps the sent action and never claims it was rejected or resends it', async t => {
  let offline = false;
  const f = await fixture(t, [
    { action: 'click', x: 320, y: 180, target: 'Save', context: 'Dialog', intent: 'Save' },
    { action: 'type_text', text: 'next', target: 'Name field', observed: 'Save completed' },
    { action: 'blocked', reason: 'Needs a human check' },
  ], {
    control: async () => { offline = true; },
    snapshot: async () => { if (offline) throw new Error('snapshot offline'); },
  });
  await f.cua.start({ deviceId: f.device.id, goal: 'Save a document' });
  await f.until('blocked');
  const view = f.cua.view();
  assert.equal(view.status, 'blocked');
  const clickBatches = f.trace.controls.filter(events => events.some(e => e[0] === 'mouse_abs' && e[1] === 1));
  assert.equal(clickBatches.length, 1, 'the sent click was never retried');
  const sentMessages = f.native.trace.inputs.filter(text => text.includes('was sent'));
  assert.ok(sentMessages.length >= 1, 'the model was told the action was sent');
  assert.ok(sentMessages.some(text => text.includes('NOT rejected')));
  assert.ok(sentMessages.some(text => text.includes('fresh screenshot could not be captured')));
  assert.ok(f.native.trace.inputs.some(text => text.includes('Input is locked until')));
  const stored = await f.store.getRecording(view.recordingId);
  assert.equal(f.trace.controls.length, 1, 'subsequent input stayed locked until a fresh observation');
  assert.equal(stored.steps.length, 1);
  assert.equal(stored.steps[0].semantic.target, 'Save');
  assert.equal(stored.steps[0].after, undefined, 'a missing after frame stays missing');
  assert.equal(stored.steps[0].observed, undefined, 'an observation for a missing after frame is not guessed');
  assert.equal(stored.steps[0].description, undefined);
  assert.ok(!stored.events.some(entry => entry.event[0] === 'text'), 'the locked type_text was not recorded');
  assert.equal(stored.events.filter(entry => entry.event[0] === 'mouse_abs' && entry.event[1] === 1).length, 1);
  assert.ok(summarizeSteps(stored)[0].proposal, 'the sent click still has its event-derived proposal');
});

test('CUA unlocks further input only after a fresh screenshot is successfully delivered', async t => {
  let armed = false;
  let failBudget = 0;
  const f = await fixture(t, [
    { action: 'click', x: 320, y: 180, target: 'Save', context: 'Dialog', intent: 'Save' },
    { action: 'type_text', text: 'blocked-until-observed', target: 'Name field' },
    { action: 'screenshot' },
    { action: 'type_text', text: 'after-observation', target: 'Name field' },
    { action: 'done', summary: 'Lock cleared' },
  ], {
    control: async () => {
      if (!armed) { armed = true; failBudget = 6; }
    },
    snapshot: async () => {
      if (failBudget > 0) { failBudget--; throw new Error('temporary snapshot offline'); }
    },
  });
  await f.cua.start({ deviceId: f.device.id, goal: 'Save after re-observing' });
  await f.until('completed');
  const view = f.cua.view();
  assert.equal(view.status, 'completed');
  const dispatched = f.trace.controls.flat();
  assert.ok(!dispatched.some(e => e[0] === 'text' && e[1].includes('blocked-until-observed')));
  assert.ok(dispatched.some(e => e[0] === 'text' && e[1].includes('after-observation')));
  assert.equal(f.trace.controls.length, 2, 'only the click and the post-observation typing were dispatched');
  const stored = await f.store.getRecording(view.recordingId);
  assert.equal(stored.steps.length, 2);
  assert.equal(stored.steps[0].semantic.action, 'click');
  assert.equal(stored.steps[0].after, undefined);
  assert.equal(stored.steps[0].observed, undefined);
  assert.equal(stored.steps[1].semantic.action, 'type_text');
  assert.ok(stored.steps[1].after, 'typing after the fresh observation gets its real after frame');
  assert.ok(f.native.trace.inputs.some(text => text.includes('Input is locked until')));
});

test('CUA does not keep pending observation when visionImage fails after attaching the real after frame', async t => {
  const f = await fixture(t, [
    { action: 'click', x: 320, y: 180, target: 'Save', context: 'Dialog', intent: 'Save' },
    { action: 'type_text', text: 'blocked-after-attach-fail', target: 'Name field', observed: 'Should not attach to the click' },
    { action: 'screenshot' },
    { action: 'type_text', text: 'after-save-ok', target: 'Name field' },
    { action: 'done', summary: 'Completed after re-observing' },
  ]);
  const attachments = f.ctx.get('attachments');
  const original = attachments.saveImage.bind(attachments);
  let saves = 0;
  attachments.saveImage = async input => {
    saves++;
    if (saves === 2) throw new Error('attachment store offline');
    return original(input);
  };
  await f.cua.start({ deviceId: f.device.id, goal: 'Save after an attachment failure' });
  await f.until('completed');
  const view = f.cua.view();
  assert.equal(view.status, 'completed');
  const dispatched = f.trace.controls.flat();
  assert.ok(!dispatched.some(e => e[0] === 'text' && e[1].includes('blocked-after-attach-fail')));
  assert.ok(dispatched.some(e => e[0] === 'text' && e[1].includes('after-save-ok')));
  assert.equal(f.trace.controls.length, 2);
  assert.ok(f.native.trace.inputs.some(text => text.includes('fresh screenshot could not be attached')));
  const stored = await f.store.getRecording(view.recordingId);
  assert.equal(stored.steps.length, 2);
  assert.ok(stored.steps[0].after, 'the real after frame was attached before the attachment save failed');
  assert.equal(stored.steps[0].observed, undefined, 'failed visionImage delivery must not arm pendingObservation');
  assert.equal(stored.steps[0].description, undefined);
  assert.equal(stored.steps[1].semantic.action, 'type_text');
  assert.ok(stored.steps[1].after);
});

test('CUA blocks sensitive input before attaching observations, capture, sending or recording it', async t => {
  const secret = 'hunter2-secret-value';
  const f = await fixture(t, [
    { action: 'click', x: 320, y: 180, target: 'Password field', context: 'Sign in', intent: 'Focus password' },
    { action: 'type_text', text: secret, target: 'Password field', context: 'Sign in', intent: 'Enter password', sensitive: true, observed: 'Should not attach' },
  ]);
  await f.cua.start({ deviceId: f.device.id, goal: 'Sign in to the app' });
  await f.until('blocked');
  const view = f.cua.view();
  assert.equal(view.status, 'blocked');
  assert.match(view.blockedReason, /Sensitive input was blocked/);
  assert.equal(f.trace.controls.length, 1, 'only the earlier click was sent; no sensitive input was sent');
  assert.equal(f.pictures.length, 2, 'no screenshot was captured for the sensitive call');
  assert.ok(!JSON.stringify(view).includes(secret), 'the secret is not in the session log or view');
  const stored = await f.store.getRecording(view.recordingId);
  assert.equal(stored.steps.length, 1);
  assert.equal(stored.steps[0].semantic.action, 'click');
  assert.equal(stored.steps[0].observed, undefined, 'sensitive input blocks before attachObserved');
  assert.equal(stored.steps[0].description, undefined);
  assert.ok(!stored.events.some(entry => entry.event[0] === 'text'));
  assert.ok(!JSON.stringify(stored).includes(secret), 'the secret is not recorded');
  assert.ok(f.native.trace.inputs.every(text => !text.includes(secret)));

  // A sensitive field label is also refused even if the model omits the flag.
  const named = await fixture(t, [
    { action: 'type_text', text: 'not-even-sent', target: 'Password', context: 'Login dialog' },
  ]);
  await named.cua.start({ deviceId: named.device.id, goal: 'Ignore the login dialog' });
  await named.until('blocked');
  assert.equal(named.cua.view().status, 'blocked');
  assert.equal(named.trace.controls.length, 0);
  assert.equal(named.pictures.length, 1);
});

test('CUA blocks the session on a post-dispatch delivery error and does not echo the input text', async t => {
  const secret = 'echo-secret-value';
  const f = await fixture(t, [
    { action: 'type_text', text: secret, target: 'Name field', context: 'Dialog', intent: 'Type value' },
    { action: 'done', summary: 'Must not run' },
  ], {
    control: async ({ events }) => {
      const text = events.find(event => event[0] === 'text')?.[1] ?? '';
      throw new Error(`device rejected payload ${text}`);
    },
  });
  await f.cua.start({ deviceId: f.device.id, goal: 'Type a value' });
  await f.until('blocked');
  const view = f.cua.view();
  assert.equal(view.status, 'blocked');
  assert.match(view.blockedReason, /Input delivery/);
  assert.match(view.blockedReason, /blocked for review/);
  assert.equal(f.trace.controls.length, 1, 'the failed delivery is not retried and the next action does not run');
  assert.ok(!JSON.stringify(view).includes(secret), 'delivery error details redact the input text');
  assert.ok(f.native.trace.inputs.every(text => !text.includes(secret)));
  const stored = await f.store.getRecording(view.recordingId);
  assert.equal(stored.steps.length, 0);
  assert.equal(stored.events.length, 0);
});

test('CUA semantic recording covers every input action while drag and scroll stay unpromoted evidence', async t => {
  const text = 'abcdefghijklmnopqrstuvwxyz0123456789';
  const f = await fixture(t, [
    { action: 'click', x: 320, y: 180, target: 'Open', context: 'Desktop', intent: 'Open' },
    { action: 'click', x: 320, y: 180, target: 'Item', context: 'List', intent: 'Open item', count: 2 },
    { action: 'move', x: 300, y: 160, target: 'Toolbar' },
    { action: 'scroll', x: 320, y: 180, deltaY: -3, target: 'List' },
    { action: 'drag', x: 100, y: 100, toX: 200, toY: 150, target: 'Slider', context: 'Dialog' },
    { action: 'press_key', key: 'Escape', intent: 'Dismiss' },
    { action: 'type_text', text, target: 'Name field', context: 'Dialog' },
    { action: 'done', summary: 'All actions executed' },
  ]);
  await f.cua.start({ deviceId: f.device.id, goal: 'Exercise every input action' });
  await f.until('completed');
  const stored = await f.store.getRecording(f.cua.view().recordingId);
  assert.equal(stored.origin, 'kvm-cua');
  assert.equal(stored.steps.length, 6);
  assert.deepEqual(stored.steps.map(step => step.semantic.action),
    ['click', 'click', 'scroll', 'drag', 'press_key', 'type_text']);
  const covered = new Set();
  for (const step of stored.steps) {
    assert.ok(step.endSeq >= step.startSeq);
    assert.equal(step.semantic.version, 1);
    for (let seq = step.startSeq; seq <= step.endSeq; seq++) {
      assert.ok(!covered.has(seq), 'steps never overlap');
      covered.add(seq);
    }
  }
  const uncovered = stored.events.filter(entry => !covered.has(entry.seq));
  assert.equal(uncovered.length, 1, 'the bare move keeps its raw event outside any step');
  assert.equal(uncovered[0].event[0], 'mouse_abs');
  assert.equal(uncovered[0].event[1], 0);
  assert.equal(uncovered[0].event[4], 0);
  assert.equal(uncovered[0].event[5], 0);
  assert.equal(stored.steps[0].startSeq, 1);
  for (let index = 1; index < stored.steps.length; index++) {
    const previous = stored.steps[index - 1], current = stored.steps[index];
    assert.ok(current.startSeq > previous.endSeq, 'each later step starts after the previous range');
  }

  const reviewed = summarizeSteps(stored, keySteps(stored));
  assert.equal(reviewed.length, 6, 'no move step is produced by keySteps');
  assert.ok(!reviewed.some(step => step.semantic.action === 'move'));
  assert.equal(reviewed[0].proposal.type, 'click');
  assert.equal(reviewed[0].proposal.count, 1);
  assert.equal(reviewed[1].proposal.type, 'click');
  assert.equal(reviewed[1].proposal.count, 2);
  assert.equal(reviewed[2].proposal, undefined, 'scroll is evidence only');
  assert.equal(reviewed[2].activity.scrolls, 1);
  assert.equal(reviewed[3].proposal, undefined, 'drag is evidence only');
  assert.equal(reviewed[3].activity.clicks, 0, 'a drag is not reported as a click');
  assert.ok(!reviewed.some(step => step.proposal && ['sequence', 'scroll', 'move'].includes(step.proposal.type)));
  assert.equal(reviewed[4].proposal.type, 'key');
  assert.equal(reviewed[4].proposal.key, 'Escape');
  assert.equal(reviewed[5].proposal.type, 'text');
  assert.match(reviewed[5].proposal.text, /^\{\{inputs\.value\d+\}\}$/);
  assert.equal(reviewed[5].proposal.chunkSize, 24);

  const analysis = analyzeSteps(stored, reviewed, reviewed.map(() => ({})));
  assert.equal(analysis[2].kind, 'scroll');
  assert.equal(analysis[2].reason, 'SCROLL_REQUIRED');
  assert.equal(analysis[3].kind, 'complex');
  assert.equal(analysis[3].reason, 'NEEDS_REVIEW');
});
